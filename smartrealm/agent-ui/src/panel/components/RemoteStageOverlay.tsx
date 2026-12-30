import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import { apiGet, apiPost, authToken, isRemoteWindowMode, LegacyHostError } from '../../shared/api';
import { estimateMBPerMin, fmtElapsed } from '../../shared/format';
import {
  RECONNECT_GRACE_MS,
  RECONNECT_VIDEO_MS,
  isFinalReconnectError,
  reconnectDelay,
} from './remoteReconnect';
import type {
  PanelTab,
  RemoteDeskSessionInfo,
  RemoteDisplayInfo,
  RemoteFileEntry,
  RemoteStreamStats,
} from '../../shared/types';

export interface RemoteSessionPrefs {
  fps: number;
  qualityMode: 'preset' | 'custom';
  preset: 'auto' | '30' | '14' | '8';
  customMbps: number;
}

export interface RemoteStageSession {
  id: string;
  deviceId: string;
  ip: string;
  name: string;
  embedUrl: string;
  iframeSrc: string;
  startedAt: number;
  videoReady: boolean;
  connectError: string;
  connectSlow: boolean;
  needCodeOnRetry?: boolean;
  legacyHost?: boolean; // 对方版本旧,再次提交即同意发送验证码原文
  retryBusy?: boolean;
  autoRetriedAuth?: boolean;
  reconnectingSince?: number; // 用着用着断线、正在自动重连的开始时间
  reconnectTries?: number;
  autoHiDPITried?: boolean;
  fpsUserChosen: boolean;
  accessibility: boolean;
  screenRecording?: boolean;
  stats: RemoteStreamStats | null;
  displays: RemoteDisplayInfo[];
  activeDisplayId: string;
  platform: string;
  codec: string;
  activeCodec?: string;
  h265Supported?: boolean;
  viewMode: 'fit' | 'actual';
  audio: boolean;
  audioNeedsGestureUnmute?: boolean;
  remoteCursor: boolean;
  hostMuted: boolean;
  autoLockOnExit: boolean;
  showNetHud: boolean;
  hideTopBar: boolean;
  prefs: RemoteSessionPrefs;
}

export interface OpenStageMeta {
  id?: string;
  deviceId?: string;
  ip?: string;
  name?: string;
  startedAt?: number;
}

export interface RemoteStageHandle {
  openStage: (embedUrl: string, title: string, meta?: OpenStageMeta) => void;
  resumeStage: (sessionId?: string) => void;
  closeTab: (sessionId: string) => void;
  getSessions: () => RemoteDeskSessionInfo[];
}

interface RemoteStageOverlayProps {
  open: boolean;
  uiVisible: boolean;
  onOpenChange: (open: boolean) => void;
  onSessionsChange: (sessions: RemoteDeskSessionInfo[]) => void;
  onSelectTab: (tab: PanelTab) => void;
  onRefreshState: () => void;
  onToast: (msg: string, isErr?: boolean) => void;
}

type RcSubKey = '' | 'display' | 'quality' | 'window' | 'sound' | 'keys' | 'security' | 'more';
type RcSub2Key = '' | 'modes' | 'customMbps';

function fmtFileBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function getLocalViewportNativeRes() {
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  const w = Math.round(((window.innerWidth || window.screen.width || 1280) * dpr) / 2) * 2;
  const h = Math.round((((window.innerHeight || window.screen.height || 800) - 38) * dpr) / 2) * 2;
  return { w: Math.max(1280, w), h: Math.max(720, h), dpr };
}

function getFrameTargetOrigin(sess?: RemoteStageSession | null): string {
  if (!sess?.embedUrl) return '';
  try {
    return new URL(sess.embedUrl, location.href).origin;
  } catch {
    return '';
  }
}

function createSessionObj(embedUrl: string, label: string, meta?: OpenStageMeta): RemoteStageSession {
  const m = meta || {};
  return {
    id: m.id || `rs-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    deviceId: m.deviceId || '',
    ip: m.ip || '',
    name: label,
    embedUrl,
    iframeSrc: embedUrl,
    startedAt: m.startedAt || Date.now(),
    videoReady: false,
    connectError: '',
    connectSlow: false,
    fpsUserChosen: false,
    accessibility: true,
    stats: null,
    displays: [],
    activeDisplayId: '',
    platform: '',
    codec: 'auto',
    activeCodec: '',
    h265Supported: false,
    viewMode: 'fit',
    audio: true,
    remoteCursor: true,
    hostMuted: false,
    autoLockOnExit: false,
    showNetHud: false,
    hideTopBar: false,
    prefs: { fps: 60, qualityMode: 'preset', preset: 'auto', customMbps: 20 },
  };
}

export const RemoteStageOverlay = forwardRef<RemoteStageHandle, RemoteStageOverlayProps>(
  function RemoteStageOverlay(
    {
      open,
      uiVisible,
      onOpenChange,
      onSessionsChange,
      onSelectTab,
      onRefreshState,
      onToast,
    },
    ref,
  ) {
    const [sessions, setSessions] = useState<RemoteStageSession[]>([]);
    const [activeId, setActiveId] = useState<string | null>(null);
    const [nowMs, setNowMs] = useState<number>(() => Date.now());
    const [barPeek, setBarPeek] = useState(false);
    const [ctrlOpen, setCtrlOpen] = useState(false);
    const [rcSub, setRcSub] = useState<RcSubKey>('');
    const [rcSub2, setRcSub2] = useState<RcSub2Key>('');
    const [subTop, setSubTop] = useState(0);
    const [sub2Top, setSub2Top] = useState(0);
    const [retryCode, setRetryCode] = useState('');
    const [filesOpen, setFilesOpen] = useState(false);
    const [filesLoading, setFilesLoading] = useState(false);
    const [filesErr, setFilesErr] = useState('');
    const [filesDir, setFilesDir] = useState('desktop');
    const [filesDirLabel, setFilesDirLabel] = useState('桌面');
    const [filesParent, setFilesParent] = useState('');
    const [filesEntries, setFilesEntries] = useState<RemoteFileEntry[]>([]);
    const [uploadStatus, setUploadStatus] = useState<{
      name: string;
      pct: number;
      index?: number;
      total?: number;
    } | null>(null);

    const sessionsRef = useRef<RemoteStageSession[]>([]);
    const activeIdRef = useRef<string | null>(null);
    const openRef = useRef(open);
    const iframeRefs = useRef<Map<string, HTMLIFrameElement>>(new Map());
    const timersRef = useRef<Map<string, { slow?: number; timeout?: number; retry?: number }>>(new Map());
    const lastDeskSeqRef = useRef(-1);
    const barPeekTimerRef = useRef<number | null>(null);
    const filesLoadTimerRef = useRef<number | null>(null);
    const uploadAckTimerRef = useRef<number | null>(null);
    const bitrateCommitTimerRef = useRef<number | null>(null);
    const stageBodyRef = useRef<HTMLDivElement>(null);
    const subPanelRef = useRef<HTMLDivElement>(null);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const filesDirRef = useRef('desktop');
    filesDirRef.current = filesDir;

    sessionsRef.current = sessions;
    activeIdRef.current = activeId;
    openRef.current = open;

    // Sync lightweight session summaries to parent
    useEffect(() => {
      onSessionsChange(
        sessions.map((s) => ({
          id: s.id,
          deviceId: s.deviceId,
          ip: s.ip,
          name: s.name,
          embedUrl: s.embedUrl,
          startedAt: s.startedAt,
        })),
      );
    }, [sessions, onSessionsChange]);

    const clearSessionTimers = useCallback((id: string) => {
      const t = timersRef.current.get(id);
      if (t) {
        if (t.slow) window.clearTimeout(t.slow);
        if (t.timeout) window.clearTimeout(t.timeout);
        if (t.retry) window.clearTimeout(t.retry);
        timersRef.current.delete(id);
      }
    }, []);

    const updateSession = useCallback((id: string, updater: (s: RemoteStageSession) => RemoteStageSession) => {
      setSessions((prev) => prev.map((s) => (s.id === id ? updater(s) : s)));
    }, []);

    // 自动重连：到点后重新申请一次会话。函数互相调用，用 ref 取最新的一份
    const autoReconnectRef = useRef<(id: string) => void>(() => {});
    const armAutoReconnect = useCallback(
      (id: string, delayMs: number) => {
        clearSessionTimers(id);
        const retry = window.setTimeout(() => autoReconnectRef.current(id), delayMs);
        timersRef.current.set(id, { retry });
      },
      [clearSessionTimers],
    );

    /** 自动重连又失败了一次：还有时间就等一会儿再试，太久了才报错让用户决定 */
    const retryOrGiveUp = useCallback(
      (id: string, reason: string) => {
        const sess = sessionsRef.current.find((s) => s.id === id);
        if (!sess?.reconnectingSince) return;
        const tries = sess.reconnectTries || 0;
        const delay = reconnectDelay(tries, Date.now() - sess.reconnectingSince);
        if (delay !== null) {
          updateSession(id, (s) => ({ ...s, videoReady: false, retryBusy: false, reconnectTries: tries + 1 }));
          armAutoReconnect(id, delay);
          return;
        }
        clearSessionTimers(id);
        updateSession(id, (s) => ({
          ...s,
          videoReady: false,
          retryBusy: false,
          reconnectingSince: undefined,
          connectError: `已自动重试 3 分钟仍未接通：${reason}`,
        }));
      },
      [armAutoReconnect, clearSessionTimers, updateSession],
    );

    const armWatchdog = useCallback(
      (id: string) => {
        clearSessionTimers(id);
        const slow = window.setTimeout(() => {
          setSessions((prev) =>
            prev.map((s) =>
              s.id === id && !s.videoReady && !s.connectError ? { ...s, connectSlow: true } : s,
            ),
          );
        }, 8000);
        const timeout = window.setTimeout(() => {
          setSessions((prev) =>
            prev.map((s) =>
              s.id === id && !s.videoReady && !s.connectError
                ? {
                    ...s,
                    connectError:
                      '连接超时：对方设备可能处于休眠、离线、被控服务未运行，或被外部代理 TUN 拦截了 100.64 专网。',
                  }
                : s,
            ),
          );
        }, 20000);
        timersRef.current.set(id, { slow, timeout });
      },
      [clearSessionTimers],
    );

    const frameCmd = useCallback((type: string, extra?: Record<string, unknown>, targetSessionId?: string): boolean => {
      const sid = targetSessionId || activeIdRef.current;
      if (!sid) return false;
      const frame = iframeRefs.current.get(sid);
      const sess = sessionsRef.current.find((s) => s.id === sid);
      const targetOrigin = getFrameTargetOrigin(sess);
      if (frame && frame.contentWindow && targetOrigin) {
        try {
          frame.contentWindow.postMessage({ type, ...(extra || {}) }, targetOrigin);
          return true;
        } catch {
          return false;
        }
      }
      return false;
    }, []);

    const refocusActiveStage = useCallback(
      (targetSessionId?: string) => {
        const sid = targetSessionId || activeIdRef.current;
        if (!sid) return;
        const frame = iframeRefs.current.get(sid);
        try {
          frame?.focus();
        } catch {
          // ignore
        }
        frameCmd('sr-focus-stage', undefined, sid);
      },
      [frameCmd],
    );

    const closeCtrlMenu = useCallback(() => {
      setCtrlOpen(false);
      setRcSub('');
      setRcSub2('');
      window.setTimeout(() => refocusActiveStage(), 20);
    }, [refocusActiveStage]);

    const closeFilesModal = useCallback(() => {
      if (filesLoadTimerRef.current) {
        window.clearTimeout(filesLoadTimerRef.current);
        filesLoadTimerRef.current = null;
      }
      setFilesOpen(false);
      window.setTimeout(() => refocusActiveStage(), 20);
    }, [refocusActiveStage]);

    const switchTab = useCallback(
      (id: string, ensureOpen: boolean) => {
        const sess = sessionsRef.current.find((s) => s.id === id);
        setActiveId(id);
        activeIdRef.current = id;
        setRetryCode('');
        setFilesOpen(false);
        setFilesEntries([]);
        setUploadStatus(null);
        if (isRemoteWindowMode && sess) {
          document.title = `远程桌面 · ${sess.name}`;
          apiPost('/api/action', { action: 'setRemoteWindowTitle', title: `远程桌面 · ${sess.name}` }).catch(
            () => {},
          );
        }
        if (ensureOpen && !isRemoteWindowMode) {
          if (!openRef.current) {
            onOpenChange(true);
            apiPost('/api/action', { action: 'windowMode', mode: 'enterRemote' }).catch(() => {});
          }
        }
        window.setTimeout(() => {
          frameCmd('sr-get-status', undefined, id);
          const frame = iframeRefs.current.get(id);
          try {
            frame?.focus();
          } catch {
            // ignore
          }
          frameCmd('sr-focus-stage', undefined, id);
        }, 80);
      },
      [frameCmd, onOpenChange],
    );

    const openStage = useCallback(
      (embedUrl: string, title: string, meta?: OpenStageMeta) => {
        const m = meta || {};
        const label = title || m.name || m.ip || m.deviceId || '远程设备';
        const existing = sessionsRef.current.find(
          (s) =>
            (m.id && s.id === m.id) ||
            (m.deviceId && s.deviceId && s.deviceId === m.deviceId) ||
            (m.ip && s.ip && s.ip === m.ip) ||
            (label && s.name === label),
        );
        if (existing) {
          if (embedUrl && existing.embedUrl !== embedUrl) {
            updateSession(existing.id, (s) => ({
              ...s,
              embedUrl,
              iframeSrc: embedUrl,
              videoReady: false,
              connectError: '',
              connectSlow: false,
            }));
            armWatchdog(existing.id);
          }
          switchTab(existing.id, true);
          return;
        }
        const sess = createSessionObj(embedUrl, label, m);
        const nextList = [...sessionsRef.current, sess];
        sessionsRef.current = nextList;
        setSessions(nextList);
        armWatchdog(sess.id);
        switchTab(sess.id, true);
      },
      [armWatchdog, switchTab, updateSession],
    );

    const closeTab = useCallback(
      (id: string) => {
        const idx = sessionsRef.current.findIndex((s) => s.id === id);
        if (idx < 0) {
          if (!isRemoteWindowMode) {
            apiPost('/api/action', { action: 'closeRemoteSession', sessionId: id })
              .then(() => window.setTimeout(onRefreshState, 200))
              .catch(() => {});
          }
          return;
        }
        const target = sessionsRef.current[idx];
        clearSessionTimers(id);
        const frame = iframeRefs.current.get(id);
        const targetOrigin = getFrameTargetOrigin(target);
        const needsHostOpGrace = !!(target.hostMuted || target.autoLockOnExit);
        if (frame && frame.contentWindow && targetOrigin) {
          try {
            if (target.hostMuted) frame.contentWindow.postMessage({ type: 'sr-host-op', op: 'unmute' }, targetOrigin);
            if (target.autoLockOnExit) frame.contentWindow.postMessage({ type: 'sr-host-op', op: 'lock' }, targetOrigin);
          } catch {
            // ignore
          }
        }
        // Delay closeRemoteSession until host-op unmute/lock finishes over the bridge (120ms grace)
        window.setTimeout(() => {
          apiPost('/api/action', { action: 'closeRemoteSession', sessionId: id })
            .then(() => {
              if (!isRemoteWindowMode) window.setTimeout(onRefreshState, 200);
            })
            .catch(() => {});
          const remaining = sessionsRef.current.filter((s) => s.id !== id);
          sessionsRef.current = remaining;
          setSessions(remaining);
          if (remaining.length === 0) {
            setActiveId(null);
            activeIdRef.current = null;
            closeCtrlMenu();
            if (!isRemoteWindowMode) {
              onOpenChange(false);
              apiPost('/api/action', { action: 'windowMode', mode: 'exitRemote' }).catch(() => {});
            }
          } else if (activeIdRef.current === id) {
            const next = remaining[Math.min(Math.max(0, idx), remaining.length - 1)];
            switchTab(next.id, false);
          }
        }, needsHostOpGrace ? 150 : 60);
      },
      [clearSessionTimers, closeCtrlMenu, onOpenChange, onRefreshState, switchTab],
    );

    const resumeStage = useCallback(
      (sessionId?: string) => {
        const list = sessionsRef.current;
        if (!list.length) return;
        const targetId = sessionId || activeIdRef.current || list[0].id;
        switchTab(targetId, true);
      },
      [switchTab],
    );

    useImperativeHandle(
      ref,
      () => ({
        openStage,
        resumeStage,
        closeTab,
        getSessions: () =>
          sessionsRef.current.map((s) => ({
            id: s.id,
            deviceId: s.deviceId,
            ip: s.ip,
            name: s.name,
            embedUrl: s.embedUrl,
            startedAt: s.startedAt,
          })),
      }),
      [openStage, resumeStage, closeTab],
    );

    // Independent remote desktop window sync (/api/remote-sessions) + beforeunload cleanup
    useEffect(() => {
      if (!isRemoteWindowMode) return;
      let stopped = false;

      async function syncSessions() {
        try {
          const data = await apiGet<{ seq?: number; activeId?: string; sessions?: RemoteDeskSessionInfo[] }>(
            '/api/remote-sessions',
          );
          if (stopped || data.seq === lastDeskSeqRef.current) return;
          lastDeskSeqRef.current = data.seq ?? -1;
          const srvList = data.sessions || [];
          const keepIds = new Set(srvList.map((s) => s.id));

          // Clean up timers for removed sessions
          for (const ex of sessionsRef.current) {
            if (!keepIds.has(ex.id)) clearSessionTimers(ex.id);
          }

          let next = sessionsRef.current.filter((s) => keepIds.has(s.id));
          for (const s of srvList) {
            const ex = next.find((x) => x.id === s.id);
            if (!ex && s.embedUrl) {
              const created = createSessionObj(s.embedUrl, s.name || s.ip || s.deviceId || '远程设备', {
                id: s.id,
                deviceId: s.deviceId,
                ip: s.ip,
                name: s.name,
                startedAt: s.startedAt,
              });
              next = [...next, created];
              armWatchdog(created.id);
            } else if (ex && s.embedUrl && ex.embedUrl !== s.embedUrl) {
              next = next.map((x) =>
                x.id === ex.id
                  ? { ...x, embedUrl: s.embedUrl!, iframeSrc: s.embedUrl!, videoReady: false, connectError: '' }
                  : x,
              );
              // 正在自动重连时有自己的节奏，不要用首次连接的 20 秒超时把它打断
              if (!ex.reconnectingSince) armWatchdog(ex.id);
            }
          }
          sessionsRef.current = next;
          setSessions(next);

          if (data.activeId && next.some((x) => x.id === data.activeId)) {
            if (data.activeId !== activeIdRef.current) {
              switchTab(data.activeId, false);
            }
          } else if (next.length && !next.some((x) => x.id === activeIdRef.current)) {
            switchTab(next[next.length - 1].id, false);
          }
        } catch {
          // ignore transient poll errors
        }
      }

      if (uiVisible) syncSessions();
      const pollId = window.setInterval(() => {
        if (uiVisible && !document.hidden) syncSessions();
      }, 1200);

      const onBeforeUnload = () => {
        try {
          fetch(`/api/action?t=${encodeURIComponent(authToken)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'closeRemoteSession', sessionId: 'all' }),
            keepalive: true,
          });
        } catch {
          // ignore
        }
      };
      window.addEventListener('beforeunload', onBeforeUnload);

      return () => {
        stopped = true;
        window.clearInterval(pollId);
        window.removeEventListener('beforeunload', onBeforeUnload);
      };
    }, [armWatchdog, clearSessionTimers, switchTab, uiVisible]);

    // Clean up all timers on unmount
    useEffect(() => {
      const map = timersRef.current;
      return () => {
        map.forEach((t) => {
          if (t.slow) window.clearTimeout(t.slow);
          if (t.timeout) window.clearTimeout(t.timeout);
          if (t.retry) window.clearTimeout(t.retry);
        });
        map.clear();
        if (filesLoadTimerRef.current) window.clearTimeout(filesLoadTimerRef.current);
        if (uploadAckTimerRef.current) window.clearTimeout(uploadAckTimerRef.current);
        if (bitrateCommitTimerRef.current) window.clearTimeout(bitrateCommitTimerRef.current);
      };
    }, []);

    // 1-second timer ticker for elapsed badge & network HUD
    useEffect(() => {
      if (!open && !isRemoteWindowMode) return;
      const id = window.setInterval(() => setNowMs(Date.now()), 1000);
      return () => window.clearInterval(id);
    }, [open]);

    const toggleHideBar = useCallback(() => {
      const sid = activeIdRef.current;
      if (!sid) return;
      const cur = sessionsRef.current.find((s) => s.id === sid);
      if (!cur) return;
      const nextHide = !cur.hideTopBar;
      updateSession(sid, (s) => ({ ...s, hideTopBar: nextHide }));
      onToast(nextHide ? '已隐藏顶栏（鼠标贴顶或按 ⌃⌥G 呼出）' : '已恢复显示顶栏');
    }, [onToast, updateSession]);

    const reconnectSessionFresh = useCallback(
      async (sid: string, suppliedCode?: string, auto = false) => {
        const sess = sessionsRef.current.find((s) => s.id === sid);
        if (!sess) return;
        const cleanCode = (suppliedCode || '').trim();
        const armFor = (id: string) => (auto ? armAutoReconnect(id, RECONNECT_VIDEO_MS) : armWatchdog(id));
        if (!sess.deviceId && !sess.ip) {
          const base = sess.embedUrl.split('#')[0];
          const sep = base.includes('?') ? '&' : '?';
          updateSession(sid, (s) => ({
            ...s,
            videoReady: false,
            connectError: '',
            connectSlow: false,
            needCodeOnRetry: false,
            retryBusy: false,
            reconnectingSince: auto ? s.reconnectingSince : undefined,
            iframeSrc: `${base}${sep}_r=${Date.now()}`,
          }));
          armFor(sid);
          return;
        }
        updateSession(sid, (s) => ({
          ...s,
          videoReady: false,
          connectError: '',
          connectSlow: false,
          retryBusy: true,
          reconnectingSince: auto ? s.reconnectingSince : undefined,
        }));
        // 自动重连期间只有这一次请求在跑，等它有结果再安排下一次
        if (auto) clearSessionTimers(sid);
        else armWatchdog(sid);
        try {
          const data = await apiPost<{
            needCode?: boolean;
            embedUrl?: string;
            sessionId?: string;
          }>('/api/action', {
            action: 'connectRemote',
            deviceId: sess.deviceId || '',
            ip: sess.ip || '',
            url: '',
            name: sess.name || '',
            code: cleanCode,
            allowLegacyHost: Boolean(sess.legacyHost && cleanCode),
            quiet: auto,
          });
          // 等结果期间画面已经自己恢复，或用户关掉了标签，就不要再动它
          const cur = sessionsRef.current.find((s) => s.id === sid);
          if (!cur || (auto && !cur.reconnectingSince)) return;
          if (data.needCode) {
            clearSessionTimers(sid);
            updateSession(sid, (s) => ({
              ...s,
              videoReady: false,
              retryBusy: false,
              needCodeOnRetry: true,
              reconnectingSince: undefined,
              connectError: cleanCode
                ? '验证码校验未通过，请输入对方最新的 6 位临时验证码或永久安全密码'
                : '对方设备需要验证码授权，请输入最新临时验证码或永久安全密码重连',
            }));
            return;
          }
          if (data.embedUrl) {
            setRetryCode('');
            updateSession(sid, (s) => ({
              ...s,
              embedUrl: data.embedUrl!,
              iframeSrc: data.embedUrl!,
              videoReady: false,
              connectError: '',
              connectSlow: false,
              needCodeOnRetry: false,
              retryBusy: false,
            }));
            armFor(sid);
            return;
          }
          if (auto) {
            retryOrGiveUp(sid, '未能获取新的远程连接通道');
            return;
          }
          clearSessionTimers(sid);
          updateSession(sid, (s) => ({
            ...s,
            videoReady: false,
            retryBusy: false,
            connectError: '未能获取新的远程连接通道，请稍后重试',
          }));
        } catch (e) {
          const msg = e instanceof Error ? e.message : '重新连接失败，请确认对方设备在线并开启远程控制';
          const likelyAuthErr = isFinalReconnectError(msg);
          if (auto && !sessionsRef.current.find((s) => s.id === sid)?.reconnectingSince) return;
          if (auto && !likelyAuthErr && !(e instanceof LegacyHostError)) {
            retryOrGiveUp(sid, msg);
            return;
          }
          clearSessionTimers(sid);
          updateSession(sid, (s) => ({
            ...s,
            videoReady: false,
            retryBusy: false,
            needCodeOnRetry: likelyAuthErr || s.needCodeOnRetry,
            legacyHost: e instanceof LegacyHostError,
            reconnectingSince: undefined,
            connectError: msg,
          }));
        }
      },
      [armAutoReconnect, armWatchdog, clearSessionTimers, retryOrGiveUp, updateSession],
    );
    autoReconnectRef.current = (id) => {
      // 上一次申请到了会话但画面没出来，也算失败一次；次数用来拉长间隔
      const sess = sessionsRef.current.find((s) => s.id === id);
      if (!sess?.reconnectingSince) return;
      if (reconnectDelay(0, Date.now() - sess.reconnectingSince) === null) {
        retryOrGiveUp(id, '对方设备没有恢复画面');
        return;
      }
      void reconnectSessionFresh(id, '', true);
    };

    // Strict origin-checked postMessage bridge from remote-viewer iframes
    useEffect(() => {
      const onMessage = (e: MessageEvent) => {
        const d = e && e.data;
        if (!d || typeof d.type !== 'string') return;
        let matched: RemoteStageSession | undefined;
        for (const s of sessionsRef.current) {
          const frame = iframeRefs.current.get(s.id);
          if (frame && frame.contentWindow === e.source) {
            matched = s;
            break;
          }
        }
        if (!matched) return;
        try {
          const expectedOrigin = new URL(matched.embedUrl, location.href).origin;
          if (e.origin !== expectedOrigin) return;
        } catch {
          return;
        }

        const sid = matched.id;
        if (d.type === 'sr-toggle-hide-bar') {
          toggleHideBar();
        } else if (d.type === 'sr-bridge-error') {
          clearSessionTimers(sid);
          const rawErr = String(d.error || '无法连接到目标设备');
          const isKicked = d.kicked === true;
          const isHostError = d.hostError === true;
          const isAuthExpired =
            !isKicked &&
            !isHostError &&
            (rawErr.includes('已失效') || rawErr.includes('未授权') || rawErr.includes('已过期'));
          // Silently re-issue a fresh ticket once (auto-heals same-account sessions & host restarts!)
          if (isAuthExpired && !matched.autoRetriedAuth && (matched.deviceId || matched.ip)) {
            updateSession(sid, (s) => ({ ...s, autoRetriedAuth: true }));
            void reconnectSessionFresh(sid, '', !!matched.reconnectingSince);
            return;
          }
          // 对方还在启动，画面页报的「连不上」只是暂时的，继续等
          if (matched.reconnectingSince && !isKicked && !isHostError) {
            retryOrGiveUp(sid, rawErr);
            return;
          }
          updateSession(sid, (s) => ({
            ...s,
            videoReady: false,
            retryBusy: false,
            needCodeOnRetry: isAuthExpired,
            reconnectingSince: undefined,
            connectError: isKicked
              ? `${rawErr}。如需继续控制，请点击下方「重新连接」。`
              : isHostError
                ? rawErr
                : isAuthExpired
                ? `${rawErr}。若为同账号设备请确认对方已升级并开启免密直连；跨账号请在下方输入对方最新验证码重连。`
                : `${rawErr}。请确认对方设备在线、未休眠，且已开启「允许被远程控制」。`,
          }));
        } else if (d.type === 'sr-reconnecting') {
          // 只处理用着用着断线的情况；首次连接还没出画面时，沿用原来的等待提示
          if (!matched.videoReady || matched.reconnectingSince) return;
          updateSession(sid, (s) => ({
            ...s,
            videoReady: false,
            connectError: '',
            connectSlow: false,
            stats: null,
            reconnectingSince: Date.now(),
            reconnectTries: 0,
          }));
          armAutoReconnect(sid, RECONNECT_GRACE_MS);
        } else if (d.type === 'sr-video-ready') {
          clearSessionTimers(sid);
          updateSession(sid, (s) => ({
            ...s,
            videoReady: true,
            connectError: '',
            needCodeOnRetry: false,
            retryBusy: false,
            autoRetriedAuth: false,
            reconnectingSince: undefined,
          }));
        } else if (d.type === 'sr-remote-stats') {
          const hasLiveFrame =
            Number(d.width) > 0 && Number(d.height) > 0 && (Number(d.fps) > 0 || Number(d.mbps) > 0);
          if (hasLiveFrame && !matched.videoReady) clearSessionTimers(sid);
          updateSession(sid, (s) => ({
            ...s,
            stats: d as RemoteStreamStats,
            videoReady: hasLiveFrame ? true : s.videoReady,
            connectError: hasLiveFrame ? '' : s.connectError,
            reconnectingSince: hasLiveFrame ? undefined : s.reconnectingSince,
            audioNeedsGestureUnmute:
              typeof d.audioNeedsGestureUnmute === 'boolean'
                ? d.audioNeedsGestureUnmute
                : s.audioNeedsGestureUnmute,
          }));
        } else if (d.type === 'sr-remote-status') {
          const nextDisplays: RemoteDisplayInfo[] | undefined = Array.isArray(d.displays)
            ? d.displays.map((x: Record<string, unknown>) => ({
                id: String(x?.id || ''),
                name: String(x?.name || ''),
                width: Number(x?.width) || 0,
                height: Number(x?.height) || 0,
                pixelWidth: Number(x?.pixelWidth) || 0,
                pixelHeight: Number(x?.pixelHeight) || 0,
                origWidth: Number(x?.origWidth) || 0,
                origHeight: Number(x?.origHeight) || 0,
                refreshRate: Number(x?.refreshRate) || 0,
                isVirtual: !!x?.isVirtual,
                modes: Array.isArray(x?.modes)
                  ? (x.modes as unknown[])
                      .map((m) =>
                        Array.isArray(m)
                          ? ([Number(m[0]) || 0, Number(m[1]) || 0, Number(m[2]) || 1] as [number, number, number])
                          : null,
                      )
                      .filter((m): m is [number, number, number] => m !== null)
                  : [],
              }))
            : undefined;
          const screenRecFalse = d.screenRecording === false && !matched.videoReady;
          if (screenRecFalse) clearSessionTimers(sid);
          const nextPlatform = d.platform ? String(d.platform) : matched.platform;
          const effDisplays = nextDisplays ?? matched.displays;
          let shouldAutoRetina = false;
          let autoLogW = 1512;
          let autoLogH = 944;
          if (
            !matched.autoHiDPITried &&
            nextPlatform === 'macos' &&
            effDisplays.length === 1 &&
            !effDisplays[0].isVirtual &&
            d.screenRecording !== false
          ) {
            const ad = effDisplays[0];
            const loc = getLocalViewportNativeRes();
            const is1xHost = (Number(ad.pixelWidth) || Number(ad.width) || 0) <= (Number(ad.width) || 0) * 1.05;
            const hasNativeHiDPI = Array.isArray(ad.modes) && ad.modes.some((m) => Number(m[2]) >= 2);
            if (loc.dpr >= 1.5 && is1xHost && !hasNativeHiDPI) {
              shouldAutoRetina = true;
              autoLogW = Math.min(1920, Math.max(1280, Math.round(loc.w / loc.dpr / 2) * 2));
              autoLogH = Math.min(1200, Math.max(800, Math.round(loc.h / loc.dpr / 2) * 2));
            }
          }
          updateSession(sid, (s) => {
            const displays = nextDisplays ?? s.displays;
            const activeDisplayId = d.activeDisplayId ? String(d.activeDisplayId) : s.activeDisplayId;
            const platform = d.platform ? String(d.platform) : s.platform;
            let nextFps = s.prefs.fps;
            if (!s.fpsUserChosen && displays.length) {
              const ad = displays.find((x) => x.id === activeDisplayId) || displays[0];
              if (ad && ad.refreshRate) {
                const hz = Math.round(ad.refreshRate);
                nextFps = hz >= 140 ? 144 : hz >= 120 ? 120 : hz >= 90 ? 90 : hz >= 60 ? 60 : 30;
              }
            }
            const nextErr = screenRecFalse
              ? '对方 Mac 未授予「屏幕录制」权限（热更新后原授权可能失效，请在对方「系统设置 → 隐私与安全性 → 屏幕与系统录音」中删除旧项后重新添加「灵域」并重启应用）。'
              : d.screenRecording === true && s.connectError.includes('屏幕录制')
                ? ''
                : s.connectError;
            return {
              ...s,
              displays,
              activeDisplayId,
              platform,
              autoHiDPITried: s.autoHiDPITried || shouldAutoRetina,
              accessibility: typeof d.accessibility === 'boolean' ? d.accessibility : s.accessibility,
              screenRecording: typeof d.screenRecording === 'boolean' ? d.screenRecording : s.screenRecording,
              connectError: nextErr,
              codec: d.codec ? String(d.codec) : s.codec,
              activeCodec: d.activeCodec ? String(d.activeCodec) : s.activeCodec,
              h265Supported: typeof d.h265Supported === 'boolean' ? d.h265Supported : s.h265Supported,
              hostMuted: typeof d.hostMuted === 'boolean' ? d.hostMuted : s.hostMuted,
              viewMode: d.viewMode === 'actual' || d.viewMode === 'fit' ? d.viewMode : s.viewMode,
              audio: typeof d.audio === 'boolean' ? d.audio : s.audio,
              audioNeedsGestureUnmute:
                typeof d.audioNeedsGestureUnmute === 'boolean'
                  ? d.audioNeedsGestureUnmute
                  : s.audioNeedsGestureUnmute,
              remoteCursor: typeof d.remoteCursor === 'boolean' ? d.remoteCursor : s.remoteCursor,
              prefs: nextFps !== s.prefs.fps ? { ...s.prefs, fps: nextFps } : s.prefs,
            };
          });
          if (shouldAutoRetina) {
            window.setTimeout(() => {
              frameCmd(
                'sr-create-virtual-display',
                { width: autoLogW, height: autoLogH, refreshHz: 60, hiDPI: true, mirror: true, auto: true },
                sid,
              );
            }, 350);
          }
        } else if (d.type === 'sr-toast' && d.msg) {
          onToast(String(d.msg), !!d.isErr);
        } else if (d.type === 'sr-remote-clipboard' && typeof d.text === 'string' && d.text) {
          apiPost('/api/action', { action: 'setLocalClipboard', text: d.text }).catch(() => {
            try {
              navigator.clipboard?.writeText(d.text).catch(() => {});
            } catch {
              // ignore
            }
          });
        } else if (d.type === 'sr-request-local-clipboard') {
          const reqId = Number(d.reqId);
          apiPost<{ ok?: boolean; text?: string }>('/api/action', { action: 'getLocalClipboard' })
            .then((res) => {
              frameCmd('sr-local-clipboard-reply', { reqId, ok: true, text: res?.text || '' }, sid);
            })
            .catch(() => {
              frameCmd('sr-local-clipboard-reply', { reqId, ok: false, text: '' }, sid);
            });
        } else if (d.type === 'sr-host-op-result') {
          if (!d.ok) {
            if (d.op === 'mute' || d.op === 'unmute') {
              updateSession(sid, (s) => ({ ...s, hostMuted: d.op === 'unmute' }));
            }
            onToast(String(d.error || '被控端指令执行失败'), true);
          }
        } else if (d.type === 'sr-file-list-result') {
          if (sid !== activeIdRef.current) return;
          if (filesLoadTimerRef.current) {
            window.clearTimeout(filesLoadTimerRef.current);
            filesLoadTimerRef.current = null;
          }
          setFilesLoading(false);
          if (d.ok) {
            setFilesErr('');
            setFilesDir(String(d.dir || 'desktop'));
            setFilesDirLabel(String(d.dirLabel || '目录'));
            setFilesParent(String(d.parent || ''));
            setFilesEntries(Array.isArray(d.entries) ? (d.entries as RemoteFileEntry[]) : []);
          } else {
            setFilesErr(String(d.error || '获取远端文件列表失败'));
          }
        } else if (d.type === 'sr-file-upload-ack') {
          if (uploadAckTimerRef.current) {
            window.clearTimeout(uploadAckTimerRef.current);
            uploadAckTimerRef.current = null;
          }
        } else if (d.type === 'sr-file-upload-progress') {
          if (sid !== activeIdRef.current) return;
          if (uploadAckTimerRef.current) {
            window.clearTimeout(uploadAckTimerRef.current);
            uploadAckTimerRef.current = null;
          }
          setUploadStatus({
            name: String(d.name || '文件'),
            pct: Number(d.pct) || 0,
            index: typeof d.index === 'number' ? d.index : undefined,
            total: typeof d.total === 'number' ? d.total : undefined,
          });
        } else if (d.type === 'sr-file-uploaded') {
          if (uploadAckTimerRef.current) {
            window.clearTimeout(uploadAckTimerRef.current);
            uploadAckTimerRef.current = null;
          }
          if (sid === activeIdRef.current) {
            setUploadStatus(null);
          }
          if (d.ok) {
            onToast(String(d.msg || '文件已发送至对方设备'));
            if (sid === activeIdRef.current) {
              frameCmd('sr-file-list', { dir: filesDirRef.current || 'desktop' }, sid);
            }
          } else {
            onToast(String(d.error || '文件上传失败'), !d.aborted);
          }
        } else if (d.type === 'sr-mode-applied') {
          if (!d.ok && d.error) onToast(String(d.error), true);
          else if (d.ok) onToast(String(d.msg || '显示配置已生效'));
        }
      };

      window.addEventListener('message', onMessage);
      return () => window.removeEventListener('message', onMessage);
    }, [
      armAutoReconnect,
      clearSessionTimers,
      frameCmd,
      onToast,
      reconnectSessionFresh,
      retryOrGiveUp,
      toggleHideBar,
      updateSession,
    ]);

    // Global remote desktop hotkeys (Ctrl+Alt+Arrow, Ctrl+Alt+G, Esc for menu/files)
    useEffect(() => {
      const onKeyDown = (e: KeyboardEvent) => {
        const active = isRemoteWindowMode || openRef.current;
        if (e.ctrlKey && e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && active) {
          e.preventDefault();
          frameCmd('sr-step-display', { delta: e.key === 'ArrowRight' ? 1 : -1 });
          return;
        }
        if (e.ctrlKey && e.altKey && (e.key === 'g' || e.key === 'G') && active) {
          e.preventDefault();
          toggleHideBar();
          return;
        }
        if (e.key === 'Escape') {
          if (filesOpen) closeFilesModal();
          else if (ctrlOpen) closeCtrlMenu();
        }
      };
      document.addEventListener('keydown', onKeyDown);
      return () => document.removeEventListener('keydown', onKeyDown);
    }, [closeCtrlMenu, closeFilesModal, ctrlOpen, filesOpen, frameCmd, toggleHideBar]);

    const activeSess = sessions.find((s) => s.id === activeId) || null;

    function minimizeStage(targetTab?: PanelTab) {
      closeCtrlMenu();
      if (isRemoteWindowMode) {
        apiPost('/api/action', { action: 'showMain' }).catch(() => {});
        return;
      }
      onOpenChange(false);
      apiPost('/api/action', { action: 'windowMode', mode: 'exitRemote' }).catch(() => {});
      if (targetTab) onSelectTab(targetTab);
    }

    function retryActive() {
      if (!activeSess || activeSess.retryBusy) return;
      void reconnectSessionFresh(activeSess.id, activeSess.needCodeOnRetry ? retryCode : '');
    }

    function toggleFullscreen() {
      apiPost('/api/action', {
        action: 'windowMode',
        mode: isRemoteWindowMode ? 'remoteFullscreen' : 'toggleFullscreen',
      }).catch(() => {
        const el = document.getElementById('remoteStageOverlay');
        if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
        else if (el?.requestFullscreen) el.requestFullscreen().catch(() => {});
      });
    }

    function sendStreamPrefs(nextPrefs: RemoteSessionPrefs) {
      const mbps =
        nextPrefs.qualityMode === 'custom'
          ? nextPrefs.customMbps
          : nextPrefs.preset === 'auto'
            ? null
            : Number(nextPrefs.preset);
      frameCmd('sr-set-stream', { fps: nextPrefs.fps, maxBitrateMbps: mbps });
    }

    function toggleSound() {
      if (!activeSess) return;
      const nextAudio = activeSess.audio === false;
      updateSession(activeSess.id, (s) => ({ ...s, audio: nextAudio }));
      frameCmd('sr-toggle-sound', { enabled: nextAudio });
    }

    function armFilesLoadWatchdog() {
      if (filesLoadTimerRef.current) window.clearTimeout(filesLoadTimerRef.current);
      filesLoadTimerRef.current = window.setTimeout(() => {
        filesLoadTimerRef.current = null;
        setFilesLoading(false);
        setFilesErr('读取远端目录超时，请确认对方连接正常后点击刷新重试');
      }, 10000);
    }

    function openRemoteFilesModal(targetDir = 'desktop') {
      if (!activeSess || !activeSess.videoReady || activeSess.connectError) {
        onToast('请等待远程桌面连接就绪后再打开文件传输', true);
        return;
      }
      closeCtrlMenu();
      setFilesOpen(true);
      setFilesLoading(true);
      setFilesErr('');
      armFilesLoadWatchdog();
      if (!frameCmd('sr-file-list', { dir: targetDir })) {
        setFilesLoading(false);
        setFilesErr('远端文件通道尚未就绪，请稍后重试');
      }
    }

    function loadRemoteDir(targetDir: string) {
      setFilesLoading(true);
      setFilesErr('');
      armFilesLoadWatchdog();
      if (!frameCmd('sr-file-list', { dir: targetDir })) {
        setFilesLoading(false);
        setFilesErr('远端文件通道未连接');
      }
    }

    function sendFilesToActiveDir(files: File[], targetDir: string) {
      if (!files.length) return;
      if (!activeSess || !activeSess.videoReady || activeSess.connectError) {
        onToast('远程桌面未连接，无法上传文件', true);
        return;
      }
      const ok = frameCmd('sr-file-upload-files', { dir: targetDir || 'desktop', files });
      if (!ok) {
        onToast('文件传输通道投递失败，请将文件直接拖入远程桌面画面尝试', true);
        return;
      }
      if (uploadAckTimerRef.current) window.clearTimeout(uploadAckTimerRef.current);
      uploadAckTimerRef.current = window.setTimeout(() => {
        uploadAckTimerRef.current = null;
        onToast('远端未响应文件上传，请确认连接正常或直接拖入远程画面', true);
      }, 1800);
    }

    function applyDisplayMode(displayId: string, width: number, height: number, hiDPI: boolean, restore: boolean) {
      const disp = activeSess?.displays.find((d) => d.id === displayId);
      frameCmd('sr-set-mode', {
        displayId,
        width,
        height,
        refreshHz: disp?.refreshRate || 0,
        hiDPI,
        restore,
      });
      onToast(restore ? '正在恢复原始分辨率…' : `正在切换分辨率至 ${width}×${height}…`);
    }

    function followLocalBestMode() {
      if (!activeSess) return;
      const loc = getLocalViewportNativeRes();
      const cur =
        activeSess.displays.find((d) => d.id === activeSess.activeDisplayId) || activeSess.displays[0];
      if (!cur || !Array.isArray(cur.modes) || cur.modes.length === 0) {
        onToast('正在读取对方支持的分辨率列表，请稍后重试', true);
        frameCmd('sr-get-status');
        return;
      }
      const wantHi = activeSess.platform === 'macos' && loc.dpr >= 1.5;
      const hasNativeHiDPI = cur.modes.some((m) => Number(m[2]) >= 2);
      if (wantHi && !hasNativeHiDPI && !cur.isVirtual) {
        const logW = Math.min(1920, Math.max(1280, Math.round(loc.w / loc.dpr / 2) * 2));
        const logH = Math.min(1200, Math.max(800, Math.round(loc.h / loc.dpr / 2) * 2));
        frameCmd('sr-create-virtual-display', {
          width: logW,
          height: logH,
          refreshHz: 60,
          hiDPI: true,
          mirror: true,
        });
        onToast(`正在开启 Retina 2x 超级屏（${logW}×${logH} @ 2x）…`);
        return;
      }
      const targetW = activeSess.platform === 'macos' ? Math.round(loc.w / loc.dpr) : loc.w;
      const targetH = activeSess.platform === 'macos' ? Math.round(loc.h / loc.dpr) : loc.h;
      let best = cur.modes[0];
      let bestScore = Number.POSITIVE_INFINITY;
      for (const m of cur.modes) {
        const mw = Number(m[0]) || 0;
        const mh = Number(m[1]) || 0;
        const mHi = Number(m[2]) >= 2;
        if (mw <= 0 || mh <= 0) continue;
        const score = Math.abs(mw - targetW) + Math.abs(mh - targetH) + (mHi === wantHi ? 0 : 120);
        if (score < bestScore) {
          bestScore = score;
          best = m;
        }
      }
      applyDisplayMode(cur.id, best[0], best[1], Number(best[2]) >= 2, false);
    }

    function restoreHostNativeRes() {
      if (!activeSess) return;
      const cur =
        activeSess.displays.find((d) => d.id === activeSess.activeDisplayId) || activeSess.displays[0];
      if (!cur) return;
      applyDisplayMode(cur.id, 0, 0, false, true);
    }

    async function manualPushClipboard() {
      try {
        let txt = '';
        try {
          const res = await apiPost<{ ok?: boolean; text?: string }>('/api/action', {
            action: 'getLocalClipboard',
          });
          txt = res?.text || '';
        } catch {
          if (!navigator.clipboard?.readText) {
            onToast('当前环境不支持读取本机剪贴板，请直接在远端按粘贴快捷键', true);
            return;
          }
          txt = await navigator.clipboard.readText();
        }
        if (!txt) {
          onToast('本机剪贴板当前为空');
          return;
        }
        frameCmd('sr-clipboard-sync', { text: txt });
        onToast('已同步本机剪贴板到远端');
      } catch {
        onToast('读取本机剪贴板被系统拦截，请直接点击远端画面后按粘贴快捷键', true);
      }
    }

    function openSubMenu(key: RcSubKey, anchor?: HTMLElement | null) {
      setRcSub(key);
      setRcSub2('');
      if (key && anchor) {
        const stageH = (stageBodyRef.current?.clientHeight || window.innerHeight || 720) - 24;
        const rawTop = Math.max(0, anchor.offsetTop - 4);
        setSubTop(Math.max(0, Math.min(rawTop, Math.max(0, stageH - 260))));
      }
    }

    function openSub2Menu(key: RcSub2Key, anchor?: HTMLElement | null) {
      setRcSub2(key);
      if (key && anchor) {
        const sp = subPanelRef.current;
        const stageH = (stageBodyRef.current?.clientHeight || window.innerHeight || 720) - 24;
        const rawTop = Math.max(0, subTop + (anchor.offsetTop - (sp?.scrollTop || 0)) - 4);
        setSub2Top(Math.max(0, Math.min(rawTop, Math.max(0, stageH - 220))));
      }
    }

    const disps = activeSess?.displays || [];
    const dispIdx = Math.max(
      0,
      disps.findIndex((d) => d.id === activeSess?.activeDisplayId),
    );
    const curDisp = disps[dispIdx] || disps[0] || null;
    const dispLabel = curDisp?.isVirtual ? '超级屏' : `显示屏 ${dispIdx + 1}`;
    const locRes = getLocalViewportNativeRes();
    const curW = curDisp ? Number(curDisp.pixelWidth) || Number(curDisp.width) || 0 : 0;
    const curH = curDisp ? Number(curDisp.pixelHeight) || Number(curDisp.height) || 0 : 0;
    const hasVirtualDisp = disps.some((d) => d.isVirtual);
    const idealRetinaLogW = Math.min(1920, Math.max(1280, Math.round(locRes.w / Math.max(1, locRes.dpr) / 2) * 2));
    const idealRetinaLogH = Math.min(1200, Math.max(800, Math.round(locRes.h / Math.max(1, locRes.dpr) / 2) * 2));
    const isMatched =
      curW > 0 &&
      Math.abs(curW - locRes.w) <= 64 &&
      Math.abs(curH - locRes.h) <= Math.round(64 * locRes.dpr);
    const maxHz = curDisp?.refreshRate ? Math.round(curDisp.refreshRate) : 120;
    const fpsChoices = maxHz >= 140 ? [144, 90, 60, 30] : [120, 90, 60, 30];

    const permBlocked = !!(activeSess && activeSess.platform === 'macos' && activeSess.accessibility === false);
    const muted = !!(activeSess && activeSess.audio === false);
    const audioBlockedByPolicy = !!(activeSess && activeSess.audio !== false && activeSess.audioNeedsGestureUnmute);
    const fileTransferReady = !!(activeSess && activeSess.videoReady && !activeSess.connectError);
    const showMask = !!(activeSess && !activeSess.videoReady);
    const stats = activeSess?.stats || null;
    const rttText =
      stats && typeof stats.rtt === 'number' && stats.rtt >= 0
        ? `· ${stats.rtt}ms`
        : stats && (stats.width || 0) > 0
          ? `· ${stats.width}×${stats.height}`
          : '';

    const overlayCls = [
      'remote-stage-overlay',
      open || isRemoteWindowMode ? 'open' : '',
      activeSess?.hideTopBar ? 'hide-bar' : '',
      barPeek ? 'bar-peek' : '',
    ]
      .filter(Boolean)
      .join(' ');

    const chk = (on: boolean) => <span className="rc-chk">{on ? '✓' : ''}</span>;

    return (
      <div className={overlayCls} id="remoteStageOverlay">
        <div className="remote-stage-bar" data-drag="1">
          <div className="remote-bar-left" data-nodrag="1">
            <button
              className="remote-bar-btn"
              type="button"
              onClick={() => minimizeStage()}
              data-tip="切换到 灵域 主窗口（远程桌面保持独立运行不断开）"
            >
              ← 主界面
            </button>
            <div className="remote-tabs" id="remoteTabsBar">
              {sessions.map((s) => {
                const active = s.id === activeId;
                return (
                  <div
                    key={s.id}
                    className={`remote-tab ${active ? 'active' : ''}`}
                    onClick={() => switchTab(s.id, false)}
                  >
                    <span className="remote-tab-dot" />
                    <span className="remote-tab-label">{s.name}</span>
                    <button
                      className="remote-tab-x"
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        closeTab(s.id);
                      }}
                      data-tip="断开此设备"
                    >
                      &times;
                    </button>
                  </div>
                );
              })}
            </div>
            <button
              className="remote-tab-add"
              type="button"
              onClick={() => minimizeStage('remote')}
              data-tip="切回设备列表再连一台设备（同窗口多 Tab 切换）"
            >
              +
            </button>
            {activeSess && (
              <span
                className="remote-signal-pill"
                id="remoteSignalPill"
                data-tip="实时连接时长与延迟（分辨率/画质/帧率全自动优化中）"
              >
                <span className="remote-sig-bars">
                  <i />
                  <i />
                  <i />
                </span>
                <span id="remoteTimerText">{fmtElapsed(nowMs - (activeSess.startedAt || nowMs))}</span>
                <span id="remoteRttText">{rttText}</span>
              </span>
            )}
          </div>
          <div className="remote-bar-right" data-nodrag="1">
            <button
              className="remote-icon-btn"
              type="button"
              id="btnTopFiles"
              disabled={!fileTransferReady}
              onClick={() => openRemoteFilesModal('desktop')}
              data-tip={
                fileTransferReady
                  ? '双向文件传输（也支持直接拖拽本地文件到画面上传到对方桌面）'
                  : '等待远程连接就绪后可用'
              }
              aria-label="文件传输"
            >
              <svg
                viewBox="0 0 24 24"
                width="15"
                height="15"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
              </svg>
            </button>
            <button
              className={`remote-icon-btn ${muted ? 'muted' : ''}`}
              type="button"
              id="btnTopSound"
              onClick={toggleSound}
              data-tip={audioBlockedByPolicy ? '远端声音待解锁（点击画面或此按钮开启声音）' : '远端声音开关'}
              aria-label="声音"
            >
              {muted ? (
                <svg
                  viewBox="0 0 24 24"
                  width="15"
                  height="15"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                  <line x1="23" y1="9" x2="17" y2="15" />
                  <line x1="17" y1="9" x2="23" y2="15" />
                </svg>
              ) : (
                <svg
                  viewBox="0 0 24 24"
                  width="15"
                  height="15"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                  <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
                  <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
                </svg>
              )}
            </button>
            <button
              className={`remote-bar-btn ${ctrlOpen ? 'active' : ''}`}
              type="button"
              id="btnRemoteCtrlCenter"
              onClick={() => {
                if (ctrlOpen) {
                  closeCtrlMenu();
                } else {
                  setRcSub('');
                  setRcSub2('');
                  setCtrlOpen(true);
                  frameCmd('sr-get-status');
                }
              }}
            >
              <svg
                viewBox="0 0 24 24"
                width="13"
                height="13"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
              >
                <line x1="4" y1="7" x2="20" y2="7" />
                <circle cx="9" cy="7" r="2" />
                <line x1="4" y1="17" x2="20" y2="17" />
                <circle cx="15" cy="17" r="2" />
              </svg>
              <span>控制中心</span>
            </button>
          </div>
        </div>

        <div className={`remote-perm-banner ${permBlocked ? '' : 'hidden'}`} id="remotePermBanner">
          <span>
            ⚠ 对方 Mac 尚未授权「辅助功能」，当前仅可观看画面、无法操作鼠标键盘 — 请在对方「系统设置 → 隐私与安全性 → 辅助功能」勾选「灵域」
          </span>
          <button
            className="btn btn-sm"
            type="button"
            onClick={() => {
              frameCmd('sr-get-status');
              onToast('正在重新检测对方控制权限…');
            }}
          >
            重新检测
          </button>
        </div>

        <div
          className="remote-bar-hover-zone"
          onMouseEnter={() => {
            if (barPeekTimerRef.current) window.clearTimeout(barPeekTimerRef.current);
            setBarPeek(true);
          }}
          onMouseLeave={() => {
            barPeekTimerRef.current = window.setTimeout(() => setBarPeek(false), 600);
          }}
        />

        <div className="remote-stage-body" ref={stageBodyRef}>
          {/* Persistent keyed iframes — never unmounted while switching tabs */}
          <div className="remote-stage-frames" id="remoteStageFrames">
            {sessions.map((s) => (
              <iframe
                key={s.id}
                ref={(el) => {
                  if (el) iframeRefs.current.set(s.id, el);
                  else iframeRefs.current.delete(s.id);
                }}
                className={`remote-stage-frame ${s.id === activeId ? 'active' : ''}`}
                allow="clipboard-read; clipboard-write; fullscreen; autoplay"
                src={s.iframeSrc}
                title={`远程桌面 · ${s.name}`}
              />
            ))}
          </div>

          {/* Corner Translucent Network Stats HUD */}
          {activeSess && activeSess.showNetHud && (
            <div className="remote-net-hud" id="remoteNetHud">
              <div>{fmtElapsed(nowMs - (activeSess.startedAt || nowMs))}</div>
              <div>{stats?.netType || 'P2P 直连'}</div>
              <div>
                {(stats?.codec || activeSess.activeCodec || 'h264').toUpperCase() === 'H265'
                  ? 'H.265 硬编'
                  : (stats?.codec || activeSess.activeCodec || 'h264').toUpperCase() === 'H264'
                    ? 'H.264 硬编'
                    : 'JPEG'}
              </div>
              <div>{`${stats?.fps || 0} fps`}</div>
              <div>{`${(stats?.mbps || 0) > 0 ? (stats?.mbps || 0).toFixed(1) : '0.0'} Mbps`}</div>
              <div>{`${typeof stats?.rtt === 'number' && stats.rtt >= 0 ? stats.rtt : '--'} ms`}</div>
              <div>
                {(stats?.frameMs || 0) > 0 ? `${(stats?.frameMs || 0).toFixed(1)} ms frm.` : '0.0 ms frm.'}
              </div>
              <div>{`${(stats?.lossPct || 0).toFixed(1)}% loss`}</div>
              <div>
                {(stats?.width || 0) > 0 && (stats?.height || 0) > 0
                  ? `${stats?.width}×${stats?.height}`
                  : 'auto'}
              </div>
              <div>{activeSess.audio === false ? '音频静音' : 'Opus 48kHz'}</div>
            </div>
          )}

          {/* Frosted Glass Connecting Loader / Error Diagnosis */}
          <div className={`remote-loading-mask ${showMask ? 'show' : ''}`} id="remoteLoadingMask">
            <div className="remote-loading-card" style={{ maxWidth: 380, textAlign: 'center' }}>
              {!activeSess?.connectError && <div className="remote-loading-ring" id="remoteLoadingRing" />}
              <div className="remote-loading-title" id="remoteLoadingTitle">
                {activeSess?.connectError
                  ? '远程连接失败'
                  : activeSess?.reconnectingSince
                    ? '正在重新连接'
                    : '正在传输画面'}
              </div>
              <div className="remote-loading-sub" id="remoteLoadingSub" style={{ lineHeight: 1.5 }}>
                {activeSess?.connectError
                  ? activeSess.connectError
                  : activeSess?.reconnectingSince
                    ? `对方电脑可能正在更新重启，或网络暂时中断。恢复后会自动接回，不用操作（已等待 ${Math.max(
                        0,
                        Math.round((nowMs - activeSess.reconnectingSince) / 1000),
                      )} 秒）`
                    : `${activeSess?.name || '远程设备'}${
                      activeSess?.connectSlow
                        ? ' · 通道协商较慢，正在等待对方主机响应…'
                        : ' · 正在建立加密直连通道…'
                    }`}
              </div>
              {activeSess?.connectError && activeSess?.needCodeOnRetry && (
                <div style={{ width: '100%', marginTop: 8 }}>
                  <input
                    className="field-input mono"
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="输入对方最新 6 位临时码或永久密码"
                    value={retryCode}
                    onChange={(e) => setRetryCode(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') retryActive();
                    }}
                    style={{ textAlign: 'center', letterSpacing: '0.08em' }}
                  />
                </div>
              )}
              {activeSess?.connectError && (
                <div id="remoteLoadingActions" style={{ display: 'flex', gap: 8, marginTop: 8, justifyContent: 'center' }}>
                  <button
                    className="btn btn-sm btn-primary"
                    type="button"
                    disabled={!!activeSess.retryBusy}
                    onClick={retryActive}
                  >
                    {activeSess.retryBusy
                      ? '正在重连…'
                      : activeSess.needCodeOnRetry
                        ? activeSess.legacyHost ? '仍要发送验证码并重连' : '验证并重连'
                        : '重新连接'}
                  </button>
                  <button
                    className="btn btn-sm"
                    type="button"
                    onClick={() => activeSess && closeTab(activeSess.id)}
                  >
                    关闭标签
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Bidirectional Remote File Transfer Modal */}
          {filesOpen && activeSess && (
            <div
              className="modal-backdrop open"
              id="remoteFilesModal"
              onClick={(e) => {
                if (e.target === e.currentTarget) closeFilesModal();
              }}
              onDragOver={(e) => {
                if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'copy';
                }
              }}
              onDrop={(e) => {
                if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) {
                  e.preventDefault();
                  const files = e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
                  if (files.length > 0) {
                    sendFilesToActiveDir(files, filesDir || 'desktop');
                  }
                }
              }}
            >
              <div className="modal" style={{ maxWidth: 560, width: '92vw' }}>
                <div className="modal-head">
                  <div className="modal-head-left">
                    <div className="modal-icon">
                      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                      </svg>
                    </div>
                    <div>
                      <div className="modal-title">{`文件传输 · ${activeSess.name}`}</div>
                      <div className="modal-sub">支持双向传文件，也可直接拖拽文件到此窗口或远程画面上传</div>
                    </div>
                  </div>
                  <button className="modal-close" type="button" onClick={closeFilesModal} aria-label="关闭">
                    &times;
                  </button>
                </div>

                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', marginBottom: 10 }}>
                  <button className="btn btn-sm" type="button" onClick={() => loadRemoteDir('desktop')}>
                    桌面
                  </button>
                  <button className="btn btn-sm" type="button" onClick={() => loadRemoteDir('downloads')}>
                    下载
                  </button>
                  <button className="btn btn-sm" type="button" onClick={() => loadRemoteDir('home')}>
                    主目录
                  </button>
                  {filesParent && (
                    <button className="btn btn-sm" type="button" onClick={() => loadRemoteDir(filesParent)}>
                      ↑ 上级目录
                    </button>
                  )}
                  <button className="btn btn-sm" type="button" onClick={() => loadRemoteDir(filesDir || 'desktop')}>
                    刷新
                  </button>
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    style={{ display: 'none' }}
                    onChange={(e) => {
                      const files = e.target.files ? Array.from(e.target.files) : [];
                      if (files.length > 0) {
                        sendFilesToActiveDir(files, filesDir || 'desktop');
                      }
                      e.target.value = '';
                    }}
                  />
                  <button
                    className="btn btn-sm btn-primary"
                    type="button"
                    disabled={!fileTransferReady}
                    style={{ marginLeft: 'auto' }}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    上传文件到此目录
                  </button>
                </div>

                <div
                  className="mono"
                  style={{
                    fontSize: 11.5,
                    color: 'var(--muted)',
                    marginBottom: 8,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {`当前位置（${filesDirLabel}）：${filesDir}`}
                </div>

                {uploadStatus && (
                  <div style={{ marginBottom: 10 }}>
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 8,
                        fontSize: 12,
                        marginBottom: 4,
                      }}
                    >
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {`正在上传${
                          uploadStatus.total && uploadStatus.total > 1
                            ? ` (${uploadStatus.index || 1}/${uploadStatus.total})`
                            : ''
                        }：${uploadStatus.name}`}
                      </span>
                      <span style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                        <span>{`${uploadStatus.pct}%`}</span>
                        <button
                          className="btn btn-sm"
                          type="button"
                          onClick={() => frameCmd('sr-file-upload-cancel')}
                        >
                          取消
                        </button>
                      </span>
                    </div>
                    <div style={{ height: 5, borderRadius: 99, background: 'var(--line)', overflow: 'hidden' }}>
                      <div
                        style={{
                          height: '100%',
                          width: `${Math.min(100, Math.max(0, uploadStatus.pct))}%`,
                          background: '#0EA5E9',
                          transition: 'width 0.12s linear',
                        }}
                      />
                    </div>
                  </div>
                )}

                <div
                  style={{
                    maxHeight: 320,
                    overflowY: 'auto',
                    border: '1px solid var(--line)',
                    borderRadius: 10,
                    background: 'var(--bg-soft, transparent)',
                  }}
                >
                  {filesLoading ? (
                    <div style={{ padding: 24, textAlign: 'center', fontSize: 12.5, color: 'var(--muted)' }}>
                      正在读取远端目录…
                    </div>
                  ) : filesErr ? (
                    <div style={{ padding: 20, textAlign: 'center', fontSize: 12.5, color: 'var(--danger, #ef4444)' }}>
                      {filesErr}
                    </div>
                  ) : filesEntries.length === 0 ? (
                    <div style={{ padding: 24, textAlign: 'center', fontSize: 12.5, color: 'var(--muted)' }}>
                      当前目录为空，可点击右上角按钮或直接拖文件到远程桌面上传
                    </div>
                  ) : (
                    filesEntries.map((ent) => (
                      <div
                        key={ent.path}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 10,
                          padding: '8px 12px',
                          borderBottom: '1px solid var(--line)',
                          fontSize: 12.5,
                        }}
                      >
                        <span style={{ opacity: 0.78 }}>{ent.isDir ? '📁' : '📄'}</span>
                        <span
                          style={{
                            flex: 1,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            cursor: ent.isDir ? 'pointer' : 'default',
                            fontWeight: ent.isDir ? 500 : 400,
                          }}
                          onClick={() => {
                            if (ent.isDir) loadRemoteDir(ent.path);
                          }}
                        >
                          {ent.name}
                        </span>
                        <span className="mono" style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                          {ent.isDir ? '文件夹' : fmtFileBytes(ent.size)}
                        </span>
                        {ent.isDir ? (
                          <button className="btn btn-sm" type="button" onClick={() => loadRemoteDir(ent.path)}>
                            打开
                          </button>
                        ) : (
                          <button
                            className="btn btn-sm"
                            type="button"
                            onClick={() => {
                              if (!frameCmd('sr-file-download', { path: ent.path, name: ent.name })) {
                                onToast('远端下载通道未连接', true);
                              }
                            }}
                          >
                            下载
                          </button>
                        )}
                      </div>
                    ))
                  )}
                </div>

                <div className="modal-foot">
                  <button className="btn" type="button" onClick={closeFilesModal}>
                    关闭
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Lightweight Left-Cascading Control Center Menu */}
          <div
            className={`rc-menu-backdrop ${ctrlOpen ? 'open' : ''}`}
            id="remoteCtrlBackdrop"
            onClick={(e) => {
              if (e.target === e.currentTarget) closeCtrlMenu();
            }}
          >
            {ctrlOpen && activeSess && (
              <div className="rc-menu-anchor">
                <div className="rc-panel" id="rcMainPanel">
                  <button
                    className={`rc-item ${rcSub === 'display' ? 'hovered' : ''}`}
                    type="button"
                    onMouseEnter={(e) => openSubMenu('display', e.currentTarget)}
                    onClick={(e) => openSubMenu('display', e.currentTarget)}
                  >
                    <span className="rc-left">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <rect x="2" y="3" width="20" height="14" rx="2" />
                        <line x1="8" y1="21" x2="16" y2="21" />
                        <line x1="12" y1="17" x2="12" y2="21" />
                      </svg>
                      <span>{dispLabel}</span>
                    </span>
                    <span className="rc-right">›</span>
                  </button>

                  {disps.length > 1 && (
                    <button
                      className="rc-item"
                      type="button"
                      onMouseEnter={() => openSubMenu('')}
                      onClick={() => {
                        closeCtrlMenu();
                        frameCmd('sr-step-display', { delta: 1 });
                      }}
                    >
                      <span className="rc-left">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                          <polyline points="17 1 21 5 17 9" />
                          <path d="M3 11V9a4 4 0 0 1 4-4h14" />
                          <polyline points="7 23 3 19 7 15" />
                          <path d="M21 13v2a4 4 0 0 1-4 4H3" />
                        </svg>
                        <span>切换下一个屏幕</span>
                      </span>
                      <span className="rc-right">⌃⌥→</span>
                    </button>
                  )}

                  <div className="rc-sep" />

                  <button
                    className={`rc-item ${rcSub === 'quality' ? 'hovered' : ''}`}
                    type="button"
                    onMouseEnter={(e) => openSubMenu('quality', e.currentTarget)}
                    onClick={(e) => openSubMenu('quality', e.currentTarget)}
                  >
                    <span className="rc-left">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <rect x="2" y="4" width="20" height="16" rx="2" />
                        <path d="M10 9l5 3-5 3V9z" />
                      </svg>
                      <span>画质</span>
                    </span>
                    <span className="rc-right">›</span>
                  </button>

                  <button
                    className={`rc-item ${rcSub === 'window' ? 'hovered' : ''}`}
                    type="button"
                    onMouseEnter={(e) => openSubMenu('window', e.currentTarget)}
                    onClick={(e) => openSubMenu('window', e.currentTarget)}
                  >
                    <span className="rc-left">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <rect x="3" y="3" width="18" height="18" rx="2" />
                        <path d="M3 9h18" />
                      </svg>
                      <span>窗口</span>
                    </span>
                    <span className="rc-right">›</span>
                  </button>

                  <button
                    className={`rc-item ${rcSub === 'sound' ? 'hovered' : ''}`}
                    type="button"
                    onMouseEnter={(e) => openSubMenu('sound', e.currentTarget)}
                    onClick={(e) => openSubMenu('sound', e.currentTarget)}
                  >
                    <span className="rc-left">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                        <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
                      </svg>
                      <span>声音</span>
                    </span>
                    <span className="rc-right">›</span>
                  </button>

                  <button
                    className="rc-item"
                    type="button"
                    onMouseEnter={() => openSubMenu('')}
                    onClick={() => openRemoteFilesModal('desktop')}
                  >
                    <span className="rc-left">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                      </svg>
                      <span>双向文件传输</span>
                    </span>
                  </button>

                  <button
                    className={`rc-item ${rcSub === 'keys' ? 'hovered' : ''}`}
                    type="button"
                    onMouseEnter={(e) => openSubMenu('keys', e.currentTarget)}
                    onClick={(e) => openSubMenu('keys', e.currentTarget)}
                  >
                    <span className="rc-left">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <rect x="2" y="4" width="20" height="16" rx="2" />
                        <path d="M6 8h.01M10 8h.01M14 8h.01M18 8h.01M8 12h.01M12 12h.01M16 12h.01M7 16h10" />
                      </svg>
                      <span>快捷组合键</span>
                    </span>
                    <span className="rc-right">›</span>
                  </button>

                  <button
                    className={`rc-item ${rcSub === 'security' ? 'hovered' : ''}`}
                    type="button"
                    onMouseEnter={(e) => openSubMenu('security', e.currentTarget)}
                    onClick={(e) => openSubMenu('security', e.currentTarget)}
                  >
                    <span className="rc-left">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                      </svg>
                      <span>安全</span>
                    </span>
                    <span className="rc-right">›</span>
                  </button>

                  <button
                    className={`rc-item ${rcSub === 'more' ? 'hovered' : ''}`}
                    type="button"
                    onMouseEnter={(e) => openSubMenu('more', e.currentTarget)}
                    onClick={(e) => openSubMenu('more', e.currentTarget)}
                  >
                    <span className="rc-left">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <rect x="3" y="3" width="7" height="7" rx="1.5" />
                        <rect x="14" y="3" width="7" height="7" rx="1.5" />
                        <rect x="3" y="14" width="7" height="7" rx="1.5" />
                        <rect x="14" y="14" width="7" height="7" rx="1.5" />
                      </svg>
                      <span>更多</span>
                    </span>
                    <span className="rc-right">›</span>
                  </button>

                  <div className="rc-sep" />

                  <button
                    className="rc-item"
                    type="button"
                    onMouseEnter={() => openSubMenu('')}
                    onClick={() => {
                      closeCtrlMenu();
                      toggleFullscreen();
                    }}
                  >
                    <span className="rc-left">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3" />
                      </svg>
                      <span>进入 / 退出全屏</span>
                    </span>
                  </button>

                  <div className="rc-sep" />

                  <button
                    className="rc-item danger"
                    type="button"
                    onMouseEnter={() => openSubMenu('')}
                    onClick={() => {
                      closeCtrlMenu();
                      if (activeId) closeTab(activeId);
                    }}
                  >
                    <span className="rc-left">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                        <polyline points="16 17 21 12 16 7" />
                        <line x1="21" y1="12" x2="9" y2="12" />
                      </svg>
                      <span>退出远控</span>
                    </span>
                  </button>
                </div>

                {/* Level-1 Sub Panel */}
                {rcSub && (
                  <div className="rc-panel sub" id="rcSubPanel" ref={subPanelRef} style={{ top: subTop }}>
                    {rcSub === 'display' && (
                      <>
                        {disps.length > 1 && (
                          <>
                            {disps.map((d, i) => {
                              const isAct = curDisp?.id === d.id;
                              return (
                                <button
                                  key={d.id}
                                  className="rc-item"
                                  type="button"
                                  onClick={() => {
                                    if (activeSess.activeDisplayId !== d.id) {
                                      updateSession(activeSess.id, (s) => ({ ...s, activeDisplayId: d.id }));
                                      frameCmd('sr-switch-display', { displayId: d.id });
                                      onToast('正在切换显示屏…');
                                    }
                                    closeCtrlMenu();
                                  }}
                                >
                                  <span className="rc-left">
                                    {chk(isAct)}
                                    <span>
                                      {d.isVirtual
                                        ? '超级屏（虚拟屏）'
                                        : `显示屏 ${i + 1}${d.name ? ` · ${d.name}` : ''}`}
                                    </span>
                                  </span>
                                  <span className="rc-right">
                                    {Number(d.refreshRate) ? `${Math.round(Number(d.refreshRate))}Hz` : ''}
                                  </span>
                                </button>
                              );
                            })}
                            <div className="rc-sep" />
                          </>
                        )}
                        <button
                          className="rc-item"
                          type="button"
                          onClick={() => {
                            followLocalBestMode();
                            closeCtrlMenu();
                          }}
                        >
                          <span className="rc-left">
                            {chk(isMatched)}
                            <span>匹配本机分辨率</span>
                          </span>
                          <span className="rc-right">{`${locRes.w}×${locRes.h}`}</span>
                        </button>
                        {activeSess?.platform === 'macos' && (
                          <button
                            className="rc-item"
                            type="button"
                            onClick={() => {
                              if (hasVirtualDisp) {
                                frameCmd('sr-destroy-virtual-display');
                                onToast('正在关闭 Retina 超级屏并恢复原始显示…');
                              } else {
                                frameCmd('sr-create-virtual-display', {
                                  width: idealRetinaLogW,
                                  height: idealRetinaLogH,
                                  refreshHz: 60,
                                  hiDPI: true,
                                  mirror: true,
                                });
                                onToast(`正在开启 Retina 2x 超级屏（${idealRetinaLogW}×${idealRetinaLogH} @ 2x）…`);
                              }
                              closeCtrlMenu();
                            }}
                          >
                            <span className="rc-left">
                              {chk(hasVirtualDisp)}
                              <span>Retina 2x 超级屏</span>
                            </span>
                            <span className="rc-right">
                              {hasVirtualDisp ? '已开启 · 关闭' : `${idealRetinaLogW}×${idealRetinaLogH}`}
                            </span>
                          </button>
                        )}
                        {curDisp && !hasVirtualDisp && (
                          <button
                            className="rc-item"
                            type="button"
                            onClick={() => {
                              restoreHostNativeRes();
                              closeCtrlMenu();
                            }}
                          >
                            <span className="rc-left">
                              {chk(!isMatched)}
                              <span>恢复原始分辨率</span>
                            </span>
                            <span className="rc-right">
                              {`${Number(curDisp.origWidth) || Number(curDisp.width) || curW}×${
                                Number(curDisp.origHeight) || Number(curDisp.height) || curH
                              }`}
                            </span>
                          </button>
                        )}
                        <button
                          className={`rc-item ${rcSub2 === 'modes' ? 'hovered' : ''}`}
                          type="button"
                          onMouseEnter={(e) => openSub2Menu('modes', e.currentTarget)}
                          onClick={(e) => openSub2Menu('modes', e.currentTarget)}
                        >
                          <span className="rc-left">
                            <span className="rc-chk" />
                            <span>其他分辨率</span>
                          </span>
                          <span className="rc-right">›</span>
                        </button>
                      </>
                    )}

                    {rcSub === 'quality' && (
                      <>
                        {(
                          [
                            ['auto', '自动（原画）', ''],
                            ['30', '原画 30M', '~215MB/分'],
                            ['14', '超清 14M', '~100MB/分'],
                            ['8', '高清 8M', '~58MB/分'],
                          ] as const
                        ).map(([preset, label, est]) => (
                          <button
                            key={preset}
                            className="rc-item"
                            type="button"
                            onClick={() => {
                              const nextPrefs: RemoteSessionPrefs = {
                                ...activeSess.prefs,
                                qualityMode: 'preset',
                                preset,
                              };
                              updateSession(activeSess.id, (s) => ({ ...s, prefs: nextPrefs }));
                              setRcSub2('');
                              sendStreamPrefs(nextPrefs);
                              onToast(`已切换画质：${label}`);
                            }}
                          >
                            <span className="rc-left">
                              {chk(activeSess.prefs.qualityMode === 'preset' && activeSess.prefs.preset === preset)}
                              <span>{label}</span>
                            </span>
                            {est && <span className="rc-right">{est}</span>}
                          </button>
                        ))}
                        <button
                          className={`rc-item ${rcSub2 === 'customMbps' ? 'hovered' : ''}`}
                          type="button"
                          onMouseEnter={(e) => openSub2Menu('customMbps', e.currentTarget)}
                          onClick={(e) => openSub2Menu('customMbps', e.currentTarget)}
                        >
                          <span className="rc-left">
                            {chk(activeSess.prefs.qualityMode === 'custom')}
                            <span>自定义码率</span>
                          </span>
                          <span className="rc-right">
                            {activeSess.prefs.qualityMode === 'custom' ? `${activeSess.prefs.customMbps}M ` : ''}›
                          </span>
                        </button>
                        <div className="rc-sep" />
                        {fpsChoices.map((f) => (
                          <button
                            key={f}
                            className="rc-item"
                            type="button"
                            onClick={() => {
                              const nextPrefs: RemoteSessionPrefs = { ...activeSess.prefs, fps: f };
                              updateSession(activeSess.id, (s) => ({
                                ...s,
                                fpsUserChosen: true,
                                prefs: nextPrefs,
                              }));
                              sendStreamPrefs(nextPrefs);
                              onToast(`已切换目标帧率：${f} 帧`);
                            }}
                          >
                            <span className="rc-left">
                              {chk(activeSess.prefs.fps === f)}
                              <span>{`${f} 帧`}</span>
                            </span>
                            {curDisp?.refreshRate && f > maxHz ? <span className="rc-right">超屏刷新</span> : null}
                          </button>
                        ))}
                        <div className="rc-sep" />
                        {(
                          [
                            ['auto', activeSess.h265Supported ? '编码：自动（优先 H.265）' : '编码：自动（H.264 硬编）'],
                            ['H265', activeSess.h265Supported ? '编码：H.265（省流高清）' : '编码：H.265（需硬件支持）'],
                            ['H264', '编码：H.264（高兼容低延迟）'],
                            ['JPEG', '编码：JPEG（兼容兜底）'],
                          ] as const
                        ).map(([codec, label]) => (
                          <button
                            key={codec}
                            className="rc-item"
                            type="button"
                            onClick={() => {
                              updateSession(activeSess.id, (s) => ({ ...s, codec }));
                              frameCmd('sr-set-codec', { codec });
                              onToast(`正在切换编码器为 ${codec === 'auto' ? '自动' : codec}…`);
                            }}
                          >
                            <span className="rc-left">
                              {chk((activeSess.codec || 'auto') === codec)}
                              <span>{label}</span>
                            </span>
                          </button>
                        ))}
                      </>
                    )}

                    {rcSub === 'window' && (
                      <>
                        <button
                          className="rc-item"
                          type="button"
                          onClick={() => {
                            updateSession(activeSess.id, (s) => ({ ...s, viewMode: 'fit' }));
                            frameCmd('sr-set-view', { viewMode: 'fit' });
                            onToast('已切换适应窗口');
                            closeCtrlMenu();
                          }}
                        >
                          <span className="rc-left">
                            {chk(activeSess.viewMode === 'fit')}
                            <span>适应窗口</span>
                          </span>
                        </button>
                        <button
                          className="rc-item"
                          type="button"
                          onClick={() => {
                            updateSession(activeSess.id, (s) => ({ ...s, viewMode: 'actual' }));
                            frameCmd('sr-set-view', { viewMode: 'actual' });
                            onToast('已切换 1:1 原始像素（无缩放模糊）');
                            closeCtrlMenu();
                          }}
                        >
                          <span className="rc-left">
                            {chk(activeSess.viewMode === 'actual')}
                            <span>1:1 原始像素</span>
                          </span>
                        </button>
                      </>
                    )}

                    {rcSub === 'sound' && (
                      <>
                        <button className="rc-item" type="button" onClick={toggleSound}>
                          <span className="rc-left">
                            {chk(activeSess.audio !== false)}
                            <span>播放远端声音</span>
                          </span>
                        </button>
                        <button
                          className="rc-item multi"
                          type="button"
                          onClick={() => {
                            const nextMuted = !activeSess.hostMuted;
                            updateSession(activeSess.id, (s) => ({ ...s, hostMuted: nextMuted }));
                            frameCmd('sr-host-op', { op: nextMuted ? 'mute' : 'unmute' });
                            onToast(nextMuted ? '已将被控端外放设为静音' : '已恢复被控端外放音量');
                          }}
                        >
                          <span className="rc-left">
                            {chk(activeSess.hostMuted)}
                            <div>
                              <div>被控端静音运行</div>
                              <div className="rc-sub-desc">开启后将静音被控电脑外放，断开远程后自动恢复</div>
                            </div>
                          </span>
                        </button>
                      </>
                    )}

                    {rcSub === 'keys' && (
                      <>
                        {(activeSess.platform === 'windows'
                          ? ([
                              ['任务管理器', 'Ctrl+Shift+Esc', ['ControlLeft', 'ShiftLeft', 'Escape']],
                              ['切换窗口', 'Alt+Tab', ['AltLeft', 'Tab']],
                              ['显示 / 恢复桌面', 'Win+D', ['MetaLeft', 'KeyD']],
                              ['打开运行框', 'Win+R', ['MetaLeft', 'KeyR']],
                              ['截屏工具', 'Win+Shift+S', ['MetaLeft', 'ShiftLeft', 'KeyS']],
                            ] as const)
                          : ([
                              ['聚焦搜索', '⌘+Space', ['MetaLeft', 'Space']],
                              ['切换应用', '⌘+Tab', ['MetaLeft', 'Tab']],
                              ['强制退出窗口', '⌘+⌥+Esc', ['MetaLeft', 'AltLeft', 'Escape']],
                              ['截屏工具', '⌘+⇧+5', ['MetaLeft', 'ShiftLeft', 'Digit5']],
                            ] as const)
                        ).map(([label, hint, keys]) => (
                          <button
                            key={label}
                            className="rc-item"
                            type="button"
                            onClick={() => {
                              frameCmd('sr-send-key', { keys: [...keys] });
                              onToast(`已发送组合键：${label}`);
                              closeCtrlMenu();
                            }}
                          >
                            <span className="rc-left">
                              <span className="rc-chk" />
                              <span>{label}</span>
                            </span>
                            <span className="rc-right">{hint}</span>
                          </button>
                        ))}
                        <div className="rc-sep" />
                        <button
                          className="rc-item"
                          type="button"
                          onClick={() => {
                            void manualPushClipboard();
                            closeCtrlMenu();
                          }}
                        >
                          <span className="rc-left">
                            <span className="rc-chk" />
                            <span>立即同步本机剪贴板到远端</span>
                          </span>
                        </button>
                      </>
                    )}

                    {rcSub === 'security' && (
                      <>
                        <button
                          className="rc-item multi"
                          type="button"
                          onClick={() => {
                            const nextLock = !activeSess.autoLockOnExit;
                            updateSession(activeSess.id, (s) => ({ ...s, autoLockOnExit: nextLock }));
                            frameCmd('sr-set-auto-lock', { enabled: nextLock });
                            onToast(nextLock ? '已开启：远程结束后自动锁屏被控端' : '已关闭结束后自动锁屏');
                          }}
                        >
                          <span className="rc-left">
                            {chk(activeSess.autoLockOnExit)}
                            <div>
                              <div>远程结束后，被控端自动锁屏</div>
                              <div className="rc-sub-desc">退出当前远控或关闭窗口时自动锁屏保护隐私</div>
                            </div>
                          </span>
                        </button>
                        <div className="rc-sep" />
                        <button
                          className="rc-item"
                          type="button"
                          onClick={() => {
                            frameCmd('sr-host-op', { op: 'lock' });
                            onToast('已向被控端发送锁屏指令');
                            closeCtrlMenu();
                          }}
                        >
                          <span className="rc-left">
                            <span className="rc-chk" />
                            <span>立即锁屏被控端</span>
                          </span>
                        </button>
                      </>
                    )}

                    {rcSub === 'more' && (
                      <>
                        <button
                          className="rc-item"
                          type="button"
                          onClick={() => {
                            updateSession(activeSess.id, (s) => ({ ...s, showNetHud: !s.showNetHud }));
                          }}
                        >
                          <span className="rc-left">
                            {chk(activeSess.showNetHud)}
                            <span>显示网络状态</span>
                          </span>
                        </button>
                        <button
                          className="rc-item"
                          type="button"
                          onClick={() => {
                            const nextCur = activeSess.remoteCursor === false;
                            updateSession(activeSess.id, (s) => ({ ...s, remoteCursor: nextCur }));
                            frameCmd('sr-set-cursor-mode', { remoteCursor: nextCur });
                            onToast(nextCur ? '已切换为仅显示远端光标（已隐藏本机光标）' : '已切换为使用本机光标');
                          }}
                        >
                          <span className="rc-left">
                            {chk(activeSess.remoteCursor !== false)}
                            <span>仅显示远端光标（防双鼠标）</span>
                          </span>
                        </button>
                        <button className="rc-item" type="button" onClick={toggleHideBar}>
                          <span className="rc-left">
                            {chk(activeSess.hideTopBar)}
                            <span>全屏状态隐藏顶栏</span>
                          </span>
                          <span className="rc-right">⌃⌥G</span>
                        </button>
                      </>
                    )}
                  </div>
                )}

                {/* Level-2 Sub Panel */}
                {rcSub2 && (
                  <div className="rc-panel sub2" id="rcSub2Panel" style={{ top: sub2Top }}>
                    {rcSub2 === 'modes' &&
                      (() => {
                        if (!curDisp || !Array.isArray(curDisp.modes) || !curDisp.modes.length) {
                          return (
                            <div style={{ padding: 10, fontSize: 12, color: 'var(--muted)' }}>
                              正在读取分辨率列表…
                            </div>
                          );
                        }
                        const isHiCur = !!(
                          curDisp.pixelWidth &&
                          curDisp.width &&
                          curDisp.pixelWidth / curDisp.width >= 1.5
                        );
                        const seen = new Set<string>();
                        const items: Array<{ mw: number; mh: number; hi: boolean; k: string; active: boolean }> = [];
                        for (const m of curDisp.modes) {
                          const mw = Math.round(Number(m[0]) || 0);
                          const mh = Math.round(Number(m[1]) || 0);
                          if (mw <= 0 || mh <= 0) continue;
                          const hi = Number(m[2]) >= 2;
                          const k = `${mw}x${mh}:${hi ? 2 : 1}`;
                          if (seen.has(k)) continue;
                          seen.add(k);
                          const active =
                            mw === Number(curDisp.width) && mh === Number(curDisp.height) && hi === isHiCur;
                          items.push({ mw, mh, hi, k, active });
                        }
                        return items.map((it) => (
                          <button
                            key={it.k}
                            className="rc-item"
                            type="button"
                            onClick={() => {
                              applyDisplayMode(curDisp.id, it.mw, it.mh, it.hi, false);
                              closeCtrlMenu();
                            }}
                          >
                            <span className="rc-left">
                              {chk(it.active)}
                              <span>{`${it.mw} × ${it.mh}${it.hi ? ' (HiDPI)' : ''}`}</span>
                            </span>
                          </button>
                        ));
                      })()}

                    {rcSub2 === 'customMbps' && (
                      <div className="rc-slider-row">
                        <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 600 }}>
                          <span>自定义码率</span>
                          <span style={{ color: '#2B7FFF' }}>{`${activeSess.prefs.customMbps} Mbps`}</span>
                        </div>
                        <input
                          type="range"
                          min={2}
                          max={50}
                          step={1}
                          value={activeSess.prefs.customMbps}
                          onChange={(e) => {
                            const val = Number(e.target.value) || 20;
                            const nextPrefs: RemoteSessionPrefs = {
                              ...activeSess.prefs,
                              qualityMode: 'custom',
                              customMbps: val,
                            };
                            updateSession(activeSess.id, (s) => ({ ...s, prefs: nextPrefs }));
                            if (bitrateCommitTimerRef.current) window.clearTimeout(bitrateCommitTimerRef.current);
                            bitrateCommitTimerRef.current = window.setTimeout(() => {
                              bitrateCommitTimerRef.current = null;
                              sendStreamPrefs(nextPrefs);
                            }, 350);
                          }}
                          onPointerUp={(e) => {
                            if (bitrateCommitTimerRef.current) {
                              window.clearTimeout(bitrateCommitTimerRef.current);
                              bitrateCommitTimerRef.current = null;
                            }
                            const val = Number((e.target as HTMLInputElement).value) || 20;
                            const nextPrefs: RemoteSessionPrefs = {
                              ...activeSess.prefs,
                              qualityMode: 'custom',
                              customMbps: val,
                            };
                            sendStreamPrefs(nextPrefs);
                            onToast(`已应用自定义码率上限：${val} Mbps`);
                          }}
                          onKeyUp={(e) => {
                            if (bitrateCommitTimerRef.current) {
                              window.clearTimeout(bitrateCommitTimerRef.current);
                              bitrateCommitTimerRef.current = null;
                            }
                            const val = Number((e.target as HTMLInputElement).value) || 20;
                            const nextPrefs: RemoteSessionPrefs = {
                              ...activeSess.prefs,
                              qualityMode: 'custom',
                              customMbps: val,
                            };
                            sendStreamPrefs(nextPrefs);
                            onToast(`已应用自定义码率上限：${val} Mbps`);
                          }}
                        />
                        <div style={{ fontSize: 11, color: 'var(--muted)' }}>
                          {`使用流量时，预估消耗：约 ${estimateMBPerMin(activeSess.prefs.customMbps)} MB/分钟`}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  },
);
