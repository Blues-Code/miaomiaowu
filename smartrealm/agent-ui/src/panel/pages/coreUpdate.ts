import type { CoreEngineStatus } from '../../shared/types';
import { fmtAgo } from '../../shared/format';

export interface CoreUpdateView {
  text: string;
  problem?: string;
  /** 绿色标签上的字，表示有东西等着更换。 */
  badge?: string;
  button: 'check' | 'choose' | 'busy';
}

/** 等待更换的内容叫什么：新内核带版本号，也可能只有分流数据。 */
export function coreUpdateName(core: CoreEngineStatus): string {
  const u = core.update || {};
  return u.available ? `内核 ${u.available}` : u.dataOnly ? '分流数据' : '';
}

/** 设置页“内核版本”一行的内容；内核还没安装时不显示。 */
export function coreUpdateView(core: CoreEngineStatus): CoreUpdateView | null {
  if (!core.coreInstalled) return null;
  const u = core.update || {};
  const current = u.version ? `当前 ${u.version}` : '当前版本未知';
  const problem = u.blocked || u.error || undefined;
  if (u.busy === 'applying') return { text: `${current} · 正在更换内核…`, button: 'busy' };
  if (u.busy) return { text: `${current} · 正在检查并下载新版，不影响上网…`, button: 'busy' };
  if (u.available || u.dataOnly) {
    let when = '等你选择什么时候更新，现在的网络不受影响';
    if (u.blocked) when = '暂时不能更换';
    else if (u.auto || u.scheduled) when = '下次启动内核时自动换上，现在的网络不受影响';
    return {
      text: `${current} · ${when}`,
      problem,
      badge: u.available ? `新版 ${u.available}` : '新分流数据',
      button: 'choose',
    };
  }
  const checked = u.checkedAt && !u.error ? ` · 已是最新（${fmtAgo(u.checkedAt)}检查）` : '';
  return { text: `${current}${checked}`, problem, button: 'check' };
}
