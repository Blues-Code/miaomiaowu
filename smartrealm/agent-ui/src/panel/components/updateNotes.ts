import { compareSemver } from '../../shared/format';
import type { ReleaseNoteEntry } from '../../shared/types';

/**
 * 更新弹窗要展示的说明：比当前版本新、又不超过目标版本的全部条目。
 * 取不到就返回空。以前会退回列表里的第一条，那通常是当前版本自己的说明，看起来像是新版内容。
 */
export function pendingReleaseNotes(releases: ReleaseNoteEntry[], current: string, target: string): ReleaseNoteEntry[] {
  return releases.filter(
    (r) => (!current || compareSemver(r.version, current) > 0) && (!target || compareSemver(r.version, target) <= 0),
  );
}
