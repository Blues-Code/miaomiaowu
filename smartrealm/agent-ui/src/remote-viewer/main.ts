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
}

interface PendingTilePkt {
  codec: number;
  payload: Uint8Array<ArrayBuffer>;
  w: number;
  h: number;
  tileCount: number;
}

(() => {
  const stageEl = document.getElementById('stage');
  const canvasEl = document.getElementById('screen') as HTMLCanvasElement | null;
  const imeSinkEl = document.getElementById('imeSink') as HTMLTextAreaElement | null;
  if (!stageEl || !canvasEl || !imeSinkEl) return;

  const stage = stageEl;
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
  };
  let curCodec: 'h264' | 'jpeg' = 'jpeg';
  let h264Decoder: VideoDecoder | null = null;
  let h264Configured = false;
  let h264NeedKey = true;
  let h264Failed = false;
  let h264ErrCount = 0;
  let h264NoOutputTimer: number | null = null;
  let h264AvccKey = '';
  let lastKeyframeReqTs = 0;
  let viewMode: 'fit' | 'cover' | 'actual' = 'fit';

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

  function requestKeyframe() {
    const now = performance.now();
    if (now - lastKeyframeReqTs < 400) return;
    lastKeyframeReqTs = now;
    wsSend({ type: 'keyframe' });
  }

  async function detectH264Support(): Promise<boolean> {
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
    wsSend({ type: 'config', codec: 'jpeg', quality: 68, fps: 30 });
    wsSend({ type: 'keyframe' });
  }

  function fitCanvasCSS() {
    if (viewMode === 'actual') {
      canvas.style.width = `${canvas.width}px`;
      canvas.style.height = `${canvas.height}px`;
      return;
    }
    if (viewMode === 'cover') {
      canvas.style.width = '100%';
      canvas.style.height = '100%';
      return;
    }
    const sw = stage.clientWidth || window.innerWidth;
    const sh = stage.clientHeight || window.innerHeight;
    if (!canvas.width || !canvas.height || !sw || !sh) return;
    const r = Math.min(sw / canvas.width, sh / canvas.height);
    canvas.style.width = `${Math.max(1, Math.floor(canvas.width * r))}px`;
    canvas.style.height = `${Math.max(1, Math.floor(canvas.height * r))}px`;
  }
  window.addEventListener('resize', fitCanvasCSS);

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
            const fw = frame.displayWidth || frame.codedWidth || w;
            const fh = frame.displayHeight || frame.codedHeight || h;
            if (canvas.width !== fw || canvas.height !== fh) {
              canvas.width = fw;
              canvas.height = fh;
              fitCanvasCSS();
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
      const fw = bmp.width || w;
      const fh = bmp.height || h;
      if (canvas.width !== fw || canvas.height !== fh) {
        canvas.width = fw;
        canvas.height = fh;
        fitCanvasCSS();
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
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      fitCanvasCSS();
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
          if (!videoReadySent && !h264Failed) fallbackToJPEG('h264-no-output');
        }, 1500);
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
    });
  }

  function mapTransportLabel(t: string): string {
    if (t === 'p2p') return '公网 P2P 直连';
    if (t === 'relay') return '国内 443 加密中继';
    if (t === 'mesh') return '组网直连';
    return netTypeLabel;
  }

  async function fetchFreshStatus() {
    try {
      const r = await fetch('/api/status', { cache: 'no-store' });
      if (!r.ok) return;
      const tr = r.headers.get('X-SR-Transport') || '';
      if (tr) netTypeLabel = mapTransportLabel(tr.toLowerCase());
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
        wsSend({ type: 'ping', t: Date.now() });
      }, 2000);
      wsSend({ type: 'ping', t: Date.now() });
      fetchFreshStatus();
    };

    ws.onmessage = (ev: MessageEvent) => {
      if (ev.data instanceof ArrayBuffer) {
        handleBinaryFrame(ev.data);
        return;
      }
      if (typeof ev.data !== 'string') return;
      try {
        const m = JSON.parse(ev.data) as Record<string, unknown>;
        if (m.type === 'hello') {
          hostMeta = {
            platform: String(m.platform || ''),
            displays: Array.isArray(m.displays) ? (m.displays as RemoteDisplayInfo[]) : [],
            activeDisplayId: String(m.activeDisplayId || ''),
            accessibility: m.accessibility !== false,
            screenRecording: m.screenRecording !== false,
            codec: String(m.codec || 'h264'),
          };
          pushStatusToParent();
          if (m.screenRecording === false) {
            srPost({
              type: 'sr-bridge-error',
              error: '对方 Mac 尚未授予「灵域」屏幕录制权限，请先在对方系统设置中勾选「灵域」',
            });
          }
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
      resetH264Decoder();
      if (ev.code === 1000) return;
      reconnectTimer = window.setTimeout(connectWS, 1500);
    };
  }

  window.setInterval(() => {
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
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return { nx: 0.5, ny: 0.5 };
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    return { nx, ny };
  }

  canvas.addEventListener('pointermove', (e: PointerEvent) => {
    const now = performance.now();
    if (e.buttons === 0 && now - lastMoveSent < 12) return;
    lastMoveSent = now;
    const { nx, ny } = normCoords(e);
    wsSend({ type: 'mouse', ev: 'move', nx, ny, btn: 0 });
  });

  canvas.addEventListener('pointerdown', (e: PointerEvent) => {
    e.preventDefault();
    canvas.focus({ preventScroll: true });
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    const { nx, ny } = normCoords(e);
    wsSend({ type: 'mouse', ev: 'down', nx, ny, btn: e.button });
  });

  canvas.addEventListener('pointerup', (e: PointerEvent) => {
    e.preventDefault();
    const { nx, ny } = normCoords(e);
    wsSend({ type: 'mouse', ev: 'up', nx, ny, btn: e.button });
  });

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  canvas.addEventListener(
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
      wsSend({ type: 'wheel', nx, ny, dx: Math.round(dx), dy: Math.round(dy) });
    },
    { passive: false },
  );

  const pressedKeys = new Set<string>();

  function releaseAllKeys() {
    if (!pressedKeys.size) return;
    for (const code of pressedKeys) {
      wsSend({ type: 'key', ev: 'up', code, key: '', shift: false, ctrl: false, alt: false, meta: false });
    }
    pressedKeys.clear();
  }

  window.addEventListener('blur', releaseAllKeys);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) releaseAllKeys();
  });

  window.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.ctrlKey && e.altKey && (e.code === 'KeyG' || e.key === 'g' || e.key === 'G')) {
      e.preventDefault();
      srPost({ type: 'sr-toggle-hide-bar' });
      return;
    }
    if (e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    if (e.code) pressedKeys.add(e.code);
    wsSend({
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
    wsSend({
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
    if (e.data) wsSend({ type: 'text', text: e.data });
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
    } else if (d.type === 'sr-focus-stage') {
      try {
        canvas.focus({ preventScroll: true });
      } catch {
        // ignore
      }
    } else if (d.type === 'sr-set-cursor-mode') {
      canvas.style.cursor = d.remoteCursor ? 'none' : 'default';
    } else if (d.type === 'sr-set-prefs' || d.type === 'sr-set-stream' || d.type === 'sr-set-codec') {
      const cfg: Record<string, unknown> = { type: 'config' };
      if (d.fps) cfg.fps = Number(d.fps);
      if (d.maxMbps) cfg.maxMbps = Number(d.maxMbps);
      if (d.maxBitrateMbps) cfg.maxMbps = Number(d.maxBitrateMbps);
      if (d.codec) {
        const c = String(d.codec).toLowerCase();
        if (c === 'h264' || c === 'auto' || c === 'h265') cfg.codec = 'h264';
        else if (c === 'jpeg') cfg.codec = 'jpeg';
      }
      if (d.quality) cfg.quality = Number(d.quality);
      wsSend(cfg);
    } else if (d.type === 'sr-set-view-mode' || d.type === 'sr-set-view') {
      const raw = String(d.mode || d.viewMode || 'fit');
      viewMode = raw === 'cover' || raw === 'actual' ? raw : 'fit';
      stage.className = viewMode === 'cover' ? 'mode-cover' : viewMode === 'actual' ? 'mode-actual' : '';
      fitCanvasCSS();
    } else if (d.type === 'sr-switch-display' && d.displayId) {
      wsSend({ type: 'config', displayId: String(d.displayId) });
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
          wsSend({ type: 'config', displayId: String(next.id) });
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
      for (const k of keys) wsSend({ type: 'key', ev: 'down', code: k, key: '' });
      window.setTimeout(() => {
        for (let i = keys.length - 1; i >= 0; i--) wsSend({ type: 'key', ev: 'up', code: keys[i], key: '' });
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
      wsSend({ type: 'clipboard', text: typeof d.text === 'string' ? d.text : '' });
    }
  });

  connectWS();
})();
