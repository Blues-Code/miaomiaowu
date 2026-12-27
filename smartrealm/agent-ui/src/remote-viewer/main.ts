import './styles.css';
import { annexBToAVCC } from './avcc';
import type { RemoteDisplayInfo } from '../shared/types';

interface HostMeta {
  platform: string;
  displays: RemoteDisplayInfo[];
  activeDisplayId: string;
  accessibility: boolean;
  screenRecording: boolean;
  codec: string;
  webrtc: boolean;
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
  let videoReadySent = false;
  let hostMeta: HostMeta = {
    platform: '',
    displays: [],
    activeDisplayId: '',
    accessibility: true,
    screenRecording: true,
    codec: 'h264',
    webrtc: false,
    iceServers: [],
  };
  let curCodec: 'h264' | 'jpeg' = 'jpeg';
  let userForcedJPEG = false;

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

  function srPost(msg: Record<string, unknown>) {
    try {
      if (window.parent && window.parent !== window) window.parent.postMessage(msg, '*');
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
    curCodec = 'h264';
    lastFrameW = w;
    lastFrameH = h;
    // Free legacy WebCodecs decoder and suppress duplicate WS video frames immediately
    resetH264Decoder();
    canvas.style.display = 'none';
    rtcVideo.classList.remove('rtc-standby');
    fitSurfaceCSS();
    applyAudioMuteState(false);
    try {
      rtcVideo.focus({ preventScroll: true });
    } catch {
      // ignore
    }
    wsSend({ type: 'rtc_active', active: true });
    sendCtrl({ type: 'audio', enabled: audioEnabled });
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
    try {
      const m = JSON.parse(raw) as Record<string, unknown>;
      if (m.type === 'pong' && typeof m.t === 'number') {
        statRtt = Math.max(0, Date.now() - m.t);
      } else if (m.type === 'clipboard' && typeof m.text === 'string' && m.text) {
        try {
          navigator.clipboard?.writeText(m.text);
        } catch {
          // ignore
        }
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
      pc.addTransceiver('video', { direction: 'recvonly' });
      pc.addTransceiver('audio', { direction: 'recvonly' });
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
      wsSend({ type: 'rtc_offer', sdp: offer.sdp || '' });
    } catch {
      stopWebRTC(false);
    }
  }

  async function pollWebRTCStats(): Promise<boolean> {
    if (!rtcPC || !rtcVideoActive) return false;
    try {
      const report = await rtcPC.getStats();
      const now = performance.now();
      const dt = rtcPrevStatsTs > 0 ? Math.max(0.2, (now - rtcPrevStatsTs) / 1000) : 1.0;

      let bytesRecv = 0;
      let framesDecoded = 0;
      let totalDecodeTime = 0;
      let reportedFps = 0;
      let pktsRecv = 0;
      let pktsLost = 0;
      let pairRttMs = -1;
      let selectedLocalId = '';
      let selectedRemoteId = '';
      const candTypes = new Map<string, string>();

      report.forEach((st: Record<string, unknown>) => {
        const t = st.type;
        if (t === 'inbound-rtp' && (st.kind === 'video' || st.mediaType === 'video')) {
          bytesRecv = Number(st.bytesReceived) || 0;
          framesDecoded = Number(st.framesDecoded) || 0;
          totalDecodeTime = Number(st.totalDecodeTime) || 0;
          reportedFps = Number(st.framesPerSecond) || 0;
          pktsRecv = Number(st.packetsReceived) || 0;
          pktsLost = Number(st.packetsLost) || 0;
        } else if (t === 'candidate-pair' && (st.nominated || st.selected) && st.state === 'succeeded') {
          if (typeof st.currentRoundTripTime === 'number' && st.currentRoundTripTime >= 0) {
            pairRttMs = Math.round(st.currentRoundTripTime * 1000);
          }
          selectedLocalId = String(st.localCandidateId || '');
          selectedRemoteId = String(st.remoteCandidateId || '');
        } else if (t === 'local-candidate' || t === 'remote-candidate') {
          if (typeof st.id === 'string' && typeof st.candidateType === 'string') {
            candTypes.set(st.id, st.candidateType);
          }
        }
      });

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
        codec: 'h264',
        netType: netTypeLabel,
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
    });
  }

  function mapTransportLabel(t: string): string {
    if (t === 'p2p') return '公网 P2P 直连';
    if (t === 'relay') return '国内 443 加密中继';
    if (t === 'mesh') return '组网直连';
    return wsTransportFallbackLabel;
  }

  async function fetchFreshStatus() {
    try {
      const r = await fetch('/api/status', { cache: 'no-store' });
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
      pushStatusToParent();
    } catch {
      // ignore transient status poll errors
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
    ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';

    ws.onopen = () => {
      h264ErrCount = 0;
      h264NeedKey = true;
      const dpr = Math.max(1, window.devicePixelRatio || 1);
      wsSend({
        type: 'hello',
        codecs: canH264 ? ['h264', 'jpeg'] : ['jpeg'],
        fps: 60,
        maxMbps: 12,
        maxWidth: Math.min(3840, Math.round((window.innerWidth || 1440) * dpr)),
        maxHeight: Math.min(2160, Math.round((window.innerHeight || 900) * dpr)),
      });
      if (pingTimer) window.clearInterval(pingTimer);
      pingTimer = window.setInterval(() => {
        sendCtrl({ type: 'ping', t: Date.now() });
      }, 2000);
      sendCtrl({ type: 'ping', t: Date.now() });
      fetchFreshStatus();
    };

    ws.onmessage = async (ev: MessageEvent) => {
      if (ev.data instanceof ArrayBuffer) {
        handleBinaryFrame(ev.data);
        return;
      }
      if (typeof ev.data !== 'string') return;
      try {
        const m = JSON.parse(ev.data) as Record<string, unknown>;
        if (m.type === 'hello') {
          const iceList = Array.isArray(m.iceServers) ? (m.iceServers as RTCIceServer[]) : [];
          hostMeta = {
            platform: String(m.platform || ''),
            displays: Array.isArray(m.displays) ? (m.displays as RemoteDisplayInfo[]) : [],
            activeDisplayId: String(m.activeDisplayId || ''),
            accessibility: m.accessibility !== false,
            screenRecording: m.screenRecording !== false,
            codec: String(m.codec || 'h264'),
            webrtc: m.webrtc === true,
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
            stopWebRTC(true);
          }
        } else if (m.type === 'rtc_ice' && m.candidate && rtcPC) {
          const cand = m.candidate as RTCIceCandidateInit;
          if (!rtcRemoteDescSet) {
            if (rtcPendingICE.length < 64) rtcPendingICE.push(cand);
          } else {
            rtcPC.addIceCandidate(cand).catch(() => {});
          }
        } else if (m.type === 'rtc_state') {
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
          srPost({ type: 'sr-bridge-error', error: String(m.error) });
        } else if (m.type === 'clipboard' && typeof m.text === 'string' && m.text) {
          try {
            navigator.clipboard?.writeText(m.text);
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore malformed json
      }
    };

    ws.onclose = (ev: CloseEvent) => {
      if (pingTimer) {
        window.clearInterval(pingTimer);
        pingTimer = null;
      }
      stopWebRTC(false);
      resetH264Decoder();
      if (ev.code === 1000) return;
      reconnectTimer = window.setTimeout(connectWS, 1500);
    };
  }

  window.setInterval(async () => {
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

  function attachPointerSurface(el: HTMLElement) {
    el.addEventListener('pointermove', (e: PointerEvent) => {
      const now = performance.now();
      const minInterval = moveDC && moveDC.readyState === 'open' ? 6 : 12;
      if (e.buttons === 0 && now - lastMoveSent < minInterval) return;
      lastMoveSent = now;
      const { nx, ny } = normCoords(e);
      sendMove({ type: 'mouse', ev: 'move', nx, ny, btn: 0 });
    });

    el.addEventListener('pointerdown', (e: PointerEvent) => {
      e.preventDefault();
      el.focus({ preventScroll: true });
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

  window.addEventListener('blur', releaseAllKeys);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) releaseAllKeys();
  });

  window.addEventListener('keydown', (e: KeyboardEvent) => {
    unlockAudioOnGesture();
    if (e.ctrlKey && e.altKey && (e.code === 'KeyG' || e.key === 'g' || e.key === 'G')) {
      e.preventDefault();
      srPost({ type: 'sr-toggle-hide-bar' });
      return;
    }
    if (e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    if (e.code) pressedKeys.add(e.code);
    sendCtrl({
      type: 'key',
      ev: 'down',
      code: e.code || '',
      key: e.key || '',
      shift: !!e.shiftKey,
      ctrl: !!e.ctrlKey,
      alt: !!e.altKey,
      meta: !!e.metaKey,
    });
  });

  window.addEventListener('keyup', (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    if (e.code) pressedKeys.delete(e.code);
    sendCtrl({
      type: 'key',
      ev: 'up',
      code: e.code || '',
      key: e.key || '',
      shift: !!e.shiftKey,
      ctrl: !!e.ctrlKey,
      alt: !!e.altKey,
      meta: !!e.metaKey,
    });
  });

  imeSink.addEventListener('compositionend', (e: CompositionEvent) => {
    if (e.data) sendCtrl({ type: 'text', text: e.data });
    imeSink.value = '';
  });

  // ==================== Parent Control Center postMessage Bridge ====================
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

  window.addEventListener('message', (e: MessageEvent) => {
    if (!e || e.source !== window.parent || !isAllowedParentOrigin(e.origin)) return;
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
      try {
        activeSurface().focus({ preventScroll: true });
      } catch {
        // ignore
      }
    } else if (d.type === 'sr-set-cursor-mode') {
      const cur = d.remoteCursor ? 'none' : 'default';
      canvas.style.cursor = cur;
      rtcVideo.style.cursor = cur;
    } else if (d.type === 'sr-set-prefs' || d.type === 'sr-set-stream' || d.type === 'sr-set-codec') {
      const cfg: Record<string, unknown> = { type: 'config' };
      if (d.fps) cfg.fps = Number(d.fps);
      if (d.maxMbps) cfg.maxMbps = Number(d.maxMbps);
      if (d.maxBitrateMbps) cfg.maxMbps = Number(d.maxBitrateMbps);
      if (d.codec) {
        const c = String(d.codec).toLowerCase();
        if (c === 'h264' || c === 'auto' || c === 'h265') {
          cfg.codec = 'h264';
          userForcedJPEG = false;
          if (hostMeta.webrtc && !rtcPC) startWebRTC(hostMeta.iceServers).catch(() => {});
        } else if (c === 'jpeg') {
          cfg.codec = 'jpeg';
          userForcedJPEG = true;
          stopWebRTC(true);
        }
      }
      if (d.quality) cfg.quality = Number(d.quality);
      sendCtrl(cfg);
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
          width: Number(d.width) || 1920,
          height: Number(d.height) || 1080,
          refreshHz: Number(d.refreshHz) || 60,
          hiDPI: !!d.hiDPI,
          restore: !!d.restore,
        }),
      })
        .then((r) => r.json().catch(() => ({})))
        .then((res: { ok?: boolean; error?: string }) => {
          if (res && res.ok) {
            srPost({ type: 'sr-mode-applied', ok: true, msg: '已切换画面分辨率' });
            window.setTimeout(fetchFreshStatus, 500);
          } else {
            srPost({ type: 'sr-mode-applied', ok: false, error: res?.error || '切换分辨率失败' });
          }
        })
        .catch(() => {
          srPost({ type: 'sr-mode-applied', ok: false, error: '切换分辨率请求失败' });
        });
    } else if (d.type === 'sr-send-key' && Array.isArray(d.keys)) {
      const keys = d.keys.map(String);
      for (const k of keys) sendCtrl({ type: 'key', ev: 'down', code: k, key: '' });
      window.setTimeout(() => {
        for (let i = keys.length - 1; i >= 0; i--) sendCtrl({ type: 'key', ev: 'up', code: keys[i], key: '' });
      }, 45);
    } else if (d.type === 'sr-host-op' && d.op) {
      fetch('/sr-host-op', {
        method: 'POST',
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
      sendCtrl({ type: 'clipboard', text: typeof d.text === 'string' ? d.text : '' });
    }
  });

  connectWS();
})();
