import { expect, it } from 'vitest';
import { coreUpdateName } from './coreUpdate';

it('内核弹窗里等待更换的内容名称', () => {
  expect(coreUpdateName({ update: { version: 'v1', available: 'v2' } })).toBe('内核 v2');
  expect(coreUpdateName({ update: { version: 'v1', dataOnly: true } })).toBe('分流数据');
  expect(coreUpdateName({ update: { version: 'v1' } })).toBe('');
});
