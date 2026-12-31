import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiGet, apiPost } from '../shared/api';
import { fmtDur, fmtHMS } from '../shared/format';
import { LoginEnrollForm } from '../shared/LoginEnrollForm';
import type { EnrollFormClasses } from '../shared/LoginEnrollForm';
import type { AgentState, LogEntryItem, ThemePref, TrafficMonitorSnapshot } from '../shared/types';
import { BrandLogoSvg } from '../panel/components/Icons';
import { accountStatus, isProtectionAllowed, needsMeshSetup, isRemoteAllowed, isMeshAllowed } from '../shared/serviceStatus';
import { LaneMini } from './LaneMini';
import './localSummary.css';

type PopTab = 'nodes' | 'mesh' | 'tasks';
type PopLogFilter = 'all' | 'job' | 'warn';

function fmtSpeed(bps?: number): string {
  if (!bps || bps < 0) return '0 B/s';
  if (bps < 1024) return `${bps} B/s`;
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(1)} KB/s`;
  return `${(bps / 1024 / 1024).toFixed(2)} MB/s`;
}

function delayClass(ms?: number): string {
  if (!ms || ms <= 0) return '';
  if (ms < 450) return 'good';
  if (ms < 1100) return 'mid';
  return 'bad';
}

function resolvePopTheme(pref: ThemePref): 'glacier' | 'deeptide' | 'basalt' {
  if (pref === 'glacier' || pref === 'deeptide' || pref === 'basalt') return pref;
  const dark = typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  return dark ? 'deeptide' : 'glacier';
}

/** 登录表单在小窗里的样式。 */
const ENROLL_CLASSES: EnrollFormClasses = {
  form: 'ob-card',
  field: 'ob-field',
  label: 'ob-label',
  input: 'ob-input',
  submit: 'ob-btn',
  link: 'ob-link',
  error: 'core-err',
};

export function PopoverApp() {
  const [state, setState] = useState<AgentState | null>(null);
  const [activeTab, setActiveTab] = useState<PopTab>('nodes');
  const [selectedProv, setSelectedProv] = useState('全部');
  const [search, setSearch] = useState('');
  const [speedHistory, setSpeedHistory] = useState<number[]>(() => new Array<number>(24).fill(0));
  const [dismissedTaskId, setDismissedTaskId] = useState('');
  const [lastSeenRemoteTaskId, setLastSeenRemoteTaskId] = useState('');
  const [visible, setVisible] = useState<boolean>(() => !document.hidden);
  const [monitor, setMonitor] = useState<TrafficMonitorSnapshot | null>(null);

  // Overlays
  const [logOpen, setLogOpen] = useState(false);
  const [logFilter, setLogFilter] = useState<PopLogFilter>('all');
  const [cachedLogs, setCachedLogs] = useState<LogEntryItem[]>([]);

  // Toast
  const [toastMsg, setToastMsg] = useState('');
  const [toastShow, setToastShow] = useState(false);

  const busyRef = useRef(false);
  const themeRef = useRef<ThemePref>('system');
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    setToastShow(true);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToastShow(false), 1800);
  }, []);

  const syncTheme = useCallback((pref: ThemePref) => {
    themeRef.current = pref;
    document.documentElement.setAttribute('data-theme', resolvePopTheme(pref));
  }, []);

  useEffect(() => {
    syncTheme('system');
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (!mq?.addEventListener) return;
    const onChange = () => {
      if (themeRef.current === 'system') syncTheme('system');
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [syncTheme]);

  const fetchState = useCallback(async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    try {
      const next = await apiGet<AgentState>('/api/state');
      setState(next);
      if (
        next.theme === 'system' ||
        next.theme === 'glacier' ||
        next.theme === 'deeptide' ||
        next.theme === 'basalt'
      ) {
        syncTheme(next.theme);
      }
      setSpeedHistory((prev) => {
        const arr = [...prev, (next.upSpeed || 0) + (next.downSpeed || 0)];
        if (arr.length > 24) arr.shift();
        return arr;
      });
    } catch {
      // ignore transient error
    } finally {
      busyRef.current = false;
    }
  }, [syncTheme]);

  useEffect(() => {
    window.__srSetVisible = (vis: boolean) => setVisible(!!vis);
    const onVis = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  useEffect(() => {
    if (!visible) return;
    fetchState();
    const id = window.setInterval(() => {
      if (!document.hidden) fetchState();
    }, 1800);
    return () => window.clearInterval(id);
  }, [fetchState, visible]);

  // 各线路的连接数决定彩带粗细。只在小窗打开且代理开着时读，读失败保留上一次的结果。
  const profiles = state?.profiles;
  const noActiveProfile = !state?.online && !state?.core?.coreRunning && state?.core?.mode !== 'builtin'
    && (profiles?.localOnly || profiles?.servicesAllowed === false) && profiles.activeKind !== 'custom';
  const showLanes = !noActiveProfile && isProtectionAllowed(state?.profiles);
  const pollLanes = showLanes && visible && !!state?.online;
  useEffect(() => {
    if (!pollLanes) return;
    let alive = true;
    const load = () =>
      apiGet<TrafficMonitorSnapshot>('/api/security/monitor')
        .then((next) => alive && setMonitor(next))
        .catch(() => undefined);
    void load();
    const id = window.setInterval(load, 5000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, [pollLanes]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  // Mark remote tasks as seen when viewing tasks tab
  useEffect(() => {
    if (activeTab === 'tasks' && state?.tasks?.length) {
      const latestRemote = state.tasks.find((t) => t.source === '管理端');
      if (latestRemote) setLastSeenRemoteTaskId(latestRemote.id);
    }
  }, [activeTab, state?.tasks]);

  const copyTextVal = useCallback(
    (val?: string, label?: string) => {
      if (!val) return;
      if (navigator.clipboard?.writeText) {
        navigator.clipboard
          .writeText(val)
          .then(() => showToast(`已复制${label || ''}: ${val}`))
          .catch(() => showToast(`${label || ''}: ${val}`));
      } else {
        showToast(`${label || ''}: ${val}`);
      }
    },
    [showToast],
  );

  const doAction = useCallback(
    async (action: string, extra?: Record<string, unknown>) => {
      const toastMap: Record<string, string> = {
        measure: '正在探测当前线路…',
        all: '正在并发测速全部节点…',
        auto: '正在恢复自动择优…',
        select: `正在切换至 ${String(extra?.node || '')}`,
        startCore: '正在启动灵域内置代理…',
        stopCore: '正在停止内置代理并恢复系统代理…',
        migrateCore: '正在预下载内置内核并平滑接管代理…',
        startMesh: '正在连接异地组网…',
        stopMesh: '正在断开内置异地组网…',
        startRemote: '正在启动远程协助…',
        stopRemote: '正在关闭远程桌面…',
        toggleSysProxy: '正在切换系统代理…',
        toggleTun: '正在切换 TUN 全局模式…',
        refreshSub: '正在同步最新订阅配置…',
        probeExitGuard: '正在立即实测固定出口…',
      };
      if (toastMap[action]) showToast(toastMap[action]);
      try {
        await apiPost('/api/action', { action, ...(extra || {}) });
        window.setTimeout(fetchState, 350);
      } catch (e) {
        showToast(e instanceof Error ? e.message : '操作失败');
      }
    },
    [fetchState, showToast],
  );

  const loadLogs = useCallback(async () => {
    try {
      const data = await apiGet<{ lines?: LogEntryItem[] }>('/api/logs');
      setCachedLogs(Array.isArray(data.lines) ? data.lines : []);
    } catch {
      showToast('读取日志失败');
    }
  }, [showToast]);

  const onEnrolled = useCallback(() => {
    showToast('登录成功，正在准备线路…');
    window.setTimeout(fetchState, 400);
  }, [fetchState, showToast]);

  const s = state || {};
  const online = !!s.online;
  const webAvailable = s.webConsoleAvailable === true;
  const meshAllowed = isMeshAllowed(profiles) && !needsMeshSetup(s);
  const remoteAllowed = isRemoteAllowed(profiles);
  const hasSavedProfile = profiles?.profiles?.some((profile) => profile.kind === 'custom');
  const c = s.core || {};
  const m = s.mesh || {};
  const r = s.remote || {};
  const routes = s.routes || [];
  const tasks = s.tasks || [];

  const provInfo = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const item of routes) {
      const p = item.provider || '其他';
      counts[p] = (counts[p] || 0) + 1;
    }
    const list = ['全部', ...Object.keys(counts).sort()];
    return { counts, list };
  }, [routes]);

  const effectiveProv = provInfo.list.includes(selectedProv) ? selectedProv : '全部';

  const filteredRoutes = useMemo(() => {
    const q = search.trim().toLowerCase();
    return routes
      .filter((item) => {
        if (effectiveProv !== '全部' && (item.provider || '其他') !== effectiveProv) return false;
        if (q && !(item.name || '').toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => {
        if (!!a.active !== !!b.active) return a.active ? -1 : 1;
        const da = (a.delayMs || 0) > 0 ? a.delayMs! : 999999;
        const db = (b.delayMs || 0) > 0 ? b.delayMs! : 999999;
        if (da !== db) return da - db;
        return (a.name || '').localeCompare(b.name || '');
      });
  }, [effectiveProv, routes, search]);

  const sortedPeers = useMemo(() => {
    return [...(m.peers || [])].sort((a, b) => {
      if (!!a.self !== !!b.self) return a.self ? -1 : 1;
      if (!!a.online !== !!b.online) return a.online ? -1 : 1;
      return (a.name || '').localeCompare(b.name || '');
    });
  }, [m.peers]);

  const sparkPoints = useMemo(() => {
    const max = Math.max(1024, ...speedHistory);
    return speedHistory
      .map((v, i) => {
        const x = (i / Math.max(1, speedHistory.length - 1)) * 96;
        const y = 18 - Math.min(1, v / max) * 15;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');
  }, [speedHistory]);

  // Live activity capsule
  const latestRemote = tasks.find((t) => t.source === '管理端');
  const hasUnreadRemote = !!(latestRemote && latestRemote.id !== lastSeenRemoteTaskId && activeTab !== 'tasks');
  const activeTask = tasks.find((t) => t.status === 'running') || tasks[0];
  const nowSec = Math.floor(Date.now() / 1000);
  const showLivePill = !!(
    activeTab !== 'tasks' &&
    activeTask &&
    activeTask.id !== dismissedTaskId &&
    (activeTask.status === 'running' ||
      activeTask.status === 'error' ||
      (activeTask.status === 'done' && activeTask.finishedAt && nowSec - activeTask.finishedAt <= 12))
  );

  const filteredLogs = useMemo(() => {
    return cachedLogs.filter((x) => {
      if (logFilter === 'all') return true;
      if (logFilter === 'job') return x.level === 'job' || x.level === 'upgrade';
      return x.level === 'warn' || x.level === 'err';
    });
  }, [cachedLogs, logFilter]);

  const loss = Number(s.lossPct || 0);
  const jitter = Number(s.jitterMs || 0);
  const mbps = Number(s.downMbps || 0);

  // 电源键在三种状态下做的事不同：内置内核在跑就关闭，外部代理在用就换成内置，都没有就启动。
  const power = {
    builtin: { action: 'stopCore', tip: '关闭代理' },
    external: { action: 'migrateCore', tip: '换成内置内核' },
    stopped: { action: 'startCore', tip: '开启代理' },
  }[c.mode === 'builtin' || c.mode === 'external' ? c.mode : 'stopped'];
  const shortcut = (
    <button
      type="button"
      className={noActiveProfile ? 'nav-link' : 'act-btn'}
      onClick={() => webAvailable ? doAction('open', { path: '/' }) : doAction('showMain')}
    >
      {webAvailable ? '监控中心' : '主窗口'}
    </button>
  );
  const pickedBy = !online ? '未开启' : !s.fixed ? '自动择优' : s.fixedSource === 'smart' ? '云端智能择优' : '手动锁定';
  const metrics = [
    { label: '丢包', value: online ? `${loss}%` : '—', cls: !online || loss === 0 ? '' : loss < 20 ? 'mid' : 'bad' },
    { label: '抖动', value: online ? `${jitter} ms` : '—', cls: !online || jitter <= 60 ? '' : jitter <= 180 ? 'mid' : 'bad' },
    { label: '吞吐', value: online && mbps > 0 ? `${mbps.toFixed(1)} M` : '—', cls: '' },
  ];

  return (
    <>
      <div className="app" inert={!!s.needsEnroll}>
        <header className="top">
          <div className="brand">
            <span className="logo">
              <BrandLogoSvg size={16} />
            </span>
            <span className="brand-title">灵域 · CloudRealm</span>
            <span className="ver">{s.version ? `v${s.version}` : '—'}</span>
          </div>
          <div className="top-right">
            <button className="icon-btn danger" type="button" title="退出 灵域" onClick={() => doAction('quit')}>
              <svg
                viewBox="0 0 24 24"
                width="13"
                height="13"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M10 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4M15 16l4-4-4-4M19 12H9" />
              </svg>
            </button>
          </div>
        </header>

        <section className="hero">
          {showLanes ? (
            <LaneMini
              state={s}
              monitor={monitor}
              busy={!!c.downloading}
              powerTip={c.downloading ? '正在准备内置内核' : power.tip}
              busyText={c.downloading ? '准备内核…' : '请稍等…'}
              speedText={online ? `↓ ${fmtSpeed(s.downSpeed)}\n↑ ${fmtSpeed(s.upSpeed)}` : '点一下开启'}
              onPower={() => doAction(power.action)}
              onCopyExitIP={() => copyTextVal(s.exitIP, '出口 IP')}
            />
          ) : (
            <div className="local-summary">
              <div>
                <b>{noActiveProfile ? accountStatus(profiles) : s.profiles?.activeName || '本机代理'}</b>
                <span>
                  {online ? `↓ ${fmtSpeed(s.downSpeed)}  ↑ ${fmtSpeed(s.upSpeed)}` : noActiveProfile
                    ? hasSavedProfile ? '在主窗口选择已保存的订阅' : '在主窗口导入订阅后即可开启代理'
                    : '代理未开启'}
                </span>
              </div>
              <button type="button" className="core-pill on" disabled={!!c.downloading}
                onClick={() => doAction(noActiveProfile ? 'showMain' : power.action)}>
                {c.downloading ? '准备内核…' : noActiveProfile
                  ? hasSavedProfile ? '选择订阅' : '导入订阅'
                  : power.tip}
              </button>
            </div>
          )}
          {showLanes && c.exitGuardBlocked ? (
            <div className="guard-bar" role="alert">
              <span title={c.exitGuardReason}>
                <b>出口已熔断</b> 走家宽的网站已暂停
              </span>
              <button type="button" onClick={() => doAction('probeExitGuard')}>
                重测
              </button>
            </div>
          ) : !noActiveProfile && (
            <div className="metrics">
              {metrics.map((x) => (
                <span key={x.label}>
                  {x.label} <b className={x.cls}>{x.value}</b>
                </span>
              ))}
              <svg className="spark" viewBox="0 0 96 20" preserveAspectRatio="none" aria-hidden="true">
                <polyline points={sparkPoints} />
              </svg>
            </div>
          )}
          {(online || showLanes) && (
            <div className="via">
              <span className="via-node" title={s.node}>
                {online ? s.node || '已连接' : '代理未开启'}
              </span>
              <span className={online && s.fixed && s.fixedSource !== 'smart' ? 'warn' : ''}>
                {c.mode === 'external' ? '外部代理' : pickedBy}
              </span>
            </div>
          )}
          {c.waiting && <div className="core-wait" role="status">{c.waiting}</div>}
          {c.lastError && <div className="core-err">{c.lastError}</div>}
        </section>

        {!noActiveProfile && (
          <section className="actions">
            <button
              type="button"
              className={`act-btn${c.mode === 'builtin' && c.systemProxy ? ' on' : ''}`}
              aria-pressed={c.mode === 'builtin' && !!c.systemProxy}
              disabled={c.mode !== 'builtin'}
              onClick={() => doAction('toggleSysProxy')}
            >
              系统代理
            </button>
            <button
              type="button"
              className={`act-btn${c.mode === 'builtin' && c.tunEnabled ? ' on' : ''}`}
              aria-pressed={c.mode === 'builtin' && !!c.tunEnabled}
              disabled={c.mode !== 'builtin'}
              onClick={() => doAction('toggleTun')}
            >
              TUN 全局
            </button>
            <button type="button" className="act-btn" disabled={c.mode !== 'builtin' && c.mode !== 'external'} onClick={() => doAction('refreshSub')}>
              同步订阅
            </button>
            {shortcut}
          </section>
        )}
        {showLivePill && activeTask && (
          <div className={`live-pill ${activeTask.status || ''}`} onClick={() => setActiveTab('tasks')}>
            <div className="live-left">
              <span className="live-ind">
                {activeTask.status === 'running' ? (
                  <span className="task-spin" />
                ) : activeTask.status === 'error' ? (
                  <svg viewBox="0 0 16 16" width="13" height="13" fill="none">
                    <circle cx="8" cy="8" r="6.5" stroke="var(--bad)" strokeWidth="1.6" />
                    <path d="M8 4.8v3.6M8 10.9v.5" stroke="var(--bad)" strokeWidth="1.6" strokeLinecap="round" />
                  </svg>
                ) : (
                  <svg viewBox="0 0 16 16" width="13" height="13" fill="none">
                    <circle cx="8" cy="8" r="6.5" stroke="var(--ok)" strokeWidth="1.6" />
                    <path d="M5.2 8.2l1.9 1.9 3.7-3.9" stroke="var(--ok)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                )}
              </span>
              <span className={`task-src ${activeTask.source === '本机' ? 'local' : ''}`}>
                {activeTask.source || '管理端'}
              </span>
              <span className="live-msg">
                {activeTask.status === 'running'
                  ? `正在执行 ${activeTask.label || activeTask.action || ''}${activeTask.detail ? ` · ${activeTask.detail}` : ''}…`
                  : activeTask.status === 'error'
                    ? `${activeTask.label || activeTask.action || ''} 失败${activeTask.detail ? ` · ${activeTask.detail}` : ''}`
                    : `已完成 · ${activeTask.label || activeTask.action || ''}${
                        fmtDur(activeTask.durationMs) ? ` (${fmtDur(activeTask.durationMs)})` : ''
                      }`}
              </span>
            </div>
            <div className="live-right">
              <span className="live-link">{activeTask.status === 'error' ? '查看 ›' : '详情 ›'}</span>
              {activeTask.status === 'error' && (
                <button
                  type="button"
                  className="live-close"
                  title="忽略"
                  onClick={(e) => {
                    e.stopPropagation();
                    setDismissedTaskId(activeTask.id);
                  }}
                >
                  ✕
                </button>
              )}
            </div>
          </div>
        )}

        <section className="nodes-card">
          <div className="seg-bar">
            <button
              type="button"
              className={`seg-btn ${activeTab === 'nodes' ? 'active' : ''}`}
              onClick={() => setActiveTab('nodes')}
            >
              <span>节点</span>
              <span className="seg-badge">{online ? routes.length : 0}</span>
            </button>
            <button
              type="button"
              className={`seg-btn ${activeTab === 'mesh' ? 'active' : ''}`}
              onClick={() => {
                setActiveTab('mesh');
                if (!m.installed) fetchState();
              }}
            >
              {m.running && <span className="seg-dot" />}
              <span>组网</span>
              <span className="seg-badge">
                {m.running ? `${m.onlineCount || 0}/${m.totalCount || 0}` : m.awaitingApproval ? '待审批' : m.connecting ? '连入中' : '未连'}
              </span>
            </button>
            <button
              type="button"
              className={`seg-btn ${activeTab === 'tasks' ? 'active' : ''}`}
              onClick={() => setActiveTab('tasks')}
            >
              {hasUnreadRemote && <span className="seg-unread" />}
              <span>指令</span>
              {tasks.length > 0 && <span className="seg-badge">{tasks.length}</span>}
            </button>
          </div>

          {activeTab === 'nodes' && (
            <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
              {!noActiveProfile && (
                <div className="nodes-head">
                  <div className="search-row">
                    <input
                      className="search"
                      type="text"
                      placeholder="搜索节点，点击切换"
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                    />
                    {(
                      [
                        ['measure', '测当前', '测当前线路'],
                        ['all', '全测', '全量测速'],
                        ['auto', '择优', '恢复自动择优'],
                      ] as const
                    ).map(([action, text, tip]) => (
                      <button key={action} type="button" className="mini-btn" title={tip} disabled={!online} onClick={() => doAction(action)}>
                        {text}
                      </button>
                    ))}
                  </div>
                  <div className="providers">
                    {provInfo.list.map((p) => {
                      const n = p === '全部' ? routes.length : provInfo.counts[p] || 0;
                      return (
                        <button
                          key={p}
                          type="button"
                          className={`prov-chip ${p === effectiveProv ? 'active' : ''}`}
                          onClick={() => setSelectedProv(p)}
                        >
                          {`${p} ${n}`}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
              <div className="node-list">
                {!online ? (
                  c.downloading ? (
                    <div className="empty">
                      <strong>正在下载并校验内置代理内核…</strong>
                      <span>首次启动自动拉取约 10MB，完成后自动连接</span>
                    </div>
                  ) : noActiveProfile ? (
                    <div className="empty">
                      <strong>{hasSavedProfile ? '尚未启用订阅' : '还没有节点'}</strong>
                      <span>{hasSavedProfile ? '启用后即可在这里切换节点' : '支持 Clash / Mihomo 订阅链接或 YAML 配置文件'}</span>
                    </div>
                  ) : (
                    <div className="empty">
                      <strong>代理未开启</strong>
                      <span>{showLanes ? '点上方的电源键即可开启' : '点击上方的“开启代理”即可连接'}</span>
                    </div>
                  )
                ) : !filteredRoutes.length ? (
                  <div className="empty">没有匹配的节点</div>
                ) : (
                  filteredRoutes.map((item) => (
                    <button
                      key={item.name}
                      type="button"
                      className={`node-item ${item.active ? 'active' : ''}`}
                      onClick={() => doAction('select', { node: item.name })}
                    >
                      <span className="node-left">
                        <span className="node-dot" />
                        <span className="node-title" title={item.name}>
                          {item.name}
                        </span>
                      </span>
                      <span className={`node-ms ${delayClass(item.delayMs)}`}>
                        {(item.delayMs || 0) > 0 ? `${item.delayMs} ms` : '—'}
                      </span>
                    </button>
                  ))
                )}
              </div>
            </div>
          )}

          {activeTab === 'mesh' && (
            <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
              <div className="mesh-summary">
                <span>
                  {m.running
                    ? `异地组网 · ${m.onlineCount || 0} / ${m.totalCount || 0} 台在线`
                    : m.connecting
                      ? m.awaitingApproval ? '等待管理员批准' : '正在连接异地组网…'
                      : meshAllowed ? '未加入异地组网' : '组网待设置'}
                </span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  {!m.running && !meshAllowed && (
                    <button type="button" className="core-pill" onClick={() => doAction('showMain')}>到主窗口设置异地组网</button>
                  )}
                  {m.running && m.selfIP && (
                    <span
                      className="ip-chip"
                      title="点击复制本机专网 IP"
                      onClick={() => copyTextVal(m.selfIP, '本机专网 IP')}
                    >
                      {`本机 ${m.selfIP}`}
                    </span>
                  )}
                  {m.running && m.mode === 'builtin' && (
                    <button type="button" className="core-pill stop" onClick={() => doAction('stopMesh')}>
                      断开
                    </button>
                  )}
                </div>
              </div>

              {!m.running && meshAllowed && !m.awaitingApproval && (
                <div style={{ padding: '6px 10px', borderBottom: '1px solid var(--border)' }}>
                  <button
                    type="button"
                    className="core-start-btn"
                    disabled={!!m.connecting}
                    onClick={() => doAction('startMesh')}
                  >
                    {m.connecting ? '正在连接…' : '加入异地组网'}
                  </button>
                  {m.lastError && (
                    <div className="core-err" style={{ marginTop: 5 }}>
                      {m.lastError}
                    </div>
                  )}
                </div>
              )}

              {r.supported && (
                <div
                  style={{
                    padding: '6px 10px',
                    borderBottom: '1px solid var(--border)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 5,
                  }}
                >
                  {r.running ? (
                    <>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                        <div className="core-left">
                          <span className="core-tag builtin">远程协助已开启</span>
                        </div>
                        <div className="core-left">
                          {r.url && m.running && m.selfIP && r.url.includes(`//${m.selfIP}:`) ? (
                            <button
                              type="button"
                              className="core-pill on"
                              onClick={() => copyTextVal(r.url, '远程协助链接')}
                            >
                              复制组网链接
                            </button>
                          ) : (
                            <button type="button" className="core-pill on" onClick={() => doAction('showMain')}>
                              主窗口查看设备 ID
                            </button>
                          )}
                          {r.needsPerm && (
                            <button type="button" className="core-pill" onClick={() => doAction('grantRemote')}>
                              去授权
                            </button>
                          )}
                          <button type="button" className="core-pill stop" onClick={() => doAction('stopRemote')}>
                            关闭
                          </button>
                        </div>
                      </div>
                      {r.needsPerm && r.permHint && <div className="core-err">{r.permHint}</div>}
                    </>
                  ) : !remoteAllowed ? (
                    <div className="local-remote">
                      <span>远程协助待设置</span>
                      <button type="button" className="core-pill" onClick={() => doAction('showMain')}>到主窗口设置远程协助</button>
                    </div>
                  ) : (
                    <>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                        <span style={{ fontSize: 11, color: 'var(--muted)' }}>允许被远程控制</span>
                        <button
                          type="button"
                          className="core-pill on"
                          disabled={!!r.downloading}
                          onClick={() => doAction('startRemote')}
                        >
                          {r.downloading ? '下载中…' : '开启远程协助'}
                        </button>
                      </div>
                      {r.lastError && <div className="core-err">{r.lastError}</div>}
                    </>
                  )}
                </div>
              )}

              <div className="node-list">
                {!m.running ? (
                  <div className="empty">
                    <span>{m.awaitingApproval ? '批准后将自动连接，无需重新填写密钥。' : '连接后可在这里查看组网设备'}</span>
                  </div>
                ) : !sortedPeers.length ? (
                  <div className="empty">暂无组网设备</div>
                ) : (
                  sortedPeers.map((p) => (
                    <div key={p.deviceId || p.ip || p.name} className="mesh-row">
                      <div className="mesh-left">
                        <span
                          className="node-dot"
                          style={
                            p.online
                              ? { background: 'var(--ok)', opacity: 1 }
                              : undefined
                          }
                        />
                        <div className="mesh-info">
                          <div className="mesh-name">
                            <span>{p.name || '未命名设备'}</span>
                            {p.self && <span className="self-pill">本机</span>}
                          </div>
                          <div className="mesh-sub">
                            <span>{p.os || '设备'}</span>
                            <span>·</span>
                            <span className={p.online ? 'link-pill' : 'link-pill off'}>
                              {p.linkType || (p.online ? '在线' : '离线')}
                            </span>
                          </div>
                        </div>
                      </div>
                      {p.ip && (
                        <button
                          type="button"
                          className="ip-chip"
                          title="点击复制内网 IP"
                          onClick={() => copyTextVal(p.ip, '内网 IP')}
                        >
                          {p.ip}
                        </button>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          {activeTab === 'tasks' && (
            <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
              <div className="mesh-summary">
                <span>
                  {tasks.length
                    ? `共 ${tasks.length} 条记录${
                        tasks.filter((t) => t.source === '管理端').length
                          ? ` · 管理端 ${tasks.filter((t) => t.source === '管理端').length} 条`
                          : ''
                      }`
                    : '暂无远控或本机指令记录'}
                </span>
                {tasks.length > 0 && (
                  <button
                    type="button"
                    className="clear-btn"
                    onClick={() => {
                      doAction('clearTasks');
                      showToast('已清空历史记录');
                    }}
                  >
                    清空
                  </button>
                )}
              </div>
              <div className="node-list">
                {!tasks.length ? (
                  <div className="empty">
                    <strong>暂无指令记录</strong>
                    <span>刷新订阅、测速或切换线路后，进度会显示在这里</span>
                  </div>
                ) : (
                  tasks.map((t) => {
                    const dur = fmtDur(t.durationMs);
                    return (
                      <div key={t.id} className="tl-item">
                        <div className="tl-axis">
                          {t.status === 'running' ? (
                            <span className="task-spin" />
                          ) : (
                            <span className={`tl-dot ${t.status === 'error' ? 'error' : ''}`} />
                          )}
                        </div>
                        <div className="tl-body">
                          <div className="tl-top">
                            <div className="tl-title-wrap">
                              <span className={t.source === '本机' ? 'task-src local' : 'task-src'}>
                                {t.source || '管理端'}
                              </span>
                              <span className="tl-title">{t.label || t.action}</span>
                            </div>
                            <div className="tl-meta">
                              {dur && <span className="tl-dur">{dur}</span>}
                              <span>{fmtHMS(t.finishedAt || t.startedAt)}</span>
                            </div>
                          </div>
                          {t.detail && (
                            <div className={`tl-detail ${t.status === 'error' ? 'error' : ''}`} title={t.detail}>
                              {t.detail}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}
        </section>

        <footer className="footer">
          {noActiveProfile && shortcut}
          {webAvailable && (
            <>
              <button type="button" className="nav-link" onClick={() => doAction('open', { path: '/subscription' })}>
                订阅接入
              </button>
              <button type="button" className="nav-link" onClick={() => doAction('open', { path: '/routing' })}>
                路由策略
              </button>
              <button type="button" className="nav-link" onClick={() => doAction('open', { path: '/mesh' })}>
                异地组网
              </button>
            </>
          )}
          <button
            type="button"
            className="nav-link"
            onClick={() => {
              setLogOpen(true);
              loadLogs();
            }}
          >
            运行日志
          </button>
        </footer>
      </div>

      {/* First-Run Onboarding Overlay */}
      {s.needsEnroll && (
        <div className="onboard-overlay open" role="dialog" aria-modal="true" aria-labelledby="enrollTitle">
          <LoginEnrollForm
            logo={<span className="logo ob-logo"><BrandLogoSvg size={28} /></span>}
            classes={ENROLL_CLASSES}
            defaultLoginAvailable={s.defaultLoginAvailable === true}
            onEnrolled={onEnrolled}
            onUseLocal={() => showToast('正在打开主窗口…')}
          />
          <div className="welcome-footer">
            {webAvailable && (
              <button type="button" className="nav-link" onClick={() => doAction('open', { path: '/subscription' })}>
                打开网页后台 ↗
              </button>
            )}
            <button type="button" className="nav-link" onClick={() => doAction('quit')}>退出</button>
          </div>
        </div>
      )}

      {/* Log Viewer Overlay */}
      <div className={`log-overlay ${logOpen ? 'open' : ''}`}>
        <div className="log-head">
          <div className="log-head-l">
            <span className="log-title">运行日志</span>
            <span className="ver">{`${filteredLogs.length} 条`}</span>
          </div>
          <div className="log-head-r">
            <button type="button" className="log-btn" onClick={loadLogs}>
              刷新
            </button>
            <button
              type="button"
              className="log-btn"
              onClick={() => {
                if (!cachedLogs.length) return;
                const txt = cachedLogs
                  .slice(0, 60)
                  .map((x) => `[${x.time}] [${x.tag}] ${x.msg}`)
                  .join('\n');
                copyTextVal(txt, '最近日志');
              }}
            >
              复制
            </button>
            <button
              type="button"
              className="log-btn"
              title="在外部编辑器打开原始日志文件"
              onClick={() => doAction('log')}
            >
              原文件
            </button>
            <button type="button" className="log-btn" onClick={() => setLogOpen(false)}>
              关闭
            </button>
          </div>
        </div>
        <div className="log-filters">
          {(
            [
              ['all', '全部'],
              ['job', '远控/升级'],
              ['warn', '警告/错误'],
            ] as const
          ).map(([lv, label]) => (
            <button
              key={lv}
              type="button"
              className={`log-chip ${logFilter === lv ? 'active' : ''}`}
              onClick={() => setLogFilter(lv)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="log-body">
          {!filteredLogs.length ? (
            <div className="empty">当前筛选条件下暂无日志</div>
          ) : (
            filteredLogs.map((x, idx) => (
              <div key={`${x.time}-${idx}`} className="log-row">
                <span className="log-ts">{x.time || '--:--:--'}</span>
                <span className={`log-tag ${x.level || 'info'}`}>{x.tag || '运行'}</span>
                <span className="log-msg">{x.msg}</span>
              </div>
            ))
          )}
        </div>
      </div>

      <div className={`toast ${toastShow ? 'show' : ''}`}>{toastMsg}</div>
    </>
  );
}
