import { Switch } from '../components/Switch';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiGet, apiPost, isMacOS, isWindowsOS } from '../../shared/api';
import { CustomSelect } from '../components/CustomSelect';
import { NodeName } from '../components/Icons';
import { fmtAgo, fmtBytes, fmtHMS } from '../../shared/format';
import { useKept } from '../../shared/useKept';
import type {
  AgentState,
  AppCandidate,
  AppRouteRule,
  BuiltinDomainGroup,
  CheckupStoreResponse,
  DescendantProcessInfo,
  IPPureResult,
  LocalCheckupReport,
  MonitorProcessHost,
  MonitorProcessStat,
  ProxyConnection,
  RoutingSplitConfig,
  SecurityEventItem,
  SecuritySyncStatus,
  TrafficMonitorSnapshot,
} from '../../shared/types';
import {
  hostMatchesAny,
  hostMatchesRuleDomain,
  isCoreAIApp,
  moveToDirect,
  moveToGuard,
  originView,
  parseDomainInput,
  removeFromGuard,
  whitelistEntryFor,
} from './directDomains';
import { LocalRulesPanel } from '../components/LocalRulesPanel';
import { SubscriptionRulesPanel } from '../components/SubscriptionRulesPanel';
import { RISK_GROUP_ID } from './localRules';

import { fastNodeName, laneViews, toneOfTrack, type LaneId } from './lanes';
import { groupByTrack, otherTracksWithResults, TRACK_LABEL, type TrackFilter } from './monitorFilter';
import { ssfpSwitch } from './ssfpSwitch';
import { accountStatus, isProtectionAllowed, isServicesAllowed } from '../../shared/serviceStatus';
import { LocalExitCard } from '../components/LocalExitCard';
import { SelfExitCard } from '../components/SelfExitCard';

type RoutingSave = { field: 'rules' | 'domestic' } | {
  appId: string;
  field: 'includeChildren' | 'networkLock';
};

interface SecurityPageProps {
  state: AgentState | null;
  switchingProfile?: boolean;
  onRefreshState: () => Promise<void>;
  onAction: (action: string, tip?: string, extra?: Record<string, unknown>) => void;
  onSwitchSmartRealm: () => void;
  onImport: () => void;
  onSelectTab: (tab: 'nodes') => void;
  onToast: (msg: string, isErr?: boolean) => void;
}

const KIND_LABELS: Record<string, string> = {
  ssfp: '抗指纹',
  guard: '出口核验',
  rule: '分流防泄漏',
  conn: '切流',
};

type PolicyKey = 'guard' | 'fast' | 'direct' | 'default';

function trackBadgeMeta(track: string): { cls: string; label: string } {
  switch (track) {
    case 'reject':
      return { cls: 'm-err', label: '已拦截' };
    case 'guard_ssfp':
    case 'ssfp':
      return { cls: 'lane tone-a', label: '家宽 · 抗指纹' };
    case 'guard':
    case 'vless':
      return { cls: 'lane tone-a', label: '家宽 · 标准' };
    case 'fast':
      return { cls: 'lane tone-b', label: '极速线路' };
    default:
      return { cls: 'lane tone-c', label: '直连' };
  }
}

function formatConnRuleLabel(rule?: string, payload?: string): string {
  const r = (rule || '').trim();
  const p = (payload || '').trim();
  const rl = r.toLowerCase();
  if (rl === 'processpathregex' || rl === 'processpath') {
    if (p.toLowerCase().includes('(claude|anthropic)')) return 'Claude 全系铁锁拦截';
    const clean = p.replace(/\\\./g, '.');
    const m = clean.match(/([^/\\]+)\.app/i);
    if (m) return `应用规则 · ${m[1]}`;
    return '应用规则';
  }
  if (rl === 'processname' || rl === 'processnameregex') {
    if (p.toLowerCase().includes('(claude|anthropic)')) return 'Claude 全系铁锁拦截';
    const clean = p
      .replace(/^\(\?i\)\^/, '')
      .replace(/\$$/, '')
      .replace(/\(\\\.exe\)\?$/, '')
      .replace(/\\\./g, '.');
    return clean ? `进程规则 · ${clean}` : '进程规则';
  }
  if (rl === 'domainsuffix' || rl === 'domain' || rl === 'domainkeyword' || rl === 'domainregex') {
    if (rl === 'domainregex' && p.toLowerCase().includes('ipv6')) return 'IPv6 防泄漏阻断';
    return p ? `域名规则 · ${p}` : '域名规则';
  }
  if (rl === 'and' && p.toUpperCase().includes('UDP') && p.includes('443')) {
    return 'QUIC 防绕过拦截';
  }
  if (rl === 'match') return '默认兜底';
  if (rl === 'geoip' || rl === 'ipcidr' || rl === 'ipcidr6') {
    return p ? `地区/IP · ${p}` : '地区/IP 规则';
  }
  return r || '';
}

interface AggregatedAppTraffic {
  guardHits: number;
  fastHits: number;
  directHits: number;
  rejectHits: number;
  activeCount: number;
  totalUpload: number;
  totalDownload: number;
  lastTrack: string;
  lastRule: string;
  hosts: MonitorProcessHost[];
}

interface RuleAppHit {
  app: string;
  hits: number;
  lastSeen: number;
}

interface RuleDomainHitSummary {
  domain: string;
  hits: number;
  lastSeen: number;
  apps: RuleAppHit[];
}

interface BuiltinGroupHitSummary {
  totalHits: number;
  lastSeen: number;
  apps: RuleAppHit[];
  byDomain: Map<string, RuleDomainHitSummary>;
}

function isClaudeText(text: string): boolean {
  const s = text.toLowerCase();
  return s.includes('claude') || s.includes('anthropic');
}

function isClaudeCandidate(cand: AppCandidate): boolean {
  return isClaudeText(`${cand.name} ${cand.match}`);
}

const ANTHROPIC_OFFICIAL_DOMAINS = ['anthropic.com', 'claude.ai', 'claude.com', 'claudeusercontent.com'];

function isAnthropicOfficialHost(host: string): boolean {
  const h = host.toLowerCase().trim();
  return ANTHROPIC_OFFICIAL_DOMAINS.some((d) => h === d || h.endsWith(`.${d}`));
}

function isLocalHostOrIP(host: string): boolean {
  const h = host.toLowerCase().trim();
  if (!h) return false;
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.localhost')) return true;
  if (/^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(h)) {
    return true;
  }
  return h === '::1';
}

function summarizeDomainHits(
  ruleDomain: string,
  procs: MonitorProcessStat[],
  domains: TrafficMonitorSnapshot['domains'],
): RuleDomainHitSummary {
  let hits = 0;
  let lastSeen = 0;
  const appMap = new Map<string, RuleAppHit>();

  for (const ps of procs) {
    const appName = (ps.process || '').trim() || '系统/浏览器';
    const hostList = Array.isArray(ps.hosts) ? ps.hosts : [];
    for (const h of hostList) {
      if (!hostMatchesRuleDomain(h.host, ruleDomain)) continue;
      const cnt = h.hitCount || 0;
      const ts = h.lastSeen || 0;
      if (cnt <= 0 && ts <= 0) continue;
      hits += cnt;
      if (ts > lastSeen) lastSeen = ts;
      const prev = appMap.get(appName);
      if (!prev) {
        appMap.set(appName, { app: appName, hits: cnt, lastSeen: ts });
      } else {
        prev.hits += cnt;
        if (ts > prev.lastSeen) prev.lastSeen = ts;
      }
    }
  }

  // Fallback to domain-level records if no process-level record matched (e.g. unattributed socket)
  if (hits === 0) {
    for (const d of domains) {
      if (!hostMatchesRuleDomain(d.host, ruleDomain)) continue;
      hits += d.hitCount || 0;
      if ((d.lastSeen || 0) > lastSeen) lastSeen = d.lastSeen || 0;
      const fallbackApps = d.processes && d.processes.length > 0 ? d.processes : ['系统/浏览器'];
      for (const appName of fallbackApps) {
        const prev = appMap.get(appName);
        if (!prev) {
          appMap.set(appName, { app: appName, hits: d.hitCount || 0, lastSeen: d.lastSeen || 0 });
        } else {
          prev.hits += d.hitCount || 0;
          if ((d.lastSeen || 0) > prev.lastSeen) prev.lastSeen = d.lastSeen || 0;
        }
      }
    }
  }

  const apps = Array.from(appMap.values()).sort((a, b) => {
    if (b.lastSeen !== a.lastSeen) return b.lastSeen - a.lastSeen;
    return b.hits - a.hits;
  });
  return { domain: ruleDomain, hits, lastSeen, apps };
}

function sameAppRuleTarget(a: { matchBy: string; match: string }, b: { matchBy: string; match: string }): boolean {
  if (a.matchBy !== b.matchBy) return false;
  const ma = a.match.toLowerCase().trim();
  const mb = b.match.toLowerCase().trim();
  if (a.matchBy === 'name') {
    return ma.replace(/\.exe$/, '') === mb.replace(/\.exe$/, '');
  }
  return ma === mb;
}

function matchProcessStatForApp(cand: AppCandidate, procs: MonitorProcessStat[]): AggregatedAppTraffic | null {
  if (!procs.length) return null;
  const mLow = cand.match.toLowerCase().replace(/[/\\]+$/, '');
  const baseName = (mLow.split(/[\\/]/).pop() || mLow).replace(/\.app$/, '');

  let guardHits = 0;
  let fastHits = 0;
  let directHits = 0;
  let rejectHits = 0;
  let activeCount = 0;
  let lastSeen = 0;
  let lastTrack = '';
  let lastRule = '';
  const hostMap = new Map<string, MonitorProcessHost>();

  for (const ps of procs) {
    const pLow = (ps.process || '').toLowerCase();
    const pathLow = (ps.processPath || '').toLowerCase();
    let matched = false;
    if (cand.matchBy === 'path') {
      if (pathLow && (pathLow === mLow || pathLow.startsWith(`${mLow}/`) || pathLow.startsWith(`${mLow}\\`))) {
        matched = true;
      } else if (!pathLow && baseName && pLow && (pLow === baseName || pLow.startsWith(`${baseName} helper`) || pLow.startsWith(`${baseName}helper`))) {
        matched = true;
      }
    } else {
      // Do not let standalone CLI name rule (e.g. "claude") absorb a macOS .app bundle executable
      const targetName = mLow.replace(/\.exe$/, '');
      if (targetName === 'claude' && pathLow.includes('.app/')) {
        matched = false;
      } else {
        const procNoExt = pLow.replace(/\.exe$/, '');
        if (pLow === mLow || procNoExt === targetName) {
          matched = true;
        }
      }
    }
    if (!matched) continue;
    guardHits += ps.guardHits || 0;
    fastHits += ps.fastHits || 0;
    directHits += ps.directHits || 0;
    rejectHits += ps.rejectHits || 0;
    activeCount += ps.activeCount || 0;
    if ((ps.lastSeen || 0) >= lastSeen) {
      lastSeen = ps.lastSeen || 0;
      lastTrack = ps.lastTrack || lastTrack;
      lastRule = ps.lastRule || lastRule;
    }

    // Aggregate detailed per-host telemetry across main app + helper subprocesses
    const hostList = Array.isArray(ps.hosts) && ps.hosts.length > 0
      ? ps.hosts
      : (ps.recentHosts || []).map((h) => ({
          host: h,
          track: ps.lastTrack || 'guard',
          hitCount: 1,
          activeCount: 0,
          upload: 0,
          download: 0,
          lastRule: ps.lastRule || '',
          lastSeen: ps.lastSeen || 0,
        }));
    for (const h of hostList) {
      const key = `${h.track}|${h.host}`;
      const prev = hostMap.get(key);
      if (!prev) {
        hostMap.set(key, { ...h });
      } else {
        prev.hitCount += h.hitCount;
        prev.activeCount += h.activeCount;
        prev.upload += h.upload;
        prev.download += h.download;
        if (h.lastSeen >= prev.lastSeen) {
          prev.lastSeen = h.lastSeen;
          if (h.lastRule) prev.lastRule = h.lastRule;
        }
      }
    }
  }

  if (guardHits + fastHits + directHits + rejectHits + activeCount === 0 && hostMap.size === 0) {
    return null;
  }
  const hosts = Array.from(hostMap.values()).sort((a, b) => {
    if (b.lastSeen !== a.lastSeen) return b.lastSeen - a.lastSeen;
    return b.hitCount - a.hitCount;
  });
  let totalUpload = 0;
  let totalDownload = 0;
  for (const h of hosts) {
    totalUpload += h.upload || 0;
    totalDownload += h.download || 0;
  }
  return {
    guardHits,
    fastHits,
    directHits,
    rejectHits,
    activeCount,
    totalUpload,
    totalDownload,
    lastTrack,
    lastRule,
    hosts,
  };
}

export function SecurityPage({
  state,
  switchingProfile,
  onRefreshState,
  onAction,
  onSwitchSmartRealm,
  onSelectTab,
  onImport,
  onToast,
}: SecurityPageProps) {
  // 官方订阅看灵域订阅；外部订阅看用户是否在本机选了家宽出口节点（见 LocalExitCard）。
  const servicesAllowed = isProtectionAllowed(state?.profiles);
  const canSync = isServicesAllowed(state?.profiles);
  const isCustomProfile = state?.profiles?.activeKind === 'custom';
  const [tab, setTab] = useState<'checkup' | 'traffic' | 'rules' | 'subscription' | 'activity'>('checkup');
  const [trafficView, setTrafficView] = useState<'apps' | 'domains' | 'rules'>('apps');
  const [activityView, setActivityView] = useState<'conns' | 'logs'>('conns');

  const [filter, setFilter] = useState<'all' | 'ssfp' | 'guard' | 'rule'>('all');
  const [events, setEvents] = useKept<SecurityEventItem[]>('security.events', []);
  const [conns, setConns] = useKept<ProxyConnection[]>('security.conns', []);
  const [toggling, setToggling] = useState(false);
  const [ssfpPending, setSsfpPending] = useState<boolean | null>(null);
  const [routingSave, setRoutingSave] = useState<RoutingSave | null>(null);
  const savingRouting = routingSave !== null;
  const routingRead = useRef(0);
  const [probing, setProbing] = useState(false);
  const [severing, setSevering] = useState(false);
  const [clearingLogs, setClearingLogs] = useState(false);

  const mountedRef = useRef(true);
  const pollInFlightRef = useRef(false);
  const ssfpTimerRef = useRef<number | null>(null);
  const probeTimerRef = useRef<number | null>(null);

  const normalizeRoutingConfig = useCallback(
    (cfg?: RoutingSplitConfig): RoutingSplitConfig => ({
      mode: cfg?.mode === 'smart' ? 'smart' : 'global',
      customDomains: Array.isArray(cfg?.customDomains) ? cfg.customDomains : [],
      directDomains: Array.isArray(cfg?.directDomains) ? cfg.directDomains : [],
      customDomainOrigins: cfg?.customDomainOrigins || {},
      localRules: cfg?.localRules || [],
      disabledGroups: cfg?.disabledGroups || [],
      appRules: Array.isArray(cfg?.appRules) ? cfg.appRules : [],
    }),
    [],
  );

  // Dual-track routing & per-app rules state
  const [splitCfg, setSplitCfg] = useKept<RoutingSplitConfig>('security.splitCfg', {
    mode: 'global',
    customDomains: [],
    directDomains: [],
    appRules: [],
  });
  // 固定出口名单中按 GeoFiles 属于国内的域名，由客户端识别；只提示，是否移出由用户决定。
  const [domesticGuardDomains, setDomesticGuardDomains] = useKept<string[]>('security.domesticGuardDomains', []);
  const domesticOn = state?.core?.domesticDirect !== false;
  const [directInput, setDirectInput] = useState('');
  const [builtinGroups, setBuiltinGroups] = useKept<BuiltinDomainGroup[]>('security.builtinGroups', []);
  // 风控与埋点域名：不在内置分组里展示，但同样不允许改为直连。
  const [riskDomains, setRiskDomains] = useKept<string[]>('security.riskDomains', []);
  const [appCandidates, setAppCandidates] = useKept<AppCandidate[]>('security.appCandidates', []);
  const [fastAvailable, setFastAvailable] = useKept('security.fastAvailable', false);
  const [fastNode, setFastNode] = useKept('security.fastNode', '');
  const [domainInput, setDomainInput] = useState('');
  const [customAppName, setCustomAppName] = useState('');
  const [customAppPolicy, setCustomAppPolicy] = useState<'guard' | 'fast' | 'direct'>('guard');
  const [appPolicyFilter, setAppPolicyFilter] = useState<'all' | PolicyKey>('all');
  const [trafficSearch, setTrafficSearch] = useState('');
  const [expandedApps, setExpandedApps] = useState<Record<string, boolean>>({});
  const [expandedBuiltinGroups, setExpandedBuiltinGroups] = useState<Record<string, boolean>>({});

  // Domain monitor state
  const [monitor, setMonitor] = useKept<TrafficMonitorSnapshot>('security.monitor', {
    enabled: true,
    startedAt: 0,
    summary: { guard: 0, fast: 0, direct: 0, reject: 0, total: 0 },
    domains: [],
    processes: [],
    descendants: [],
  });
  const [monTrackFilter, setMonTrackFilter] = useState<TrackFilter>('guard');
  const [monBusy, setMonBusy] = useState(false);

  // Live connections filter + search
  const [connFilter, setConnFilter] = useState<'all' | 'ssfp' | 'vless' | 'fast' | 'direct' | 'reject'>('all');
  const [connSearch, setConnSearch] = useState('');

  // IPPure + Checkup state (hydrated from persisted local snapshots)
  const [ippure, setIppure] = useKept<IPPureResult | null>('security.ippure', null);
  const [loadingIPPure, setLoadingIPPure] = useState(false);
  const [checkup, setCheckup] = useKept<LocalCheckupReport | null>('security.checkup', null);
  const [checkupHistory, setCheckupHistory] = useKept<LocalCheckupReport[]>('security.checkupHistory', []);
  const [syncStatus, setSyncStatus] = useKept<SecuritySyncStatus | null>('security.syncStatus', null);
  const [runningCheckup, setRunningCheckup] = useState(false);

  const loadData = useCallback(
    async (showTip: boolean) => {
      if (pollInFlightRef.current) return;
      pollInFlightRef.current = true;
      try {
        const [evData, cnData, monData] = await Promise.all([
          apiGet<{ events?: SecurityEventItem[] }>('/api/security/events'),
          apiGet<{ connections?: ProxyConnection[] }>('/api/connections'),
          apiGet<TrafficMonitorSnapshot>('/api/security/monitor').catch(() => null),
        ]);
        if (!mountedRef.current) return;
        setEvents(Array.isArray(evData.events) ? evData.events : []);
        setConns(Array.isArray(cnData.connections) ? cnData.connections : []);
        if (monData) {
          setMonitor({
            enabled: !!monData.enabled,
            startedAt: monData.startedAt || 0,
            summary: monData.summary || { guard: 0, fast: 0, direct: 0, reject: 0, total: 0 },
            domains: Array.isArray(monData.domains) ? monData.domains : [],
            processes: Array.isArray(monData.processes) ? monData.processes : [],
            descendants: Array.isArray(monData.descendants) ? monData.descendants : [],
            sync: monData.sync,
          });
          if (monData.sync) setSyncStatus(monData.sync);
        }
        if (showTip) onToast('已刷新安全状态与监控数据');
      } catch {
        // ignore transient poll error
      } finally {
        pollInFlightRef.current = false;
      }
    },
    [onToast],
  );

  const loadRouting = useCallback(async () => {
    const read = ++routingRead.current;
    try {
      const res = await apiGet<{
        config?: RoutingSplitConfig;
        builtinGroups?: BuiltinDomainGroup[];
        riskDomains?: string[];
        domesticGuardDomains?: string[];
        apps?: AppCandidate[];
        fastAvailable?: boolean;
        fastNode?: string;
      }>('/api/security/routing');
      if (!mountedRef.current || read !== routingRead.current) return;
      if (res.config) {
        setSplitCfg(normalizeRoutingConfig(res.config));
      }
      if (Array.isArray(res.builtinGroups)) setBuiltinGroups(res.builtinGroups);
      if (Array.isArray(res.riskDomains)) setRiskDomains(res.riskDomains);
      if (Array.isArray(res.domesticGuardDomains)) setDomesticGuardDomains(res.domesticGuardDomains);
      if (Array.isArray(res.apps)) setAppCandidates(res.apps);
      if (typeof res.fastAvailable === 'boolean') setFastAvailable(res.fastAvailable);
      if (typeof res.fastNode === 'string') setFastNode(res.fastNode);
    } catch {
      // ignore
    }
  }, [normalizeRoutingConfig]);

  const fetchIPPure = useCallback(
    async (refresh = false) => {
      setLoadingIPPure(true);
      try {
        const res = await apiGet<IPPureResult>(`/api/security/ippure${refresh ? '?refresh=1' : ''}`, { background: true });
        if (!mountedRef.current) return;
        setIppure(res);
        if (refresh) {
          if (res.ok) {
            onToast(`IPPure 检测完成：${res.ip} · 风险分 ${res.fraudScore}/100（${res.grade}，越低越纯净）`);
          } else {
            onToast(res.error || 'IPPure 检测失败', true);
          }
          await onRefreshState();
        }
      } catch (e) {
        if (mountedRef.current && refresh) {
          onToast(e instanceof Error ? e.message : 'IPPure 检测失败', true);
        }
      } finally {
        if (mountedRef.current) setLoadingIPPure(false);
      }
    },
    [onRefreshState, onToast],
  );

  const loadCheckupStore = useCallback(async () => {
    try {
      const store = await apiGet<CheckupStoreResponse>('/api/security/checkup');
      if (!mountedRef.current) return;
      const hist = Array.isArray(store.history) ? store.history : [];
      setCheckupHistory(hist);
      if (store.latest && store.latest.checkedAt) {
        setCheckup(store.latest);
        if (store.latest.ippure?.ok) {
          setIppure((prev) => prev || store.latest!.ippure);
        }
      } else if (hist.length > 0) {
        setCheckup((prev) => prev || hist[0]);
      }
      if (store.sync) setSyncStatus(store.sync);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    if (!servicesAllowed) {
      return () => {
        mountedRef.current = false;
      };
    }
    void loadData(false);
    void loadRouting();
    void loadCheckupStore();
    void fetchIPPure(false);
    const id = window.setInterval(() => {
      if (!document.hidden) void loadData(false);
    }, 2800);
    return () => {
      mountedRef.current = false;
      window.clearInterval(id);
      if (ssfpTimerRef.current) window.clearTimeout(ssfpTimerRef.current);
      if (probeTimerRef.current) window.clearTimeout(probeTimerRef.current);
    };
  }, [servicesAllowed, loadData, loadRouting, loadCheckupStore, fetchIPPure]);

  const s = state || {};
  const c = s.core || {};
  const builtinOn = !!(c.coreRunning || c.mode === 'builtin');
  const blocked = !!c.exitGuardBlocked;
  const hasFast = fastAvailable || !!c.fastAvailable;
  const rawSplitMode = (c.splitMode || splitCfg.mode) === 'smart' ? 'smart' : 'global';
  const smartMode = rawSplitMode === 'smart' && hasFast;
  const smartDegraded = rawSplitMode === 'smart' && !hasFast;
  const effectiveIPPure = ippure || c.ippure || null;

  const ssfpProfileLabel = isWindowsOS
    ? 'Windows 画像'
    : isMacOS
      ? '苹果 (macOS/iOS) 画像'
      : 'Linux 画像';
  const ssfp = ssfpSwitch(c, ssfpPending, ssfpProfileLabel);
  const realExit = c.exitGuardLastIP || (effectiveIPPure?.ok ? effectiveIPPure.ip : '') || s.exitIP || c.expectedExit || '—';

  // Live connections classified accurately (Internal Mihomo Inner dialer hops excluded)
  const { cntSSFP, cntVless, cntFast, cntDirect, cntReject, classifiedConns } = useMemo(() => {
    let cs = 0;
    let cv = 0;
    let cf = 0;
    let cd = 0;
    let cr = 0;
    const rows: Array<{ cn: ProxyConnection; kind: 'ssfp' | 'vless' | 'fast' | 'direct' | 'reject' }> = [];
    for (const cn of conns) {
      const chains = cn.chains || [];
      if (chains.includes('SR-EXIT-PROBE') || chains.includes('SR-MESH')) continue;
      const isReject = chains.includes('REJECT') || chains.includes('REJECT-DROP');
      const hasSSFP = chains.some((ch) => ch.includes('SSFP'));
      const hasGuard = chains.includes('SR-EXIT-GUARD') || chains.includes('SmartRealm') || hasSSFP;
      const hasFast = chains.includes('SR-FAST');
      if ((cn.metadata?.type || '').toLowerCase() === 'inner' && !hasGuard && !hasFast) {
        continue;
      }
      if (isReject) {
        cr++;
        rows.push({ cn, kind: 'reject' });
      } else if (hasSSFP) {
        cs++;
        rows.push({ cn, kind: 'ssfp' });
      } else if (hasGuard) {
        cv++;
        rows.push({ cn, kind: 'vless' });
      } else if (hasFast) {
        cf++;
        rows.push({ cn, kind: 'fast' });
      } else {
        cd++;
        rows.push({ cn, kind: 'direct' });
      }
    }
    return { cntSSFP: cs, cntVless: cv, cntFast: cf, cntDirect: cd, cntReject: cr, classifiedConns: rows };
  }, [conns]);

  const visibleConns = useMemo(() => {
    const q = connSearch.trim().toLowerCase();
    return classifiedConns.filter((row) => {
      if (connFilter === 'all' && row.kind === 'direct') return false;
      if (connFilter !== 'all' && row.kind !== connFilter) return false;
      if (!q) return true;
      const m = row.cn.metadata || {};
      return (
        (m.host || '').toLowerCase().includes(q) ||
        (m.destinationIP || '').toLowerCase().includes(q) ||
        (m.process || '').toLowerCase().includes(q) ||
        (row.cn.rulePayload || '').toLowerCase().includes(q)
      );
    });
  }, [classifiedConns, connFilter, connSearch]);

  const currentPolicyForApp = useCallback(
    (cand: AppCandidate): PolicyKey => {
      const found = splitCfg.appRules.find((r) => sameAppRuleTarget(r, cand));
      if (found) {
        if (found.policy === 'guard' || found.policy === 'fast' || found.policy === 'direct' || found.policy === 'default') {
          return found.policy;
        }
      }
      // Claude / Anthropic apps default to residential guard out of the box, but remain freely configurable by the user.
      if (isClaudeCandidate(cand)) return 'guard';
      return 'default';
    },
    [splitCfg.appRules],
  );

  const currentRuleFlagsForApp = useCallback(
    (cand: AppCandidate): { includeChildren: boolean; networkLock: boolean; locked: boolean } => {
      const pol = currentPolicyForApp(cand);
      if (pol !== 'guard') {
        return { includeChildren: false, networkLock: false, locked: false };
      }
      const found = splitCfg.appRules.find((r) => sameAppRuleTarget(r, cand));
      if (!found) {
        return { includeChildren: true, networkLock: true, locked: false };
      }
      return {
        includeChildren: found.includeChildren !== false,
        networkLock: found.networkLock !== false,
        locked: false,
      };
    },
    [splitCfg.appRules, currentPolicyForApp],
  );

  const isHostPinnedToGuard = useCallback(
    (host: string): boolean => {
      const h = host.toLowerCase().trim();
      if (!h) return false;
      // 与客户端规则顺序一致：核心域名 > 直连白名单 > 固定出口名单。
      for (const g of builtinGroups) {
        if (g.domains.some((d) => hostMatchesRuleDomain(h, d))) return true;
      }
      if (whitelistEntryFor(splitCfg, h)) return false;
      return splitCfg.customDomains.some((d) => hostMatchesRuleDomain(h, d));
    },
    [splitCfg, builtinGroups],
  );

  const descendantsForApp = useCallback(
    (cand: AppCandidate): DescendantProcessInfo[] => {
      const list = monitor.descendants || [];
      if (!list.length) return [];
      const cId = cand.id.toLowerCase();
      const cName = cand.name.toLowerCase();
      const cMatch = cand.match.toLowerCase();
      const isClaudeCLI = cand.matchBy === 'name' && cMatch.replace(/\.exe$/, '') === 'claude';
      return list.filter((d) => {
        const dpId = d.parentAppId.toLowerCase();
        const dpName = d.parentAppName.toLowerCase();
        if (dpId === cId || dpName === cName) return true;
        if (isClaudeCLI && d.isClaude && (dpId === 'name|claude' || dpName.includes('code'))) {
          return true;
        }
        return false;
      });
    },
    [monitor.descendants],
  );

  const mergedAppCandidates = useMemo(() => {
    const result: AppCandidate[] = [];
    const seenKeys = new Set<string>();
    const canonKey = (matchBy: string, match: string) => {
      const m = match.toLowerCase().trim();
      if (matchBy === 'name') return `name|${m.replace(/\.exe$/, '')}`;
      return `${matchBy}|${m}`;
    };
    const add = (cand: AppCandidate) => {
      const key = canonKey(cand.matchBy, cand.match);
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      result.push(cand);
    };

    // 1. Discovered presets & active processes from backend first (keeps clean display names like "Claude Code CLI")
    for (const cand of appCandidates) {
      add(cand);
    }
    // 2. Persisted custom appRules not covered by presets
    for (const rule of splitCfg.appRules) {
      add({
        id: rule.id || `${rule.matchBy}|${rule.match.toLowerCase()}`,
        name: rule.name || rule.match,
        match: rule.match,
        matchBy: rule.matchBy,
        category: 'other',
        installed: true,
        running: false,
        suggestedPolicy: rule.policy,
      });
    }
    // 3. Any additional observed process in TrafficMonitor not already covered by an existing candidate
    const skipProcs = new Set(['mihomo', 'mihomo.exe', 'smartrealm', 'smartrealm.exe', 'smartrealm-agent']);
    for (const ps of monitor.processes) {
      const procName = (ps.process || '').trim();
      if (!procName || skipProcs.has(procName.toLowerCase())) continue;
      // Check if an existing candidate already matches this process (e.g. claude.exe -> Claude Code CLI, Claude Helper -> Claude.app)
      const covered = result.some((cand) => matchProcessStatForApp(cand, [ps]) !== null);
      if (!covered) {
        add({
          id: `name|${procName.toLowerCase()}`,
          name: procName,
          match: procName,
          matchBy: 'name',
          category: 'other',
          installed: true,
          running: ps.activeCount > 0,
          suggestedPolicy: 'guard',
        });
      }
    }
    return result;
  }, [appCandidates, splitCfg.appRules, monitor.processes]);

  // Precompute live traffic stats for every app so sorting & badges are instant
  const appStatsMap = useMemo(() => {
    const map = new Map<string, AggregatedAppTraffic | null>();
    for (const cand of mergedAppCandidates) {
      map.set(cand.id, matchProcessStatForApp(cand, monitor.processes));
    }
    return map;
  }, [mergedAppCandidates, monitor.processes]);

  // Priority tier: Claude/Anthropic first (0), GPT/OpenAI/Codex second (1), everything else (2)
  function priorityTierForText(text: string): number {
    const s = text.toLowerCase();
    if (s.includes('claude') || s.includes('anthropic')) return 0;
    if (s.includes('gpt') || s.includes('openai') || s.includes('codex')) return 1;
    return 2;
  }

  // Group apps by policy (guard -> fast -> direct -> default)
  // Inside each policy bucket: Claude-related first -> GPT/OpenAI/Codex second -> others sorted by total domain count descending
  const { appGroupCounts, groupedAppSections } = useMemo(() => {
    const buckets: Record<PolicyKey, AppCandidate[]> = {
      guard: [],
      fast: [],
      direct: [],
      default: [],
    };
    const q = trafficSearch.trim().toLowerCase();
    for (const cand of mergedAppCandidates) {
      const pol = currentPolicyForApp(cand);
      buckets[pol].push(cand);
    }
    for (const k of ['guard', 'fast', 'direct', 'default'] as PolicyKey[]) {
      buckets[k].sort((a, b) => {
        const pa = priorityTierForText(`${a.name} ${a.match}`);
        const pb = priorityTierForText(`${b.name} ${b.match}`);
        if (pa !== pb) return pa - pb;
        const sa = appStatsMap.get(a.id);
        const sb = appStatsMap.get(b.id);
        const ha = sa ? sa.hosts.length : 0;
        const hb = sb ? sb.hosts.length : 0;
        if (hb !== ha) return hb - ha;
        const hitsA = sa ? sa.guardHits + sa.fastHits + sa.directHits + sa.rejectHits : 0;
        const hitsB = sb ? sb.guardHits + sb.fastHits + sb.directHits + sb.rejectHits : 0;
        if (hitsB !== hitsA) return hitsB - hitsA;
        if (b.running !== a.running) return b.running ? 1 : -1;
        return a.name.localeCompare(b.name);
      });
    }
    const counts = {
      all: mergedAppCandidates.length,
      guard: buckets.guard.length,
      fast: buckets.fast.length,
      direct: buckets.direct.length,
      default: buckets.default.length,
    };
    const defs: Array<{ key: PolicyKey; title: string; hint: string }> = [
      { key: 'guard', title: '必走固定家宽', hint: '始终锁定固定住宅出口并受熔断保护' },
      {
        key: 'fast',
        title: '极速线路',
        hint: smartMode ? '直出单跳低延迟机场（高敏 AI 域名仍走家宽）' : '全局模式下暂停，切至「智能分流」生效',
      },
      { key: 'direct', title: '直连（不走代理）', hint: '跳过代理直接走本地网络' },
      {
        key: 'default',
        title: '默认分流',
        hint: smartMode ? 'AI / 风控走家宽，其余外网走极速线路' : '跟随全局家宽规则',
      },
    ];
    const sections = defs
      .filter((d) => appPolicyFilter === 'all' || appPolicyFilter === d.key)
      .map((d) => ({
        ...d,
        items: buckets[d.key].filter((cand) => {
          if (!q) return true;
          if (cand.name.toLowerCase().includes(q) || cand.match.toLowerCase().includes(q)) return true;
          const st = appStatsMap.get(cand.id);
          return !!st?.hosts.some((h) => h.host.toLowerCase().includes(q));
        }),
      }))
      .filter((sec) => sec.items.length > 0);
    return { appGroupCounts: counts, groupedAppSections: sections };
  }, [mergedAppCandidates, currentPolicyForApp, appStatsMap, appPolicyFilter, trafficSearch, smartMode]);

  // 先按搜索词分组再取当前页签，页签上的数量和列表用同一份结果，不会对不上。
  const monitorGroups = useMemo(() => groupByTrack(monitor.domains, trafficSearch), [monitor.domains, trafficSearch]);
  const filteredMonitorDomains = monitorGroups[monTrackFilter];
  const otherTracks = otherTracksWithResults(monitorGroups, monTrackFilter, trafficSearch);

  const counts = useMemo(() => {
    let ssfp = 0;
    let guard = 0;
    let rule = 0;
    for (const ev of events) {
      if (ev.kind === 'ssfp') ssfp++;
      else if (ev.kind === 'guard') guard++;
      else rule++;
    }
    return { all: events.length, ssfp, guard, rule };
  }, [events]);

  const filteredEvents = useMemo(
    () =>
      events.filter((ev) => {
        if (filter === 'all') return true;
        if (filter === 'rule') return ev.kind === 'rule' || ev.kind === 'conn';
        return ev.kind === filter;
      }),
    [events, filter],
  );

  function toggleAppExpanded(appId: string) {
    setExpandedApps((prev) => ({ ...prev, [appId]: !prev[appId] }));
  }

  function jumpToAppByProcessName(procName: string) {
    const target = mergedAppCandidates.find((cand) => {
      if (cand.name.toLowerCase() === procName.toLowerCase()) return true;
      if (cand.match.toLowerCase().includes(procName.toLowerCase())) return true;
      const st = appStatsMap.get(cand.id);
      return !!st && monitor.processes.some(
        (ps) => ps.process.toLowerCase() === procName.toLowerCase() && matchProcessStatForApp(cand, [ps]) !== null,
      );
    });
    setTrafficView('apps');
    setAppPolicyFilter('all');
    if (target) {
      setTrafficSearch(target.name);
      setExpandedApps((prev) => ({ ...prev, [target.id]: true }));
    } else {
      setTrafficSearch(procName);
    }
  }

  async function saveRoutingConfig(
    next: RoutingSplitConfig,
    okMsg: string,
    target: RoutingSave = { field: 'rules' },
  ): Promise<RoutingSplitConfig | null> {
    if (savingRouting) return null;
    setRoutingSave(target);
    try {
      const res = await apiPost<{
        ok?: boolean;
        config?: RoutingSplitConfig;
        domesticGuardDomains?: string[];
        apps?: AppCandidate[];
        fastAvailable?: boolean;
        fastNode?: string;
      }>('/api/security/routing', {
        mode: next.mode,
        customDomains: next.customDomains,
        directDomains: next.directDomains,
        appRules: next.appRules,
      });
      if (!mountedRef.current) return null;
      // 保存前发起的读取即使晚到，也不能覆盖保存结果。
      routingRead.current++;
      const savedCfg = res.config ? normalizeRoutingConfig(res.config) : next;
      setSplitCfg(savedCfg);
      if (Array.isArray(res.domesticGuardDomains)) setDomesticGuardDomains(res.domesticGuardDomains);
      if (Array.isArray(res.apps)) setAppCandidates(res.apps);
      if (typeof res.fastAvailable === 'boolean') setFastAvailable(res.fastAvailable);
      if (typeof res.fastNode === 'string') setFastNode(res.fastNode);
      if (okMsg) onToast(okMsg);
      await onRefreshState();
      await loadData(false);
      return savedCfg;
    } catch (e) {
      if (mountedRef.current) {
        onToast(e instanceof Error ? e.message : '保存分流规则失败', true);
      }
      return null;
    } finally {
      if (mountedRef.current) setRoutingSave(null);
    }
  }

  async function handleSwitchSplitMode(mode: 'smart' | 'global') {
    if (mode === rawSplitMode || savingRouting) return;
    const next: RoutingSplitConfig = { ...splitCfg, mode };
    await saveRoutingConfig(
      next,
      mode === 'smart'
        ? '已切换至双轨智能分流：AI/风控锁死固定家宽，其余外网走极速线路'
        : '已切换至全局家宽模式：全部外网均走固定出口',
    );
  }

  async function handleAddCustomDomain(directDomain?: string) {
    if (savingRouting) return;
    const raw = (directDomain ?? domainInput).trim();
    if (!raw) return;
    const parts = parseDomainInput(raw);
    if (parts.length === 0) return;
    const { next, blockedBy } = moveToGuard(splitCfg, parts);
    if (blockedBy) {
      onToast(`直连白名单中的 ${blockedBy} 优先级更高，请先移出它再锁进固定出口`, true);
      return;
    }
    const prevCount = splitCfg.customDomains.length;
    const saved = await saveRoutingConfig(next, '');
    if (!saved) return;
    const added = saved.customDomains.length - prevCount;
    if (added <= 0) {
      if (directDomain) {
        const alreadySaved = saved.customDomains.some((d) => hostMatchesRuleDomain(directDomain, d));
        onToast(
          alreadySaved ? `${directDomain} 已在必走家宽名单中` : `${directDomain} 格式不受支持，无法加入自定义域名名单`,
          !alreadySaved,
        );
      } else {
        onToast('未添加有效新域名（请检查格式如 example.com）', true);
      }
      return;
    }
    if (!directDomain) setDomainInput('');
    onToast(`已将 ${parts.join(', ')} 锁定至固定家宽出口`);
  }

  async function handleRemoveCustomDomain(dom: string) {
    await saveRoutingConfig(removeFromGuard(splitCfg, [dom]), `已移除自定义域名 ${dom}`);
  }

  // 核心 AI 和风控域名由客户端拒绝，原因通过保存失败的提示直接显示。
  async function handleAddDirectDomain(directDomain?: string) {
    if (savingRouting) return;
    const parts = parseDomainInput(directDomain ?? directInput);
    if (parts.length === 0) return;
    const saved = await saveRoutingConfig(moveToDirect(splitCfg, parts), '');
    if (!saved) return;
    const ok = parts.filter((d) => saved.directDomains.includes(d));
    if (ok.length === 0) {
      onToast('未添加有效域名（请检查格式，如 example.com）', true);
      return;
    }
    if (!directDomain) setDirectInput('');
    onToast(`${ok.join(', ')} 及其子域名已改为直连`);
  }

  async function handleRemoveDirectDomain(dom: string) {
    const directDomains = splitCfg.directDomains.filter((d) => d !== dom);
    await saveRoutingConfig({ ...splitCfg, directDomains }, `已将 ${dom} 移出直连白名单`);
  }

  // 核心 AI 和风控域名必须走固定出口，点了也会被客户端拒绝，所以不提供按钮。
  function canBeDirect(host: string): boolean {
    const off = splitCfg.disabledGroups || [];
    return (
      !builtinGroups.some((g) => !off.includes(g.id) && hostMatchesAny(host, g.domains)) &&
      (off.includes(RISK_GROUP_ID) || !hostMatchesAny(host, riskDomains))
    );
  }

  // 监控列表里每个域名的"直连"操作。已经直连、已在白名单、IP 地址和被拦截的记录不显示。
  function renderDirectAction(host: string, track: string) {
    if (whitelistEntryFor(splitCfg, host)) return <span className="rt-pinned-badge direct">✓ 直连白名单</span>;
    if (!canBeDirect(host) || track === 'direct' || track === 'reject' || !host.includes('.') || /^\d+(\.\d+){3}$/.test(host)) return null;
    return (
      <button type="button" className="btn btn-sm" disabled={savingRouting} onClick={() => void handleAddDirectDomain(host)}>
        改为直连
      </button>
    );
  }

  // 开关决定名单里要不要提示国内域名，切换后重新读取，否则提示要等下次打开页面才更新。
  async function handleToggleDomestic() {
    if (savingRouting) return;
    setRoutingSave({ field: 'domestic' });
    const enabled = !domesticOn;
    try {
      await apiPost('/api/action', { action: 'setDomesticDirect', enabled });
      onToast(enabled ? '已开启国内网站自动直连' : '已关闭国内网站自动直连');
      await Promise.all([onRefreshState(), loadRouting()]);
    } catch (e) {
      onToast(e instanceof Error ? e.message : '设置失败', true);
    } finally {
      if (mountedRef.current) setRoutingSave(null);
    }
  }

  async function handleReleaseDomestic() {
    const count = domesticGuardDomains.length;
    await saveRoutingConfig(
      removeFromGuard(splitCfg, domesticGuardDomains),
      `已移出 ${count} 个国内域名，之后按国内规则自动直连`,
    );
  }

  async function handleSetAppPolicy(cand: AppCandidate, policy: PolicyKey) {
    if (policy === 'fast' && !hasFast) {
      onToast('当前订阅未包含单跳极速节点，请先同步订阅后再配置极速规则', true);
      return;
    }
    const existing = splitCfg.appRules.find((r) => sameAppRuleTarget(r, cand));
    const rest = splitCfg.appRules.filter((r) => !sameAppRuleTarget(r, cand));
    const isClaude = isClaudeCandidate(cand);
    const nextRules: AppRouteRule[] =
      policy === 'default' && !isClaude
        ? rest
        : [
            ...rest,
            {
              id: cand.id,
              name: cand.name,
              match: cand.match,
              matchBy: cand.matchBy,
              policy,
              includeChildren: policy === 'guard' ? (existing?.includeChildren ?? true) : false,
              networkLock: policy === 'guard' ? (existing?.networkLock ?? true) : false,
            },
          ];
    const polLabel =
      policy === 'guard'
        ? '必走家宽'
        : policy === 'fast'
          ? '极速线路'
          : policy === 'direct'
            ? '直连'
            : '默认分流';
    await saveRoutingConfig({ ...splitCfg, appRules: nextRules }, `${cand.name} 已切至「${polLabel}」并已热更新切流`);
  }

  async function handleToggleAppGuardFlag(cand: AppCandidate, field: 'includeChildren' | 'networkLock') {
    const curPol = currentPolicyForApp(cand);
    if (curPol !== 'guard') return;
    const flags = currentRuleFlagsForApp(cand);
    const nextInclude = field === 'includeChildren' ? !flags.includeChildren : flags.includeChildren;
    const nextLock = field === 'networkLock' ? !flags.networkLock : flags.networkLock;
    const rest = splitCfg.appRules.filter((r) => !sameAppRuleTarget(r, cand));
    const nextRule: AppRouteRule = {
      id: cand.id,
      name: cand.name,
      match: cand.match,
      matchBy: cand.matchBy,
      policy: 'guard',
      includeChildren: nextInclude,
      networkLock: nextLock,
    };
    const label = field === 'includeChildren' ? '同时应用于派生进程' : '网络锁';
    const nextVal = field === 'includeChildren' ? nextInclude : nextLock;
    await saveRoutingConfig(
      { ...splitCfg, appRules: [...rest, nextRule] },
      `${cand.name} 已${nextVal ? '开启' : '关闭'}「${label}」并热更新生效`,
      { appId: cand.id, field },
    );
  }

  async function handleAddCustomAppRule() {
    if (savingRouting) return;
    const m = customAppName.trim();
    if (!m) return;
    if (customAppPolicy === 'fast' && !hasFast) {
      onToast('当前订阅未包含单跳极速节点，请先同步订阅', true);
      return;
    }
    const isPath = m.includes('/') || m.includes('\\');
    const cleanedMatch = isPath ? m.replace(/[/\\]+$/, '') : m;
    if (!cleanedMatch) return;
    const rule: AppRouteRule = {
      id: `${isPath ? 'path' : 'name'}|${cleanedMatch.toLowerCase()}`,
      name: isPath ? cleanedMatch.split(/[\\/]/).pop() || cleanedMatch : cleanedMatch,
      match: cleanedMatch,
      matchBy: isPath ? 'path' : 'name',
      policy: customAppPolicy,
    };
    const rest = splitCfg.appRules.filter((r) => !sameAppRuleTarget(r, rule));
    const saved = await saveRoutingConfig({ ...splitCfg, appRules: [...rest, rule] }, '');
    if (!saved) return;
    const exists = saved.appRules.some(
      (r) => r.matchBy === rule.matchBy && r.match.toLowerCase() === rule.match.toLowerCase(),
    );
    if (!exists) {
      onToast('应用规则格式无效（不能包含逗号或控制字符）', true);
      return;
    }
    setCustomAppName('');
    onToast(`已添加应用规则：${rule.name}`);
  }

  async function handleControlMonitor(action: 'start' | 'stop' | 'clear') {
    if (monBusy) return;
    setMonBusy(true);
    try {
      const snap = (await apiPost<Record<string, unknown>>('/api/security/monitor', {
        action,
      })) as unknown as TrafficMonitorSnapshot;
      if (!mountedRef.current) return;
      setMonitor({
        enabled: !!snap.enabled,
        startedAt: snap.startedAt || 0,
        summary: snap.summary || { guard: 0, fast: 0, direct: 0, reject: 0, total: 0 },
        domains: Array.isArray(snap.domains) ? snap.domains : [],
        processes: Array.isArray(snap.processes) ? snap.processes : [],
        descendants: Array.isArray(snap.descendants) ? snap.descendants : [],
      });
      onToast(action === 'start' ? '已开启分流域名监控' : action === 'stop' ? '已暂停分流域名监控' : '已清空监控记录');
    } catch (e) {
      if (mountedRef.current) onToast(e instanceof Error ? e.message : '操作监控失败', true);
    } finally {
      if (mountedRef.current) setMonBusy(false);
    }
  }

  async function handleRunFullCheckup() {
    if (runningCheckup) return;
    if (!builtinOn) {
      onToast('请先启动内置加速内核后再进行体检', true);
      return;
    }
    setRunningCheckup(true);
    try {
      const rep = (await apiPost<Record<string, unknown>>('/api/security/checkup', {})) as unknown as LocalCheckupReport;
      if (!mountedRef.current) return;
      setCheckup(rep);
      setCheckupHistory((prev) => [rep, ...prev.filter((x) => x.checkedAt !== rep.checkedAt)].slice(0, 30));
      if (rep.ippure) setIppure(rep.ippure);
      const services = Array.isArray(rep.services) ? rep.services : [];
      const okCnt = services.filter((x) => x.status === 'ok').length;
      onToast(`全面体检完成：AI/流媒体 ${okCnt}/${services.length} 可用`);
      await onRefreshState();
      window.setTimeout(() => void loadCheckupStore(), 1200);
    } catch (e) {
      if (mountedRef.current) onToast(e instanceof Error ? e.message : '体检失败', true);
    } finally {
      if (mountedRef.current) setRunningCheckup(false);
    }
  }

  async function handleToggleSSFP() {
    if (toggling) return;
    const next = !ssfp.on;
    setSsfpPending(next);
    setToggling(true);
    try {
      onToast(next ? (c.ssfpAvailable ? '正在开启抗指纹…' : '正在同步最新订阅，完成后自动开启抗指纹…') : '正在关闭抗指纹…');
      await apiPost('/api/action', { action: 'setSSFPMode', enabled: next });
      onToast(next ? '抗指纹已开启' : '抗指纹已关闭');
      await onRefreshState();
      await loadData(false);
      if (ssfpTimerRef.current) window.clearTimeout(ssfpTimerRef.current);
      ssfpTimerRef.current = window.setTimeout(() => {
        if (!mountedRef.current) return;
        void onRefreshState();
        void loadData(false);
      }, 1500);
    } catch (e) {
      if (mountedRef.current) onToast(e instanceof Error ? e.message : '切换失败', true);
    } finally {
      if (mountedRef.current) {
        setSsfpPending(null);
        setToggling(false);
      }
    }
  }

  async function handleProbeNow() {
    if (probing) return;
    setProbing(true);
    try {
      await apiPost('/api/action', { action: 'probeExitGuard' });
      onToast('已发起固定出口实测，结果即将写入日志');
      if (probeTimerRef.current) window.clearTimeout(probeTimerRef.current);
      probeTimerRef.current = window.setTimeout(() => {
        void (async () => {
          try {
            await onRefreshState();
            await loadData(false);
          } finally {
            if (mountedRef.current) setProbing(false);
          }
        })();
      }, 1400);
    } catch (e) {
      if (mountedRef.current) {
        onToast(`探测失败：${e instanceof Error ? e.message : String(e)}`, true);
        setProbing(false);
      }
    }
  }

  async function handleSeverConns() {
    if (severing) return;
    setSevering(true);
    try {
      const res = await apiPost<{ closed?: number }>('/api/action', { action: 'severGuardConns' });
      onToast(`已断开 ${res.closed || 0} 条旧外网连接，新连接立即切流`);
      await loadData(false);
    } catch (e) {
      onToast(`切流失败：${e instanceof Error ? e.message : String(e)}`, true);
    } finally {
      if (mountedRef.current) setSevering(false);
    }
  }

  async function handleClearLogs() {
    if (clearingLogs) return;
    setClearingLogs(true);
    try {
      await apiPost('/api/security/events/clear', {});
      if (mountedRef.current) setEvents([]);
      onToast('已清空安全加固日志');
    } catch (e) {
      onToast(`清空失败：${e instanceof Error ? e.message : String(e)}`, true);
    } finally {
      if (mountedRef.current) setClearingLogs(false);
    }
  }

  function copyDomainText(host: string) {
    if (!host) return;
    navigator.clipboard
      ?.writeText(host)
      .then(() => onToast(`已复制域名 ${host}`))
      .catch(() => {});
  }

  function renderAppStatusSummary(stat: AggregatedAppTraffic | null, policy: PolicyKey) {
    if (policy === 'fast' && !smartMode) {
      return { tone: 'amber', text: '全局模式暂停' };
    }
    if (stat) {
      if (policy === 'guard') {
        return {
          tone: stat.guardHits > 0 ? '' : 'amber',
          text: stat.guardHits > 0 ? `✓ 家宽生效 · ${stat.guardHits} 次` : '待命中家宽',
        };
      }
      if (policy === 'fast') {
        return {
          tone: stat.fastHits > 0 ? 'blue' : '',
          text: stat.fastHits > 0 ? `✓ 极速生效 · ${stat.fastHits} 次` : `家宽优先 · ${stat.guardHits} 次`,
        };
      }
      if (policy === 'direct') {
        return {
          tone: stat.directHits > 0 ? 'direct' : 'amber',
          text: stat.directHits > 0 ? `✓ 直连生效 · ${stat.directHits} 次` : '待命中直连',
        };
      }
      const total = stat.guardHits + stat.fastHits + stat.directHits;
      const trackName =
        stat.lastTrack === 'guard_ssfp' || stat.lastTrack === 'guard'
          ? '家宽'
          : stat.lastTrack === 'fast'
            ? '极速'
            : stat.lastTrack === 'direct'
              ? '直连'
              : '拦截';
      return {
        tone: { 家宽: '', 极速: 'blue', 直连: 'direct', 拦截: 'muted' }[trackName],
        text: `实测走${trackName} · ${total || stat.activeCount} 次`,
      };
    }
    if (policy !== 'default') {
      return { tone: 'muted', text: '规则已生效 · 待请求' };
    }
    return null;
  }

  const fraudScore =
    effectiveIPPure?.ok && typeof effectiveIPPure.fraudScore === 'number'
      ? effectiveIPPure.fraudScore
      : null;
  const fraudTierIdx =
    fraudScore == null
      ? -1
      : fraudScore <= 15
        ? 0
        : fraudScore <= 25
          ? 1
          : fraudScore <= 50
            ? 2
            : fraudScore <= 75
              ? 3
              : 4;
  const fraudStrokeColor =
    fraudScore == null
      ? 'var(--border-strong)'
      : fraudScore <= 25
        ? 'var(--green)'
        : fraudScore <= 50
          ? 'var(--accent)'
          : fraudScore <= 75
            ? 'var(--amber)'
            : 'var(--red)';
  const fraudToneClass =
    fraudScore == null
      ? 'tone-gray'
      : fraudScore <= 25
        ? ''
        : fraudScore <= 50
          ? 'tone-blue'
          : fraudScore <= 75
            ? 'tone-amber'
            : 'tone-red';
  const gaugeRadius = 27;
  const gaugeCircumference = 2 * Math.PI * gaugeRadius;
  const riskRatio = fraudScore == null ? 0 : Math.max(0.03, Math.min(1, fraudScore / 100));
  const gaugeOffset = gaugeCircumference * (1 - riskRatio);
  const fraudTiers = [
    { label: '0–15 极纯净', tone: 'green' },
    { label: '16–25 优秀', tone: 'green' },
    { label: '26–50 良好', tone: 'blue' },
    { label: '51–75 一般', tone: 'amber' },
    { label: '76–100 高风险', tone: 'red' },
  ] as const;

  const views = laneViews(state || {});
  const fastNow = fastNodeName(state || {}) || fastNode.replace(/^Hop\s*·\s*/i, '').trim();
  const fastMs = (state?.fastRoutes || []).find((r) => r.name === fastNow)?.delayMs || 0;
  const guardMs = state?.delayMs || (effectiveIPPure?.ok ? effectiveIPPure.guardDelayMs : 0) || 0;
  const withMs = (name: string, ms: number) => [name, ms > 0 ? `${ms} ms` : ''].filter(Boolean).join(' · ');
  const laneStatus = (id: LaneId) => views.find((v) => v.id === id)?.status || 'off';
  const laneCards = [
    {
      id: 'guard' as const,
      tone: 'a',
      title: '固定家宽',
      status: laneStatus('guard'),
      line1: withMs(realExit, guardMs),
      line2: state?.node ? `经 ${state.node}` : smartMode ? 'AI 与风控网站' : '全部国外网站',
      count: monitor.summary.guard,
      curve: 'M0 58C60 58 70 22 150 22',
    },
    {
      id: 'fast' as const,
      tone: 'b',
      title: '极速线路',
      status: laneStatus('fast'),
      line1: smartMode ? withMs(fastNow || '自动选择', fastMs) : '全局家宽模式下不使用',
      line2: smartMode ? (state?.fastFixed ? '手动锁定' : '自动择优') : '切到智能分流后启用',
      count: monitor.summary.fast,
      curve: 'M0 58C60 58 70 38 150 38',
    },
    {
      id: 'direct' as const,
      tone: 'c',
      title: '直连',
      status: laneStatus('direct'),
      line1: '国内网站与白名单',
      line2: `白名单 ${splitCfg.directDomains.length} 个域名`,
      count: monitor.summary.direct,
      curve: 'M0 20C60 20 70 46 150 46',
    },
  ];

  const activeOverseasCount = cntSSFP + cntVless + cntFast + cntReject;
  const totalBuiltinDomains = useMemo(
    () => builtinGroups.reduce((acc, g) => acc + g.domains.length, 0),
    [builtinGroups],
  );

  // Per-domain & per-group live trigger stats (which apps triggered, how many times, and exact timestamp)
  const customDomainHitMap = useMemo(() => {
    const map = new Map<string, RuleDomainHitSummary>();
    for (const d of splitCfg.customDomains) {
      map.set(d, summarizeDomainHits(d, monitor.processes, monitor.domains));
    }
    return map;
  }, [splitCfg.customDomains, monitor.processes, monitor.domains]);

  const builtinGroupHitMap = useMemo(() => {
    const map = new Map<string, BuiltinGroupHitSummary>();
    for (const g of builtinGroups) {
      let totalHits = 0;
      let lastSeen = 0;
      const appAgg = new Map<string, RuleAppHit>();
      const byDomain = new Map<string, RuleDomainHitSummary>();
      for (const dom of g.domains) {
        const sDom = summarizeDomainHits(dom, monitor.processes, monitor.domains);
        byDomain.set(dom, sDom);
        if (sDom.hits > 0) {
          totalHits += sDom.hits;
          if (sDom.lastSeen > lastSeen) lastSeen = sDom.lastSeen;
          for (const a of sDom.apps) {
            const prev = appAgg.get(a.app);
            if (!prev) {
              appAgg.set(a.app, { ...a });
            } else {
              prev.hits += a.hits;
              if (a.lastSeen > prev.lastSeen) prev.lastSeen = a.lastSeen;
            }
          }
        }
      }
      const apps = Array.from(appAgg.values()).sort((a, b) => {
        if (b.lastSeen !== a.lastSeen) return b.lastSeen - a.lastSeen;
        return b.hits - a.hits;
      });
      map.set(g.id, { totalHits, lastSeen, apps, byDomain });
    }
    return map;
  }, [builtinGroups, monitor.processes, monitor.domains]);

  // 没选固定出口时只展示这两个页签，查看规则和写备注都不依赖出口保护。
  const localSelected = tab === 'rules' || (!servicesAllowed && tab !== 'subscription');
  const ruleTabs = (
    <>
      <button type="button" role="tab" aria-selected={localSelected} className={`sec-tab${localSelected ? ' active' : ''}`} onClick={() => setTab('rules')}>
        自定义规则
        {servicesAllowed && splitCfg.localRules?.length ? <span className="sec-tab-num">{splitCfg.localRules.length}</span> : null}
      </button>
      <button type="button" role="tab" aria-selected={tab === 'subscription'} className={`sec-tab${tab === 'subscription' ? ' active' : ''}`} onClick={() => setTab('subscription')}>
        订阅规则
      </button>
    </>
  );
  const rulePanel = localSelected ?
    <LocalRulesPanel profiles={state?.profiles} onToast={onToast} onSaved={loadRouting} /> :
    tab === 'subscription' ? <SubscriptionRulesPanel key={state?.profiles?.activeId} profiles={state?.profiles} onToast={onToast} /> : null;
  const ruleCard = (
    <div className="card lr-card">
      <div className="sec-tabbar" role="tablist">{ruleTabs}</div>
      <div className="sec-wb-body">{rulePanel}</div>
    </div>
  );

  if (!servicesAllowed && isCustomProfile) {
    return (
      <section className="content">
        <LocalExitCard
          profiles={state?.profiles}
          onChanged={onRefreshState}
          onToast={onToast}
          onSwitchSmartRealm={!state?.profiles?.localOnly && state?.profiles?.smartRealmReady ? onSwitchSmartRealm : undefined}
          switching={switchingProfile}
        />
        {ruleCard}
      </section>
    );
  }

  if (!servicesAllowed && state?.profiles?.localOnly) {
    const saved = !!state.profiles.profiles?.length;
    return (
      <section className="content">
        <div className="card lx-strip">
          <div className="lx-strip-main">
            <span className="pill pill-amber">未保护</span>
            <span className="lx-strip-text">可先编写分流规则。{saved ? "选择已保存的订阅" : "导入订阅"}后，再选择固定出口。</span>
          </div>
          <div className="lx-strip-actions">
            <button type="button" className="btn btn-sm btn-primary" onClick={saved ? () => onSelectTab('nodes') : onImport}>
              {saved ? '选择订阅' : '导入订阅'}
            </button>
          </div>
        </div>
        {ruleCard}
      </section>
    );
  }

  if (!servicesAllowed) {
    return (
      <section className="content">
        <div className="card lx-strip">
          <div className="lx-strip-main">
            <span className="lx-strip-text">{accountStatus(state?.profiles)}。可在「节点」查看同步状态，或导入自己的订阅后设置固定出口。</span>
          </div>
          <div className="lx-strip-actions">
            <button type="button" className="btn btn-sm" onClick={() => onSelectTab('nodes')}>查看订阅</button>
            <button type="button" className="btn btn-sm btn-primary" onClick={onImport}>导入订阅</button>
          </div>
        </div>
        {ruleCard}
      </section>
    );
  }

  return (
    <section className="content">
      {isCustomProfile ? <LocalExitCard profiles={state?.profiles} onChanged={onRefreshState} onToast={onToast} /> : null}
      {!isCustomProfile && state?.profiles?.selfHosted ? (
        <SelfExitCard
          expected={c.expectedExit}
          current={c.exitGuardLastIP}
          fromServer={state.profiles.exitFromServer}
          onChanged={onRefreshState}
          onToast={onToast}
        />
      ) : null}
      <div className="sec-controls">
        <div className="sec-controls-note">
          {smartDegraded ? <span className="pill pill-amber">订阅里没有极速节点</span> : !builtinOn ? <span className="pill pill-gray">内置内核未启动</span> : null}
          <span>
            {smartMode
              ? isCustomProfile
                ? 'AI 和风控网站锁定家宽，其他网站按订阅原来的规则走'
                : 'AI 和风控网站锁定家宽，其他国外网站走极速线路'
              : smartDegraded
                ? '暂时全部走固定家宽，同步最新订阅后恢复智能分流'
                : isCustomProfile
                  ? '除订阅里默认直连、拦截的网站外，全部走固定家宽'
                  : '所有国外网站都走固定家宽'}
          </span>
        </div>
        <div
          className="seg-tabs"
          data-tip={
            isCustomProfile
              ? '智能分流：AI、风控网站和锁定的应用走固定家宽，其余按订阅原来的规则走\n全局家宽：除直连和拦截外，全部走固定家宽'
              : hasFast
              ? '智能分流：AI 和风控网站走固定家宽，其余走极速线路\n全局家宽：国外网站全部走固定家宽'
              : '当前订阅没有极速节点，同步最新订阅后才能开启智能分流'
          }
        >
          <button
            type="button"
            className={`seg-btn${smartMode ? ' active' : ''}`}
            disabled={savingRouting || (!hasFast && rawSplitMode !== 'smart')}
            onClick={() => void handleSwitchSplitMode('smart')}
          >
            智能分流
          </button>
          <button
            type="button"
            className={`seg-btn${!smartMode ? ' active' : ''}`}
            disabled={savingRouting}
            onClick={() => void handleSwitchSplitMode('global')}
          >
            全局家宽
          </button>
        </div>
        <div className="sec-hero-right" data-tip={ssfp.tip}>
          <span className="host-toggle-label">抗指纹</span>
          <Switch busy={toggling}
            checked={ssfp.on}
            aria-label="切换抗指纹伪装模式"
            disabled={ssfp.disabled || toggling}
            onClick={handleToggleSSFP}
          />
        </div>
      </div>

      {/* 三条线路：既是概况，也是域名列表的筛选 */}
      <div className="lane-cards">
        {laneCards.map((card) => {
          const picked = tab === 'traffic' && trafficView === 'domains' && monTrackFilter === card.id;
          return (
            <button
              key={card.id}
              type="button"
              className={`lane-card tone-${card.tone} ${card.status}`}
              aria-pressed={picked}
              data-tip={picked ? '再点一次显示全部线路' : `查看走${card.title}的域名`}
              onClick={() => {
                setTab('traffic');
                setTrafficView('domains');
                setMonTrackFilter(picked ? 'all' : card.id);
              }}
            >
              <b>
                {card.title}
                {card.status === 'blocked' ? <span className="pill pill-xs pill-controlled">已熔断</span> : null}
              </b>
              <small>{card.line1}</small>
              <small>{card.line2}</small>
              <span className="lane-card-num">
                {card.count}
                <i>个域名</i>
              </span>
              <svg viewBox="0 0 150 62" preserveAspectRatio="none" aria-hidden="true">
                <path d={card.curve} vectorEffect="non-scaling-stroke" />
              </svg>
            </button>
          );
        })}
      </div>

      {/* Cohesive 3-Tab Workbench */}
      <div className="sec-wb-card">
        <div className="sec-tabbar" role="tablist">
          <button type="button" role="tab" aria-selected={tab === 'checkup'} className={`sec-tab${tab === 'checkup' ? ' active' : ''}`} onClick={() => setTab('checkup')}>
            出口体检
          </button>
          <button type="button" role="tab" aria-selected={tab === 'traffic'} className={`sec-tab${tab === 'traffic' ? ' active' : ''}`} onClick={() => setTab('traffic')}>
            应用与域名
            {monitor.enabled ? <span className="sec-live-dot" title="实时监控中" /> : null}
            {monitor.summary.total > 0 ? <span className="sec-tab-num">{monitor.summary.total}</span> : null}
          </button>
          {ruleTabs}
          <button type="button" role="tab" aria-selected={tab === 'activity'} className={`sec-tab${tab === 'activity' ? ' active' : ''}`} onClick={() => setTab('activity')}>
            连接与日志
            <span className="sec-tab-num">{activeOverseasCount}</span>
          </button>
        </div>

        <div className="sec-wb-body">
          {/* ==================== TAB 1: IPPure Purity & Local Checkup ==================== */}
          {tab === 'checkup' ? (
            <>
              <div className="chk-hero">
                <div className="chk-hero-left">
                  <div
                    className="chk-gauge"
                    data-tip="IPPure 风险分（满分 100，越低越纯净）：0–15 极纯净 · 16–25 优秀 · 26–50 良好 · 51–75 一般 · 76–100 高风险"
                  >
                    <svg width={66} height={66} viewBox="0 0 66 66">
                      <circle cx="33" cy="33" r={gaugeRadius} fill="none" stroke="var(--border)" strokeWidth="4.5" />
                      <circle
                        cx="33"
                        cy="33"
                        r={gaugeRadius}
                        fill="none"
                        stroke={fraudStrokeColor}
                        strokeWidth="4.5"
                        strokeLinecap="round"
                        strokeDasharray={gaugeCircumference}
                        strokeDashoffset={gaugeOffset}
                        style={{ transition: 'stroke-dashoffset 0.4s ease' }}
                      />
                    </svg>
                    <div className="chk-gauge-center">
                      <span className="chk-gauge-val">
                        <span className="chk-gauge-num" style={{ color: fraudScore == null ? 'var(--muted)' : fraudStrokeColor }}>
                          {fraudScore != null ? fraudScore : '—'}
                        </span>
                        {fraudScore != null ? <span className="chk-gauge-den">/100</span> : null}
                      </span>
                      <span className="chk-gauge-lbl">风险分</span>
                    </div>
                  </div>

                  <div className="chk-hero-info">
                    <div className="chk-hero-iprow">
                      <span className="chk-hero-ip">{effectiveIPPure?.ok ? effectiveIPPure.ip : realExit}</span>
                      {effectiveIPPure?.ok ? (
                        <span className={`chk-verdict ${fraudToneClass}`}>
                          <span className={`sec-dot ${fraudScore != null && fraudScore <= 25 ? 'green' : fraudScore != null && fraudScore <= 50 ? 'blue' : fraudScore != null && fraudScore <= 75 ? 'amber' : 'red'}`} />
                          {effectiveIPPure.grade} · {effectiveIPPure.isResidential ? '原生住宅' : '非住宅'} · {effectiveIPPure.isBroadcast ? '广播 IP' : '非广播'}
                        </span>
                      ) : (
                        <span className="chk-verdict tone-gray">
                          {loadingIPPure ? '正在查询 IPPure…' : effectiveIPPure?.error || '待检测'}
                        </span>
                      )}
                    </div>
                    <div className="chk-hero-meta">
                      {effectiveIPPure?.ok ? (
                        [
                          effectiveIPPure.org || '',
                          effectiveIPPure.asn ? `AS${effectiveIPPure.asn}` : '',
                          `${effectiveIPPure.city || ''}${effectiveIPPure.region ? `, ${effectiveIPPure.region}` : ''}${effectiveIPPure.countryCode ? ` (${effectiveIPPure.countryCode})` : ''}`.trim(),
                          typeof effectiveIPPure.latencyMs === 'number' && effectiveIPPure.latencyMs > 0 ? `${effectiveIPPure.latencyMs} ms` : '',
                          effectiveIPPure.checkedAt ? fmtAgo(effectiveIPPure.checkedAt) : '',
                        ]
                          .filter(Boolean)
                          .map((seg, idx) => (
                            <span key={idx} className="chk-meta-item">{seg}</span>
                          ))
                      ) : (
                        <span>经本机代理实时查询 IPPure 纯净度（满分 100，风险分越低越纯净）</span>
                      )}
                    </div>
                    <div className="chk-hero-scale">
                      <span className="chk-scale-prefix">风险分 0–100（越低越纯净）：</span>
                      {fraudTiers.map((t, idx) => (
                        <span
                          key={t.label}
                          className={`chk-scale-item${fraudTierIdx === idx ? ` active tone-${t.tone}` : ''}`}
                        >
                          {t.label}
                        </span>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="chk-hero-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={loadingIPPure || !builtinOn}
                    onClick={() => void fetchIPPure(true)}
                  >
                    {loadingIPPure ? '测速中…' : '重测 IP'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={runningCheckup || !builtinOn}
                    onClick={() => void handleRunFullCheckup()}
                  >
                    {runningCheckup ? '体检中…' : '全面体检'}
                  </button>
                  {canSync && state?.webConsoleAvailable ? (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => onAction('open', '正在浏览器打开网页版 Checkup…', { path: '/checkup' })}
                      data-tip="打开 Web 控制台完整版网络透视（含浏览器指纹与缓冲膨胀测速）"
                    >
                      网页版 ↗
                    </button>
                  ) : null}
                </div>
              </div>

              {checkup || syncStatus?.persisted ? (
                <div className="chk-snap-bar">
                  <div className="chk-snap-pills">
                    <span className="chk-snap-lbl">体检快照 {checkupHistory.length}</span>
                    {checkupHistory.slice(0, 5).map((snap, idx) => {
                      const active = checkup?.checkedAt === snap.checkedAt;
                      return (
                        <button
                          key={snap.checkedAt}
                          type="button"
                          className={`chk-snap-pill${active ? ' active' : ''}`}
                          onClick={() => setCheckup(snap)}
                          title={`查看 ${fmtHMS(snap.checkedAt)} 体检快照（${snap.splitMode === 'smart' ? '智能分流' : '全局家宽'}）`}
                        >
                          {idx === 0 ? `最新 · ${fmtHMS(snap.checkedAt)}` : fmtHMS(snap.checkedAt)}
                        </button>
                      );
                    })}
                  </div>
                  <span
                    className={`chk-sync-status${canSync && syncStatus?.lastSyncedAt ? ' ok' : ''}`}
                    title={
                      !canSync ? '使用本地订阅时不向账号服务器同步体检数据' : syncStatus?.lastSyncError
                        ? `云端同步重试中：${syncStatus.lastSyncError}`
                        : syncStatus?.lastSyncedAt
                          ? `本地快照与域名/应用遥测已持久化，并已上报至 Web 控制台（最近同步 ${fmtHMS(syncStatus.lastSyncedAt)}）`
                          : '本地已持久化留存，升级或重启不会丢失'
                    }
                  >
                    {!canSync ? (syncStatus?.persisted ? '已保存在本机' : '仅本机') : syncStatus?.lastSyncedAt
                      ? `已留存 · 云端同步 ${fmtHMS(syncStatus.lastSyncedAt)}`
                      : syncStatus?.persisted
                        ? '已留存本地 · 自动上报云端中'
                        : '自动持久化留存'}
                  </span>
                </div>
              ) : null}

              {!checkup ? (
                <div className="chk-preview-grid">
                  <div className="chk-preview-tile">
                    <div className="chk-preview-title">AI 与服务解锁</div>
                    <div className="chk-preview-desc">实测 Claude / ChatGPT / Gemini / Cursor / GitHub / Netflix 等 10 项可达性</div>
                  </div>
                  <div className="chk-preview-tile">
                    <div className="chk-preview-title">双轨命中核验</div>
                    <div className="chk-preview-desc">逐项标注实际走「固定家宽」还是「极速线路」，防止静默绕道</div>
                  </div>
                  <div className="chk-preview-tile">
                    <div className="chk-preview-title">DNSBL 黑名单</div>
                    <div className="chk-preview-desc">经 DoH 核查 Spamhaus / Barracuda / SpamCop / DroneBL 等 5 家黑名单</div>
                  </div>
                  <div className="chk-preview-tile">
                    <div className="chk-preview-title">六重防泄漏与防套娃</div>
                    <div className="chk-preview-desc">核验固定出口、DNS 防泄漏、IPv6 阻断、国内直连、熔断守卫与代理环境冲突</div>
                  </div>
                </div>
              ) : (
                <>
                  <div className="chk-section-head">
                    <span>防泄漏与黑名单核验</span>
                    <span className="chk-section-sub" style={{ color: checkup.listedCount === 0 ? 'var(--green)' : 'var(--red)' }}>
                      DNSBL 黑名单 {checkup.listedCount} / {(checkup.blacklists || []).length || 5} 命中
                    </span>
                  </div>
                  <div className="chk-leak-grid">
                    {(checkup.leaks || []).map((lk) => {
                      const isUnknown = lk.status === 'unknown';
                      const cls = lk.ok ? '' : isUnknown ? ' warn' : ' bad';
                      const dot = lk.ok ? 'green' : isUnknown ? 'amber' : 'red';
                      const stateText = lk.ok ? '通过' : isUnknown ? '未知' : '异常';
                      return (
                        <div key={lk.id} className={`chk-leak-item${cls}`}>
                          <div className="chk-leak-top">
                            <span className={`sec-dot ${dot}`} />
                            <span>{lk.label}</span>
                            <span className="chk-leak-state">{stateText}</span>
                          </div>
                          <div className="chk-leak-detail">{lk.detail}</div>
                        </div>
                      );
                    })}
                  </div>

                  <div className="chk-section-head">
                    <span>AI 与主流服务解锁（本机真实代理实测）</span>
                    <span className="chk-section-sub">
                      可用 {(checkup.services || []).filter((x) => x.status === 'ok').length} / {(checkup.services || []).length}
                    </span>
                  </div>
                  <div className="chk-svc-grid">
                    {(checkup.services || []).map((sv) => {
                      const dotCls = sv.status === 'ok' ? 'green' : sv.status === 'blocked' ? 'red' : 'amber';
                      const isGuard = sv.track === 'guard';
                      return (
                        <div key={sv.id} className="chk-svc-card">
                          <div className="chk-svc-left">
                            <div className="chk-svc-name">
                              <span className={`sec-dot ${dotCls}`} />
                              <span>{sv.name}</span>
                            </div>
                            <div className="chk-svc-note" title={sv.note}>{sv.note}</div>
                          </div>
                          <div className="chk-svc-right">
                            <span className={`chk-svc-track${isGuard ? '' : ' fast'}`}>
                              {isGuard ? '固定家宽' : sv.track === 'direct' ? '直连' : '极速线路'}
                            </span>
                            <span className="chk-svc-ms">{sv.latencyMs > 0 ? `${sv.latencyMs} ms` : '—'}</span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </>
          ) : null}

          {/* ==================== TAB 2: Unified Apps + Per-App Domains + Domain Monitor + Rules ==================== */}
          {tab === 'traffic' ? (
            <>
              {/* Unified Sub-View Bar + Live Monitor Controls */}
              <div className="sec-submode-bar">
                <div className="seg-tabs">
                  <button
                    type="button"
                    className={`seg-btn${trafficView === 'apps' ? ' active' : ''}`}
                    onClick={() => setTrafficView('apps')}
                  >
                    按应用 {appGroupCounts.all}
                  </button>
                  <button
                    type="button"
                    className={`seg-btn${trafficView === 'domains' ? ' active' : ''}`}
                    onClick={() => setTrafficView('domains')}
                  >
                    按域名 {monitor.summary.total}
                  </button>
                  <button
                    type="button"
                    className={`seg-btn${trafficView === 'rules' ? ' active' : ''}`}
                    onClick={() => setTrafficView('rules')}
                  >
                    域名名单 {splitCfg.directDomains.length + splitCfg.customDomains.length + totalBuiltinDomains}
                  </button>
                </div>

                <div className="sec-bar-right">
                  {trafficView !== 'rules' ? (
                    <input
                      type="text"
                      className="search-input rt-search"
                      autoComplete="off"
                      autoCorrect="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      placeholder={trafficView === 'apps' ? '搜索应用或请求的域名…' : '搜索域名、应用或规则…'}
                      value={trafficSearch}
                      onChange={(e) => setTrafficSearch(e.target.value)}
                    />
                  ) : null}
                  {trafficView !== 'rules' ? (
                    <>
                      <button
                        type="button"
                        className={`btn btn-sm${monitor.enabled ? '' : ' btn-primary'}`}
                        disabled={monBusy}
                        onClick={() => void handleControlMonitor(monitor.enabled ? 'stop' : 'start')}
                      >
                        {monitor.enabled ? '暂停监控' : '开启监控'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={monBusy || (monitor.domains.length === 0 && monitor.processes.length === 0)}
                        onClick={() => void handleControlMonitor('clear')}
                      >
                        清空统计
                      </button>
                    </>
                  ) : null}
                </div>
              </div>

              {/* VIEW A: Per-App Grouped List with Click-to-Expand Requested Domains Drawer */}
              {trafficView === 'apps' ? (
                <>
                  <div className="sec-bar">
                    <div className="sec-bar-left">
                      {(
                        [
                          ['all', `全部 ${appGroupCounts.all}`, ''],
                          ['guard', `必走家宽 ${appGroupCounts.guard}`, 'guard'],
                          ['fast', `极速线路 ${appGroupCounts.fast}`, ''],
                          ['direct', `直连 ${appGroupCounts.direct}`, ''],
                          ['default', `默认分流 ${appGroupCounts.default}`, ''],
                        ] as const
                      ).map(([k, lbl, tone]) => (
                        <button
                          key={k}
                          type="button"
                          className={`sec-filter-chip${appPolicyFilter === k ? ' active' : ''}${tone ? ` ${tone}` : ''}`}
                          onClick={() => setAppPolicyFilter(k)}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                    <button type="button" className="btn btn-sm" onClick={() => void loadRouting()}>
                      扫描应用
                    </button>
                  </div>

                  {groupedAppSections.length === 0 ? (
                    <div className="empty-card">
                      <div className="empty-title">当前筛选下暂无匹配应用</div>
                      <div className="empty-sub">可在下方手动输入进程名或应用路径添加分流规则。</div>
                    </div>
                  ) : (
                    groupedAppSections.map((sec) => (
                      <div key={sec.key} className="rt-group-section">
                        <div className="rt-group-head">
                          <div className="rt-group-head-left">
                            <span className={`sec-dot ${sec.key === 'guard' ? 'green' : sec.key === 'fast' ? 'blue' : ''}`} />
                            <span>{sec.title}</span>
                            <span className="rt-group-cnt">{sec.items.length}</span>
                          </div>
                          <span style={{ fontSize: 11, fontWeight: 400, color: 'var(--muted)' }}>{sec.hint}</span>
                        </div>
                        <div className="rt-app-list">
                          {sec.items.map((cand) => {
                            const cur = currentPolicyForApp(cand);
                            const isClaude = isClaudeCandidate(cand);
                            const flags = currentRuleFlagsForApp(cand);
                            const pendingFlag = routingSave && 'appId' in routingSave && routingSave.appId === cand.id
                              ? routingSave.field : null;
                            const appDescs = cur === 'guard' ? descendantsForApp(cand) : [];
                            const uniqueDescNames = Array.from(new Set(appDescs.map((d) => d.childName)));
                            const stat = appStatsMap.get(cand.id) || null;
                            const status = renderAppStatusSummary(stat, cur);
                            const isOpen = !!expandedApps[cand.id];
                            const hostCount = stat ? stat.hosts.length : 0;
                            const thirdPartyCount = isClaude && stat
                              ? stat.hosts.filter((h) => h.claudeThirdParty || (!isAnthropicOfficialHost(h.host) && !isLocalHostOrIP(h.host))).length
                              : 0;

                            return (
                              <div key={cand.id} className={`rt-app-item${isOpen ? ' expanded' : ''}${isClaude ? ' claude-locked' : ''}`}>
                                <div className="rt-app-row" onClick={() => toggleAppExpanded(cand.id)}>
                                  <div className="rt-app-left">
                                    <span className="rt-chevron" aria-hidden="true">
                                      <svg viewBox="0 0 16 16" width={12} height={12} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <polyline points="6 4 10 8 6 12" />
                                      </svg>
                                    </span>
                                    <div className="rt-app-info">
                                      <div className="rt-app-name">
                                        <span>{cand.name}</span>
                                        {isClaude && cur === 'guard' ? (
                                          <span
                                            className="rt-claude-badge"
                                            title="Claude 系列默认必走固定家宽，右侧可随时按需切换策略或调整派生进程/网络锁"
                                          >
                                            默认家宽
                                          </span>
                                        ) : null}
                                        {cand.running || (stat && stat.activeCount > 0) ? (
                                          <span className="sec-dot green" title="运行中" />
                                        ) : null}
                                        {status ? (
                                          <span className={`rt-app-status${status.tone ? ` ${status.tone}` : ''}`}>
                                            {status.text}
                                          </span>
                                        ) : null}
                                        {hostCount > 0 ? (
                                          <span className="rt-app-meta-inline">
                                            · {hostCount} 域名
                                          </span>
                                        ) : null}
                                        {thirdPartyCount > 0 ? (
                                          <span
                                            className="rt-app-tp-inline"
                                            title={`已通过进程级铁锁将 ${thirdPartyCount} 个 Claude 第三方外部域名全部锁进固定家宽`}
                                          >
                                            · {thirdPartyCount} 第三方强锁
                                          </span>
                                        ) : null}
                                      </div>
                                      <div className="rt-app-match" title={cand.match}>
                                        <span className="rt-app-match-path">{cand.match}</span>
                                        {cur === 'guard' && (flags.includeChildren || flags.networkLock) ? (
                                          <span className="rt-app-match-flags">
                                            {' · '}
                                            {[
                                              flags.includeChildren ? `派生进程${uniqueDescNames.length > 0 ? `(${uniqueDescNames.length})` : ''}` : '',
                                              flags.networkLock ? '网络锁' : '',
                                            ]
                                              .filter(Boolean)
                                              .join(' · ')}
                                          </span>
                                        ) : null}
                                      </div>
                                    </div>
                                  </div>

                                  <div className="seg-tabs rt-app-seg" onClick={(e) => e.stopPropagation()}>
                                    {(
                                      [
                                        ['default', '默认'],
                                        ['guard', '必走家宽'],
                                        ['fast', '极速'],
                                        ['direct', '直连'],
                                      ] as const
                                    ).map(([pk, pl]) => (
                                      <button
                                        key={pk}
                                        type="button"
                                        disabled={savingRouting || (pk === 'fast' && !hasFast && cur !== 'fast')}
                                        className={`seg-btn${cur === pk ? ' active' : ''}${pk === 'guard' && cur === pk ? ' guard-on' : ''}`}
                                        onClick={() => void handleSetAppPolicy(cand, pk)}
                                      >
                                        {pl}
                                      </button>
                                    ))}
                                  </div>
                                </div>

                                {isOpen ? (
                                  <div className="rt-drawer">
                                    {cur === 'guard' ? (
                                      <div className="rt-guard-bar">
                                        <label
                                          className={`rt-guard-toggle${flags.locked ? ' locked' : ''}`}
                                          title="该应用启动的派生子进程（如 MCP Server / Node / Python / Helper）同步继承固定家宽与拦截保护"
                                        >
                                          <span className="rt-guard-toggle-label">同时应用于派生进程</span>
                                          <Switch compact
                                            checked={flags.includeChildren}
                                            busy={pendingFlag === 'includeChildren'}
                                            disabled={savingRouting || flags.locked}
                                            onClick={() => void handleToggleAppGuardFlag(cand, 'includeChildren')}
                                          />
                                        </label>

                                        <span className="rt-guard-sep" aria-hidden="true" />

                                        <label
                                          className={`rt-guard-toggle${flags.locked ? ' locked' : ''}`}
                                          title="开启后强制阻断 UDP/443 QUIC，出口异常触发熔断拒网，后台守卫自动切断任何偏离家宽的外网连接"
                                        >
                                          <span className="rt-guard-toggle-label">网络锁</span>
                                          <Switch compact
                                            checked={flags.networkLock}
                                            busy={pendingFlag === 'networkLock'}
                                            disabled={savingRouting || flags.locked}
                                            onClick={() => void handleToggleAppGuardFlag(cand, 'networkLock')}
                                          />
                                        </label>

                                        {flags.locked ? (
                                          <span className="rt-guard-lock-hint">Claude 全系强锁</span>
                                        ) : null}
                                      </div>
                                    ) : null}

                                    {cur === 'guard' && uniqueDescNames.length > 0 ? (
                                      <div className="rt-desc-strip">
                                        <span className="rt-desc-label">活跃派生进程 ({appDescs.length})</span>
                                        {uniqueDescNames.slice(0, 6).map((dn) => (
                                          <span key={dn} className="rt-desc-pill">
                                            {dn}
                                          </span>
                                        ))}
                                        {uniqueDescNames.length > 6 ? (
                                          <span className="rt-desc-more">+{uniqueDescNames.length - 6}</span>
                                        ) : null}
                                      </div>
                                    ) : null}

                                    {stat && stat.hosts.length > 0 ? (
                                      <>
                                        <div className="rt-drawer-head">
                                          <span>
                                            {stat.hosts.length} 个域名 · 家宽 {stat.guardHits} / 极速 {stat.fastHits} / 直连 {stat.directHits}
                                          </span>
                                          <span>
                                            ↓ {fmtBytes(stat.totalDownload)} · ↑ {fmtBytes(stat.totalUpload)}
                                          </span>
                                        </div>
                                        <div className="rt-drawer-list">
                                          {stat.hosts.map((h) => {
                                            const meta = trackBadgeMeta(h.track);
                                            const isGuard = h.track === 'guard_ssfp' || h.track === 'guard';
                                            const isPinned = isHostPinnedToGuard(h.host);
                                            const isThirdPartyClaude = isClaude && (h.claudeThirdParty || (!isAnthropicOfficialHost(h.host) && !isLocalHostOrIP(h.host)));
                                            const isLeakedClaude = isClaude && (h.track === 'fast' || (h.track === 'direct' && !isLocalHostOrIP(h.host)));
                                            const canPin = !isGuard && !isPinned && h.track !== 'reject' && h.host.includes('.') && !/^\d+\.\d+\.\d+\.\d+$/.test(h.host);
                                            return (
                                              <div
                                                key={`${h.track}|${h.host}`}
                                                className={`rt-drawer-row${isLeakedClaude ? ' claude-leak-warn' : isThirdPartyClaude ? ' claude-thirdparty' : ''}`}
                                              >
                                                <div className="rt-drawer-left">
                                                  <div className="rt-drawer-top">
                                                    <span className={`ev-badge ${meta.cls}`}>{meta.label}</span>
                                                    <span className="mon-host-group">
                                                      <span className="mon-host" title={`${h.host}（点击复制）`} onClick={() => copyDomainText(h.host)}>
                                                        {h.host}
                                                      </span>
                                                      {h.activeCount > 0 ? <span className="sec-dot green" title="活跃连接" /> : null}
                                                    </span>
                                                    {isLeakedClaude ? (
                                                      <span
                                                        className="rt-claude-warn-badge"
                                                        title={
                                                          h.activeCount === 0
                                                            ? '历史偏离记录（旧连接已被强制切断）；新请求现已通过强锁规则全部走固定家宽'
                                                            : '检测到偏离家宽的连接，后台网络锁守卫正在强制切断并回拉至固定家宽'
                                                        }
                                                      >
                                                        {h.activeCount === 0 ? '历史偏离 · 已拦截' : '偏离已拦截'}
                                                        {h.claudeIntercepted ? ` ${h.claudeIntercepted}次` : ''}
                                                      </span>
                                                    ) : isThirdPartyClaude ? (
                                                      <span
                                                        className="rt-claude-tp-badge"
                                                        title="由 Claude 进程发起的外部第三方域名，已通过进程级铁锁强制拦截走固定家宽，禁止走极速或直连"
                                                      >
                                                        第三方强锁
                                                      </span>
                                                    ) : null}
                                                  </div>
                                                  {h.lastRule ? <div className="rt-drawer-sub">命中：{h.lastRule}</div> : null}
                                                </div>
                                                <div className="rt-drawer-right">
                                                  <span>{h.hitCount} 次</span>
                                                  <span>↓ {fmtBytes(h.download)}</span>
                                                  <span>{fmtAgo(h.lastSeen)}</span>
                                                  {!isGuard && isPinned ? (
                                                    <span
                                                      className="rt-pinned-badge"
                                                      title="该域名已锁定至固定家宽名单，此处展示的是锁定前的历史监控记录；清空统计后不再显示"
                                                    >
                                                      ✓ 已锁入家宽
                                                    </span>
                                                  ) : canPin ? (
                                                    <button
                                                      type="button"
                                                      className="btn btn-sm"
                                                      disabled={savingRouting}
                                                      onClick={() => void handleAddCustomDomain(h.host)}
                                                    >
                                                      + 锁进家宽
                                                    </button>
                                                  ) : null}
                                                  {isCoreAIApp(cand.name, cand.match) ? null : renderDirectAction(h.host, h.track)}
                                                </div>
                                              </div>
                                            );
                                          })}
                                        </div>
                                      </>
                                    ) : (
                                      <div className="rt-drawer-empty">
                                        暂未捕获到 {cand.name} 的网络请求；保持监控开启并在该应用发起访问后，所有请求域名、命中轨道与流量会自动列在这里。
                                      </div>
                                    )}
                                  </div>
                                ) : null}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ))
                  )}

                  <div className="rt-add-row">
                    <input
                      type="text"
                      className="search-input"
                      style={{ paddingLeft: 10 }}
                      placeholder={isMacOS ? '输入进程名或 .app 路径（如 codex 或 MyApp.app）' : '输入进程名（如 codex.exe 或 MyApp.exe）'}
                      value={customAppName}
                      onChange={(e) => setCustomAppName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void handleAddCustomAppRule();
                      }}
                    />
                    <CustomSelect
                      value={customAppPolicy}
                      onChange={(val) => setCustomAppPolicy(val as 'guard' | 'fast' | 'direct')}
                      ariaLabel="选择自定义应用分流策略"
                      style={{ minWidth: 124 }}
                      align="right"
                      options={[
                        { value: 'guard', label: '必走固定家宽' },
                        ...(hasFast ? [{ value: 'fast', label: '极速线路' }] : []),
                        { value: 'direct', label: '直连' },
                      ]}
                    />
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={!customAppName.trim() || savingRouting}
                      onClick={() => void handleAddCustomAppRule()}
                    >
                      添加规则
                    </button>
                  </div>
                </>
              ) : null}

              {/* VIEW B: Global Monitored Domains (click any process to jump right to that app!) */}
              {trafficView === 'domains' ? (
                <>
                  <div className="sec-bar">
                    <div className="sec-bar-left">
                      {(
                        [
                          ['all', `全部 ${monitorGroups.all.length}`],
                          ['guard', `家宽 ${monitorGroups.guard.length}`],
                          ['fast', `极速 ${monitorGroups.fast.length}`],
                          ['direct', `直连 ${monitorGroups.direct.length}`],
                          ['reject', `已拦截 ${monitorGroups.reject.length}`],
                        ] as const
                      ).map(([k, lbl]) => (
                        <button
                          key={k}
                          type="button"
                          className={`sec-filter-chip${monTrackFilter === k ? ' active' : ''}`}
                          onClick={() => setMonTrackFilter(k)}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                  </div>

                  {filteredMonitorDomains.length === 0 ? (
                    <div className="empty-card">
                      <div className="empty-title">
                        {!monitor.enabled
                          ? '域名监控已暂停'
                          : trafficSearch.trim()
                            ? `「${TRACK_LABEL[monTrackFilter]}」里没有匹配的记录`
                            : '暂未捕获到该轨道的域名请求'}
                      </div>
                      <div className="empty-sub">
                        {otherTracks.length > 0
                          ? '同一个域名换过线路后，新旧记录会分在不同页签里：'
                          : !monitor.enabled
                            ? '点击右上角「开启监控」即可实时追踪所有走家宽与分流的域名请求。'
                            : trafficSearch.trim()
                              ? '重新访问一次这个域名，几秒后就会出现；很短的连接有可能记不到。'
                              : '发起任意浏览或 AI 请求后，这里会自动记录所有命中家宽 / 极速 / 直连的域名、触发规则与发起应用。'}
                      </div>
                      {otherTracks.length > 0 ? (
                        <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
                          {otherTracks.map((k) => (
                            <button key={k} type="button" className="btn btn-sm" onClick={() => setMonTrackFilter(k)}>
                              查看{TRACK_LABEL[k]}（{monitorGroups[k].length}）
                            </button>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ) : (
                    <div className="mon-list">
                      {filteredMonitorDomains.slice(0, 120).map((d) => {
                        const meta = trackBadgeMeta(d.track);
                        const isGuard = d.track === 'guard_ssfp' || d.track === 'guard';
                        const isPinned = isHostPinnedToGuard(d.host);
                        const isClaudeDom = !!(d.claudeProtected || (d.processes || []).some((p) => isClaudeText(p)));
                        const isClaudeTP = !!(d.claudeThirdParty || (isClaudeDom && !isAnthropicOfficialHost(d.host) && !isLocalHostOrIP(d.host)));
                        const isClaudeLeaked = isClaudeDom && (d.track === 'fast' || (d.track === 'direct' && !isLocalHostOrIP(d.host)));
                        const canPinToGuard = !isGuard && !isPinned && d.track !== 'reject' && d.host.includes('.') && !/^\d+\.\d+\.\d+\.\d+$/.test(d.host);
                        return (
                          <div
                            key={`${d.track}|${d.host}`}
                            className={`mon-row${isClaudeLeaked ? ' claude-leak-warn' : isClaudeTP ? ' claude-thirdparty' : ''}`}
                          >
                            <i className={`lane-bar tone-${toneOfTrack(d.track)}`} />
                            <div className="mon-main">
                              <div className="mon-top">
                                <span className={`ev-badge ${meta.cls}`}>{meta.label}</span>
                                <span className="mon-host-group">
                                  <span className="mon-host" title={`${d.host}（点击复制）`} onClick={() => copyDomainText(d.host)}>
                                    {d.host}
                                  </span>
                                  {d.activeCount > 0 ? <span className="sec-dot green" title={`当前 ${d.activeCount} 条活跃`} /> : null}
                                </span>
                                {isClaudeLeaked ? (
                                  <span className="rt-claude-warn-badge">
                                    {d.activeCount === 0 ? '历史偏离 · 已强锁拦截' : 'Claude 偏离已强锁拦截'}
                                    {d.claudeIntercepted ? ` · ${d.claudeIntercepted}次` : ''}
                                  </span>
                                ) : isClaudeTP ? (
                                  <span className="rt-claude-tp-badge" title="由 Claude 进程发起的第三方外部域名，已通过进程级铁锁强制走固定家宽">
                                    Claude 进程强锁 · 第三方
                                  </span>
                                ) : isClaudeDom ? (
                                  <span className="rt-claude-badge">Claude 强锁</span>
                                ) : null}
                                {d.descendantOf ? (
                                  <span className="rt-lock-pill" title={`由 ${d.descendantOf} 派生的子进程发起`}>
                                    派生自 {d.descendantOf}
                                  </span>
                                ) : null}
                                {d.lastRule ? <span className="mon-rule-pill">{d.lastRule}</span> : null}
                              </div>
                              <div className="mon-sub">
                                {d.processes.length > 0 ? (
                                  d.processes.map((proc, idx) => (
                                    <span key={proc} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                                      {idx > 0 ? '·' : null}
                                      <button
                                        type="button"
                                        className="rt-proc-link"
                                        title={`在「按应用」中展开查看 ${proc} 的全部请求域名`}
                                        onClick={() => jumpToAppByProcessName(proc)}
                                      >
                                        {proc}
                                      </button>
                                    </span>
                                  ))
                                ) : (
                                  <span>系统/浏览器</span>
                                )}
                                <span>·</span>
                                <span>命中 {d.hitCount} 次</span>
                                <span>·</span>
                                <span>{fmtAgo(d.lastSeen)}</span>
                              </div>
                            </div>
                            <div className="mon-right">
                              <div className="mon-bytes">
                                <div>↓ {fmtBytes(d.download)}</div>
                                <div>↑ {fmtBytes(d.upload)}</div>
                              </div>
                              {!isGuard && isPinned ? (
                                <span
                                  className="rt-pinned-badge"
                                  title="该域名已锁定至固定家宽名单，此处展示的是锁定前的历史记录"
                                >
                                  ✓ 已锁入家宽（历史）
                                </span>
                              ) : canPinToGuard ? (
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  disabled={savingRouting}
                                  onClick={() => void handleAddCustomDomain(d.host)}
                                >
                                  + 锁进家宽
                                </button>
                              ) : null}
                              {renderDirectAction(d.host, d.track)}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </>
              ) : null}

              {/* VIEW C: Custom + Expandable Built-in High-Trust Residential Domains */}
              {trafficView === 'rules' ? (
                <div className="rt-section">
                  <div className="rt-head">
                    <div>
                      <div className="rt-title">直连白名单</div>
                      <div className="rt-sub">
                        填写的域名连同子域名一律直连，优先于下方固定出口名单，对所有软件都有效，包括 AI 工具启动的其他程序。AI 软件自己的连接不受影响，始终走固定出口；核心 AI 和风控域名不能加入。
                      </div>
                    </div>
                  </div>
                  <div className="rt-add-row">
                    <input
                      type="text"
                      className="search-input"
                      style={{ paddingLeft: 10 }}
                      aria-label="直连白名单域名"
                      placeholder="例如公司内部网站 example.com，支持逗号批量输入"
                      value={directInput}
                      onChange={(e) => setDirectInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void handleAddDirectDomain();
                      }}
                    />
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={!directInput.trim() || savingRouting}
                      onClick={() => void handleAddDirectDomain()}
                    >
                      加入白名单
                    </button>
                  </div>
                  {splitCfg.directDomains.length > 0 ? (
                    <div className="rt-dom-tags">
                      {splitCfg.directDomains.map((d) => (
                        <span key={d} className="rt-dom-chip direct">
                          <span>{d}</span>
                          <button
                            type="button"
                            disabled={savingRouting}
                            onClick={() => void handleRemoveDirectDomain(d)}
                            title="移出白名单"
                            aria-label={`将 ${d} 移出直连白名单`}
                          >
                            ×
                          </button>
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {trafficView === 'rules' ? (
                <div className="rt-section">
                  <div className="rt-domestic-switch">
                    <div>
                      <div className="rt-title">国内网站自动直连</div>
                      <div className="rt-sub">
                        {domesticOn
                          ? '已开启 · AI 工具启动的其他程序访问国内网站时直连，不会被切断。AI 软件自带的程序仍走固定出口，需要直连的域名请加到上面的白名单'
                          : '已关闭 · AI 工具启动的程序访问国内网站，也会被切断并改走固定出口'}
                      </div>
                    </div>
                    <Switch
                      checked={domesticOn}
                      busy={routingSave?.field === 'domestic'}
                      disabled={savingRouting}
                      aria-label="国内网站自动直连"
                      onClick={() => void handleToggleDomestic()}
                    />
                  </div>
                </div>
              ) : null}

              {trafficView === 'rules' ? (
                <div className="rt-section">
                  <div className="rt-head">
                    <div>
                      <div className="rt-title">必走固定出口域名（{realExit}）</div>
                      <div className="rt-sub">智能分流模式下，以下自定义域名与内置高风控/AI 分组 100% 强制走家宽出口并阻断 QUIC。</div>
                    </div>
                  </div>

                  <div className="rt-add-row">
                    <input
                      type="text"
                      className="search-input"
                      style={{ paddingLeft: 10 }}
                      placeholder="追加自定义必走域名（如 x.com, reddit.com, aws.amazon.com，支持逗号批量输入）"
                      value={domainInput}
                      onChange={(e) => setDomainInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void handleAddCustomDomain();
                      }}
                    />
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={!domainInput.trim() || savingRouting}
                      onClick={() => void handleAddCustomDomain()}
                    >
                      加入名单
                    </button>
                  </div>

                  {domesticGuardDomains.length > 0 ? (
                    <div className="rt-domestic-tip">
                      <div>
                        <strong>名单里有 {domesticGuardDomains.length} 个国内域名</strong>
                        <div className="rt-sub">
                          它们现在绕道固定出口，可能变慢或打不开。移出后会按国内规则自动直连：{domesticGuardDomains.join('、')}
                        </div>
                      </div>
                      <button type="button" className="btn btn-sm" disabled={savingRouting} onClick={() => void handleReleaseDomestic()}>
                        一键移出
                      </button>
                    </div>
                  ) : null}

                  {splitCfg.customDomains.length > 0 ? (
                    <div className="rt-dom-tags">
                      {splitCfg.customDomains.map((d) => {
                        const hit = customDomainHitMap.get(d);
                        const origin = originView(splitCfg.customDomainOrigins?.[d]);
                        const overridden = !!whitelistEntryFor(splitCfg, d);
                        const tip =
                          hit && hit.hits > 0
                            ? `触发 ${hit.hits} 次（最近 ${fmtHMS(hit.lastSeen)}）· ${hit.apps.map((a) => `${a.app} ${a.hits}次 ${fmtHMS(a.lastSeen)}`).join(' / ')}`
                            : '暂未捕获到触发记录';
                        return (
                          <span key={d} className="rt-dom-chip" data-tip={`${origin.detail}。${tip}`}>
                            <span>{d}</span>
                            {overridden ? (
                              <span className="rt-dom-chip-meta">已按白名单直连</span>
                            ) : origin.badge ? (
                              <span className="rt-dom-chip-meta">{origin.badge}</span>
                            ) : null}
                            {origin.badge === '自动' && splitCfg.customDomainOrigins?.[d]?.app ? (
                              <span className="rt-dom-chip-meta">{splitCfg.customDomainOrigins[d].app}</span>
                            ) : null}
                            {hit && hit.hits > 0 ? (
                              <span className="rt-dom-chip-meta">
                                {hit.hits}次 · {fmtHMS(hit.lastSeen)}
                              </span>
                            ) : null}
                            {overridden || !canBeDirect(d) ? null : (
                              <button
                                type="button"
                                className="rt-dom-chip-act"
                                disabled={savingRouting}
                                onClick={() => void handleAddDirectDomain(d)}
                              >
                                改为直连
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={savingRouting}
                              onClick={() => void handleRemoveCustomDomain(d)}
                              title="移除"
                            >
                              ×
                            </button>
                          </span>
                        );
                      })}
                    </div>
                  ) : null}

                  <div className="rt-claude-banner">
                    <span className="rt-claude-badge">Claude 全系强锁已启用</span>
                    <span>
                      所有 Claude / Claude Code（含 macOS <code>claude.exe</code>）/ Claude Duet / <code>@anthropic-ai/*</code> 进程发起的外网请求（包括 Datadog 等第三方遥测与 CDN 域名），默认在进程层锁入固定家宽并阻断 QUIC；你也可以在「按应用」中按需随时切换策略或调整派生进程/网络锁。
                    </span>
                  </div>

                  <div className="rt-builtin-grid">
                    {[...builtinGroups]
                      .sort((a, b) => {
                        const pa = priorityTierForText(`${a.id} ${a.label}`);
                        const pb = priorityTierForText(`${b.id} ${b.label}`);
                        if (pa !== pb) return pa - pb;
                        if (b.domains.length !== a.domains.length) return b.domains.length - a.domains.length;
                        return a.label.localeCompare(b.label);
                      })
                      .map((g) => {
                      const open = !!expandedBuiltinGroups[g.id];
                      const gStat = builtinGroupHitMap.get(g.id);
                      const triggered = !!(gStat && gStat.totalHits > 0);
                      const triggeredDoms = g.domains
                        .map((dom) => gStat?.byDomain.get(dom))
                        .filter((x): x is RuleDomainHitSummary => !!x && x.hits > 0)
                        .sort((a, b) => b.lastSeen - a.lastSeen || b.hits - a.hits);
                      const idleDoms = g.domains.filter((dom) => !(gStat?.byDomain.get(dom)?.hits));

                      return (
                        <div key={g.id} className={`rt-builtin-card${triggered ? ' triggered' : ''}`}>
                          <div className="rt-builtin-head">
                            <div className="rt-builtin-head-left">
                              <span className={`sec-dot ${triggered ? 'green' : ''}`} />
                              <strong>{g.label}</strong>
                            </div>
                            <div className="rt-builtin-head-right">
                              {triggered && gStat ? (
                                <span className="rt-builtin-hit" title={`最近触发于 ${fmtHMS(gStat.lastSeen)}（${fmtAgo(gStat.lastSeen)}）`}>
                                  命中 {gStat.totalHits} 次 · {fmtHMS(gStat.lastSeen)}
                                </span>
                              ) : null}
                              <span className="rt-builtin-cnt">{g.domains.length} 域名</span>
                            </div>
                          </div>

                          <div className="rt-builtin-desc">{g.desc}</div>

                          {triggered && gStat && gStat.apps.length > 0 ? (
                            <div className="rt-builtin-triggers">
                              {gStat.apps.map((a) => (
                                <span key={a.app} className="rt-builtin-trig-tag">
                                  <button
                                    type="button"
                                    className="rt-proc-link"
                                    title={`查看 ${a.app} 的全部请求域名`}
                                    onClick={() => jumpToAppByProcessName(a.app)}
                                  >
                                    {a.app}
                                  </button>
                                  <span>{a.hits}次</span>
                                  <span className="rt-builtin-trig-time">{fmtHMS(a.lastSeen)}</span>
                                </span>
                              ))}
                            </div>
                          ) : (
                            <div className="rt-builtin-idle">暂未捕获到应用触发记录</div>
                          )}

                          {open ? (
                            <>
                              {triggeredDoms.length > 0 ? (
                                <div className="rt-builtin-dom-hits">
                                  {triggeredDoms.map((ds) => (
                                    <div key={ds.domain} className="rt-builtin-dom-row">
                                      <span className="rt-builtin-dom-name" title="点击复制" style={{ cursor: 'pointer' }} onClick={() => copyDomainText(ds.domain)}>
                                        {ds.domain}
                                      </span>
                                      <div className="rt-builtin-dom-meta">
                                        {ds.apps.map((a) => (
                                          <button
                                            key={a.app}
                                            type="button"
                                            className="rt-proc-link"
                                            onClick={() => jumpToAppByProcessName(a.app)}
                                          >
                                            {a.app}({a.hits})
                                          </button>
                                        ))}
                                        <span>·</span>
                                        <span>共 {ds.hits} 次</span>
                                        <span>·</span>
                                        <span>{fmtHMS(ds.lastSeen)}</span>
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              ) : null}
                              {idleDoms.length > 0 ? (
                                <div className="rt-builtin-chips">
                                  {idleDoms.map((dom) => (
                                    <span key={dom} className="rt-builtin-chip">{dom}</span>
                                  ))}
                                </div>
                              ) : null}
                            </>
                          ) : (
                            <div className="rt-builtin-list">
                              {g.domains.slice(0, 5).join(' · ')}{g.domains.length > 5 ? ' …' : ''}
                            </div>
                          )}

                          {g.domains.length > 5 || triggeredDoms.length > 0 ? (
                            <button
                              type="button"
                              className="rt-builtin-more"
                              onClick={() => setExpandedBuiltinGroups((prev) => ({ ...prev, [g.id]: !prev[g.id] }))}
                            >
                              {open
                                ? '收起明细'
                                : triggeredDoms.length > 0
                                  ? `展开 ${triggeredDoms.length} 条命中明细与全部 ${g.domains.length} 个域名`
                                  : `展开全部 ${g.domains.length} 个域名`}
                            </button>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </>
          ) : null}

          {rulePanel}

          {tab === 'activity' ? (
            <>
              <div className="sec-submode-bar">
                <div className="seg-tabs">
                  <button
                    type="button"
                    className={`seg-btn${activityView === 'conns' ? ' active' : ''}`}
                    onClick={() => setActivityView('conns')}
                  >
                    实时连接 {activeOverseasCount}
                  </button>
                  <button
                    type="button"
                    className={`seg-btn${activityView === 'logs' ? ' active' : ''}`}
                    onClick={() => setActivityView('logs')}
                  >
                    安全日志 {counts.all}
                  </button>
                </div>

                <div className="sec-bar-right">
                  {activityView === 'conns' ? (
                    <>
                      <input
                        type="text"
                        className="search-input rt-search"
                        placeholder="过滤域名或进程…"
                        value={connSearch}
                        onChange={(e) => setConnSearch(e.target.value)}
                      />
                      <button type="button" className="btn btn-sm" onClick={() => void loadData(true)}>刷新</button>
                      <button type="button" className="btn btn-sm" disabled={severing} onClick={handleSeverConns}>
                        {severing ? '切流中…' : '旧连接切流'}
                      </button>
                    </>
                  ) : (
                    <>
                      <button type="button" className="btn btn-sm" disabled={probing} onClick={handleProbeNow}>
                        {probing ? '复检中…' : '复检出口'}
                      </button>
                      <button type="button" className="btn btn-sm" disabled={clearingLogs} onClick={handleClearLogs}>
                        {clearingLogs ? '清空中…' : '清空日志'}
                      </button>
                    </>
                  )}
                </div>
              </div>

              {activityView === 'conns' ? (
                <>
                  <div className="sec-bar">
                    <div className="sec-bar-left">
                      {(
                        [
                          ['all', `海外活跃 ${activeOverseasCount}`, ''],
                          ['ssfp', `家宽抗指纹 ${cntSSFP}`, 'guard'],
                          ['vless', `家宽标准 ${cntVless}`, 'guard'],
                          ['fast', `极速线路 ${cntFast}`, ''],
                          ['direct', `本地直连 ${cntDirect}`, ''],
                          ...(cntReject > 0 ? ([['reject', `已拦截 ${cntReject}`, 'reject']] as const) : []),
                        ] as const
                      ).map(([k, lbl, tone]) => (
                        <button
                          key={k}
                          type="button"
                          className={`sec-filter-chip${connFilter === k ? ' active' : ''}${tone ? ` ${tone}` : ''}`}
                          onClick={() => setConnFilter(k)}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                  </div>

                  {visibleConns.length === 0 ? (
                    <div className="empty-card">
                      <div className="empty-title">当前筛选下暂无活跃连接</div>
                      <div className="empty-sub">发起请求后实时显示每条连接命中的轨道与触发规则（已过滤内核内部隧道）。</div>
                    </div>
                  ) : (
                    <div className="mon-list">
                      {visibleConns.slice(0, 80).map(({ cn, kind }, idx) => {
                        const m = cn.metadata || {};
                        const host = `${m.host || m.destinationIP || '—'}${m.destinationPort ? `:${m.destinationPort}` : ''}`;
                        const proc = m.process || m.type || '应用';
                        const ruleTag = formatConnRuleLabel(cn.rule, cn.rulePayload);
                        const meta = trackBadgeMeta(kind);
                        const hops = [...(cn.chains || [])]
                          .reverse()
                          .filter((x) => x !== 'SR-EXIT-GUARD' && x !== 'SR-FAST')
                          .join(' → ');
                        return (
                          <div className="mon-row" key={cn.id || idx}>
                            <i className={`lane-bar tone-${toneOfTrack(kind)}`} />
                            <div className="mon-main">
                              <div className="mon-top">
                                <span className={`ev-badge ${meta.cls}`}>{meta.label}</span>
                                <span className="mon-host" title="点击复制" onClick={() => copyDomainText(m.host || m.destinationIP || '')}>
                                  {host}
                                </span>
                                {ruleTag ? <span className="mon-rule-pill">{ruleTag}</span> : null}
                              </div>
                              <div className="mon-sub">
                                <span>{proc}</span>
                                <span>·</span>
                                <span>{(m.network || 'tcp').toUpperCase()}</span>
                                {hops ? (
                                  <>
                                    <span>·</span>
                                    <span>{hops}</span>
                                  </>
                                ) : null}
                              </div>
                            </div>
                            <div className="mon-right">
                              <div className="mon-bytes">
                                <div>↓ {fmtBytes(cn.download)}</div>
                                <div>↑ {fmtBytes(cn.upload)}</div>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </>
              ) : (
                <>
                  <div className="sec-bar">
                    <div className="sec-bar-left">
                      {(
                        [
                          ['all', `全部 ${counts.all}`],
                          ['ssfp', `抗指纹 ${counts.ssfp}`],
                          ['guard', `出口核验 ${counts.guard}`],
                          ['rule', `分流规则 ${counts.rule}`],
                        ] as const
                      ).map(([key, label]) => (
                        <button
                          type="button"
                          key={key}
                          className={`sec-filter-chip${filter === key ? ' active' : ''}`}
                          onClick={() => setFilter(key)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {filteredEvents.length === 0 ? (
                    <div className="empty-card">
                      <div className="empty-title">暂无安全加固记录</div>
                      <div className="empty-sub">启动内置加速内核、切换分流模式、切换抗指纹或触发出口核验后，详细记录会显示在此。</div>
                    </div>
                  ) : (
                    <div className="sec-ev-list">
                      {filteredEvents.map((ev, idx) => {
                        const isErr = ev.level === 'err';
                        const isWarn = ev.level === 'warn';
                        const badgeCls = isErr
                          ? 'm-err'
                          : isWarn
                            ? 'm-warn'
                            : ev.kind === 'ssfp'
                              ? 'm-security'
                              : 'm-system';
                        return (
                          <div key={`${ev.time}-${idx}`} className={`sec-ev-row${isErr ? ' err' : isWarn ? ' warn' : ''}`}>
                            <span className={`ev-badge ${badgeCls}`}>{KIND_LABELS[ev.kind] || '安全'}</span>
                            <div className="sec-ev-body">
                              <div className="sec-ev-title">{ev.title}</div>
                              {ev.detail ? <div className="sec-ev-detail">{ev.detail}</div> : null}
                            </div>
                            <span className="sec-ev-time">{fmtHMS(ev.time)}</span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </>
              )}
            </>
          ) : null}
        </div>
      </div>
    </section>
  );
}
