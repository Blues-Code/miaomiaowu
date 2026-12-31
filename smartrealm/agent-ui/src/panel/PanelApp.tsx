import { useCallback, useEffect, useRef, useState } from 'react';
import {
  apiGet,
  apiPost,
  isMiniMode,
  isRemoteWindowMode,
  isWindowsOS,
  postNativeMac,
} from '../shared/api';
import type {
  AgentState,
  LogEntryItem,
  MeshPeer,
  PanelTab,
  PendingRemotePeer,
  ProxyConflictReport,
  ReleaseNoteEntry,
  ReleaseNotesResponse,
  RemoteDeskSessionInfo,
  ThemePref,
} from '../shared/types';
import { Snowfall, snowEnabled } from '../shared/Snowfall';
import { ChangelogModal } from './components/ChangelogModal';
import { MiniPopoverView } from './components/MiniPopoverView';
import {
  ConnectModal,
  EnrollOverlay,
  MacPermModal,
  PermPassModal,
  UnbindModal,
  VerifyCodeModal,
} from './components/Modals';
import { LocalNodesModal } from './components/LocalNodesModal';
import { ImportProfileModal } from './components/ProfileGate';
import { SelfHostedMeshModal, SelfHostedRemoteModal } from './components/SelfHostedModals';
import { type RemoteStageHandle, RemoteStageOverlay } from './components/RemoteStageOverlay';
import { PageStage } from './components/PageStage';
import { Sidebar } from './components/Sidebar';
import { activeAlerts, ExitGuardAlert, StatusAlerts } from './components/StatusAlerts';
import { Topbar } from './components/Topbar';
import { CoreUpdateModal } from './components/CoreUpdateModal';
import { UpdateModal } from './components/UpdateModal';
import { ConsoleLoginDialog } from './components/ConsoleLoginDialog';
import { newestStamp, unseenErrors } from './pages/logSeen';
import { sameRemoteDevice, isSelfRemoteTarget, SELF_REMOTE_MESSAGE } from './invite';
import { type LogFilterGroup, type LogSubTab, LogsPage } from './pages/LogsPage';
import { MeshPage } from './pages/MeshPage';
import { NodesPage } from './pages/NodesPage';
import { OverviewPage } from './pages/OverviewPage';
import { RemoteGuard } from './components/RemoteSecurity';
import { RemotePage } from './pages/RemotePage';
import { SecurityPage } from './pages/SecurityPage';
import { coreUpdateName } from './pages/coreUpdate';
import { runChecks, type CheckErrors, type EnvRowAction } from './pages/envUpdate';
import { SettingsPage } from './pages/SettingsPage';

function resolveTheme(pref: ThemePref): 'glacier' | 'deeptide' | 'basalt' {
  if (pref === 'glacier' || pref === 'deeptide' || pref === 'basalt') return pref;
  const dark = typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  return dark ? 'deeptide' : 'glacier';
}

function readInitialTheme(): ThemePref {
  try {
    const saved = localStorage.getItem('sr_theme');
    if (saved === 'system' || saved === 'glacier' || saved === 'deeptide' || saved === 'basalt') return saved;
  } catch {
    // ignore storage access issues
  }
  return 'system';
}

export function PanelApp() {
  const [state, setState] = useState<AgentState | null>(null);
  const [activeTab, setActiveTab] = useState<PanelTab>('overview');
  const [logSub, setLogSub] = useState<LogSubTab>('events');
  const [logEvents, setLogEvents] = useState<LogEntryItem[]>([]);
  /** 用户看到哪一条日志了，角标只数在这之后的异常。 */
  const [logSeen, setLogSeen] = useState('');
  const [logLines, setLogLines] = useState<LogEntryItem[]>([]);
  const [speedHistory, setSpeedHistory] = useState<number[]>(() => new Array<number>(24).fill(0));
  const [themePref, setThemePref] = useState<ThemePref>(readInitialTheme);
  const [uiVisible, setUiVisible] = useState<boolean>(() => !document.hidden);
  const [savingSnow, setSavingSnow] = useState(false);
  const [savingAutoCheck, setSavingAutoCheck] = useState(false);

  // Pending optimistic states
  const [proxyPowerPending, setProxyPowerPending] = useState<'starting' | 'stopping' | 'migrating' | null>(null);
  const [hostRemotePending, setHostRemotePending] = useState<'starting' | 'stopping' | null>(null);
  const [connectingPeers, setConnectingPeers] = useState<Record<string, boolean>>({});
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [checkingAll, setCheckingAll] = useState(false);
  const [checkErrors, setCheckErrors] = useState<CheckErrors>({});

  // Modals & Stage
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [changelogModalOpen, setChangelogModalOpen] = useState(false);
  const [releases, setReleases] = useState<ReleaseNoteEntry[]>([]);
  const [releasesSource, setReleasesSource] = useState('embedded');
  const [releasesLoading, setReleasesLoading] = useState(false);
  const releasesRequest = useRef(0);
  const [connectModalOpen, setConnectModalOpen] = useState(false);
  const [verifyPeer, setVerifyPeer] = useState<PendingRemotePeer | null>(null);
  const [permPassModalOpen, setPermPassModalOpen] = useState(false);
  const [macPermModalOpen, setMacPermModalOpen] = useState(false);
  /** 本地模式下用户主动要登录 */
  const [signInMode, setSignInMode] = useState<'default' | 'self' | null>(null);
  const [unbindModalOpen, setUnbindModalOpen] = useState(false);
  const [coreUpdateOpen, setCoreUpdateOpen] = useState(false);
  const [localNodesOpen, setLocalNodesOpen] = useState(false);
  const [importProfileModalOpen, setImportProfileModalOpen] = useState(false);
  const [selfHostedRemoteOpen, setSelfHostedRemoteOpen] = useState(false);
  const [selfHostedMeshOpen, setSelfHostedMeshOpen] = useState(false);
  const [switchingProfile, setSwitchingProfile] = useState(false);
  const [stageOpen, setStageOpen] = useState(isRemoteWindowMode);
  const [localRemoteSessions, setLocalRemoteSessions] = useState<RemoteDeskSessionInfo[]>([]);

  // Toast
  const [toast, setToast] = useState<{ msg: string; tone: 'info' | 'ok' | 'err'; show: boolean }>({
    msg: '',
    tone: 'info',
    show: false,
  });

  const stageRef = useRef<RemoteStageHandle>(null);
  const stateRef = useRef<AgentState | null>(null);
  const activeTabRef = useRef<PanelTab>(activeTab);
  const themePrefRef = useRef<ThemePref>(themePref);
  const refreshBusyRef = useRef(false);
  const toastTimerRef = useRef<number | null>(null);
  const fastPollTimerRef = useRef<number | null>(null);
  const seenTaskStatusRef = useRef<Map<string, string>>(new Map());
  const taskBaselineInitRef = useRef(false);
  const proxyPendingTimerRef = useRef<number | null>(null);
  const hostRemoteTimerRef = useRef<number | null>(null);
  const upgradePollRef = useRef<number | null>(null);
  // 「全部检查」自己会给出汇总提示；在这个时间点之前，不再为其中的内核检查任务单独弹一次。
  const muteCoreCheckUntilRef = useRef(0);
  const preUpgradeVersionRef = useRef('');
  const autoOpenedReadyVerRef = useRef('');
  const macPermAutoShownRef = useRef(false);
  const ovLogTickRef = useRef(0);

  stateRef.current = state;
  activeTabRef.current = activeTab;
  themePrefRef.current = themePref;

  const showToast = useCallback((msg: string, isErrOrTone: boolean | 'info' | 'ok' | 'err' = false) => {
    const tone: 'info' | 'ok' | 'err' =
      typeof isErrOrTone === 'string' ? isErrOrTone : isErrOrTone ? 'err' : 'info';
    setToast({ msg, tone, show: true });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    const ms = tone === 'err' ? 4800 : tone === 'ok' ? 3600 : 2200;
    toastTimerRef.current = window.setTimeout(() => {
      setToast((prev) => ({ ...prev, show: false }));
    }, ms);
  }, []);

  const copyText = useCallback(
    (txt: string, okMsg?: string) => {
      if (!txt) {
        showToast('暂无可复制内容', true);
        return;
      }
      navigator.clipboard
        .writeText(txt)
        .then(() => showToast(okMsg || '已复制'))
        .catch(() => showToast('复制失败', true));
    },
    [showToast],
  );

  // Body mode classes once on mount + prevent accidental top-level file:// navigation on drag-drop
  useEffect(() => {
    if (isMiniMode) document.body.classList.add('mini-mode');
    if (isRemoteWindowMode) document.body.classList.add('remote-window-mode');
    if (isWindowsOS) document.body.classList.add('os-win');
    // 彩带上的流动动画只在窗口处于前台时播放，放在后台时不占用显卡。
    const syncFocus = () => document.body.classList.toggle('win-idle', !document.hasFocus());
    syncFocus();
    window.addEventListener('focus', syncFocus);
    window.addEventListener('blur', syncFocus);
    const preventFileNav = (e: DragEvent) => {
      if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) {
        e.preventDefault();
      }
    };
    window.addEventListener('dragover', preventFileNav);
    window.addEventListener('drop', preventFileNav);
    return () => {
      window.removeEventListener('focus', syncFocus);
      window.removeEventListener('blur', syncFocus);
      window.removeEventListener('dragover', preventFileNav);
      window.removeEventListener('drop', preventFileNav);
    };
  }, []);

  // Surface native macOS WKDownloadDelegate completion/failure toasts in UI
  useEffect(() => {
    window.__srNativeDownloadEvent = (ev) => {
      if (ev && typeof ev.msg === 'string' && ev.msg) {
        showToast(ev.msg, !ev.ok);
      }
    };
    return () => {
      if (window.__srNativeDownloadEvent) delete window.__srNativeDownloadEvent;
    };
  }, [showToast]);

  // Theme application & system media query listener
  const applyTheme = useCallback((t: ThemePref, persist: boolean) => {
    const valid: ThemePref =
      t === 'system' || t === 'glacier' || t === 'deeptide' || t === 'basalt' ? t : 'system';
    setThemePref(valid);
    themePrefRef.current = valid;
    const resolved = resolveTheme(valid);
    document.documentElement.setAttribute('data-theme', resolved);
    try {
      localStorage.setItem('sr_theme', valid);
    } catch {
      // ignore
    }
    const mode = valid === 'system' ? 'system' : resolved === 'glacier' ? 'light' : 'dark';
    postNativeMac({ action: 'appearance', mode });
    if (persist) {
      apiPost('/api/action', { action: 'setTheme', theme: valid }).catch(() => {});
    }
  }, []);

  useEffect(() => {
    applyTheme(themePrefRef.current, false);
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (!mq?.addEventListener) return;
    const onChange = () => {
      if (themePrefRef.current === 'system') applyTheme('system', false);
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [applyTheme]);

  // Native macOS window drag & double-click zoom
  useEffect(() => {
    if (isMiniMode) return;
    const onMouseDown = (e: MouseEvent) => {
      if (e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      if (!target || target.closest('button, a, input, select, textarea, label, [data-nodrag]')) return;
      if (!target.closest('[data-drag]')) return;
      postNativeMac({ action: 'drag' });
    };
    const onDblClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target || target.closest('button, a, input, select, textarea, label, [data-nodrag]')) return;
      if (!target.closest('[data-drag]')) return;
      postNativeMac({ action: 'zoom' });
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('dblclick', onDblClick);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('dblclick', onDblClick);
    };
  }, []);

  // Custom frosted dark tooltip for [data-tip]
  useEffect(() => {
    let tipTimer: number | null = null;
    let tipTarget: HTMLElement | null = null;
    const hideTip = () => {
      if (tipTimer) window.clearTimeout(tipTimer);
      tipTimer = null;
      tipTarget = null;
      const el = document.getElementById('srTip');
      if (el) el.classList.remove('show');
    };
    const showTipFor = (el: HTMLElement) => {
      const txt = (el.dataset.tip || '').trim();
      if (!txt) {
        hideTip();
        return;
      }
      const tipEl = document.getElementById('srTip');
      if (!tipEl) return;
      tipEl.textContent = txt;
      tipEl.style.left = '-999px';
      tipEl.style.top = '-999px';
      tipEl.classList.add('show');
      const r = el.getBoundingClientRect();
      const tr = tipEl.getBoundingClientRect();
      let left = r.left + (r.width - tr.width) / 2;
      left = Math.max(10, Math.min(window.innerWidth - tr.width - 10, left));
      let top = r.bottom + 8;
      if (top + tr.height > window.innerHeight - 10) top = Math.max(10, r.top - tr.height - 8);
      tipEl.style.left = `${Math.round(left)}px`;
      tipEl.style.top = `${Math.round(top)}px`;
    };
    const onOver = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      const el = target?.closest ? (target.closest('[data-tip]') as HTMLElement | null) : null;
      if (el === tipTarget) return;
      hideTip();
      if (!el || !el.dataset.tip) return;
      tipTarget = el;
      tipTimer = window.setTimeout(() => showTipFor(el), 220);
    };
    const onOut = (e: MouseEvent) => {
      if (!tipTarget) return;
      const rel = e.relatedTarget as Node | null;
      if (!rel || !tipTarget.contains(rel)) hideTip();
    };
    document.addEventListener('mouseover', onOver);
    document.addEventListener('mouseout', onOut);
    document.addEventListener('mousedown', hideTip);
    document.addEventListener('scroll', hideTip, true);
    document.addEventListener('mouseleave', hideTip);
    window.addEventListener('blur', hideTip);
    return () => {
      hideTip();
      document.removeEventListener('mouseover', onOver);
      document.removeEventListener('mouseout', onOut);
      document.removeEventListener('mousedown', hideTip);
      document.removeEventListener('scroll', hideTip, true);
      document.removeEventListener('mouseleave', hideTip);
      window.removeEventListener('blur', hideTip);
    };
  }, []);

  // Esc closes open modals
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (changelogModalOpen) setChangelogModalOpen(false);
      else if (connectModalOpen) setConnectModalOpen(false);
      else if (verifyPeer) setVerifyPeer(null);
      else if (permPassModalOpen) setPermPassModalOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [changelogModalOpen, connectModalOpen, permPassModalOpen, verifyPeer]);

  const loadLogs = useCallback(
    async (showTip = false) => {
      try {
        const data = await apiGet<{ events?: LogEntryItem[]; lines?: LogEntryItem[]; seen?: string }>('/api/logs');
        setLogSeen((prev) => (data.seen && data.seen > prev ? data.seen : prev));
        setLogEvents(Array.isArray(data.events) ? data.events : []);
        setLogLines(Array.isArray(data.lines) ? data.lines : []);
        if (showTip) showToast('已刷新运行动态');
      } catch {
        // ignore transient poll errors
      }
    },
    [showToast],
  );

  // 正在看日志列表时，把看到的最新一条记下来，角标随之清掉，重启客户端后也不再算。
  useEffect(() => {
    const newest = newestStamp(logEvents);
    const reading = activeTab === 'logs' && (logSub === 'events' || logSub === 'raw') && document.visibilityState === 'visible';
    if (!reading || newest <= logSeen) return;
    setLogSeen(newest);
    apiPost('/api/logs/seen', { at: newest }).catch(() => {}); // 没存上也不要紧，下次看日志会再存
  }, [activeTab, logSub, logEvents, logSeen]);

  const startUpgradeProgressPoll = useCallback((refreshFn: () => Promise<void>) => {
    if (upgradePollRef.current) return;
    upgradePollRef.current = window.setInterval(async () => {
      try {
        await refreshFn();
        const upg = stateRef.current?.upgrade;
        if (!upg?.active && upg?.stage !== 'restarting') {
          if (upgradePollRef.current) {
            window.clearInterval(upgradePollRef.current);
            upgradePollRef.current = null;
          }
        }
      } catch {
        // Restarting — keep polling until new version responds
      }
    }, 350);
  }, []);

  const refreshNow = useCallback(async () => {
    if (refreshBusyRef.current) return;
    refreshBusyRef.current = true;
    try {
      const next = await apiGet<AgentState>('/api/state');
      stateRef.current = next;
      setState(next);

      if (next.theme) {
        const nextPref: ThemePref =
          next.theme === 'system' || next.theme === 'glacier' || next.theme === 'deeptide' || next.theme === 'basalt'
            ? next.theme
            : 'system';
        if (nextPref !== themePrefRef.current) applyTheme(nextPref, false);
      }

      setSpeedHistory((prev) => {
        const arr = [...prev, (next.upSpeed || 0) + (next.downSpeed || 0)];
        if (arr.length > 24) arr.shift();
        return arr;
      });

      // Clear optimistic pending indicators once real backend state catches up
      const c = next.core || {};
      const builtinOn = !!(c.coreRunning || c.mode === 'builtin');
      setProxyPowerPending((prev) => {
        if (!prev) return null;
        if ((prev === 'starting' || prev === 'migrating') && builtinOn) return null;
        if (prev === 'stopping' && !builtinOn) return null;
        return prev;
      });
      const r = next.remote || {};
      setHostRemotePending((prev) => {
        if (!prev) return null;
        if (prev === 'starting' && r.running) return null;
        if (prev === 'stopping' && !r.running) return null;
        return prev;
      });

      // Auto-open MacPermModal once when user enters Remote tab and permissions are missing
      if (r.running && r.needsPerm) {
        if (!macPermAutoShownRef.current && activeTabRef.current === 'remote') {
          macPermAutoShownRef.current = true;
          setMacPermModalOpen(true);
        }
      } else {
        if (!r.running) macPermAutoShownRef.current = false;
        setMacPermModalOpen(false);
      }

      // Detect post-restart version upgrade completion
      if (preUpgradeVersionRef.current && next.version && next.version !== preUpgradeVersionRef.current) {
        preUpgradeVersionRef.current = '';
        autoOpenedReadyVerRef.current = '';
        setUpdateModalOpen(false);
        showToast(`已成功升级至 v${next.version}`, 'ok');
      }

      // Surface async backend task completion / failure toasts (refreshSub, all, allFast, auto, autoFast, measure, select, etc.)
      const taskList = Array.isArray(next.tasks) ? next.tasks : [];
      if (!taskBaselineInitRef.current) {
        for (const t of taskList) {
          if (t?.id) seenTaskStatusRef.current.set(t.id, t.status || '');
        }
        taskBaselineInitRef.current = true;
      } else {
        const silentActions = new Set(['connections', 'connectRemote', 'clearTasks', 'open', 'log']);
        let notifyTask: { status: 'done' | 'error'; label: string; detail: string; action: string } | null = null;
        for (const t of taskList) {
          if (!t?.id) continue;
          const prevStatus = seenTaskStatusRef.current.get(t.id);
          const curStatus = t.status || '';
          seenTaskStatusRef.current.set(t.id, curStatus);
          if (silentActions.has(t.action || '')) continue;
          if (t.action === 'checkCoreUpdate' && Date.now() < muteCoreCheckUntilRef.current) continue;
          const justFinished =
            (curStatus === 'done' || curStatus === 'error') &&
            (prevStatus === undefined || prevStatus === 'running');
          if (!justFinished) continue;
          const cand = {
            status: curStatus as 'done' | 'error',
            label: (t.label || t.action || '操作').trim(),
            detail: (t.detail || '').trim(),
            action: t.action || '',
          };
          if (!notifyTask || (notifyTask.status !== 'error' && cand.status === 'error')) {
            notifyTask = cand;
          }
        }
        if (seenTaskStatusRef.current.size > 120) {
          const liveIds = new Set(taskList.map((t) => t.id));
          for (const k of Array.from(seenTaskStatusRef.current.keys())) {
            if (!liveIds.has(k)) seenTaskStatusRef.current.delete(k);
          }
        }
        if (notifyTask) {
          if (notifyTask.status === 'error') {
            showToast(
              notifyTask.detail
                ? `${notifyTask.label}失败：${notifyTask.detail}`
                : `${notifyTask.label}失败`,
              'err',
            );
          } else {
            const doneVerb =
              notifyTask.action === 'all' || notifyTask.action === 'allFast' || notifyTask.action === 'measure'
                ? '完成'
                : '成功';
            showToast(
              notifyTask.detail
                ? `${notifyTask.label}${doneVerb} · ${notifyTask.detail}`
                : `${notifyTask.label}${doneVerb}`,
              'ok',
            );
          }
        }
      }

      // Fast-poll while any task or speedtest is running so completion toast arrives promptly
      const hasRunningTask =
        taskList.some((t) => t.status === 'running') ||
        Object.values(next.speedTests || {}).some((p) => (p?.total || 0) > 0);
      if (hasRunningTask && !fastPollTimerRef.current && !document.hidden) {
        fastPollTimerRef.current = window.setTimeout(() => {
          fastPollTimerRef.current = null;
          void refreshNow();
        }, 700);
      }

      // Upgrade fast-poll & ready-to-install confirmation auto-open
      const upg = next.upgrade || {};
      const latest = upg.targetVersion || next.latestVersion || '';
      if (upg.active || upg.stage === 'restarting') {
        startUpgradeProgressPoll(refreshNow);
      }
      if (upg.readyToInstall && latest && autoOpenedReadyVerRef.current !== latest) {
        autoOpenedReadyVerRef.current = latest;
        setUpdateModalOpen(true);
      }

      // Periodic overview recent events refresh
      if (!isMiniMode && !isRemoteWindowMode && activeTabRef.current === 'overview') {
        if (ovLogTickRef.current === 0) loadLogs(false);
        ovLogTickRef.current = (ovLogTickRef.current + 1) % 7;
      }
    } catch {
      // ignore transient errors during restart
    } finally {
      refreshBusyRef.current = false;
    }
  }, [applyTheme, loadLogs, showToast, startUpgradeProgressPoll]);

  // Visibility hooks (macOS native NSWindow show/hide + browser visibilitychange)
  useEffect(() => {
    window.__srSetVisible = (vis: boolean) => {
      setUiVisible(!!vis);
    };
    const onVisChange = () => {
      setUiVisible(!document.hidden);
    };
    document.addEventListener('visibilitychange', onVisChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisChange);
    };
  }, []);

  // Main polling loop (disabled in ?mode=remote which polls /api/remote-sessions instead)
  useEffect(() => {
    if (isRemoteWindowMode || !uiVisible) return;
    refreshNow();
    // 网页就绪时客户端会回到前台，立刻取确认请求，不等下一轮定时刷新。
    window.addEventListener('focus', refreshNow);
    const id = window.setInterval(() => {
      if (!document.hidden) refreshNow();
    }, 2000);
    return () => {
      window.removeEventListener('focus', refreshNow);
      window.clearInterval(id);
    };
  }, [refreshNow, uiVisible]);

  // Cleanup timers on unmount
  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      if (fastPollTimerRef.current) window.clearTimeout(fastPollTimerRef.current);
      if (proxyPendingTimerRef.current) window.clearTimeout(proxyPendingTimerRef.current);
      if (hostRemoteTimerRef.current) window.clearTimeout(hostRemoteTimerRef.current);
      if (upgradePollRef.current) window.clearInterval(upgradePollRef.current);
    };
  }, []);

  const doAction = useCallback(
    async (action: string, tip?: string, extra?: Record<string, unknown>): Promise<boolean> => {
      if (tip) showToast(tip);
      try {
        await apiPost('/api/action', { action, ...(extra || {}) });
        window.setTimeout(refreshNow, 450);
        return true;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '操作失败', true);
        return false;
      }
    },
    [refreshNow, showToast],
  );

  const selectTab = useCallback(
    (tab: PanelTab) => {
      setActiveTab(tab);
      activeTabRef.current = tab;
      if (tab === 'logs' && logSub !== 'tasks' && logSub !== 'conns') {
        loadLogs(false);
      }
      const r = stateRef.current?.remote;
      if (tab === 'remote' && r?.running && r?.needsPerm && !macPermAutoShownRef.current) {
        macPermAutoShownRef.current = true;
        setMacPermModalOpen(true);
      }
    },
    [loadLogs, logSub],
  );

  const findRemoteSession = useCallback(
    (deviceId?: string, ip?: string): RemoteDeskSessionInfo | null => {
      const pool = isRemoteWindowMode
        ? localRemoteSessions
        : state?.remoteSessions || localRemoteSessions;
      return pool.find(s => sameRemoteDevice(s, deviceId, ip)) || null;
    },
    [localRemoteSessions, state?.remoteSessions],
  );

  const resumeRemote = useCallback(
    (sessionId?: string) => {
      if (!isRemoteWindowMode) {
        const srvList = stateRef.current?.remoteSessions || [];
        if (srvList.length > 0) {
          apiPost('/api/action', { action: 'focusRemoteWindow', sessionId: sessionId || '' }).catch(() => {});
          return;
        }
      }
      stageRef.current?.resumeStage(sessionId);
    },
    [],
  );

  const closeRemoteTab = useCallback((sessionId: string) => {
    stageRef.current?.closeTab(sessionId);
  }, []);

  const handleRemoteConnected = useCallback(
    (
      res: { openedWindow?: boolean; embedUrl?: string; sessionId?: string },
      meta: { deviceId: string; ip: string; name: string },
    ) => {
      if (res.openedWindow) {
        showToast(`已在独立远程窗口打开 ${meta.name}`);
        window.setTimeout(refreshNow, 250);
      } else if (res.embedUrl) {
        stageRef.current?.openStage(res.embedUrl, meta.name, {
          id: res.sessionId || '',
          deviceId: meta.deviceId,
          ip: meta.ip,
          name: meta.name,
        });
      } else {
        showToast('已建立远程连接');
      }
    },
    [refreshNow, showToast],
  );

  const connectPeer = useCallback(
    async (peer: MeshPeer) => {
      if (isSelfRemoteTarget(stateRef.current, peer)) {
        showToast(SELF_REMOTE_MESSAGE, true);
        return;
      }
      const deviceId = peer.deviceId || '';
      const ip = peer.ip || '';
      const url = peer.remoteUrl || '';
      const name = peer.name || ip || deviceId;

      const existing = findRemoteSession(deviceId, ip);
      if (existing) {
        resumeRemote(existing.id);
        return;
      }
      const key = deviceId || ip || url;
      if (!key || connectingPeers[key]) return;
      setConnectingPeers((prev) => ({ ...prev, [key]: true }));
      showToast(`正在连接 ${name}…`);
      try {
        const data = await apiPost<{
          needCode?: boolean;
          openedWindow?: boolean;
          embedUrl?: string;
          sessionId?: string;
        }>('/api/action', {
          action: 'connectRemote',
          deviceId,
          ip,
          // Never pass cached peer.remoteUrl when deviceId is known; let backend resolve fresh peer state & Ed25519 auth
          url: deviceId ? '' : url,
          name,
          code: '',
        });
        if (data.needCode) {
          setVerifyPeer({ deviceId, ip, url: deviceId ? '' : url, name });
        } else {
          handleRemoteConnected(data, { deviceId, ip, name });
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : '无法建立远程桌面连接', true);
      } finally {
        setConnectingPeers((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }
    },
    [connectingPeers, findRemoteSession, handleRemoteConnected, resumeRemote, showToast],
  );

  const toggleProxyPower = useCallback(() => {
    const cur = stateRef.current;
    if (!cur) return;
    const c = cur.core || {};
    const builtinOn = !!(c.coreRunning || c.mode === 'builtin');
    if (c.downloading || proxyPowerPending) {
      showToast('正在切换代理引擎状态，请稍候…');
      return;
    }
    if (proxyPendingTimerRef.current) window.clearTimeout(proxyPendingTimerRef.current);
    proxyPendingTimerRef.current = window.setTimeout(() => setProxyPowerPending(null), 10000);
    let req: Promise<boolean>;
    if (builtinOn) {
      setProxyPowerPending('stopping');
      req = doAction('stopCore', '正在关闭内置加速引擎…');
    } else if (cur.online) {
      setProxyPowerPending('migrating');
      req = doAction('migrateCore', '正在平滑切换至内置加速引擎…');
    } else {
      setProxyPowerPending('starting');
      req = doAction('startCore', '正在启动内置加速引擎…');
    }
    void req.then((ok) => {
      if (!ok) {
        setProxyPowerPending(null);
        if (proxyPendingTimerRef.current) window.clearTimeout(proxyPendingTimerRef.current);
      }
    });
    window.setTimeout(refreshNow, 500);
    window.setTimeout(refreshNow, 1300);
  }, [doAction, proxyPowerPending, refreshNow, showToast]);

  const toggleHostRemote = useCallback(() => {
    const cur = stateRef.current;
    if (!cur) return;
    const r = cur.remote || {};
    if (r.downloading || r.starting || r.stopping || hostRemotePending) {
      showToast('正在处理远程协助状态，请稍候…');
      return;
    }
    const willStart = !r.running;
    setHostRemotePending(willStart ? 'starting' : 'stopping');
    if (hostRemoteTimerRef.current) window.clearTimeout(hostRemoteTimerRef.current);
    hostRemoteTimerRef.current = window.setTimeout(() => setHostRemotePending(null), 12000);
    void doAction(
      willStart ? 'startRemote' : 'stopRemote',
      willStart ? '正在开启临时协助…' : '正在关闭本机远程被控…',
    ).then((ok) => {
      if (!ok) {
        setHostRemotePending(null);
        if (hostRemoteTimerRef.current) window.clearTimeout(hostRemoteTimerRef.current);
      }
    });
    window.setTimeout(refreshNow, 450);
    window.setTimeout(refreshNow, 1100);
    window.setTimeout(refreshNow, 1900);
  }, [doAction, hostRemotePending, refreshNow, showToast]);

  const setMeshMode = useCallback(
    (mode: string) => {
      setState((prev) => (prev ? { ...prev, meshMode: mode } : prev));
      const label =
        mode === 'off'
          ? '已关闭异地组网'
          : mode === 'builtin'
            ? '正在连接组网…'
            : '已切换为跟随系统 Tailscale';
      doAction('setMeshMode', label, { meshMode: mode });
    },
    [doAction],
  );

  const toggleBuiltinMesh = useCallback(() => {
    const curOn = (stateRef.current?.meshMode || 'builtin') !== 'off';
    setMeshMode(curOn ? 'off' : 'builtin');
  }, [setMeshMode]);

  const toggleSnow = async () => {
    if (!state || savingSnow) return;
    const atmosphere = { enabled: !snowEnabled(state) };
    setSavingSnow(true);
    if (await doAction('setAtmosphere', undefined, { atmosphere })) {
      setState(prev => prev && { ...prev, atmosphere });
    }
    setSavingSnow(false);
  };

  const toggleAutoStart = useCallback(async () => {
    const cur = !!stateRef.current?.autoStart;
    const next = !cur;
    setState((prev) => (prev ? { ...prev, autoStart: next } : prev));
    try {
      await apiPost('/api/action', { action: 'setAutoStart', enabled: next });
      showToast(next ? '已开启开机自动启动' : '已关闭开机自动启动', 'ok');
      window.setTimeout(refreshNow, 200);
    } catch (e) {
      setState((prev) => (prev ? { ...prev, autoStart: cur } : prev));
      showToast(`设置失败：${e instanceof Error ? e.message : String(e)}`, true);
    }
  }, [refreshNow, showToast]);

  const toggleLocalAutoCheck = async () => {
    if (!state?.profiles?.localOnly || savingAutoCheck) return;
    const enabled = !state.localAutoCheck;
    setSavingAutoCheck(true);
    if (await doAction('setLocalAutoCheck', undefined, { enabled })) {
      setState(prev => prev && { ...prev, localAutoCheck: enabled });
    }
    setSavingAutoCheck(false);
  };

  const toggleAutoUpgrade = useCallback(() => {
    const cur = stateRef.current;
    if (!cur) return;
    const next = !(cur.autoUpgrade !== false);
    setState((prev) => (prev ? { ...prev, autoUpgrade: next } : prev));
    doAction('setAutoUpgrade', next ? '已开启自动静默更新' : '已关闭自动静默更新', { enabled: next });
  }, [doAction]);

  const toggleDesktopNotify = useCallback(() => {
    const cur = stateRef.current;
    if (!cur) return;
    const next = !(cur.desktopNotify !== false);
    setState((prev) => (prev ? { ...prev, desktopNotify: next } : prev));
    doAction('setDesktopNotify', next ? '已开启桌面系统通知' : '已关闭桌面系统通知', { enabled: next });
  }, [doAction]);

  const readNotice = useCallback(
    async (id: number) => {
      setState((prev) => {
        if (!prev) return prev;
        const nextNotices = (prev.notices || []).map((n) =>
          id === 0 || n.id === id ? { ...n, read: true } : n,
        );
        const unread = nextNotices.filter((n) => !n.read).length;
        return { ...prev, notices: nextNotices, unreadNoticeCount: unread };
      });
      try {
        await apiPost('/api/action', { action: 'readNotice', noticeId: id });
      } catch {
        // ignore transient error
      }
    },
    [],
  );

  // 查看只读本机记录和最近一次已验签的清单；刷新按钮才会主动访问更新源。
  const loadReleaseNotes = useCallback(async (refresh = false) => {
    const id = ++releasesRequest.current;
    setReleasesLoading(true);
    try {
      const data = await apiGet<ReleaseNotesResponse>(refresh ? '/api/releases?refresh=1' : '/api/releases', { background: true });
      if (id === releasesRequest.current && Array.isArray(data.releases)) {
        setReleases(data.releases);
        setReleasesSource(data.source || 'embedded');
      }
      if (refresh) await refreshNow();
    } catch {
      if (id === releasesRequest.current) {
        showToast(refresh ? '未能刷新更新日志，已保留本机记录。' : '暂时无法读取更新日志。', true);
      }
    } finally {
      if (id === releasesRequest.current) setReleasesLoading(false);
    }
  }, [refreshNow, showToast]);

  const openChangelog = useCallback(() => setChangelogModalOpen(true), []);

  const checkAppUpdate = useCallback(async () => {
    if (checkingUpdate) return;
    setCheckingUpdate(true);
    try {
      const res = await apiPost<{ updateAvailable?: boolean; latest?: string; current?: string; skipped?: string }>(
        '/api/action',
        { action: 'checkUpdate' },
      );
      await refreshNow();
      setCheckErrors((prev) => ({ ...prev, app: undefined }));
      if (res.skipped === 'noSource') {
        openChangelog();
      } else if (res.updateAvailable && res.latest) {
        setUpdateModalOpen(true);
      } else {
        showToast(`当前已是最新版本 ${res.current || `v${stateRef.current?.version || ''}`}`);
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setCheckErrors((prev) => ({ ...prev, app: message }));
      showToast(`检查更新失败：${message}`, true);
    } finally {
      setCheckingUpdate(false);
    }
  }, [checkingUpdate, refreshNow, showToast, openChangelog]);

  const checkAll = useCallback(async (scope: 'all' | 'core' = 'all') => {
    if (checkingAll) return;
    const configured = stateRef.current?.updateSourceConfigured !== false;
    if (!configured && scope === 'core') return;
    setCheckingAll(true);
    muteCoreCheckUntilRef.current = Number.MAX_SAFE_INTEGER;
    const post = <T extends Record<string, unknown>>(action: string, extra?: Record<string, unknown>) =>
      apiPost<T>('/api/action', { action, ...extra });
    const result = await runChecks({
      env: scope === 'all' ? async () => {
        const res = await post<{ conflicts?: ProxyConflictReport }>('checkConflicts');
        return res.conflicts?.hasConflict ? '发现代理冲突' : configured ? '' : '代理环境无冲突';
      } : undefined,
      app: configured && scope === 'all' ? async () => {
        const res = await post<{ updateAvailable?: boolean; latest?: string }>('checkUpdate');
        return res.updateAvailable && res.latest ? `客户端有新版 ${res.latest}` : '';
      } : undefined,
      // 内核和分流数据共用一份签名清单，只检查一次。
      core: configured && stateRef.current?.core?.coreInstalled
        ? async () => {
            const res = await post<{ pending?: boolean }>('checkCoreUpdate', { wait: true });
            if (res.pending) return '内核还在后台检查或下载';
            const core = (await apiGet<AgentState>('/api/state')).core || {};
            // 新内核和新分流数据可能同时有；数据换上不重启内核，单独说一句。
            const names = [coreUpdateName(core), core.update?.data?.ready ? '分流数据' : ''].filter(Boolean);
            if (names.length) return `${names.join('、')} 可更新`;
            return scope === 'core' ? '代理内核和分流数据与发布源一致' : '';
          }
        : undefined,
    });
    // 留几秒让轮询把这次任务记为已见过。还在下载的，几秒后才完成，届时照常另行提示。
    muteCoreCheckUntilRef.current = Date.now() + 5000;
    showToast(result.message, result.failed);
    await refreshNow();
    setCheckErrors((prev) => scope === 'all' ? result.errors : { ...prev, core: result.errors.core });
    setCheckingAll(false);
  }, [checkingAll, refreshNow, showToast]);

  // 之后又成功检查过（例如定时上报），上次留下的失败提示就过时了。
  const appCheckedAt = state?.updateCheckedAt;
  const coreCheckedAt = state?.core?.update?.checkedAt;
  useEffect(() => setCheckErrors((prev) => (prev.app ? { ...prev, app: undefined } : prev)), [appCheckedAt]);
  useEffect(() => setCheckErrors((prev) => (prev.core ? { ...prev, core: undefined } : prev)), [coreCheckedAt]);

  const newVersion = state?.updateAvailable ? state.latestVersion || '' : '';
  useEffect(() => {
    if ((changelogModalOpen || updateModalOpen || newVersion) && !isMiniMode && !isRemoteWindowMode) {
      void loadReleaseNotes();
    }
  }, [loadReleaseNotes, changelogModalOpen, updateModalOpen, newVersion]);

  const onBrandVerClick = useCallback(() => {
    const cur = stateRef.current;
    if (!cur) return;
    const upg = cur.upgrade || {};
    if (upg.active || upg.readyToInstall || upg.stage === 'restarting' || (cur.updateAvailable && cur.updateSourceConfigured !== false)) {
      setUpdateModalOpen(true);
      return;
    }
    if (cur.updateSourceConfigured === false) {
      openChangelog();
      return;
    }
    checkAppUpdate();
  }, [checkAppUpdate, openChangelog]);

  const startUpdateDownload = useCallback(async () => {
    autoOpenedReadyVerRef.current = '';
    setUpdateModalOpen(true);
    try {
      await apiPost('/api/action', { action: 'applyUpdate' });
      startUpgradeProgressPoll(refreshNow);
      window.setTimeout(refreshNow, 120);
    } catch (e) {
      showToast(`下载失败：${e instanceof Error ? e.message : String(e)}`, true);
    }
  }, [refreshNow, showToast, startUpgradeProgressPoll]);

  const onUpdateAction = useCallback(
    (action: EnvRowAction) => {
      const run: Record<EnvRowAction, () => void> = {
        checkDataUpdate: () => void checkAll('core'),
        downloadApp: () => void startUpdateDownload(),
        openAppUpdate: () => setUpdateModalOpen(true),
        installApp: () => setUpdateModalOpen(true), // 弹窗里再确认一次才会安装重启
        openCoreUpdate: () => setCoreUpdateOpen(true),
        // 结果（已生效 / 已是最新 / 失败原因）由任务完成提示告诉用户，这里只先说一句不会断网。
        applyDataUpdate: () => void doAction('applyDataUpdate', '正在更新分流数据，不断网、不重启内核…'),
      };
      run[action]();
    },
    [checkAll, doAction, startUpdateDownload],
  );

  const confirmInstallUpdate = useCallback(async () => {
    preUpgradeVersionRef.current = stateRef.current?.version || '';
    try {
      await apiPost('/api/action', { action: 'confirmInstallUpdate' });
      startUpgradeProgressPoll(refreshNow);
      window.setTimeout(refreshNow, 100);
    } catch (e) {
      preUpgradeVersionRef.current = '';
      showToast(`安装启动失败：${e instanceof Error ? e.message : String(e)}`, true);
    }
  }, [refreshNow, showToast, startUpgradeProgressPoll]);

  const cancelUpdateDownload = useCallback(async () => {
    try {
      await apiPost('/api/action', { action: 'cancelUpdate' });
      if (upgradePollRef.current) {
        window.clearInterval(upgradePollRef.current);
        upgradePollRef.current = null;
      }
      await refreshNow();
      showToast('已取消下载更新');
      setUpdateModalOpen(false);
    } catch (e) {
      showToast(`取消失败：${e instanceof Error ? e.message : String(e)}`, true);
    }
  }, [refreshNow, showToast]);

  const clearLogs = useCallback(
    async (group: LogFilterGroup = 'all') => {
      const groupLabels: Record<LogFilterGroup, string> = {
        all: '全部',
        proxy: '代理',
        remote: '远程',
        mesh: '组网',
        security: '安全',
        upgrade: '升级',
        err: '异常',
      };
      try {
        const res = await apiPost<{ ok?: boolean; group?: string; removed?: number; remaining?: number }>(
          '/api/logs/clear',
          { group },
        );
        if (group === 'all') {
          setLogEvents([]);
          setLogLines([]);
          showToast('已清空本机全部历史日志');
        } else {
          const label = groupLabels[group] || group;
          const removed = typeof res.removed === 'number' ? res.removed : 0;
          if (removed > 0) {
            showToast(`已清空「${label}」分组日志（共 ${removed} 条）`);
          } else {
            showToast(`「${label}」分组当前没有可清空的日志`);
          }
        }
        await loadLogs(false);
      } catch (e) {
        showToast(`清空日志失败：${e instanceof Error ? e.message : String(e)}`, true);
      }
    },
    [loadLogs, showToast],
  );

  const copyExitIP = useCallback(() => {
    const ip = stateRef.current?.exitIP;
    if (ip) copyText(ip, `已复制固定出口 IP：${ip}`);
  }, [copyText]);

  const copyMeshIP = useCallback(() => {
    const ip = stateRef.current?.mesh?.selfIP;
    if (ip) copyText(ip, `已复制本机互联 IP：${ip}`);
  }, [copyText]);

  const switchProfile = useCallback(
    async (id: string) => {
      setSwitchingProfile(true);
      try {
        const res = await apiPost<{ ok: boolean; error?: string }>('/api/profiles/switch', { id });
        if (!res.ok) {
          showToast(res.error || '切换订阅失败', true);
          return;
        }
        showToast(id === 'smartrealm' ? '已切换到账号订阅' : '已切换订阅，可在「安全」设置固定出口');
        await refreshNow();
      } catch (e) {
        showToast(e instanceof Error ? e.message : '切换订阅失败', true);
      } finally {
        setSwitchingProfile(false);
      }
    },
    [refreshNow, showToast],
  );

  const useAccountProfile = () => {
    const current = stateRef.current;
    if (current?.profiles?.localOnly) setSignInMode(current.defaultLoginAvailable ? 'default' : 'self');
    else void switchProfile('smartrealm');
  };

  // Faster 400ms state polling while any track speedtest is streaming per-node results
  const hasActiveSpeedTest = !!state?.speedTests && Object.keys(state.speedTests).length > 0;
  useEffect(() => {
    if (!hasActiveSpeedTest) return;
    const t = window.setInterval(() => {
      void refreshNow();
    }, 400);
    return () => window.clearInterval(t);
  }, [hasActiveSpeedTest, refreshNow]);

  // Mini tray mode renders only compact popover view + toast
  if (isMiniMode) {
    return (
      <>
        <MiniPopoverView visible={uiVisible} state={state} speedHistory={speedHistory} onAction={doAction} />
        <div
          className={`toast ${toast.show ? 'show' : ''} ${toast.tone === 'err' ? 'err' : toast.tone === 'ok' ? 'ok' : ''}`}
          id="toast"
          role="status"
          aria-live="polite"
        >
          {toast.tone === 'ok' && <span className="toast-icon" aria-hidden="true">✓</span>}
          {toast.tone === 'err' && <span className="toast-icon" aria-hidden="true">✕</span>}
          <span>{toast.msg}</span>
        </div>
      </>
    );
  }

  // Independent remote desktop window renders only RemoteStageOverlay + toast + tooltip
  if (isRemoteWindowMode) {
    return (
      <>
        <RemoteStageOverlay
          ref={stageRef}
          open={true}
          uiVisible={uiVisible}
          onOpenChange={setStageOpen}
          onSessionsChange={setLocalRemoteSessions}
          onSelectTab={selectTab}
          onRefreshState={refreshNow}
          onToast={showToast}
        />
        <div
          className={`toast ${toast.show ? 'show' : ''} ${toast.tone === 'err' ? 'err' : toast.tone === 'ok' ? 'ok' : ''}`}
          id="toast"
          role="status"
          aria-live="polite"
        >
          {toast.tone === 'ok' && <span className="toast-icon" aria-hidden="true">✓</span>}
          {toast.tone === 'err' && <span className="toast-icon" aria-hidden="true">✕</span>}
          <span>{toast.msg}</span>
        </div>
        <div className="sr-tip" id="srTip" />
      </>
    );
  }

  const probeExitGuard = () => doAction('probeExitGuard', '正在立即实测固定出口…');
  // 状态提醒在总览的主视觉和其他页面的页头里用的是同一份。
  const alertProps = {
    state,
    stageOpen,
    localRemoteSessionCount: localRemoteSessions.length,
    onSelectTab: selectTab,
    onOpenLogsTasks: () => {
      setLogSub('tasks');
      selectTab('logs');
    },
    onResumeRemote: () => resumeRemote(),
  };

  return (
    <>
      <div className="app">
        <Snowfall state={state} visible={uiVisible && !stageOpen} />
        <Sidebar
          state={state}
          activeTab={activeTab}
          newErrors={unseenErrors(logEvents, logSeen)}
          localRemoteSessionCount={localRemoteSessions.length}
          checkingUpdate={checkingUpdate}
          onSelectTab={selectTab}
          onBrandVerClick={onBrandVerClick}
          onCopyExitIP={copyExitIP}
          onCopyMeshIP={copyMeshIP}
          onReadNotice={(id) => void readNotice(id)}
          onOpenWebConsole={() => doAction('open', '正在打开 Web 控制台…', { path: '/' })}
          onQuit={() => doAction('quit')}
        />

        <main className="main">
          {state?.remoteSecurity && (
            <RemoteGuard security={state.remoteSecurity} peers={state.remote?.sessionPeers} onRefresh={refreshNow} onToast={showToast} />
          )}
          <PageStage tab={activeTab}>
            {(tab) => (
              <>
                <Topbar {...alertProps} activeTab={tab} onProbeExitGuard={probeExitGuard} />

                {tab === 'overview' && (
                  <OverviewPage
                    onImport={() => setImportProfileModalOpen(true)}
                    onSignIn={setSignInMode}
                    state={state}
                    logEvents={logEvents}
                    proxyPowerPending={proxyPowerPending}
                    connectingPeers={connectingPeers}
                    switchingProfile={switchingProfile}
                    uiVisible={uiVisible}
                    alerts={<StatusAlerts {...alertProps} />}
                    alertCount={activeAlerts(alertProps).length}
                    exitGuardAlert={state?.core?.exitGuardBlocked ? <ExitGuardAlert state={state} onProbe={probeExitGuard} /> : null}
                    findRemoteSession={findRemoteSession}
                    onToggleProxyPower={toggleProxyPower}
                    onAction={doAction}
                    onSelectTab={selectTab}
                    onCopyExitIP={copyExitIP}
                    onCopyMeshIP={copyMeshIP}
                    onConnectPeer={connectPeer}
                    onResumeRemote={resumeRemote}
                    onOpenConnectModal={() => setConnectModalOpen(true)}
                    onSetMeshMode={setMeshMode}
                    onReadNotice={(id) => void readNotice(id)}
                    onSwitchSmartRealm={useAccountProfile}
                    onOpenSelfHostedRemote={() => setSelfHostedRemoteOpen(true)}
                    onOpenSelfHostedMesh={() => setSelfHostedMeshOpen(true)}
                    checkingAll={checkingAll}
                    checkErrors={checkErrors}
                    onCheckAll={checkAll}
                    onUpdateAction={onUpdateAction}
                    onOpenChangelog={openChangelog}
                    onRefreshState={refreshNow}
                    onToast={showToast}
                  />
                )}

                {tab === 'nodes' && (
                  <NodesPage
                    routes={state?.routes || []}
                    fastRoutes={state?.fastRoutes || []}
                    fastNode={state?.fastNode || state?.core?.fastActiveNode || ''}
                    fastFixed={state?.fastFixed || ''}
                    guardNode={state?.node || ''}
                    guardFixed={state?.fixed || ''}
                    guardFixedSource={state?.fixedSource || ''}
                    splitMode={state?.core?.splitMode || 'smart'}
                    speedTests={state?.speedTests}
                    tasks={state?.tasks || []}
                    profiles={state?.profiles}
                    switchingProfile={switchingProfile}
                    onAction={doAction}
                    onSwitchProfile={(id) => void switchProfile(id)}
                    onOpenImportProfile={() => setImportProfileModalOpen(true)}
                    onOpenLocalNodes={() => setLocalNodesOpen(true)}
                    onRefreshState={refreshNow}
                    onToast={showToast}
                  />
                )}

                {tab === 'security' && (
                  <SecurityPage
                    onImport={() => setImportProfileModalOpen(true)}
                    state={state}
                    switchingProfile={switchingProfile}
                    onRefreshState={refreshNow}
                    onAction={doAction}
                    onSwitchSmartRealm={useAccountProfile}
                    onSelectTab={selectTab}
                    onToast={showToast}
                  />
                )}

                {tab === 'remote' && (
                  <RemotePage
                    state={state}
                    hostRemotePending={hostRemotePending}
                    connectingPeers={connectingPeers}
                    switchingProfile={switchingProfile}
                    findRemoteSession={findRemoteSession}
                    onToggleHostRemote={toggleHostRemote}
                    onConnectPeer={connectPeer}
                    onResumeRemote={resumeRemote}
                    onCloseRemoteTab={closeRemoteTab}
                    onOpenConnectModal={() => setConnectModalOpen(true)}
                    onOpenPermPassModal={() => setPermPassModalOpen(true)}
                    onOpenMacPermModal={() => setMacPermModalOpen(true)}
                    onOpenSelfHostedRemote={() => setSelfHostedRemoteOpen(true)}
                    onSetMeshMode={setMeshMode}
                    onSelectTab={selectTab}
                    onSwitchSmartRealm={useAccountProfile}
                    onRefresh={refreshNow}
                    onCopyText={copyText}
                    onToast={showToast}
                  />
                )}

                {tab === 'mesh' && (
                  <MeshPage
                    state={state}
                    switchingProfile={switchingProfile}
                    onToggleMesh={toggleBuiltinMesh}
                    onSetMeshMode={setMeshMode}
                    onCopyMeshIP={copyMeshIP}
                    onCopyText={copyText}
                    onRefresh={refreshNow}
                    onOpenSelfHostedMesh={() => setSelfHostedMeshOpen(true)}
                    onSwitchSmartRealm={useAccountProfile}
                    onToast={showToast}
                  />
                )}

                {tab === 'logs' && (
                  <LogsPage
                    sub={logSub}
                    onChangeSub={setLogSub}
                    logEvents={logEvents}
                    logLines={logLines}
                    tasks={state?.tasks || []}
                    onReloadLogs={loadLogs}
                    onClearLogs={clearLogs}
                    onAction={doAction}
                    onCopyText={copyText}
                    onToast={showToast}
                  />
                )}

                {tab === 'settings' && (
                  <SettingsPage
                    state={state}
                    themePref={themePref}
                    onApplyTheme={(t) => applyTheme(t, true)}
                    savingSnow={savingSnow}
                    onToggleSnow={toggleSnow}
                    onAction={doAction}
                    onToggleAutoStart={toggleAutoStart}
                    onToggleAutoUpgrade={toggleAutoUpgrade}
                    onToggleLocalAutoCheck={toggleLocalAutoCheck}
                    savingAutoCheck={savingAutoCheck}
                    onOpenChangelog={openChangelog}
                    onToggleDesktopNotify={toggleDesktopNotify}
                    onSignIn={setSignInMode}
                    onOpenUnbindModal={() => setUnbindModalOpen(true)}
                  />
                )}
              </>
            )}
          </PageStage>
        </main>
      </div>

      {/* Modals & Overlays */}
      {state?.consolePrompt && (
        <ConsoleLoginDialog
          key={state.consolePrompt.id}
          prompt={state.consolePrompt}
          onComplete={(approved) => {
            if (approved) showToast('已确认，请回到浏览器继续', 'ok');
            void refreshNow();
          }}
        />
      )}
      <UpdateModal
        open={updateModalOpen}
        state={state}
        releases={releases}
        releasesLoading={releasesLoading}
        onReloadNotes={() => void loadReleaseNotes(true)}
        onClose={() => setUpdateModalOpen(false)}
        onStartDownload={startUpdateDownload}
        onConfirmInstall={confirmInstallUpdate}
        onCancelDownload={cancelUpdateDownload}
        onOpenChangelog={openChangelog}
      />

      <ChangelogModal
        open={changelogModalOpen}
        state={state}
        releases={releases}
        source={releasesSource}
        loading={releasesLoading}
        onClose={() => setChangelogModalOpen(false)}
        onRefresh={() => loadReleaseNotes(true)}
        onOpenUpdateModal={() => setUpdateModalOpen(true)}
      />

      <ConnectModal
        state={state}
        open={connectModalOpen}
        onClose={() => setConnectModalOpen(false)}
        onConnected={handleRemoteConnected}
        onToast={showToast}
      />

      <VerifyCodeModal
        state={state}
        peer={verifyPeer}
        onClose={() => setVerifyPeer(null)}
        onConnected={handleRemoteConnected}
        onToast={showToast}
      />

      <PermPassModal
        open={permPassModalOpen}
        onClose={() => setPermPassModalOpen(false)}
        onSaved={() => window.setTimeout(refreshNow, 250)}
        onToast={showToast}
      />

      <MacPermModal
        open={macPermModalOpen}
        remote={state?.remote || {}}
        onClose={() => setMacPermModalOpen(false)}
        onRefresh={refreshNow}
        onOpenPane={(pane) =>
          doAction('grantRemote', pane === 'reveal' ? '已在访达中定位组件' : '已打开 macOS 系统设置', { pane })
        }
        onCheckPerm={() => doAction('checkRemotePerm', '正在重新检测系统权限…')}
        onRelaunch={async () => {
          showToast('正在重启灵域以使 macOS 权限立即生效…');
          setMacPermModalOpen(false);
          try {
            await apiPost('/api/action', { action: 'relaunchApp' });
          } catch {
            // ignore during relaunch
          }
        }}
      />

      <CoreUpdateModal
        open={coreUpdateOpen}
        core={state?.core || {}}
        onClose={() => setCoreUpdateOpen(false)}
        onAction={doAction}
      />

      <UnbindModal open={unbindModalOpen} onClose={() => setUnbindModalOpen(false)} onToast={showToast} />

      <LocalNodesModal
        open={localNodesOpen}
        profiles={state?.profiles}
        onClose={() => setLocalNodesOpen(false)}
        onChanged={refreshNow}
        onToast={showToast}
      />

      <ImportProfileModal
        open={importProfileModalOpen}
        onClose={() => setImportProfileModalOpen(false)}
        onImported={() => void refreshNow()}
        onToast={showToast}
      />

      <SelfHostedRemoteModal
        open={selfHostedRemoteOpen}
        profiles={state?.profiles}
        onClose={() => setSelfHostedRemoteOpen(false)}
        onSaved={() => void refreshNow()}
        onCopyText={copyText}
        onToast={showToast}
      />

      <SelfHostedMeshModal
        open={selfHostedMeshOpen}
        profiles={state?.profiles}
        onClose={() => setSelfHostedMeshOpen(false)}
        onSaved={() => void refreshNow()}
        onCopyText={copyText}
        onToast={showToast}
      />

      <EnrollOverlay
        open={!!state?.needsEnroll || signInMode !== null}
        defaultLoginAvailable={state?.defaultLoginAvailable === true}
        initialMode={state?.needsEnroll ? undefined : signInMode ?? undefined}
        onEnrolled={refreshNow}
        onToast={showToast}
        onClose={state?.needsEnroll ? undefined : () => setSignInMode(null)}
      />

      <RemoteStageOverlay
        ref={stageRef}
        state={state}
        open={stageOpen}
        uiVisible={uiVisible}
        onOpenChange={setStageOpen}
        onSessionsChange={setLocalRemoteSessions}
        onSelectTab={selectTab}
        onRefreshState={refreshNow}
        onToast={showToast}
      />

      <div
        className={`toast ${toast.show ? 'show' : ''} ${toast.tone === 'err' ? 'err' : toast.tone === 'ok' ? 'ok' : ''}`}
        id="toast"
        role="status"
        aria-live="polite"
      >
        {toast.tone === 'ok' && <span className="toast-icon" aria-hidden="true">✓</span>}
        {toast.tone === 'err' && <span className="toast-icon" aria-hidden="true">✕</span>}
        <span>{toast.msg}</span>
      </div>
      <div className="sr-tip" id="srTip" />
    </>
  );
}
