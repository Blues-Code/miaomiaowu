import { fmtAgo } from '../../shared/format';
import type { AgentState, CoreDataStatus, ProxyConflictReport, UpgradeState } from '../../shared/types';

/**
 * 总览「运行环境与更新」卡片的内容计算。
 * 组件只负责画，状态判断都在这里：客户端更新和内核更新各有好几个阶段，写在 JSX 里既难看清也测不到。
 */

export type EnvRowAction = 'checkDataUpdate' | 'downloadApp' | 'openAppUpdate' | 'installApp' | 'openCoreUpdate' | 'applyDataUpdate';

export interface EnvRow {
  title: string;
  detail: string;
  /** 说明文字用红色，表示有失败或暂时做不了的事。 */
  problem?: boolean;
  /** 右侧绿色的“✓ …”，与 button 互斥。 */
  ok?: string;
  button?: { label: string; action: EnvRowAction; tone?: 'primary' | 'ready' };
  /** 0–100，有值时用进度条代替说明文字。 */
  percent?: number;
  /** 有新版本等着处理，计入标题旁的“N 项可更新”。 */
  pending?: boolean;
  busy?: 'checking' | 'updating';
}

/** 「全部检查」里的三项。 */
export type CheckItem = 'env' | 'app' | 'core';
export type CheckErrors = Partial<Record<CheckItem, string>>;

export const CHECK_LABELS: Record<CheckItem, string> = { env: '代理环境', app: '灵域客户端', core: '代理内核' };

const APP_STAGE_TEXT: Record<string, string> = {
  manifest: '正在核对',
  downloading: '正在下载',
  verifying: '正在校验',
  testing: '正在自检',
};

function checkedText(at?: number): string {
  return at ? `${fmtAgo(at)}检查` : '还没有检查过';
}

/** 第一行：有没有别的代理软件在抢网络。有冲突时不用这一行，改为逐条列出冲突。 */
export function envRow(s: AgentState, error?: string): EnvRow {
  const c = s.core || {};
  const builtinOn = !!(c.coreRunning || c.mode === 'builtin');
  if (error) return { title: '代理环境', detail: `检查失败：${error}`, problem: true };
  let detail = '未发现其他代理软件占用网络';
  if (builtinOn) detail = '没有其他 VPN 或代理软件在抢网络';
  else if (s.online) detail = '正在用外部代理，点上方电源按钮可换成内置内核';
  return { title: '代理环境', detail, ok: '无冲突' };
}

/** 客户端更新的各个阶段，自上而下取第一个成立的。 */
const APP_VIEWS: Array<{ when: (u: UpgradeState, s: AgentState) => boolean; row: (u: UpgradeState, s: AgentState, target: string) => EnvRow }> = [
  {
    when: (u) => u.stage === 'restarting',
    row: (_u, _s, target) => ({ title: `正在安装客户端 ${target}`, detail: '安装完成后会重新打开灵域', busy: 'updating' }),
  },
  {
    when: (u) => !!u.active,
    row: (u, _s, target) => ({
      title: `${APP_STAGE_TEXT[u.stage || ''] || '正在准备'}客户端 ${target} · ${u.percent || 0}%`,
      detail: '',
      percent: Math.max(3, Math.min(100, u.percent || 0)),
      busy: 'updating',
      button: { label: '查看进度', action: 'openAppUpdate' },
    }),
  },
  {
    when: (u) => !!u.readyToInstall,
    row: (_u, _s, target) => ({
      title: `客户端 ${target} 已下载`,
      detail: '已通过校验，安装时会重启灵域',
      pending: true,
      button: { label: '确认安装', action: 'installApp', tone: 'ready' },
    }),
  },
  {
    when: (u, s) => s.updateSourceConfigured !== false && u.stage === 'error' && !!u.error,
    row: (u, _s, target) => ({
      title: `客户端 ${target} 更新失败`,
      detail: u.error || '',
      problem: true,
      pending: true,
      button: { label: '重试', action: 'downloadApp', tone: 'primary' },
    }),
  },
  {
    when: (_u, s) => s.updateSourceConfigured !== false && !!s.updateAvailable && !!s.latestVersion,
    row: (_u, s, target) => ({
      title: `灵域客户端 v${s.version} → ${target}`,
      detail: '下载后由你确认安装',
      pending: true,
      button: { label: '下载更新', action: 'downloadApp', tone: 'primary' },
    }),
  },
];

export function appRow(s: AgentState, error?: string): EnvRow {
  const u = s.upgrade || {};
  const target = u.targetVersion || s.latestVersion || '新版本';
  const view = APP_VIEWS.find((v) => v.when(u, s));
  if (view) return view.row(u, s, target);
  const title = `灵域客户端 ${s.version ? `v${s.version}` : ''}`.trim();
  if (s.updateSourceConfigured === false) return { title, detail: '未配置更新源' };
  if (error) return { title, detail: `检查失败：${error}`, problem: true };
  // 没有成功问过服务器就不能说“已是最新”。
  return { title, detail: checkedText(s.updateCheckedAt), ok: s.updateCheckedAt ? '已是最新' : undefined };
}

export function coreRow(s: AgentState, error?: string): EnvRow {
  const c = s.core || {};
  const u = c.update || {};
  if (!c.coreInstalled) {
    return c.downloading
      ? { title: '正在下载代理内核', detail: '下载并核对签名后自动启动', busy: 'updating' }
      : { title: '代理内核', detail: s.profiles?.localOnly || s.updateSourceConfigured === false ? '未安装，首次启动时使用安装包自带的内核' : '未安装，首次启动时自动下载' };
  }
  const title = `代理内核 ${u.version || ''}`.trim();
  if (u.busy === 'applying') return { title, detail: '正在更换内核…', busy: 'updating' };
  if (u.busy) return { title, detail: '正在检查并下载新版，不影响上网…', busy: 'checking' };
  // 只有新分流数据时不算内核可更新：数据在下面单独一行，点了就热更新，不用选时间。
  if (u.available) {
    const willSwap = !!(u.auto || u.scheduled);
    return {
      title: `${title} → ${u.available}`,
      detail: u.blocked || u.error || (willSwap ? '下次启动内核时自动换上，不影响现在上网' : '建议下次启动时更换，不影响现在上网'),
      problem: !!(u.blocked || u.error),
      pending: true,
      button: { label: u.scheduled && !u.auto ? '更改安排…' : '选择时间…', action: 'openCoreUpdate' },
    };
  }
  if (s.updateSourceConfigured === false) return { title, detail: '本机已安装' };
  const failure = error || u.error;
  if (failure || u.blocked) return { title, detail: failure ? `检查失败：${failure}` : u.blocked || '', problem: true };
  return { title, detail: checkedText(u.checkedAt), ok: u.checkedAt ? '已是最新' : undefined };
}

/** 分流数据一行的标题。GeoSite 和 GeoIP 分别标注版本。 */
const DATA_TITLE = '分流数据';

/** 本地日期 YYYY-MM-DD。只要日期：数据按天发布，精确到分钟反而像在说“刚刚检查过”。 */
function fmtDay(unixSec?: number): string {
  if (!unixSec) return '';
  const d = new Date(unixSec * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 两份数据的版本和最近一次本机更新时间，缺哪项就不写哪项。 */
function dataVersionText(d: CoreDataStatus): string {
  return [d.version && `GeoSite ${d.version}`, d.geoIPVersion && `GeoIP ${d.geoIPVersion}`, d.updatedAt && fmtDay(d.updatedAt)].filter(Boolean).join(' · ');
}

const DATA_CHECK_BUTTON = { label: '检查更新', action: 'checkDataUpdate' } as const;

// 代理内核和分流数据共用签名清单与检查锁。检查只准备文件，换上数据必须另点「立即更新」。
export function dataRow(s: AgentState, checkError?: string): EnvRow {
  const c = s.core || {};
  if (!c.coreInstalled) return { title: DATA_TITLE, detail: '随代理内核一起安装' };
  const u = c.update || {};
  const d = u.data || {};
  const detail = dataVersionText(d) || '版本未知';
  if (d.busy) return { title: DATA_TITLE, detail: '正在更新分流数据，不重启内核…', busy: 'updating' };
  if (u.busy) return { title: DATA_TITLE, detail: u.busy === 'checking' ? '正在检查分流数据…' : detail };
  if (d.ready) {
    return {
      title: DATA_TITLE,
      detail: d.error ? `更新失败：${d.error}` : '新数据已就绪，更新时不重启内核',
      pending: true,
      problem: !!d.error,
      button: { label: d.error ? '重试' : '立即更新', action: 'applyDataUpdate', tone: 'primary' },
    };
  }
  if (s.updateSourceConfigured === false) return { title: DATA_TITLE, detail };
  if (d.error) return { title: DATA_TITLE, detail: `更新失败：${d.error}`, problem: true, button: DATA_CHECK_BUTTON };
  if (u.checkedAt && !checkError && !u.error) return { title: DATA_TITLE, detail, ok: '与发布源一致' };
  return { title: DATA_TITLE, detail, button: DATA_CHECK_BUTTON };
}

export interface EnvBadge {
  label: string;
  tone: 'red' | 'amber' | 'blue' | 'green';
}

/** 标题旁的状态，按需要用户处理的紧急程度取一个：冲突 > 正在更新 > 正在检查 > 检查或更新失败 > 有更新 > 正常。 */
export function envBadge(conflicts: ProxyConflictReport | undefined, rows: EnvRow[]): EnvBadge {
  if (conflicts?.hasConflict) {
    const tone = conflicts.severity === 'err' ? 'red' : 'amber';
    const procs = conflicts.competingProcs?.length || 0;
    if (conflicts.sysProxyHijacked) return { label: '代理被篡改', tone };
    return { label: procs > 0 ? `${procs} 个冲突进程` : '需关注', tone };
  }
  if (rows.some((r) => r.busy === 'updating')) return { label: '正在更新', tone: 'blue' };
  if (rows.some((r) => r.busy === 'checking')) return { label: '正在检查', tone: 'blue' };
  if (rows.some((r) => r.problem)) return { label: '需关注', tone: 'amber' };
  const pending = rows.filter((r) => r.pending).length;
  return pending > 0 ? { label: `${pending} 项可更新`, tone: 'blue' } : { label: '一切正常', tone: 'green' };
}

/** 总览上只有一小块地方显示「环境与更新」，完整内容点开看。 */
export interface EnvTile {
  tone: EnvBadge['tone'];
  title: string;
  sub: string;
  /** 右侧按钮文字：有事要处理时是「处理」一类的词，平时是「检查」。 */
  action: string;
  /** true 表示点按钮打开详情；false 表示直接重新检查。 */
  opens: boolean;
}

/** 标题和副标题只写结论，数量和具体名称取最需要处理的那一项。 */
export function envTile(s: AgentState, errors: CheckErrors, checking: boolean): EnvTile {
  const conflicts = s.core?.conflicts;
  const app = appRow(s, errors.app);
  const core = coreRow(s, errors.core);
  const data = dataRow(s, errors.core);
  const env = envRow(s, errors.env);
  const badge = envBadge(conflicts, [env, app, core, data]);
  // 可更新的几项在方块上叫什么，顺序就是提示里的先后。
  const updates: Array<[EnvRow, string, string]> = [
    [app, '客户端', '灵域客户端'],
    [core, '内核', '代理内核'],
    [data, '分流数据', '分流数据'],
  ];
  if (conflicts?.hasConflict) {
    const first = conflicts.competingProcs?.[0]?.name;
    return { tone: badge.tone, title: badge.label, sub: first || '点开查看详情', action: '处理', opens: true };
  }
  if (s.core?.lastError) return { tone: 'red', title: '内核出错', sub: s.core.lastError, action: '查看', opens: true };
  const updating = updates.find(([r]) => r.busy === 'updating');
  if (updating) {
    const [row, , fullName] = updating;
    return {
      tone: 'blue',
      title: row.percent !== undefined ? `正在更新 ${row.percent}%` : '正在更新',
      sub: fullName,
      action: '查看',
      opens: true,
    };
  }
  if (checking || core.busy) return { tone: 'blue', title: '正在检查', sub: '不影响上网', action: '查看', opens: true };
  const bad = [app, core, data, env].find((r) => r.problem);
  if (bad) return { tone: 'amber', title: '需要看一下', sub: bad.title, action: '查看', opens: true };
  const pending = updates.filter(([r]) => r.pending);
  if (pending.length === 1 && app.button?.action === 'installApp') {
    return { tone: 'blue', title: '客户端待安装', sub: '已下载并校验', action: '查看', opens: true };
  }
  if (pending.length > 0) {
    const names = pending.map(([, name]) => name).join('、');
    return { tone: 'blue', title: '有新版本', sub: `${names}可更新`, action: '更新', opens: true };
  }
  if (s.updateSourceConfigured === false) {
    return { tone: 'green', title: '环境正常', sub: '未配置更新源', action: '查看', opens: true };
  }
  const known = !!(app.ok && (core.ok || !s.core?.coreInstalled));
  const sub = known ? '暂无可用更新' : app.ok ? '内核待检查' : '还没检查更新';
  return { tone: 'green', title: '环境正常', sub, action: '检查', opens: false };
}

export interface CheckSummary {
  errors: CheckErrors;
  message: string;
  failed: boolean;
}

/**
 * 同时检查几项，互不影响：一项失败时其余照常完成，提示里写明是哪一项、什么原因。
 * 每一项返回要告诉用户的发现（如“有 2 个冲突”），没有就返回空字符串。
 */
export async function runChecks(checks: Partial<Record<CheckItem, () => Promise<string>>>): Promise<CheckSummary> {
  const items = (Object.keys(CHECK_LABELS) as CheckItem[]).filter((k) => checks[k]);
  const results = await Promise.allSettled(items.map((k) => Promise.resolve().then(checks[k]!)));
  const errors: CheckErrors = {};
  const found: string[] = [];
  results.forEach((r, i) => {
    if (r.status === 'rejected') errors[items[i]] = r.reason instanceof Error ? r.reason.message : String(r.reason);
    else if (r.value) found.push(r.value);
  });
  const failures = items.filter((k) => errors[k]).map((k) => `${CHECK_LABELS[k]}检查失败（${errors[k]}）`);
  const rest = found.length ? found.join('，') : failures.length ? '其余正常' : '检查完成，一切正常';
  const onlyFailures = failures.length === items.length;
  return { errors, failed: failures.length > 0, message: [...failures, ...(onlyFailures ? [] : [rest])].join('；') };
}
