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
  ProxyConnection,
  RoutingSplitConfig,
  SecurityEventItem,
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

export function SecurityPage({ state, onRefreshState, onAction, onToast }: SecurityPageProps) {
  const [sub, setSub] = useState<'checkup' | 'routing' | 'conns' | 'logs'>('checkup');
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

  const normalizeRoutingConfig = useCallback((cfg?: RoutingSplitConfig): RoutingSplitConfig => ({
    mode: cfg?.mode === 'smart' ? 'smart' : 'global',
    customDomains: Array.isArray(cfg?.customDomains) ? cfg.customDomains : [],
    appRules: Array.isArray(cfg?.appRules) ? cfg.appRules : [],
  }), []);

  // Dual-track routing & Antify-style per-app rules state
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
        const [evData, cnData] = await Promise.all([
          apiGet<{ events?: SecurityEventItem[] }>('/api/security/events'),
          apiGet<{ connections?: ProxyConnection[] }>('/api/connections'),
        ]);
        if (!mountedRef.current) return;
        setEvents(Array.isArray(evData.events) ? evData.events : []);
        setConns(Array.isArray(cnData.connections) ? cnData.connections : []);
        if (showTip) onToast('已刷新安全加固状态与实时连接');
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
    }, 3500);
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

  const { cntSSFP, cntVless, cntFast, cntDirect, cntReject, activeConns } = useMemo(() => {
    let cs = 0;
    let cv = 0;
    let cf = 0;
    let cd = 0;
    let cr = 0;
    const rows: Array<{ cn: ProxyConnection; kind: 'ssfp' | 'vless' | 'fast' | 'reject' }> = [];
    for (const cn of conns) {
      const chains = cn.chains || [];
      if (chains.includes('SR-EXIT-PROBE')) continue;
      const isReject = chains.includes('REJECT') || chains.includes('REJECT-DROP');
      if (isReject) {
        cr++;
        rows.push({ cn, kind: 'reject' });
        continue;
      }
      const hasSSFP = chains.some((ch) => ch.includes('SSFP'));
      const hasFast = chains.includes('SR-FAST') || chains.some((ch) => ch.startsWith('Hop · '));
      const hasGuard = chains.includes('SR-EXIT-GUARD') || chains.includes('SmartRealm') || hasSSFP;
      if (hasSSFP) {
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
      }
    }
    return { cntSSFP: cs, cntVless: cv, cntFast: cf, cntDirect: cd, cntReject: cr, activeConns: rows };
  }, [conns]);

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

  async function handleAddCustomDomain() {
    if (savingRouting) return;
    const raw = domainInput.trim();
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
      onToast('未添加有效新域名（请检查域名格式，如 example.com）', true);
      return;
    }
    setDomainInput('');
    onToast(`已新增 ${added} 个必走固定出口域名（共 ${saved.customDomains.length} 个）`);
  }

  async function handleRemoveCustomDomain(dom: string) {
    const nextDomains = splitCfg.customDomains.filter((d) => d !== dom);
    await saveRoutingConfig(
      { ...splitCfg, customDomains: nextDomains },
      `已移除自定义域名 ${dom}`,
    );
  }

  function currentPolicyForApp(cand: AppCandidate): 'default' | 'guard' | 'fast' | 'direct' {
    const found = splitCfg.appRules.find(
      (r) => r.matchBy === cand.matchBy && r.match.toLowerCase() === cand.match.toLowerCase(),
    );
    if (!found) return 'default';
    if (found.policy === 'guard' || found.policy === 'fast' || found.policy === 'direct') {
      return found.policy;
    }
    return 'default';
  }

  async function handleSetAppPolicy(cand: AppCandidate, policy: 'default' | 'guard' | 'fast' | 'direct') {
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
        ? '必走固定出口'
        : policy === 'fast'
          ? '极速单跳'
          : policy === 'direct'
            ? '直连'
            : '恢复默认分流';
    await saveRoutingConfig(
      { ...splitCfg, appRules: nextRules },
      `${cand.name} 已设为「${polLabel}」`,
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

  const fraudScore =
    effectiveIPPure?.ok && typeof effectiveIPPure.fraudScore === 'number'
      ? effectiveIPPure.fraudScore
      : null;
  const fraudTone =
    fraudScore == null
      ? 'pill-gray'
      : fraudScore <= 15
        ? 'pill-green'
        : fraudScore <= 40
          ? 'pill-blue'
          : fraudScore <= 70
            ? 'pill-amber'
            : 'pill-red';

  return (
    <section className="content">
      {/* Top Hero: Dual-Track Split Switch + SSFP Toggle + Compact Pipeline */}
      <div className="card sec-hero-card">
        <div className="sec-hero-top">
          <div className="sec-hero-left">
            <div className={`sec-hero-icon${blocked ? ' blocked' : ssfpOn ? ' on' : ''}`}>
              <svg viewBox="0 0 24 24" width={20} height={20} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                <polyline points="9 12 11 14 15 10" />
              </svg>
            </div>
            <div style={{ minWidth: 0 }}>
              <div className="sec-hero-title-row">
                <span className="sec-hero-title">安全加固与双轨分流</span>
                <span className={`pill ${smartMode ? 'pill-blue' : smartDegraded ? 'pill-amber' : 'pill-gray'}`}>
                  {smartMode ? '双轨智能分流' : smartDegraded ? '已降级为全局家宽' : '全局家宽'}
                </span>
                <span
                  className={`pill ${
                    !builtinOn
                      ? 'pill-gray'
                      : blocked
                        ? 'pill-red'
                        : ssfpOn
                          ? 'pill-green'
                          : 'pill-gray'
                  }`}
                >
                  {!builtinOn
                    ? '需启用内置内核'
                    : blocked
                      ? '出口熔断拒网中'
                      : ssfpOn
                        ? `抗指纹 · ${ssfpProfileLabel}`
                        : '标准加速模式'}
                </span>
              </div>
              <div className="sec-hero-sub">
                {smartMode
                  ? '智能分流已开启：Claude / ChatGPT / Gemini / 风控与指定应用 100% 锁死固定家宽并阻断 QUIC 绕过，GitHub / 下载 / 普通外网走单跳极速机场。'
                  : smartDegraded
                    ? '当前订阅未检测到单跳 Hop 节点，已自动降级为全局家宽保护；请先同步最新订阅后再启用双轨极速。'
                    : '全局家宽模式：全部海外流量强制走固定住宅出口并受熔断保护；可切换「智能分流」大幅提升日常网页与下载速度。'}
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
            <div className="sec-hero-right">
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

        {/* Dual-Track Live Status Strip */}
        <div className="sec-track-grid">
          <div className={`sec-track-card${blocked ? ' blocked' : ' guard'}`}>
            <div className="sec-track-head">
              <span className="sec-track-tag guard">轨道 A · 高防家宽专道</span>
              <span className={`pill ${blocked ? 'pill-red' : builtinOn ? 'pill-green' : 'pill-gray'}`}>
                {blocked ? '熔断拒网中' : ssfpOn ? ssfpCnName : '标准 VLESS (:443)'}
              </span>
            </div>
            <div className="sec-track-val">
              <strong>{realExit}</strong>
              {effectiveIPPure?.ok && effectiveIPPure.guardDelayMs ? (
                <span className="sec-track-ms">{effectiveIPPure.guardDelayMs} ms</span>
              ) : null}
            </div>
            <div className="sec-track-sub">
              {smartMode
                ? `覆盖 AI / 风控 + ${splitCfg.appRules.filter((r) => r.policy === 'guard').length} 个必走应用 + ${splitCfg.customDomains.length} 个自定义域名 · 熔断防泄漏`
                : `覆盖全部海外流量 · 最近核验 ${c.exitGuardLastAt ? fmtAgo(c.exitGuardLastAt) : '待探测'}`}
            </div>
          </div>

          <div className={`sec-track-card${smartMode ? ' fast' : ' muted'}`}>
            <div className="sec-track-head">
              <span className="sec-track-tag fast">轨道 B · 极速单跳外网</span>
              <span className={`pill ${smartMode ? 'pill-blue' : 'pill-gray'}`}>
                {smartMode ? '已启用 (SR-FAST)' : '待机（全局模式）'}
              </span>
            </div>
            <div className="sec-track-val">
              <strong>
                {smartMode
                  ? (effectiveIPPure?.fastNode || fastNode || c.fastActiveNode || '自动择优单跳节点').replace(/^Hop · /, '')
                  : '切至「智能分流」启用'}
              </strong>
              {smartMode && effectiveIPPure?.fastDelayMs ? (
                <span className="sec-track-ms fast">{effectiveIPPure.fastDelayMs} ms</span>
              ) : null}
            </div>
            <div className="sec-track-sub">
              {smartMode
                ? `GitHub / npm / Docker / YouTube 与常规下载直出单跳机场，放行 HTTP/3 · 当前 ${cntFast} 条活跃`
                : '开启后可让 GitHub、下载与日常浏览跳过二跳与 165ms 整形，延迟降 70%+'}
            </div>
          </div>
        </div>
      </div>

      {/* Main 4-Tab Workbench: Checkup (default) | Routing & Apps | Live Conns | Logs */}
      <div className="card sec-audit-card">
        <div className="sec-audit-head">
          <div className="seg-tabs">
            <button type="button" className={`seg-btn${sub === 'checkup' ? ' active' : ''}`} onClick={() => setSub('checkup')}>
              出口体检 · IPPure
            </button>
            <button type="button" className={`seg-btn${sub === 'routing' ? ' active' : ''}`} onClick={() => setSub('routing')}>
              应用与分流规则
              {splitCfg.appRules.length + splitCfg.customDomains.length > 0 ? (
                <span className="sec-tab-cnt">{splitCfg.appRules.length + splitCfg.customDomains.length}</span>
              ) : null}
            </button>
            <button type="button" className={`seg-btn${sub === 'conns' ? ' active' : ''}`} onClick={() => setSub('conns')}>
              实时连接 ({cntSSFP + cntVless + cntFast + cntReject})
            </button>
            <button type="button" className={`seg-btn${sub === 'logs' ? ' active' : ''}`} onClick={() => setSub('logs')}>
              加固日志
            </button>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
            {sub === 'checkup' ? (
              <>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={loadingIPPure || !builtinOn}
                  onClick={() => void fetchIPPure(true)}
                >
                  {loadingIPPure ? '测 IPPure 中…' : '测 IPPure'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={runningCheckup || !builtinOn}
                  onClick={() => void handleRunFullCheckup()}
                >
                  {runningCheckup ? '全面体检中…' : '一键全面体检'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => onAction('open', '正在浏览器打开网页版 Checkup…', { path: '/checkup' })}
                  data-tip="打开 Web 控制台完整版网络透视（含浏览器指纹与缓冲膨胀测速）"
                >
                  网页版 Checkup ↗
                </button>
              </>
            ) : null}
            {sub === 'conns' ? (
              <>
                <button type="button" className="btn btn-sm" onClick={() => void loadData(true)}>刷新</button>
                <button type="button" className="btn btn-sm" disabled={severing} onClick={handleSeverConns}>
                  {severing ? '切流中…' : '旧连接立即切流'}
                </button>
              </>
            ) : null}
            {sub === 'logs' ? (
              <>
                <button type="button" className="btn btn-sm" disabled={probing} onClick={handleProbeNow}>
                  {probing ? '复检中…' : '复检出口'}
                </button>
                <button type="button" className="btn btn-sm" disabled={clearingLogs} onClick={handleClearLogs}>
                  {clearingLogs ? '清空中…' : '清空日志'}
                </button>
              </>
            ) : null}
          </div>
        </div>

        {/* TAB 1: IPPure Purity + Local Checkup */}
        {sub === 'checkup' ? (
          <div className="chk-wrap">
            {/* IPPure Purity Card */}
            <div className="chk-ippure-card">
              <div className="chk-ippure-left">
                <div className={`chk-score-ring ${fraudTone}`}>
                  <div className="chk-score-num">{fraudScore != null ? fraudScore : '—'}</div>
                  <div className="chk-score-sub">IPPure 风险</div>
                </div>
                <div style={{ minWidth: 0 }}>
                  <div className="chk-ippure-title">
                    <strong>{effectiveIPPure?.ok ? effectiveIPPure.ip : realExit}</strong>
                    {effectiveIPPure?.ok ? (
                      <>
                        <span className={`pill ${fraudTone}`}>{effectiveIPPure.grade}</span>
                        <span className={`pill ${effectiveIPPure.isResidential ? 'pill-green' : 'pill-amber'}`}>
                          {effectiveIPPure.isResidential ? '原生住宅 IP' : '非住宅 / 机房'}
                        </span>
                        <span className={`pill ${effectiveIPPure.isBroadcast ? 'pill-amber' : 'pill-blue'}`}>
                          {effectiveIPPure.isBroadcast ? '广播 IP' : '原生非广播'}
                        </span>
                      </>
                    ) : (
                      <span className="pill pill-gray">
                        {loadingIPPure ? '正在通过本机代理查询 IPPure…' : effectiveIPPure?.error || '点击右上角「测 IPPure」验证'}
                      </span>
                    )}
                  </div>
                  <div className="chk-ippure-meta">
                    {effectiveIPPure?.ok
                      ? [
                          effectiveIPPure.asn ? `AS${effectiveIPPure.asn}` : '',
                          effectiveIPPure.org || '',
                          `${effectiveIPPure.city || ''}${effectiveIPPure.region ? `, ${effectiveIPPure.region}` : ''}${effectiveIPPure.countryCode ? ` (${effectiveIPPure.countryCode})` : ''}`.trim(),
                          effectiveIPPure.timezone || '',
                        ]
                          .filter(Boolean)
                          .join(' · ')
                      : '基于 my.ippure.com/v1/info 经本机真实代理链路实时核验（越低越纯净，≤15 为极纯净）'}
                  </div>
                </div>
              </div>
              {effectiveIPPure?.ok && effectiveIPPure.checkedAt ? (
                <div className="chk-ippure-right">
                  <span>{typeof effectiveIPPure.latencyMs === 'number' && effectiveIPPure.latencyMs > 0 ? `${effectiveIPPure.latencyMs} ms` : '—'}</span>
                  <small>更新于 {fmtAgo(effectiveIPPure.checkedAt)}</small>
                </div>
              ) : null}
            </div>

            {/* Full Checkup Results (or quick prompt before first run) */}
            {!checkup ? (
              <div className="chk-empty-bar">
                <span>点击上方「一键全面体检」，由本机真实代理并行实测 Claude / ChatGPT / Gemini / Cursor / GitHub / Netflix 解锁状态、轨道命中、DNSBL 黑名单与四重防泄漏。</span>
              </div>
            ) : (
              <>
                {/* 4 Leak Checks + DNSBL */}
                <div className="chk-section-head">
                  <span>防泄漏与黑名单核验</span>
                  <span className={`pill ${checkup.listedCount === 0 ? 'pill-green' : 'pill-red'}`}>
                    DNSBL 黑名单 {checkup.listedCount} / {(checkup.blacklists || []).length || 5} 命中
                  </span>
                </div>
                <div className="chk-leak-grid">
                  {(checkup.leaks || []).map((lk) => (
                    <div key={lk.id} className={`chk-leak-item${lk.ok ? ' ok' : ' bad'}`}>
                      <div className="chk-leak-top">
                        <span className={`sec-rule-dot ${lk.ok ? 'ok' : 'bad'}`} />
                        <strong>{lk.label}</strong>
                        <span className={`pill ${lk.ok ? 'pill-green' : 'pill-red'}`} style={{ marginLeft: 'auto', fontSize: 10 }}>
                          {lk.ok ? '通过' : '异常'}
                        </span>
                      </div>
                      <div className="chk-leak-detail">{lk.detail}</div>
                    </div>
                  ))}
                </div>

                {/* Real Local-Proxy AI & Streaming Unlock Matrix */}
                <div className="chk-section-head">
                  <span>AI 与主流服务本机真实解锁（含实际命中轨道）</span>
                  <span className="chk-section-sub">
                    可用 {(checkup.services || []).filter((x) => x.status === 'ok').length} / {(checkup.services || []).length}
                  </span>
                </div>
                <div className="chk-svc-grid">
                  {(checkup.services || []).map((sv) => {
                    const stCls = sv.status === 'ok' ? 'pill-green' : sv.status === 'blocked' ? 'pill-red' : 'pill-amber';
                    const stTxt = sv.status === 'ok' ? '可用' : sv.status === 'blocked' ? '受限' : '超时';
                    const isGuard = sv.track === 'guard';
                    return (
                      <div key={sv.id} className="chk-svc-card">
                        <div className="chk-svc-top">
                          <strong>{sv.name}</strong>
                          <span className={`pill ${isGuard ? 'pill-green' : 'pill-blue'}`} style={{ fontSize: 10, padding: '1px 6px' }}>
                            {isGuard ? '家宽 144' : '极速单跳'}
                          </span>
                        </div>
                        <div className="chk-svc-bot">
                          <span className={`pill ${stCls}`} style={{ fontSize: 10, padding: '1px 6px' }}>{stTxt}</span>
                          <span className="chk-svc-note">{sv.note}</span>
                          <span className="chk-svc-ms">{sv.latencyMs > 0 ? `${sv.latencyMs} ms` : '—'}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        ) : null}

        {/* TAB 2: Antify-Style Per-App Routing + High-Trust 144 Domains */}
        {sub === 'routing' ? (
          <div className="rt-wrap">
            <div className="rt-block">
              <div className="rt-head">
                <div>
                  <div className="rt-title">按应用分流（仿 Antify · 支持主程序及全部 Helper 子进程）</div>
                  <div className="rt-sub">
                    开启 TUN 时精准生效（macOS 按 .app 路径正则匹配，Windows 按进程名匹配）。为任意应用单独指定「必走 144 / 极速单跳 / 直连」。
                  </div>
                </div>
                <button type="button" className="btn btn-sm" onClick={() => void loadRouting()}>
                  重新扫描应用
                </button>
              </div>

              <div className="rt-app-grid">
                {mergedAppCandidates.map((cand) => {
                  const cur = currentPolicyForApp(cand);
                  return (
                    <div key={cand.id} className="rt-app-row">
                      <div className="rt-app-info">
                        <div className="rt-app-name">
                          <span>{cand.name}</span>
                          {cand.running ? <span className="pill pill-green" style={{ fontSize: 9.5, padding: '0px 5px' }}>运行中</span> : null}
                        </div>
                        <div className="rt-app-match" title={cand.match}>{cand.match}</div>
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

              <div className="rt-add-row">
                <input
                  type="text"
                  className="search-input"
                  style={{ flex: 1, paddingLeft: 10 }}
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
                  添加应用规则
                </button>
              </div>
            </div>

            <div className="rt-block">
              <div className="rt-head">
                <div>
                  <div className="rt-title">必走固定出口（{realExit}）域名规则</div>
                  <div className="rt-sub">
                    智能分流模式下，以下内置高风控/AI 分组及你的自定义域名 100% 强制走家宽出口并受熔断保护。
                  </div>
                </div>
              </div>

              <div className="rt-add-row" style={{ marginBottom: 10 }}>
                <input
                  type="text"
                  className="search-input"
                  style={{ flex: 1, paddingLeft: 10 }}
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
                  加入必走名单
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
                      <span className="pill pill-green" style={{ fontSize: 10 }}>{g.domains.length} 域名</span>
                    </div>
                    <div className="rt-builtin-desc">{g.desc}</div>
                    <div className="rt-builtin-list">{g.domains.slice(0, 6).join(' · ')}{g.domains.length > 6 ? ' …' : ''}</div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        ) : null}

        {/* TAB 3: Live Connections by Track */}
        {sub === 'conns' ? (
          <div className="conn-list" style={{ marginTop: 10 }}>
            <div className="sec-conn-summary">
              <span className="pill pill-green">家宽抗指纹 {cntSSFP} 条</span>
              <span className="pill pill-blue">家宽标准 {cntVless} 条</span>
              <span className="pill pill-blue">极速单跳 {cntFast} 条</span>
              {cntReject > 0 ? <span className="pill pill-red">已拦截 {cntReject} 条</span> : null}
              <span className="pill pill-gray">本地与直连 {cntDirect} 条</span>
            </div>
            {activeConns.length === 0 ? (
              <div className="empty-card">
                <div className="empty-title">暂无活跃海外连接</div>
                <div className="empty-sub">打开网页或 AI 应用后，这里会实时显示每个连接命中的具体轨道（固定家宽 vs 极速单跳）。</div>
              </div>
            ) : (
              activeConns.slice(0, 80).map(({ cn, kind }, idx) => {
                const m = cn.metadata || {};
                const host = `${m.host || m.destinationIP || '—'}${m.destinationPort ? `:${m.destinationPort}` : ''}`;
                const proc = m.process || m.type || '应用';
                const badgeCls =
                  kind === 'reject'
                    ? 'm-err'
                    : kind === 'ssfp'
                      ? 'm-upgrade'
                      : kind === 'vless'
                        ? 'm-proxy'
                        : 'm-remote';
                const badgeTxt =
                  kind === 'reject'
                    ? '已拦截'
                    : kind === 'ssfp'
                      ? '家宽 · 抗指纹'
                      : kind === 'vless'
                        ? '家宽 · 标准'
                        : '极速单跳';
                // Mihomo chains are ordered [leafProxy, ..., entryGroup]; reverse for logical entry -> exit display.
                const hops = [...(cn.chains || [])]
                  .reverse()
                  .filter((x) => x !== 'SR-EXIT-GUARD' && x !== 'SR-FAST')
                  .join(' → ');
                return (
                  <div className="conn-row" key={cn.id || idx}>
                    <div className="conn-main">
                      <div className="conn-top">
                        <span className={`ev-badge ${badgeCls}`}>{badgeTxt}</span>
                        <span className="conn-host">{host}</span>
                      </div>
                      <div className="conn-sub">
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
                    <div className="conn-meta">
                      <div>↓ {fmtBytes(cn.download)}</div>
                      <div>↑ {fmtBytes(cn.upload)}</div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        ) : null}

        {/* TAB 4: Security Audit Logs */}
        {sub === 'logs' ? (
          <>
            <div className="filter-pills" style={{ marginTop: 10 }}>
              {(
                [
                  ['all', '全部', counts.all],
                  ['ssfp', '抗指纹切换', counts.ssfp],
                  ['guard', '出口核验与熔断', counts.guard],
                  ['rule', '分流与防泄漏', counts.rule],
                ] as const
              ).map(([key, label, cnt]) => (
                <button
                  type="button"
                  key={key}
                  className={`chip${filter === key ? ' active' : ''}`}
                  onClick={() => setFilter(key)}
                >
                  {label}
                  {cnt > 0 ? <span className="chip-cnt">{cnt}</span> : null}
                </button>
              ))}
            </div>

            {filteredEvents.length === 0 ? (
              <div className="empty-card" style={{ marginTop: 10 }}>
                <div className="empty-title">暂无安全加固记录</div>
                <div className="empty-sub">启动内置加速内核、切换分流模式、切换抗指纹或触发出口核验后，详细过程会实时记录在此。</div>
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
    </section>
  );
}
