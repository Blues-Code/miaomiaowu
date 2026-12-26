import './styles.css';
import { annexBToAVCC } from './avcc';

(() => {
  const stage = document.getElementById('stage');
  const canvas = document.getElementById('screen');
  const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
  const imeSink = document.getElementById('imeSink');

  let ws = null;
  let reconnectTimer = null;
  let pingTimer = null;
  let statsTimer = null;
  let videoReadySent = false;
  let hostMeta = { platform: '', displays: [], activeDisplayId: '', accessibility: true, screenRecording: true, codec: 'h264' };
  let curCodec = 'jpeg';
  let h264Decoder = null;
  let h264Configured = false;
  let h264NeedKey = true;
  let h264Failed = false;
  let h264ErrCount = 0;
  let h264NoOutputTimer = null;
  let h264AvccKey = '';
  let lastKeyframeReqTs = 0;
  let viewMode = 'fit';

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
  let pendingTilePkt = null;

  function srPost(msg) {
    try { if (window.parent && window.parent !== window) window.parent.postMessage(msg, '*'); } catch (_) {}
  }

  function wsSend(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify(obj)); } catch (_) {}
    }
  }

  function requestKeyframe() {
    const now = performance.now();
    if (now - lastKeyframeReqTs < 400) return;
    lastKeyframeReqTs = now;
    wsSend({ type: 'keyframe' });
  }

  async function detectH264Support() {
    if (h264Failed || typeof VideoDecoder === 'undefined') return false;
    try {
      const res = await VideoDecoder.isConfigSupported({
        codec: 'avc1.4D4028',
        optimizeForLatency: true
      });
      if (res && res.supported) return true;
      const res2 = await VideoDecoder.isConfigSupported({
        codec: 'avc1.42E01F',
        optimizeForLatency: true
      });
      return !!(res2 && res2.supported);
    } catch (_) {
      return false;
    }
  }

  function resetH264Decoder() {
    if (h264NoOutputTimer) { clearTimeout(h264NoOutputTimer); h264NoOutputTimer = null; }
    if (h264Decoder) {
      try { h264Decoder.close(); } catch (_) {}
      h264Decoder = null;
    }
    h264Configured = false;
    h264NeedKey = true;
    h264AvccKey = '';
  }

  function fallbackToJPEG(reason) {
    h264Failed = true;
    resetH264Decoder();
    curCodec = 'jpeg';
    wsSend({ type: 'config', codec: 'jpeg', quality: 68, fps: 30 });
    wsSend({ type: 'keyframe' });
  }

  function ensureH264Decoder(w, h, avcC, codecStr) {
    const key = w + 'x' + h + ':' + (codecStr || 'avc1.4D4028');
    if (h264Decoder && h264Configured && h264AvccKey === key) return true;
    if (!avcC) return false; // Wait for keyframe containing SPS+PPS to configure AVCC cleanly
    resetH264Decoder();
    try {
      h264Decoder = new VideoDecoder({
        output: (frame) => {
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
            if (h264NoOutputTimer) { clearTimeout(h264NoOutputTimer); h264NoOutputTimer = null; }
            if (!videoReadySent) {
              videoReadySent = true;
              srPost({ type: 'sr-video-ready', width: fw, height: fh });
            }
          } finally {
            frame.close();
          }
        },
        error: (err) => {
          h264ErrCount++;
          if (h264ErrCount <= 3) {
            resetH264Decoder();
            requestKeyframe();
          } else {
            fallbackToJPEG(err && err.message);
          }
        }
      });
      h264Decoder.configure({
        codec: codecStr || 'avc1.4D4028',
        codedWidth: w,
        codedHeight: h,
        description: avcC,
        optimizeForLatency: true
      });
      h264Configured = true;
      h264AvccKey = key;
      h264NeedKey = true;
      return true;
    } catch (e) {
      fallbackToJPEG(e && e.message);
      return false;
    }
  }

  function fitCanvasCSS() {
    if (viewMode === 'actual') {
      canvas.style.width = canvas.width + 'px';
      canvas.style.height = canvas.height + 'px';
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
    canvas.style.width = Math.max(1, Math.floor(canvas.width * r)) + 'px';
    canvas.style.height = Math.max(1, Math.floor(canvas.height * r)) + 'px';
  }
  window.addEventListener('resize', fitCanvasCSS);

  async function drawFullJPEG(payload, w, h) {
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

  async function drawTileBatch(buf, tileCount, w, h) {
    const t0 = performance.now();
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      fitCanvasCSS();
    }
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    let off = 0;
    const jobs = [];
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
      jobs.push(createImageBitmap(new Blob([slice], { type: 'image/jpeg' })).then(bmp => ({ x, y, tw, th, bmp })));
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

  async function handleBinaryFrame(arrayBuf) {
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
        h264NoOutputTimer = setTimeout(() => {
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
      if (h264Decoder.decodeQueueSize > 3 && !isKey) {
        // Dropping a delta frame breaks subsequent P-frame references; wait for clean IDR keyframe
        h264NeedKey = true;
        requestKeyframe();
        return;
      }
      try {
        h264Decoder.decode(new EncodedVideoChunk({
          type: isKey ? 'key' : 'delta',
          timestamp: ptsUs || Math.round(performance.now() * 1000),
          data: avccData
        }));
      } catch (e) {
        fallbackToJPEG(e && e.message);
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
    } catch (_) {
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
      screenRecording: hostMeta.screenRecording !== false
    });
  }

  let netTypeLabel = '组网直连';

  function mapTransportLabel(t) {
    if (t === 'p2p') return '公网 P2P 直连';
    if (t === 'relay') return '国内 443 加密中继';
    if (t === 'mesh') return '组网直连';
    return netTypeLabel;
  }

  async function fetchFreshStatus() {
    try {
      const r = await fetch('/api/status', { cache: 'no-store' });
      if (!r.ok) return;
      const tr = (r.headers && r.headers.get('X-SR-Transport')) || '';
      if (tr) netTypeLabel = mapTransportLabel(tr.toLowerCase());
      const st = await r.json();
      hostMeta.displays = st.displays || hostMeta.displays;
      hostMeta.activeDisplayId = st.activeDisplayId || hostMeta.activeDisplayId;
      hostMeta.platform = st.platform || hostMeta.platform;
      hostMeta.accessibility = st.accessibility !== false;
      hostMeta.screenRecording = st.screenRecording !== false;
      pushStatusToParent();
    } catch (_) {}
  }

  async function connectWS() {
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    const canH264 = await detectH264Support();
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = proto + '//' + location.host + '/api/ws';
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
        maxHeight: Math.min(2160, Math.round((window.innerHeight || 900) * dpr))
      });
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = setInterval(() => {
        wsSend({ type: 'ping', t: Date.now() });
      }, 2000);
      wsSend({ type: 'ping', t: Date.now() });
      fetchFreshStatus();
    };

    ws.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) {
        handleBinaryFrame(ev.data);
        return;
      }
      if (typeof ev.data !== 'string') return;
      try {
        const m = JSON.parse(ev.data);
        if (m.type === 'hello') {
          hostMeta = m;
          pushStatusToParent();
          if (m.screenRecording === false) {
            srPost({ type: 'sr-bridge-error', error: '对方 Mac 尚未授予「灵域」屏幕录制权限，请先在对方系统设置中勾选「灵域」' });
          }
        } else if (m.type === 'pong' && m.t) {
          statRtt = Math.max(0, Date.now() - m.t);
        } else if (m.type === 'error' && m.error) {
          srPost({ type: 'sr-bridge-error', error: m.error });
        } else if (m.type === 'clipboard' && m.text) {
          try { navigator.clipboard && navigator.clipboard.writeText(m.text); } catch (_) {}
        }
      } catch (_) {}
    };

    ws.onclose = (ev) => {
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      resetH264Decoder();
      if (ev.code === 1000) return;
      reconnectTimer = setTimeout(connectWS, 1500);
    };
  }

  statsTimer = setInterval(() => {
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
      netType: netTypeLabel
    });
  }, 1000);

  // ==================== Mouse, Wheel & Keyboard Input Forwarding ====================

  function normCoords(e) {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return { nx: 0.5, ny: 0.5 };
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    return { nx, ny };
  }

  canvas.addEventListener('pointermove', (e) => {
    const now = performance.now();
    if (e.buttons === 0 && now - lastMoveSent < 12) return;
    lastMoveSent = now;
    const { nx, ny } = normCoords(e);
    wsSend({ type: 'mouse', ev: 'move', nx, ny, btn: 0 });
  });

  canvas.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    canvas.focus({ preventScroll: true });
    try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
    const { nx, ny } = normCoords(e);
    wsSend({ type: 'mouse', ev: 'down', nx, ny, btn: e.button });
  });

  canvas.addEventListener('pointerup', (e) => {
    e.preventDefault();
    const { nx, ny } = normCoords(e);
    wsSend({ type: 'mouse', ev: 'up', nx, ny, btn: e.button });
  });

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const { nx, ny } = normCoords(e);
    let dx = e.deltaX || 0;
    let dy = e.deltaY || 0;
    if (e.deltaMode === 1) { dx *= 24; dy *= 24; }
    else if (e.deltaMode === 2) { dx *= 240; dy *= 240; }
    wsSend({ type: 'wheel', nx, ny, dx: Math.round(dx), dy: Math.round(dy) });
  }, { passive: false });

  const pressedKeys = new Set();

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

  window.addEventListener('keydown', (e) => {
    // Allow host app's hide-topbar shortcut Ctrl+Alt+G to bubble to parent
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
      meta: !!e.metaKey
    });
  });

  window.addEventListener('keyup', (e) => {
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
      meta: !!e.metaKey
    });
  });

  imeSink.addEventListener('compositionend', (e) => {
    if (e.data) wsSend({ type: 'text', text: e.data });
    imeSink.value = '';
  });

  // ==================== Parent Control Center postMessage Bridge ====================
  function isAllowedParentOrigin(origin) {
    if (!origin) return false;
    try {
      const u = new URL(origin);
      const h = (u.hostname || '').toLowerCase();
      return (u.protocol === 'http:' || u.protocol === 'https:') && (h === '127.0.0.1' || h === 'localhost' || h === '[::1]');
    } catch (_) {
      return false;
    }
  }

  window.addEventListener('message', (e) => {
    if (!e || e.source !== window.parent || !isAllowedParentOrigin(e.origin)) return;
    const d = e.data;
    if (!d || typeof d.type !== 'string') return;
    if (d.type === 'sr-get-status') {
      fetchFreshStatus();
    } else if (d.type === 'sr-focus-stage') {
      try { canvas.focus({ preventScroll: true }); } catch (_) {}
    } else if (d.type === 'sr-set-cursor-mode') {
      canvas.style.cursor = d.remoteCursor ? 'none' : 'default';
    } else if (d.type === 'sr-set-prefs' || d.type === 'sr-set-stream' || d.type === 'sr-set-codec') {
      const cfg = { type: 'config' };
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
      viewMode = d.mode || d.viewMode || 'fit';
      stage.className = viewMode === 'cover' ? 'mode-cover' : (viewMode === 'actual' ? 'mode-actual' : '');
      fitCanvasCSS();
    } else if (d.type === 'sr-switch-display' && d.displayId) {
      wsSend({ type: 'config', displayId: String(d.displayId) });
    } else if (d.type === 'sr-step-display') {
      const list = Array.isArray(hostMeta.displays) ? hostMeta.displays : [];
      if (list.length > 1) {
        const curIdx = Math.max(0, list.findIndex(x => x.id === hostMeta.activeDisplayId));
        const delta = Number(d.delta) || 1;
        const next = list[(curIdx + delta + list.length) % list.length];
        if (next && next.id) {
          hostMeta.activeDisplayId = next.id;
          wsSend({ type: 'config', displayId: String(next.id) });
          pushStatusToParent();
        }
      }
    } else if (d.type === 'sr-set-display-mode' || d.type === 'sr-set-mode') {
      const id = d.displayId || hostMeta.activeDisplayId || '1';
      fetch('/api/displays/' + encodeURIComponent(id) + '/mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          width: Number(d.width) || 1920,
          height: Number(d.height) || 1080,
          refreshHz: Number(d.refreshHz) || 60,
          hiDPI: !!d.hiDPI,
          restore: !!d.restore
        })
      }).then(r => r.json().catch(() => ({}))).then(res => {
        if (res && res.ok) {
          srPost({ type: 'sr-mode-applied', ok: true, msg: '已切换画面分辨率' });
          setTimeout(fetchFreshStatus, 500);
        } else {
          srPost({ type: 'sr-mode-applied', ok: false, error: (res && res.error) || '切换分辨率失败' });
        }
      }).catch(() => {
        srPost({ type: 'sr-mode-applied', ok: false, error: '切换分辨率请求失败' });
      });
    } else if (d.type === 'sr-send-key' && Array.isArray(d.keys)) {
      const keys = d.keys;
      for (const k of keys) wsSend({ type: 'key', ev: 'down', code: k, key: '' });
      setTimeout(() => {
        for (let i = keys.length - 1; i >= 0; i--) wsSend({ type: 'key', ev: 'up', code: keys[i], key: '' });
      }, 45);
    } else if (d.type === 'sr-host-op' && d.op) {
      fetch('/sr-host-op', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ op: d.op })
      }).then(r => r.json().catch(() => ({}))).then(res => {
        srPost({ type: 'sr-host-op-result', op: d.op, ok: !!(res && res.ok), error: (res && res.error) || '' });
      }).catch(() => {
        srPost({ type: 'sr-host-op-result', op: d.op, ok: false, error: '指令发送失败' });
      });
    } else if (d.type === 'sr-clipboard-sync') {
      if (d.text) wsSend({ type: 'clipboard', text: d.text });
      else wsSend({ type: 'clipboard', text: '' });
    }
  });

  connectWS();
})();
