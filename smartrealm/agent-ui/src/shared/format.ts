export function escHtml(s: unknown): string {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function fmtRate(b?: number): string {
  const n = Number(b || 0);
  if (!n || n <= 0) return '0 B/s';
  if (n < 1024) return `${Math.round(n)} B/s`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB/s`;
  return `${(n / 1048576).toFixed(2)} MB/s`;
}

export function fmtBytes(b?: number): string {
  const n = Number(b || 0);
  if (!n || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  const kb = n / 1024;
  if (kb < 1024) return `${kb < 100 ? kb.toFixed(1) : kb.toFixed(0)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(mb < 10 ? 1 : 0)} MB`;
  const gb = mb / 1024;
  if (gb < 1024) return `${gb.toFixed(2)} GB`;
  return `${(gb / 1024).toFixed(2)} TB`;
}

export function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (v: number) => (v < 10 ? '0' : '') + v;
  return `${pad(h)}:${pad(m)}:${pad(sec)}`;
}

export function fmtHMS(unixSec?: number): string {
  if (!unixSec) return '--:--:--';
  const d = new Date(unixSec * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function fmtDur(ms?: number): string {
  if (!ms || ms <= 0) return '';
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function fmtAgo(unixSec?: number): string {
  if (!unixSec) return '尚未探测';
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - unixSec);
  if (diff < 5) return '刚刚';
  if (diff < 60) return `${diff} 秒前`;
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  return `${Math.floor(diff / 3600)} 小时前`;
}

export function fmtUpgradeEta(bytesDone?: number, bytesTotal?: number, speedBps?: number): string {
  const done = bytesDone || 0;
  const total = bytesTotal || 0;
  const spd = speedBps || 0;
  if (!spd || spd <= 0 || !total || total <= done) return '';
  const sec = Math.ceil((total - done) / spd);
  if (sec <= 1) return '剩余 <1 秒';
  if (sec < 60) return `剩余约 ${sec} 秒`;
  const m = Math.floor(sec / 60);
  const r = sec % 60;
  return `剩余约 ${m} 分 ${r} 秒`;
}

export function fmtDateLabel(dateStr?: string): string {
  if (!dateStr) return '近期记录';
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const y = new Date(now.getTime() - 86400000);
  const yesterday = `${y.getFullYear()}-${pad(y.getMonth() + 1)}-${pad(y.getDate())}`;
  if (dateStr === today) return `今天 · ${dateStr}`;
  if (dateStr === yesterday) return `昨天 · ${dateStr}`;
  return dateStr;
}

export function buildSparkPoints(history: number[], w = 110, h = 32): string {
  if (history.length < 2) return `0,${h - 2} ${w},${h - 2}`;
  const maxVal = Math.max(1024, ...history);
  const step = w / (history.length - 1);
  return history
    .map((v, i) => {
      const x = (i * step).toFixed(1);
      const y = (h - 2 - (v / maxVal) * (h - 6)).toFixed(1);
      return `${x},${y}`;
    })
    .join(' ');
}

export function isDesktopPeer(p?: { deviceId?: string; remoteUrl?: string; remoteRunning?: boolean; os?: string }): boolean {
  if (!p) return false;
  if (p.deviceId || p.remoteUrl || p.remoteRunning) return true;
  const low = (p.os || '').toLowerCase();
  return low.includes('darwin') || low.includes('mac') || low.includes('win');
}

export function friendlyOS(osName?: string): string {
  const low = (osName || '').toLowerCase();
  if (low.includes('darwin') || low.includes('mac')) return 'macOS';
  if (low.includes('win')) return 'Windows';
  if (low.includes('linux')) return 'Linux';
  return osName || '电脑';
}

export function friendlyLink(link?: string): string {
  if (!link) return '';
  if (link.includes('直连')) return '直连';
  if (link.includes('中继')) return '中继';
  return link;
}

export function estimateMBPerMin(mbps: number): number {
  if (!mbps || mbps <= 0) return 0;
  return Math.round(mbps * 7.2);
}

export function compareSemver(a?: string, b?: string): number {
  const parse = (v?: string) =>
    String(v || '')
      .trim()
      .replace(/^v/i, '')
      .split('.')
      .map((p) => parseInt(p.replace(/[^0-9].*$/, ''), 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  const n = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < n; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da > db ? 1 : -1;
  }
  return 0;
}

export function releaseTypeMeta(t?: string): { label: string; cls: string } {
  switch (t) {
    case 'feat':
      return { label: '新增', cls: 't-feat' };
    case 'security':
      return { label: '安全', cls: 't-sec' };
    case 'perf':
      return { label: '优化', cls: 't-perf' };
    case 'fix':
      return { label: '修复', cls: 't-fix' };
    case 'refactor':
      return { label: '架构', cls: 't-ref' };
    default:
      return { label: '更新', cls: 't-feat' };
  }
}
