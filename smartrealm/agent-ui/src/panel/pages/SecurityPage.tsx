import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiGet, apiPost, isMacOS, isWindowsOS } from '../../shared/api';
import { fmtAgo, fmtBytes, fmtHMS } from '../../shared/format';
import type {
  AgentState,
  AppCandidate,
  AppRouteRule,
  BuiltinDomainGroup,
  IPPureResult,
  LocalCheckupReport,
  MonitorProcessStat,
  ProxyConnection,
  RoutingSplitConfig,
  SecurityEventItem,
  TrafficMonitorSnapshot,
} from '../../shared/types';

interface SecurityPageProps {
  state: AgentState | null;
  onRefreshState: () => Promise<void>;
  onAction: (action: string, tip?: string, extra?: Record<string, unknown>) => void;
  onToast: (msg: string, isErr?: boolean) => void;
}

const KIND_LABELS: Record<string, string> = {
  ssfp: '抗指纹',
  guard: '出口核验',
  rule: '分流防泄漏',
  conn: '切流',
};

type PolicyKey = 'guard' | 'fast' | 'direct' | 'default';

function formatConnRuleLabel(rule?: string, payload?: string): string {
  const r = (rule || '').trim();
  const p = (payload || '').trim();
  const rl = r.toLowerCase();
  if (rl === 'processpathregex' || rl === 'processpath') {
    const clean = p.replace(/\\\./g, '.');
    const m = clean.match(/([^/\\]+)\.app/i);
    if (m) return `应用规则 · ${m[1]}`;
    return '应用规则';
  }
  if (rl === 'processname' || rl === 'processnameregex') {
    const clean = p.replace(/^\(\?i\)\^/, '').replace(/\$$/, '').replace(/\\\./g, '.');
    return clean ? `进程规则 · ${clean}` : '进程规则';
  }
  if (rl === 'domainsuffix' || rl === 'domain' || rl === 'domainkeyword') {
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

function matchProcessStatForApp(cand: AppCandidate, procs: MonitorProcessStat[]): {
  guardHits: number;
  fastHits: number;
  directHits: number;
  rejectHits: number;
  activeCount: number;
  lastTrack: string;
  lastRule: string;
  recentHosts: string[];
} | null {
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
  const hosts: string[] = [];

  for (const ps of procs) {
    const pLow = (ps.process || '').toLowerCase();
    const pathLow = (ps.processPath || '').toLowerCase();
    let matched = false;
    if (cand.matchBy === 'path') {
      if (pathLow && (pathLow === mLow || pathLow.startsWith(`${mLow}/`) || pathLow.startsWith(`${mLow}\\`))) {
        matched = true;
      } else if (baseName && pLow && (pLow === baseName || pLow.startsWith(`${baseName} `) || pLow.startsWith(`${baseName}helper`))) {
        matched = true;
      }
    } else {
      const targetName = mLow.replace(/\.exe$/, '');
      const procNoExt = pLow.replace(/\.exe$/, '');
      if (pLow === mLow || procNoExt === targetName) {
        matched = true;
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
    for (const h of ps.recentHosts || []) {
      if (!hosts.includes(h) && hosts.length < 4) hosts.push(h);
    }
  }

  if (guardHits + fastHits + directHits + rejectHits + activeCount === 0) return null;
  return { guardHits, fastHits, directHits, rejectHits, activeCount, lastTrack, lastRule, recentHosts: hosts };
}

export function SecurityPage({ state, onRefreshState, onAction, onToast }: SecurityPageProps) {
  const [sub, setSub] = useState<'checkup' | 'routing' | 'monitor' | 'conns' | 'logs'>('checkup');
  const [filter, setFilter] = useState<'all' | 'ssfp' | 'guard' | 'rule'>('all');
  const [events, setEvents] = useState<SecurityEventItem[]>([]);
  const [conns, setConns] = useState<ProxyConnection[]>([]);
  const [toggling, setToggling] = useState(false);
  const [savingRouting, setSavingRouting] = useState(false);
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
      appRules: Array.isArray(cfg?.appRules) ? cfg.appRules : [],
    }),
    [],
  );

  // Dual-track routing & per-app rules state
  const [splitCfg, setSplitCfg] = useState<RoutingSplitConfig>({
    mode: 'global',
    customDomains: [],
    appRules: [],
  });
  const [builtinGroups, setBuiltinGroups] = useState<BuiltinDomainGroup[]>([]);
  const [appCandidates, setAppCandidates] = useState<AppCandidate[]>([]);
  const [fastAvailable, setFastAvailable] = useState(false);
  const [fastNode, setFastNode] = useState('');
  const [domainInput, setDomainInput] = useState('');
  const [customAppName, setCustomAppName] = useState('');
  const [customAppPolicy, setCustomAppPolicy] = useState<'guard' | 'fast' | 'direct'>('guard');
  const [appPolicyFilter, setAppPolicyFilter] = useState<'all' | PolicyKey>('all');
  const [appSearch, setAppSearch] = useState('');

  // Domain monitor state
  const [monitor, setMonitor] = useState<TrafficMonitorSnapshot>({
    enabled: true,
    startedAt: 0,
    summary: { guard: 0, fast: 0, direct: 0, reject: 0, total: 0 },
    domains: [],
    processes: [],
  });
  const [monTrackFilter, setMonTrackFilter] = useState<'guard' | 'fast' | 'direct' | 'reject' | 'all'>('guard');
  const [monSearch, setMonSearch] = useState('');
  const [monBusy, setMonBusy] = useState(false);

  // Live connections filter
  const [connFilter, setConnFilter] = useState<'all' | 'ssfp' | 'vless' | 'fast' | 'direct' | 'reject'>('all');

  // IPPure + Checkup state
  const [ippure, setIppure] = useState<IPPureResult | null>(null);
  const [loadingIPPure, setLoadingIPPure] = useState(false);
  const [checkup, setCheckup] = useState<LocalCheckupReport | null>(null);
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
          });
        }
        if (showTip) onToast('已刷新安全加固状态与实时监控');
      } catch {
        // ignore transient poll error
      } finally {
        pollInFlightRef.current = false;
      }
    },
    [onToast],
  );

  const loadRouting = useCallback(async () => {
    try {
      const res = await apiGet<{
        config?: RoutingSplitConfig;
        builtinGroups?: BuiltinDomainGroup[];
        apps?: AppCandidate[];
        fastAvailable?: boolean;
        fastNode?: string;
      }>('/api/security/routing');
      if (!mountedRef.current) return;
      if (res.config) {
        setSplitCfg(normalizeRoutingConfig(res.config));
      }
      if (Array.isArray(res.builtinGroups)) setBuiltinGroups(res.builtinGroups);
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
        const res = await apiGet<IPPureResult>(`/api/security/ippure${refresh ? '?refresh=1' : ''}`);
        if (!mountedRef.current) return;
        setIppure(res);
        if (refresh) {
          if (res.ok) {
            onToast(`IPPure 检测完成：${res.ip} · 风险分 ${res.fraudScore}（${res.grade}）`);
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

  useEffect(() => {
    mountedRef.current = true;
    void loadData(false);
    void loadRouting();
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
  }, [loadData, loadRouting, fetchIPPure]);

  const s = state || {};
  const c = s.core || {};
  const builtinOn = !!(c.coreRunning || c.mode === 'builtin');
  const ssfpOn = !!(c.ssfpEnabled && c.ssfpAvailable);
  const blocked = !!c.exitGuardBlocked;
  const hasFast = fastAvailable || !!c.fastAvailable;
  const rawSplitMode = (c.splitMode || splitCfg.mode) === 'smart' ? 'smart' : 'global';
  const smartMode = rawSplitMode === 'smart' && hasFast;
  const smartDegraded = rawSplitMode === 'smart' && !hasFast;
  const effectiveIPPure = ippure || c.ippure || null;

  const ssfpCnName = isWindowsOS
    ? '抗指纹 · Windows 通道'
    : isMacOS
      ? '抗指纹 · 苹果通道'
      : '抗指纹 · Linux 通道';
  const ssfpProfileLabel = isWindowsOS
    ? 'Windows 画像'
    : isMacOS
      ? '苹果 (macOS/iOS) 画像'
      : 'Linux 画像';
  const realExit = c.exitGuardLastIP || (effectiveIPPure?.ok ? effectiveIPPure.ip : '') || s.exitIP || c.expectedExit || '—';

  // Classify live connections accurately, excluding Mihomo's internal dialer-proxy outer hops (type === 'Inner')
  // and SR-EXIT-PROBE / SR-MESH tunnels.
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
      // Skip Mihomo internal dialer-proxy outer-hop sockets (e.g. Inner -> 99.85.52.144:8388 via Hop · ...)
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

  const visibleConns = useMemo(
    () =>
      classifiedConns.filter((row) => {
        if (connFilter === 'all') return row.kind !== 'direct';
        return row.kind === connFilter;
      }),
    [classifiedConns, connFilter],
  );

  const currentPolicyForApp = useCallback(
    (cand: AppCandidate): PolicyKey => {
      const found = splitCfg.appRules.find(
        (r) => r.matchBy === cand.matchBy && r.match.toLowerCase() === cand.match.toLowerCase(),
      );
      if (!found) return 'default';
      if (found.policy === 'guard' || found.policy === 'fast' || found.policy === 'direct') {
        return found.policy;
      }
      return 'default';
    },
    [splitCfg.appRules],
  );

  // Merge manually-added persisted appRules into appCandidates so custom app rules are always visible & editable.
  const mergedAppCandidates = useMemo(() => {
    const map = new Map<string, AppCandidate>();
    for (const cand of appCandidates) {
      map.set(`${cand.matchBy}|${cand.match.toLowerCase()}`, cand);
    }
    const extras: AppCandidate[] = [];
    for (const rule of splitCfg.appRules) {
      const key = `${rule.matchBy}|${rule.match.toLowerCase()}`;
      if (!map.has(key)) {
        extras.push({
          id: rule.id || key,
          name: rule.name || rule.match,
          match: rule.match,
          matchBy: rule.matchBy,
          category: 'other',
          installed: true,
          running: false,
          suggestedPolicy: rule.policy,
        });
      }
    }
    return [...extras, ...appCandidates];
  }, [appCandidates, splitCfg.appRules]);

  // Group apps by their assigned policy (guard -> fast -> direct -> default) + search filter
  const { appGroupCounts, groupedAppSections } = useMemo(() => {
    const buckets: Record<PolicyKey, AppCandidate[]> = {
      guard: [],
      fast: [],
      direct: [],
      default: [],
    };
    const q = appSearch.trim().toLowerCase();
    for (const cand of mergedAppCandidates) {
      const pol = currentPolicyForApp(cand);
      buckets[pol].push(cand);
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
        title: '极速单跳',
        hint: smartMode ? '直出单跳低延迟机场（高敏 AI 域名仍走家宽）' : '当前为全局家宽模式，切至「智能分流」后生效',
      },
      { key: 'direct', title: '直连（不走代理）', hint: '跳过代理直接走本地网络' },
      {
        key: 'default',
        title: '默认分流',
        hint: smartMode ? '按域名自动分流（AI/风控走家宽，其余走极速单跳）' : '跟随全局家宽规则',
      },
    ];
    const sections = defs
      .filter((d) => appPolicyFilter === 'all' || appPolicyFilter === d.key)
      .map((d) => ({
        ...d,
        items: buckets[d.key].filter((cand) => {
          if (!q) return true;
          return cand.name.toLowerCase().includes(q) || cand.match.toLowerCase().includes(q);
        }),
      }))
      .filter((sec) => sec.items.length > 0);
    return { appGroupCounts: counts, groupedAppSections: sections };
  }, [mergedAppCandidates, currentPolicyForApp, appPolicyFilter, appSearch, smartMode]);

  // Filtered monitored domains
  const filteredMonitorDomains = useMemo(() => {
    const q = monSearch.trim().toLowerCase();
    return monitor.domains.filter((d) => {
      if (monTrackFilter === 'guard' && d.track !== 'guard_ssfp' && d.track !== 'guard') return false;
      if (monTrackFilter === 'fast' && d.track !== 'fast') return false;
      if (monTrackFilter === 'direct' && d.track !== 'direct') return false;
      if (monTrackFilter === 'reject' && d.track !== 'reject') return false;
      if (!q) return true;
      return (
        d.host.toLowerCase().includes(q) ||
        (d.lastRule || '').toLowerCase().includes(q) ||
        (d.processes || []).some((p) => p.toLowerCase().includes(q))
      );
    });
  }, [monitor.domains, monTrackFilter, monSearch]);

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

  async function saveRoutingConfig(next: RoutingSplitConfig, okMsg: string): Promise<RoutingSplitConfig | null> {
    if (savingRouting) return null;
    setSavingRouting(true);
    try {
      const res = await apiPost<{
        ok?: boolean;
        config?: RoutingSplitConfig;
        apps?: AppCandidate[];
        fastAvailable?: boolean;
        fastNode?: string;
      }>('/api/security/routing', {
        mode: next.mode,
        customDomains: next.customDomains,
        appRules: next.appRules,
      });
      if (!mountedRef.current) return null;
      const savedCfg = res.config ? normalizeRoutingConfig(res.config) : next;
      setSplitCfg(savedCfg);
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
      if (mountedRef.current) setSavingRouting(false);
    }
  }

  async function handleSwitchSplitMode(mode: 'smart' | 'global') {
    if (mode === rawSplitMode || savingRouting) return;
    const next: RoutingSplitConfig = { ...splitCfg, mode };
    await saveRoutingConfig(
      next,
      mode === 'smart'
        ? '已切换至双轨智能分流：AI/风控锁死固定家宽，其余外网走极速单跳'
        : '已切换至全局家宽模式：全部外网均走固定出口',
    );
  }

  async function handleAddCustomDomain(directDomain?: string) {
    if (savingRouting) return;
    const raw = (directDomain ?? domainInput).trim();
    if (!raw) return;
    const parts = raw
      .split(/[\s,;]+/)
      .map((x) => x.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^\*\./, ''))
      .filter(Boolean);
    if (parts.length === 0) return;
    const prevCount = splitCfg.customDomains.length;
    const merged = Array.from(new Set([...splitCfg.customDomains, ...parts]));
    const saved = await saveRoutingConfig({ ...splitCfg, customDomains: merged }, '');
    if (!saved) return;
    const added = saved.customDomains.length - prevCount;
    if (added <= 0) {
      onToast(directDomain ? `${directDomain} 已在必走家宽名单中` : '未添加有效新域名（请检查域名格式，如 example.com）', !directDomain);
      return;
    }
    if (!directDomain) setDomainInput('');
    onToast(`已将 ${parts.join(', ')} 锁定至固定家宽出口`);
  }

  async function handleRemoveCustomDomain(dom: string) {
    const nextDomains = splitCfg.customDomains.filter((d) => d !== dom);
    await saveRoutingConfig({ ...splitCfg, customDomains: nextDomains }, `已移除自定义域名 ${dom}`);
  }

  async function handleSetAppPolicy(cand: AppCandidate, policy: PolicyKey) {
    if (policy === 'fast' && !hasFast) {
      onToast('当前订阅未包含单跳极速节点，请先同步订阅后再配置极速规则', true);
      return;
    }
    const rest = splitCfg.appRules.filter(
      (r) => !(r.matchBy === cand.matchBy && r.match.toLowerCase() === cand.match.toLowerCase()),
    );
    const nextRules: AppRouteRule[] =
      policy === 'default'
        ? rest
        : [
            ...rest,
            {
              id: cand.id,
              name: cand.name,
              match: cand.match,
              matchBy: cand.matchBy,
              policy,
            },
          ];
    const polLabel =
      policy === 'guard'
        ? '必走家宽'
        : policy === 'fast'
          ? '极速单跳'
          : policy === 'direct'
            ? '直连'
            : '默认分流';
    await saveRoutingConfig({ ...splitCfg, appRules: nextRules }, `${cand.name} 已切至「${polLabel}」并已热更新切流`);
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
    const rest = splitCfg.appRules.filter(
      (r) => !(r.matchBy === rule.matchBy && r.match.toLowerCase() === rule.match.toLowerCase()),
    );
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
      if (rep.ippure) setIppure(rep.ippure);
      const services = Array.isArray(rep.services) ? rep.services : [];
      const okCnt = services.filter((x) => x.status === 'ok').length;
      onToast(`全面体检完成：AI/流媒体 ${okCnt}/${services.length} 可用`);
      await onRefreshState();
    } catch (e) {
      if (mountedRef.current) onToast(e instanceof Error ? e.message : '体检失败', true);
    } finally {
      if (mountedRef.current) setRunningCheckup(false);
    }
  }

  async function handleToggleSSFP() {
    if (toggling) return;
    const next = !c.ssfpEnabled;
    setToggling(true);
    try {
      onToast(next ? '正在切换至抗指纹伪装模式…' : '正在切回标准加速链路…');
      await apiPost('/api/action', { action: 'setSSFPMode', enabled: next });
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
      if (mountedRef.current) setToggling(false);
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

  function renderAppVerification(cand: AppCandidate, policy: PolicyKey) {
    const stat = matchProcessStatForApp(cand, monitor.processes);
    if (policy === 'fast' && !smartMode) {
      return {
        tone: 'amber',
        badgeText: '全局模式暂停',
        proof: '当前为全局家宽模式，切换至「智能分流」后该应用将自动走极速单跳',
      };
    }
    if (stat) {
      const hitParts: string[] = [];
      if (stat.guardHits > 0) hitParts.push(`家宽 ${stat.guardHits} 次`);
      if (stat.fastHits > 0) hitParts.push(`极速 ${stat.fastHits} 次`);
      if (stat.directHits > 0) hitParts.push(`直连 ${stat.directHits} 次`);
      const hostsTxt = stat.recentHosts.length > 0 ? ` · ${stat.recentHosts.slice(0, 3).join('、')}` : '';

      if (policy === 'guard') {
        const verified = stat.guardHits > 0;
        return {
          tone: verified ? '' : 'amber',
          badgeText: verified ? `✓ 已生效 · 家宽 ${stat.guardHits} 次` : '待命中家宽',
          proof: `${stat.lastRule || '应用规则'}${hostsTxt}`,
        };
      }
      if (policy === 'fast') {
        const verified = stat.fastHits > 0;
        return {
          tone: verified ? 'blue' : '',
          badgeText: verified ? `✓ 已生效 · 极速 ${stat.fastHits} 次` : `家宽优先 ${stat.guardHits} 次`,
          proof: `${stat.lastRule || '应用规则'}${hostsTxt}`,
        };
      }
      if (policy === 'direct') {
        const verified = stat.directHits > 0;
        return {
          tone: verified ? '' : 'amber',
          badgeText: verified ? `✓ 已生效 · 直连 ${stat.directHits} 次` : '待命中直连',
          proof: `${stat.lastRule || '应用规则'}${hostsTxt}`,
        };
      }
      const trackLabel =
        stat.lastTrack === 'guard_ssfp' || stat.lastTrack === 'guard'
          ? '家宽'
          : stat.lastTrack === 'fast'
            ? '极速'
            : stat.lastTrack === 'direct'
              ? '直连'
              : '拦截';
      return {
        tone: trackLabel === '家宽' ? '' : trackLabel === '极速' ? 'blue' : 'muted',
        badgeText: `实测走${trackLabel} · ${hitParts.join(' / ') || `${stat.activeCount} 活跃`}`,
        proof: `${stat.lastRule || '默认分流'}${hostsTxt}`,
      };
    }

    if (policy !== 'default') {
      return {
        tone: 'muted',
        badgeText: '已写入规则 · 待发起连接',
        proof: c.tunEnabled ? '' : '建议开启 TUN 以捕获全部非系统代理进程',
      };
    }
    return null;
  }

  const fraudScore =
    effectiveIPPure?.ok && typeof effectiveIPPure.fraudScore === 'number'
      ? effectiveIPPure.fraudScore
      : null;
  const fraudStrokeColor =
    fraudScore == null
      ? 'var(--border-strong)'
      : fraudScore <= 15
        ? 'var(--green)'
        : fraudScore <= 40
          ? 'var(--accent)'
          : fraudScore <= 70
            ? 'var(--amber)'
            : 'var(--red)';
  const fraudToneClass =
    fraudScore == null
      ? 'tone-gray'
      : fraudScore <= 15
        ? ''
        : fraudScore <= 40
          ? 'tone-blue'
          : fraudScore <= 70
            ? 'tone-amber'
            : 'tone-red';
  const gaugeRadius = 24;
  const gaugeCircumference = 2 * Math.PI * gaugeRadius;
  const purityRatio = fraudScore == null ? 0 : Math.max(0.08, Math.min(1, (100 - fraudScore) / 100));
  const gaugeOffset = gaugeCircumference * (1 - purityRatio);

  const activeOverseasCount = cntSSFP + cntVless + cntFast + cntReject;

  return (
    <section className="content">
      {/* Top Hero Card: Clean Control Bar + Seamless Attached Dual-Track Strip */}
      <div className="card sec-hero-card">
        <div className="sec-hero-bar">
          <div className="sec-hero-brand">
            <div className={`sec-hero-icon${blocked ? ' blocked' : ssfpOn ? ' on' : ''}`}>
              <svg viewBox="0 0 24 24" width={19} height={19} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                <polyline points="9 12 11 14 15 10" />
              </svg>
            </div>
            <div style={{ minWidth: 0 }}>
              <div className="sec-hero-heading">
                <span className="sec-hero-title">安全加固与双轨分流</span>
                {blocked ? (
                  <span className="pill pill-red">出口熔断拒网中</span>
                ) : smartDegraded ? (
                  <span className="pill pill-amber">已降级全局家宽</span>
                ) : !builtinOn ? (
                  <span className="pill pill-gray">内置内核未启动</span>
                ) : null}
              </div>
              <div className="sec-hero-desc">
                {smartMode
                  ? 'AI / 风控与必走应用锁死固定家宽并阻断 QUIC，普通外网走单跳极速机场'
                  : smartDegraded
                    ? '当前订阅未检测到单跳节点，已自动维持全局家宽保护；请同步最新订阅'
                    : '全部海外流量走固定住宅出口并受熔断保护 · 切换「智能分流」可加速日常浏览与下载'}
              </div>
            </div>
          </div>

          <div className="sec-hero-controls">
            <div
              className="seg-tabs"
              data-tip={
                hasFast
                  ? '智能分流：AI/风控必走固定家宽，其余走单跳极速；全局家宽：全部外网必走固定家宽'
                  : '当前订阅未检测到单跳 Hop 节点，需同步最新订阅以开启智能分流'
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
            <span className="sec-vdiv" />
            <div className="sec-hero-right" data-tip={ssfpOn ? `已开启 ${ssfpProfileLabel} 抗指纹通道` : '开启后落地通道模拟本机系统 TCP/TLS 指纹'}>
              <span className="host-toggle-label">抗指纹</span>
              <button
                type="button"
                role="switch"
                aria-checked={ssfpOn}
                aria-label="切换抗指纹伪装模式"
                className={`switch${ssfpOn ? ' on' : ''}${toggling ? ' busy' : ''}`}
                disabled={!builtinOn || !c.ssfpAvailable || toggling}
                onClick={handleToggleSSFP}
              />
            </div>
          </div>
        </div>

        {/* Seamless Attached Dual-Track Strip */}
        <div className="sec-track-strip">
          <div className={`sec-track-cell${blocked ? ' blocked' : ''}`}>
            <div className="sec-track-top">
              <span className="sec-track-label">
                <span className={`sec-dot ${blocked ? 'red' : builtinOn ? 'green' : ''}`} />
                轨道 A · 固定家宽专道
              </span>
              <span className="sec-track-meta">
                {blocked ? '熔断拒网中' : ssfpOn ? ssfpCnName : '标准 VLESS (:443)'}
              </span>
            </div>
            <div className="sec-track-main">
              <strong>{realExit}</strong>
              {effectiveIPPure?.ok && effectiveIPPure.guardDelayMs ? (
                <span className="sec-track-ms">{effectiveIPPure.guardDelayMs} ms</span>
              ) : null}
            </div>
            <div className="sec-track-foot">
              {smartMode
                ? `护航 AI / 风控 + ${splitCfg.appRules.filter((r) => r.policy === 'guard').length} 个应用 · 已监控 ${monitor.summary.guard} 个域名`
                : `全局护航中 · 已监控 ${monitor.summary.guard} 个家宽域名 · 核验 ${c.exitGuardLastAt ? fmtAgo(c.exitGuardLastAt) : '待探测'}`}
            </div>
          </div>

          <div className={`sec-track-cell${smartMode ? '' : ' muted'}`}>
            <div className="sec-track-top">
              <span className="sec-track-label">
                <span className={`sec-dot ${smartMode ? 'blue' : ''}`} />
                轨道 B · 极速单跳外网
              </span>
              <span className="sec-track-meta">
                {smartMode ? '运行中 (SR-FAST)' : '待机'}
              </span>
            </div>
            <div className="sec-track-main">
              {smartMode ? (
                <>
                  <strong>
                    {(effectiveIPPure?.fastNode || fastNode || c.fastActiveNode || '自动择优单跳节点').replace(/^Hop · /, '')}
                  </strong>
                  {effectiveIPPure?.fastDelayMs ? (
                    <span className="sec-track-ms fast">{effectiveIPPure.fastDelayMs} ms</span>
                  ) : null}
                </>
              ) : (
                <button
                  type="button"
                  className="sec-inline-link"
                  disabled={savingRouting || !hasFast}
                  onClick={() => void handleSwitchSplitMode('smart')}
                >
                  开启智能分流，释放单跳极速 →
                </button>
              )}
            </div>
            <div className="sec-track-foot">
              {smartMode
                ? `GitHub / 下载 / 常规外网单跳直出，放行 QUIC · 当前 ${cntFast} 条活跃`
                : '跳过二跳与整形，GitHub、包管理与日常浏览延迟直降 70%+'}
            </div>
          </div>
        </div>
      </div>

      {/* Main Workbench Card with Hairline Underline Tabs */}
      <div className="card sec-wb-card">
        <div className="sec-tabbar" role="tablist">
          <button type="button" role="tab" aria-selected={sub === 'checkup'} className={`sec-tab${sub === 'checkup' ? ' active' : ''}`} onClick={() => setSub('checkup')}>
            出口体检
          </button>
          <button type="button" role="tab" aria-selected={sub === 'routing'} className={`sec-tab${sub === 'routing' ? ' active' : ''}`} onClick={() => setSub('routing')}>
            应用分流
            {splitCfg.appRules.length + splitCfg.customDomains.length > 0 ? (
              <span className="sec-tab-num">{splitCfg.appRules.length + splitCfg.customDomains.length}</span>
            ) : null}
          </button>
          <button type="button" role="tab" aria-selected={sub === 'monitor'} className={`sec-tab${sub === 'monitor' ? ' active' : ''}`} onClick={() => setSub('monitor')}>
            域名监控
            {monitor.enabled ? <span className="sec-live-dot" title="实时监控中" /> : null}
            {monitor.summary.guard > 0 ? <span className="sec-tab-num">{monitor.summary.guard}</span> : null}
          </button>
          <button type="button" role="tab" aria-selected={sub === 'conns'} className={`sec-tab${sub === 'conns' ? ' active' : ''}`} onClick={() => setSub('conns')}>
            实时连接
            <span className="sec-tab-num">{activeOverseasCount}</span>
          </button>
          <button type="button" role="tab" aria-selected={sub === 'logs'} className={`sec-tab${sub === 'logs' ? ' active' : ''}`} onClick={() => setSub('logs')}>
            加固日志
          </button>
        </div>

        <div className="sec-wb-body">
          {/* TAB 1: IPPure Purity Gauge + Integrated Actions + Clean Checkup Matrix */}
          {sub === 'checkup' ? (
            <>
              <div className="chk-hero">
                <div className="chk-hero-left">
                  <div className="chk-gauge" title="IPPure 风险分（0-100，越低越纯净，≤15 为极纯净）">
                    <svg width={58} height={58} viewBox="0 0 58 58">
                      <circle cx="29" cy="29" r={gaugeRadius} fill="none" stroke="var(--border)" strokeWidth="4.5" />
                      <circle
                        cx="29"
                        cy="29"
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
                      <span className="chk-gauge-num" style={{ color: fraudScore == null ? 'var(--muted)' : fraudStrokeColor }}>
                        {fraudScore != null ? fraudScore : '—'}
                      </span>
                      <span className="chk-gauge-lbl">风险分</span>
                    </div>
                  </div>

                  <div className="chk-hero-info">
                    <div className="chk-hero-iprow">
                      <span className="chk-hero-ip">{effectiveIPPure?.ok ? effectiveIPPure.ip : realExit}</span>
                      {effectiveIPPure?.ok ? (
                        <span className={`chk-verdict ${fraudToneClass}`}>
                          <span className={`sec-dot ${fraudScore != null && fraudScore <= 15 ? 'green' : fraudScore != null && fraudScore <= 40 ? 'blue' : fraudScore != null && fraudScore <= 70 ? 'amber' : 'red'}`} />
                          {effectiveIPPure.grade} · {effectiveIPPure.isResidential ? '原生住宅' : '非住宅'} · {effectiveIPPure.isBroadcast ? '广播 IP' : '非广播'}
                        </span>
                      ) : (
                        <span className="chk-verdict tone-gray">
                          {loadingIPPure ? '正在查询 IPPure…' : effectiveIPPure?.error || '待检测'}
                        </span>
                      )}
                    </div>
                    <div className="chk-hero-meta">
                      {effectiveIPPure?.ok
                        ? [
                            effectiveIPPure.org || '',
                            effectiveIPPure.asn ? `AS${effectiveIPPure.asn}` : '',
                            `${effectiveIPPure.city || ''}${effectiveIPPure.region ? `, ${effectiveIPPure.region}` : ''}${effectiveIPPure.countryCode ? ` (${effectiveIPPure.countryCode})` : ''}`.trim(),
                            typeof effectiveIPPure.latencyMs === 'number' && effectiveIPPure.latencyMs > 0 ? `${effectiveIPPure.latencyMs} ms` : '',
                            effectiveIPPure.checkedAt ? fmtAgo(effectiveIPPure.checkedAt) : '',
                          ]
                            .filter(Boolean)
                            .join(' · ')
                        : '经本机代理实时查询 IPPure 纯净度（风险分越低越纯净，≤15 为极纯净）'}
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
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => onAction('open', '正在浏览器打开网页版 Checkup…', { path: '/checkup' })}
                    data-tip="打开 Web 控制台完整版网络透视（含浏览器指纹与缓冲膨胀测速）"
                  >
                    网页版 ↗
                  </button>
                </div>
              </div>

              {!checkup ? (
                <div className="chk-preview-grid">
                  <div className="chk-preview-tile">
                    <div className="chk-preview-title">AI 与服务解锁</div>
                    <div className="chk-preview-desc">实测 Claude / ChatGPT / Gemini / Cursor / GitHub / Netflix 等 10 项可达性</div>
                  </div>
                  <div className="chk-preview-tile">
                    <div className="chk-preview-title">双轨命中核验</div>
                    <div className="chk-preview-desc">逐项标注实际走「固定家宽」还是「极速单跳」，防止静默绕道</div>
                  </div>
                  <div className="chk-preview-tile">
                    <div className="chk-preview-title">DNSBL 黑名单</div>
                    <div className="chk-preview-desc">经 DoH 核查 Spamhaus / Barracuda / SpamCop / DroneBL 等 5 家黑名单</div>
                  </div>
                  <div className="chk-preview-tile">
                    <div className="chk-preview-title">四重防泄漏</div>
                    <div className="chk-preview-desc">核验固定出口一致性、IPv6 阻断、国内直连与熔断守卫状态</div>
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
                    {(checkup.leaks || []).map((lk) => (
                      <div key={lk.id} className={`chk-leak-item${lk.ok ? '' : ' bad'}`}>
                        <div className="chk-leak-top">
                          <span className={`sec-dot ${lk.ok ? 'green' : 'red'}`} />
                          <span>{lk.label}</span>
                          <span className="chk-leak-state">{lk.ok ? '通过' : '异常'}</span>
                        </div>
                        <div className="chk-leak-detail">{lk.detail}</div>
                      </div>
                    ))}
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
                              {isGuard ? '固定家宽' : '极速单跳'}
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

          {/* TAB 2: Grouped Per-App Routing with Live Verification + High-Trust Domains */}
          {sub === 'routing' ? (
            <>
              <div className="rt-section">
                <div className="rt-head">
                  <div>
                    <div className="rt-title">按应用分流</div>
                    <div className="rt-sub">按策略自动分组，保存即热更新并切流；应用下方实时展示命中次数与最近访问域名。</div>
                  </div>
                  <button type="button" className="btn btn-sm" onClick={() => void loadRouting()}>
                    重新扫描
                  </button>
                </div>

                <div className="sec-bar">
                  <div className="sec-bar-left">
                    {(
                      [
                        ['all', `全部 (${appGroupCounts.all})`, ''],
                        ['guard', `必走家宽 (${appGroupCounts.guard})`, 'guard'],
                        ['fast', `极速单跳 (${appGroupCounts.fast})`, ''],
                        ['direct', `直连 (${appGroupCounts.direct})`, ''],
                        ['default', `默认分流 (${appGroupCounts.default})`, ''],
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
                  <input
                    type="text"
                    className="search-input rt-search"
                    placeholder="搜索应用或进程…"
                    value={appSearch}
                    onChange={(e) => setAppSearch(e.target.value)}
                  />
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
                          const verify = renderAppVerification(cand, cur);
                          return (
                            <div key={cand.id} className="rt-app-row">
                              <div className="rt-app-info">
                                <div className="rt-app-name">
                                  <span>{cand.name}</span>
                                  {cand.running ? <span className="sec-dot green" title="运行中" /> : null}
                                  {verify ? (
                                    <span className={`rt-app-status${verify.tone ? ` ${verify.tone}` : ''}`}>
                                      {verify.badgeText}
                                    </span>
                                  ) : null}
                                </div>
                                <div className="rt-app-match" title={cand.match}>{cand.match}</div>
                                {verify?.proof ? (
                                  <div className="rt-app-proof" title={verify.proof}>{verify.proof}</div>
                                ) : null}
                              </div>
                              <div className="seg-tabs rt-app-seg">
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
                    placeholder={isMacOS ? '手动添加进程名或 .app 路径（如 /Applications/MyApp.app 或 codex）' : '手动添加进程名（如 MyApp.exe 或 codex.exe）'}
                    value={customAppName}
                    onChange={(e) => setCustomAppName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleAddCustomAppRule();
                    }}
                  />
                  <select
                    className="rt-select"
                    value={customAppPolicy}
                    onChange={(e) => setCustomAppPolicy(e.target.value as 'guard' | 'fast' | 'direct')}
                  >
                    <option value="guard">必走固定家宽</option>
                    {hasFast ? <option value="fast">极速单跳</option> : null}
                    <option value="direct">直连</option>
                  </select>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={!customAppName.trim() || savingRouting}
                    onClick={() => void handleAddCustomAppRule()}
                  >
                    添加规则
                  </button>
                </div>
              </div>

              <div className="rt-section">
                <div className="rt-head">
                  <div>
                    <div className="rt-title">必走固定出口域名（{realExit}）</div>
                    <div className="rt-sub">智能分流模式下，内置高风控/AI 分组及自定义域名 100% 强制走家宽出口并阻断 QUIC。</div>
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

                {splitCfg.customDomains.length > 0 ? (
                  <div className="rt-dom-tags">
                    {splitCfg.customDomains.map((d) => (
                      <span key={d} className="rt-dom-chip">
                        <span>{d}</span>
                        <button
                          type="button"
                          disabled={savingRouting}
                          onClick={() => void handleRemoveCustomDomain(d)}
                          title="移除"
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                ) : null}

                <div className="rt-builtin-grid">
                  {builtinGroups.map((g) => (
                    <div key={g.id} className="rt-builtin-card">
                      <div className="rt-builtin-head">
                        <strong>{g.label}</strong>
                        <span className="rt-builtin-cnt">{g.domains.length} 域名</span>
                      </div>
                      <div className="rt-builtin-desc">{g.desc}</div>
                      <div className="rt-builtin-list">{g.domains.slice(0, 6).join(' · ')}{g.domains.length > 6 ? ' …' : ''}</div>
                    </div>
                  ))}
                </div>
              </div>
            </>
          ) : null}

          {/* TAB 3: Live Domain Monitor */}
          {sub === 'monitor' ? (
            <>
              <div className="sec-bar">
                <div className="sec-bar-left">
                  {(
                    [
                      ['guard', `仅看家宽 (${monitor.summary.guard})`, 'guard'],
                      ['fast', `极速单跳 (${monitor.summary.fast})`, ''],
                      ['direct', `直连 (${monitor.summary.direct})`, ''],
                      ['reject', `已拦截 (${monitor.summary.reject})`, 'reject'],
                      ['all', `全部 (${monitor.summary.total})`, ''],
                    ] as const
                  ).map(([k, lbl, tone]) => (
                    <button
                      key={k}
                      type="button"
                      className={`sec-filter-chip${monTrackFilter === k ? ' active' : ''}${tone ? ` ${tone}` : ''}`}
                      onClick={() => setMonTrackFilter(k)}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
                <div className="sec-bar-right">
                  <input
                    type="text"
                    className="search-input rt-search"
                    placeholder="搜索域名、应用或规则…"
                    value={monSearch}
                    onChange={(e) => setMonSearch(e.target.value)}
                  />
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
                    disabled={monBusy || monitor.domains.length === 0}
                    onClick={() => void handleControlMonitor('clear')}
                  >
                    清空
                  </button>
                </div>
              </div>

              {filteredMonitorDomains.length === 0 ? (
                <div className="empty-card">
                  <div className="empty-title">
                    {monitor.enabled ? '暂未捕获到该轨道的域名请求' : '域名监控已暂停'}
                  </div>
                  <div className="empty-sub">
                    {monitor.enabled
                      ? '发起任意浏览或 AI 请求后，这里会自动记录所有命中家宽 / 极速 / 直连的域名、触发规则与发起应用。'
                      : '点击右上角「开启监控」即可实时追踪所有走家宽与分流的域名请求。'}
                  </div>
                </div>
              ) : (
                <div className="mon-list">
                  {filteredMonitorDomains.slice(0, 120).map((d) => {
                    const isGuard = d.track === 'guard_ssfp' || d.track === 'guard';
                    const badgeCls =
                      d.track === 'reject'
                        ? 'm-err'
                        : d.track === 'guard_ssfp'
                          ? 'm-upgrade'
                          : d.track === 'guard'
                            ? 'm-proxy'
                            : d.track === 'fast'
                              ? 'm-remote'
                              : 'm-system';
                    const badgeTxt =
                      d.track === 'reject'
                        ? '已拦截'
                        : d.track === 'guard_ssfp'
                          ? '家宽 · 抗指纹'
                          : d.track === 'guard'
                            ? '家宽 · 标准'
                            : d.track === 'fast'
                              ? '极速单跳'
                              : '直连';
                    const canPinToGuard = !isGuard && d.track !== 'reject' && d.host.includes('.') && !/^\d+\.\d+\.\d+\.\d+$/.test(d.host);
                    return (
                      <div key={`${d.track}|${d.host}`} className="mon-row">
                        <div className="mon-main">
                          <div className="mon-top">
                            <span className={`ev-badge ${badgeCls}`}>{badgeTxt}</span>
                            <span className="mon-host" title="点击复制域名" onClick={() => copyDomainText(d.host)}>
                              {d.host}
                            </span>
                            {d.lastRule ? <span className="mon-rule-pill">{d.lastRule}</span> : null}
                            {d.activeCount > 0 ? <span className="sec-dot green" title={`当前 ${d.activeCount} 条活跃`} /> : null}
                          </div>
                          <div className="mon-sub">
                            <span>{d.processes.length > 0 ? d.processes.join(' · ') : '系统/浏览器'}</span>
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
                          {canPinToGuard ? (
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={savingRouting}
                              onClick={() => void handleAddCustomDomain(d.host)}
                              data-tip={`将 ${d.host} 加入必走固定家宽域名名单`}
                            >
                              + 锁进家宽
                            </button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          ) : null}

          {/* TAB 4: Live Connections */}
          {sub === 'conns' ? (
            <>
              <div className="sec-bar">
                <div className="sec-bar-left">
                  {(
                    [
                      ['all', `海外活跃 (${activeOverseasCount})`, ''],
                      ['ssfp', `家宽抗指纹 (${cntSSFP})`, 'guard'],
                      ['vless', `家宽标准 (${cntVless})`, 'guard'],
                      ['fast', `极速单跳 (${cntFast})`, ''],
                      ['direct', `本地直连 (${cntDirect})`, ''],
                      ...(cntReject > 0 ? ([['reject', `已拦截 (${cntReject})`, 'reject']] as const) : []),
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
                <div className="sec-bar-right">
                  <button type="button" className="btn btn-sm" onClick={() => void loadData(true)}>刷新</button>
                  <button type="button" className="btn btn-sm" disabled={severing} onClick={handleSeverConns}>
                    {severing ? '切流中…' : '旧连接切流'}
                  </button>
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
                    const badgeCls =
                      kind === 'reject'
                        ? 'm-err'
                        : kind === 'ssfp'
                          ? 'm-upgrade'
                          : kind === 'vless'
                            ? 'm-proxy'
                            : kind === 'fast'
                              ? 'm-remote'
                              : 'm-system';
                    const badgeTxt =
                      kind === 'reject'
                        ? '已拦截'
                        : kind === 'ssfp'
                          ? '家宽 · 抗指纹'
                          : kind === 'vless'
                            ? '家宽 · 标准'
                            : kind === 'fast'
                              ? '极速单跳'
                              : '直连';
                    const hops = [...(cn.chains || [])]
                      .reverse()
                      .filter((x) => x !== 'SR-EXIT-GUARD' && x !== 'SR-FAST')
                      .join(' → ');
                    return (
                      <div className="mon-row" key={cn.id || idx}>
                        <div className="mon-main">
                          <div className="mon-top">
                            <span className={`ev-badge ${badgeCls}`}>{badgeTxt}</span>
                            <span className="mon-host">{host}</span>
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
          ) : null}

          {/* TAB 5: Security Audit Logs */}
          {sub === 'logs' ? (
            <>
              <div className="sec-bar">
                <div className="sec-bar-left">
                  {(
                    [
                      ['all', `全部 (${counts.all})`],
                      ['ssfp', `抗指纹 (${counts.ssfp})`],
                      ['guard', `出口核验 (${counts.guard})`],
                      ['rule', `分流规则 (${counts.rule})`],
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
                <div className="sec-bar-right">
                  <button type="button" className="btn btn-sm" disabled={probing} onClick={handleProbeNow}>
                    {probing ? '复检中…' : '复检出口'}
                  </button>
                  <button type="button" className="btn btn-sm" disabled={clearingLogs} onClick={handleClearLogs}>
                    {clearingLogs ? '清空中…' : '清空日志'}
                  </button>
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
                          ? 'm-upgrade'
                          : ev.kind === 'guard'
                            ? 'm-remote'
                            : 'm-proxy';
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
          ) : null}
        </div>
      </div>
    </section>
  );
}
