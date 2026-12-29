import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiGet, apiPost } from '../shared/api';
import { fmtDur, fmtHMS } from '../shared/format';
import type { AgentState, LogEntryItem, ThemePref } from '../shared/types';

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

export function PopoverApp() {
  const [state, setState] = useState<AgentState | null>(null);
  const [activeTab, setActiveTab] = useState<PopTab>('nodes');
  const [selectedProv, setSelectedProv] = useState('全部');
  const [search, setSearch] = useState('');
  const [speedHistory, setSpeedHistory] = useState<number[]>(() => new Array<number>(24).fill(0));
  const [dismissedTaskId, setDismissedTaskId] = useState('');
  const [lastSeenRemoteTaskId, setLastSeenRemoteTaskId] = useState('');
  const [visible, setVisible] = useState<boolean>(() => !document.hidden);

  // Overlays
  const [logOpen, setLogOpen] = useState(false);
  const [logFilter, setLogFilter] = useState<PopLogFilter>('all');
  const [cachedLogs, setCachedLogs] = useState<LogEntryItem[]>([]);
  const [obToken, setObToken] = useState('');
  const [obLabel, setObLabel] = useState('');
  const [obErr, setObErr] = useState('');
  const [obBusy, setObBusy] = useState(false);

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
        startMesh: '正在自动申请密钥并加入异地组网…',
        stopMesh: '正在断开内置异地组网…',
        startRemote: '正在启动灵域原生远程桌面…',
        stopRemote: '正在关闭远程桌面…',
        toggleSysProxy: '正在切换系统代理…',
        toggleTun: '正在切换 TUN 全局模式…',
        refreshSub: '正在同步最新订阅配置…',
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

  const submitEnroll = useCallback(async () => {
    const t = obToken.trim();
    if (!t) {
      setObErr('请先粘贴从后台复制的激活配对码（SR-...）');
      return;
    }
    setObErr('');
    setObBusy(true);
    try {
      await apiPost('/api/enroll', { token: t, label: obLabel.trim() });
      showToast('激活成功！正在自动启动内置代理…');
      window.setTimeout(fetchState, 400);
    } catch (e) {
      setObErr(e instanceof Error ? e.message : '激活失败，请检查激活码是否过期');
    } finally {
      setObBusy(false);
    }
  }, [fetchState, obLabel, obToken, showToast]);

  const s = state || {};
  const online = !!s.online;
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

  return (
    <>
      <div className="app">
        <header className="top">
          <div className="brand">
            <svg className="logo" viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg">
              <rect width="48" height="48" rx="13" fill="#155372" />
              <path
                d="M33.5 31.5H17.2a7.2 7.2 0 0 1-1.1-14.3A9.6 9.6 0 0 1 34.4 17.5"
                fill="none"
                stroke="#fff"
                strokeWidth="4.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <circle cx="34.2" cy="24.5" r="4.0" fill="#40e2bc" />
            </svg>
            <span className="brand-title">灵域 · CloudRealm</span>
            <span className="ver">{s.version ? `v${s.version}` : '—'}</span>
          </div>
          <div className="top-right">
            <span className={`status-pill ${online ? 'on' : ''}`}>
              <span className="dot" />
              <span>{online ? '已连接' : '未连接'}</span>
            </span>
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
                <path d="M18.36 6.64a9 9 0 1 1-12.73 0" />
                <line x1="12" y1="2" x2="12" y2="12" />
              </svg>
            </button>
          </div>
        </header>

        <section className="hero">
          <div className="hero-row">
            <div className="node-name">{online ? s.node || '已连接' : '灵域内置代理未启动'}</div>
            <span className={`delay-badge ${delayClass(s.delayMs)}`}>
              {online && (s.delayMs || 0) > 0 ? `${s.delayMs} ms` : '-- ms'}
            </span>
          </div>
          <div className="meta-row">
            <span className={`mode-chip ${online && s.fixed && s.fixedSource !== 'smart' ? 'fixed' : ''}`}>
              {!online
                ? '低功耗待机'
                : s.fixed
                  ? s.fixedSource === 'smart'
                    ? '云端智能择优'
                    : '手动锁定'
                  : '自动择优'}
            </span>
            <span
              className="ip-chip"
              title="点击复制固定落地出口 IP"
              onClick={() => s.exitIP && copyTextVal(s.exitIP, '出口 IP')}
            >
              {online ? (s.exitIP ? `出口 ${s.exitIP}` : '检测出口…') : '未连接代理'}
            </span>
          </div>
          <div className="q-strip">
            <div className={`q-pill ${online ? (loss === 0 ? 'good' : loss < 20 ? 'mid' : 'bad') : ''}`}>
              <span>丢包</span>
              <strong>{online ? `${loss}%` : '--'}</strong>
            </div>
            <div className={`q-pill ${online ? (jitter <= 60 ? 'good' : jitter <= 180 ? 'mid' : 'bad') : ''}`}>
              <span>抖动</span>
              <strong>{online ? `${jitter}ms` : '--'}</strong>
            </div>
            <div
              className={`q-pill ${online ? (mbps >= 15 ? 'good' : mbps >= 4 ? 'mid' : mbps > 0 ? 'bad' : '') : ''}`}
            >
              <span>吞吐</span>
              <strong>{online && mbps > 0 ? `${mbps.toFixed(1)}M` : '--'}</strong>
            </div>
          </div>
          <div className="speed-bar">
            <div className="speeds">
              <span className="sp-up">{`↑ ${fmtSpeed(s.upSpeed)}`}</span>
              <span className="sp-dn">{`↓ ${fmtSpeed(s.downSpeed)}`}</span>
            </div>
            <svg className="spark" viewBox="0 0 96 20" preserveAspectRatio="none">
              <polyline
                fill="none"
                stroke="#10b981"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
                points={sparkPoints}
              />
            </svg>
          </div>
          <div className="core-bar">
            {c.mode === 'builtin' ? (
              <>
                <div className="core-left">
                  <span className="core-tag builtin">内置内核</span>
                  <button
                    type="button"
                    className={c.systemProxy ? 'core-pill on' : 'core-pill'}
                    onClick={() => doAction('toggleSysProxy')}
                  >
                    系统代理
                  </button>
                  <button
                    type="button"
                    className={c.tunEnabled ? 'core-pill on' : 'core-pill'}
                    onClick={() => doAction('toggleTun')}
                  >
                    TUN 全局
                  </button>
                </div>
                <div className="core-left">
                  <button type="button" className="core-pill" onClick={() => doAction('refreshSub')}>
                    同步订阅
                  </button>
                  <button type="button" className="core-pill stop" onClick={() => doAction('stopCore')}>
                    停止
                  </button>
                </div>
              </>
            ) : c.mode === 'external' ? (
              <>
                <div className="core-left">
                  <span className="core-tag external">外部代理</span>
                </div>
                <div className="core-left">
                  <button
                    type="button"
                    className="core-pill on"
                    disabled={!!c.downloading}
                    onClick={() => doAction('migrateCore')}
                  >
                    {c.downloading ? '迁移中…' : '一键切换内置'}
                  </button>
                  <button type="button" className="core-pill" onClick={() => doAction('refreshSub')}>
                    同步订阅
                  </button>
                </div>
              </>
            ) : (
              <button
                type="button"
                className="core-start-btn"
                disabled={!!c.downloading}
                onClick={() => doAction('startCore')}
              >
                {c.downloading ? '正在下载并启动内置内核…' : '一键启动灵域内置代理'}
              </button>
            )}
          </div>
          {c.lastError && <div className="core-err">{c.lastError}</div>}
        </section>

        <section className="actions">
          <button className="act-btn" type="button" disabled={!online} onClick={() => doAction('measure')}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />
            </svg>
            <span>测当前线</span>
          </button>
          <button className="act-btn" type="button" disabled={!online} onClick={() => doAction('all')}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="9" />
              <path d="M12 7v5l3 3" />
            </svg>
            <span>全量测速</span>
          </button>
          <button className="act-btn" type="button" disabled={!online} onClick={() => doAction('auto')}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 2v4" />
              <path d="M12 18v4" />
              <path d="M4.93 4.93l2.83 2.83" />
              <path d="M16.24 16.24l2.83 2.83" />
              <path d="M2 12h4" />
              <path d="M18 12h4" />
            </svg>
            <span>自动择优</span>
          </button>
          <button className="act-btn" type="button" onClick={() => doAction('open', { path: '/' })}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="3" width="7" height="7" rx="1" />
              <rect x="14" y="3" width="7" height="7" rx="1" />
              <rect x="14" y="14" width="7" height="7" rx="1" />
              <rect x="3" y="14" width="7" height="7" rx="1" />
            </svg>
            <span>监控中心</span>
          </button>
        </section>

        {showLivePill && activeTask && (
          <div className={`live-pill ${activeTask.status || ''}`} onClick={() => setActiveTab('tasks')}>
            <div className="live-left">
              <span className="live-ind">
                {activeTask.status === 'running' ? (
                  <span className="task-spin" />
                ) : activeTask.status === 'error' ? (
                  <svg viewBox="0 0 16 16" width="13" height="13" fill="none">
                    <circle cx="8" cy="8" r="6.5" stroke="#ef4444" strokeWidth="1.6" />
                    <path d="M8 4.8v3.6M8 10.9v.5" stroke="#ef4444" strokeWidth="1.6" strokeLinecap="round" />
                  </svg>
                ) : (
                  <svg viewBox="0 0 16 16" width="13" height="13" fill="none">
                    <circle cx="8" cy="8" r="6.5" stroke="#10b981" strokeWidth="1.6" />
                    <path d="M5.2 8.2l1.9 1.9 3.7-3.9" stroke="#10b981" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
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
                {m.running ? `${m.onlineCount || 0}/${m.totalCount || 0}` : m.connecting ? '连入中' : '未连'}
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
              <div className="nodes-head">
                <div className="search-row">
                  <input
                    className="search"
                    type="text"
                    placeholder="搜索节点名称（点击即可秒切）…"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                  <span className="count-tag">{online ? `${filteredRoutes.length} 节点` : '待机'}</span>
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
              <div className="node-list">
                {!online ? (
                  c.downloading ? (
                    <div className="empty">
                      <strong>正在下载并校验内置代理内核…</strong>
                      <span>首次启动自动拉取约 10MB，完成后自动连接</span>
                    </div>
                  ) : (
                    <div className="empty">
                      <strong>代理未开启</strong>
                      <span>点击上方「启动灵域内置代理」即可一键上网</span>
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
                    ? `内置专网 · ${m.onlineCount || 0} / ${m.totalCount || 0} 台在线`
                    : m.connecting
                      ? '正在连接内置异地组网…'
                      : '未加入异地组网'}
                </span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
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

              {!m.running && (
                <div style={{ padding: '6px 10px', borderBottom: '1px solid var(--border)' }}>
                  <button
                    type="button"
                    className="core-start-btn"
                    disabled={!!m.connecting}
                    onClick={() => doAction('startMesh')}
                  >
                    {m.connecting ? '正在自动加入内置专网…' : '一键加入异地组网'}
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
                          {r.url && (
                            <button
                              type="button"
                              className="core-pill on"
                              onClick={() => copyTextVal(r.url, '远程协助链接')}
                            >
                              复制链接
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
                  ) : (
                    <>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                        <span style={{ fontSize: 11, color: 'var(--muted)' }}>远程桌面协助（浏览器直连）</span>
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
                    <strong>内置零配置异地组网</strong>
                    <span>点击上方按钮自动获取密钥并接入私有专网</span>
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
                              ? { background: 'var(--ok)', opacity: 1, boxShadow: '0 0 0 3px rgba(16,185,129,0.2)' }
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
                    <span>管理端下发刷新订阅、测速或切线时，会在此实时记录</span>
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
          <button type="button" className="nav-link" onClick={() => doAction('open', { path: '/subscription' })}>
            订阅接入
          </button>
          <button type="button" className="nav-link" onClick={() => doAction('open', { path: '/routing' })}>
            路由策略
          </button>
          <button type="button" className="nav-link" onClick={() => doAction('open', { path: '/mesh' })}>
            异地组网
          </button>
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
      <div className={`onboard-overlay ${s.needsEnroll ? 'open' : ''}`}>
        <div className="ob-hero">
          <svg className="ob-logo" viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg">
            <rect width="48" height="48" rx="13" fill="#113657" />
            <path d="M34 13H20a6 6 0 0 0 0 12h8a5 5 0 1 1 0 10H14" fill="none" stroke="#fff" strokeWidth="5" strokeLinecap="round" />
            <circle cx="34" cy="13" r="4.5" fill="#40e2bc" />
          </svg>
          <div className="ob-title">欢迎使用 灵域 · CloudRealm</div>
          <div className="ob-sub">免装 v2rayN / Tailscale · 一站式固定出口代理、异地组网与远程协助</div>
          <div className="ob-pills">
            <span className="ob-pill">内置代理内核</span>
            <span className="ob-pill">内置异地组网</span>
            <span className="ob-pill">浏览器远程协助</span>
          </div>
        </div>
        <div className="ob-card">
          <div className="ob-field">
            <label className="ob-label" htmlFor="obToken">
              激活配对码（在后台「订阅与接入」一键生成）
            </label>
            <input
              className="ob-input"
              id="obToken"
              type="text"
              placeholder="粘贴 SR-xxxx 配对码…"
              autoComplete="off"
              value={obToken}
              onChange={(e) => setObToken(e.target.value)}
            />
          </div>
          <div className="ob-field">
            <label className="ob-label" htmlFor="obLabel">
              设备备注名（可选）
            </label>
            <input
              className="ob-input"
              id="obLabel"
              type="text"
              placeholder="例如：公司 MacBook / 家里台式机"
              style={{ fontFamily: 'inherit' }}
              value={obLabel}
              onChange={(e) => setObLabel(e.target.value)}
            />
          </div>
          {obErr && <div className="core-err">{obErr}</div>}
          <button type="button" className="ob-btn" disabled={obBusy} onClick={submitEnroll}>
            {obBusy ? '正在激活并配置开机自启…' : '立即激活并自动联网'}
          </button>
        </div>
        <div
          style={{
            marginTop: 'auto',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            fontSize: 11,
            color: 'var(--muted)',
          }}
        >
          <button
            type="button"
            className="nav-link"
            style={{ flex: '0 0 auto', padding: '4px 10px' }}
            onClick={() => doAction('open', { path: '/subscription' })}
          >
            去后台获取激活码 ↗
          </button>
          <button
            type="button"
            className="nav-link"
            style={{ flex: '0 0 auto', padding: '4px 10px' }}
            onClick={() => doAction('quit')}
          >
            退出
          </button>
        </div>
      </div>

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
