import { expect, it } from 'vitest';
import type { ReleaseNoteEntry } from '../../shared/types';
import { pendingReleaseNotes } from './updateNotes';

const list = ['v2.7.3', 'v2.7.2', 'v2.7.1', 'v2.7.0'].map((version) => ({ version, items: [] }) as unknown as ReleaseNoteEntry);
const versions = (current: string, target: string, from = list) => pendingReleaseNotes(from, current, target).map((r) => r.version);

it('列出跨过的每个版本，不含当前版本，也不含目标之后的版本', () => {
  expect(versions('v2.7.0', 'v2.7.2')).toEqual(['v2.7.2', 'v2.7.1']);
});

it('新版说明还没取到时返回空，不拿当前版本的说明充数', () => {
  expect(versions('v2.7.1', 'v2.7.2', list.slice(2))).toEqual([]);
});
