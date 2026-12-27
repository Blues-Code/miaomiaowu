import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import { apiGet, apiPost, authToken, isRemoteWindowMode } from '../../shared/api';
import { estimateMBPerMin, fmtElapsed } from '../../shared/format';
import type {
  PanelTab,
  RemoteDeskSessionInfo,
  RemoteDisplayInfo,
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
  retryBusy?: boolean;
  autoRetriedAuth?: boolean;
  fpsUserChosen: boolean;
  accessibility: boolean;
  screenRecording?: boolean;
  stats: RemoteStreamStats | null;
  displays: RemoteDisplayInfo[];
  activeDisplayId: string;
  platform: string;
  codec: string;
  hdr: boolean;
  viewMode: 'fit' | 'actual';
  audio: boolean;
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

type RcSubKey = '' | 'display' | 'quality' | 'window' | 'sound' | 'security' | 'more';
type RcSub2Key = '' | 'modes' | 'customMbps';

function getLocalViewportNativeRes() {
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  const w = Math.round(((window.innerWidth || window.screen.width || 1512) * dpr) / 2) * 2;
  const h = Math.round((((window.innerHeight || window.screen.height || 982) - 38) * dpr) / 2) * 2;
  return { w: Math.max(1280, w), h: Math.max(720, h), dpr };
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
    hdr: false,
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
    const [vddOpen, setVddOpen] = useState(false);
    const [retryCode, setRetryCode] = useState('');

    const sessionsRef = useRef<RemoteStageSession[]>([]);
    const activeIdRef = useRef<string | null>(null);
    const openRef = useRef(open);
    const iframeRefs = useRef<Map<string, HTMLIFrameElement>>(new Map());
    const timersRef = useRef<Map<string, { slow?: number; timeout?: number }>>(new Map());
    const lastDeskSeqRef = useRef(-1);
    const barPeekTimerRef = useRef<number | null>(null);
    const stageBodyRef = useRef<HTMLDivElement>(null);
    const subPanelRef = useRef<HTMLDivElement>(null);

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
        timersRef.current.delete(id);
      }
    }, []);

    const updateSession = useCallback((id: string, updater: (s: RemoteStageSession) => RemoteStageSession) => {
      setSessions((prev) => prev.map((s) => (s.id === id ? updater(s) : s)));
    }, []);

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

    const frameCmd = useCallback((type: string, extra?: Record<string, unknown>, targetSessionId?: string) => {
      const sid = targetSessionId || activeIdRef.current;
      if (!sid) return;
      const frame = iframeRefs.current.get(sid);
      if (frame && frame.contentWindow) {
        try {
          frame.contentWindow.postMessage({ type, ...(extra || {}) }, '*');
        } catch {
          // ignore cross-frame race
        }
      }
    }, []);

    const closeCtrlMenu = useCallback(() => {
      setCtrlOpen(false);
      setRcSub('');
      setRcSub2('');
    }, []);

    const switchTab = useCallback(
      (id: string, ensureOpen: boolean) => {
        const sess = sessionsRef.current.find((s) => s.id === id);
        setActiveId(id);
        activeIdRef.current = id;
        setRetryCode('');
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
        if (!isRemoteWindowMode) {
          // If session is managed in embedded mode, close locally too
          const localMatch = sessionsRef.current.find((s) => s.id === id);
          apiPost('/api/action', { action: 'closeRemoteSession', sessionId: id })
            .then(() => window.setTimeout(onRefreshState, 200))
            .catch(() => {});
          if (!localMatch) return;
        }
        const idx = sessionsRef.current.findIndex((s) => s.id === id);
        if (idx >= 0) {
          const target = sessionsRef.current[idx];
          clearSessionTimers(id);
          const frame = iframeRefs.current.get(id);
          if (frame && frame.contentWindow) {
            try {
              if (target.hostMuted) frame.contentWindow.postMessage({ type: 'sr-host-op', op: 'unmute' }, '*');
              if (target.autoLockOnExit) frame.contentWindow.postMessage({ type: 'sr-host-op', op: 'lock' }, '*');
            } catch {
              // ignore
            }
          }
          if (isRemoteWindowMode) {
            apiPost('/api/action', { action: 'closeRemoteSession', sessionId: id }).catch(() => {});
          }
          window.setTimeout(() => {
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
          }, 120);
        }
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
              armWatchdog(ex.id);
            }
          }
          sessionsRef.current = next;
          setSessions(next);

          if (data.activeId && next.some((x) => x.id === data.activeId)) {
            switchTab(data.activeId, false);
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
        });
        map.clear();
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
      async (sid: string, suppliedCode?: string) => {
        const sess = sessionsRef.current.find((s) => s.id === sid);
        if (!sess) return;
        const cleanCode = (suppliedCode || '').trim();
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
            iframeSrc: `${base}${sep}_r=${Date.now()}`,
          }));
          armWatchdog(sid);
          return;
        }
        updateSession(sid, (s) => ({
          ...s,
          videoReady: false,
          connectError: '',
          connectSlow: false,
          retryBusy: true,
        }));
        armWatchdog(sid);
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
          });
          if (data.needCode) {
            clearSessionTimers(sid);
            updateSession(sid, (s) => ({
              ...s,
              videoReady: false,
              retryBusy: false,
              needCodeOnRetry: true,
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
            armWatchdog(sid);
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
          clearSessionTimers(sid);
          const msg = e instanceof Error ? e.message : '重新连接失败，请确认对方设备在线并开启远程控制';
          const likelyAuthErr = msg.includes('验证码') || msg.includes('密码') || msg.includes('锁定');
          updateSession(sid, (s) => ({
            ...s,
            videoReady: false,
            retryBusy: false,
            needCodeOnRetry: likelyAuthErr || s.needCodeOnRetry,
            connectError: msg,
          }));
        }
      },
      [armWatchdog, clearSessionTimers, updateSession],
    );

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
          const isAuthExpired =
            rawErr.includes('已失效') || rawErr.includes('未授权') || rawErr.includes('已过期');
          // Silently re-issue a fresh ticket once (auto-heals same-account sessions & host restarts!)
          if (isAuthExpired && !matched.autoRetriedAuth && (matched.deviceId || matched.ip)) {
            updateSession(sid, (s) => ({ ...s, autoRetriedAuth: true }));
            void reconnectSessionFresh(sid);
            return;
          }
          updateSession(sid, (s) => ({
            ...s,
            videoReady: false,
            retryBusy: false,
            needCodeOnRetry: isAuthExpired,
            connectError: isAuthExpired
              ? `${rawErr}。若为同账号设备请确认对方已升级并开启免密直连；跨账号请在下方输入对方最新验证码重连。`
              : `${rawErr}。请确认对方设备在线、未休眠，且已开启「允许被远程控制」。`,
          }));
        } else if (d.type === 'sr-video-ready') {
          clearSessionTimers(sid);
          updateSession(sid, (s) => ({
            ...s,
            videoReady: true,
            connectError: '',
            needCodeOnRetry: false,
            retryBusy: false,
            autoRetriedAuth: false,
          }));
        } else if (d.type === 'sr-remote-stats') {
          const hasFrame = Number(d.width) > 0 && Number(d.height) > 0;
          if (hasFrame && !matched.videoReady) clearSessionTimers(sid);
          updateSession(sid, (s) => ({
            ...s,
            stats: d as RemoteStreamStats,
            videoReady: hasFrame ? true : s.videoReady,
            connectError: hasFrame ? '' : s.connectError,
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
          updateSession(sid, (s) => {
            const displays = nextDisplays ?? s.displays;
            const activeDisplayId = d.activeDisplayId ? String(d.activeDisplayId) : s.activeDisplayId;
            let nextFps = s.prefs.fps;
            if (!s.fpsUserChosen && displays.length) {
              const ad = displays.find((x) => x.id === activeDisplayId) || displays[0];
              if (ad && ad.refreshRate) {
                const hz = Math.round(ad.refreshRate);
                nextFps = hz >= 140 ? 144 : hz >= 120 ? 120 : hz >= 90 ? 90 : hz >= 60 ? 60 : 30;
              }
            }
            return {
              ...s,
              displays,
              activeDisplayId,
              platform: d.platform ? String(d.platform) : s.platform,
              accessibility: typeof d.accessibility === 'boolean' ? d.accessibility : s.accessibility,
              screenRecording: typeof d.screenRecording === 'boolean' ? d.screenRecording : s.screenRecording,
              connectError: screenRecFalse
                ? '对方 Mac 未授予「屏幕录制」权限（热更新后原授权可能失效，请在对方「系统设置 → 隐私与安全性 → 屏幕与系统录音」中删除旧项后重新添加「灵域」并重启应用）。'
                : s.connectError,
              codec: d.codec ? String(d.codec) : s.codec,
              hdr: typeof d.hdr === 'boolean' ? d.hdr : s.hdr,
              viewMode: d.viewMode === 'actual' || d.viewMode === 'fit' ? d.viewMode : s.viewMode,
              audio: typeof d.audio === 'boolean' ? d.audio : s.audio,
              remoteCursor: typeof d.remoteCursor === 'boolean' ? d.remoteCursor : s.remoteCursor,
              prefs: nextFps !== s.prefs.fps ? { ...s.prefs, fps: nextFps } : s.prefs,
            };
          });
        } else if (d.type === 'sr-vdd-needed') {
          setVddOpen(true);
        } else if (d.type === 'sr-mode-applied') {
          if (!d.ok && d.error) onToast(String(d.error), true);
          else if (d.ok) onToast(String(d.msg || '显示配置已生效'));
        }
      };

      window.addEventListener('message', onMessage);
      return () => window.removeEventListener('message', onMessage);
    }, [clearSessionTimers, onToast, reconnectSessionFresh, toggleHideBar, updateSession]);

    // Global remote desktop hotkeys (Ctrl+Alt+Arrow, Ctrl+Alt+G, Esc for menu/vdd)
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
          if (vddOpen) setVddOpen(false);
          else if (ctrlOpen) closeCtrlMenu();
        }
      };
      document.addEventListener('keydown', onKeyDown);
      return () => document.removeEventListener('keydown', onKeyDown);
    }, [closeCtrlMenu, ctrlOpen, frameCmd, toggleHideBar, vddOpen]);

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

    function applyDisplayMode(displayId: string, width: number, height: number, hiDPI: boolean, restore: boolean) {
      frameCmd('sr-set-mode', { displayId, width, height, hiDPI, restore });
      onToast(restore ? '正在恢复原始分辨率…' : `正在切换分辨率至 ${width}×${height}…`);
    }

    function addVirtualDisplay() {
      if (!activeSess) return;
      const loc = getLocalViewportNativeRes();
      const isMacHost = activeSess.platform === 'macos';
      const w = isMacHost ? Math.round(loc.w / loc.dpr) : loc.w;
      const h = isMacHost ? Math.round(loc.h / loc.dpr) : loc.h;
      frameCmd('sr-add-virtual', { width: w, height: h, hiDPI: isMacHost && loc.dpr >= 1.5 });
      onToast(`正在创建超级屏（${loc.w}×${loc.h}）…`);
    }

    function removeVirtualDisplay(displayId: string) {
      frameCmd('sr-remove-virtual', { displayId });
      onToast('正在退出超级屏并恢复物理显示器…');
    }

    function followLocalSuperRes() {
      if (!activeSess) return;
      const loc = getLocalViewportNativeRes();
      const cur =
        activeSess.displays.find((d) => d.id === activeSess.activeDisplayId) || activeSess.displays[0];
      if (cur && cur.isVirtual) {
        frameCmd('sr-add-virtual', {
          width: loc.w,
          height: loc.h,
          hiDPI: activeSess.platform === 'macos' && loc.dpr >= 1.5,
        });
        onToast(`正在将超级屏调整为 ${loc.w}×${loc.h}…`);
        return;
      }
      if (cur && Array.isArray(cur.modes) && cur.modes.some((m) => m[0] === loc.w && m[1] === loc.h)) {
        applyDisplayMode(cur.id, loc.w, loc.h, activeSess.platform === 'macos' && loc.dpr >= 1.5, false);
        return;
      }
      addVirtualDisplay();
    }

    function restoreHostNativeRes() {
      if (!activeSess) return;
      const cur =
        activeSess.displays.find((d) => d.id === activeSess.activeDisplayId) || activeSess.displays[0];
      if (!cur) return;
      if (cur.isVirtual) removeVirtualDisplay(cur.id);
      else applyDisplayMode(cur.id, 0, 0, false, true);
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
    const isMatched = curW > 0 && Math.abs(curW - locRes.w) <= 32 && Math.abs(curH - locRes.h) <= 32;
    const maxHz = curDisp?.refreshRate ? Math.round(curDisp.refreshRate) : 120;
    const fpsChoices = maxHz >= 140 ? [144, 90, 60, 30] : [120, 90, 60, 30];

    const permBlocked = !!(activeSess && activeSess.platform === 'macos' && activeSess.accessibility === false);
    const muted = !!(activeSess && activeSess.audio === false);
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
              className={`remote-icon-btn ${muted ? 'muted' : ''}`}
              type="button"
              id="btnTopSound"
              onClick={toggleSound}
              data-tip="远端声音开关"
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
            </div>
          )}

          {/* Frosted Glass Connecting Loader / Error Diagnosis */}
          <div className={`remote-loading-mask ${showMask ? 'show' : ''}`} id="remoteLoadingMask">
            <div className="remote-loading-card" style={{ maxWidth: 380, textAlign: 'center' }}>
              {!activeSess?.connectError && <div className="remote-loading-ring" id="remoteLoadingRing" />}
              <div className="remote-loading-title" id="remoteLoadingTitle">
                {activeSess?.connectError ? '远程连接失败' : '正在传输画面'}
              </div>
              <div className="remote-loading-sub" id="remoteLoadingSub" style={{ lineHeight: 1.5 }}>
                {activeSess?.connectError
                  ? activeSess.connectError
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
                        ? '验证并重连'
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

          {/* Windows Super Screen Virtual Driver Guide Modal */}
          {vddOpen && (
            <div
              className="modal-backdrop open"
              id="vddInstallModal"
              onClick={(e) => {
                if (e.target === e.currentTarget) setVddOpen(false);
              }}
            >
              <div className="modal" style={{ maxWidth: 420 }}>
                <div className="modal-head">
                  <div className="modal-head-left">
                    <div className="modal-icon">
                      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2">
                        <rect x="2" y="3" width="20" height="14" rx="2" />
                        <line x1="8" y1="21" x2="16" y2="21" />
                        <line x1="12" y1="17" x2="12" y2="21" />
                      </svg>
                    </div>
                    <div>
                      <div className="modal-title">需在被控 Windows 安装超级屏驱动</div>
                      <div className="modal-sub">仅首次使用超级屏需要安装一次（约 5 秒）</div>
                    </div>
                  </div>
                  <button className="modal-close" type="button" onClick={() => setVddOpen(false)} aria-label="关闭">
                    &times;
                  </button>
                </div>
                <div style={{ fontSize: 12.5, lineHeight: 1.65, color: 'var(--text-2)', padding: '2px 2px 6px' }}>
                  被控端 Windows 尚未安装微软签名虚拟显示器驱动（VDD）。点击下方按钮会在被控端弹出驱动安装界面，点一下{' '}
                  <b>Add Virtual Display</b> 并同意 Windows UAC 提示即可完成；完成后随时可自由匹配本机高分屏与高刷。
                </div>
                <div className="modal-foot">
                  <button className="btn" type="button" onClick={() => setVddOpen(false)}>
                    暂不安装
                  </button>
                  <button
                    className="btn btn-primary"
                    type="button"
                    onClick={() => {
                      setVddOpen(false);
                      frameCmd('sr-host-op', { op: 'install-vdd' });
                      onToast('已在被控 Windows 打开虚拟屏驱动安装界面，请点击 Add Virtual Display 并确认授权');
                    }}
                  >
                    在被控端打开驱动安装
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
                            followLocalSuperRes();
                            closeCtrlMenu();
                          }}
                        >
                          <span className="rc-left">
                            {chk(isMatched)}
                            <span>{`跟随当前显示屏（${locRes.w} × ${locRes.h}）`}</span>
                          </span>
                        </button>
                        {curDisp && (
                          <button
                            className="rc-item"
                            type="button"
                            onClick={() => {
                              restoreHostNativeRes();
                              closeCtrlMenu();
                            }}
                          >
                            <span className="rc-left">
                              {chk(!isMatched && !curDisp.isVirtual)}
                              <span>{`跟随被控端（${Number(curDisp.width) || curW} × ${Number(curDisp.height) || curH}）`}</span>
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
                        <div className="rc-sep" />
                        {curDisp?.isVirtual ? (
                          <button
                            className="rc-item danger"
                            type="button"
                            onClick={() => {
                              removeVirtualDisplay(curDisp.id);
                              closeCtrlMenu();
                            }}
                          >
                            <span className="rc-left">
                              <span className="rc-chk" />
                              <span>退出超级屏</span>
                            </span>
                          </button>
                        ) : (
                          <button
                            className="rc-item"
                            type="button"
                            onClick={() => {
                              addVirtualDisplay();
                              closeCtrlMenu();
                            }}
                          >
                            <span className="rc-left">
                              <span className="rc-chk" />
                              <span>{`切换使用超级屏（${locRes.w}×${locRes.h}）`}</span>
                            </span>
                          </button>
                        )}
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
                            {curDisp?.refreshRate && f > maxHz ? <span className="rc-right">需超级屏</span> : null}
                          </button>
                        ))}
                        <div className="rc-sep" />
                        <button
                          className="rc-item"
                          type="button"
                          onClick={() => {
                            const nextHdr = !activeSess.hdr;
                            updateSession(activeSess.id, (s) => ({ ...s, hdr: nextHdr }));
                            frameCmd('sr-set-hdr', { hdr: nextHdr });
                            onToast(nextHdr ? '正在开启 HDR 10-bit 色彩…' : '已切换回常规色彩');
                          }}
                        >
                          <span className="rc-left">
                            {chk(activeSess.hdr)}
                            <span>HDR（高动态范围）</span>
                          </span>
                        </button>
                        <div className="rc-sep" />
                        {(
                          [
                            ['auto', '编码：自动'],
                            ['H265', '编码：H.265'],
                            ['H264', '编码：H.264（文字锐利）'],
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

                    {rcSub === 'security' && (
                      <>
                        <button
                          className="rc-item multi"
                          type="button"
                          onClick={() => {
                            const nextLock = !activeSess.autoLockOnExit;
                            updateSession(activeSess.id, (s) => ({ ...s, autoLockOnExit: nextLock }));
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
                          }}
                          onMouseUp={(e) => {
                            const val = Number((e.target as HTMLInputElement).value) || 20;
                            const nextPrefs: RemoteSessionPrefs = {
                              ...activeSess.prefs,
                              qualityMode: 'custom',
                              customMbps: val,
                            };
                            sendStreamPrefs(nextPrefs);
                            onToast(`已应用自定义码率上限：${val} Mbps`);
                          }}
                          onTouchEnd={(e) => {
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
