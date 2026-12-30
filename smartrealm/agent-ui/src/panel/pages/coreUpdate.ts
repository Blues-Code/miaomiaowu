import type { CoreEngineStatus } from '../../shared/types';

/** 等待更换的内容叫什么：新内核带版本号，也可能只有分流数据。 */
export function coreUpdateName(core: CoreEngineStatus): string {
  const u = core.update || {};
  return u.available ? `内核 ${u.available}` : u.dataOnly ? '分流数据' : '';
}
