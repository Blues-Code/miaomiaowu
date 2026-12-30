import type { CoreEngineStatus } from '../../shared/types';
import { fmtAgo } from '../../shared/format';

export interface CoreUpdateView {
  text: string;
  problem?: string;
  newVersion?: string;
  button: 'check' | 'apply' | 'busy';
}

/** 设置页“内核版本”一行的内容；内核还没安装时不显示。 */
export function coreUpdateView(core: CoreEngineStatus): CoreUpdateView | null {
  if (!core.coreInstalled) return null;
  const u = core.update || {};
  const current = u.version ? `当前 ${u.version}` : '当前版本未知';
  const problem = u.blocked || u.error || undefined;
  if (u.busy === 'applying') return { text: `${current} · 正在更换内核…`, button: 'busy' };
  if (u.busy) return { text: `${current} · 正在检查并下载新版…`, button: 'busy' };
  if (u.available) {
    const canApply = !!core.coreRunning && !u.blocked;
    return {
      text: canApply
        ? `${current} · 新版已下载并核对签名，下次启动内核时自动换上，也可以现在更新`
        : `${current} · 新版已下载并核对签名，${u.blocked ? '暂时不能更换' : '下次启动内核时自动换上'}`,
      problem,
      newVersion: u.available,
      button: canApply ? 'apply' : 'check',
    };
  }
  const checked = u.checkedAt && !u.error ? ` · 已是最新（${fmtAgo(u.checkedAt)}检查）` : '';
  return { text: `${current}${checked}`, problem, button: 'check' };
}
