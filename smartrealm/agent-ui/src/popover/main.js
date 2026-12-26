import './styles.css';

const token = new URLSearchParams(location.search).get('t') || '';
let state = null;
let activeTab = 'nodes';
let selectedProv = '全部';
let speedHistory = new Array(24).fill(0);
let toastTimer = null;
let dismissedTaskId = '';
let lastSeenRemoteTaskId = '';

function fmtHMS(unixSec) {
  if (!unixSec) return '';
  const d = new Date(unixSec * 1000);
  const pad = n => String(n).padStart(2, '0');
  return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

function fmtDur(ms) {
  if (!ms || ms <= 0) return '';
  if (ms < 1000) return ms + 'ms';
  return (ms / 1000).toFixed(1) + 's';
}

function escHtml(s) {
  return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function openTasksTab() {
  switchTab('tasks');
}

function dismissLivePill(e) {
  if (e) e.stopPropagation();
  const tasks = (state && state.tasks) || [];
  if (tasks.length) dismissedTaskId = tasks[0].id;
  document.getElementById('livePill').style.display = 'none';
}

function clearTasks() {
  doAction('clearTasks');
  showToast('已清空历史记录');
}

function renderTasks(tasks) {
  const list = tasks || [];
  const pill = document.getElementById('livePill');
  const badge = document.getElementById('tabTasksBadge');
  const unreadDot = document.getElementById('taskUnreadDot');
  const sumEl = document.getElementById('taskSummaryText');
  const clrBtn = document.getElementById('btnClearTasks');
  const listEl = document.getElementById('taskList');

  if (list.length > 0) {
    badge.style.display = 'inline-block';
    badge.textContent = String(list.length);
  } else {
    badge.style.display = 'none';
  }

  // Unread blue dot for new remote admin commands when not viewing Tasks tab
  const latestRemote = list.find(t => t.source === '管理端');
  if (activeTab === 'tasks' && latestRemote) {
    lastSeenRemoteTaskId = latestRemote.id;
  }
  const hasUnreadRemote = !!(latestRemote && latestRemote.id !== lastSeenRemoteTaskId && activeTab !== 'tasks');
  unreadDot.style.display = hasUnreadRemote ? 'inline-block' : 'none';

  // Ephemeral Live Activity Capsule: running, OR done within 12s, OR undismissed error
  // Hide when user is already viewing the Tasks tab to avoid duplicate display.
  const activeTask = list.find(t => t.status === 'running') || list[0];
  const nowSec = Math.floor(Date.now() / 1000);
  let showPill = false;
  if (activeTab !== 'tasks' && activeTask && activeTask.id !== dismissedTaskId) {
    if (activeTask.status === 'running') {
      showPill = true;
    } else if (activeTask.status === 'error') {
      showPill = true;
    } else if (activeTask.status === 'done' && activeTask.finishedAt && (nowSec - activeTask.finishedAt) <= 12) {
      showPill = true;
    }
  }

  if (showPill && activeTask) {
    pill.style.display = 'flex';
    pill.className = 'live-pill ' + (activeTask.status || '');
    const ind = document.getElementById('liveInd');
    if (activeTask.status === 'running') {
      ind.innerHTML = '<span class="task-spin"></span>';
    } else if (activeTask.status === 'error') {
      ind.innerHTML = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none"><circle cx="8" cy="8" r="6.5" stroke="#ef4444" stroke-width="1.6"/><path d="M8 4.8v3.6M8 10.9v.5" stroke="#ef4444" stroke-width="1.6" stroke-linecap="round"/></svg>';
    } else {
      ind.innerHTML = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none"><circle cx="8" cy="8" r="6.5" stroke="#10b981" stroke-width="1.6"/><path d="M5.2 8.2l1.9 1.9 3.7-3.9" stroke="#10b981" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    }
    const srcEl = document.getElementById('liveSrc');
    srcEl.textContent = activeTask.source || '管理端';
    srcEl.className = 'task-src' + (activeTask.source === '本机' ? ' local' : '');

    const dur = fmtDur(activeTask.durationMs);
    const det = activeTask.detail ? (' · ' + activeTask.detail) : '';
    if (activeTask.status === 'running') {
      document.getElementById('liveMsg').textContent = '正在执行 ' + (activeTask.label || activeTask.action) + det + '…';
    } else if (activeTask.status === 'error') {
      document.getElementById('liveMsg').textContent = (activeTask.label || activeTask.action) + ' 失败' + det;
    } else {
      document.getElementById('liveMsg').textContent = '已完成 · ' + (activeTask.label || activeTask.action) + (dur ? (' (' + dur + ')') : '');
    }
    document.getElementById('liveLink').textContent = activeTask.status === 'error' ? '查看 ›' : '详情 ›';
    document.getElementById('liveClose').style.display = activeTask.status === 'error' ? 'inline-block' : 'none';
  } else {
    pill.style.display = 'none';
  }

  // Timeline inside Tasks Tab
  if (!list.length) {
    sumEl.textContent = '暂无远控或本机指令记录';
    clrBtn.style.display = 'none';
    listEl.innerHTML = '<div class="empty"><strong>暂无指令记录</strong><span>管理端下发刷新订阅、测速或切线时，会在此实时记录</span></div>';
    return;
  }
  const remoteCnt = list.filter(t => t.source === '管理端').length;
  sumEl.textContent = '共 ' + list.length + ' 条记录' + (remoteCnt ? (' · 管理端 ' + remoteCnt + ' 条') : '');
  clrBtn.style.display = 'inline-block';
  listEl.innerHTML = list.map(t => {
    const srcCls = t.source === '本机' ? 'task-src local' : 'task-src';
    const dur = fmtDur(t.durationMs);
    const axis = t.status === 'running'
      ? '<span class="task-spin"></span>'
      : `<span class="tl-dot ${t.status === 'error' ? 'error' : ''}"></span>`;
    const detHtml = t.detail
      ? `<div class="tl-detail ${t.status === 'error' ? 'error' : ''}" title="${escHtml(t.detail)}">${escHtml(t.detail)}</div>`
      : '';
    return `<div class="tl-item">
      <div class="tl-axis">${axis}</div>
      <div class="tl-body">
        <div class="tl-top">
          <div class="tl-title-wrap">
            <span class="${srcCls}">${escHtml(t.source || '管理端')}</span>
            <span class="tl-title">${escHtml(t.label || t.action)}</span>
          </div>
          <div class="tl-meta">
            ${dur ? `<span class="tl-dur">${dur}</span>` : ''}
            <span>${fmtHMS(t.finishedAt || t.startedAt)}</span>
          </div>
        </div>
        ${detHtml}
      </div>
    </div>`;
  }).join('');
}

let cachedLogs = [];
let logFilter = 'all';

function openLogViewer() {
  document.getElementById('logOverlay').classList.add('open');
  loadLogs();
}

function closeLogViewer() {
  document.getElementById('logOverlay').classList.remove('open');
}

function setLogFilter(lv) {
  logFilter = lv;
  document.querySelectorAll('#logFilters .log-chip').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.lv === lv);
  });
  renderLogs();
}

async function loadLogs() {
  try {
    const res = await fetch('/api/logs?t=' + encodeURIComponent(token));
    if (res.ok) {
      const data = await res.json();
      cachedLogs = data.lines || [];
      renderLogs();
    }
  } catch (e) {
    document.getElementById('logBody').innerHTML = '<div class="empty">读取日志失败</div>';
  }
}

function renderLogs() {
  const rows = cachedLogs.filter(x => {
    if (logFilter === 'all') return true;
    if (logFilter === 'job') return x.level === 'job' || x.level === 'upgrade';
    if (logFilter === 'warn') return x.level === 'warn' || x.level === 'err';
    return true;
  });
  document.getElementById('logCount').textContent = rows.length + ' 条';
  const body = document.getElementById('logBody');
  if (!rows.length) {
    body.innerHTML = '<div class="empty">当前筛选条件下暂无日志</div>';
    return;
  }
  body.innerHTML = rows.map(x => `<div class="log-row">
    <span class="log-ts">${escHtml(x.time || '--:--:--')}</span>
    <span class="log-tag ${escHtml(x.level || 'info')}">${escHtml(x.tag || '运行')}</span>
    <span class="log-msg">${escHtml(x.msg)}</span>
  </div>`).join('');
}

function copyLogs() {
  if (!cachedLogs.length) return;
  const txt = cachedLogs.slice(0, 60).map(x => `[${x.time}] [${x.tag}] ${x.msg}`).join('\n');
  copyTextVal(txt, '最近日志');
}

function switchTab(tab) {
  activeTab = tab;
  document.getElementById('tabNodes').classList.toggle('active', tab === 'nodes');
  document.getElementById('tabMesh').classList.toggle('active', tab === 'mesh');
  document.getElementById('tabTasks').classList.toggle('active', tab === 'tasks');
  document.getElementById('viewNodes').style.display = tab === 'nodes' ? 'flex' : 'none';
  document.getElementById('viewMesh').style.display = tab === 'mesh' ? 'flex' : 'none';
  document.getElementById('viewTasks').style.display = tab === 'tasks' ? 'flex' : 'none';
  if (tab === 'mesh') {
    renderMesh();
    if (!state || !state.mesh || !state.mesh.installed) fetchState();
  }
  if (state) renderTasks(state.tasks || []);
}

function copyTextVal(val, label) {
  if (!val) return;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(val).then(() => showToast('已复制' + (label || '') + ': ' + val));
  } else {
    showToast((label || '') + ': ' + val);
  }
}

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 1800);
}

function fmtSpeed(bps) {
  if (!bps || bps < 0) return '0 B/s';
  if (bps < 1024) return bps + ' B/s';
  if (bps < 1024 * 1024) return (bps / 1024).toFixed(1) + ' KB/s';
  return (bps / 1024 / 1024).toFixed(2) + ' MB/s';
}

function delayClass(ms) {
  if (!ms || ms <= 0) return '';
  if (ms < 450) return 'good';
  if (ms < 1100) return 'mid';
  return 'bad';
}

function copyExitIP() {
  const ip = state && state.exitIP;
  if (!ip) return;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(ip).then(() => showToast('已复制出口 IP: ' + ip));
  } else {
    showToast('当前出口: ' + ip);
  }
}

async function doAction(action, extra) {
  try {
    const body = Object.assign({ action }, extra || {});
    if (action === 'measure') showToast('正在探测当前线路…');
    if (action === 'all') showToast('正在并发测速全部节点…');
    if (action === 'auto') showToast('正在恢复自动择优…');
    if (action === 'select') showToast('正在切换至 ' + (extra && extra.node || ''));
    if (action === 'startCore') showToast('正在启动灵域内置代理…');
    if (action === 'stopCore') showToast('正在停止内置代理并恢复系统代理…');
    if (action === 'migrateCore') showToast('正在预下载内置内核并平滑接管代理…');
    if (action === 'startMesh') showToast('正在自动申请密钥并加入异地组网…');
    if (action === 'stopMesh') showToast('正在断开内置异地组网…');
    if (action === 'startRemote') showToast('正在启动灵域原生远程桌面…');
    if (action === 'stopRemote') showToast('正在关闭远程桌面…');
    if (action === 'toggleSysProxy') showToast('正在切换系统代理…');
    if (action === 'toggleTun') showToast('正在切换 TUN 全局模式…');
    if (action === 'refreshSub') showToast('正在同步最新订阅配置…');
    const res = await fetch('/api/action?t=' + encodeURIComponent(token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!res.ok) {
      showToast('操作失败 (HTTP ' + res.status + ')');
      return;
    }
    setTimeout(fetchState, 350);
  } catch (e) {
    showToast('连接本地探针失败');
  }
}

function renderSpark() {
  const max = Math.max(1024, ...speedHistory);
  const pts = speedHistory.map((v, i) => {
    const x = (i / (speedHistory.length - 1)) * 96;
    const y = 18 - Math.min(1, v / max) * 15;
    return x.toFixed(1) + ',' + y.toFixed(1);
  }).join(' ');
  document.getElementById('sparkLine').setAttribute('points', pts);
}

function renderProviders(routes) {
  const counts = {};
  for (const r of routes) {
    const p = r.provider || '其他';
    counts[p] = (counts[p] || 0) + 1;
  }
  const list = ['全部', ...Object.keys(counts).sort()];
  if (!list.includes(selectedProv)) selectedProv = '全部';
  const bar = document.getElementById('provBar');
  bar.innerHTML = list.map(p => {
    const n = p === '全部' ? routes.length : counts[p];
    const cls = p === selectedProv ? 'prov-chip active' : 'prov-chip';
    const safeP = escHtml(p);
    return `<button type="button" class="${cls}" data-prov="${safeP}" onclick="setProv(this.dataset.prov)">${safeP} ${n}</button>`;
  }).join('');
}

function setProv(p) {
  selectedProv = p;
  renderNodes();
  if (state) renderProviders(state.routes || []);
}

function renderNodes() {
  const listEl = document.getElementById('nodeList');
  if (!state || !state.online) {
    const downloading = state && state.core && state.core.downloading;
    listEl.innerHTML = downloading
      ? '<div class="empty"><strong>正在下载并校验内置代理内核…</strong><span>首次启动自动拉取约 10MB，完成后自动连接</span></div>'
      : '<div class="empty"><strong>代理未开启</strong><span>点击上方「启动灵域内置代理」即可一键上网</span></div>';
    document.getElementById('nodeCount').textContent = '待机';
    return;
  }
  const q = (document.getElementById('searchInput').value || '').trim().toLowerCase();
  const routes = (state.routes || []).filter(r => {
    if (selectedProv !== '全部' && (r.provider || '其他') !== selectedProv) return false;
    if (q && !r.name.toLowerCase().includes(q)) return false;
    return true;
  });
  routes.sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1;
    const da = a.delayMs > 0 ? a.delayMs : 999999;
    const db = b.delayMs > 0 ? b.delayMs : 999999;
    if (da !== db) return da - db;
    return a.name.localeCompare(b.name);
  });
  document.getElementById('nodeCount').textContent = routes.length + ' 节点';
  if (!routes.length) {
    listEl.innerHTML = '<div class="empty">没有匹配的节点</div>';
    return;
  }
  listEl.innerHTML = routes.map(r => {
    const cls = r.active ? 'node-item active' : 'node-item';
    const msText = r.delayMs > 0 ? (r.delayMs + ' ms') : '—';
    const msCls = 'node-ms ' + delayClass(r.delayMs);
    const safeName = r.name.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    return `<button type="button" class="${cls}" data-node="${safeName}" onclick="doAction('select', {node: this.dataset.node})">
      <span class="node-left"><span class="node-dot"></span><span class="node-title" title="${safeName}">${safeName}</span></span>
      <span class="${msCls}">${msText}</span>
    </button>`;
  }).join('');
}

function renderRemoteBar() {
  const el = document.getElementById('remoteBar');
  const r = (state && state.remote) || {};
  if (!r.supported) {
    el.style.display = 'none';
    return;
  }
  el.style.display = 'flex';
  if (r.running) {
    const safeUrl = (r.url || '').replace(/"/g, '&quot;');
    el.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
        <div class="core-left">
          <span class="core-tag builtin">远程协助已开启</span>
        </div>
        <div class="core-left">
          ${safeUrl ? `<button type="button" class="core-pill on" data-url="${safeUrl}" onclick="copyTextVal(this.dataset.url, '远程协助链接')">复制链接</button>` : ''}
          ${r.needsPerm ? `<button type="button" class="core-pill" onclick="doAction('grantRemote')">去授权</button>` : ''}
          <button type="button" class="core-pill stop" onclick="doAction('stopRemote')">关闭</button>
        </div>
      </div>
      ${r.needsPerm && r.permHint ? `<div class="core-err">${escHtml(r.permHint)}</div>` : ''}`;
  } else {
    const busy = !!r.downloading;
    el.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
        <span style="font-size:11px;color:var(--muted);">远程桌面协助（浏览器直连）</span>
        <button type="button" class="core-pill on" ${busy ? 'disabled' : ''} onclick="doAction('startRemote')">${busy ? '下载中…' : '开启远程协助'}</button>
      </div>
      ${r.lastError ? `<div class="core-err">${escHtml(r.lastError)}</div>` : ''}`;
  }
}

function renderMesh() {
  renderRemoteBar();
  const mesh = state && state.mesh;
  const badge = document.getElementById('tabMeshBadge');
  const dot = document.getElementById('meshTabDot');
  const sumEl = document.getElementById('meshSummaryText');
  const selfIpEl = document.getElementById('meshSelfIp');
  const stopBtn = document.getElementById('btnStopMesh');
  const actRow = document.getElementById('meshActionRow');
  const startBtn = document.getElementById('btnStartMesh');
  const errEl = document.getElementById('meshErr');
  const listEl = document.getElementById('meshList');

  if (!mesh || !mesh.running) {
    badge.textContent = (mesh && mesh.connecting) ? '连入中' : '未连';
    dot.style.display = 'none';
    stopBtn.style.display = 'none';
    selfIpEl.style.display = 'none';
    actRow.style.display = 'block';
    startBtn.disabled = !!(mesh && mesh.connecting);
    startBtn.textContent = (mesh && mesh.connecting) ? '正在自动加入内置专网…' : '一键加入异地组网';
    if (mesh && mesh.lastError) {
      errEl.style.display = 'block';
      errEl.textContent = mesh.lastError;
    } else {
      errEl.style.display = 'none';
    }
    sumEl.textContent = (mesh && mesh.connecting) ? '正在连接内置异地组网…' : '未加入异地组网';
    listEl.innerHTML = '<div class="empty"><strong>内置零配置异地组网</strong><span>点击上方按钮自动获取密钥并接入私有专网</span></div>';
    return;
  }

  actRow.style.display = 'none';
  stopBtn.style.display = mesh.mode === 'builtin' ? 'inline-block' : 'none';
  badge.textContent = mesh.onlineCount + '/' + mesh.totalCount;
  dot.style.display = 'inline-block';
  const modeTag = '内置专网';
  sumEl.textContent = modeTag + ' · ' + mesh.onlineCount + ' / ' + mesh.totalCount + ' 台在线';
  if (mesh.selfIP) {
    selfIpEl.style.display = 'inline-flex';
    selfIpEl.dataset.ip = mesh.selfIP;
    selfIpEl.textContent = '本机 ' + mesh.selfIP;
  } else {
    selfIpEl.style.display = 'none';
  }
  const peers = [...(mesh.peers || [])].sort((a, b) => {
    if (a.self !== b.self) return a.self ? -1 : 1;
    if (a.online !== b.online) return a.online ? -1 : 1;
    return (a.name || '').localeCompare(b.name || '');
  });
  if (!peers.length) {
    listEl.innerHTML = '<div class="empty">暂无组网设备</div>';
    return;
  }
  listEl.innerHTML = peers.map(p => {
    const safeName = escHtml(p.name || '未命名设备');
    const safeOs = escHtml(p.os || '设备');
    const safeLink = escHtml(p.linkType || (p.online ? '在线' : '离线'));
    const safeIp = escHtml(p.ip || '');
    const dotStyle = p.online ? 'background:var(--ok);opacity:1;box-shadow:0 0 0 3px rgba(16,185,129,0.2)' : '';
    const linkCls = p.online ? 'link-pill' : 'link-pill off';
    return `<div class="mesh-row">
      <div class="mesh-left">
        <span class="node-dot" style="${dotStyle}"></span>
        <div class="mesh-info">
          <div class="mesh-name"><span>${safeName}</span>${p.self ? '<span class="self-pill">本机</span>' : ''}</div>
          <div class="mesh-sub"><span>${safeOs}</span><span>·</span><span class="${linkCls}">${safeLink}</span></div>
        </div>
      </div>
      ${safeIp ? `<button type="button" class="ip-chip" data-ip="${safeIp}" title="点击复制内网 IP" onclick="copyTextVal(this.dataset.ip, '内网 IP')">${safeIp}</button>` : ''}
    </div>`;
  }).join('');
}

function renderCoreBar(st) {
  const bar = document.getElementById('coreBar');
  const errEl = document.getElementById('coreErr');
  const c = st.core || {};
  if (c.lastError) {
    errEl.style.display = 'block';
    errEl.textContent = c.lastError;
  } else {
    errEl.style.display = 'none';
  }
  if (c.mode === 'builtin') {
    const sysCls = c.systemProxy ? 'core-pill on' : 'core-pill';
    const tunCls = c.tunEnabled ? 'core-pill on' : 'core-pill';
    bar.innerHTML = `
      <div class="core-left">
        <span class="core-tag builtin">内置内核</span>
        <button type="button" class="${sysCls}" onclick="doAction('toggleSysProxy')">系统代理</button>
        <button type="button" class="${tunCls}" onclick="doAction('toggleTun')">TUN 全局</button>
      </div>
      <div class="core-left">
        <button type="button" class="core-pill" onclick="doAction('refreshSub')">同步订阅</button>
        <button type="button" class="core-pill stop" onclick="doAction('stopCore')">停止</button>
      </div>`;
  } else if (c.mode === 'external') {
    const busy = !!c.downloading;
    bar.innerHTML = `
      <div class="core-left">
        <span class="core-tag external">外部 v2rayN</span>
      </div>
      <div class="core-left">
        <button type="button" class="core-pill on" ${busy ? 'disabled' : ''} onclick="doAction('migrateCore')">${busy ? '迁移中…' : '一键切换内置'}</button>
        <button type="button" class="core-pill" onclick="doAction('refreshSub')">同步订阅</button>
      </div>`;
  } else {
    const busy = !!c.downloading;
    bar.innerHTML = `<button type="button" class="core-start-btn" ${busy ? 'disabled' : ''} onclick="doAction('startCore')">${busy ? '正在下载并启动内置内核…' : '一键启动灵域内置代理'}</button>`;
  }
}

async function submitEnroll() {
  const tokEl = document.getElementById('obToken');
  const lblEl = document.getElementById('obLabel');
  const errEl = document.getElementById('obErr');
  const btn = document.getElementById('obSubmitBtn');
  const tok = (tokEl.value || '').trim();
  if (!tok) {
    errEl.style.display = 'block';
    errEl.textContent = '请先粘贴从后台复制的激活配对码（SR-...）';
    tokEl.focus();
    return;
  }
  errEl.style.display = 'none';
  btn.disabled = true;
  btn.textContent = '正在激活并配置开机自启…';
  try {
    const res = await fetch('/api/enroll?t=' + encodeURIComponent(token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: tok, label: (lblEl.value || '').trim() })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      errEl.style.display = 'block';
      errEl.textContent = data.error || '激活失败，请检查激活码是否过期';
      btn.disabled = false;
      btn.textContent = '立即激活并自动联网';
      return;
    }
    showToast('激活成功！正在自动启动内置代理…');
    document.getElementById('onboardOverlay').classList.remove('open');
    setTimeout(fetchState, 400);
  } catch (e) {
    errEl.style.display = 'block';
    errEl.textContent = '连接本地应用失败，请重试';
    btn.disabled = false;
    btn.textContent = '立即激活并自动联网';
  }
}

const popDarkMedia = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)');
let popThemePref = 'system';
function syncPopTheme(pref) {
  if (pref === 'system' || pref === 'glacier' || pref === 'deeptide' || pref === 'basalt') popThemePref = pref;
  const resolved = (popThemePref === 'system')
    ? ((popDarkMedia && popDarkMedia.matches) ? 'deeptide' : 'glacier')
    : popThemePref;
  document.documentElement.setAttribute('data-theme', resolved);
}
if (popDarkMedia && popDarkMedia.addEventListener) {
  popDarkMedia.addEventListener('change', () => { if (popThemePref === 'system') syncPopTheme('system'); });
}
syncPopTheme('system');

function applyState(st) {
  state = st;
  if (st.theme) syncPopTheme(st.theme);
  const ob = document.getElementById('onboardOverlay');
  if (ob) {
    ob.classList.toggle('open', !!st.needsEnroll);
  }
  document.getElementById('ver').textContent = 'v' + (st.version || '1.0.0');
  const pill = document.getElementById('statusPill');
  const stText = document.getElementById('statusText');
  pill.classList.toggle('on', !!st.online);
  stText.textContent = st.online ? '已连接' : '未连接';

  document.getElementById('curNode').textContent = st.online ? (st.node || '已连接') : '灵域内置代理未启动';
  renderCoreBar(st);
  const dEl = document.getElementById('curDelay');
  dEl.className = 'delay-badge ' + delayClass(st.delayMs);
  dEl.textContent = st.online && st.delayMs > 0 ? (st.delayMs + ' ms') : '-- ms';

  const modeEl = document.getElementById('modeChip');
  if (!st.online) {
    modeEl.className = 'mode-chip';
    modeEl.textContent = '低功耗待机';
  } else if (st.fixed) {
    modeEl.className = 'mode-chip fixed';
    modeEl.textContent = '手动锁定';
  } else {
    modeEl.className = 'mode-chip';
    modeEl.textContent = '自动择优';
  }

  document.getElementById('exitIp').textContent = st.online ? (st.exitIP ? '出口 ' + st.exitIP : '检测出口…') : '未连接代理';

  const qLoss = document.getElementById('qLoss');
  const qJitter = document.getElementById('qJitter');
  const qMbps = document.getElementById('qMbps');
  if (!st.online) {
    qLoss.className = 'q-pill'; qLoss.querySelector('strong').textContent = '--';
    qJitter.className = 'q-pill'; qJitter.querySelector('strong').textContent = '--';
    qMbps.className = 'q-pill'; qMbps.querySelector('strong').textContent = '--';
  } else {
    const loss = Number(st.lossPct || 0);
    qLoss.className = 'q-pill ' + (loss === 0 ? 'good' : loss < 20 ? 'mid' : 'bad');
    qLoss.querySelector('strong').textContent = loss + '%';

    const jit = Number(st.jitterMs || 0);
    qJitter.className = 'q-pill ' + (jit <= 60 ? 'good' : jit <= 180 ? 'mid' : 'bad');
    qJitter.querySelector('strong').textContent = jit + 'ms';

    const mbps = Number(st.downMbps || 0);
    qMbps.className = 'q-pill ' + (mbps >= 15 ? 'good' : mbps >= 4 ? 'mid' : mbps > 0 ? 'bad' : '');
    qMbps.querySelector('strong').textContent = mbps > 0 ? (mbps.toFixed(1) + 'M') : '--';
  }

  document.getElementById('upSpeed').textContent = '↑ ' + fmtSpeed(st.upSpeed);
  document.getElementById('dnSpeed').textContent = '↓ ' + fmtSpeed(st.downSpeed);

  speedHistory.push((st.upSpeed || 0) + (st.downSpeed || 0));
  if (speedHistory.length > 24) speedHistory.shift();
  renderSpark();

  document.getElementById('btnMeasure').disabled = !st.online;
  document.getElementById('btnAll').disabled = !st.online;
  document.getElementById('btnAuto').disabled = !st.online;

  document.getElementById('tabNodesBadge').textContent = st.online ? String((st.routes || []).length) : '0';
  renderTasks(st.tasks || []);
  renderProviders(st.routes || []);
  renderNodes();
  renderMesh();
}

let popVisible = !document.hidden;
let popTimer = null;
let popBusy = false;

async function fetchState() {
  if (popBusy) return;
  popBusy = true;
  try {
    const res = await fetch('/api/state?t=' + encodeURIComponent(token), { cache: 'no-store' });
    if (res.ok) applyState(await res.json());
  } catch (e) {}
  finally { popBusy = false; }
}

function startPopPoll() {
  if (popTimer) return;
  fetchState();
  popTimer = setInterval(() => { if (popVisible && !document.hidden) fetchState(); }, 1800);
}
function stopPopPoll() {
  if (popTimer) { clearInterval(popTimer); popTimer = null; }
}
window.__srSetVisible = function(vis) {
  popVisible = !!vis;
  if (popVisible) startPopPoll();
  else stopPopPoll();
};
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopPopPoll();
  else if (popVisible) startPopPoll();
});
if (popVisible) startPopPoll();

// Bind handlers for HTML inline event attributes
Object.assign(window, {
  fmtHMS,
  fmtDur,
  escHtml,
  openTasksTab,
  dismissLivePill,
  clearTasks,
  renderTasks,
  openLogViewer,
  closeLogViewer,
  setLogFilter,
  loadLogs,
  renderLogs,
  copyLogs,
  switchTab,
  copyTextVal,
  showToast,
  fmtSpeed,
  delayClass,
  copyExitIP,
  doAction,
  renderSpark,
  renderProviders,
  setProv,
  renderNodes,
  renderRemoteBar,
  renderMesh,
  renderCoreBar,
  submitEnroll,
  syncPopTheme,
  applyState,
  fetchState,
  startPopPoll,
  stopPopPoll
});
