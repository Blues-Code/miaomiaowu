import type { CoreEngineStatus } from '../../shared/types';

/**
 * 等待更换的内核叫什么，没有新内核时为空。
 * 分流数据不算在这里：它在「检查更新」里单独一行，换上时不重启内核，不需要走这个选时间的弹窗。
 */
export function coreUpdateName(core: CoreEngineStatus): string {
  const u = core.update || {};
  return u.available ? `内核 ${u.available}` : '';
}
