import { expect, it } from 'vitest';
import { coreUpdateName } from './coreUpdate';

it('内核弹窗里等待更换的内容名称', () => {
  expect(coreUpdateName({ update: { version: 'v1', available: 'v2' } })).toBe('内核 v2');
  // 只有新分流数据时不进这个弹窗：数据在单独一行里直接热更新，内核不重启。
  expect(coreUpdateName({ update: { version: 'v1', data: { ready: true } } })).toBe('');
  expect(coreUpdateName({ update: { version: 'v1' } })).toBe('');
});
