import './styles/tokens.css';
import './styles/layout.css';
import './styles/pages.css';
import { formatDeviceCode, parseRemoteInvite } from './invite';

const params = new URLSearchParams(location.search);
const tok = params.get('t') || '';
const isMini = params.get('mode') === 'mini';
const isRemoteMode = params.get('mode') === 'remote';
const isWindows = /win/i.test(navigator.platform || navigator.userAgent || '');
if (isMini) document.body.classList.add('mini-mode');
if (isRemoteMode) document.body.classList.add('remote-window-mode');
if (isWindows) document.body.classList.add('os-win');

const TAB_TITLES = {
  overview: '总览',
  nodes: '代理节点',
  mesh: '异地组网',
  remote: '远程控制',
  security: '安全加固',
  logs: '运行日志',
  settings: '系统设置'
};

let state = null;
let activeTab = 'overview';
let selectedProvider = '全部';
let connectingPeers = {};
let logSub = 'events';
let logFilter = 'all';
let logLines = [];
let speedHistory = new Array(24).fill(0);
let currentTheme = localStorage.getItem('sr_theme') || 'system';
let toastTimer = null;
let uiVisible = !document.hidden;
let pollTimer = null;
let refreshBusy = false;
let showTempCode = false;
let pendingRemotePeer = null;
let hostRemotePending = null; // 'starting' | 'stopping' | null
let hostRemotePendingTimer = null;
let proxyPowerPending = null; // 'starting' | 'stopping' | 'migrating' | null
let proxyPowerPendingTimer = null;

let lastCoreCtrlSig = '';
let lastNodesSig = '';
let lastMiniNodesSig = '';
let lastMeshSig = '';
let lastRemoteSig = '';

const darkMedia = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)');

function resolveTheme(pref) {
  if (pref === 'glacier' || pref === 'deeptide' || pref === 'basalt') return pref;
  return (darkMedia && darkMedia.matches) ? 'deeptide' : 'glacier';
}

function applyTheme(t, persist) {
  if (t !== 'system' && t !== 'glacier' && t !== 'deeptide' && t !== 'basalt') t = 'system';
  currentTheme = t;
  const resolved = resolveTheme(t);
  document.documentElement.setAttribute('data-theme', resolved);
  try { localStorage.setItem('sr_theme', t); } catch (_) {}
  document.querySelectorAll('[data-theme-card]').forEach(b => b.classList.toggle('active', b.dataset.themeCard === t));
  try {
    if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.srNative) {
      const mode = t === 'system' ? 'system' : (resolved === 'glacier' ? 'light' : 'dark');
      window.webkit.messageHandlers.srNative.postMessage({ action: 'appearance', mode });
    }
  } catch (_) {}
  if (persist) {
    apiPost('/api/action', { action: 'setTheme', theme: t }).catch(() => {});
  }
}
if (darkMedia && darkMedia.addEventListener) {
  darkMedia.addEventListener('change', () => {
    if (currentTheme === 'system') applyTheme('system', false);
  });
}
applyTheme(currentTheme, false);

// Native macOS window drag & double-click zoom
if (!isMini) {
  document.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('button, a, input, select, textarea, label, [data-nodrag]')) return;
    if (!e.target.closest('[data-drag]')) return;
    try {
      if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.srNative) {
        window.webkit.messageHandlers.srNative.postMessage({ action: 'drag' });
      }
    } catch (_) {}
  });
  document.addEventListener('dblclick', (e) => {
    if (e.target.closest('button, a, input, select, textarea, label, [data-nodrag]')) return;
    if (!e.target.closest('[data-drag]')) return;
    try {
      if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.srNative) {
        window.webkit.messageHandlers.srNative.postMessage({ action: 'zoom' });
      }
    } catch (_) {}
  });
}

function showToast(msg, isErr) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = 'toast show' + (isErr ? ' err' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast'; }, isErr ? 3600 : 2200);
}

// Custom frosted dark tooltip (replaces ugly native browser title boxes)
(function initCustomTooltip() {
  let tipEl = null, tipTimer = null, tipTarget = null;
  function hideTip() {
    clearTimeout(tipTimer);
    tipTarget = null;
    if (tipEl) tipEl.classList.remove('show');
  }
  function showTipFor(el) {
    const txt = (el && el.dataset && el.dataset.tip) ? el.dataset.tip.trim() : '';
    if (!txt) { hideTip(); return; }
    tipEl = tipEl || document.getElementById('srTip');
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
    tipEl.style.left = Math.round(left) + 'px';
    tipEl.style.top = Math.round(top) + 'px';
  }
  document.addEventListener('mouseover', (e) => {
    const el = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
    if (el === tipTarget) return;
    hideTip();
    if (!el || !el.dataset.tip) return;
    tipTarget = el;
    tipTimer = setTimeout(() => showTipFor(el), 220);
  });
  document.addEventListener('mouseout', (e) => {
    if (!tipTarget) return;
    const rel = e.relatedTarget;
    if (!rel || !tipTarget.contains(rel)) hideTip();
  });
  document.addEventListener('mousedown', hideTip);
  document.addEventListener('scroll', hideTip, true);
  document.addEventListener('mouseleave', hideTip);
  window.addEventListener('blur', hideTip);
})();

function fmtRate(b) {
  if (!b || b <= 0) return '0 B/s';
  if (b < 1024) return b + ' B/s';
  if (b < 1048576) return (b / 1024).toFixed(1) + ' KB/s';
  return (b / 1048576).toFixed(2) + ' MB/s';
}

function fmtBytes(b) {
  if (!b || b <= 0) return '0 MB';
  const kb = b / 1024;
  if (kb < 1024) return kb.toFixed(0) + ' KB';
  const mb = kb / 1024;
  if (mb < 1024) return mb.toFixed(mb < 10 ? 1 : 0) + ' MB';
  const gb = mb / 1024;
  if (gb < 1024) return gb.toFixed(2) + ' GB';
  return (gb / 1024).toFixed(2) + ' TB';
}

function esc(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

// jsArg safely serializes an untrusted string into a JS string literal for HTML event attributes
// (handles apostrophes like "Wei's MacBook Pro", quotes, backslashes, and prevents XSS breakout).
function jsArg(s) {
  return esc(JSON.stringify(String(s || '')));
}

function fmtNodeHTML(name) {
  const safe = esc(name || '');
  if (!isWindows) return safe;
  return safe.replace(/[\uD83C][\uDDE6-\uDDFF][\uD83C][\uDDE6-\uDDFF]/g, (m) => {
    const c1 = m.codePointAt(0) - 0x1F1E6 + 65;
    const c2 = m.codePointAt(2) - 0x1F1E6 + 65;
    return '<span class="region-tag">' + String.fromCharCode(c1, c2) + '</span>';
  });
}

async function apiPost(path, body) {
  const res = await fetch(path + '?t=' + encodeURIComponent(tok), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {})
  });
  let data = {};
  try { data = await res.json(); } catch (_) {}
  if (!res.ok || data.ok === false) throw new Error(data.error || ('请求失败 (' + res.status + ')'));
  return data;
}

async function doAction(action, tip, extra) {
  if (tip) showToast(tip);
  try {
    await apiPost('/api/action', Object.assign({ action }, extra || {}));
    setTimeout(refreshNow, 450);
  } catch (err) {
    showToast(err.message || '操作失败', true);
  }
}

function switchTab(tab) {
  activeTab = tab;
  document.querySelectorAll('.nav-item').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  document.getElementById('tabOverview').classList.toggle('hidden', tab !== 'overview');
  document.getElementById('tabNodes').classList.toggle('hidden', tab !== 'nodes');
  document.getElementById('tabMesh').classList.toggle('hidden', tab !== 'mesh');
  document.getElementById('tabRemote').classList.toggle('hidden', tab !== 'remote');
  document.getElementById('tabSecurity').classList.toggle('hidden', tab !== 'security');
  document.getElementById('tabLogs').classList.toggle('hidden', tab !== 'logs');
  document.getElementById('tabSettings').classList.toggle('hidden', tab !== 'settings');
  document.getElementById('topbarTitle').textContent = TAB_TITLES[tab] || '灵域 · CloudRealm';
  if (tab === 'nodes') renderNodes();
  if (tab === 'mesh') renderMesh();
  if (tab === 'remote') renderRemote();
  if (tab === 'security') { renderSecurity(); loadSecurityData(false); }
  if (tab === 'logs') { if (logSub === 'tasks') renderTasksView(); else if (logSub === 'conns') loadConnections(); else loadLogs(false); }
  if (tab === 'settings') renderSettings();
}

function copyText(txt, okMsg) {
  if (!txt) { showToast('暂无可复制内容', true); return; }
  navigator.clipboard.writeText(txt).then(() => showToast(okMsg || '已复制')).catch(() => showToast('复制失败', true));
}

function copyExitIP() {
  if (state && state.exitIP) copyText(state.exitIP, '已复制固定出口 IP：' + state.exitIP);
}

function copyMeshIP() {
  const ip = state && state.mesh && state.mesh.selfIP;
  if (ip) copyText(ip, '已复制本机互联 IP：' + ip);
}

function toggleProxyPower() {
  if (!state) return;
  const c = state.core || {};
  const online = !!state.online;
  const builtinOn = !!(c.coreRunning || c.mode === 'builtin');
  if (c.downloading || proxyPowerPending) {
    showToast('正在切换代理引擎状态，请稍候…');
    return;
  }
  clearTimeout(proxyPowerPendingTimer);
  proxyPowerPendingTimer = setTimeout(() => { proxyPowerPending = null; renderOverview(); }, 10000);
  if (builtinOn) {
    proxyPowerPending = 'stopping';
    renderOverview();
    doAction('stopCore', '正在关闭内置加速引擎…');
  } else if (online) {
    proxyPowerPending = 'migrating';
    renderOverview();
    doAction('migrateCore', '正在平滑切换至内置加速引擎…');
  } else {
    proxyPowerPending = 'starting';
    renderOverview();
    doAction('startCore', '正在启动内置加速引擎…');
  }
  setTimeout(refreshNow, 500);
  setTimeout(refreshNow, 1300);
}

function toggleHostRemote() {
  if (!state) return;
  const r = state.remote || {};
  if (r.downloading || r.starting || r.stopping || hostRemotePending) {
    showToast('正在处理远程协助状态，请稍候…');
    return;
  }
  const willStart = !r.running;
  hostRemotePending = willStart ? 'starting' : 'stopping';
  clearTimeout(hostRemotePendingTimer);
  hostRemotePendingTimer = setTimeout(() => { hostRemotePending = null; renderRemote(); }, 12000);
  renderRemote();
  doAction(
    willStart ? 'startRemote' : 'stopRemote',
    willStart ? '正在后台静默开启远程协助…' : '正在关闭本机远程被控…'
  );
  // Fast poll while starting/stopping so UI updates immediately once ready
  setTimeout(refreshNow, 450);
  setTimeout(refreshNow, 1100);
  setTimeout(refreshNow, 1900);
}

function openPermPane(pane) {
  doAction('grantRemote', pane === 'reveal' ? '已在访达中定位组件' : '已打开 macOS 系统设置', { pane });
}

async function checkRemotePerm() {
  await doAction('checkRemotePerm', '正在重新检测系统权限…');
  setTimeout(refreshNow, 300);
}

function toggleTempCodeVis() { showTempCode = !showTempCode; renderRemote(); }

function copyIdAndTempCode() {
  const r = (state && state.remote) || {};
  if (!r.tempCode) { showToast('请先开启本机远程被控', true); return; }
  copyText('灵域 · CloudRealm 远程协助\n设备 ID：' + (r.deviceCode || '') + '\n临时验证码：' + r.tempCode, '已复制设备 ID 与临时验证码');
}

async function rotateTempCode() {
  showToast('正在刷新临时验证码…');
  try {
    await apiPost('/api/action', { action: 'rotateRemoteCode' });
    showTempCode = true;
    showToast('已生成新的临时验证码，旧码已作废');
    setTimeout(refreshNow, 300);
  } catch (err) {
    showToast(err.message || '刷新失败', true);
  }
}

function openPermPassModal() {
  document.getElementById('permPassInput1').value = '';
  document.getElementById('permPassInput2').value = '';
  document.getElementById('permPassErr').style.display = 'none';
  document.getElementById('permPassModal').classList.add('open');
  setTimeout(() => document.getElementById('permPassInput1').focus(), 60);
}
function closePermPassModal() { document.getElementById('permPassModal').classList.remove('open'); }

async function savePermPassModal() {
  const p1 = document.getElementById('permPassInput1').value.trim();
  const p2 = document.getElementById('permPassInput2').value.trim();
  const errEl = document.getElementById('permPassErr');
  if (p1.length < 6 || p1.length > 24) { errEl.textContent = '永久安全密码长度需为 6～24 位'; errEl.style.display = 'block'; return; }
  if (p1 !== p2) { errEl.textContent = '两次输入的密码不一致'; errEl.style.display = 'block'; return; }
  try {
    await apiPost('/api/action', { action: 'setRemotePermPass', enabled: true, password: p1 });
    closePermPassModal();
    showToast('永久安全密码已保存并启用');
    setTimeout(refreshNow, 250);
  } catch (err) {
    errEl.textContent = err.message || '保存失败';
    errEl.style.display = 'block';
  }
}

async function togglePermPassword() {
  const r = (state && state.remote) || {};
  if (!r.permEnabled && !r.hasPermPassword) { openPermPassModal(); return; }
  const next = !r.permEnabled;
  try {
    await apiPost('/api/action', { action: 'setRemotePermPass', enabled: next, password: '' });
    showToast(next ? '已启用永久安全密码' : '已停用永久安全密码');
    setTimeout(refreshNow, 250);
  } catch (err) { showToast(err.message || '切换失败', true); }
}

async function toggleSameAcctNoCode() {
  const r = (state && state.remote) || {};
  const next = !r.sameAccountNoCode;
  try {
    await apiPost('/api/action', { action: 'setRemotePolicy', sameAccountNoCode: next });
    showToast(next ? '已开启同账号设备免密直连' : '已开启全设备验证码保护');
    setTimeout(refreshNow, 250);
  } catch (err) { showToast(err.message || '设置失败', true); }
}

async function updateTempRotatePolicy(val) {
  try {
    await apiPost('/api/action', { action: 'setRemotePolicy', rotatePolicy: val });
    showToast('已更新临时验证码刷新策略');
    setTimeout(refreshNow, 250);
  } catch (err) { showToast(err.message || '设置失败', true); }
}

let remoteSessions = [];
let activeRemoteSessionId = null;
let expandedDisplayModeId = null;
let lastRemoteDeskSeq = -1;

function getActiveRemoteSession() {
  return remoteSessions.find(s => s.id === activeRemoteSessionId) || null;
}

function findRemoteSessionByPeer(deviceId, ip, name) {
  const pool = isRemoteMode ? remoteSessions : ((state && state.remoteSessions) || remoteSessions);
  return pool.find(s =>
    (deviceId && s.deviceId && s.deviceId === deviceId) ||
    (ip && s.ip && s.ip === ip) ||
    (name && s.name === name)
  ) || null;
}

function updateRemotePermBanner() {
  const b = document.getElementById('remotePermBanner');
  if (!b) return;
  const sess = getActiveRemoteSession();
  const blocked = !!(sess && sess.platform === 'macos' && sess.accessibility === false);
  b.classList.toggle('hidden', !blocked);
}

function openRemoteStage(embedUrl, title, meta) {
  const m = meta || {};
  const label = title || m.name || m.ip || m.deviceId || '远程设备';
  const existing = remoteSessions.find(s =>
    (m.id && s.id === m.id) ||
    (m.deviceId && s.deviceId && s.deviceId === m.deviceId) ||
    (m.ip && s.ip && s.ip === m.ip) ||
    (label && s.name === label)
  );
  if (existing) {
    if (embedUrl && existing.embedUrl !== embedUrl) {
      existing.embedUrl = embedUrl;
      existing.iframeEl.src = embedUrl;
    }
    switchRemoteTab(existing.id, true);
    return;
  }

  const id = m.id || ('rs-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6));
  const iframe = document.createElement('iframe');
  iframe.className = 'remote-stage-frame';
  iframe.setAttribute('allow', 'clipboard-read; clipboard-write; fullscreen; autoplay');
  iframe.src = embedUrl;
  document.getElementById('remoteStageFrames').appendChild(iframe);

  const sess = {
    id,
    deviceId: m.deviceId || '',
    ip: m.ip || '',
    name: label,
    embedUrl,
    iframeEl: iframe,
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
    hostMuted: false,
    autoLockOnExit: false,
    showNetHud: false,
    hideTopBar: false,
    prefs: { fps: 60, qualityMode: 'preset', preset: 'auto', customMbps: 20 }
  };
  remoteSessions.push(sess);
  armRemoteSessionWatchdog(sess);
  switchRemoteTab(id, true);
  if (!isRemoteMode) {
    renderChrome();
    lastRemoteSig = '';
    if (activeTab === 'remote') renderRemote();
  }
}

async function syncRemoteDeskWindow() {
  if (!isRemoteMode) return;
  try {
    const res = await fetch('/api/remote-sessions?t=' + encodeURIComponent(tok), { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    if (data.seq === lastRemoteDeskSeq) return;
    lastRemoteDeskSeq = data.seq;
    const srvList = data.sessions || [];
    const keepIds = new Set(srvList.map(s => s.id));
    // Remove closed tabs
    for (let i = remoteSessions.length - 1; i >= 0; i--) {
      if (!keepIds.has(remoteSessions[i].id)) {
        const [rem] = remoteSessions.splice(i, 1);
        try { rem.iframeEl.src = 'about:blank'; rem.iframeEl.remove(); } catch (_) {}
      }
    }
    // Add newly opened tabs
    srvList.forEach(s => {
      const ex = remoteSessions.find(x => x.id === s.id);
      if (!ex) {
        openRemoteStage(s.embedUrl, s.name, { id: s.id, deviceId: s.deviceId, ip: s.ip, name: s.name, startedAt: s.startedAt });
      } else if (s.embedUrl && ex.embedUrl !== s.embedUrl) {
        ex.embedUrl = s.embedUrl;
        ex.iframeEl.src = s.embedUrl;
      }
    });
    if (data.activeId && remoteSessions.some(x => x.id === data.activeId)) {
      switchRemoteTab(data.activeId, false);
    } else if (remoteSessions.length && !remoteSessions.some(x => x.id === activeRemoteSessionId)) {
      switchRemoteTab(remoteSessions[remoteSessions.length - 1].id, false);
    } else {
      renderRemoteTabs();
    }
  } catch (_) {}
}

function armRemoteSessionWatchdog(sess) {
  if (!sess) return;
  if (sess.slowTimer) { clearTimeout(sess.slowTimer); sess.slowTimer = null; }
  if (sess.timeoutTimer) { clearTimeout(sess.timeoutTimer); sess.timeoutTimer = null; }
  sess.connectError = '';
  sess.connectSlow = false;
  sess.slowTimer = setTimeout(() => {
    if (!sess.videoReady && !sess.connectError) {
      sess.connectSlow = true;
      updateRemoteLoadingMask();
    }
  }, 8000);
  sess.timeoutTimer = setTimeout(() => {
    if (!sess.videoReady && !sess.connectError) {
      sess.connectError = '连接超时：对方设备可能处于休眠、离线、被控服务未运行，或被外部代理 TUN 拦截了 100.64 专网。';
      updateRemoteLoadingMask();
    }
  }, 20000);
}

function retryActiveRemoteSession() {
  const sess = getActiveRemoteSession();
  if (!sess || !sess.iframeEl) return;
  sess.videoReady = false;
  armRemoteSessionWatchdog(sess);
  updateRemoteLoadingMask();
  try {
    const base = sess.embedUrl.split('#')[0];
    const sep = base.indexOf('?') === -1 ? '?' : '&';
    sess.iframeEl.src = base + sep + '_r=' + Date.now();
  } catch (_) {}
}

function closeActiveRemoteSession() {
  const sess = getActiveRemoteSession();
  if (sess) closeRemoteTab(sess.id);
}

function updateRemoteLoadingMask() {
  const mask = document.getElementById('remoteLoadingMask');
  if (!mask) return;
  const sess = getActiveRemoteSession();
  if (!sess || sess.videoReady) {
    mask.classList.remove('show');
    return;
  }
  const ring = document.getElementById('remoteLoadingRing');
  const titleEl = document.getElementById('remoteLoadingTitle');
  const subEl = document.getElementById('remoteLoadingSub');
  const acts = document.getElementById('remoteLoadingActions');
  if (sess.connectError) {
    if (ring) ring.style.display = 'none';
    if (titleEl) titleEl.textContent = '远程连接失败';
    if (subEl) subEl.textContent = sess.connectError;
    if (acts) { acts.classList.remove('hidden'); acts.style.display = 'flex'; }
  } else {
    if (ring) ring.style.display = '';
    if (titleEl) titleEl.textContent = '正在传输画面';
    if (subEl) subEl.textContent = (sess.name || '远程设备') + (sess.connectSlow ? ' · 通道协商较慢，正在等待对方主机响应…' : ' · 正在建立加密直连通道…');
    if (acts) { acts.classList.add('hidden'); acts.style.display = 'none'; }
  }
  mask.classList.add('show');
}

function fmtElapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = n => String(n).padStart(2, '0');
  return pad(h) + ':' + pad(m) + ':' + pad(sec);
}

setInterval(() => {
  if (!document.getElementById('remoteStageOverlay').classList.contains('open') && !isRemoteMode) return;
  const sess = getActiveRemoteSession();
  if (!sess) return;
  const tEl = document.getElementById('remoteTimerText');
  if (tEl) tEl.textContent = fmtElapsed(Date.now() - (sess.startedAt || Date.now()));
  if (sess.showNetHud) renderRemoteNetHud();
}, 1000);

function switchRemoteTab(id, ensureOpen) {
  const sess = remoteSessions.find(s => s.id === id);
  if (!sess) return;
  activeRemoteSessionId = id;
  expandedDisplayModeId = null;
  remoteSessions.forEach(s => s.iframeEl.classList.toggle('active', s.id === id));
  renderRemoteTabs();
  renderRemoteStreamBadge();
  renderRemoteNetHud();
  updateRemoteLoadingMask();
  updateRemotePermBanner();
  renderTopSoundBtn();
  document.getElementById('remoteStageOverlay').classList.toggle('hide-bar', !!sess.hideTopBar);
  if (isRemoteMode) {
    document.title = '远程桌面 · ' + sess.name;
    apiPost('/api/action', { action: 'setRemoteWindowTitle', title: '远程桌面 · ' + sess.name }).catch(() => {});
  }
  if (document.getElementById('remoteCtrlBackdrop').classList.contains('open')) renderRemoteCtrlMenu();
  if (ensureOpen && !isRemoteMode) {
    const ov = document.getElementById('remoteStageOverlay');
    const wasOpen = ov.classList.contains('open');
    ov.classList.add('open');
    if (!wasOpen) {
      apiPost('/api/action', { action: 'windowMode', mode: 'enterRemote' }).catch(() => {});
    }
  }
  remoteFrameCmd('sr-get-status');
  setTimeout(() => {
    try { sess.iframeEl.focus(); } catch (_) {}
    remoteFrameCmd('sr-focus-stage');
  }, 80);
}

function renderTopSoundBtn() {
  const btn = document.getElementById('btnTopSound');
  if (!btn) return;
  const sess = getActiveRemoteSession();
  const muted = !!(sess && sess.audio === false);
  btn.classList.toggle('muted', muted);
  btn.innerHTML = muted
    ? '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>'
    : '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>';
}

function renderRemoteTabs() {
  const bar = document.getElementById('remoteTabsBar');
  if (!bar) return;
  bar.innerHTML = remoteSessions.map(s => {
    const active = s.id === activeRemoteSessionId;
    return '<div class="remote-tab ' + (active ? 'active' : '') + '" onclick="switchRemoteTab(\'' + esc(s.id) + '\', false)">' +
      '<span class="remote-tab-dot"></span>' +
      '<span class="remote-tab-label">' + esc(s.name) + '</span>' +
      '<button class="remote-tab-x" type="button" onclick="event.stopPropagation();closeRemoteTab(\'' + esc(s.id) + '\')" data-tip="断开此设备">&times;</button>' +
    '</div>';
  }).join('');
}

function renderRemoteStreamBadge() {
  const pill = document.getElementById('remoteSignalPill');
  if (!pill) return;
  const sess = getActiveRemoteSession();
  if (!sess) { pill.classList.add('hidden'); return; }
  pill.classList.remove('hidden');
  document.getElementById('remoteTimerText').textContent = fmtElapsed(Date.now() - (sess.startedAt || Date.now()));
  const d = sess.stats;
  const rttEl = document.getElementById('remoteRttText');
  if (d && d.rtt >= 0) rttEl.textContent = '· ' + d.rtt + 'ms';
  else if (d && d.width > 0) rttEl.textContent = '· ' + d.width + '×' + d.height;
  else rttEl.textContent = '';
}

let rcActiveSub = '';
let rcActiveSub2 = '';

function renderRemoteNetHud() {
  const hud = document.getElementById('remoteNetHud');
  if (!hud) return;
  const sess = getActiveRemoteSession();
  if (!sess || !sess.showNetHud) { hud.classList.add('hidden'); return; }
  const st = sess.stats || {};
  const lines = [
    fmtElapsed(Date.now() - (sess.startedAt || Date.now())),
    st.netType || 'P2P 直连',
    (st.fps || 0) + ' fps',
    (st.mbps > 0 ? st.mbps.toFixed(1) : '0.0') + ' Mbps',
    (st.rtt >= 0 ? st.rtt : '--') + ' ms',
    (st.frameMs > 0 ? st.frameMs.toFixed(1) + ' ms frm.' : '0.0 ms frm.'),
    (st.lossPct || 0).toFixed(1) + '% loss',
    (st.width > 0 && st.height > 0 ? (st.width + '×' + st.height) : 'auto')
  ];
  hud.innerHTML = lines.map(l => '<div>' + esc(l) + '</div>').join('');
  hud.classList.remove('hidden');
}

function toggleRemoteHideBar() {
  const sess = getActiveRemoteSession();
  if (!sess) return;
  sess.hideTopBar = !sess.hideTopBar;
  document.getElementById('remoteStageOverlay').classList.toggle('hide-bar', sess.hideTopBar);
  if (document.getElementById('remoteCtrlBackdrop').classList.contains('open')) renderRemoteCtrlMenu();
  showToast(sess.hideTopBar ? '已隐藏顶栏（鼠标贴顶或按 ⌃⌥G 呼出）' : '已恢复显示顶栏');
}

function toggleRemoteCtrlMenu() {
  const bd = document.getElementById('remoteCtrlBackdrop');
  if (bd.classList.contains('open')) {
    closeRemoteCtrlMenu();
  } else {
    rcActiveSub = '';
    rcActiveSub2 = '';
    bd.classList.add('open');
    document.getElementById('btnRemoteCtrlCenter').classList.add('active');
    remoteFrameCmd('sr-get-status');
    renderRemoteCtrlMenu();
  }
}
function closeRemoteCtrlMenu() {
  rcActiveSub = '';
  rcActiveSub2 = '';
  const bd = document.getElementById('remoteCtrlBackdrop');
  if (bd) bd.classList.remove('open');
  const btn = document.getElementById('btnRemoteCtrlCenter');
  if (btn) btn.classList.remove('active');
  const sp = document.getElementById('rcSubPanel');
  if (sp) sp.classList.add('hidden');
  const sp2 = document.getElementById('rcSub2Panel');
  if (sp2) sp2.classList.add('hidden');
}

function openRcSub(key, anchorEl) {
  if (rcActiveSub === key && !anchorEl) return;
  rcActiveSub = key;
  rcActiveSub2 = '';
  const mp = document.getElementById('rcMainPanel');
  if (mp) {
    mp.querySelectorAll('.rc-item[data-sub]').forEach(el => {
      el.classList.toggle('hovered', el.getAttribute('data-sub') === key);
    });
  }
  renderRcSub();
  if (key) positionRcSubPanel('rcSubPanel', 'rcMainPanel', key);
}

function openRcSub2(kind, anchorEl) {
  rcActiveSub2 = kind;
  const sp = document.getElementById('rcSubPanel');
  if (sp) {
    sp.querySelectorAll('.rc-item').forEach(el => {
      const oc = el.getAttribute('onclick') || '';
      if (oc.indexOf("openRcSub2('") !== -1) {
        el.classList.toggle('hovered', oc.indexOf("openRcSub2('" + kind + "'") !== -1);
      }
    });
  }
  renderRcSub2();
  if (kind) positionRcSub2Panel(anchorEl);
}

function positionRcSubPanel(subId, mainId, key) {
  const sp = document.getElementById(subId);
  const mp = document.getElementById(mainId);
  if (!sp || !mp || sp.classList.contains('hidden')) return;
  const item = mp.querySelector('[data-sub="' + key + '"]');
  const rawTop = item ? Math.max(0, item.offsetTop - 4) : 0;
  const stageH = (document.querySelector('.remote-stage-body')?.clientHeight || window.innerHeight || 720) - 24;
  const subH = sp.offsetHeight || 160;
  const clamped = Math.max(0, Math.min(rawTop, Math.max(0, stageH - subH)));
  sp.style.top = clamped + 'px';
}

function positionRcSub2Panel(anchorEl) {
  const sp = document.getElementById('rcSubPanel');
  const sp2 = document.getElementById('rcSub2Panel');
  if (!sp || !sp2 || sp2.classList.contains('hidden')) return;
  const baseTop = parseFloat(sp.style.top) || 0;
  const itemTop = anchorEl ? (anchorEl.offsetTop - sp.scrollTop) : 0;
  const rawTop = Math.max(0, baseTop + itemTop - 4);
  const stageH = (document.querySelector('.remote-stage-body')?.clientHeight || window.innerHeight || 720) - 24;
  const sub2H = sp2.offsetHeight || 160;
  const clamped = Math.max(0, Math.min(rawTop, Math.max(0, stageH - sub2H)));
  sp2.style.top = clamped + 'px';
}

let macPermPollTimer = null;
let macPermAutoShown = false;
function openMacPermModal() {
  const m = document.getElementById('macPermModal');
  if (!m) return;
  m.classList.add('open');
  if (!macPermPollTimer) {
    macPermPollTimer = setInterval(() => {
      const mm = document.getElementById('macPermModal');
      if (!mm || !mm.classList.contains('open')) {
        clearInterval(macPermPollTimer);
        macPermPollTimer = null;
        return;
      }
      apiPost('/api/action', { action: 'checkRemotePerm' }).then(() => refreshNow()).catch(() => {});
    }, 1800);
  }
}
function closeMacPermModal() {
  const m = document.getElementById('macPermModal');
  if (m) m.classList.remove('open');
  if (macPermPollTimer) { clearInterval(macPermPollTimer); macPermPollTimer = null; }
  apiPost('/api/action', { action: 'hidePermHelper' }).catch(() => {});
}

async function relaunchForPerm() {
  showToast('正在重启灵域以使 macOS 权限立即生效…');
  closeMacPermModal();
  try {
    await apiPost('/api/action', { action: 'relaunchApp' });
  } catch (_) {}
}

async function toggleBuiltinMesh() {
  const curOn = !!(state && state.meshMode !== 'off');
  await setMeshMode(curOn ? 'off' : 'builtin');
}

async function toggleAutoStart() {
  const cur = !!(state && state.autoStart);
  const next = !cur;
  const sw = document.getElementById('setAutoStartSwitch');
  if (sw) sw.classList.toggle('on', next);
  try {
    await apiPost('/api/action', { action: 'setAutoStart', enabled: next });
    showToast(next ? '已开启开机自动启动' : '已关闭开机自动启动');
    setTimeout(refreshNow, 200);
  } catch (e) {
    if (sw) sw.classList.toggle('on', cur);
    showToast('设置失败：' + (e.message || e), true);
  }
}

function openUnbindModal() {
  const m = document.getElementById('unbindAccountModal');
  if (m) m.classList.add('open');
}
function closeUnbindModal() {
  const m = document.getElementById('unbindAccountModal');
  if (m) m.classList.remove('open');
}
async function confirmUnbindAccount() {
  const btn = document.getElementById('confirmUnbindBtn');
  if (btn) { btn.disabled = true; btn.textContent = '正在解绑并重启激活页…'; }
  try {
    await apiPost('/api/action', { action: 'unbindAccount' });
    showToast('已解绑当前账号，正在打开激活窗口…');
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = '确认解绑并切换账号'; }
    showToast('解绑失败：' + (e.message || e), true);
  }
}

function openVddModal() {
  const m = document.getElementById('vddInstallModal');
  if (m) m.classList.add('open');
}
function closeVddModal() {
  const m = document.getElementById('vddInstallModal');
  if (m) m.classList.remove('open');
}
function triggerRemoteVddInstall() {
  closeVddModal();
  remoteFrameCmd('sr-host-op', { op: 'install-vdd' });
  showToast('已在被控 Windows 打开虚拟屏驱动安装界面，请点击 Add Virtual Display 并确认授权');
}

function getLocalViewportNativeRes() {
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  const w = Math.round((window.innerWidth || window.screen.width || 1512) * dpr / 2) * 2;
  const h = Math.round(((window.innerHeight || window.screen.height || 982) - 38) * dpr / 2) * 2;
  return { w: Math.max(1280, w), h: Math.max(720, h), dpr };
}

function renderRemoteCtrlMenu() {
  const sess = getActiveRemoteSession();
  if (!sess) return;
  const disps = sess.displays || [];
  const idx = Math.max(0, disps.findIndex(d => d.id === sess.activeDisplayId));
  const cur = disps[idx] || disps[0] || null;
  const dispLabel = cur && cur.isVirtual ? '超级屏' : ('显示屏 ' + (idx + 1));

  const mainEl = document.getElementById('rcMainPanel');
  const row = (subKey, iconSvg, label, rightHtml, onclickStr, extraCls) =>
    '<button class="rc-item ' + (rcActiveSub === subKey && subKey ? 'hovered ' : '') + (extraCls || '') + '" type="button" ' +
      (subKey ? ('data-sub="' + subKey + '" onmouseenter="openRcSub(\'' + subKey + '\',this)" onclick="openRcSub(\'' + subKey + '\',this)"') : ('onmouseenter="openRcSub(\'\')" onclick="' + onclickStr + '"')) + '>' +
      '<span class="rc-left">' + iconSvg + '<span>' + esc(label) + '</span></span>' +
      '<span class="rc-right">' + rightHtml + '</span>' +
    '</button>';

  const icoDisp = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>';
  const icoSwap = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>';
  const icoQual = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M10 9l5 3-5 3V9z"/></svg>';
  const icoWin  = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18"/></svg>';
  const icoSnd  = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>';
  const icoSec  = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>';
  const icoMore = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>';
  const icoFs   = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>';
  const icoExit = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>';

  mainEl.innerHTML =
    row('display', icoDisp, dispLabel, '›', '') +
    row('', icoSwap, '切换下一个屏幕', '⌃⌥→', "closeRemoteCtrlMenu();remoteFrameCmd('sr-step-display',{delta:1})") +
    '<div class="rc-sep"></div>' +
    row('quality', icoQual, '画质', '›', '') +
    row('window', icoWin, '窗口', '›', '') +
    row('sound', icoSnd, '声音', '›', '') +
    row('security', icoSec, '安全', '›', '') +
    row('more', icoMore, '更多', '›', '') +
    '<div class="rc-sep"></div>' +
    row('', icoFs, '进入 / 退出全屏', '', 'closeRemoteCtrlMenu();toggleRemoteStageFullscreen()') +
    '<div class="rc-sep"></div>' +
    row('', icoExit, '退出远控', '', 'closeRemoteCtrlMenu();closeActiveRemoteTab()', 'danger');

  renderRcSub();
}

function renderRcSub() {
  const sp = document.getElementById('rcSubPanel');
  const sp2 = document.getElementById('rcSub2Panel');
  const sess = getActiveRemoteSession();
  if (!rcActiveSub || !sess) {
    sp.classList.add('hidden');
    sp2.classList.add('hidden');
    return;
  }
  const chk = (on) => '<span class="rc-chk">' + (on ? '✓' : '') + '</span>';
  const disps = sess.displays || [];
  const cur = disps.find(d => d.id === sess.activeDisplayId) || disps[0] || null;
  let html = '';

  if (rcActiveSub === 'display') {
    const loc = getLocalViewportNativeRes();
    const curW = cur ? (Number(cur.pixelWidth) || Number(cur.width) || 0) : 0;
    const curH = cur ? (Number(cur.pixelHeight) || Number(cur.height) || 0) : 0;
    const isMatched = curW > 0 && Math.abs(curW - loc.w) <= 32 && Math.abs(curH - loc.h) <= 32;
    if (disps.length > 1) {
      disps.forEach((d, i) => {
        const isAct = cur && d.id === cur.id;
        html += '<button class="rc-item" type="button" onclick="switchRemoteDisplay(' + jsArg(d.id) + ');closeRemoteCtrlMenu()">' +
          '<span class="rc-left">' + chk(isAct) + '<span>' + esc(d.isVirtual ? '超级屏（虚拟屏）' : ('显示屏 ' + (i + 1) + (d.name ? ' · ' + d.name : ''))) + '</span></span>' +
          '<span class="rc-right">' + (Number(d.refreshRate) ? Math.round(Number(d.refreshRate)) + 'Hz' : '') + '</span></button>';
      });
      html += '<div class="rc-sep"></div>';
    }
    html += '<button class="rc-item" type="button" onclick="followLocalSuperResolution();closeRemoteCtrlMenu()">' +
      '<span class="rc-left">' + chk(isMatched) + '<span>跟随当前显示屏（' + loc.w + ' × ' + loc.h + '）</span></span></button>';
    if (cur) {
      const dispW = Number(cur.width) || curW;
      const dispH = Number(cur.height) || curH;
      html += '<button class="rc-item" type="button" onclick="restoreHostNativeResolution();closeRemoteCtrlMenu()">' +
        '<span class="rc-left">' + chk(!isMatched && !cur.isVirtual) + '<span>跟随被控端（' + dispW + ' × ' + dispH + '）</span></span></button>';
    }
    html += '<button class="rc-item ' + (rcActiveSub2 === 'modes' ? 'hovered' : '') + '" type="button" onmouseenter="openRcSub2(\'modes\',this)" onclick="openRcSub2(\'modes\',this)">' +
      '<span class="rc-left"><span class="rc-chk"></span><span>其他分辨率</span></span><span class="rc-right">›</span></button>';
    html += '<div class="rc-sep"></div>';
    if (cur && cur.isVirtual) {
      html += '<button class="rc-item danger" type="button" onclick="removeRemoteVirtualDisplay(' + jsArg(cur.id) + ');closeRemoteCtrlMenu()">' +
        '<span class="rc-left"><span class="rc-chk"></span><span>退出超级屏</span></span></button>';
    } else {
      html += '<button class="rc-item" type="button" onclick="addRemoteVirtualDisplay();closeRemoteCtrlMenu()">' +
        '<span class="rc-left"><span class="rc-chk"></span><span>切换使用超级屏（' + loc.w + '×' + loc.h + '）</span></span></button>';
    }
  } else if (rcActiveSub === 'quality') {
    const p = sess.prefs;
    const isPre = p.qualityMode === 'preset';
    html +=
      '<button class="rc-item" type="button" onclick="applyRemotePreset(\'auto\')"><span class="rc-left">' + chk(isPre && p.preset === 'auto') + '<span>自动（原画）</span></span></button>' +
      '<button class="rc-item" type="button" onclick="applyRemotePreset(\'30\')"><span class="rc-left">' + chk(isPre && p.preset === '30') + '<span>原画 30M</span></span><span class="rc-right">~215MB/分</span></button>' +
      '<button class="rc-item" type="button" onclick="applyRemotePreset(\'14\')"><span class="rc-left">' + chk(isPre && p.preset === '14') + '<span>超清 14M</span></span><span class="rc-right">~100MB/分</span></button>' +
      '<button class="rc-item" type="button" onclick="applyRemotePreset(\'8\')"><span class="rc-left">' + chk(isPre && p.preset === '8') + '<span>高清 8M</span></span><span class="rc-right">~58MB/分</span></button>' +
      '<button class="rc-item ' + (rcActiveSub2 === 'customMbps' ? 'hovered' : '') + '" type="button" onmouseenter="openRcSub2(\'customMbps\',this)" onclick="openRcSub2(\'customMbps\',this)">' +
        '<span class="rc-left">' + chk(!isPre) + '<span>自定义码率</span></span><span class="rc-right">' + (!isPre ? (p.customMbps + 'M ') : '') + '›</span></button>' +
      '<div class="rc-sep"></div>';
    const maxHz = (cur && cur.refreshRate) ? Math.round(cur.refreshRate) : 120;
    const fpsChoices = maxHz >= 140 ? [144, 90, 60, 30] : [120, 90, 60, 30];
    fpsChoices.forEach(f => {
      html += '<button class="rc-item" type="button" onclick="applyRemoteFps(' + f + ')"><span class="rc-left">' + chk(p.fps === f) + '<span>' + f + ' 帧</span></span>' +
        (cur && cur.refreshRate && f > maxHz ? '<span class="rc-right">需超级屏</span>' : '') + '</button>';
    });
    html += '<div class="rc-sep"></div>' +
      '<button class="rc-item" type="button" onclick="toggleRemoteHDR()"><span class="rc-left">' + chk(!!sess.hdr) + '<span>HDR（高动态范围）</span></span></button>' +
      '<div class="rc-sep"></div>' +
      '<button class="rc-item" type="button" onclick="applyRemoteCodec(\'auto\')"><span class="rc-left">' + chk((sess.codec || 'auto') === 'auto') + '<span>编码：自动</span></span></button>' +
      '<button class="rc-item" type="button" onclick="applyRemoteCodec(\'H265\')"><span class="rc-left">' + chk(sess.codec === 'H265') + '<span>编码：H.265</span></span></button>' +
      '<button class="rc-item" type="button" onclick="applyRemoteCodec(\'H264\')"><span class="rc-left">' + chk(sess.codec === 'H264') + '<span>编码：H.264（文字锐利）</span></span></button>';
  } else if (rcActiveSub === 'window') {
    html +=
      '<button class="rc-item" type="button" onclick="applyRemoteViewMode(\'fit\');closeRemoteCtrlMenu()"><span class="rc-left">' + chk((sess.viewMode || 'fit') === 'fit') + '<span>适应窗口</span></span></button>' +
      '<button class="rc-item" type="button" onclick="applyRemoteViewMode(\'actual\');closeRemoteCtrlMenu()"><span class="rc-left">' + chk(sess.viewMode === 'actual') + '<span>1:1 原始像素</span></span></button>';
  } else if (rcActiveSub === 'sound') {
    html +=
      '<button class="rc-item" type="button" onclick="toggleRemoteSound();renderRcSub()"><span class="rc-left">' + chk(sess.audio !== false) + '<span>播放远端声音</span></span></button>' +
      '<button class="rc-item multi" type="button" onclick="toggleHostMuteOnRemote()"><span class="rc-left">' + chk(!!sess.hostMuted) + '<div><div>被控端静音运行</div><div class="rc-sub-desc">开启后将静音被控电脑外放，断开远程后自动恢复</div></div></span></button>';
  } else if (rcActiveSub === 'security') {
    html +=
      '<button class="rc-item multi" type="button" onclick="toggleAutoLockOnExit()"><span class="rc-left">' + chk(!!sess.autoLockOnExit) + '<div><div>远程结束后，被控端自动锁屏</div><div class="rc-sub-desc">退出当前远控或关闭窗口时自动锁屏保护隐私</div></div></span></button>' +
      '<div class="rc-sep"></div>' +
      '<button class="rc-item" type="button" onclick="lockRemoteHostNow();closeRemoteCtrlMenu()"><span class="rc-left"><span class="rc-chk"></span><span>立即锁屏被控端</span></span></button>';
  } else if (rcActiveSub === 'more') {
    html +=
      '<button class="rc-item" type="button" onclick="toggleRemoteNetHud()"><span class="rc-left">' + chk(!!sess.showNetHud) + '<span>显示网络状态</span></span></button>' +
      '<button class="rc-item" type="button" onclick="toggleRemoteCursorMode()"><span class="rc-left">' + chk(sess.remoteCursor !== false) + '<span>仅显示远端光标（防双鼠标）</span></span></button>' +
      '<button class="rc-item" type="button" onclick="toggleRemoteHideBar()"><span class="rc-left">' + chk(!!sess.hideTopBar) + '<span>全屏状态隐藏顶栏</span></span><span class="rc-right">⌃⌥G</span></button>';
  }

  sp.innerHTML = html;
  sp.classList.remove('hidden');
  renderRcSub2();
}

function renderRcSub2() {
  const sp2 = document.getElementById('rcSub2Panel');
  const sess = getActiveRemoteSession();
  if (!rcActiveSub2 || !sess) { sp2.classList.add('hidden'); return; }
  const chk = (on) => '<span class="rc-chk">' + (on ? '✓' : '') + '</span>';
  let html = '';

  if (rcActiveSub2 === 'modes') {
    const disps = sess.displays || [];
    const cur = disps.find(d => d.id === sess.activeDisplayId) || disps[0] || null;
    if (!cur || !Array.isArray(cur.modes) || !cur.modes.length) {
      html = '<div style="padding:10px;font-size:12px;color:var(--muted);">正在读取分辨率列表…</div>';
    } else {
      const isHiCur = cur.pixelWidth && cur.width && (cur.pixelWidth / cur.width >= 1.5);
      const seen = new Set();
      cur.modes.forEach(m => {
        if (!Array.isArray(m) || m.length < 2) return;
        const mw = Math.round(Number(m[0]) || 0);
        const mh = Math.round(Number(m[1]) || 0);
        if (mw <= 0 || mh <= 0) return;
        const hi = Number(m[2]) >= 2;
        const k = mw + 'x' + mh + ':' + (hi ? 2 : 1);
        if (seen.has(k)) return;
        seen.add(k);
        const active = (mw === Number(cur.width) && mh === Number(cur.height) && hi === isHiCur);
        html += '<button class="rc-item" type="button" onclick="applyRemoteDisplayMode(' + jsArg(cur.id) + ',' + mw + ',' + mh + ',' + (hi ? 'true' : 'false') + ',false);closeRemoteCtrlMenu()">' +
          '<span class="rc-left">' + chk(active) + '<span>' + mw + ' × ' + mh + (hi ? ' (HiDPI)' : '') + '</span></span></button>';
      });
    }
  } else if (rcActiveSub2 === 'customMbps') {
    const mbps = sess.prefs.customMbps || 20;
    html = '<div class="rc-slider-row">' +
      '<div style="display:flex;justify-content:space-between;font-weight:600;"><span>自定义码率</span><span id="rcCustVal" style="color:#2B7FFF;">' + mbps + ' Mbps</span></div>' +
      '<input type="range" min="2" max="50" step="1" value="' + mbps + '" oninput="previewRemoteCustomMbps(this.value)" onchange="applyRemoteCustomMbps(this.value)">' +
      '<div id="rcCustEst" style="font-size:11px;color:var(--muted);">使用流量时，预估消耗：约 ' + estimateMBPerMin(mbps) + ' MB/分钟</div>' +
    '</div>';
  }
  sp2.innerHTML = html;
  sp2.classList.remove('hidden');
}

function toggleRemoteNetHud() {
  const sess = getActiveRemoteSession();
  if (!sess) return;
  sess.showNetHud = !sess.showNetHud;
  renderRemoteNetHud();
  renderRcSub();
}

function toggleRemoteCursorMode() {
  const sess = getActiveRemoteSession();
  if (!sess) return;
  sess.remoteCursor = (sess.remoteCursor === false);
  remoteFrameCmd('sr-set-cursor-mode', { remoteCursor: sess.remoteCursor });
  renderRcSub();
  showToast(sess.remoteCursor ? '已切换为仅显示远端光标（已隐藏本机光标）' : '已切换为使用本机光标');
}

function toggleRemoteHDR() {
  const sess = getActiveRemoteSession();
  if (!sess) return;
  sess.hdr = !sess.hdr;
  renderRcSub();
  remoteFrameCmd('sr-set-hdr', { hdr: sess.hdr });
  showToast(sess.hdr ? '正在开启 HDR 10-bit 色彩…' : '已切换回常规色彩');
}

function toggleHostMuteOnRemote() {
  const sess = getActiveRemoteSession();
  if (!sess) return;
  sess.hostMuted = !sess.hostMuted;
  remoteFrameCmd('sr-host-op', { op: sess.hostMuted ? 'mute' : 'unmute' });
  renderRcSub();
  showToast(sess.hostMuted ? '已将被控端外放设为静音' : '已恢复被控端外放音量');
}

function toggleAutoLockOnExit() {
  const sess = getActiveRemoteSession();
  if (!sess) return;
  sess.autoLockOnExit = !sess.autoLockOnExit;
  renderRcSub();
  showToast(sess.autoLockOnExit ? '已开启：远程结束后自动锁屏被控端' : '已关闭结束后自动锁屏');
}

function lockRemoteHostNow() {
  remoteFrameCmd('sr-host-op', { op: 'lock' });
  showToast('已向被控端发送锁屏指令');
}

function followLocalSuperResolution() {
  const sess = getActiveRemoteSession();
  if (!sess) return;
  const loc = getLocalViewportNativeRes();
  const cur = (sess.displays || []).find(d => d.id === sess.activeDisplayId) || (sess.displays || [])[0];
  if (cur && cur.isVirtual) {
    remoteFrameCmd('sr-add-virtual', { width: loc.w, height: loc.h, hiDPI: sess.platform === 'macos' && loc.dpr >= 1.5 });
    showToast('正在将超级屏调整为 ' + loc.w + '×' + loc.h + '…');
    return;
  }
  // On macOS physical displays, try matching exact mode first; on Windows or unsupported mode, use Super Screen
  if (cur && Array.isArray(cur.modes) && cur.modes.some(m => m[0] === loc.w && m[1] === loc.h)) {
    applyRemoteDisplayMode(cur.id, loc.w, loc.h, sess.platform === 'macos' && loc.dpr >= 1.5, false);
    return;
  }
  addRemoteVirtualDisplay();
}

function restoreHostNativeResolution() {
  const sess = getActiveRemoteSession();
  if (!sess) return;
  const cur = (sess.displays || []).find(d => d.id === sess.activeDisplayId) || (sess.displays || [])[0];
  if (!cur) return;
  if (cur.isVirtual) {
    removeRemoteVirtualDisplay(cur.id);
  } else {
    applyRemoteDisplayMode(cur.id, 0, 0, false, true);
  }
}

function removeRemoteVirtualDisplay(displayId) {
  remoteFrameCmd('sr-remove-virtual', { displayId });
  showToast('正在退出超级屏并恢复物理显示器…');
}

function closeActiveRemoteTab() {
  if (activeRemoteSessionId) closeRemoteTab(activeRemoteSessionId);
}

// Bring main SmartRealm window to front WITHOUT disconnecting remote sessions!
function minimizeRemoteStage(targetTab) {
  closeRemoteCtrlMenu();
  if (isRemoteMode) {
    apiPost('/api/action', { action: 'showMain' }).catch(() => {});
    return;
  }
  document.getElementById('remoteStageOverlay').classList.remove('open');
  apiPost('/api/action', { action: 'windowMode', mode: 'exitRemote' }).catch(() => {});
  if (targetTab) switchTab(targetTab);
  renderChrome();
  lastRemoteSig = '';
  if (activeTab === 'remote') renderRemote();
}

function resumeRemoteStage(sessionId) {
  if (!isRemoteMode) {
    const srvList = (state && state.remoteSessions) || [];
    if (srvList.length > 0) {
      apiPost('/api/action', { action: 'focusRemoteWindow', sessionId: sessionId || '' }).catch(() => {});
      return;
    }
  }
  if (!remoteSessions.length) return;
  const targetId = sessionId || activeRemoteSessionId || remoteSessions[0].id;
  switchRemoteTab(targetId, true);
}

function closeRemoteTab(id) {
  if (!isRemoteMode) {
    apiPost('/api/action', { action: 'closeRemoteSession', sessionId: id }).then(() => setTimeout(refreshNow, 200)).catch(() => {});
    return;
  }
  const idx = remoteSessions.findIndex(s => s.id === id);
  if (idx >= 0) {
    const [removed] = remoteSessions.splice(idx, 1);
    // Run exit security/audio hooks before closing iframe
    if (removed && removed.iframeEl && removed.iframeEl.contentWindow) {
      try {
        if (removed.hostMuted) removed.iframeEl.contentWindow.postMessage({ type: 'sr-host-op', op: 'unmute' }, '*');
        if (removed.autoLockOnExit) removed.iframeEl.contentWindow.postMessage({ type: 'sr-host-op', op: 'lock' }, '*');
      } catch (_) {}
    }
    setTimeout(() => { try { removed.iframeEl.src = 'about:blank'; removed.iframeEl.remove(); } catch (_) {} }, 120);
  }
  apiPost('/api/action', { action: 'closeRemoteSession', sessionId: id }).catch(() => {});
  if (remoteSessions.length === 0) {
    activeRemoteSessionId = null;
    closeRemoteCtrlMenu();
    document.getElementById('remoteSignalPill').classList.add('hidden');
    renderRemoteNetHud();
    updateRemoteLoadingMask();
    updateRemotePermBanner();
  } else if (activeRemoteSessionId === id) {
    const next = remoteSessions[Math.min(Math.max(0, idx), remoteSessions.length - 1)];
    switchRemoteTab(next.id, false);
  } else {
    renderRemoteTabs();
  }
}

function toggleRemoteStageFullscreen() {
  apiPost('/api/action', { action: 'windowMode', mode: isRemoteMode ? 'remoteFullscreen' : 'toggleFullscreen' }).catch(() => {
    const el = document.getElementById('remoteStageOverlay');
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else if (el.requestFullscreen) el.requestFullscreen().catch(() => {});
  });
}

function remoteFrameCmd(type, extra) {
  const sess = getActiveRemoteSession();
  if (sess && sess.iframeEl && sess.iframeEl.contentWindow) {
    try { sess.iframeEl.contentWindow.postMessage(Object.assign({ type }, extra || {}), '*'); } catch (_) {}
  }
}

function estimateMBPerMin(mbps) {
  if (!mbps || mbps <= 0) return 0;
  return Math.round(mbps * 7.2);
}

function applyRemoteViewMode(vm) {
  const sess = getActiveRemoteSession();
  if (!sess) return;
  sess.viewMode = vm;
  remoteFrameCmd('sr-set-view', { viewMode: vm });
  showToast(vm === 'actual' ? '已切换 1:1 原始像素（无缩放模糊）' : '已切换适应窗口');
}

function applyRemoteCodec(codec) {
  const sess = getActiveRemoteSession();
  if (!sess) return;
  sess.codec = codec;
  renderRcSub();
  remoteFrameCmd('sr-set-codec', { codec });
  showToast('正在切换编码器为 ' + (codec === 'auto' ? '自动' : codec) + '…');
}

function toggleRemoteSound() {
  const sess = getActiveRemoteSession();
  if (!sess) return;
  sess.audio = sess.audio === false ? true : false;
  renderTopSoundBtn();
  remoteFrameCmd('sr-toggle-sound');
}

function sendActiveStreamPrefs() {
  const sess = getActiveRemoteSession();
  if (!sess) return;
  const p = sess.prefs;
  const mbps = p.qualityMode === 'custom' ? p.customMbps : (p.preset === 'auto' ? null : Number(p.preset));
  remoteFrameCmd('sr-set-stream', { fps: p.fps, maxBitrateMbps: mbps });
}

function applyRemoteFps(fps) {
  const sess = getActiveRemoteSession();
  if (!sess) return;
  sess.fpsUserChosen = true;
  sess.prefs.fps = fps;
  renderRcSub();
  sendActiveStreamPrefs();
  showToast('已切换目标帧率：' + fps + ' 帧');
}

function applyRemotePreset(preset) {
  const sess = getActiveRemoteSession();
  if (!sess) return;
  sess.prefs.qualityMode = 'preset';
  sess.prefs.preset = preset;
  rcActiveSub2 = '';
  renderRcSub();
  sendActiveStreamPrefs();
  const names = { auto: '自动原画', '8': '高清 8M', '14': '超清 14M', '30': '原画 30M' };
  showToast('已切换画质：' + (names[preset] || preset));
}

function previewRemoteCustomMbps(val) {
  const sess = getActiveRemoteSession();
  if (!sess) return;
  sess.prefs.customMbps = Number(val) || 20;
  const vEl = document.getElementById('rcCustVal');
  if (vEl) vEl.textContent = sess.prefs.customMbps + ' Mbps';
  const eEl = document.getElementById('rcCustEst');
  if (eEl) eEl.textContent = '使用流量时，预估消耗：约 ' + estimateMBPerMin(sess.prefs.customMbps) + ' MB/分钟';
}

function applyRemoteCustomMbps(val) {
  const sess = getActiveRemoteSession();
  if (!sess) return;
  sess.prefs.qualityMode = 'custom';
  sess.prefs.customMbps = Number(val) || 20;
  renderRcSub();
  sendActiveStreamPrefs();
  showToast('已应用自定义码率上限：' + sess.prefs.customMbps + ' Mbps');
}

function switchRemoteDisplay(displayId) {
  const sess = getActiveRemoteSession();
  if (!sess || !displayId) return;
  if (sess.activeDisplayId === displayId) return;
  sess.activeDisplayId = displayId;
  remoteFrameCmd('sr-switch-display', { displayId });
  showToast('正在切换显示屏…');
}

function applyRemoteDisplayMode(displayId, width, height, hiDPI, restore) {
  remoteFrameCmd('sr-set-mode', { displayId, width, height, hiDPI, restore });
  showToast(restore ? '正在恢复原始分辨率…' : ('正在切换分辨率至 ' + width + '×' + height + '…'));
}

function addRemoteVirtualDisplay() {
  const sess = getActiveRemoteSession();
  const loc = getLocalViewportNativeRes();
  const isMacHost = !!(sess && sess.platform === 'macos');
  // macOS CGVirtualDisplay takes logical width/height + hiDPI=true; Windows VDD takes exact physical pixel dimensions (e.g. 3024x1898)
  const w = isMacHost ? Math.round(loc.w / loc.dpr) : loc.w;
  const h = isMacHost ? Math.round(loc.h / loc.dpr) : loc.h;
  remoteFrameCmd('sr-add-virtual', { width: w, height: h, hiDPI: isMacHost && loc.dpr >= 1.5 });
  showToast('正在创建超级屏（' + loc.w + '×' + loc.h + '）…');
}

async function kickRemoteSessions() {
  try {
    await apiPost('/api/action', { action: 'kickRemoteSessions' });
    showToast('已立即断开当前远程控制会话');
    setTimeout(refreshNow, 300);
  } catch (err) {
    showToast(err.message || '断开失败', true);
  }
}

window.addEventListener('message', (e) => {
  const d = e && e.data;
  if (!d || typeof d.type !== 'string') return;
  // Strictly bind message to the originating remote session iframe and verify exact bridge origin
  const sess = remoteSessions.find(s => s.iframeEl && s.iframeEl.contentWindow === e.source);
  if (!sess) return;
  try {
    const expectedOrigin = new URL(sess.embedUrl, location.href).origin;
    if (e.origin !== expectedOrigin) return;
  } catch (_) {
    return;
  }
  if (d.type === 'sr-toggle-hide-bar') {
    toggleRemoteHideBar();
  } else if (d.type === 'sr-bridge-error') {
    if (sess.slowTimer) { clearTimeout(sess.slowTimer); sess.slowTimer = null; }
    if (sess.timeoutTimer) { clearTimeout(sess.timeoutTimer); sess.timeoutTimer = null; }
    sess.videoReady = false;
    sess.connectError = (d.error || '无法连接到目标设备') + '。请确认对方设备在线、未休眠，且已开启「允许被远程控制」。';
    if (sess.id === activeRemoteSessionId) updateRemoteLoadingMask();
  } else if (d.type === 'sr-video-ready') {
    if (sess.slowTimer) { clearTimeout(sess.slowTimer); sess.slowTimer = null; }
    if (sess.timeoutTimer) { clearTimeout(sess.timeoutTimer); sess.timeoutTimer = null; }
    sess.connectError = '';
    sess.videoReady = true;
    if (sess.id === activeRemoteSessionId) updateRemoteLoadingMask();
  } else if (d.type === 'sr-remote-stats') {
    sess.stats = d;
    if (d.width > 0 && d.height > 0 && !sess.videoReady) {
      if (sess.slowTimer) { clearTimeout(sess.slowTimer); sess.slowTimer = null; }
      if (sess.timeoutTimer) { clearTimeout(sess.timeoutTimer); sess.timeoutTimer = null; }
      sess.connectError = '';
      sess.videoReady = true;
      if (sess.id === activeRemoteSessionId) updateRemoteLoadingMask();
    }
    if (sess.id === activeRemoteSessionId) {
      renderRemoteStreamBadge();
      if (sess.showNetHud) renderRemoteNetHud();
    }
  } else if (d.type === 'sr-remote-status') {
    if (Array.isArray(d.displays)) {
      sess.displays = d.displays.map(x => ({
        id: String((x && x.id) || ''),
        name: String((x && x.name) || ''),
        width: Number(x && x.width) || 0,
        height: Number(x && x.height) || 0,
        pixelWidth: Number(x && x.pixelWidth) || 0,
        pixelHeight: Number(x && x.pixelHeight) || 0,
        refreshRate: Number(x && x.refreshRate) || 0,
        isVirtual: !!(x && x.isVirtual),
        modes: Array.isArray(x && x.modes) ? x.modes.map(m => Array.isArray(m) ? [Number(m[0]) || 0, Number(m[1]) || 0, Number(m[2]) || 1] : null).filter(Boolean) : []
      }));
    }
    if (d.activeDisplayId) sess.activeDisplayId = d.activeDisplayId;
    if (d.platform) sess.platform = d.platform;
    if (typeof d.accessibility === 'boolean') sess.accessibility = d.accessibility;
    if (typeof d.screenRecording === 'boolean') {
      sess.screenRecording = d.screenRecording;
      if (d.screenRecording === false && !sess.videoReady) {
        if (sess.slowTimer) { clearTimeout(sess.slowTimer); sess.slowTimer = null; }
        if (sess.timeoutTimer) { clearTimeout(sess.timeoutTimer); sess.timeoutTimer = null; }
        sess.connectError = '对方 Mac 未授予「屏幕录制」权限（热更新后原授权可能失效，请在对方「系统设置 → 隐私与安全性 → 屏幕与系统录音」中删除旧项后重新添加「灵域」并重启应用）。';
        if (sess.id === activeRemoteSessionId) updateRemoteLoadingMask();
      }
    }
    if (d.codec) sess.codec = d.codec;
    if (typeof d.hdr === 'boolean') sess.hdr = d.hdr;
    if (d.viewMode) sess.viewMode = d.viewMode;
    if (typeof d.audio === 'boolean') sess.audio = d.audio;
    if (typeof d.remoteCursor === 'boolean') sess.remoteCursor = d.remoteCursor;
    if (!sess.fpsUserChosen && Array.isArray(sess.displays) && sess.displays.length) {
      const ad = sess.displays.find(x => x.id === sess.activeDisplayId) || sess.displays[0];
      if (ad && ad.refreshRate) {
        const hz = Math.round(ad.refreshRate);
        sess.prefs.fps = hz >= 140 ? 144 : (hz >= 120 ? 120 : (hz >= 90 ? 90 : (hz >= 60 ? 60 : 30)));
      }
    }
    if (sess.id === activeRemoteSessionId) {
      renderTopSoundBtn();
      updateRemotePermBanner();
      if (document.getElementById('remoteCtrlBackdrop').classList.contains('open')) renderRemoteCtrlMenu();
    }
  } else if (d.type === 'sr-vdd-needed') {
    openVddModal();
  } else if (d.type === 'sr-mode-applied') {
    if (!d.ok && d.error) showToast(d.error, true);
    else if (d.ok) showToast(d.msg || '显示配置已生效');
  }
});

function toggleInputVis(inputId, btn) {
  const inp = document.getElementById(inputId);
  if (!inp) return;
  const show = inp.type === 'password';
  inp.type = show ? 'text' : 'password';
  if (btn) {
    btn.innerHTML = show
      ? '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>'
      : '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
  }
}

function setConnectPasteStatus(parsed, msg) {
  const bar = document.getElementById('connectPasteBar');
  const hint = document.getElementById('connectPasteHint');
  if (!bar || !hint) return;
  bar.classList.toggle('parsed', !!parsed);
  hint.innerHTML = parsed
    ? '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;"><polyline points="20 6 9 17 4 12"/></svg><span>' + esc(msg) + '</span>'
    : '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg><span>直接粘贴「一键复制」内容，自动拆分 ID 与验证码</span>';
}

function applyParsedInviteToConnectModal(parsed, sourceLabel) {
  if (!parsed) return false;
  const devEl = document.getElementById('manualRemoteDevice');
  const codeEl = document.getElementById('manualRemoteCode');
  const errEl = document.getElementById('manualConnectErr');
  if (errEl) errEl.style.display = 'none';
  if (parsed.device) devEl.value = parsed.device;
  if (parsed.code) codeEl.value = parsed.code;
  const summary = parsed.device && parsed.code
    ? (sourceLabel + '：' + parsed.device + ' · 验证码已填入')
    : (parsed.device ? (sourceLabel + '设备 ID：' + parsed.device) : (sourceLabel + '验证码已填入'));
  setConnectPasteStatus(true, summary);
  if (parsed.device && parsed.code) {
    setTimeout(() => document.getElementById('manualConnectBtn').focus(), 20);
  } else if (parsed.device) {
    setTimeout(() => codeEl.focus(), 20);
  }
  return true;
}

function handleConnectModalPaste(e) {
  const raw = (e.clipboardData && e.clipboardData.getData('text')) || '';
  const parsed = parseRemoteInvite(raw);
  if (parsed && (parsed.device || parsed.code)) {
    e.preventDefault();
    applyParsedInviteToConnectModal(parsed, '已自动识别');
  }
}

function onManualDeviceInput() {
  const devEl = document.getElementById('manualRemoteDevice');
  const parsed = parseRemoteInvite(devEl.value);
  if (parsed && parsed.device && parsed.code) {
    applyParsedInviteToConnectModal(parsed, '已自动识别');
  }
}

async function pasteAndParseInvite() {
  try {
    if (!navigator.clipboard || !navigator.clipboard.readText) {
      showToast('当前环境不支持直接读取剪贴板，请在输入框中按粘贴快捷键', true);
      return;
    }
    const text = await navigator.clipboard.readText();
    const parsed = parseRemoteInvite(text);
    if (parsed && (parsed.device || parsed.code)) {
      applyParsedInviteToConnectModal(parsed, '已从剪贴板识别');
      return;
    }
    const trimmed = (text || '').trim();
    if (!trimmed) { showToast('剪贴板为空', true); return; }
    if (/^[0-9a-fA-F]{4}\s*[0-9a-fA-F]{4}$/.test(trimmed) || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(trimmed)) {
      document.getElementById('manualRemoteDevice').value = /^\d/.test(trimmed) && trimmed.includes('.') ? trimmed : formatDeviceCode(trimmed);
      setConnectPasteStatus(true, '已填入设备 ID，请继续输入验证码');
      document.getElementById('manualRemoteCode').focus();
    } else {
      showToast('未在剪贴板中识别到 灵域 邀请信息', true);
    }
  } catch (_) {
    showToast('请在任意输入框中按 Ctrl+V / ⌘V 直接粘贴即可自动拆分');
  }
}

function handleVerifyModalPaste(e) {
  const raw = (e.clipboardData && e.clipboardData.getData('text')) || '';
  const parsed = parseRemoteInvite(raw);
  if (parsed && parsed.code) {
    e.preventDefault();
    document.getElementById('verifyCodeInput').value = parsed.code;
    document.getElementById('verifyCodeErr').style.display = 'none';
    showToast('已从粘贴内容自动提取验证码');
  }
}

function openVerifyCodeModal(peer) {
  pendingRemotePeer = peer;
  document.getElementById('verifyModalTitle').textContent = '验证并连接 · ' + (peer.name || peer.ip || peer.deviceId);
  const inp = document.getElementById('verifyCodeInput');
  inp.value = '';
  inp.type = 'password';
  document.getElementById('verifyCodeErr').style.display = 'none';
  document.getElementById('verifyCodeModal').classList.add('open');
  // Silently pre-fill if clipboard contains matching invite text for this device
  if (navigator.clipboard && navigator.clipboard.readText) {
    navigator.clipboard.readText().then((txt) => {
      const parsed = parseRemoteInvite(txt);
      if (!parsed || !parsed.code || !pendingRemotePeer) return;
      const pDid = (pendingRemotePeer.deviceId || '').replace(/[^a-fA-F0-9]/g, '').toLowerCase();
      const cDid = (parsed.device || '').replace(/[^a-fA-F0-9]/g, '').toLowerCase();
      if ((cDid && pDid && pDid.startsWith(cDid)) || (parsed.device && parsed.device === pendingRemotePeer.ip)) {
        if (!inp.value) {
          inp.value = parsed.code;
          showToast('已自动识别剪贴板中该设备的验证码');
        }
      }
    }).catch(() => {});
  }
  setTimeout(() => inp.focus(), 60);
}
function closeVerifyCodeModal() { document.getElementById('verifyCodeModal').classList.remove('open'); pendingRemotePeer = null; }

async function submitVerifyCode() {
  if (!pendingRemotePeer) return;
  let code = document.getElementById('verifyCodeInput').value.trim();
  const parsed = parseRemoteInvite(code);
  if (parsed && parsed.code) code = parsed.code;
  const errEl = document.getElementById('verifyCodeErr');
  const btn = document.getElementById('verifyCodeBtn');
  if (!code) { errEl.textContent = '请输入临时验证码或永久安全密码'; errEl.style.display = 'block'; return; }
  errEl.style.display = 'none';
  btn.disabled = true; btn.textContent = '正在校验…';
  try {
    const data = await apiPost('/api/action', {
      action: 'connectRemote',
      deviceId: pendingRemotePeer.deviceId || '',
      ip: pendingRemotePeer.ip || '',
      url: pendingRemotePeer.url || '',
      name: pendingRemotePeer.name || '',
      code
    });
    const peerName = pendingRemotePeer.name || pendingRemotePeer.ip || pendingRemotePeer.deviceId;
    const peerMeta = { id: data.sessionId || '', deviceId: pendingRemotePeer.deviceId, ip: pendingRemotePeer.ip, name: peerName };
    closeVerifyCodeModal();
    if (data.openedWindow) { showToast('已在独立远程窗口打开 ' + peerName); setTimeout(refreshNow, 250); }
    else if (data.embedUrl) openRemoteStage(data.embedUrl, peerName, peerMeta);
    else showToast('已建立远程连接');
  } catch (err) {
    errEl.textContent = err.message || '验证码校验失败';
    errEl.style.display = 'block';
  } finally {
    btn.disabled = false; btn.textContent = '验证并进入桌面';
  }
}

async function connectPeer(deviceId, ip, url, name, code) {
  const existing = findRemoteSessionByPeer(deviceId, ip, name);
  if (existing) {
    resumeRemoteStage(existing.id);
    return;
  }
  const key = deviceId || ip || url;
  if (connectingPeers[key]) return;
  connectingPeers[key] = true;
  lastRemoteSig = '';
  renderRemote();
  showToast('正在连接 ' + (name || ip || deviceId) + '…');
  try {
    const data = await apiPost('/api/action', {
      action: 'connectRemote',
      deviceId: deviceId || '', ip: ip || '', url: url || '', name: name || '', code: code || ''
    });
    if (data.needCode) openVerifyCodeModal({ deviceId, ip, url, name });
    else if (data.openedWindow) { showToast('已在独立远程窗口打开 ' + (name || ip || deviceId)); setTimeout(refreshNow, 250); }
    else if (data.embedUrl) openRemoteStage(data.embedUrl, name || ip || deviceId, { id: data.sessionId || '', deviceId, ip, name: name || ip || deviceId });
  } catch (err) {
    showToast(err.message || '无法建立远程桌面连接', true);
  } finally {
    delete connectingPeers[key];
    lastRemoteSig = '';
    renderRemote();
  }
}

function openConnectModal() {
  const devEl = document.getElementById('manualRemoteDevice');
  const codeEl = document.getElementById('manualRemoteCode');
  devEl.value = '';
  codeEl.value = '';
  codeEl.type = 'password';
  document.getElementById('manualConnectErr').style.display = 'none';
  setConnectPasteStatus(false, '');
  document.getElementById('connectModal').classList.add('open');
  // Silently try auto-parsing clipboard if it already holds SmartRealm invite text
  if (navigator.clipboard && navigator.clipboard.readText) {
    navigator.clipboard.readText().then((txt) => {
      if (!document.getElementById('connectModal').classList.contains('open')) return;
      if (devEl.value || codeEl.value) return;
      const parsed = parseRemoteInvite(txt);
      if (parsed && parsed.device && parsed.code) {
        applyParsedInviteToConnectModal(parsed, '已从剪贴板自动识别');
      }
    }).catch(() => {});
  }
  setTimeout(() => devEl.focus(), 60);
}
function closeConnectModal() { document.getElementById('connectModal').classList.remove('open'); }
async function connectManual() {
  const devEl = document.getElementById('manualRemoteDevice');
  const codeEl = document.getElementById('manualRemoteCode');
  const errEl = document.getElementById('manualConnectErr');
  const btn = document.getElementById('manualConnectBtn');

  let dev = devEl.value.trim();
  let code = codeEl.value.trim();
  const parsed = parseRemoteInvite(dev);
  if (parsed && parsed.device) {
    dev = parsed.device;
    devEl.value = dev;
    if (!code && parsed.code) { code = parsed.code; codeEl.value = code; }
  }
  if (!dev) {
    errEl.textContent = '请输入对方设备 ID（如 E940 A61B）或专网 IP';
    errEl.style.display = 'block';
    devEl.focus();
    return;
  }
  errEl.style.display = 'none';
  btn.disabled = true; btn.textContent = '正在连接…';
  try {
    const isURL = dev.startsWith('http://') || dev.startsWith('https://');
    const isIP = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(dev);
    const data = await apiPost('/api/action', {
      action: 'connectRemote',
      deviceId: isURL || isIP ? '' : dev,
      ip: isIP ? dev : '',
      url: isURL ? dev : '',
      name: dev,
      code
    });
    if (data.needCode) {
      errEl.textContent = '目标设备已开启验证码保护，请填写对方的 6 位临时验证码或永久安全密码';
      errEl.style.display = 'block';
      codeEl.focus();
      return;
    }
    closeConnectModal();
    if (data.openedWindow) { showToast('已在独立远程窗口打开 ' + dev); setTimeout(refreshNow, 250); }
    else if (data.embedUrl) openRemoteStage(data.embedUrl, dev, { id: data.sessionId || '', deviceId: isURL || isIP ? '' : dev, ip: isIP ? dev : '', name: dev });
    else showToast('已建立远程连接');
  } catch (err) {
    errEl.textContent = err.message || '连接失败，请检查设备 ID 与验证码是否正确';
    errEl.style.display = 'block';
  } finally {
    btn.disabled = false; btn.textContent = '验证并进入桌面';
  }
}

document.addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
    if (isRemoteMode || document.getElementById('remoteStageOverlay').classList.contains('open')) {
      e.preventDefault();
      remoteFrameCmd('sr-step-display', { delta: e.key === 'ArrowRight' ? 1 : -1 });
      return;
    }
  }
  if (e.ctrlKey && e.altKey && (e.key === 'g' || e.key === 'G')) {
    if (isRemoteMode || document.getElementById('remoteStageOverlay').classList.contains('open')) {
      e.preventDefault();
      toggleRemoteHideBar();
      return;
    }
  }
  if (e.key !== 'Escape') return;
  if (document.getElementById('remoteCtrlBackdrop').classList.contains('open')) closeRemoteCtrlMenu();
  else if (document.getElementById('connectModal').classList.contains('open')) closeConnectModal();
  else if (document.getElementById('verifyCodeModal').classList.contains('open')) closeVerifyCodeModal();
  else if (document.getElementById('permPassModal').classList.contains('open')) closePermPassModal();
});

function setMeshMode(mode) {
  const label = mode === 'off' ? '已关闭异地组网（Tailscale）' : (mode === 'builtin' ? '正在切换至内置组网…' : '已切换为跟随系统 Tailscale');
  doAction('setMeshMode', label, { meshMode: mode });
}

function toggleAutoUpgrade() {
  if (!state) return;
  const next = !(state.autoUpgrade !== false);
  state.autoUpgrade = next;
  renderSettings();
  doAction('setAutoUpgrade', next ? '已开启自动静默更新' : '已关闭自动静默更新', { enabled: next });
}

let logEvents = [];
let activeConns = [];
let logAutoRefresh = true;
let logPollTick = 0;
let expandedEventKeys = {};

function switchLogSub(sub) {
  logSub = sub;
  document.getElementById('segEvents').classList.toggle('active', sub === 'events');
  document.getElementById('segConns').classList.toggle('active', sub === 'conns');
  document.getElementById('segTasks').classList.toggle('active', sub === 'tasks');
  document.getElementById('segRaw').classList.toggle('active', sub === 'raw');
  const isTask = (sub === 'tasks');
  const isConn = (sub === 'conns');
  document.getElementById('logFilterBar').classList.toggle('hidden', isTask);
  document.getElementById('logFilters').classList.toggle('hidden', isConn);
  document.getElementById('btnLogAuto').classList.toggle('hidden', isTask);
  document.getElementById('btnLogCopy').classList.toggle('hidden', isTask || isConn);
  document.getElementById('btnLogOpenFile').classList.toggle('hidden', isTask || isConn);
  const btnClear = document.getElementById('btnLogClear');
  if (btnClear) btnClear.classList.toggle('hidden', isTask || isConn);
  document.getElementById('btnCloseConns').classList.toggle('hidden', !isConn);
  document.getElementById('btnClearTasks').classList.toggle('hidden', !isTask);
  document.getElementById('eventTimeline').classList.toggle('hidden', sub !== 'events');
  document.getElementById('connList').classList.toggle('hidden', !isConn);
  document.getElementById('logPanel').classList.toggle('hidden', sub !== 'raw');
  document.getElementById('taskList').classList.toggle('hidden', !isTask);
  if (isTask) renderTasksView();
  else if (isConn) loadConnections();
  else loadLogs(false);
}

function onLogSearchInput() {
  if (logSub === 'conns') renderConnectionsView();
  else renderLogsView();
}

async function loadConnections() {
  try {
    const res = await fetch('/api/connections?t=' + encodeURIComponent(tok), { cache: 'no-store' });
    const data = await res.json();
    activeConns = (data && Array.isArray(data.connections)) ? data.connections : [];
    renderConnectionsView();
  } catch (_) {
    document.getElementById('connList').innerHTML = '<div class="empty-card"><div class="empty-title">暂无实时连接</div></div>';
  }
}

async function closeAllProxyConns() {
  try {
    await apiPost('/api/action', { action: 'closeAllConns' });
    showToast('已断开全部活跃代理连接');
    setTimeout(loadConnections, 250);
  } catch (err) { showToast(err.message || '操作失败', true); }
}

function renderConnectionsView() {
  const box = document.getElementById('connList');
  const q = (document.getElementById('logSearch').value || '').trim().toLowerCase();
  const list = activeConns.filter(c => {
    if (!q) return true;
    const m = c.metadata || {};
    const hay = ((m.process || '') + ' ' + (m.host || '') + ' ' + (m.destinationIP || '') + ' ' + (c.rule || '') + ' ' + (c.rulePayload || '') + ' ' + ((c.chains || []).join(' '))).toLowerCase();
    return hay.includes(q);
  }).slice(0, 120);
  if (!list.length) {
    box.innerHTML = '<div class="empty-card"><div class="empty-title">暂无活跃连接</div><div class="empty-sub">代理开启后，这里会实时展示每个应用（如飞书、浏览器、终端）命中的分流规则与出口线路。</div></div>';
    return;
  }
  box.innerHTML = list.map(c => {
    const m = c.metadata || {};
    const host = (m.host || m.destinationIP || '—') + (m.destinationPort ? (':' + m.destinationPort) : '');
    const proc = m.process || m.type || '应用';
    const chains = Array.isArray(c.chains) && c.chains.length ? c.chains[0] : 'DIRECT';
    const isDirect = chains === 'DIRECT';
    const rule = c.rule ? (c.rule + (c.rulePayload ? ('(' + c.rulePayload + ')') : '')) : '规则';
    return '<div class="conn-row">' +
      '<div class="conn-main">' +
        '<div class="conn-top"><span class="ev-badge ' + (isDirect ? 'm-upgrade' : 'm-remote') + '">' + esc(chains) + '</span><span class="conn-host">' + esc(host) + '</span></div>' +
        '<div class="conn-sub"><span>' + esc(proc) + '</span><span>·</span><span>' + esc(rule) + '</span><span>·</span><span>' + esc((m.network || 'tcp').toUpperCase()) + '</span></div>' +
      '</div>' +
      '<div class="conn-meta"><div>↓ ' + fmtBytes(c.download || 0) + '</div><div>↑ ' + fmtBytes(c.upload || 0) + '</div></div>' +
    '</div>';
  }).join('');
}

function toggleLogAutoRefresh() {
  logAutoRefresh = !logAutoRefresh;
  const btn = document.getElementById('btnLogAuto');
  btn.classList.toggle('on', logAutoRefresh);
  showToast(logAutoRefresh ? '已开启日志实时刷新' : '已暂停日志自动刷新');
  if (logAutoRefresh) loadLogs(false);
}

function copyRecentLogs() {
  const src = (logLines || []).slice(0, 50).map(l => l.raw || ((l.time || '') + ' ' + (l.title || ''))).reverse().join('\n');
  if (!src) { showToast('暂无可复制的日志', true); return; }
  copyText(src, '已复制最近 ' + Math.min(50, logLines.length) + ' 条排障日志');
}

function setLogFilter(f) {
  logFilter = f;
  document.querySelectorAll('#logFilters .chip').forEach(b => b.classList.toggle('active', b.dataset.lf === f));
  renderLogsView();
}

async function clearLogs() {
  try {
    const res = await fetch('/api/logs/clear?t=' + encodeURIComponent(tok), { method: 'POST' });
    if (!res.ok) throw new Error(await res.text());
    logEvents = [];
    logLines = [];
    renderLogsView();
    if (activeTab === 'overview') renderOverviewBottomCards();
    showToast('运行日志已清空');
  } catch (e) {
    showToast('清空日志失败：' + (e && e.message ? e.message : '未知错误'), true);
  }
}

async function loadLogs(showTip) {
  try {
    const res = await fetch('/api/logs?t=' + encodeURIComponent(tok), { cache: 'no-store' });
    const data = await res.json();
    logEvents = data.events || [];
    logLines = data.lines || [];
    renderLogsView();
    if (activeTab === 'overview') renderOverviewBottomCards();
    if (showTip) showToast('日志已刷新');
  } catch (_) {
    document.getElementById('eventTimeline').innerHTML = '<div class="empty-card"><div class="empty-title">日志加载失败</div></div>';
  }
}

function fmtDateLabel(dateStr) {
  if (!dateStr) return '近期记录';
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  const today = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
  const y = new Date(now.getTime() - 86400000);
  const yesterday = y.getFullYear() + '-' + pad(y.getMonth() + 1) + '-' + pad(y.getDate());
  if (dateStr === today) return '今天 · ' + dateStr;
  if (dateStr === yesterday) return '昨天 · ' + dateStr;
  return dateStr;
}

function toggleEventExpand(key) {
  expandedEventKeys[key] = !expandedEventKeys[key];
  renderLogsView();
}

function copyEventRaw(idx) {
  const list = window.__srFilteredEvents || [];
  const item = list[idx];
  if (!item) return;
  const txt = (item.steps && item.steps.length) ? item.steps.join('\n') : (item.raw || item.title || '');
  copyText(txt, '已复制该事件原始报文');
}

function matchLogFilter(item, f) {
  if (f === 'all') return true;
  if (f === 'err') return item.level === 'err' || item.level === 'warn';
  return item.module === f;
}

function renderLogsView() {
  const source = (logSub === 'raw') ? logLines : logEvents;
  const counts = { all: source.length, proxy: 0, remote: 0, mesh: 0, security: 0, upgrade: 0, err: 0 };
  source.forEach(l => {
    if (l.module === 'proxy') counts.proxy++;
    if (l.module === 'remote') counts.remote++;
    if (l.module === 'mesh') counts.mesh++;
    if (l.module === 'security') counts.security++;
    if (l.module === 'upgrade') counts.upgrade++;
    if (l.level === 'err' || l.level === 'warn') counts.err++;
  });
  const setCnt = (id, n) => { const el = document.getElementById(id); if (el) el.textContent = n > 0 ? String(n) : ''; };
  setCnt('cntAll', counts.all);
  setCnt('cntProxy', counts.proxy);
  setCnt('cntRemote', counts.remote);
  setCnt('cntMesh', counts.mesh);
  setCnt('cntSecurity', counts.security);
  setCnt('cntUpgrade', counts.upgrade);
  setCnt('cntErr', counts.err);
  const chipErr = document.getElementById('chipErr');
  if (chipErr) chipErr.classList.toggle('has-err', counts.err > 0);

  const q = (document.getElementById('logSearch').value || '').trim().toLowerCase();
  const filtered = source.filter(l => {
    if (!matchLogFilter(l, logFilter)) return false;
    if (!q) return true;
    const hay = ((l.title || '') + ' ' + (l.detail || '') + ' ' + (l.raw || '') + ' ' + (l.tag || '')).toLowerCase();
    return hay.includes(q);
  });

  if (logSub === 'raw') {
    const panel = document.getElementById('logPanel');
    if (!filtered.length) {
      panel.innerHTML = '<div style="color:#7C92A4;padding:12px;">暂无匹配的原始日志</div>';
      return;
    }
    panel.innerHTML = filtered.map(l => {
      const cls = (l.level === 'err' || l.level === 'warn') ? l.level : (l.module || '');
      return '<div class="log-row">' +
        '<span class="log-time">' + esc(l.time || '--:--:--') + '</span>' +
        '<span class="log-tag ' + esc(cls) + '">' + esc(l.tag || '系统') + '</span>' +
        '<span class="log-msg">' + esc(l.raw || l.title || '') + '</span>' +
      '</div>';
    }).join('');
    return;
  }

  const timeline = document.getElementById('eventTimeline');
  window.__srFilteredEvents = filtered;
  if (!filtered.length) {
    timeline.innerHTML = '<div class="empty-card"><div class="empty-title">暂无匹配的运行事件</div><div class="empty-sub">当前筛选条件下没有记录，可切换至「全部」或「原始日志」查看底层输出。</div></div>';
    return;
  }

  let html = '';
  let lastDate = null;
  filtered.forEach((l, idx) => {
    const d = l.date || '';
    if (d !== lastDate) {
      lastDate = d;
      html += '<div class="ev-date-sep">' + esc(fmtDateLabel(d)) + '</div>';
    }
    const key = (l.date || '') + '|' + (l.time || '') + '|' + (l.title || '') + '|' + idx;
    const open = !!expandedEventKeys[key];
    const isErr = l.level === 'err';
    const isWarn = l.level === 'warn';
    const badgeCls = isErr ? 'm-err' : (isWarn ? 'm-warn' : ('m-' + (l.module || 'system')));
    const cardCls = isErr ? ' lv-err' : (isWarn ? ' lv-warn' : '');
    const rawLines = (l.steps && l.steps.length) ? l.steps : [l.raw || l.title || ''];
    const stepsBadge = (l.steps && l.steps.length > 1) ? ('<span class="ev-steps-cnt">' + l.steps.length + ' 步</span>') : '';
    html += '<div class="ev-card' + cardCls + (open ? ' open' : '') + '">' +
      '<button class="ev-card-main" type="button" onclick="toggleEventExpand(' + jsArg(key) + ')">' +
        '<span class="ev-badge ' + badgeCls + '">' + esc(l.tag || '系统') + '</span>' +
        '<div class="ev-body">' +
          '<div class="ev-title">' + esc(l.title || l.raw || '') + '</div>' +
          (l.detail ? '<div class="ev-detail">' + esc(l.detail) + '</div>' : '') +
        '</div>' +
        '<div class="ev-meta">' + stepsBadge + '<span>' + esc(l.time || '') + '</span><span class="ev-chev">›</span></div>' +
      '</button>' +
      '<div class="ev-raw selectable">' +
        '<div class="ev-raw-head"><span>原始日志报文</span><button class="link-btn" type="button" onclick="event.stopPropagation();copyEventRaw(' + idx + ')">复制报文</button></div>' +
        rawLines.map(rl => '<div class="ev-raw-line">' + esc(rl) + '</div>').join('') +
      '</div>' +
    '</div>';
  });
  timeline.innerHTML = html;
}

function renderTasksView() {
  const list = document.getElementById('taskList');
  const tasks = (state && state.tasks) || [];
  if (!tasks.length) {
    list.innerHTML = '<div class="empty-card"><div class="empty-title">暂无指令记录</div><div class="empty-sub">本地触发的测速、切线、升级或管理端下发的远控任务会展示在这里。</div></div>';
    return;
  }
  list.innerHTML = tasks.map(t => {
    const pillCls = t.status === 'done' ? 'pill-green' : (t.status === 'error' ? 'pill-red' : 'pill-blue');
    const stTxt = t.status === 'done' ? '已完成' : (t.status === 'error' ? '失败' : '执行中');
    const dur = t.durationMs > 0 ? ((t.durationMs / 1000).toFixed(1) + 's') : '';
    const ts = t.startedAt ? new Date(t.startedAt * 1000).toLocaleTimeString('zh-CN', { hour12: false }) : '';
    return '<div class="task-row">' +
      '<div><div class="task-title">' + esc(t.label || t.action) + (t.detail ? ' · ' + esc(t.detail) : '') + '</div>' +
      '<div class="task-sub">' + esc(t.source || '本机') + (ts ? ' · ' + ts : '') + (dur ? ' · 耗时 ' + dur : '') + '</div></div>' +
      '<span class="pill ' + pillCls + '">' + stTxt + '</span>' +
    '</div>';
  }).join('');
}

async function submitEnroll() {
  const token = document.getElementById('enrollToken').value.trim();
  const label = document.getElementById('enrollLabel').value.trim();
  const errEl = document.getElementById('enrollErr');
  const btn = document.getElementById('enrollBtn');
  if (!token) { errEl.textContent = '请输入激活码'; errEl.style.display = 'block'; return; }
  errEl.style.display = 'none';
  btn.disabled = true; btn.textContent = '正在激活…';
  try {
    await apiPost('/api/enroll', { token, label });
    document.getElementById('enrollOverlay').classList.remove('open');
    showToast('激活成功，正在初始化…');
    setTimeout(refreshNow, 1200);
  } catch (err) {
    errEl.textContent = err.message || '激活失败';
    errEl.style.display = 'block';
  } finally {
    btn.disabled = false; btn.textContent = '激活并开始使用';
  }
}

function buildSparkPoints(w, h) {
  w = w || 110;
  h = h || 32;
  const maxVal = Math.max(1024, ...speedHistory);
  const step = w / (speedHistory.length - 1);
  return speedHistory.map((v, i) => {
    const x = (i * step).toFixed(1);
    const y = ((h - 2) - (v / maxVal) * (h - 6)).toFixed(1);
    return x + ',' + y;
  }).join(' ');
}

function renderChrome() {
  const s = state || {};
  const m = s.mesh || {};
  const c = s.core || {};
  const online = !!s.online;
  const routes = s.routes || [];
  const tasks = s.tasks || [];

  const egBanner = document.getElementById('exitGuardBanner');
  if (egBanner) {
    const blocked = !!c.exitGuardBlocked;
    egBanner.classList.toggle('hidden', !blocked);
    if (blocked) {
      const egText = document.getElementById('exitGuardText');
      if (egText) egText.textContent = c.exitGuardReason || ('固定出口 ' + (c.expectedExit || '') + ' 异常，外网已强制 REJECT 拒网防止泄漏');
    }
  }

  const verStr = 'v' + (s.version || '1.8.1');
  const upg = s.upgrade || {};
  const bv = document.getElementById('brandVer');
  if (bv) {
    if (upg.active) {
      bv.className = 'brand-ver brand-ver-btn has-update';
      bv.innerHTML = '<span class="spin-dot" style="width:8px;height:8px;border-width:1.6px;"></span><span>' + (upg.percent || 0) + '%</span>';
      bv.setAttribute('data-tip', upg.message || '正在下载客户端更新…');
    } else if (upg.readyToInstall && upg.targetVersion) {
      bv.className = 'brand-ver brand-ver-btn has-update';
      bv.innerHTML = '<span class="brand-ver-dot" style="background:var(--green);"></span><span>待安装</span>';
      bv.setAttribute('data-tip', upg.targetVersion + ' 已下载并验签完成，点击确认安装并重启');
    } else if (checkingUpdateBusy) {
      bv.className = 'brand-ver brand-ver-btn';
      bv.innerHTML = '<span class="spin-dot" style="width:8px;height:8px;border-width:1.6px;"></span><span>检查中</span>';
      bv.setAttribute('data-tip', '正在检查是否有新版本…');
    } else if (s.updateAvailable && s.latestVersion) {
      bv.className = 'brand-ver brand-ver-btn has-update';
      bv.innerHTML = '<span>' + esc(verStr) + '</span><span class="brand-ver-dot"></span><span>新</span>';
      bv.setAttribute('data-tip', '发现新版本 ' + s.latestVersion + '，点击查看并决定是否升级');
    } else {
      bv.className = 'brand-ver brand-ver-btn';
      bv.textContent = verStr;
      bv.setAttribute('data-tip', '当前 ' + verStr + ' · 点击检查新版本');
    }
  }
  const acctEl = document.getElementById('brandAcct');
  if (acctEl) {
    if (m.account) {
      acctEl.textContent = '@' + m.account;
      acctEl.classList.remove('hidden');
    } else {
      acctEl.classList.add('hidden');
    }
  }
  document.getElementById('sideDot').classList.toggle('on', online);

  const ovB = document.getElementById('navOverviewBadge');
  ovB.textContent = online ? '在线' : '待机';
  ovB.className = 'nav-badge' + (online ? ' ok' : '');

  document.getElementById('navNodesBadge').textContent = String(routes.length);

  const navMeshB = document.getElementById('navMeshBadge');
  if (navMeshB) {
    if (m.running) {
      navMeshB.textContent = (m.onlineCount || 0) + '/' + (m.totalCount || 0);
      navMeshB.className = 'nav-badge ok';
    } else if (m.connecting) {
      navMeshB.textContent = '连接中';
      navMeshB.className = 'nav-badge';
    } else {
      navMeshB.textContent = '未开';
      navMeshB.className = 'nav-badge';
    }
  }

  const navRemB = document.getElementById('navRemoteBadge');
  const activeIncoming = (s.remote && s.remote.activeSessions) || 0;
  const liveDeskCntBadge = ((s.remoteSessions && s.remoteSessions.length) || 0) || remoteSessions.length;
  if (activeIncoming > 0) {
    navRemB.textContent = '受控中';
    navRemB.className = 'nav-badge warn';
  } else if (liveDeskCntBadge > 0) {
    navRemB.textContent = '远控中';
    navRemB.className = 'nav-badge ok';
  } else if (s.remote && s.remote.running) {
    navRemB.textContent = '就绪';
    navRemB.className = 'nav-badge ok';
  } else {
    navRemB.textContent = '未开';
    navRemB.className = 'nav-badge';
  }

  const navSecB = document.getElementById('navSecurityBadge');
  if (navSecB) {
    if (c.exitGuardBlocked) {
      navSecB.textContent = '熔断';
      navSecB.className = 'nav-badge warn';
    } else if (c.ssfpEnabled && c.coreRunning) {
      navSecB.textContent = 'SSFP';
      navSecB.className = 'nav-badge ok';
    } else if (c.coreRunning) {
      navSecB.textContent = '标准';
      navSecB.className = 'nav-badge';
    } else {
      navSecB.textContent = '待机';
      navSecB.className = 'nav-badge';
    }
  }

  const taskB = document.getElementById('navTaskBadge');
  const runningCnt = tasks.filter(t => t.status === 'running').length;
  const recentErrCnt = (logEvents || []).filter(e => e.level === 'err').length;
  if (runningCnt > 0) {
    taskB.classList.remove('hidden');
    taskB.textContent = '执行中';
    taskB.className = 'nav-badge ok';
  } else if (recentErrCnt > 0) {
    taskB.classList.remove('hidden');
    taskB.textContent = String(recentErrCnt);
    taskB.className = 'nav-badge warn';
  } else {
    taskB.classList.add('hidden');
  }

  // Topbar live controlled indicator & background remote sessions pill
  const ctrlPill = document.getElementById('topControlledPill');
  if (activeIncoming > 0) {
    ctrlPill.classList.remove('hidden');
    document.getElementById('topControlledText').textContent = '正在被远程控制' + (activeIncoming > 1 ? (' (' + activeIncoming + ')') : '');
  } else {
    ctrlPill.classList.add('hidden');
  }

  const sessPill = document.getElementById('topSessionsPill');
  const stageOpen = document.getElementById('remoteStageOverlay').classList.contains('open');
  const liveDeskCnt = ((s.remoteSessions && s.remoteSessions.length) || 0) || remoteSessions.length;
  if (liveDeskCnt > 0 && !stageOpen) {
    sessPill.classList.remove('hidden');
    document.getElementById('topSessionsText').textContent = liveDeskCnt + ' 台远程中 · 显示远控窗口';
  } else {
    sessPill.classList.add('hidden');
  }

  // Topbar status pills
  const tp = document.getElementById('topProxyPill');
  tp.className = 'pill ' + (online ? 'pill-green' : 'pill-gray');
  document.getElementById('topProxyText').textContent = online ? '代理已连接' : '代理待机';

  const tm = document.getElementById('topMeshPill');
  if (m.running && m.selfIP) {
    tm.classList.remove('hidden');
    document.getElementById('topMeshText').textContent = '组网 ' + m.selfIP;
  } else {
    tm.classList.add('hidden');
  }

  // Sidebar 3-card telemetry dock
  document.getElementById('rateUp').textContent = '↑ ' + fmtRate(s.upSpeed);
  document.getElementById('rateDn').textContent = '↓ ' + fmtRate(s.downSpeed);
  document.getElementById('sideDelay').textContent = s.delayMs > 0 ? (s.delayMs + ' ms') : (online ? '在线' : '待机');
  document.getElementById('sparkLine').setAttribute('points', buildSparkPoints(110, 32));

  const upTot = s.trafficUp || 0;
  const dnTot = s.trafficDown || 0;
  const sum = upTot + dnTot;
  document.getElementById('trafficTotal').textContent = fmtBytes(sum);
  document.getElementById('trafficUp').textContent = '↑ ' + fmtBytes(upTot);
  document.getElementById('trafficDn').textContent = '↓ ' + fmtBytes(dnTot);
  if (sum > 0) {
    const upPct = Math.max(8, Math.min(92, Math.round((upTot / sum) * 100)));
    document.getElementById('ratioUp').style.width = upPct + '%';
    document.getElementById('ratioDn').style.width = (100 - upPct) + '%';
  }

  document.getElementById('sideExit').textContent = s.exitIP || '—';
  document.getElementById('sideMbps').textContent = s.downMbps > 0 ? (s.downMbps.toFixed(1) + ' Mbps') : (online ? '就绪' : '—');
  const peerOn = (m.peers || []).filter(p => !p.self && p.online).length;
  const sideMeshEl = document.getElementById('sideMesh');
  if (m.running && m.selfIP) {
    sideMeshEl.textContent = m.selfIP;
    sideMeshEl.dataset.tip = '点击复制本机互联 IP（' + m.selfIP + ' · ' + peerOn + ' 台对端在线）';
  } else if (m.running) {
    sideMeshEl.textContent = peerOn + ' 台在线';
    sideMeshEl.dataset.tip = '设备互联已连接';
  } else {
    sideMeshEl.textContent = m.connecting ? '连接中…' : '未开启';
    sideMeshEl.dataset.tip = '设备互联未开启';
  }
}

function renderOverview() {
  const s = state || {};
  const c = s.core || {};
  const online = !!s.online;
  const builtinOn = !!(c.coreRunning || c.mode === 'builtin');

  if (proxyPowerPending === 'starting' && (online || c.lastError)) {
    proxyPowerPending = null;
    clearTimeout(proxyPowerPendingTimer);
  } else if (proxyPowerPending === 'stopping' && !builtinOn) {
    proxyPowerPending = null;
    clearTimeout(proxyPowerPendingTimer);
  } else if (proxyPowerPending === 'migrating' && (builtinOn || c.lastError)) {
    proxyPowerPending = null;
    clearTimeout(proxyPowerPendingTimer);
  }

  const pBtn = document.getElementById('powerBtn');
  const pBusy = !!(c.downloading || proxyPowerPending);
  pBtn.classList.toggle('on', proxyPowerPending === 'stopping' ? false : (proxyPowerPending ? true : online));
  pBtn.classList.toggle('busy', pBusy);
  pBtn.disabled = pBusy;
  pBtn.dataset.tip = builtinOn
    ? '点击关闭内置加速引擎'
    : (online ? '当前为外部代理，点击平滑切换至内置内核' : '点击一键启动内置加速引擎');
  pBtn.innerHTML = pBusy
    ? '<span class="spin-dot" style="width:18px;height:18px;border-width:2.4px;"></span>'
    : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M18.36 6.64a9 9 0 1 1-12.73 0"/><line x1="12" y1="2" x2="12" y2="12"/></svg>';

  // Running task banner
  const runningTask = (s.tasks || []).find(t => t.status === 'running');
  const lb = document.getElementById('liveBanner');
  lb.classList.toggle('hidden', !runningTask);
  if (runningTask) {
    document.getElementById('liveBannerText').textContent = '正在执行：' + (runningTask.label || runningTask.action) + (runningTask.detail ? (' · ' + runningTask.detail) : '');
  }

  // Hero card
  const nodeEl = document.getElementById('heroNode');
  if (c.downloading) {
    nodeEl.textContent = '正在准备内置加速内核…';
  } else if (online) {
    nodeEl.innerHTML = fmtNodeHTML(s.node || '已连接');
  } else {
    nodeEl.textContent = '代理未开启';
  }

  const modePill = document.getElementById('heroModePill');
  if (online) {
    modePill.className = 'pill ' + (s.fixed ? 'pill-amber' : 'pill-blue');
    modePill.textContent = s.fixed ? '手动锁定' : '自动择优';
  } else {
    modePill.className = 'pill pill-gray';
    modePill.textContent = '待机中';
  }

  const engPill = document.getElementById('heroEnginePill');
  if (builtinOn) {
    engPill.className = 'pill pill-green';
    engPill.textContent = '内置 Mihomo';
  } else if (online) {
    engPill.className = 'pill pill-amber';
    engPill.textContent = '外部代理';
  } else {
    engPill.className = 'pill pill-gray';
    engPill.textContent = '未运行';
  }

  document.getElementById('heroExitChip').textContent = s.exitIP ? ('出口 ' + s.exitIP) : '出口 —';
  const ssfpPill = document.getElementById('heroSSFPPill');
  if (ssfpPill) {
    const showBadge = builtinOn || !!c.ssfpAvailable;
    ssfpPill.classList.toggle('hidden', !showBadge);
    if (showBadge) {
      if (c.exitGuardBlocked) {
        ssfpPill.className = 'pill pill-click pill-red';
        ssfpPill.textContent = '出口已熔断 · 点击查看';
      } else if (c.ssfpEnabled && c.ssfpAvailable) {
        ssfpPill.className = 'pill pill-click pill-green';
        ssfpPill.textContent = '抗指纹 ' + (c.ssfpGroup || 'SSFP') + ' · 已开启';
      } else {
        ssfpPill.className = 'pill pill-click pill-gray';
        ssfpPill.textContent = '安全加固 · 标准模式';
      }
    }
  }
  document.getElementById('btnMeasure').disabled = !online;
  document.getElementById('btnAll').disabled = !online;
  document.getElementById('btnAuto').disabled = !online;

  // 4 Big KPI Cards
  const dEl = document.getElementById('mDelay');
  if (online && s.delayMs > 0) {
    dEl.textContent = s.delayMs + ' ms';
    dEl.className = 'metric-val ' + (s.delayMs < 260 ? 'good' : (s.delayMs < 500 ? 'mid' : 'bad'));
  } else {
    dEl.textContent = '—'; dEl.className = 'metric-val';
  }

  const lEl = document.getElementById('mLoss');
  if (online) {
    const loss = s.lossPct || 0;
    lEl.textContent = loss + '%';
    lEl.className = 'metric-val ' + (loss === 0 ? 'good' : (loss <= 5 ? 'mid' : 'bad'));
  } else {
    lEl.textContent = '—'; lEl.className = 'metric-val';
  }

  const jEl = document.getElementById('mJitter');
  if (online && s.jitterMs > 0) {
    jEl.textContent = s.jitterMs + ' ms';
    jEl.className = 'metric-val ' + (s.jitterMs < 80 ? 'good' : (s.jitterMs < 200 ? 'mid' : 'bad'));
  } else {
    jEl.textContent = online ? '0 ms' : '—'; jEl.className = 'metric-val';
  }

  const mbEl = document.getElementById('mMbps');
  if (online && s.downMbps > 0) {
    mbEl.textContent = s.downMbps.toFixed(1) + ' Mbps';
    mbEl.className = 'metric-val ' + (s.downMbps >= 10 ? 'good' : (s.downMbps >= 3 ? 'mid' : 'bad'));
  } else {
    mbEl.textContent = online ? '就绪' : '—'; mbEl.className = 'metric-val';
  }

  // Left Control Card: Engine & Subscription
  const coreSig = (builtinOn ? 'B' : (online ? 'E' : 'O')) + '|' + (c.downloading ? '1' : '0');
  if (coreSig !== lastCoreCtrlSig) {
    lastCoreCtrlSig = coreSig;
    const box = document.getElementById('coreControlsBox');
    if (c.downloading) {
      box.innerHTML = '<div class="ctrl-desc">正在安全下载并校验内置 Mihomo 内核，请稍候几秒…</div>';
    } else if (builtinOn) {
      box.innerHTML =
        '<div class="ctrl-desc">灵域 · CloudRealm 内置 Mihomo 内核正在接管本机代理，支持开机自启与无感订阅更新。</div>' +
        '<div class="ctrl-actions">' +
          '<button class="btn btn-primary" onclick="switchTab(\'nodes\')">切换代理节点</button>' +
          '<button class="btn btn-danger-soft" onclick="doAction(\'stopCore\',\'正在停止内置内核…\')">停止内置内核</button>' +
        '</div>';
    } else if (online) {
      box.innerHTML =
        '<div class="ctrl-desc">检测到外部代理正在运行。点击下方按钮可无感迁移至灵域内置内核，之后无需再打开外部客户端。</div>' +
        '<div class="ctrl-actions">' +
          '<button class="btn btn-primary" onclick="doAction(\'migrateCore\',\'正在平滑切换至内置内核…\')">一键迁移至内置内核</button>' +
          '<button class="btn" onclick="switchTab(\'nodes\')">查看全部节点</button>' +
        '</div>';
    } else {
      box.innerHTML =
        '<div class="ctrl-desc">当前处于待机状态。点击下方按钮一键启动灵域内置 Mihomo 引擎，自动拉取订阅并保持固定出口。</div>' +
        '<div class="ctrl-actions">' +
          '<button class="btn btn-primary" onclick="doAction(\'startCore\',\'正在启动内置加速引擎…\')">一键启动内置内核</button>' +
        '</div>';
    }
  }
  const errBox = document.getElementById('coreErr');
  errBox.classList.toggle('hidden', !c.lastError);
  if (c.lastError) errBox.textContent = c.lastError;

  // Right Control Card: System Proxy, TUN & Allow LAN switches
  const swSys = document.getElementById('swSysProxy');
  const swTun = document.getElementById('swTun');
  const swLan = document.getElementById('swAllowLan');
  swSys.classList.toggle('on', builtinOn && !!c.systemProxy);
  swSys.disabled = !builtinOn;
  swTun.classList.toggle('on', builtinOn && !!c.tunEnabled);
  swTun.disabled = !builtinOn;
  if (swLan) {
    swLan.classList.toggle('on', builtinOn && !!c.allowLan);
    swLan.disabled = !builtinOn;
  }

  renderOverviewBottomCards();
}

let lastOvQuickRemoteSig = '';
let lastOvEventsSig = '';
let ovLogFetchTick = 0;

function renderOverviewBottomCards() {
  const s = state || {};
  const m = s.mesh || {};
  const r = s.remote || {};

  // 1. Bottom-Left Card: Quick Remote Devices
  const hostPill = document.getElementById('ovRemoteHostPill');
  if (hostPill) {
    if (r.running && (r.activeSessions || 0) > 0) {
      hostPill.className = 'pill pill-red';
      hostPill.textContent = '正在被控';
    } else if (r.running) {
      hostPill.className = 'pill pill-green';
      hostPill.textContent = '被控已就绪';
    } else {
      hostPill.className = 'pill pill-gray';
      hostPill.textContent = '本机被控未开';
    }
  }

  const qrBox = document.getElementById('ovQuickRemote');
  if (qrBox) {
    const allPeers = (m.peers || []).filter(p => !p.self);
    const deskPeers = allPeers.filter(isDesktopPeer);
    const peers = deskPeers.length ? deskPeers : allPeers;
    const openPool = (s.remoteSessions) || remoteSessions;
    const sig = (m.running ? '1' : '0') + '|' + (m.connecting ? '1' : '0') + '|' +
      openPool.map(x => x.id + ':' + (x.deviceId || x.ip)).join(',') + '|' +
      peers.map(p => (p.deviceId || p.ip) + ':' + (p.online ? 1 : 0) + ':' + (p.name || '') + ':' + (connectingPeers[p.deviceId || p.ip] ? 1 : 0)).join(',');
    if (sig !== lastOvQuickRemoteSig) {
      lastOvQuickRemoteSig = sig;
      if (!m.running) {
        qrBox.innerHTML = '<div class="home-empty-hint">' +
          (m.connecting ? '正在连接内置异地组网…' : '设备互联未开启 · <button class="link-btn" onclick="setMeshMode(\'builtin\')">一键开启组网</button>') +
        '</div>';
      } else if (!peers.length) {
        qrBox.innerHTML = '<div class="home-empty-hint">暂无其他同账号设备 · <button class="link-btn" onclick="openConnectModal()">使用连接码远程</button></div>';
      } else {
        const topPeers = [...peers]
          .sort((a, b) => ((b.online ? 2 : 0) + (b.deviceId ? 1 : 0)) - ((a.online ? 2 : 0) + (a.deviceId ? 1 : 0)))
          .slice(0, 3);
        qrBox.innerHTML = topPeers.map(p => {
          const canCtrl = !!(p.online && p.deviceId);
          const key = p.deviceId || p.ip;
          const busy = !!connectingPeers[key];
          const activeSess = findRemoteSessionByPeer(p.deviceId, p.ip, p.name);
          const lk = p.online ? (friendlyLink(p.linkType) || '在线') : '离线';
          let act = '';
          if (activeSess) {
            act = '<button class="btn btn-sm btn-primary" onclick="resumeRemoteStage(\'' + esc(activeSess.id) + '\')">远控窗口</button>';
          } else if (canCtrl) {
            act = '<button class="btn btn-sm btn-primary" ' + (busy ? 'disabled' : '') + ' onclick="connectPeer(' + jsArg(p.deviceId) + ',' + jsArg(p.ip) + ',' + jsArg(p.remoteUrl || '') + ',' + jsArg(p.name) + ')">' + (busy ? '连接中…' : '进入桌面') + '</button>';
          } else if (!p.online) {
            act = '<span class="pill pill-gray">离线</span>';
          } else {
            act = '<span class="pill pill-gray">未装客户端</span>';
          }
          return '<div class="home-peer-row">' +
            '<div class="home-peer-left">' +
              '<div class="home-peer-ico">' + osIconSVG(p.os) + '</div>' +
              '<div style="min-width:0;flex:1;">' +
                '<div class="home-peer-name">' + esc(p.name || p.ip) + '</div>' +
                '<div class="home-peer-sub"><span class="dot-sm ' + (p.online ? 'on' : '') + '"></span><span>' + esc(p.ip || '') + '</span><span>·</span><span>' + esc(lk) + '</span></div>' +
              '</div>' +
            '</div>' +
            act +
          '</div>';
        }).join('');
      }
    }
  }

  // 2. Bottom-Right Card: Latest 4 Chinese Timeline Events
  const evBox = document.getElementById('ovRecentEvents');
  if (evBox) {
    const items = (logEvents && logEvents.length ? logEvents : []).slice(0, 4);
    const evSig = items.map(e => (e.time || '') + '|' + (e.tag || '') + '|' + (e.title || '')).join(';;');
    if (evSig !== lastOvEventsSig) {
      lastOvEventsSig = evSig;
      if (!items.length) {
        evBox.innerHTML = '<div class="home-empty-hint">暂无近期运行动态</div>';
      } else {
        evBox.innerHTML = items.map(e => {
          const mod = e.module || 'system';
          const isErr = e.level === 'err';
          const isWarn = e.level === 'warn';
          const bCls = isErr ? 'm-err' : (isWarn ? 'm-warn' : ('m-' + mod));
          return '<button type="button" class="home-ev-row" onclick="switchTab(\'logs\')">' +
            '<span class="ev-badge ' + bCls + '">' + esc(e.tag || '系统') + '</span>' +
            '<span class="home-ev-title">' + esc(e.title || e.raw || '') + '</span>' +
            '<span class="home-ev-time">' + esc(e.time || '') + '</span>' +
          '</button>';
        }).join('');
      }
    }
  }
}

function renderNodes() {
  const routes = (state && state.routes) || [];
  const grid = document.getElementById('nodeGrid');
  const empty = document.getElementById('nodeEmpty');
  const toolbar = document.getElementById('nodesToolbar');
  const pills = document.getElementById('providerPills');

  if (!routes.length) {
    toolbar.classList.add('hidden');
    pills.classList.add('hidden');
    grid.classList.add('hidden');
    empty.classList.remove('hidden');
    lastNodesSig = '';
    return;
  }
  toolbar.classList.remove('hidden');
  pills.classList.remove('hidden');
  grid.classList.remove('hidden');
  empty.classList.add('hidden');

  const q = (document.getElementById('nodeSearch').value || '').trim().toLowerCase();
  const sig = selectedProvider + '|' + q + '|' + routes.map(r => (r.name || '') + ':' + (r.provider || '') + ':' + (r.delayMs || 0) + ':' + (r.active ? 1 : 0)).join(',');
  if (sig === lastNodesSig) return;
  lastNodesSig = sig;

  const counts = { '全部': routes.length };
  routes.forEach(r => { const p = r.provider || '其他'; counts[p] = (counts[p] || 0) + 1; });
  const providers = ['全部', ...Object.keys(counts).filter(k => k !== '全部')];
  if (!counts[selectedProvider]) selectedProvider = '全部';

  pills.innerHTML = providers.map(p =>
    '<button class="chip ' + (p === selectedProvider ? 'active' : '') + '" onclick="selectProvider(' + jsArg(p) + ')">' + esc(p) + ' ' + counts[p] + '</button>'
  ).join('');

  const filtered = routes.filter(r => {
    if (selectedProvider !== '全部' && (r.provider || '其他') !== selectedProvider) return false;
    if (q && !(r.name || '').toLowerCase().includes(q)) return false;
    return true;
  }).sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1;
    const da = a.delayMs > 0 ? a.delayMs : 999999;
    const db = b.delayMs > 0 ? b.delayMs : 999999;
    if (da !== db) return da - db;
    return (a.name || '').localeCompare(b.name || '');
  });

  grid.innerHTML = filtered.map(r => {
    let dText = '—', dCls = '';
    if (r.delayMs > 0) {
      dText = r.delayMs + ' ms';
      dCls = r.delayMs < 260 ? 'fast' : (r.delayMs < 500 ? 'mid' : 'slow');
    }
    return '<button class="node-card ' + (r.active ? 'active' : '') + '" onclick="selectNode(' + jsArg(r.name) + ')">' +
      '<span class="node-name">' + fmtNodeHTML(r.name) + '</span>' +
      '<span class="node-delay ' + dCls + '">' + dText + '</span>' +
    '</button>';
  }).join('');
}

function selectProvider(p) { selectedProvider = p; renderNodes(); }
function selectNode(name) { doAction('select', '正在切换至 ' + name + '…', { node: name }); }

function osIconSVG(osName) {
  const low = (osName || '').toLowerCase();
  if (low.includes('win')) {
    return '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9"><rect x="3" y="3" width="8" height="8" rx="1"/><rect x="13" y="3" width="8" height="8" rx="1"/><rect x="3" y="13" width="8" height="8" rx="1"/><rect x="13" y="13" width="8" height="8" rx="1"/></svg>';
  }
  if (low.includes('linux')) {
    return '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><polyline points="7 10 10 13 7 16"/><line x1="13" y1="16" x2="17" y2="16"/></svg>';
  }
  return '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>';
}
function isDesktopPeer(p) {
  if (!p) return false;
  if (p.deviceId || p.remoteUrl || p.remoteRunning) return true;
  const low = (p.os || '').toLowerCase();
  if (low.includes('darwin') || low.includes('mac') || low.includes('win')) return true;
  return false;
}
function friendlyOS(osName) {
  const low = (osName || '').toLowerCase();
  if (low.includes('darwin') || low.includes('mac')) return 'macOS';
  if (low.includes('win')) return 'Windows';
  if (low.includes('linux')) return 'Linux';
  return osName || '电脑';
}
function friendlyLink(link) {
  if (!link) return '';
  if (link.includes('直连')) return '直连';
  if (link.includes('中继')) return '中继';
  return link;
}

function renderMesh() {
  const s = state || {};
  const m = s.mesh || {};
  const meshOn = (s.meshMode || 'builtin') !== 'off';
  const peers = (m.peers || []).filter(p => !p.self);
  const onlinePeers = peers.filter(p => p.online);

  const selfNameEl = document.getElementById('meshSelfName');
  if (selfNameEl) selfNameEl.textContent = (m.selfName && m.selfName !== '本机') ? ('本机专网 · ' + m.selfName) : '本机专网';

  const sw = document.getElementById('meshPageSwitch');
  if (sw) {
    sw.classList.toggle('on', meshOn);
    sw.classList.toggle('busy', !!m.connecting);
    sw.disabled = !!m.connecting;
  }

  const pill = document.getElementById('meshStatusPill');
  const enginePill = document.getElementById('meshEnginePill');
  const acctPill = document.getElementById('meshAcctPill');
  const sub = document.getElementById('meshSub');
  if (enginePill) {
    if (m.mode === 'external') {
      enginePill.className = 'pill pill-purple';
      enginePill.textContent = '系统 Tailscale 客户端';
      enginePill.setAttribute('data-tip', '当前复用本机已安装的系统 Tailscale 虚拟网卡');
    } else {
      enginePill.className = 'pill pill-blue';
      enginePill.textContent = '内置 tsnet · 自建国内 Headscale';
      enginePill.setAttribute('data-tip', '灵域内置 WireGuard/tsnet 引擎，直连自建国内 Headscale 控制面（免装系统 Tailscale）');
    }
  }
  if (acctPill) {
    if (m.account) {
      acctPill.textContent = '@' + m.account;
      acctPill.classList.remove('hidden');
    } else {
      acctPill.classList.add('hidden');
    }
  }
  if (m.running) {
    pill.className = 'pill pill-green';
    pill.textContent = '已连接';
    sub.textContent = '内置加密异地组网在线，同账号设备已自动互联（账号级 ACL 严格隔离）';
  } else if (m.connecting) {
    pill.className = 'pill pill-blue';
    pill.innerHTML = '<span class="spin-dot"></span>正在连接…';
    sub.textContent = '正在协商国内组网中继与加密隧道，通常需要 1～3 秒…';
  } else if (!meshOn) {
    pill.className = 'pill pill-gray';
    pill.textContent = '已关闭';
    sub.textContent = '已关闭异地组网（零后台占用），开启后可随时跨网访问同账号设备';
  } else {
    pill.className = 'pill pill-gray';
    pill.textContent = '未连接';
    sub.textContent = '内置异地组网待机中，点击右侧开关或刷新重连';
  }

  const infoPanel = document.getElementById('meshInfoPanel');
  if (infoPanel) {
    infoPanel.classList.toggle('hidden', !m.running);
    if (m.running) {
      document.getElementById('meshSelfIPVal').textContent = m.selfIP || '分配中…';
      document.getElementById('meshOnlineVal').textContent = (m.onlineCount || 0) + ' / ' + (m.totalCount || 0) + ' 台在线';
      const p2pCnt = onlinePeers.filter(p => (p.linkType || '').includes('直连')).length;
      document.getElementById('meshRelayHint').textContent = p2pCnt > 0
        ? ('当前 ' + p2pCnt + ' 台 P2P 直连 · 自动国内中继兜底')
        : '优先 P2P 直连 · 自动国内中继兜底';
    }
  }

  const errBanner = document.getElementById('meshErrBanner');
  if (errBanner) {
    const showErr = !!(!m.running && meshOn && m.lastError);
    errBanner.classList.toggle('hidden', !showErr);
    if (showErr) document.getElementById('meshErrText').textContent = m.lastError;
  }

  const grid = document.getElementById('meshDeviceGrid');
  const empty = document.getElementById('meshEmpty');
  const cntEl = document.getElementById('meshDeviceCount');

  if (!m.running) {
    lastMeshSig = '';
    cntEl.textContent = m.connecting ? '连接中…' : '';
    grid.classList.add('hidden');
    empty.classList.remove('hidden');
    document.getElementById('meshEmptyTitle').textContent = m.connecting ? '正在连接内置异地组网…' : '开启内置异地组网';
    document.getElementById('meshEmptySub').textContent = m.lastError
      ? ('连接提示：' + m.lastError)
      : '一键连接同一账号下的 Mac、Windows、Linux 服务器与路由器，无需安装 Tailscale，随时使用 100.64 专网地址直连访问。';
    const eb = document.getElementById('meshEmptyBtn');
    eb.disabled = !!m.connecting;
    eb.textContent = m.connecting ? '正在连接…' : '一键开启异地组网';
    eb.onclick = () => setMeshMode('builtin');
    return;
  }

  if (!peers.length) {
    lastMeshSig = '';
    cntEl.textContent = '0 台对端设备';
    grid.classList.add('hidden');
    empty.classList.remove('hidden');
    document.getElementById('meshEmptyTitle').textContent = '当前专网内暂无其他设备';
    document.getElementById('meshEmptySub').textContent = '在其他 Mac、Windows 电脑或 Linux 服务器上登录同一灵域账号后，会自动加入当前专网并分配 100.64 地址。';
    const eb = document.getElementById('meshEmptyBtn');
    eb.disabled = false;
    eb.textContent = '刷新设备列表';
    eb.onclick = refreshNow;
    return;
  }

  empty.classList.add('hidden');
  grid.classList.remove('hidden');
  cntEl.textContent = onlinePeers.length + ' 台在线 · 共 ' + peers.length + ' 台';

  const meshSig = peers.map(p => (p.ip || '') + ':' + (p.name || '') + ':' + (p.os || '') + ':' + (p.online ? 1 : 0) + ':' + (p.linkType || '') + ':' + (p.deviceId || '')).join(',');
  if (meshSig === lastMeshSig) return;
  lastMeshSig = meshSig;

  const sorted = [...peers].sort((a, b) => (b.online ? 1 : 0) - (a.online ? 1 : 0) || (a.name || '').localeCompare(b.name || ''));
  grid.innerHTML = sorted.map(p => {
    const metaParts = [friendlyOS(p.os)];
    if (p.online) {
      metaParts.push(p.linkType || '在线');
    } else {
      metaParts.push('离线');
    }
    const canRemote = !!(p.online && p.deviceId);
    const ipStr = p.ip || '';
    const copyBtn = ipStr
      ? '<button class="btn btn-sm" onclick="copyText(' + jsArg(ipStr) + ',' + jsArg('已复制专网 IP：' + ipStr) + ')">复制 IP</button>'
      : '';
    let rightBtns = copyBtn;
    if (canRemote) {
      rightBtns += '<button class="btn btn-sm btn-primary" onclick="connectPeer(' + jsArg(p.deviceId) + ',' + jsArg(ipStr) + ',' + jsArg(p.remoteUrl || '') + ',' + jsArg(p.name) + ')">远程 ↗</button>';
    } else if (!p.online) {
      rightBtns += '<span class="pill pill-gray">离线</span>';
    } else {
      rightBtns += '<span class="pill pill-gray">仅组网互通</span>';
    }
    return '<div class="device-card ' + (p.online ? 'ready' : 'offline') + '">' +
      '<div class="device-top">' +
        '<div class="device-avatar">' + osIconSVG(p.os) + '</div>' +
        '<div class="device-info">' +
          '<div class="device-name">' + esc(p.name || ipStr) + '</div>' +
          '<div class="device-meta"><span class="dot-sm ' + (p.online ? 'on' : '') + '"></span><span>' + esc(metaParts.join(' · ')) + '</span></div>' +
        '</div>' +
      '</div>' +
      '<div class="device-foot"><span class="device-ip selectable">' + esc(ipStr || '—') + '</span><div style="display:flex;align-items:center;gap:6px;">' + rightBtns + '</div></div>' +
    '</div>';
  }).join('');
}

function renderRemote() {
  const s = state || {};
  const m = s.mesh || {};
  const r = s.remote || {};
  const allPeers = (m.peers || []).filter(p => !p.self);
  const peers = allPeers.filter(isDesktopPeer);
  const onlinePeers = peers.filter(p => p.online);

  const pubPill = document.getElementById('hostPublicPill');
  if (pubPill) {
    if (!r.running) {
      pubPill.classList.add('hidden');
    } else if (r.publicReady) {
      pubPill.classList.remove('hidden');
      pubPill.className = 'pill pill-green';
      pubPill.textContent = '公网 P2P 就绪';
      pubPill.dataset.tip = '已注册至灵域公网信令，关闭异地组网或跨账号也可通过设备 ID + 验证码远程连接';
    } else {
      pubPill.classList.remove('hidden');
      pubPill.className = 'pill pill-blue';
      pubPill.textContent = '公网通道连接中';
      pubPill.dataset.tip = r.publicLastError || '正在连接灵域公网远控信令…';
    }
  }

  // Clear optimistic pending once backend reaches target state or reports an error
  if (hostRemotePending === 'starting' && (r.running || r.lastError)) {
    hostRemotePending = null;
    clearTimeout(hostRemotePendingTimer);
  } else if (hostRemotePending === 'stopping' && !r.running) {
    hostRemotePending = null;
    clearTimeout(hostRemotePendingTimer);
  }

  const isStarting = !!(r.starting || hostRemotePending === 'starting');
  const isStopping = !!(r.stopping || hostRemotePending === 'stopping');
  const isBusy = !!(r.downloading || isStarting || isStopping);

  document.getElementById('hostName').textContent = (m.selfName && m.selfName !== '本机') ? ('本机 · ' + m.selfName) : '本机';
  const sw = document.getElementById('hostRemoteSwitch');
  sw.classList.toggle('on', isStarting ? true : (isStopping ? false : !!r.running));
  sw.classList.toggle('busy', isBusy);
  sw.disabled = isBusy || !r.supported;

  const pill = document.getElementById('hostStatusPill');
  const sub = document.getElementById('hostSub');
  if (!r.supported) {
    pill.className = 'pill pill-gray'; pill.textContent = '暂不支持被控';
    sub.textContent = '当前系统仅支持发起远程控制';
  } else if (r.downloading) {
    pill.className = 'pill pill-blue'; pill.innerHTML = '<span class="spin-dot"></span>下载组件中…';
    sub.textContent = '首次开启正在下载并校验远程桌面引擎，请稍候';
  } else if (isStarting) {
    pill.className = 'pill pill-blue'; pill.innerHTML = '<span class="spin-dot"></span>正在开启…';
    sub.textContent = '正在后台静默启动远程桌面服务，通常需要 1～3 秒…';
  } else if (isStopping) {
    pill.className = 'pill pill-amber'; pill.innerHTML = '<span class="spin-dot"></span>正在关闭…';
    sub.textContent = '正在断开并停止本机远程被控服务…';
  } else if (r.running && r.needsPerm) {
    pill.className = 'pill pill-amber'; pill.textContent = '需系统授权';
    sub.textContent = '请完成下方 macOS 权限授权，即可允许其他设备远程查看与操作本机';
  } else if (r.running && (r.activeSessions || 0) > 0) {
    pill.className = 'pill pill-red'; pill.textContent = '正在被控制';
    sub.textContent = '当前有 ' + r.activeSessions + ' 个活跃远程控制会话正在访问本机桌面';
  } else if (r.running) {
    pill.className = 'pill pill-green'; pill.textContent = '已就绪';
    sub.textContent = r.publicReady
      ? '公网 P2P / 443 加密中继已就绪（脱离组网可用），凭本机设备 ID + 验证码即可安全远程协助'
      : '本机远程被控已就绪，可通过验证码或永久安全密码远程控制本机';
  } else {
    pill.className = 'pill pill-gray'; pill.textContent = '未开启';
    sub.textContent = r.lastError ? ('上次开启失败：' + r.lastError) : '独立于异地组网运行：开启后支持公网 P2P 直连 + 国内 443 加密中继，跨账号也能凭验证码远程协助';
  }

  const ctrlBanner = document.getElementById('hostControlledBanner');
  const incomingCnt = (r.running && r.activeSessions) ? r.activeSessions : 0;
  ctrlBanner.classList.toggle('hidden', incomingCnt <= 0);
  if (incomingCnt > 0) {
    const peerInfo = (r.sessionPeers && r.sessionPeers.length) ? ('（' + r.sessionPeers.join('、') + '）') : '';
    document.getElementById('hostControlledText').textContent = '本机当前正被远程控制 · ' + incomingCnt + ' 个活跃会话' + peerInfo;
  }

  const codePanel = document.getElementById('codePanel');
  codePanel.classList.toggle('hidden', !r.running);
  if (r.running) {
    document.getElementById('selfDeviceCode').textContent = r.deviceCode || '---- ----';
    document.getElementById('selfTempCode').textContent = showTempCode ? (r.tempCode || '------') : '••••••';
    document.getElementById('btnToggleTempVis').textContent = showTempCode ? '隐藏' : '显示';
    document.getElementById('permPassSwitch').classList.toggle('on', !!r.permEnabled);
    document.getElementById('selfPermState').textContent = r.permEnabled ? '已启用（••••••）' : (r.hasPermPassword ? '已暂停' : '未设置');
    document.getElementById('sameAcctNoCodeSwitch').classList.toggle('on', !!r.sameAccountNoCode);
    const rp = r.tempRotatePolicy || 'manual';
    document.querySelectorAll('#tempRotateSeg .seg-btn').forEach(b => b.classList.toggle('active', b.dataset.rp === rp));
  }

  const guide = document.getElementById('permGuide');
  const showGuide = !!(r.running && r.needsPerm);
  guide.classList.toggle('hidden', !showGuide);
  const pm = document.getElementById('macPermModal');
  if (showGuide) {
    const missing = [];
    if (r.needsScreenPerm) missing.push('屏幕录制');
    if (r.needsAccessPerm) missing.push('辅助功能');
    const mh = document.getElementById('permMiniHint');
    if (mh) mh.textContent = '尚未授权「' + missing.join('」「') + '」，点击右侧打开系统设置并直接拖拽「灵域」完成授权';
    document.getElementById('permScreenAct').innerHTML = r.needsScreenPerm
      ? '<button class="btn btn-sm btn-primary" onclick="openPermPane(\'screen\')">去授权</button>'
      : '<span style="font-size:12.5px;font-weight:700;color:var(--green);">已完成 ✓</span>';
    document.getElementById('permAccessAct').innerHTML = r.needsAccessPerm
      ? '<button class="btn btn-sm btn-primary" onclick="openPermPane(\'accessibility\')">去授权</button>'
      : '<span style="font-size:12.5px;font-weight:700;color:var(--green);">已完成 ✓</span>';
    if (!macPermAutoShown && activeTab === 'remote') {
      macPermAutoShown = true;
      openMacPermModal();
    }
  } else {
    if (pm && pm.classList.contains('open')) {
      closeMacPermModal();
      showToast('macOS 远程控制权限已全部就绪！');
    }
    if (!r.running) macPermAutoShown = false;
  }

  const grid = document.getElementById('deviceGrid');
  const empty = document.getElementById('remoteEmpty');
  const cntEl = document.getElementById('deviceCount');

  if (!m.running) {
    lastRemoteSig = '';
    cntEl.textContent = '公网独立模式';
    grid.classList.add('hidden');
    empty.classList.remove('hidden');
    document.getElementById('remoteEmptyTitle').textContent = '公网远程已就绪（无需开启异地组网）';
    document.getElementById('remoteEmptySub').textContent = '点击下方「输入连接码远程」即可凭 8 位设备 ID + 验证码直接公网 P2P / 443 加密中继连接任意设备；如需自动展示同账号设备列表，可按需开启异地组网。';
    const eb = document.getElementById('remoteEmptyBtn');
    eb.disabled = false;
    eb.textContent = '输入连接码远程';
    eb.onclick = () => openConnectModal();
    const mb = document.getElementById('remoteEmptyMeshBtn');
    if (mb) {
      mb.classList.remove('hidden');
      mb.disabled = !!m.connecting;
      mb.textContent = m.connecting ? '组网连接中…' : '开启异地组网';
      mb.onclick = () => setMeshMode('builtin');
    }
    return;
  }

  const mbHide = document.getElementById('remoteEmptyMeshBtn');
  if (mbHide) mbHide.classList.add('hidden');

  if (!peers.length) {
    lastRemoteSig = '';
    cntEl.textContent = '0 台桌面设备';
    grid.classList.add('hidden');
    empty.classList.remove('hidden');
    if (allPeers.length > 0) {
      document.getElementById('remoteEmptyTitle').textContent = '暂无可远程控制的桌面设备';
      document.getElementById('remoteEmptySub').textContent = '当前专网内有 ' + allPeers.length + ' 台服务器/路由节点，可在「异地组网」页面查看与复制内网 IP。';
      const eb = document.getElementById('remoteEmptyBtn');
      eb.disabled = false;
      eb.textContent = '前往异地组网';
      eb.onclick = () => switchTab('mesh');
    } else {
      document.getElementById('remoteEmptyTitle').textContent = '暂无其他可远控设备';
      document.getElementById('remoteEmptySub').textContent = '在另一台 Mac 或 Windows 电脑上登录同一灵域账号后，会自动出现在这里，也可直接点击上方「连接码」远程协助。';
      const eb = document.getElementById('remoteEmptyBtn');
      eb.disabled = false;
      eb.textContent = '刷新设备列表';
      eb.onclick = refreshNow;
    }
    return;
  }

  empty.classList.add('hidden');
  grid.classList.remove('hidden');
  const acctPrefix = m.account ? ('账号 ' + m.account + ' · 组网内 ') : '';
  cntEl.textContent = acctPrefix + onlinePeers.length + ' 台在线 · 共 ' + peers.length + ' 台';

  const openPool = (state && state.remoteSessions) || remoteSessions;
  const openKeys = openPool.map(x => (x.id || '') + ':' + (x.deviceId || x.ip || x.name)).join('|');
  const remoteSig = openKeys + '||' + peers.map(p => (p.deviceId || '') + ':' + (p.ip || '') + ':' + (p.name || '') + ':' + (p.online ? 1 : 0) + ':' + (p.linkType || '') + ':' + (connectingPeers[p.deviceId || p.ip] ? 1 : 0)).join(',');
  if (remoteSig === lastRemoteSig) return;
  lastRemoteSig = remoteSig;

  const sorted = [...peers].sort((a, b) => ((b.online ? 2 : 0) + (b.deviceId ? 1 : 0)) - ((a.online ? 2 : 0) + (a.deviceId ? 1 : 0)));
  grid.innerHTML = sorted.map(p => {
    const canControl = !!(p.online && p.deviceId);
    const key = p.deviceId || p.ip;
    const busy = !!connectingPeers[key];
    const activeSess = findRemoteSessionByPeer(p.deviceId, p.ip, p.name);
    const metaParts = [friendlyOS(p.os)];
    if (p.online) { const lk = friendlyLink(p.linkType); if (lk) metaParts.push(lk); }
    else metaParts.push('离线');
    if (activeSess) metaParts.push('远程连接中');

    let actionHTML = '';
    if (activeSess) {
      actionHTML = '<div style="display:flex;gap:6px;"><button class="btn btn-sm btn-primary" onclick="resumeRemoteStage(\'' + esc(activeSess.id) + '\')">显示远控窗口</button><button class="btn btn-sm" onclick="closeRemoteTab(\'' + esc(activeSess.id) + '\')">断开</button></div>';
    } else if (!p.online) actionHTML = '<span class="pill pill-gray">离线</span>';
    else if (canControl) {
      actionHTML = '<button class="btn btn-sm btn-primary" ' + (busy ? 'disabled' : '') + ' onclick="connectPeer(' + jsArg(p.deviceId) + ',' + jsArg(p.ip) + ',' + jsArg(p.remoteUrl || '') + ',' + jsArg(p.name) + ')">' + (busy ? '正在连接…' : '进入桌面') + '</button>';
    } else {
      actionHTML = '<span class="pill pill-gray" data-tip="请在该设备安装并登录 灵域 客户端后即可一键远控">未装客户端</span>';
    }

    return '<div class="device-card ' + (p.online ? (canControl ? 'ready' : '') : 'offline') + '">' +
      '<div class="device-top">' +
        '<div class="device-avatar">' + osIconSVG(p.os) + '</div>' +
        '<div class="device-info">' +
          '<div class="device-name">' + esc(p.name || p.ip) + '</div>' +
          '<div class="device-meta"><span class="dot-sm ' + (p.online ? 'on' : '') + '"></span><span>' + esc(metaParts.join(' · ')) + '</span></div>' +
        '</div>' +
      '</div>' +
      '<div class="device-foot"><span class="device-ip">' + esc(p.ip || '') + '</span>' + actionHTML + '</div>' +
    '</div>';
  }).join('');
}

function renderSettings() {
  const s = state || {};
  const m = s.mesh || {};
  const c = s.core || {};
  const r = s.remote || {};
  const acctTitle = document.getElementById('setAcctTitle');
  const acctSub = document.getElementById('setAcctSub');
  if (acctTitle) {
    acctTitle.textContent = m.account ? ('当前绑定账号：@' + m.account) : '当前设备已绑定灵域账号';
  }
  if (acctSub) {
    const devPart = r.deviceCode ? ('设备 ID ' + r.deviceCode + ' · ') : '';
    const ipPart = m.selfIP ? ('专网 ' + m.selfIP + ' · ') : '';
    acctSub.textContent = devPart + ipPart + '账号级 ACL 严格隔离，仅可见本人设备';
  }
  const builtinOn = !!(c.coreRunning || c.mode === 'builtin');
  const coreSub = document.getElementById('setCoreSub');
  const coreAct = document.getElementById('setCoreAct');
  if (builtinOn) {
    coreSub.textContent = '内置 Mihomo 引擎运行中' + (c.tunEnabled ? ' · TUN 已启用' : '') + (c.systemProxy ? ' · 系统代理已开启' : '');
    coreAct.innerHTML = '<button class="btn btn-sm" onclick="doAction(\'stopCore\',\'正在停止内置引擎…\')">停止内置引擎</button>';
  } else if (s.online) {
    coreSub.textContent = '当前接管外部代理客户端，可一键切换至内置引擎实现开机自启';
    coreAct.innerHTML = '<button class="btn btn-sm btn-primary" onclick="doAction(\'migrateCore\',\'正在平滑切换至内置内核…\')">切换内置内核</button>';
  } else {
    coreSub.textContent = '当前处于待机状态，点击一键启动内置引擎';
    coreAct.innerHTML = '<button class="btn btn-sm btn-primary" onclick="doAction(\'startCore\',\'正在启动内置加速引擎…\')">启动内置引擎</button>';
  }

  const meshOn = (s.meshMode || 'builtin') !== 'off';
  const meshSw = document.getElementById('setMeshSwitch');
  if (meshSw) meshSw.classList.toggle('on', meshOn);
  if (!meshOn) {
    document.getElementById('setMeshSub').textContent = '已关闭 · 零后台占用，开启后可跨网互联与远程控制本人设备';
  } else {
    document.getElementById('setMeshSub').textContent = m.running
      ? ('内置专网已连接 · 专网 IP ' + (m.selfIP || '') + '（按账号严格隔离，免装 Tailscale）')
      : (m.connecting ? '正在连接内置异地组网…' : '内置组网待机中（按账号严格隔离，免装 Tailscale）');
  }

  const autoStartOn = !!(state && state.autoStart);
  const autoStartSw = document.getElementById('setAutoStartSwitch');
  if (autoStartSw) autoStartSw.classList.toggle('on', autoStartOn);
  const autoStartSub = document.getElementById('setAutoStartSub');
  if (autoStartSub) {
    autoStartSub.textContent = autoStartOn
      ? '已开启 · 登录电脑时自动运行一次（主动退出或强制退出绝不会复活拉起）'
      : '已关闭 · 仅在你手动打开灵域时运行';
  }

  const autoUp = state ? (state.autoUpgrade !== false) : true;
  document.getElementById('setAutoUpgradeSwitch').classList.toggle('on', autoUp);
  document.getElementById('setAutoUpgradeSub').textContent = autoUp
    ? '已开启 · 后台热更新重启进程时可能导致内置组网、远程会话或网络短暂中断，请谨慎使用'
    : '已关闭（推荐稳定模式）· 不会后台自动重启进程，仅在手动更新时升级';

  const ver = 'v' + (s.version || '1.8.1');
  const upg = s.upgrade || {};
  const verSub = document.getElementById('setVerSub');
  const verRight = document.getElementById('setVerRight');
  const progBox = document.getElementById('setUpgradeProgBox');
  if (upg.active) {
    if (verSub) verSub.textContent = '正在准备更新至 ' + (upg.targetVersion || s.latestVersion || '新版本') + ' · 请稍候';
    if (verRight) {
      verRight.innerHTML =
        '<span class="pill pill-blue"><span class="spin-dot" style="width:9px;height:9px;margin-right:4px;"></span>' + (upg.percent || 0) + '%</span>' +
        '<button class="btn btn-sm" type="button" onclick="openUpdateModal()">查看进度</button>';
    }
    if (progBox) {
      progBox.classList.remove('hidden');
      document.getElementById('setUpgradeMsg').textContent = upg.message || '正在下载更新…';
      document.getElementById('setUpgradePct').textContent = (upg.percent || 0) + '%';
      document.getElementById('setUpgradeBar').style.width = Math.max(3, Math.min(100, upg.percent || 0)) + '%';
    }
  } else if (upg.readyToInstall && upg.targetVersion) {
    if (progBox) progBox.classList.add('hidden');
    if (verSub) verSub.textContent = upg.targetVersion + ' 已下载并通过 Ed25519 验签，等待你确认安装并重启';
    if (verRight) {
      verRight.innerHTML =
        '<span class="pill pill-green">已就绪 ' + esc(upg.targetVersion) + '</span>' +
        '<button class="btn btn-sm btn-primary btn-ready-install" type="button" onclick="openUpdateModal()">确认安装</button>';
    }
  } else {
    if (progBox) {
      if (upg.stage === 'error' && upg.error) {
        progBox.classList.remove('hidden');
        document.getElementById('setUpgradeMsg').textContent = upg.message || ('更新失败：' + upg.error);
        document.getElementById('setUpgradePct').textContent = '失败';
        document.getElementById('setUpgradeBar').style.width = '100%';
      } else {
        progBox.classList.add('hidden');
      }
    }
    if (s.updateAvailable && s.latestVersion) {
      if (verSub) verSub.textContent = '当前 ' + ver + ' · 发现新版本 ' + s.latestVersion + '（Ed25519 离线验签保护）';
      if (verRight) {
        verRight.innerHTML =
          '<span class="pill pill-green">新版本 ' + esc(s.latestVersion) + '</span>' +
          '<button class="btn btn-sm btn-primary" type="button" id="btnApplyUpdate" onclick="openUpdateModal();applyAppUpdate()">下载更新</button>';
      }
    } else {
      if (verSub) verSub.textContent = '当前 ' + ver + (s.latestVersion ? '（已是最新）' : '') + ' · Ed25519 离线验签保护';
      if (verRight) {
        verRight.innerHTML =
          '<span class="pill pill-gray" id="setVerBadge">' + esc(ver) + '</span>' +
          '<button class="btn btn-sm" type="button" id="btnCheckUpdate" onclick="checkAppUpdate()">检查更新</button>';
      }
    }
  }
  applyTheme(currentTheme, false);
}

let autoOpenedReadyVer = '';
let preUpgradeVersion = '';

function fmtUpgradeEta(bytesDone, bytesTotal, speedBps) {
  if (!speedBps || speedBps <= 0 || !bytesTotal || bytesTotal <= bytesDone) return '';
  const sec = Math.ceil((bytesTotal - bytesDone) / speedBps);
  if (sec <= 1) return '剩余 <1 秒';
  if (sec < 60) return '剩余约 ' + sec + ' 秒';
  const m = Math.floor(sec / 60);
  const r = sec % 60;
  return '剩余约 ' + m + ' 分 ' + r + ' 秒';
}

function openUpdateModal() {
  const m = document.getElementById('appUpdateModal');
  if (!m) return;
  renderUpdateModal();
  m.classList.add('open');
}

function closeUpdateModal() {
  const upg = (state && state.upgrade) || {};
  if (upg.stage === 'restarting') return;
  const m = document.getElementById('appUpdateModal');
  if (m) m.classList.remove('open');
}

function renderUpdateModal() {
  const m = document.getElementById('appUpdateModal');
  if (!m) return;
  const s = state || {};
  const ver = 'v' + (s.version || '');
  const upg = s.upgrade || {};
  const latest = upg.targetVersion || s.latestVersion || '';
  const stage = upg.stage || '';

  // Auto-detect successful restart into newer version when the panel reconnects
  if (preUpgradeVersion && s.version && s.version !== preUpgradeVersion) {
    preUpgradeVersion = '';
    autoOpenedReadyVer = '';
    closeUpdateModal();
    showToast('已成功升级并重启至 v' + s.version);
    return;
  }

  // Keep fast polling alive whenever download or restart is active
  if (upg.active || stage === 'restarting') {
    startUpgradeProgressPoll();
  }

  // Once download & verification finish, pop the modal open once to ask for explicit install confirmation
  if (upg.readyToInstall && latest && autoOpenedReadyVer !== latest) {
    autoOpenedReadyVer = latest;
    m.classList.add('open');
  }

  const iconEl = document.getElementById('updModalIcon');
  const titleEl = document.getElementById('updModalTitle');
  const subEl = document.getElementById('updModalSub');
  const versEl = document.getElementById('updModalVersions');
  const stepsEl = document.getElementById('updModalSteps');
  const noticeEl = document.getElementById('updModalNotice');
  const progBox = document.getElementById('updModalProgBox');
  const progMsg = document.getElementById('updModalProgMsg');
  const progPct = document.getElementById('updModalProgPct');
  const progBar = document.getElementById('updModalProgBar');
  const progBytes = document.getElementById('updModalProgBytes');
  const progSpeed = document.getElementById('updModalProgSpeed');
  const readyBox = document.getElementById('updModalReadyBox');
  const abortBtn = document.getElementById('updModalAbortBtn');
  const cancelBtn = document.getElementById('updModalCancelBtn');
  const confirmBtn = document.getElementById('updModalConfirmBtn');
  const closeBtn = document.getElementById('updModalCloseBtn');

  if (versEl) versEl.textContent = latest ? (ver + '  →  ' + latest) : ver;

  const isWorking = !!(upg.active && stage !== 'restarting');
  const isReady = !!(upg.readyToInstall || stage === 'ready');
  const isRestarting = stage === 'restarting';
  const isError = stage === 'error' && !!upg.error;
  const showPipeline = isWorking || isReady || isRestarting;

  if (stepsEl) {
    stepsEl.classList.toggle('hidden', !showPipeline);
    if (showPipeline) {
      const rankMap = { manifest: 0, downloading: 1, verifying: 2, testing: 2, ready: 3, restarting: 4 };
      const curRank = rankMap[stage] ?? 0;
      const stepOrder = ['manifest', 'downloading', 'verifying', 'ready'];
      stepsEl.querySelectorAll('.upd-step').forEach((el, idx) => {
        const dot = el.querySelector('.upd-step-dot');
        const done = idx < curRank || (isReady && idx < 3) || isRestarting;
        const active = !done && (idx === curRank || (isReady && idx === 3));
        el.classList.toggle('done', done);
        el.classList.toggle('active', active);
        if (dot) dot.textContent = done ? '✓' : String(idx + 1);
      });
    }
  }

  if (noticeEl) noticeEl.classList.toggle('hidden', showPipeline || isError);
  if (readyBox) readyBox.classList.toggle('hidden', !isReady);
  if (abortBtn) abortBtn.classList.toggle('hidden', !(isWorking && upg.canCancel));
  if (closeBtn) closeBtn.style.visibility = isRestarting ? 'hidden' : 'visible';

  if (confirmBtn) confirmBtn.classList.remove('btn-ready-install');

  if (isRestarting) {
    if (iconEl) {
      iconEl.style.color = 'var(--accent)';
      iconEl.style.background = 'var(--accent-soft)';
      iconEl.innerHTML = '<span class="spin-dot" style="width:16px;height:16px;border-width:2.2px;"></span>';
    }
    if (titleEl) titleEl.textContent = '正在安装并自动重启…';
    if (subEl) subEl.textContent = '正在替换程序并重新拉起灵域，请稍候几秒';
    if (progBox) progBox.classList.remove('hidden');
    if (progMsg) progMsg.textContent = upg.message || ('正在安装 ' + latest + ' 并自动重启…');
    if (progPct) { progPct.textContent = '100%'; progPct.style.color = 'var(--green)'; }
    if (progBar) { progBar.style.width = '100%'; progBar.className = 'upd-prog-fill is-ready is-moving'; }
    if (progBytes) progBytes.textContent = '代理连接保持不断流，完成后窗口将自动重新打开';
    if (progSpeed) progSpeed.textContent = '';
    if (cancelBtn) cancelBtn.classList.add('hidden');
    if (confirmBtn) {
      confirmBtn.disabled = true;
      confirmBtn.innerHTML = '<span class="spin-dot" style="width:12px;height:12px;border-width:2px;margin-right:6px;"></span>正在自动重启…';
    }
  } else if (isReady) {
    if (iconEl) {
      iconEl.style.color = 'var(--green)';
      iconEl.style.background = 'rgba(16, 185, 129, 0.14)';
      iconEl.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><polyline points="9 12 11 14 15 10"/></svg>';
    }
    if (titleEl) titleEl.textContent = '更新已就绪 · ' + (latest || '新版本');
    if (subEl) subEl.textContent = '已完成下载、Ed25519 验签与冒烟自检，等待你确认';
    if (progBox) progBox.classList.remove('hidden');
    if (progMsg) progMsg.textContent = '下载与签名自检全部通过';
    if (progPct) { progPct.textContent = '100%'; progPct.style.color = 'var(--green)'; }
    if (progBar) { progBar.style.width = '100%'; progBar.className = 'upd-prog-fill is-ready'; }
    if (progBytes) {
      const sz = upg.bytesTotal > 0 ? fmtBytes(upg.bytesTotal) : '';
      const src = upg.sourceOrigin ? (' · ' + upg.sourceOrigin) : '';
      progBytes.textContent = (sz ? ('安装包 ' + sz + src) : 'Ed25519 + SHA256 校验通过');
    }
    if (progSpeed) progSpeed.textContent = '随时可安装';
    if (cancelBtn) { cancelBtn.classList.remove('hidden'); cancelBtn.textContent = '取消'; }
    if (confirmBtn) {
      confirmBtn.disabled = false;
      confirmBtn.classList.add('btn-ready-install');
      confirmBtn.textContent = '确定安装并重启';
    }
  } else if (isWorking) {
    if (iconEl) {
      iconEl.style.color = 'var(--accent)';
      iconEl.style.background = 'var(--accent-soft)';
      iconEl.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';
    }
    if (titleEl) titleEl.textContent = '正在准备更新 ' + (latest || '');
    if (subEl) subEl.textContent = '下载与验签完成后将弹窗请你确认，不会突然重启';
    if (progBox) progBox.classList.remove('hidden');
    const pct = Math.max(2, Math.min(100, upg.percent || 0));
    if (progMsg) progMsg.textContent = upg.message || '正在下载更新…';
    if (progPct) { progPct.textContent = pct + '%'; progPct.style.color = 'var(--accent)'; }
    if (progBar) { progBar.style.width = pct + '%'; progBar.className = 'upd-prog-fill is-moving'; }
    if (progBytes) {
      const src = upg.sourceOrigin ? (' · ' + upg.sourceOrigin) : '';
      if (upg.bytesTotal > 0) {
        progBytes.textContent = fmtBytes(upg.bytesDone || 0) + ' / ' + fmtBytes(upg.bytesTotal) + src;
      } else if (upg.bytesDone > 0) {
        progBytes.textContent = '已下载 ' + fmtBytes(upg.bytesDone) + src;
      } else {
        progBytes.textContent = upg.sourceOrigin ? ('来源 ' + upg.sourceOrigin) : '正在连接高速镜像源…';
      }
    }
    if (progSpeed) {
      if (stage === 'downloading' && upg.speedBytesPerS > 0) {
        const eta = fmtUpgradeEta(upg.bytesDone || 0, upg.bytesTotal || 0, upg.speedBytesPerS);
        progSpeed.textContent = fmtRate(upg.speedBytesPerS) + (eta ? (' · ' + eta) : '');
      } else if (stage === 'verifying') {
        progSpeed.textContent = 'Ed25519 + SHA256';
      } else if (stage === 'testing') {
        progSpeed.textContent = '冒烟自检';
      } else {
        progSpeed.textContent = '';
      }
    }
    if (cancelBtn) { cancelBtn.classList.remove('hidden'); cancelBtn.textContent = '后台下载'; }
    if (confirmBtn) { confirmBtn.disabled = true; confirmBtn.textContent = '下载中 ' + pct + '%'; }
  } else if (isError) {
    if (iconEl) {
      iconEl.style.color = '#ef4444';
      iconEl.style.background = 'rgba(239, 68, 68, 0.12)';
      iconEl.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>';
    }
    if (titleEl) titleEl.textContent = '更新未能完成';
    if (subEl) subEl.textContent = '原版本完全不受影响，可随时重试下载';
    if (progBox) progBox.classList.remove('hidden');
    if (progMsg) progMsg.textContent = upg.message || ('更新失败：' + upg.error);
    if (progPct) { progPct.textContent = '失败'; progPct.style.color = '#ef4444'; }
    if (progBar) { progBar.style.width = '100%'; progBar.className = 'upd-prog-fill is-error'; }
    if (progBytes) progBytes.textContent = upg.error || '';
    if (progSpeed) progSpeed.textContent = '';
    if (cancelBtn) { cancelBtn.classList.remove('hidden'); cancelBtn.textContent = '关闭'; }
    if (confirmBtn) { confirmBtn.disabled = false; confirmBtn.textContent = '重试下载'; }
  } else {
    if (iconEl) {
      iconEl.style.color = 'var(--accent)';
      iconEl.style.background = 'var(--accent-soft)';
      iconEl.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';
    }
    if (titleEl) titleEl.textContent = '发现新版本 ' + (latest || '');
    if (subEl) subEl.textContent = 'Ed25519 离线验签保护 · 下载完成后由你确认安装';
    if (progBox) progBox.classList.add('hidden');
    if (cancelBtn) { cancelBtn.classList.remove('hidden'); cancelBtn.textContent = '暂不升级'; }
    if (confirmBtn) { confirmBtn.disabled = false; confirmBtn.textContent = '下载更新'; }
  }
}

let upgradePollTimer = null;
function startUpgradeProgressPoll() {
  if (upgradePollTimer) return;
  upgradePollTimer = setInterval(async () => {
    try {
      await refreshNow();
      const upg = (state && state.upgrade) || {};
      if (!upg.active && upg.stage !== 'restarting') {
        clearInterval(upgradePollTimer);
        upgradePollTimer = null;
      }
    } catch (_) {
      // Restarting — keep polling until new version comes back online
    }
  }, 350);
}

let checkingUpdateBusy = false;
async function checkAppUpdate(fromSidebar) {
  if (checkingUpdateBusy) return;
  checkingUpdateBusy = true;
  const btn = document.getElementById('btnCheckUpdate');
  const brandVer = document.getElementById('brandVer');
  const prevBrandHTML = brandVer ? brandVer.innerHTML : '';
  if (btn) { btn.disabled = true; btn.textContent = '检查中…'; }
  if (fromSidebar && brandVer) { brandVer.textContent = '检查中…'; }
  try {
    const res = await apiPost('/api/action', { action: 'checkUpdate' });
    await refreshNow();
    if (res && res.updateAvailable && res.latest) {
      openUpdateModal();
    } else {
      showToast('当前已是最新版本 ' + ((res && res.current) || ('v' + (state && state.version || ''))));
    }
  } catch (e) {
    showToast('检查更新失败：' + (e.message || e), true);
    if (fromSidebar && brandVer && prevBrandHTML) brandVer.innerHTML = prevBrandHTML;
  } finally {
    checkingUpdateBusy = false;
    const b2 = document.getElementById('btnCheckUpdate');
    if (b2) { b2.disabled = false; b2.textContent = '检查更新'; }
    renderChrome();
  }
}

function onBrandVerClick() {
  const upg = (state && state.upgrade) || {};
  if (upg.active || upg.readyToInstall || upg.stage === 'restarting') {
    openUpdateModal();
    return;
  }
  checkAppUpdate(true);
}

function onUpdateModalPrimaryClick() {
  const upg = (state && state.upgrade) || {};
  if (upg.readyToInstall || upg.stage === 'ready') {
    confirmInstallUpdate();
  } else {
    applyAppUpdate();
  }
}

function onUpdateModalSecondaryClick() {
  closeUpdateModal();
}

async function applyAppUpdate() {
  const btn = document.getElementById('btnApplyUpdate');
  const mBtn = document.getElementById('updModalConfirmBtn');
  if (btn) { btn.disabled = true; btn.textContent = '连接中…'; }
  if (mBtn) { mBtn.disabled = true; mBtn.textContent = '连接下载源…'; }
  autoOpenedReadyVer = '';
  try {
    await apiPost('/api/action', { action: 'applyUpdate' });
    startUpgradeProgressPoll();
    setTimeout(refreshNow, 120);
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = '下载更新'; }
    if (mBtn) { mBtn.disabled = false; mBtn.textContent = '下载更新'; }
    showToast('下载失败：' + (e.message || e), true);
  }
}

async function confirmInstallUpdate() {
  const mBtn = document.getElementById('updModalConfirmBtn');
  if (mBtn) {
    mBtn.disabled = true;
    mBtn.innerHTML = '<span class="spin-dot" style="width:12px;height:12px;border-width:2px;margin-right:6px;"></span>正在安装并重启…';
  }
  preUpgradeVersion = (state && state.version) || '';
  try {
    await apiPost('/api/action', { action: 'confirmInstallUpdate' });
    startUpgradeProgressPoll();
    setTimeout(refreshNow, 100);
  } catch (e) {
    preUpgradeVersion = '';
    if (mBtn) { mBtn.disabled = false; mBtn.textContent = '确定安装并重启'; }
    showToast('安装启动失败：' + (e.message || e), true);
  }
}

async function cancelAppUpdate() {
  try {
    await apiPost('/api/action', { action: 'cancelUpdate' });
    if (upgradePollTimer) { clearInterval(upgradePollTimer); upgradePollTimer = null; }
    await refreshNow();
    showToast('已取消下载更新');
    closeUpdateModal();
  } catch (e) {
    showToast('取消失败：' + (e.message || e), true);
  }
}

function renderMini() {
  const s = state || {};
  const online = !!s.online;
  const pill = document.getElementById('miniPill');
  pill.className = 'pill ' + (online ? 'pill-green' : 'pill-gray');
  pill.textContent = online ? '已连接' : '待机';
  document.getElementById('miniNode').textContent = online ? (s.node || '已连接') : '加速未开启';
  document.getElementById('miniDelay').textContent = s.delayMs > 0 ? (s.delayMs + ' ms') : '—';
  document.getElementById('miniExit').textContent = s.exitIP ? ('出口 ' + s.exitIP) : '出口 —';
  document.getElementById('miniTraffic').textContent = '累计 ' + fmtBytes((s.trafficUp || 0) + (s.trafficDown || 0));
  document.getElementById('miniUp').textContent = '↑ ' + fmtRate(s.upSpeed);
  document.getElementById('miniDn').textContent = '↓ ' + fmtRate(s.downSpeed);
  document.getElementById('miniSparkLine').setAttribute('points', buildSparkPoints(180, 24));
  renderMiniNodes();
}

function renderMiniNodes() {
  const routes = (state && state.routes) || [];
  const box = document.getElementById('miniNodes');
  if (!routes.length) {
    lastMiniNodesSig = '';
    box.innerHTML = '<div style="text-align:center;color:var(--muted);padding:28px 10px;font-size:12px;">代理未开启，点击上方「打开主窗口」一键开启</div>';
    return;
  }
  const q = (document.getElementById('miniSearch').value || '').trim().toLowerCase();
  const sig = q + '|' + routes.map(r => (r.name || '') + ':' + (r.delayMs || 0) + ':' + (r.active ? 1 : 0)).join(',');
  if (sig === lastMiniNodesSig) return;
  lastMiniNodesSig = sig;
  const list = (q ? routes.filter(r => (r.name || '').toLowerCase().includes(q)) : [...routes]).sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1;
    const da = a.delayMs > 0 ? a.delayMs : 999999;
    const db = b.delayMs > 0 ? b.delayMs : 999999;
    return da - db;
  });
  box.innerHTML = list.map(r => {
    let dText = '—', dCls = '';
    if (r.delayMs > 0) {
      dText = r.delayMs + ' ms';
      dCls = r.delayMs < 260 ? 'fast' : (r.delayMs < 500 ? 'mid' : 'slow');
    }
    return '<button class="node-card ' + (r.active ? 'active' : '') + '" style="padding:8px 11px;border-radius:10px;" onclick="selectNode(' + jsArg(r.name) + ')">' +
      '<span class="node-name" style="font-size:12px;">' + fmtNodeHTML(r.name) + '</span>' +
      '<span class="node-delay ' + dCls + '" style="font-size:11.5px;">' + dText + '</span>' +
    '</button>';
  }).join('');
}

function renderAll() {
  if (!state) return;
  if (state.theme && state.theme !== currentTheme) applyTheme(state.theme, false);
  speedHistory.push((state.upSpeed || 0) + (state.downSpeed || 0));
  if (speedHistory.length > 24) speedHistory.shift();

  if (isMini) { renderMini(); return; }
  document.getElementById('enrollOverlay').classList.toggle('open', !!state.needsEnroll);
  renderChrome();
  renderUpdateModal();
  renderOverview();
  if (activeTab === 'overview') {
    if (ovLogFetchTick === 0) loadLogs(false);
    ovLogFetchTick = (ovLogFetchTick + 1) % 7;
  }
  if (activeTab === 'nodes') renderNodes();
  if (activeTab === 'mesh') renderMesh();
  if (activeTab === 'remote') renderRemote();
  if (activeTab === 'security') {
    renderSecurity();
    secPollTick = (secPollTick + 1) % 2;
    if (secPollTick === 0) loadSecurityData(false);
  }
  if (activeTab === 'logs') {
    if (logSub === 'tasks') renderTasksView();
    else if (logSub === 'conns') {
      if (logAutoRefresh) loadConnections();
    } else if (logAutoRefresh) {
      logPollTick = (logPollTick + 1) % 2;
      if (logPollTick === 0) loadLogs(false);
    }
  }
  if (activeTab === 'settings') renderSettings();
}

async function refreshNow() {
  if (refreshBusy) return;
  refreshBusy = true;
  try {
    const res = await fetch('/api/state?t=' + encodeURIComponent(tok), { cache: 'no-store' });
    if (!res.ok) return;
    state = await res.json();
    renderAll();
  } catch (_) {}
  finally { refreshBusy = false; }
}

function startPolling() {
  if (isRemoteMode) {
    if (pollTimer) return;
    syncRemoteDeskWindow();
    pollTimer = setInterval(() => {
      if (uiVisible && !document.hidden) syncRemoteDeskWindow();
    }, 1200);
    return;
  }
  if (pollTimer) return;
  refreshNow();
  pollTimer = setInterval(() => {
    if (uiVisible && !document.hidden) refreshNow();
  }, 2000);
}
if (isRemoteMode) {
  window.addEventListener('beforeunload', () => {
    try {
      fetch('/api/action?t=' + encodeURIComponent(tok), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'closeRemoteSession', sessionId: 'all' }),
        keepalive: true
      });
    } catch (_) {}
  });
}
function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}

window.__srSetVisible = function(vis) {
  uiVisible = !!vis;
  if (uiVisible) startPolling();
  else stopPolling();
};

document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopPolling();
  else if (uiVisible) startPolling();
});

if (uiVisible) startPolling();

let secSub = 'logs';
let secLogFilter = 'all';
let secEvents = [];
let secConns = [];
let secPollTick = 0;

function fmtSecTime(ts) {
  if (!ts) return '--:--:--';
  const d = new Date(ts * 1000);
  const pad = n => String(n).padStart(2, '0');
  return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

function fmtSecAgo(ts) {
  if (!ts) return '尚未探测';
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  if (diff < 5) return '刚刚';
  if (diff < 60) return diff + ' 秒前';
  if (diff < 3600) return Math.floor(diff / 60) + ' 分钟前';
  return Math.floor(diff / 3600) + ' 小时前';
}

function switchSecSub(sub) {
  secSub = sub;
  const bL = document.getElementById('secSubLogs');
  const bC = document.getElementById('secSubConns');
  const fBar = document.getElementById('secLogFilters');
  const lBox = document.getElementById('secLogList');
  const cBox = document.getElementById('secConnList');
  const clrBtn = document.getElementById('btnSecClearLogs');
  if (bL) bL.classList.toggle('active', sub === 'logs');
  if (bC) bC.classList.toggle('active', sub === 'conns');
  if (fBar) fBar.classList.toggle('hidden', sub !== 'logs');
  if (lBox) lBox.classList.toggle('hidden', sub !== 'logs');
  if (cBox) cBox.classList.toggle('hidden', sub !== 'conns');
  if (clrBtn) clrBtn.classList.toggle('hidden', sub !== 'logs');
  renderSecurityAudit();
}

function setSecLogFilter(f) {
  secLogFilter = f;
  document.querySelectorAll('#secLogFilters .chip').forEach(el => {
    el.classList.toggle('active', el.dataset.sf === f);
  });
  renderSecurityAudit();
}

function renderSecurity() {
  const s = state || {};
  const c = s.core || {};
  const builtinOn = !!(c.coreRunning || c.mode === 'builtin');
  const ssfpOn = !!(c.ssfpEnabled && c.ssfpAvailable);
  const blocked = !!c.exitGuardBlocked;
  const ssfpGroup = c.ssfpGroup || (isWindows ? 'SSFP · Windows' : 'SSFP · Apple');

  const heroIcon = document.getElementById('secHeroIcon');
  if (heroIcon) {
    heroIcon.className = 'sec-hero-icon' + (blocked ? ' blocked' : (ssfpOn ? ' on' : ''));
  }
  const osPill = document.getElementById('secOsProfilePill');
  if (osPill) {
    osPill.textContent = isWindows ? 'Windows 伪装画像' : '苹果 (macOS/iOS) 伪装画像';
    osPill.className = 'pill ' + (c.ssfpAvailable ? 'pill-blue' : 'pill-gray');
  }
  const stPill = document.getElementById('secSSFPStatusPill');
  if (stPill) {
    if (!builtinOn) {
      stPill.className = 'pill pill-gray';
      stPill.textContent = '需启用内置内核';
    } else if (blocked) {
      stPill.className = 'pill pill-red';
      stPill.textContent = '出口熔断拒网中';
    } else if (!c.ssfpAvailable) {
      stPill.className = 'pill pill-amber';
      stPill.textContent = '订阅未含抗指纹节点';
    } else if (ssfpOn) {
      stPill.className = 'pill pill-green';
      stPill.textContent = '抗指纹已生效';
    } else {
      stPill.className = 'pill pill-gray';
      stPill.textContent = '标准加速模式';
    }
  }

  const sw = document.getElementById('secSSFPSwitch');
  if (sw) {
    sw.classList.toggle('on', ssfpOn);
    sw.disabled = !builtinOn || !c.ssfpAvailable;
  }

  // 4-Hop Live Traffic Pipeline (full Chinese labels)
  const hopLocal = document.getElementById('secHopLocal');
  const hopLocalSub = document.getElementById('secHopLocalSub');
  if (hopLocal) hopLocal.textContent = builtinOn ? '内置加速内核' : (s.online ? '外部代理' : '未启动');
  if (hopLocalSub) hopLocalSub.textContent = builtinOn ? ((c.tunEnabled ? '全局虚拟网卡' : '系统代理') + ' · 端口 ' + (c.mixedPort || 28933)) : '请先启用内置内核';

  const hopGuard = document.getElementById('secHopGuard');
  const hopGuardVal = document.getElementById('secHopGuardVal');
  const hopGuardSub = document.getElementById('secHopGuardSub');
  if (hopGuard) hopGuard.className = 'sec-hop ' + (blocked ? 'blocked' : (builtinOn ? 'ok' : ''));
  if (hopGuardVal) hopGuardVal.textContent = blocked ? '已熔断拒网' : (builtinOn ? '安全放行中' : '待机中');
  if (hopGuardSub) hopGuardSub.textContent = blocked ? '出口异常已拦截外网' : (builtinOn ? '偏离固定出口自动断网' : '内置内核未运行');

  const hopGroup = document.getElementById('secHopGroup');
  const hopGroupVal = document.getElementById('secHopGroupVal');
  const hopGroupSub = document.getElementById('secHopGroupSub');
  const ssfpCnName = isWindows ? '抗指纹 · Windows 通道' : '抗指纹 · 苹果通道';
  if (hopGroup) hopGroup.className = 'sec-hop ' + (ssfpOn ? 'ssfp' : (builtinOn ? 'ok' : ''));
  if (hopGroupVal) hopGroupVal.textContent = ssfpOn ? ssfpCnName : '标准加速链路';
  if (hopGroupSub) hopGroupSub.textContent = ssfpOn ? '指纹伪装 + 时序整形 (:8388)' : '原生加密传输 (:443)';

  const hopExit = document.getElementById('secHopExit');
  const hopExitVal = document.getElementById('secHopExitVal');
  const hopExitSub = document.getElementById('secHopExitSub');
  const realExit = c.exitGuardLastIP || s.exitIP || c.expectedExit || '—';
  if (hopExit) hopExit.className = 'sec-hop ' + (blocked ? 'blocked' : (builtinOn && realExit !== '—' ? (ssfpOn ? 'ssfp' : 'ok') : ''));
  if (hopExitVal) hopExitVal.textContent = realExit;
  if (hopExitSub) hopExitSub.textContent = c.activeExitNode ? ('落地节点 ' + c.activeExitNode) : (c.expectedExit ? ('固定出口 ' + c.expectedExit) : '等待探测');

  // Card 1: Exit Guard
  const gPill = document.getElementById('secGuardPill');
  if (gPill) {
    if (blocked) { gPill.className = 'pill pill-red'; gPill.textContent = '熔断拒网'; }
    else if (builtinOn) { gPill.className = 'pill pill-green'; gPill.textContent = '防护中'; }
    else { gPill.className = 'pill pill-gray'; gPill.textContent = '待机'; }
  }
  const elExp = document.getElementById('secExpExit');
  if (elExp) elExp.textContent = c.expectedExit || '—';
  const elLast = document.getElementById('secLastExit');
  if (elLast) elLast.textContent = c.exitGuardLastIP || s.exitIP || '—';
  const elPMeta = document.getElementById('secProbeMeta');
  if (elPMeta) {
    elPMeta.textContent = c.exitGuardLastAt
      ? ((c.exitGuardProbeMs > 0 ? c.exitGuardProbeMs + ' ms · ' : '') + fmtSecAgo(c.exitGuardLastAt))
      : '尚未探测';
  }
  const elPPath = document.getElementById('secProbePath');
  if (elPPath) {
    const pIsSsfp = (c.exitGuardProbePath || '').indexOf('SSFP') >= 0;
    elPPath.textContent = pIsSsfp ? ssfpCnName : '标准加速通道';
  }

  // Card 2: Active node
  const elNode = document.getElementById('secActiveNode');
  if (elNode) elNode.textContent = c.activeExitNode || s.node || '—';

  // Card 3: Rules
  const ipv6Dot = document.getElementById('secRuleIpv6Dot');
  const ipv6Val = document.getElementById('secRuleIpv6Val');
  if (ipv6Dot) ipv6Dot.className = 'sec-rule-dot ' + (c.ipv6Rejected ? 'ok' : '');
  if (ipv6Val) ipv6Val.textContent = c.ipv6Rejected ? '已禁止公网 IPv6' : '未启用';
  const meshDot = document.getElementById('secRuleMeshDot');
  const meshVal = document.getElementById('secRuleMeshVal');
  if (meshDot) meshDot.className = 'sec-rule-dot ' + (c.meshBypassGuard ? 'ok' : '');
  if (meshVal) meshVal.textContent = c.meshBypassGuard ? '专网流量直通' : '组网未启用';

  renderSecurityAudit();
}

function renderSecurityAudit() {
  // Update live connection distribution counters from secConns
  let cntSsfp = 0, cntVless = 0, cntDirect = 0;
  const guardedConns = [];
  (secConns || []).forEach(cn => {
    const chains = cn.chains || [];
    const hasSSFP = chains.some(ch => ch.indexOf('SSFP') >= 0);
    const hasGuard = chains.includes('SR-EXIT-GUARD') || chains.includes('SmartRealm') || hasSSFP;
    if (hasSSFP) cntSsfp++;
    else if (hasGuard) cntVless++;
    else cntDirect++;
    if (hasGuard) guardedConns.push({ cn, hasSSFP });
  });
  const elS = document.getElementById('secCntSSFP');
  const elV = document.getElementById('secCntVless');
  const elD = document.getElementById('secCntDirect');
  const elTot = document.getElementById('secConnTotalPill');
  if (elS) elS.textContent = cntSsfp + ' 条';
  if (elV) elV.textContent = cntVless + ' 条';
  if (elD) elD.textContent = cntDirect + ' 条';
  if (elTot) elTot.textContent = (secConns || []).length + ' 活跃';

  // Logs filter counts
  const counts = { all: secEvents.length, ssfp: 0, guard: 0, rule: 0 };
  secEvents.forEach(ev => {
    if (ev.kind === 'ssfp') counts.ssfp++;
    else if (ev.kind === 'guard') counts.guard++;
    else counts.rule++;
  });
  const sc = (id, n) => { const el = document.getElementById(id); if (el) el.textContent = n > 0 ? String(n) : ''; };
  sc('secCntAll', counts.all);
  sc('secCntEvSsfp', counts.ssfp);
  sc('secCntEvGuard', counts.guard);
  sc('secCntEvRule', counts.rule);

  const logBox = document.getElementById('secLogList');
  if (logBox) {
    const list = secEvents.filter(ev => {
      if (secLogFilter === 'all') return true;
      if (secLogFilter === 'rule') return ev.kind === 'rule' || ev.kind === 'conn';
      return ev.kind === secLogFilter;
    });
    if (!list.length) {
      logBox.innerHTML = '<div style="padding:20px;text-align:center;color:var(--muted);font-size:12px;">暂无安全加固记录 — 点击上方「立即复检出口」或切换 SSFP 开关后，所有应用明细会实时记录在这里</div>';
    } else {
      const kindLabel = { ssfp: '抗指纹', guard: '出口核验', rule: '防泄漏', conn: '切流' };
      logBox.innerHTML = list.map(ev => {
        const lvCls = ev.level === 'err' ? ' lv-err' : (ev.level === 'warn' ? ' lv-warn' : '');
        const tagCls = ev.level === 'err' ? 'k-err' : ('k-' + (ev.kind || 'rule'));
        return '<div class="sec-ev-row' + lvCls + '">' +
          '<span class="sec-ev-tag ' + tagCls + '">' + esc(kindLabel[ev.kind] || '安全') + '</span>' +
          '<div class="sec-ev-body">' +
            '<div class="sec-ev-title">' + esc(ev.title || '') + '</div>' +
            (ev.detail ? '<div class="sec-ev-detail selectable">' + esc(ev.detail) + '</div>' : '') +
          '</div>' +
          '<span class="sec-ev-time">' + esc(fmtSecTime(ev.time)) + '</span>' +
        '</div>';
      }).join('');
    }
  }

  const connBox = document.getElementById('secConnList');
  if (connBox) {
    if (!guardedConns.length) {
      connBox.innerHTML = '<div style="padding:20px;text-align:center;color:var(--muted);font-size:12px;">当前暂无活跃的外网受保护连接（打开浏览器访问外网站点后将实时显示命中的链路与节点）</div>';
    } else {
      connBox.innerHTML = guardedConns.slice(0, 60).map(({ cn, hasSSFP }) => {
        const meta = cn.metadata || {};
        const host = (meta.host || meta.destinationIP || '未知目标') + (meta.destinationPort ? (':' + meta.destinationPort) : '');
        const chains = [...(cn.chains || [])].reverse().join(' → ');
        const rule = [cn.rule, cn.rulePayload].filter(Boolean).join(',');
        const badge = hasSSFP
          ? '<span class="pill pill-green" style="font-size:10.5px;padding:1px 7px;">抗指纹通道</span>'
          : '<span class="pill pill-blue" style="font-size:10.5px;padding:1px 7px;">标准通道</span>';
        return '<div class="sec-conn-row">' +
          '<div class="sec-conn-main">' +
            '<div class="sec-conn-host">' + esc(host) + '</div>' +
            '<div class="sec-conn-chain">' + esc(chains) + (rule ? (' · 规则 ' + esc(rule)) : '') + '</div>' +
          '</div>' +
          '<div class="sec-conn-right">' +
            badge +
            '<span>↑ ' + fmtBytes(cn.upload || 0) + ' / ↓ ' + fmtBytes(cn.download || 0) + '</span>' +
          '</div>' +
        '</div>';
      }).join('');
    }
  }
}

async function loadSecurityData(showTip) {
  try {
    const [evRes, cnRes] = await Promise.all([
      fetch('/api/security/events?t=' + encodeURIComponent(tok), { cache: 'no-store' }),
      fetch('/api/connections?t=' + encodeURIComponent(tok), { cache: 'no-store' })
    ]);
    if (evRes.ok) {
      const d = await evRes.json();
      secEvents = Array.isArray(d.events) ? d.events : [];
    }
    if (cnRes.ok) {
      const d2 = await cnRes.json();
      secConns = Array.isArray(d2.connections) ? d2.connections : [];
    }
    renderSecurityAudit();
    if (showTip) showToast('已刷新安全加固状态与实时连接');
  } catch (_) {}
}

async function triggerSecurityProbe() {
  const btn = document.getElementById('btnSecProbeNow');
  if (btn) { btn.disabled = true; btn.textContent = '复检中…'; }
  try {
    await apiPost('/api/action', { action: 'probeExitGuard' });
    showToast('已发起固定出口实测，结果即将写入日志');
    setTimeout(async () => {
      await refreshNow();
      await loadSecurityData(false);
      if (btn) { btn.disabled = false; btn.textContent = '立即复检出口'; }
    }, 1400);
  } catch (e) {
    showToast('探测失败：' + (e.message || e), true);
    if (btn) { btn.disabled = false; btn.textContent = '立即复检出口'; }
  }
}

async function severGuardConnsNow() {
  try {
    const res = await apiPost('/api/action', { action: 'severGuardConns' });
    showToast('已断开 ' + ((res && res.closed) || 0) + ' 条旧外网连接，新连接立即切流');
    await loadSecurityData(false);
  } catch (e) {
    showToast('切流失败：' + (e.message || e), true);
  }
}

async function clearSecurityLogs() {
  try {
    await apiPost('/api/security/events/clear', {});
    secEvents = [];
    renderSecurityAudit();
    showToast('已清空安全加固日志');
  } catch (e) {
    showToast('清空失败：' + (e.message || e), true);
  }
}

async function toggleSSFPMode() {
  const core = (state && state.core) || {};
  const next = !core.ssfpEnabled;
  const sw = document.getElementById('secSSFPSwitch');
  if (sw) sw.classList.add('busy');
  try {
    showToast(next ? '正在切换至 SSFP 抗指纹模式…' : '正在切回标准 VLESS 链路…');
    await apiPost('/api/action', { action: 'setSSFPMode', enabled: next });
    await refreshNow();
    await loadSecurityData(false);
    setTimeout(() => { refreshNow(); loadSecurityData(false); }, 1600);
  } catch (err) {
    showToast(err.message || '切换失败', true);
  } finally {
    if (sw) sw.classList.remove('busy');
  }
}

function copyDeviceID() {
  copyText((state && state.remote && state.remote.deviceCode) || '', '已复制设备 ID');
}

function onUpdateModalBackdropClick(ev) {
  if (ev && ev.target === ev.currentTarget && !(state && state.upgrade && state.upgrade.active)) {
    closeUpdateModal();
  }
}

// Expose panel handlers for HTML inline event attributes
Object.assign(window, {
  toggleSSFPMode,
  renderSecurity,
  loadSecurityData,
  switchSecSub,
  setSecLogFilter,
  triggerSecurityProbe,
  severGuardConnsNow,
  clearSecurityLogs,
  copyDeviceID,
  onUpdateModalBackdropClick,
  resolveTheme,
  applyTheme,
  showToast,
  fmtRate,
  fmtBytes,
  esc,
  jsArg,
  fmtNodeHTML,
  apiPost,
  doAction,
  switchTab,
  copyText,
  copyExitIP,
  copyMeshIP,
  toggleProxyPower,
  toggleHostRemote,
  openPermPane,
  checkRemotePerm,
  toggleTempCodeVis,
  copyIdAndTempCode,
  rotateTempCode,
  openPermPassModal,
  closePermPassModal,
  savePermPassModal,
  togglePermPassword,
  toggleSameAcctNoCode,
  updateTempRotatePolicy,
  getActiveRemoteSession,
  findRemoteSessionByPeer,
  updateRemotePermBanner,
  openRemoteStage,
  syncRemoteDeskWindow,
  armRemoteSessionWatchdog,
  retryActiveRemoteSession,
  closeActiveRemoteSession,
  updateRemoteLoadingMask,
  fmtElapsed,
  switchRemoteTab,
  renderTopSoundBtn,
  renderRemoteTabs,
  renderRemoteStreamBadge,
  renderRemoteNetHud,
  toggleRemoteHideBar,
  toggleRemoteCtrlMenu,
  closeRemoteCtrlMenu,
  openRcSub,
  openRcSub2,
  positionRcSubPanel,
  positionRcSub2Panel,
  openMacPermModal,
  closeMacPermModal,
  relaunchForPerm,
  toggleBuiltinMesh,
  toggleAutoStart,
  openUnbindModal,
  closeUnbindModal,
  confirmUnbindAccount,
  openVddModal,
  closeVddModal,
  triggerRemoteVddInstall,
  getLocalViewportNativeRes,
  renderRemoteCtrlMenu,
  renderRcSub,
  renderRcSub2,
  toggleRemoteNetHud,
  toggleRemoteCursorMode,
  toggleRemoteHDR,
  toggleHostMuteOnRemote,
  toggleAutoLockOnExit,
  lockRemoteHostNow,
  followLocalSuperResolution,
  restoreHostNativeResolution,
  removeRemoteVirtualDisplay,
  closeActiveRemoteTab,
  minimizeRemoteStage,
  resumeRemoteStage,
  closeRemoteTab,
  toggleRemoteStageFullscreen,
  remoteFrameCmd,
  estimateMBPerMin,
  applyRemoteViewMode,
  applyRemoteCodec,
  toggleRemoteSound,
  sendActiveStreamPrefs,
  applyRemoteFps,
  applyRemotePreset,
  previewRemoteCustomMbps,
  applyRemoteCustomMbps,
  switchRemoteDisplay,
  applyRemoteDisplayMode,
  addRemoteVirtualDisplay,
  kickRemoteSessions,
  toggleInputVis,
  setConnectPasteStatus,
  applyParsedInviteToConnectModal,
  handleConnectModalPaste,
  onManualDeviceInput,
  pasteAndParseInvite,
  handleVerifyModalPaste,
  openVerifyCodeModal,
  closeVerifyCodeModal,
  submitVerifyCode,
  connectPeer,
  openConnectModal,
  closeConnectModal,
  connectManual,
  setMeshMode,
  toggleAutoUpgrade,
  switchLogSub,
  onLogSearchInput,
  loadConnections,
  closeAllProxyConns,
  renderConnectionsView,
  toggleLogAutoRefresh,
  copyRecentLogs,
  setLogFilter,
  clearLogs,
  loadLogs,
  fmtDateLabel,
  toggleEventExpand,
  copyEventRaw,
  matchLogFilter,
  renderLogsView,
  renderTasksView,
  submitEnroll,
  buildSparkPoints,
  renderChrome,
  renderOverview,
  renderOverviewBottomCards,
  renderNodes,
  selectProvider,
  selectNode,
  osIconSVG,
  isDesktopPeer,
  friendlyOS,
  friendlyLink,
  renderMesh,
  renderRemote,
  renderSettings,
  openUpdateModal,
  closeUpdateModal,
  renderUpdateModal,
  startUpgradeProgressPoll,
  checkAppUpdate,
  onBrandVerClick,
  onUpdateModalPrimaryClick,
  onUpdateModalSecondaryClick,
  applyAppUpdate,
  confirmInstallUpdate,
  cancelAppUpdate,
  renderMini,
  renderMiniNodes,
  renderAll,
  refreshNow,
  startPolling,
  stopPolling,
  formatDeviceCode,
  parseRemoteInvite
});
