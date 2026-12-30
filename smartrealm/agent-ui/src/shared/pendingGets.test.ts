import { describe, expect, it } from 'vitest';
import { getMark, getsStartedSince, remainingHold, trackGet } from './pendingGets';

describe('remainingHold', () => {
  it('骨架没出现过就不多等', () => expect(remainingHold(60)).toBe(0));
  it('骨架刚出现要停够时间', () => expect(remainingHold(130)).toBe(250));
  it('已经停够了就不再等', () => expect(remainingHold(600)).toBe(0));
});

describe('getsStartedSince', () => {
  it('只算标记之后发出、还没结束的请求', async () => {
    let done: () => void = () => {};
    const gate = new Promise<void>((r) => (done = r));
    const before = trackGet(gate);
    const mark = getMark();
    const after = trackGet(gate);
    expect(getsStartedSince(mark)).toHaveLength(1);
    done();
    await Promise.all([before, after]);
    expect(getsStartedSince(0)).toHaveLength(0);
  });

  it('请求失败也会移除，不会让页面一直等', async () => {
    await expect(trackGet(Promise.reject(new Error('断线')))).rejects.toThrow('断线');
    expect(getsStartedSince(0)).toHaveLength(0);
  });
});
