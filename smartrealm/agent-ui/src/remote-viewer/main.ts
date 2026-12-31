import { serveCopy, type CopyRequest } from '../shared/transfer';
import './styles.css';
import { QualityWindow, readInboundTotals, type InboundVideoTotals } from './quality';
import { annexBToAVCC } from './avcc';
import { VIDEO_CURSOR, cursorCss, parseCursorMessage } from './cursor';
import { LINK_CHECK_MS, LINK_CONNECT_MS, LINK_DEAD_MS, LinkWatch } from './liveness';
import type { RemoteDisplayInfo } from '../shared/types';

interface HostMeta {
  platform: string;
  displays: RemoteDisplayInfo[];
  activeDisplayId: string;
  accessibility: boolean;
  screenRecording: boolean;
  codec: string;
  webrtc: boolean;
  h265: boolean;
  hostMuted: boolean;
  fileTransfer: boolean;
  iceServers: RTCIceServer[];
}

interface PendingTilePkt {
  codec: number;
  payload: Uint8Array<ArrayBuffer>;
  w: number;
  h: number;
  tileCount: number;
}

interface ExtendedRTCRtpReceiver extends RTCRtpReceiver {
  playoutDelayHint?: number;
}

(() => {
  const stageEl = document.getElementById('stage');
  const videoEl = document.getElementById('rtcVideo') as HTMLVideoElement | null;
  const canvasEl = document.getElementById('screen') as HTMLCanvasElement | null;
  const imeSinkEl = document.getElementById('imeSink') as HTMLTextAreaElement | null;
  if (!stageEl || !videoEl || !canvasEl || !imeSinkEl) return;

  const stage = stageEl;
  const rtcVideo = videoEl;
  const canvas = canvasEl;
  const imeSink = imeSinkEl;
  const ctxRaw = canvas.getContext('2d', { alpha: false, desynchronized: true });
  if (!ctxRaw) return;
  const ctx: CanvasRenderingContext2D = ctxRaw;

  let ws: WebSocket | null = null;
  let reconnectTimer: number | null = null;
  let pingTimer: number | null = null;
  let connectTimer: number | null = null;
  const link = new LinkWatch();
  let videoReadySent = false;
  let approvalPending = false;

  // 每次等待消息都通知外层续期首帧计时，WS 仍由 LinkWatch 判断是否断线。
  function notifyApproval(pending: boolean) {
    if (!pending && !approvalPending) return;
    approvalPending = pending;
    if (window.parent === window) {
      if (pending) stage.classList.add('approval-pending');
      else stage.classList.remove('approval-pending');
    }
    srPost({ type: 'sr-approval', pending });
  }

  let hostMeta: HostMeta = {
    platform: '',
    displays: [],
    activeDisplayId: '',
    accessibility: true,
    screenRecording: true,
    codec: 'h264',
    webrtc: false,
    h265: false,
    hostMuted: false,
    fileTransfer: true,
    iceServers: [],
  };
  let curCodec: 'h265' | 'h264' | 'jpeg' = 'jpeg';
  let codecPref: 'auto' | 'h265' | 'h264' | 'jpeg' = 'auto';
  let rtcActiveCodec: 'h265' | 'h264' = 'h264';
  let userForcedJPEG = false;
  let activeFps = 60;
  let activeMaxMbps = 28;
  let activeAutoLock = false;
  let activeRemoteCursor = true;
  let remoteCursor = VIDEO_CURSOR;
  let wsConnected = false;
  let hostKicked = false;
  let hostFatalError = false;
  let lastSyncedClipboard = '';
  let lastClipPullTs = 0;
  let clipReqSeq = 0;
  const pendingClipReqs = new Map<number, (txt: string | null) => void>();
  let rtcRenegotiateCount = 0;
  let pasteGen = 0;
  let pasteHoldActive = false;
  let pasteEventQueue: Array<{ payload: Record<string, unknown>; trackCode?: string; isUp?: boolean }> = [];

  // Legacy WebCodecs / Canvas fallback state (used for Windows JPEG or UDP-blocked fallback)
  let h264Decoder: VideoDecoder | null = null;
  let h264Configured = false;
  let h264NeedKey = true;
  let h264Failed = false;
  let h264ErrCount = 0;
  let h264NoOutputTimer: number | null = null;
  let h264AvccKey = '';
  let lastKeyframeReqTs = 0;
  let viewMode: 'fit' | 'cover' | 'actual' = 'fit';

  // Native WebRTC UDP RTP + Opus Audio + Dual DataChannel state
  let rtcPC: RTCPeerConnection | null = null;
  let rtcStream: MediaStream | null = null;
  let ctrlDC: RTCDataChannel | null = null;
  let moveDC: RTCDataChannel | null = null;
  let rtcVideoActive = false;
  let audioEnabled = true;
  let audioNeedsGestureUnmute = false;
  let rtcRemoteDescSet = false;
  let rtcPendingICE: RTCIceCandidateInit[] = [];
  let rtcFallbackTimer: number | null = null;
  let rtcDisconnectTimer: number | null = null;
  let rtcPrevBytes = 0;
  let rtcPrevFrames = 0;
  let rtcPrevDecodeTime = 0;
  let rtcPrevPktsRecv = 0;
  let rtcPrevPktsLost = 0;
  let rtcPrevStatsTs = 0;
  // 每 10 秒把画面冻结、缓冲、解码等数据回传给被控端写日志，见 quality.ts
  const qualityWindow = new QualityWindow();

  // Live telemetry counters
  let statFrames = 0;
  let statBytes = 0;
  let statLastTs = performance.now();
  let statRtt = 0;
  let statFrameMs = 0;
  let lastFrameW = 0;
  let lastFrameH = 0;
  let lastMoveSent = 0;
  let decodingTileBusy = false;
  let pendingTilePkt: PendingTilePkt | null = null;
  let netTypeLabel = '组网直连';
  let wsTransportFallbackLabel = '组网直连';

  function isAllowedParentOrigin(origin: string): boolean {
    if (!origin) return false;
    try {
      const u = new URL(origin);
      const h = (u.hostname || '').toLowerCase();
      return (u.protocol === 'http:' || u.protocol === 'https:') && (h === '127.0.0.1' || h === 'localhost' || h === '[::1]');
    } catch {
      return false;
    }
  }

  let verifiedParentOrigin = '';
  try {
    if (document.referrer) {
      const refOrigin = new URL(document.referrer).origin;
      if (isAllowedParentOrigin(refOrigin)) verifiedParentOrigin = refOrigin;
    }
  } catch {
    // ignore malformed referrer
  }

  const SENSITIVE_POST_TYPES = new Set(['sr-remote-clipboard', 'sr-request-local-clipboard', 'sr-file-list-result']);

  function srPost(msg: Record<string, unknown>) {
    try {
      if (!window.parent || window.parent === window) return;
      if (verifiedParentOrigin) {
        window.parent.postMessage(msg, verifiedParentOrigin);
        return;
      }
      if (SENSITIVE_POST_TYPES.has(String(msg.type || ''))) return;
      window.parent.postMessage(msg, '*');
    } catch {
      // ignore
    }
  }

  function wsSend(obj: Record<string, unknown>) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify(obj));
      } catch {
        // ignore
      }
    }
  }

  // Send reliable control/input event over isolated WebRTC ctrl DataChannel when open, else WS
  function sendCtrl(obj: Record<string, unknown>) {
    if (ctrlDC && ctrlDC.readyState === 'open') {
      try {
        ctrlDC.send(JSON.stringify(obj));
        return;
      } catch {
        // fallback to WS
      }
    }
    wsSend(obj);
  }

  // Send mouse motion over unordered fire-and-forget UDP DataChannel (zero retransmission stall!)
  function sendMove(obj: Record<string, unknown>) {
    if (moveDC && moveDC.readyState === 'open') {
      try {
        moveDC.send(JSON.stringify(obj));
        return;
      } catch {
        // fallback
      }
    }
    sendCtrl(obj);
  }

  function activeSurface(): HTMLElement {
    return rtcVideoActive ? rtcVideo : canvas;
  }

  function requestKeyframe() {
    const now = performance.now();
    if (now - lastKeyframeReqTs < 400) return;
    lastKeyframeReqTs = now;
    sendCtrl({ type: 'keyframe' });
  }

  async function detectH264Support(): Promise<boolean> {
    if (typeof RTCPeerConnection !== 'undefined' && !userForcedJPEG) return true;
    if (h264Failed || typeof VideoDecoder === 'undefined') return false;
    try {
      const res = await VideoDecoder.isConfigSupported({
        codec: 'avc1.4D4028',
        optimizeForLatency: true,
      });
      if (res && res.supported) return true;
      const res2 = await VideoDecoder.isConfigSupported({
        codec: 'avc1.42E01F',
        optimizeForLatency: true,
      });
      return !!(res2 && res2.supported);
    } catch {
      return false;
    }
  }

  function resetH264Decoder() {
    if (h264NoOutputTimer) {
      window.clearTimeout(h264NoOutputTimer);
      h264NoOutputTimer = null;
    }
    if (h264Decoder) {
      try {
        h264Decoder.close();
      } catch {
        // ignore
      }
      h264Decoder = null;
    }
    h264Configured = false;
    h264NeedKey = true;
    h264AvccKey = '';
  }

  function fallbackToJPEG(_reason?: string) {
    h264Failed = true;
    resetH264Decoder();
    curCodec = 'jpeg';
    sendCtrl({ type: 'config', codec: 'jpeg', quality: 68, fps: 30 });
    sendCtrl({ type: 'keyframe' });
  }

  function fitSurfaceCSS() {
    const el = activeSurface();
    const natW = rtcVideoActive ? rtcVideo.videoWidth : canvas.width;
    const natH = rtcVideoActive ? rtcVideo.videoHeight : canvas.height;
    if (viewMode === 'actual') {
      if (natW && natH) {
        el.style.width = `${natW}px`;
        el.style.height = `${natH}px`;
      }
      return;
    }
    if (viewMode === 'cover') {
      el.style.width = '100%';
      el.style.height = '100%';
      return;
    }
    const sw = stage.clientWidth || window.innerWidth;
    const sh = stage.clientHeight || window.innerHeight;
    if (!natW || !natH || !sw || !sh) return;
    const r = Math.min(sw / natW, sh / natH);
    el.style.width = `${Math.max(1, Math.floor(natW * r))}px`;
    el.style.height = `${Math.max(1, Math.floor(natH * r))}px`;
  }
  window.addEventListener('resize', fitSurfaceCSS);

  // ==================== Native WebRTC UDP RTP Engine ====================

  function stopWebRTC(notifyHost: boolean) {
    if (rtcFallbackTimer) {
      window.clearTimeout(rtcFallbackTimer);
      rtcFallbackTimer = null;
    }
    if (rtcDisconnectTimer) {
      window.clearTimeout(rtcDisconnectTimer);
      rtcDisconnectTimer = null;
    }
    const wasActive = rtcVideoActive;
    rtcVideoActive = false;
    rtcStream = null;
    audioNeedsGestureUnmute = false;
    rtcRemoteDescSet = false;
    rtcPendingICE = [];
    rtcPrevBytes = 0;
    rtcPrevFrames = 0;
    rtcPrevDecodeTime = 0;
    rtcPrevPktsRecv = 0;
    rtcPrevPktsLost = 0;
    rtcPrevStatsTs = 0;
    qualityWindow.reset();

    if (ctrlDC) {
      try {
        ctrlDC.close();
      } catch {
        // ignore
      }
      ctrlDC = null;
    }
    if (moveDC) {
      try {
        moveDC.close();
      } catch {
        // ignore
      }
      moveDC = null;
    }
    if (rtcPC) {
      try {
        rtcPC.ontrack = null;
        rtcPC.onicecandidate = null;
        rtcPC.onconnectionstatechange = null;
        rtcPC.oniceconnectionstatechange = null;
        rtcPC.close();
      } catch {
        // ignore
      }
      rtcPC = null;
    }
    try {
      rtcVideo.muted = true;
      rtcVideo.srcObject = null;
    } catch {
      // ignore
    }
    rtcVideo.classList.add('rtc-standby');
    rtcVideo.style.width = '';
    rtcVideo.style.height = '';
    canvas.style.display = 'block';
    netTypeLabel = wsTransportFallbackLabel;
    fitSurfaceCSS();
    if (notifyHost && wasActive) {
      wsSend({ type: 'rtc_active', active: false });
      if (typeof VideoDecoder === 'undefined' && !userForcedJPEG) {
        fallbackToJPEG('no-webcodecs-fallback');
      }
    } else if (notifyHost && !wasActive && typeof VideoDecoder === 'undefined' && !userForcedJPEG) {
      fallbackToJPEG('webrtc-failed-no-webcodecs');
    }
  }

  function applyAudioMuteState(fromUserGesture = false) {
    if (!audioEnabled) {
      rtcVideo.muted = true;
      audioNeedsGestureUnmute = false;
      return;
    }
    if (!rtcVideoActive && !fromUserGesture) {
      // Keep muted until video is painting so autoplay policies never block first frame
      rtcVideo.muted = true;
      return;
    }
    rtcVideo.muted = false;
    rtcVideo
      .play()
      .then(() => {
        audioNeedsGestureUnmute = false;
      })
      .catch(() => {
        // Browser autoplay policy blocked unmuted playback before user click — stay muted until first click/key
        rtcVideo.muted = true;
        audioNeedsGestureUnmute = true;
        rtcVideo.play().catch(() => {});
      });
  }

  function unlockAudioOnGesture() {
    if (audioEnabled && (audioNeedsGestureUnmute || rtcVideo.muted)) {
      applyAudioMuteState(true);
    }
  }

  function viewerSupportsH265(): boolean {
    try {
      const caps = typeof RTCRtpReceiver !== 'undefined' ? RTCRtpReceiver.getCapabilities?.('video') : null;
      if (!caps || !Array.isArray(caps.codecs)) return false;
      return caps.codecs.some((c) => c.mimeType.toLowerCase() === 'video/h265');
    } catch {
      return false;
    }
  }

  function applyLocalClipboardFromHost(text: string) {
    if (!text || text === lastSyncedClipboard) return;
    lastSyncedClipboard = text;
    if (verifiedParentOrigin) {
      srPost({ type: 'sr-remote-clipboard', text });
    } else {
      try {
        navigator.clipboard?.writeText(text).catch(() => {});
      } catch {
        // ignore
      }
    }
  }

  function requestParentLocalClipboard(timeoutMs = 110): Promise<string | null> {
    if (!window.parent || window.parent === window || !verifiedParentOrigin) {
      return Promise.resolve(null);
    }
    const reqId = ++clipReqSeq;
    return new Promise<string | null>((resolve) => {
      let settled = false;
      const done = (val: string | null) => {
        if (settled) return;
        settled = true;
        pendingClipReqs.delete(reqId);
        window.clearTimeout(timer);
        resolve(val);
      };
      const timer = window.setTimeout(() => done(null), timeoutMs);
      pendingClipReqs.set(reqId, done);
      srPost({ type: 'sr-request-local-clipboard', reqId });
    });
  }

  async function pushLocalClipboardIfChanged(force = false): Promise<void> {
    const now = performance.now();
    if (!force && now - lastClipPullTs < 350) return;
    lastClipPullTs = now;
    try {
      let txt = await requestParentLocalClipboard(110);
      if (txt === null) {
        if (!navigator.clipboard?.readText) return;
        const readPromise = navigator.clipboard.readText();
        const timeoutPromise = new Promise<string>((resolve) => window.setTimeout(() => resolve(''), 120));
        txt = await Promise.race([readPromise, timeoutPromise]);
      }
      if (!txt || txt.length > 256 * 1024 || txt === lastSyncedClipboard) return;
      lastSyncedClipboard = txt;
      sendCtrl({ type: 'clipboard', text: txt });
    } catch {
      // Clipboard read permission may require user gesture; ignore silently
    }
  }

  function focusInputTarget() {
    try {
      imeSink.focus({ preventScroll: true });
    } catch {
      try {
        activeSurface().focus({ preventScroll: true });
      } catch {
        // ignore
      }
    }
  }

  function activateRTCVideoSurface() {
    if (!rtcPC || rtcVideoActive) return;
    const w = rtcVideo.videoWidth || 0;
    const h = rtcVideo.videoHeight || 0;
    if (w <= 0 || h <= 0) return;
    if (rtcFallbackTimer) {
      window.clearTimeout(rtcFallbackTimer);
      rtcFallbackTimer = null;
    }
    rtcVideoActive = true;
    curCodec = rtcActiveCodec;
    lastFrameW = w;
    lastFrameH = h;
    // Free legacy WebCodecs decoder and suppress duplicate WS video frames immediately
    resetH264Decoder();
    canvas.style.display = 'none';
    rtcVideo.classList.remove('rtc-standby');
    fitSurfaceCSS();
    applyCursor();
    applyAudioMuteState(false);
    focusInputTarget();
    wsSend({ type: 'rtc_active', active: true });
    sendCtrl({ type: 'audio', enabled: audioEnabled });
    pushStatusToParent();
    if (!videoReadySent) {
      videoReadySent = true;
      srPost({ type: 'sr-video-ready', width: w, height: h });
    }
  }

  rtcVideo.addEventListener('loadedmetadata', activateRTCVideoSurface);
  rtcVideo.addEventListener('loadeddata', activateRTCVideoSurface);
  rtcVideo.addEventListener('canplay', activateRTCVideoSurface);
  rtcVideo.addEventListener('playing', activateRTCVideoSurface);
  rtcVideo.addEventListener('pause', () => {
    // Recover seamlessly if a browser autoplay policy pauses <video> after a late audio track attaches
    if (rtcVideoActive && !rtcVideo.muted && rtcPC) {
      rtcVideo.muted = true;
      audioNeedsGestureUnmute = true;
      rtcVideo.play().catch(() => {});
    }
  });
  rtcVideo.addEventListener('resize', () => {
    if (rtcVideo.videoWidth > 0 && rtcVideo.videoHeight > 0) {
      lastFrameW = rtcVideo.videoWidth;
      lastFrameH = rtcVideo.videoHeight;
      if (!rtcVideoActive) activateRTCVideoSurface();
      else fitSurfaceCSS();
    }
  });

  function handleDataChannelMessage(raw: string) {
    link.heard(performance.now());
    try {
      const m = JSON.parse(raw) as Record<string, unknown>;
      if (m.type === 'pong' && typeof m.t === 'number') {
        statRtt = Math.max(0, Date.now() - m.t);
      } else if (m.type === 'clipboard' && typeof m.text === 'string' && m.text) {
        applyLocalClipboardFromHost(m.text);
      }
    } catch {
      // ignore
    }
  }

  async function startWebRTC(iceServers: RTCIceServer[]) {
    if (typeof RTCPeerConnection === 'undefined' || userForcedJPEG) return;
    stopWebRTC(false);

    const pc = new RTCPeerConnection({
      iceServers: iceServers && iceServers.length ? iceServers : undefined,
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
    });
    rtcPC = pc;

    try {
      const videoTransceiver = pc.addTransceiver('video', { direction: 'recvonly' });
      pc.addTransceiver('audio', { direction: 'recvonly' });
      // Order preferred video codecs cleanly so WKWebView / WebView2 advertise H.265 or H.264 first as requested
      if (typeof videoTransceiver.setCodecPreferences === 'function') {
        const caps = RTCRtpReceiver.getCapabilities?.('video');
        if (caps && Array.isArray(caps.codecs) && caps.codecs.length > 0) {
          const wantH265First = (codecPref === 'auto' || codecPref === 'h265') && hostMeta.h265;
          const h265 = caps.codecs.filter((c) => c.mimeType.toLowerCase() === 'video/h265');
          const h264 = caps.codecs.filter((c) => c.mimeType.toLowerCase() === 'video/h264');
          const rtx = caps.codecs.filter((c) => c.mimeType.toLowerCase() === 'video/rtx');
          const ordered = wantH265First && h265.length > 0 ? [...h265, ...h264, ...rtx] : [...h264, ...h265, ...rtx];
          if (ordered.length > 0) {
            try {
              videoTransceiver.setCodecPreferences(ordered);
            } catch {
              // ignore browser-specific codec preference constraints
            }
          }
        }
      }
    } catch {
      stopWebRTC(false);
      return;
    }

    // Isolated reliable control DataChannel + unordered zero-retransmit mouse motion DataChannel
    ctrlDC = pc.createDataChannel('sr-ctrl', { ordered: true });
    ctrlDC.onmessage = (ev: MessageEvent) => {
      if (typeof ev.data === 'string') handleDataChannelMessage(ev.data);
    };
    ctrlDC.onopen = () => {
      sendCtrl({ type: 'ping', t: Date.now() });
      sendCtrl({ type: 'audio', enabled: audioEnabled });
    };

    moveDC = pc.createDataChannel('sr-move', { ordered: false, maxRetransmits: 0 });

    rtcStream = new MediaStream();
    pc.ontrack = (ev: RTCTrackEvent) => {
      if (rtcPC !== pc) return;
      // Cut browser WebRTC video & audio jitter buffer down to minimum for interactive desktop responsiveness
      const rx = ev.receiver as ExtendedRTCRtpReceiver | undefined;
      if (rx) {
        try {
          if ('playoutDelayHint' in rx) rx.playoutDelayHint = 0;
          if ('jitterBufferTarget' in rx) rx.jitterBufferTarget = 0;
        } catch {
          // ignore browser-specific property restrictions
        }
      }
      if (!rtcStream) rtcStream = new MediaStream();
      if (!rtcStream.getTracks().some((t) => t.id === ev.track.id)) {
        rtcStream.addTrack(ev.track);
      }
      if (rtcVideo.srcObject !== rtcStream) {
        rtcVideo.srcObject = rtcStream;
      }
      if (ev.track.kind === 'video') {
        rtcVideo.play().catch(() => {});
      } else if (ev.track.kind === 'audio' && rtcVideoActive) {
        applyAudioMuteState(false);
      }
    };

    pc.onicecandidate = (ev: RTCPeerConnectionIceEvent) => {
      if (rtcPC !== pc || !ev.candidate) return;
      wsSend({ type: 'rtc_ice', candidate: ev.candidate.toJSON() });
    };

    pc.onconnectionstatechange = () => {
      if (rtcPC !== pc) return;
      const st = pc.connectionState;
      if (st === 'connected') {
        if (rtcDisconnectTimer) {
          window.clearTimeout(rtcDisconnectTimer);
          rtcDisconnectTimer = null;
        }
      } else if (st === 'disconnected') {
        if (!rtcDisconnectTimer) {
          rtcDisconnectTimer = window.setTimeout(() => {
            rtcDisconnectTimer = null;
            if (rtcPC === pc && (pc.connectionState === 'disconnected' || pc.connectionState === 'failed')) {
              stopWebRTC(true);
            }
          }, 3500);
        }
      } else if (st === 'failed' || st === 'closed') {
        stopWebRTC(true);
      }
    };

    // Safety timer: if WebRTC UDP/TURN fails to produce video within 7s (e.g. strict UDP-blocked firewall),
    // cleanly release PeerConnection and continue on the authenticated WS fallback channel.
    // Note: if host fell back to JPEG (e.g. Windows N Edition without MF H.264) and WebRTC DataChannels/Opus audio
    // are connected, keep rtcPC alive for audio & input while letting Canvas paint JPEG cleanly!
    rtcFallbackTimer = window.setTimeout(() => {
      rtcFallbackTimer = null;
      if (rtcPC === pc && !rtcVideoActive) {
        if (curCodec === 'jpeg' && videoReadySent) {
          if (pc.connectionState !== 'connected') {
            stopWebRTC(false);
          }
          return;
        }
        stopWebRTC(true);
      }
    }, 7000);

    try {
      const offer = await pc.createOffer();
      if (rtcPC !== pc) return;
      await pc.setLocalDescription(offer);
      if (rtcPC !== pc) return;
      wsSend({ type: 'rtc_offer', sdp: offer.sdp || '', codec: codecPref });
    } catch {
      if (rtcPC === pc) stopWebRTC(false);
    }
  }

  async function pollWebRTCStats(): Promise<boolean> {
    if (!rtcPC || !rtcVideoActive) return false;
    try {
      const pc = rtcPC;
      const report = await pc.getStats();
      // 等统计结果的时候可能刚好断线，旧数据不能再发出去，否则外层会以为画面恢复了
      if (rtcPC !== pc || !wsConnected) return true;
      const now = performance.now();
      const dt = rtcPrevStatsTs > 0 ? Math.max(0.2, (now - rtcPrevStatsTs) / 1000) : 1.0;

      let bytesRecv = 0;
      let framesDecoded = 0;
      let totalDecodeTime = 0;
      let reportedFps = 0;
      let pktsRecv = 0;
      let pktsLost = 0;
      let pairRttMs = -1;
      // 放在对象里：在 forEach 回调里给 let 变量赋值，TS 看不到，会把它当成永远是 null
      const inbound: { totals: InboundVideoTotals | null } = { totals: null };
      let selectedPairId = '';
      let selectedLocalId = '';
      let selectedRemoteId = '';
      const candTypes = new Map<string, string>();
      const candPairs: Array<Record<string, unknown>> = [];

      report.forEach((st: Record<string, unknown>) => {
        const t = st.type;
        if (t === 'inbound-rtp' && (st.kind === 'video' || st.mediaType === 'video')) {
          bytesRecv = Number(st.bytesReceived) || 0;
          framesDecoded = Number(st.framesDecoded) || 0;
          totalDecodeTime = Number(st.totalDecodeTime) || 0;
          reportedFps = Number(st.framesPerSecond) || 0;
          pktsRecv = Number(st.packetsReceived) || 0;
          pktsLost = Number(st.packetsLost) || 0;
          inbound.totals = readInboundTotals(st);
        } else if (t === 'transport' && typeof st.selectedCandidatePairId === 'string' && st.selectedCandidatePairId) {
          selectedPairId = st.selectedCandidatePairId;
        } else if (t === 'candidate-pair') {
          candPairs.push(st);
        } else if (t === 'local-candidate' || t === 'remote-candidate') {
          if (typeof st.id === 'string' && typeof st.candidateType === 'string') {
            candTypes.set(st.id, st.candidateType);
          }
        }
      });

      const activePair =
        (selectedPairId ? candPairs.find((p) => p.id === selectedPairId) : undefined) ||
        candPairs.find((p) => (p.nominated || p.selected) && p.state === 'succeeded');
      if (activePair) {
        if (typeof activePair.currentRoundTripTime === 'number' && activePair.currentRoundTripTime >= 0) {
          pairRttMs = Math.round(activePair.currentRoundTripTime * 1000);
        }
        selectedLocalId = String(activePair.localCandidateId || '');
        selectedRemoteId = String(activePair.remoteCandidateId || '');
      }

      if (selectedLocalId && selectedRemoteId) {
        const lt = candTypes.get(selectedLocalId) || '';
        const rt = candTypes.get(selectedRemoteId) || '';
        if (lt === 'relay' || rt === 'relay') netTypeLabel = 'UDP 国内中继';
        else if (lt === 'host' && rt === 'host') netTypeLabel = 'UDP 局域网直连';
        else if (lt || rt) netTypeLabel = 'UDP P2P 直连';
      }

      const dBytes = rtcPrevStatsTs > 0 ? Math.max(0, bytesRecv - rtcPrevBytes) : 0;
      const dFrames = rtcPrevStatsTs > 0 ? Math.max(0, framesDecoded - rtcPrevFrames) : 0;
      const dDecode = rtcPrevStatsTs > 0 ? Math.max(0, totalDecodeTime - rtcPrevDecodeTime) : 0;
      const dPkts = rtcPrevStatsTs > 0 ? Math.max(0, pktsRecv - rtcPrevPktsRecv) : 0;
      const dLost = rtcPrevStatsTs > 0 ? Math.max(0, pktsLost - rtcPrevPktsLost) : 0;

      rtcPrevBytes = bytesRecv;
      rtcPrevFrames = framesDecoded;
      rtcPrevDecodeTime = totalDecodeTime;
      rtcPrevPktsRecv = pktsRecv;
      rtcPrevPktsLost = pktsLost;
      rtcPrevStatsTs = now;

      const fps = reportedFps > 0 ? Math.round(reportedFps) : Math.round(dFrames / dt);
      const mbps = (dBytes * 8) / dt / 1e6;
      const frameMs = dFrames > 0 ? (dDecode / dFrames) * 1000 : statFrameMs;
      const lossPct = dPkts + dLost > 0 ? (dLost / (dPkts + dLost)) * 100 : 0;
      const rtt = pairRttMs >= 0 ? pairRttMs : statRtt;
      if (inbound.totals) {
        const q = qualityWindow.add(inbound.totals, rtt, now);
        if (q) sendCtrl({ type: 'quality', q });
      }
      const w = rtcVideo.videoWidth || lastFrameW;
      const h = rtcVideo.videoHeight || lastFrameH;

      srPost({
        type: 'sr-remote-stats',
        fps,
        mbps: Number(mbps.toFixed(2)),
        rtt,
        frameMs: Number(frameMs.toFixed(1)),
        lossPct: Number(lossPct.toFixed(1)),
        width: w,
        height: h,
        codec: rtcActiveCodec,
        netType: netTypeLabel,
        audio: audioEnabled,
        audioNeedsGestureUnmute,
      });
      return true;
    } catch {
      return false;
    }
  }

  // ==================== Legacy WebCodecs / JPEG Canvas Fallback ====================

  function ensureH264Decoder(w: number, h: number, avcC: Uint8Array | null, codecStr: string): boolean {
    const key = `${w}x${h}:${codecStr || 'avc1.4D4028'}`;
    if (h264Decoder && h264Configured && h264AvccKey === key) return true;
    if (!avcC) return false;
    resetH264Decoder();
    try {
      h264Decoder = new VideoDecoder({
        output: (frame: VideoFrame) => {
          const t0 = performance.now();
          try {
            if (rtcVideoActive) return;
            const fw = frame.displayWidth || frame.codedWidth || w;
            const fh = frame.displayHeight || frame.codedHeight || h;
            if (canvas.width !== fw || canvas.height !== fh) {
              canvas.width = fw;
              canvas.height = fh;
              fitSurfaceCSS();
            }
            ctx.drawImage(frame, 0, 0, fw, fh);
            lastFrameW = fw;
            lastFrameH = fh;
            statFrames++;
            statFrameMs = performance.now() - t0;
            h264ErrCount = 0;
            if (h264NoOutputTimer) {
              window.clearTimeout(h264NoOutputTimer);
              h264NoOutputTimer = null;
            }
            if (!videoReadySent) {
              videoReadySent = true;
              srPost({ type: 'sr-video-ready', width: fw, height: fh });
            }
          } finally {
            frame.close();
          }
        },
        error: (err: DOMException) => {
          h264ErrCount++;
          if (h264ErrCount <= 3) {
            resetH264Decoder();
            requestKeyframe();
          } else {
            fallbackToJPEG(err?.message);
          }
        },
      });
      h264Decoder.configure({
        codec: codecStr || 'avc1.4D4028',
        codedWidth: w,
        codedHeight: h,
        description: avcC,
        optimizeForLatency: true,
      });
      h264Configured = true;
      h264AvccKey = key;
      h264NeedKey = true;
      return true;
    } catch (e) {
      fallbackToJPEG(e instanceof Error ? e.message : undefined);
      return false;
    }
  }

  async function drawFullJPEG(payload: Uint8Array<ArrayBuffer>, w: number, h: number) {
    const t0 = performance.now();
    const blob = new Blob([payload], { type: 'image/jpeg' });
    const bmp = await createImageBitmap(blob);
    try {
      if (rtcVideoActive) return;
      const fw = bmp.width || w;
      const fh = bmp.height || h;
      if (canvas.width !== fw || canvas.height !== fh) {
        canvas.width = fw;
        canvas.height = fh;
        fitSurfaceCSS();
      }
      ctx.drawImage(bmp, 0, 0);
      lastFrameW = fw;
      lastFrameH = fh;
      statFrames++;
      statFrameMs = performance.now() - t0;
      if (!videoReadySent) {
        videoReadySent = true;
        srPost({ type: 'sr-video-ready', width: fw, height: fh });
      }
    } finally {
      bmp.close();
    }
  }

  async function drawTileBatch(buf: Uint8Array<ArrayBuffer>, tileCount: number, w: number, h: number) {
    const t0 = performance.now();
    if (rtcVideoActive) return;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      fitSurfaceCSS();
    }
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    let off = 0;
    const jobs: Array<Promise<{ x: number; y: number; tw: number; th: number; bmp: ImageBitmap }>> = [];
    for (let i = 0; i < tileCount && off + 12 <= buf.byteLength; i++) {
      const x = dv.getUint16(off, false);
      const y = dv.getUint16(off + 2, false);
      const tw = dv.getUint16(off + 4, false);
      const th = dv.getUint16(off + 6, false);
      const len = dv.getUint32(off + 8, false);
      off += 12;
      if (len === 0 || off + len > buf.byteLength) break;
      const slice = buf.subarray(off, off + len);
      off += len;
      jobs.push(
        createImageBitmap(new Blob([slice], { type: 'image/jpeg' })).then((bmp) => ({ x, y, tw, th, bmp })),
      );
    }
    const decoded = await Promise.all(jobs);
    for (const t of decoded) {
      ctx.drawImage(t.bmp, t.x, t.y, t.tw, t.th);
      t.bmp.close();
    }
    lastFrameW = w;
    lastFrameH = h;
    statFrames++;
    statFrameMs = performance.now() - t0;
    if (!videoReadySent) {
      videoReadySent = true;
      srPost({ type: 'sr-video-ready', width: w, height: h });
    }
  }

  async function handleBinaryFrame(arrayBuf: ArrayBuffer) {
    if (rtcVideoActive) return;
    if (!arrayBuf || arrayBuf.byteLength <= 16) return;
    statBytes += arrayBuf.byteLength;
    const dv = new DataView(arrayBuf);
    const codec = dv.getUint8(0);
    const flags = dv.getUint8(1);
    const isKey = (flags & 1) !== 0;
    const w = dv.getUint16(2, false);
    const h = dv.getUint16(4, false);
    const tileCount = dv.getUint16(6, false);
    const tsHi = dv.getUint32(8, false);
    const tsLo = dv.getUint32(12, false);
    const ptsUs = tsHi * 4294967296 + tsLo;
    const payload = new Uint8Array(arrayBuf, 16);

    if (codec === 1) {
      if (h264Failed) {
        requestKeyframe();
        return;
      }
      curCodec = 'h264';
      const { avccData, avcC, codecStr } = annexBToAVCC(payload);
      if (avccData.length === 0) return;
      if (!ensureH264Decoder(w, h, avcC, codecStr)) {
        requestKeyframe();
        return;
      }
      if (!videoReadySent && !h264NoOutputTimer) {
        h264NoOutputTimer = window.setTimeout(() => {
          h264NoOutputTimer = null;
          if (!videoReadySent && !h264Failed && !rtcVideoActive) fallbackToJPEG('h264-no-output');
        }, 1800);
      }
      if (h264NeedKey) {
        if (!isKey) {
          requestKeyframe();
          return;
        }
        h264NeedKey = false;
      }
      if (h264Decoder && h264Decoder.decodeQueueSize > 3 && !isKey) {
        h264NeedKey = true;
        requestKeyframe();
        return;
      }
      try {
        h264Decoder?.decode(
          new EncodedVideoChunk({
            type: isKey ? 'key' : 'delta',
            timestamp: ptsUs || Math.round(performance.now() * 1000),
            data: avccData,
          }),
        );
      } catch (e) {
        fallbackToJPEG(e instanceof Error ? e.message : undefined);
      }
      return;
    }

    curCodec = 'jpeg';
    if (decodingTileBusy && codec === 2) {
      pendingTilePkt = { codec, payload, w, h, tileCount };
      return;
    }
    decodingTileBusy = true;
    try {
      if (codec === 2) {
        await drawFullJPEG(payload, w, h);
      } else if (codec === 3) {
        await drawTileBatch(payload, tileCount, w, h);
      }
    } catch {
      // ignore decode drop
    } finally {
      decodingTileBusy = false;
      if (pendingTilePkt) {
        const next = pendingTilePkt;
        pendingTilePkt = null;
        if (next.codec === 2) drawFullJPEG(next.payload, next.w, next.h).catch(() => {});
      }
    }
  }

  function pushStatusToParent() {
    srPost({
      type: 'sr-remote-status',
      displays: hostMeta.displays || [],
      activeDisplayId: hostMeta.activeDisplayId || '',
      platform: hostMeta.platform || '',
      accessibility: hostMeta.accessibility !== false,
      screenRecording: hostMeta.screenRecording !== false,
      audio: audioEnabled,
      audioNeedsGestureUnmute,
      viewMode,
      remoteCursor: activeRemoteCursor,
      codec: codecPref === 'auto' ? 'auto' : codecPref === 'h265' ? 'H265' : codecPref === 'h264' ? 'H264' : 'JPEG',
      activeCodec: rtcVideoActive ? rtcActiveCodec : curCodec,
      h265Supported: hostMeta.h265 && viewerSupportsH265(),
      hostMuted: hostMeta.hostMuted,
      fileTransfer: hostMeta.fileTransfer !== false,
    });
  }

  function mapTransportLabel(t: string): string {
    if (t === 'p2p') return '公网 P2P 直连';
    if (t === 'relay') return '国内 443 加密中继';
    if (t === 'mesh') return '组网直连';
    return wsTransportFallbackLabel;
  }

  async function fetchFreshStatus() {
    // 对方刚重启时，请求可能一直没有回应，超时就放弃，等下一次重连再问
    const abort = new AbortController();
    const abortTimer = window.setTimeout(() => abort.abort(), LINK_DEAD_MS);
    try {
      const r = await fetch('/api/status', { cache: 'no-store', signal: abort.signal });
      if (r.status === 401 && !wsConnected && !hostKicked) {
        // 访问令牌已过期或被作废（断线过久、对方修改了访问密码），继续重连不会成功
        hostKicked = true;
        if (reconnectTimer) {
          window.clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        srPost({ type: 'sr-bridge-error', error: '远程会话已过期，请重新连接' });
        return;
      }
      if (!r.ok) return;
      const tr = r.headers.get('X-SR-Transport') || '';
      if (tr) {
        wsTransportFallbackLabel = mapTransportLabel(tr.toLowerCase());
        if (!rtcVideoActive) netTypeLabel = wsTransportFallbackLabel;
      }
      const st = (await r.json()) as Partial<HostMeta>;
      hostMeta.displays = st.displays || hostMeta.displays;
      hostMeta.activeDisplayId = st.activeDisplayId || hostMeta.activeDisplayId;
      hostMeta.platform = st.platform || hostMeta.platform;
      hostMeta.accessibility = st.accessibility !== false;
      hostMeta.screenRecording = st.screenRecording !== false;
      if (typeof st.h265 === 'boolean') hostMeta.h265 = st.h265;
      if (typeof st.hostMuted === 'boolean') hostMeta.hostMuted = st.hostMuted;
      if (typeof st.fileTransfer === 'boolean') hostMeta.fileTransfer = st.fileTransfer;
      pushStatusToParent();
    } catch {
      // ignore transient status poll errors
    } finally {
      window.clearTimeout(abortTimer);
    }
  }

  async function connectWS() {
    if (reconnectTimer) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    const canH264 = await detectH264Support();
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${location.host}/api/ws`;
    const sock = new WebSocket(url);
    ws = sock;
    ws.binaryType = 'arraybuffer';
    connectTimer = window.setTimeout(() => dropDeadLink(sock), LINK_CONNECT_MS);

    ws.onopen = () => {
      wsConnected = true;
      clearConnectTimer();
      link.start(performance.now());
      hostKicked = false;
      hostFatalError = false;
      h264ErrCount = 0;
      h264NeedKey = true;
      rtcRenegotiateCount = 0;
      const dpr = Math.max(1, window.devicePixelRatio || 1);
      const wantCodecs = userForcedJPEG ? ['jpeg'] : canH264 ? ['h264', 'jpeg'] : ['jpeg'];
      wsSend({
        type: 'hello',
        codecs: wantCodecs,
        fps: activeFps,
        maxMbps: activeMaxMbps,
        maxWidth: Math.min(3840, Math.round((window.innerWidth || 1440) * dpr)),
        maxHeight: Math.min(2160, Math.round((window.innerHeight || 900) * dpr)),
        localCursor: true,
      });
      if (activeAutoLock) {
        wsSend({ type: 'config', autoLockOnDisconnect: true });
      }
      if (hostMeta.activeDisplayId) {
        wsSend({ type: 'config', displayId: hostMeta.activeDisplayId });
      }
      if (pingTimer) window.clearInterval(pingTimer);
      pingTimer = window.setInterval(() => {
        if (link.check(performance.now())) {
          dropDeadLink(sock);
          return;
        }
        sendCtrl({ type: 'ping', t: Date.now() });
        // 控制消息平时走 WebRTC，WebSocket 这一路也要问一声，才知道它是不是还通
        if (ctrlDC && ctrlDC.readyState === 'open') wsSend({ type: 'ping', t: Date.now() });
      }, LINK_CHECK_MS);
      sendCtrl({ type: 'ping', t: Date.now() });
      fetchFreshStatus();
    };

    ws.onmessage = async (ev: MessageEvent) => {
      link.heard(performance.now());
      if (ev.data instanceof ArrayBuffer) {
        handleBinaryFrame(ev.data);
        return;
      }
      if (typeof ev.data !== 'string') return;
      try {
        const m = JSON.parse(ev.data) as Record<string, unknown>;
        if (m.type === 'approval_pending') {
          notifyApproval(true);
        } else if (m.type === 'hello') {
          notifyApproval(false);
          const iceList = Array.isArray(m.iceServers) ? (m.iceServers as RTCIceServer[]) : [];
          hostMeta = {
            platform: String(m.platform || ''),
            displays: Array.isArray(m.displays) ? (m.displays as RemoteDisplayInfo[]) : [],
            activeDisplayId: String(m.activeDisplayId || ''),
            accessibility: m.accessibility !== false,
            screenRecording: m.screenRecording !== false,
            codec: String(m.codec || 'h264'),
            webrtc: m.webrtc === true,
            h265: m.h265 === true,
            hostMuted: m.hostMuted === true,
            fileTransfer: m.fileTransfer !== false,
            iceServers: iceList,
          };
          pushStatusToParent();
          if (m.screenRecording === false) {
            srPost({
              type: 'sr-bridge-error',
              error: '对方 Mac 尚未授予「灵域」屏幕录制权限，请先在对方系统设置中勾选「灵域」',
            });
          } else if (hostMeta.webrtc && !userForcedJPEG && !rtcPC) {
            startWebRTC(hostMeta.iceServers).catch(() => {});
          }
        } else if (m.type === 'rtc_answer' && typeof m.sdp === 'string' && rtcPC) {
          const pc = rtcPC;
          if (m.codec === 'h265' || m.codec === 'h264') {
            rtcActiveCodec = m.codec;
            curCodec = m.codec;
          }
          try {
            await pc.setRemoteDescription({ type: 'answer', sdp: m.sdp });
            if (rtcPC !== pc) return;
            rtcRemoteDescSet = true;
            const queued = rtcPendingICE;
            rtcPendingICE = [];
            for (const cand of queued) {
              await pc.addIceCandidate(cand).catch(() => {});
            }
          } catch {
            if (rtcPC === pc) stopWebRTC(true);
          }
        } else if (m.type === 'ice_config') {
          if (Array.isArray(m.iceServers)) {
            hostMeta.iceServers = m.iceServers as RTCIceServer[];
            if (hostMeta.webrtc && !userForcedJPEG && !rtcVideoActive && !rtcPC) {
              startWebRTC(hostMeta.iceServers).catch(() => {});
            }
          }
        } else if (m.type === 'rtc_renegotiate') {
          if (Array.isArray(m.iceServers)) {
            hostMeta.iceServers = m.iceServers as RTCIceServer[];
          }
          // 主机切到 H.264 后，旧的 H.265 连接也可能请求降级，不要重开正在协商的同一档。
          if (m.codec === 'h264' && codecPref === 'h264' && rtcPC && !rtcRemoteDescSet) return;
          if (rtcRenegotiateCount >= 2) return;
          rtcRenegotiateCount++;
          if (m.codec === 'h264') {
            codecPref = 'h264';
            rtcActiveCodec = 'h264';
            pushStatusToParent();
          }
          if (hostMeta.webrtc && !userForcedJPEG) {
            startWebRTC(hostMeta.iceServers).catch(() => {});
          }
        } else if (m.type === 'rtc_ice' && m.candidate && rtcPC) {
          const cand = m.candidate as RTCIceCandidateInit;
          if (!rtcRemoteDescSet) {
            if (rtcPendingICE.length < 64) rtcPendingICE.push(cand);
          } else {
            rtcPC.addIceCandidate(cand).catch(() => {});
          }
        } else if (m.type === 'rtc_state' && rtcRemoteDescSet) {
          // 状态通知不带连接编号。新连接收到应答前，旧连接的 closed 不能终止本轮协商。
          // 本轮建连失败仍由 rtc_error、pc 自身状态和首帧超时处理。
          if (m.codec === 'h265' || m.codec === 'h264') {
            rtcActiveCodec = m.codec;
            if (rtcVideoActive) curCodec = m.codec;
          }
          if (typeof m.netType === 'string' && m.netType) {
            netTypeLabel = m.netType;
          }
          if (m.state === 'failed' || m.state === 'closed') {
            stopWebRTC(true);
          }
        } else if (m.type === 'rtc_error') {
          stopWebRTC(true);
        } else if (m.type === 'pong' && typeof m.t === 'number') {
          statRtt = Math.max(0, Date.now() - m.t);
        } else if (m.type === 'error' && m.error) {
          // Host reports this right before closing the WS (code 1000); keep it visible instead of the generic close text
          notifyApproval(false);
          hostFatalError = true;
          srPost({ type: 'sr-bridge-error', error: String(m.error), hostError: true });
        } else if (m.type === 'cursor') {
          remoteCursor = parseCursorMessage(m);
          applyCursor();
        } else if (m.type === 'clipboard' && typeof m.text === 'string' && m.text) {
          applyLocalClipboardFromHost(m.text);
        }
      } catch {
        // ignore malformed json
      }
    };

    ws.onclose = (ev: CloseEvent) => handleLinkClosed(ev.code);
  }

  function clearConnectTimer() {
    if (connectTimer) window.clearTimeout(connectTimer);
    connectTimer = null;
  }

  /** 对方已经没有回应：不等系统报断开（可能要几分钟），直接按断线处理并重连 */
  function dropDeadLink(sock: WebSocket) {
    if (ws !== sock) return;
    sock.onopen = null;
    sock.onmessage = null;
    sock.onclose = null;
    try {
      sock.close();
    } catch {
      // ignore
    }
    handleLinkClosed(1006);
  }

  function handleLinkClosed(code: number) {
    notifyApproval(false);
    wsConnected = false;
    clearConnectTimer();
    // 重连后对方可能换成了旧版本，先退回视频光标，等它重新通知
    remoteCursor = VIDEO_CURSOR;
    applyCursor();
    if (pingTimer) {
      window.clearInterval(pingTimer);
      pingTimer = null;
    }
    stopWebRTC(false);
    resetH264Decoder();
    lastFrameW = 0;
    lastFrameH = 0;
    statFrames = 0;
    statBytes = 0;
    if (hostFatalError && code === 1000) {
      return;
    }
    if (code === 4001 || code === 1000) {
      hostKicked = true;
      srPost({
        type: 'sr-bridge-error',
        kicked: code === 4001,
        error: code === 4001 ? '对方已主动断开远程控制会话' : '远程控制会话已关闭',
      });
      return;
    }
    // 告诉外层画面断了，由它显示「正在重新连接」；画面恢复后要重新通知一次
    videoReadySent = false;
    srPost({ type: 'sr-reconnecting' });
    reconnectTimer = window.setTimeout(connectWS, 1500);
    fetchFreshStatus();
  }

  window.setInterval(async () => {
    if (!wsConnected || hostKicked) return;
    if (rtcVideoActive) {
      const ok = await pollWebRTCStats();
      if (ok) return;
    }
    const now = performance.now();
    const dt = Math.max(0.2, (now - statLastTs) / 1000);
    const fps = Math.round(statFrames / dt);
    const mbps = (statBytes * 8) / dt / 1e6;
    statFrames = 0;
    statBytes = 0;
    statLastTs = now;
    srPost({
      type: 'sr-remote-stats',
      fps,
      mbps: Number(mbps.toFixed(2)),
      rtt: statRtt,
      frameMs: Number(statFrameMs.toFixed(1)),
      lossPct: 0,
      width: lastFrameW,
      height: lastFrameH,
      codec: curCodec,
      netType: netTypeLabel,
      audio: audioEnabled,
      audioNeedsGestureUnmute,
    });
  }, 1000);

  // ==================== Mouse, Wheel & Keyboard Input Forwarding ====================

  function normCoords(e: MouseEvent): { nx: number; ny: number } {
    const rect = activeSurface().getBoundingClientRect();
    if (!rect.width || !rect.height) return { nx: 0.5, ny: 0.5 };
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    return { nx, ny };
  }

  /** 把当前箭头样式应用到画面上；浏览器不认的写法赋值后不会生效，继续试下一种 */
  function applyCursor() {
    const candidates = cursorCss(remoteCursor, activeRemoteCursor, activeSurface().getBoundingClientRect().width);
    for (const el of [canvas, rtcVideo]) {
      for (const css of candidates) {
        el.style.cursor = '';
        el.style.cursor = css;
        if (el.style.cursor) break;
      }
    }
  }
  window.addEventListener('resize', applyCursor);
  rtcVideo.addEventListener('resize', applyCursor);

  // 移动消息走不重传的通道，还会限频，停下时最后一个位置可能没送到。
  // 停手后再用可靠通道补发一次，保证对方的鼠标停在正确的位置。
  let settleTimer: number | null = null;
  function cancelSettle() {
    if (settleTimer !== null) window.clearTimeout(settleTimer);
    settleTimer = null;
  }
  function settleMove(nx: number, ny: number) {
    cancelSettle();
    settleTimer = window.setTimeout(() => {
      settleTimer = null;
      sendCtrl({ type: 'mouse', ev: 'move', nx, ny, btn: 0 });
    }, 50);
  }

  function attachPointerSurface(el: HTMLElement) {
    el.addEventListener('pointermove', (e: PointerEvent) => {
      const now = performance.now();
      const { nx, ny } = normCoords(e);
      settleMove(nx, ny);
      const minInterval = moveDC && moveDC.readyState === 'open' ? 6 : 12;
      if (e.buttons === 0 && now - lastMoveSent < minInterval) return;
      lastMoveSent = now;
      sendMove({ type: 'mouse', ev: 'move', nx, ny, btn: 0 });
    });

    el.addEventListener('pointerdown', (e: PointerEvent) => {
      e.preventDefault();
      cancelSettle();
      focusInputTarget();
      unlockAudioOnGesture();
      if (rtcVideoActive && rtcVideo.paused) {
        rtcVideo.play().catch(() => {});
      }
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      const { nx, ny } = normCoords(e);
      sendCtrl({ type: 'mouse', ev: 'down', nx, ny, btn: e.button });
    });

    el.addEventListener('pointerup', (e: PointerEvent) => {
      e.preventDefault();
      cancelSettle();
      const { nx, ny } = normCoords(e);
      sendCtrl({ type: 'mouse', ev: 'up', nx, ny, btn: e.button });
    });

    el.addEventListener('contextmenu', (e) => e.preventDefault());

    el.addEventListener(
      'wheel',
      (e: WheelEvent) => {
        e.preventDefault();
        const { nx, ny } = normCoords(e);
        let dx = e.deltaX || 0;
        let dy = e.deltaY || 0;
        if (e.deltaMode === 1) {
          dx *= 24;
          dy *= 24;
        } else if (e.deltaMode === 2) {
          dx *= 240;
          dy *= 240;
        }
        sendCtrl({ type: 'wheel', nx, ny, dx: Math.round(dx), dy: Math.round(dy) });
      },
      { passive: false },
    );
  }

  attachPointerSurface(canvas);
  attachPointerSurface(rtcVideo);

  const pressedKeys = new Set<string>();

  function releaseAllKeys() {
    if (!pressedKeys.size) return;
    for (const code of pressedKeys) {
      sendCtrl({ type: 'key', ev: 'up', code, key: '', shift: false, ctrl: false, alt: false, meta: false });
    }
    pressedKeys.clear();
  }

  let imeComposing = false;
  let lastCompEndTs = 0;
  let pendingPrintableKey: Record<string, unknown> | null = null;
  const emittedViaInputCodes = new Set<string>();
  const composingDownCodes = new Set<string>();

  function isPostCompSuppressedCode(code: string): boolean {
    return (
      code === 'Enter' ||
      code === 'Space' ||
      code === 'Escape' ||
      (code.length === 6 && code.startsWith('Digit') && code >= 'Digit1' && code <= 'Digit9')
    );
  }

  function flushPendingPrintableKey() {
    if (!pendingPrintableKey) return;
    const kp = pendingPrintableKey;
    pendingPrintableKey = null;
    sendCtrl(kp);
    sendCtrl({ ...kp, ev: 'up' });
  }

  function clearInputTransientState() {
    pasteGen++;
    pasteHoldActive = false;
    pasteEventQueue = [];
    pendingPrintableKey = null;
    emittedViaInputCodes.clear();
    composingDownCodes.clear();
    releaseAllKeys();
  }

  window.addEventListener('blur', clearInputTransientState);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearInputTransientState();
  });

  window.addEventListener('keydown', (e: KeyboardEvent) => {
    unlockAudioOnGesture();
    if (e.ctrlKey && e.altKey && (e.code === 'KeyG' || e.key === 'g' || e.key === 'G')) {
      e.preventDefault();
      srPost({ type: 'sr-toggle-hide-bar' });
      return;
    }
    if (imeComposing || e.isComposing || e.keyCode === 229) {
      if (e.code) composingDownCodes.add(e.code);
      return;
    }
    // Suppress Safari/WKWebView/WebView2 trailing candidate-commit keys right after IME compositionend
    if (performance.now() - lastCompEndTs < 55 && isPostCompSuppressedCode(e.code || '')) {
      e.preventDefault();
      return;
    }

    const keyPayload = {
      type: 'key',
      ev: 'down',
      code: e.code || '',
      key: e.key || '',
      shift: !!e.shiftKey,
      ctrl: !!e.ctrlKey,
      alt: !!e.altKey,
      meta: !!e.metaKey,
    };

    // Allow macOS WKWebView & Windows WebView2 native Chinese/CJK IME to activate on imeSink:
    // NEVER call e.preventDefault() on unmodified printable keys when imeSink is focused!
    const isUnmodifiedPrintable =
      !pasteHoldActive &&
      document.activeElement === imeSink &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      e.code !== 'Space' &&
      (e.key.length === 1 || e.key === 'Process' || e.key === 'Dead' || e.key === 'Unidentified');
    if (isUnmodifiedPrintable) {
      if (e.key === 'Process' || e.key === 'Dead' || e.key === 'Unidentified') {
        // Let IME / dead-key composition produce the final character via input/compositionend
        pendingPrintableKey = null;
      } else {
        pendingPrintableKey = keyPayload;
      }
      return;
    }

    e.preventDefault();
    pendingPrintableKey = null;
    const isPasteCombo =
      ((e.metaKey || e.ctrlKey) && !e.altKey && (e.code === 'KeyV' || e.key === 'v' || e.key === 'V')) ||
      (e.shiftKey && e.code === 'Insert');
    const trackCode = e.code && e.code !== 'CapsLock' ? e.code : '';
    if (pasteHoldActive) {
      // Preserve strict FIFO ordering for all keys (including rapid Cmd+V or trailing Enter) while clipboard sync runs
      pasteEventQueue.push({ payload: keyPayload, trackCode, isUp: false });
      return;
    }
    if (trackCode) pressedKeys.add(trackCode);
    if (isPasteCombo && !e.repeat) {
      // Sync local clipboard FIRST (120ms bounded) and hold subsequent key events in FIFO queue
      pasteHoldActive = true;
      const myGen = ++pasteGen;
      pushLocalClipboardIfChanged(true).finally(() => {
        if (myGen !== pasteGen) return;
        sendCtrl(keyPayload);
        const queued = pasteEventQueue;
        pasteEventQueue = [];
        pasteHoldActive = false;
        for (const item of queued) {
          sendCtrl(item.payload);
          if (item.trackCode) {
            if (item.isUp) pressedKeys.delete(item.trackCode);
            else pressedKeys.add(item.trackCode);
          }
        }
      });
      return;
    }
    sendCtrl(keyPayload);
  });

  window.addEventListener('keyup', (e: KeyboardEvent) => {
    if (e.code && composingDownCodes.delete(e.code)) {
      return;
    }
    if (imeComposing || e.isComposing || e.keyCode === 229) return;
    if (performance.now() - lastCompEndTs < 55 && isPostCompSuppressedCode(e.code || '')) {
      e.preventDefault();
      return;
    }
    if (e.code && emittedViaInputCodes.delete(e.code)) {
      e.preventDefault();
      return;
    }
    if (pendingPrintableKey && pendingPrintableKey.code === e.code) {
      flushPendingPrintableKey();
      return;
    }
    e.preventDefault();
    const upPayload = {
      type: 'key',
      ev: 'up',
      code: e.code || '',
      key: e.key || '',
      shift: !!e.shiftKey,
      ctrl: !!e.ctrlKey,
      alt: !!e.altKey,
      meta: !!e.metaKey,
    };
    const trackCode = e.code && e.code !== 'CapsLock' ? e.code : '';
    if (pasteHoldActive) {
      pasteEventQueue.push({ payload: upPayload, trackCode, isUp: true });
      return;
    }
    if (trackCode) pressedKeys.delete(trackCode);
    sendCtrl(upPayload);
  });

  imeSink.addEventListener('compositionstart', () => {
    imeComposing = true;
    pendingPrintableKey = null;
  });
  imeSink.addEventListener('compositionend', (e: CompositionEvent) => {
    imeComposing = false;
    pendingPrintableKey = null;
    lastCompEndTs = performance.now();
    if (e.data) sendCtrl({ type: 'text', text: e.data });
    imeSink.value = '';
  });
  imeSink.addEventListener('input', (ev: Event) => {
    const ie = ev as InputEvent;
    if (imeComposing || ie.isComposing || ie.inputType === 'insertFromComposition') return;
    const val = imeSink.value;
    imeSink.value = '';
    if (!val) return;
    const kp = pendingPrintableKey;
    pendingPrintableKey = null;
    // Plain single ASCII printable char -> send physical keydown/keyup so terminals/editors get real keycodes
    if (kp && val.length === 1 && val.charCodeAt(0) >= 0x20 && val.charCodeAt(0) <= 0x7e) {
      if (typeof kp.code === 'string' && kp.code) emittedViaInputCodes.add(kp.code);
      sendCtrl(kp);
      sendCtrl({ ...kp, ev: 'up' });
    } else {
      // CJK full-width punctuation (，。！？) or multi-char text -> inject Unicode directly
      sendCtrl({ type: 'text', text: val });
    }
  });
  imeSink.addEventListener('paste', (e: ClipboardEvent) => {
    const txt = e.clipboardData?.getData('text/plain') || '';
    if (txt && txt.length <= 256 * 1024) {
      e.preventDefault();
      lastSyncedClipboard = txt;
      sendCtrl({ type: 'clipboard', text: txt });
      imeSink.value = '';
    }
  });

  // ==================== Drag-and-Drop & Bidirectional File Transfer ====================
  const dropOverlay = document.createElement('div');
  dropOverlay.id = 'dropOverlay';
  dropOverlay.innerHTML =
    '<div class="drop-title">松手将文件直接传输到对方桌面</div><div class="drop-sub">支持多文件拖拽上传，自动防重名，单文件上限 512 MB</div>';
  stage.appendChild(dropOverlay);

  const uploadToast = document.createElement('div');
  uploadToast.id = 'uploadToast';
  uploadToast.innerHTML =
    '<div class="ut-row"><span class="ut-name" id="utName">正在传输…</span><span class="ut-actions"><span id="utPct">0%</span><button type="button" class="ut-cancel" id="utCancel">取消</button></span></div><div class="ut-bar"><div class="ut-fill" id="utFill"></div></div>';
  stage.appendChild(uploadToast);
  const utName = uploadToast.querySelector('#utName') as HTMLElement;
  const utPct = uploadToast.querySelector('#utPct') as HTMLElement;
  const utFill = uploadToast.querySelector('#utFill') as HTMLElement;
  const utCancel = uploadToast.querySelector('#utCancel') as HTMLButtonElement;
  let uploadHideTimer: number | null = null;
  let activeUploadXHR: XMLHttpRequest | null = null;
  let uploadCanceled = false;
  let uploadRunning = false;
  const uploadQueue: Array<{ file: File; targetDir: string }> = [];

  function showUploadProgress(label: string, pct: number, autoHideMs = 0, showCancel = true) {
    if (uploadHideTimer) {
      window.clearTimeout(uploadHideTimer);
      uploadHideTimer = null;
    }
    utName.textContent = label;
    utPct.textContent = `${Math.max(0, Math.min(100, Math.round(pct)))}%`;
    utFill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
    utCancel.style.display = showCancel ? '' : 'none';
    uploadToast.classList.add('show');
    if (autoHideMs > 0) {
      uploadHideTimer = window.setTimeout(() => {
        uploadToast.classList.remove('show');
      }, autoHideMs);
    }
  }

  function cancelActiveUploads() {
    uploadCanceled = true;
    uploadQueue.length = 0;
    if (activeUploadXHR) {
      try {
        activeUploadXHR.abort();
      } catch {
        // ignore
      }
    }
  }
  utCancel.addEventListener('click', (e) => {
    e.stopPropagation();
    cancelActiveUploads();
  });

  function uploadSingleFile(
    file: File,
    targetDir: string,
    index: number,
    total: number,
  ): Promise<{ ok: boolean; aborted?: boolean; name?: string; dirLabel?: string; error?: string }> {
    const safeName = file.name || 'file';
    const prefix = total > 1 ? `(${index}/${total}) ` : '';
    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      activeUploadXHR = xhr;
      const qs = new URLSearchParams({ dir: targetDir || 'desktop', name: safeName });
      xhr.open('POST', `/api/files/upload?${qs.toString()}`);
      xhr.setRequestHeader('X-Filename', encodeURIComponent(safeName));
      xhr.upload.onprogress = (ev) => {
        const pct = ev.lengthComputable && ev.total > 0 ? (ev.loaded / ev.total) * 100 : 50;
        showUploadProgress(`正在发送 ${prefix}${safeName}`, pct, 0, true);
        srPost({ type: 'sr-file-upload-progress', name: safeName, pct: Math.round(pct), index, total });
      };
      xhr.onload = () => {
        if (activeUploadXHR === xhr) activeUploadXHR = null;
        try {
          const res = JSON.parse(xhr.responseText || '{}') as { ok?: boolean; name?: string; dirLabel?: string; error?: string };
          if (xhr.status >= 200 && xhr.status < 300 && res.ok) {
            resolve({ ok: true, name: res.name || safeName, dirLabel: res.dirLabel || '桌面' });
            return;
          }
          resolve({ ok: false, error: res.error || `上传失败 (HTTP ${xhr.status})` });
        } catch {
          resolve({ ok: false, error: `上传失败 (HTTP ${xhr.status})` });
        }
      };
      xhr.onabort = () => {
        if (activeUploadXHR === xhr) activeUploadXHR = null;
        resolve({ ok: false, aborted: true, error: '已取消文件上传' });
      };
      xhr.onerror = () => {
        if (activeUploadXHR === xhr) activeUploadXHR = null;
        resolve({ ok: false, error: '网络中断，文件传输失败' });
      };
      const fd = new FormData();
      fd.append('file', file, safeName);
      xhr.send(fd);
    });
  }

  async function drainUploadQueue() {
    if (uploadRunning) return;
    uploadRunning = true;
    uploadCanceled = false;
    let total = uploadQueue.length;
    let processed = 0;
    let okCount = 0;
    let failCount = 0;
    let lastDir = '桌面';
    let lastName = '';
    let lastErr = '';
    try {
      while (uploadQueue.length > 0 && !uploadCanceled) {
        total = Math.max(total, processed + uploadQueue.length);
        const item = uploadQueue.shift()!;
        processed++;
        const safeName = item.file.name || 'file';
        const prefix = total > 1 ? `(${processed}/${total}) ` : '';
        showUploadProgress(`正在发送 ${prefix}${safeName}`, 2, 0, true);
        srPost({ type: 'sr-file-upload-progress', name: safeName, pct: 2, index: processed, total });
        const res = await uploadSingleFile(item.file, item.targetDir, processed, total);
        if (res.aborted || uploadCanceled) {
          showUploadProgress('已取消文件上传', 0, 2000, false);
          srPost({ type: 'sr-file-uploaded', ok: false, aborted: true, error: '已取消文件上传' });
          return;
        }
        if (res.ok) {
          okCount++;
          lastDir = res.dirLabel || lastDir;
          lastName = res.name || safeName;
        } else {
          failCount++;
          lastErr = `${safeName}: ${res.error || '上传失败'}`;
        }
      }
      if (okCount > 0 && failCount === 0) {
        const summary = okCount === 1 ? `已发送到对方${lastDir}：${lastName}` : `已发送 ${okCount} 个文件到对方${lastDir}`;
        showUploadProgress(summary, 100, 2400, false);
        srPost({ type: 'sr-file-uploaded', ok: true, count: okCount, name: lastName, dirLabel: lastDir, msg: summary });
      } else if (okCount > 0 && failCount > 0) {
        const summary = `已发送 ${okCount} 个文件，${failCount} 个失败（${lastErr}）`;
        showUploadProgress(summary, 100, 3200, false);
        srPost({ type: 'sr-file-uploaded', ok: true, count: okCount, name: lastName, dirLabel: lastDir, msg: summary });
      } else if (failCount > 0) {
        showUploadProgress(`传输失败：${lastErr}`, 0, 2800, false);
        srPost({ type: 'sr-file-uploaded', ok: false, error: lastErr || '上传失败' });
      }
    } finally {
      uploadRunning = false;
      activeUploadXHR = null;
    }
  }

  function enqueueUploadFiles(files: FileList | File[], targetDir = 'desktop') {
    const arr = Array.from(files);
    if (!arr.length) return;
    for (const f of arr) {
      uploadQueue.push({ file: f, targetDir: targetDir || 'desktop' });
    }
    void drainUploadQueue();
  }

  function extractDroppedRegularFiles(dt: DataTransfer | null): { files: File[]; skippedDirs: number } {
    if (!dt) return { files: [], skippedDirs: 0 };
    const files: File[] = [];
    let skippedDirs = 0;
    if (dt.items && dt.items.length > 0) {
      for (const item of Array.from(dt.items)) {
        if (item.kind !== 'file') continue;
        const entry = (item as DataTransferItem & { webkitGetAsEntry?: () => { isDirectory?: boolean } | null }).webkitGetAsEntry?.();
        if (entry && entry.isDirectory) {
          skippedDirs++;
          continue;
        }
        const f = item.getAsFile();
        if (f) files.push(f);
      }
      if (files.length > 0 || skippedDirs > 0) {
        return { files, skippedDirs };
      }
    }
    return { files: Array.from(dt.files || []), skippedDirs: 0 };
  }

  let dragDepth = 0;
  let dragWatchdog: number | null = null;
  function clearDropOverlay() {
    dragDepth = 0;
    if (dragWatchdog) {
      window.clearTimeout(dragWatchdog);
      dragWatchdog = null;
    }
    dropOverlay.classList.remove('show');
  }
  function armDragWatchdog() {
    if (dragWatchdog) window.clearTimeout(dragWatchdog);
    dragWatchdog = window.setTimeout(clearDropOverlay, 450);
  }
  function hasDraggedFiles(e: DragEvent): boolean {
    const types = e.dataTransfer?.types;
    return !!types && Array.from(types).includes('Files');
  }
  window.addEventListener('dragenter', (e: DragEvent) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    dragDepth++;
    dropOverlay.classList.add('show');
    armDragWatchdog();
  });
  window.addEventListener('dragover', (e: DragEvent) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    dropOverlay.classList.add('show');
    armDragWatchdog();
  });
  window.addEventListener('dragleave', (e: DragEvent) => {
    if (dragDepth <= 0) return;
    e.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) clearDropOverlay();
  });
  window.addEventListener('dragend', clearDropOverlay);
  window.addEventListener('blur', clearDropOverlay);
  window.addEventListener('pointerdown', () => {
    if (dragDepth > 0 || dropOverlay.classList.contains('show')) clearDropOverlay();
  });
  window.addEventListener('drop', (e: DragEvent) => {
    if (!hasDraggedFiles(e)) {
      clearDropOverlay();
      return;
    }
    e.preventDefault();
    clearDropOverlay();
    const { files, skippedDirs } = extractDroppedRegularFiles(e.dataTransfer);
    if (skippedDirs > 0) {
      srPost({
        type: 'sr-toast',
        msg:
          files.length > 0
            ? `已跳过 ${skippedDirs} 个文件夹（暂不支持直接拖拽文件夹），正在上传其余 ${files.length} 个文件`
            : '暂不支持直接拖拽文件夹，请压缩为 ZIP 或选择文件上传',
        isErr: files.length === 0,
      });
    }
    if (files.length > 0) {
      enqueueUploadFiles(files, 'desktop');
    }
  });

  async function downloadRemoteFile(filePath: string, displayName?: string) {
    const label = displayName || filePath.split(/[\\/]/).pop() || '文件';
    const url = `/api/files/download?path=${encodeURIComponent(filePath)}&_dl=${Date.now()}`;
    try {
      const head = await fetch(url, { method: 'HEAD', cache: 'no-store' });
      if (!head.ok) {
        const msg =
          head.status === 401
            ? '远程会话已过期，请重连后再下载文件'
            : head.status === 403
              ? '无权访问该远端文件路径'
              : head.status === 404
                ? `远端文件不存在或已被移除：${label}`
                : `下载失败 (HTTP ${head.status})`;
        srPost({ type: 'sr-toast', msg, isErr: true });
        return;
      }
    } catch {
      srPost({ type: 'sr-toast', msg: '无法连接对方主机，文件下载失败', isErr: true });
      return;
    }
    // Use a per-download temporary hidden iframe so concurrent downloads never cancel one another
    const tmpFrame = document.createElement('iframe');
    tmpFrame.style.display = 'none';
    tmpFrame.setAttribute('aria-hidden', 'true');
    stage.appendChild(tmpFrame);
    tmpFrame.src = url;
    srPost({ type: 'sr-toast', msg: `开始下载：${label}` });
    window.setTimeout(() => {
      try {
        tmpFrame.remove();
      } catch {
        // ignore
      }
    }, 60000);
  }

  // ==================== Parent Control Center postMessage Bridge ====================
  window.addEventListener('message', (e: MessageEvent) => {
    if (!e || e.source !== window.parent || !isAllowedParentOrigin(e.origin)) return;
    verifiedParentOrigin = e.origin;
    const d = e.data as Record<string, unknown> | null;
    if (!d || typeof d.type !== 'string') return;
    if (d.type === 'sr-get-status') {
      fetchFreshStatus();
    } else if (d.type === 'sr-toggle-sound') {
      audioEnabled = typeof d.enabled === 'boolean' ? d.enabled : !audioEnabled;
      applyAudioMuteState(true);
      sendCtrl({ type: 'audio', enabled: audioEnabled });
      pushStatusToParent();
    } else if (d.type === 'sr-focus-stage') {
      focusInputTarget();
    } else if (d.type === 'sr-set-cursor-mode') {
      activeRemoteCursor = !!d.remoteCursor;
      applyCursor();
    } else if (d.type === 'sr-set-prefs' || d.type === 'sr-set-stream' || d.type === 'sr-set-codec') {
      const cfg: Record<string, unknown> = { type: 'config' };
      if (d.fps) {
        activeFps = Number(d.fps);
        cfg.fps = activeFps;
      }
      if (d.maxMbps) {
        activeMaxMbps = Number(d.maxMbps);
        cfg.maxMbps = activeMaxMbps;
      }
      if ('maxBitrateMbps' in d) {
        activeMaxMbps = d.maxBitrateMbps ? Number(d.maxBitrateMbps) : 28;
        cfg.maxMbps = activeMaxMbps;
      }
      let needRenegotiate = false;
      if (d.codec) {
        const c = String(d.codec).toLowerCase();
        if (c === 'h265' || c === 'hevc') {
          h264Failed = false;
          userForcedJPEG = false;
          if (!hostMeta.h265 || !viewerSupportsH265()) {
            srPost({
              type: 'sr-toast',
              msg: !hostMeta.h265
                ? '被控端硬件暂不支持 H.265 编码，已自动使用 H.264'
                : '当前控制端渲染环境暂不支持 H.265 WebRTC 解码，已自动使用 H.264',
            });
            codecPref = 'h264';
            cfg.codec = 'h264';
            needRenegotiate = true;
          } else {
            codecPref = 'h265';
            cfg.codec = 'h265';
            needRenegotiate = true;
          }
        } else if (c === 'h264') {
          h264Failed = false;
          codecPref = 'h264';
          cfg.codec = 'h264';
          userForcedJPEG = false;
          needRenegotiate = true;
        } else if (c === 'auto') {
          h264Failed = false;
          codecPref = 'auto';
          cfg.codec = hostMeta.h265 && viewerSupportsH265() ? 'h265' : 'h264';
          userForcedJPEG = false;
          needRenegotiate = true;
        } else if (c === 'jpeg') {
          codecPref = 'jpeg';
          cfg.codec = 'jpeg';
          userForcedJPEG = true;
          stopWebRTC(true);
        }
      }
      if (d.quality) cfg.quality = Number(d.quality);
      // Send non-codec stream settings over WS when renegotiating so dying ctrlDC cannot drop them
      if (needRenegotiate && hostMeta.webrtc) {
        if (Object.keys(cfg).length > 1) wsSend(cfg);
        rtcRenegotiateCount = 0;
        startWebRTC(hostMeta.iceServers).catch(() => {});
      } else if (Object.keys(cfg).length > 1) {
        sendCtrl(cfg);
        if (needRenegotiate) sendCtrl({ type: 'keyframe' });
      }
      pushStatusToParent();
    } else if (d.type === 'sr-set-view-mode' || d.type === 'sr-set-view') {
      const raw = String(d.mode || d.viewMode || 'fit');
      viewMode = raw === 'cover' || raw === 'actual' ? raw : 'fit';
      stage.className = viewMode === 'cover' ? 'mode-cover' : viewMode === 'actual' ? 'mode-actual' : '';
      fitSurfaceCSS();
    } else if (d.type === 'sr-switch-display' && d.displayId) {
      sendCtrl({ type: 'config', displayId: String(d.displayId) });
    } else if (d.type === 'sr-step-display') {
      const list = Array.isArray(hostMeta.displays) ? hostMeta.displays : [];
      if (list.length > 1) {
        const curIdx = Math.max(
          0,
          list.findIndex((x) => x.id === hostMeta.activeDisplayId),
        );
        const delta = Number(d.delta) || 1;
        const next = list[(curIdx + delta + list.length) % list.length];
        if (next && next.id) {
          hostMeta.activeDisplayId = next.id;
          sendCtrl({ type: 'config', displayId: String(next.id) });
          pushStatusToParent();
        }
      }
    } else if (d.type === 'sr-set-display-mode' || d.type === 'sr-set-mode') {
      const id = String(d.displayId || hostMeta.activeDisplayId || '1');
      fetch(`/api/displays/${encodeURIComponent(id)}/mode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          width: Number(d.width) || 0,
          height: Number(d.height) || 0,
          refreshHz: Number(d.refreshHz) || 0,
          hiDPI: !!d.hiDPI,
          restore: !!d.restore,
        }),
      })
        .then((r) => r.json().catch(() => ({})))
        .then((res: { ok?: boolean; msg?: string; error?: string }) => {
          if (res && res.ok) {
            srPost({ type: 'sr-mode-applied', ok: true, msg: res.msg || '已切换画面分辨率' });
            window.setTimeout(fetchFreshStatus, 500);
          } else {
            srPost({ type: 'sr-mode-applied', ok: false, error: res?.error || '切换分辨率失败' });
          }
        })
        .catch(() => {
          srPost({ type: 'sr-mode-applied', ok: false, error: '切换分辨率请求失败' });
        });
    } else if (d.type === 'sr-create-virtual-display') {
      const silentErr = !!d.auto;
      fetch('/api/displays', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          width: Number(d.width) || 1512,
          height: Number(d.height) || 944,
          refreshHz: Number(d.refreshHz) || 60,
          hiDPI: d.hiDPI !== false,
          mirror: d.mirror !== false,
        }),
      })
        .then((r) => r.json().catch(() => ({})))
        .then((res: { ok?: boolean; msg?: string; error?: string }) => {
          if (res && res.ok) {
            srPost({
              type: 'sr-mode-applied',
              ok: true,
              msg: silentErr
                ? `检测到对方为 1x 低分屏，${res.msg || '已自动启用 Retina 2x 超级屏'}`
                : res.msg || '已启用 Retina 2x 超级屏',
            });
            window.setTimeout(fetchFreshStatus, 500);
          } else if (!silentErr) {
            srPost({ type: 'sr-mode-applied', ok: false, error: res?.error || '创建 Retina 超级屏失败' });
          }
        })
        .catch(() => {
          if (!silentErr) {
            srPost({ type: 'sr-mode-applied', ok: false, error: '创建 Retina 超级屏请求失败' });
          }
        });
    } else if (d.type === 'sr-destroy-virtual-display') {
      fetch('/api/displays', { method: 'DELETE' })
        .then((r) => r.json().catch(() => ({})))
        .then((res: { ok?: boolean; msg?: string; error?: string }) => {
          if (res && res.ok) {
            srPost({ type: 'sr-mode-applied', ok: true, msg: res.msg || '已关闭超级屏并恢复原始显示' });
            window.setTimeout(fetchFreshStatus, 500);
          } else {
            srPost({ type: 'sr-mode-applied', ok: false, error: res?.error || '关闭超级屏失败' });
          }
        })
        .catch(() => {
          srPost({ type: 'sr-mode-applied', ok: false, error: '关闭超级屏请求失败' });
        });
    } else if (d.type === 'sr-send-key' && Array.isArray(d.keys)) {
      const keys = d.keys.map(String);
      const curMods = { shift: false, ctrl: false, alt: false, meta: false };
      const applyMod = (k: string, on: boolean) => {
        if (k === 'ShiftLeft' || k === 'ShiftRight') curMods.shift = on;
        else if (k === 'ControlLeft' || k === 'ControlRight') curMods.ctrl = on;
        else if (k === 'AltLeft' || k === 'AltRight') curMods.alt = on;
        else if (k === 'MetaLeft' || k === 'MetaRight') curMods.meta = on;
      };
      for (const k of keys) {
        applyMod(k, true);
        sendCtrl({ type: 'key', ev: 'down', code: k, key: '', ...curMods });
      }
      window.setTimeout(() => {
        for (let i = keys.length - 1; i >= 0; i--) {
          applyMod(keys[i], false);
          sendCtrl({ type: 'key', ev: 'up', code: keys[i], key: '', ...curMods });
        }
      }, 45);
    } else if (d.type === 'sr-set-auto-lock') {
      activeAutoLock = !!d.enabled;
      sendCtrl({ type: 'config', autoLockOnDisconnect: activeAutoLock });
    } else if (d.type === 'sr-host-op' && d.op) {
      fetch('/sr-host-op', {
        method: 'POST',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ op: d.op }),
      })
        .then((r) => r.json().catch(() => ({})))
        .then((res: { ok?: boolean; error?: string }) => {
          srPost({ type: 'sr-host-op-result', op: d.op, ok: !!(res && res.ok), error: res?.error || '' });
        })
        .catch(() => {
          srPost({ type: 'sr-host-op-result', op: d.op, ok: false, error: '指令发送失败' });
        });
    } else if (d.type === 'sr-clipboard-sync') {
      const txt = typeof d.text === 'string' ? d.text : '';
      if (txt) lastSyncedClipboard = txt;
      sendCtrl({ type: 'clipboard', text: txt });
    } else if (d.type === 'sr-local-clipboard-reply') {
      const reqId = Number(d.reqId);
      const cb = pendingClipReqs.get(reqId);
      if (cb) {
        cb(d.ok === false ? null : typeof d.text === 'string' ? d.text : '');
      }
    } else if (d.type === 'sr-transfer' && e.ports[0]) {
      void serveCopy(e.ports[0], d.req as CopyRequest);
    } else if (d.type === 'sr-file-list') {
      const dir = typeof d.dir === 'string' ? d.dir : 'desktop';
      fetch(`/api/files/list?dir=${encodeURIComponent(dir)}`, { cache: 'no-store' })
        .then((r) => r.json().catch(() => ({ ok: false, error: '解析目录失败' })))
        .then((res) => {
          srPost({ ...res, type: 'sr-file-list-result', requestId: d.requestId, transferRPC: true });
        })
        .catch(() => {
          srPost({ type: 'sr-file-list-result', requestId: d.requestId, ok: false, error: '获取远端文件列表失败' });
        });
    } else if (d.type === 'sr-file-upload-files' && Array.isArray(d.files)) {
      const files = (d.files as unknown[]).filter((x): x is File => x instanceof File || (typeof Blob !== 'undefined' && x instanceof Blob));
      srPost({ type: 'sr-file-upload-ack', count: files.length });
      if (files.length > 0) {
        enqueueUploadFiles(files, typeof d.dir === 'string' && d.dir ? d.dir : 'desktop');
      }
    } else if (d.type === 'sr-file-upload-cancel') {
      cancelActiveUploads();
    } else if (d.type === 'sr-file-download' && typeof d.path === 'string' && d.path) {
      void downloadRemoteFile(d.path, typeof d.name === 'string' ? d.name : undefined);
    }
  });

  connectWS();
})();
