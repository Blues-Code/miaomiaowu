import { describe, expect, it } from 'vitest';
import { LINK_CHECK_MS, LINK_DEAD_MS, LinkWatch } from './liveness';

/** 每隔 step 毫秒检查一次，返回第一次判定断线的时间，没有则返回 -1 */
function firstDead(w: LinkWatch, from: number, to: number, step = LINK_CHECK_MS): number {
  for (let t = from + step; t <= to; t += step) if (w.check(t)) return t;
  return -1;
}

describe('远程连接存活判断', () => {
  it('对方没有任何回应，8 秒判定断线', () => {
    const w = new LinkWatch();
    w.start(1000);
    expect(firstDead(w, 1000, 60000)).toBe(1000 + LINK_DEAD_MS);
  });

  it('只要还有消息就不算断', () => {
    const w = new LinkWatch();
    w.start(0);
    for (let t = LINK_CHECK_MS; t < 60000; t += LINK_CHECK_MS) {
      w.heard(t - 500);
      expect(w.check(t)).toBe(false);
    }
  });

  it('电脑睡眠醒来先重新计时，之后仍无回应才算断', () => {
    const w = new LinkWatch();
    w.start(0);
    expect(w.check(600000)).toBe(false);
    expect(firstDead(w, 600000, 700000)).toBe(600000 + LINK_DEAD_MS);
  });
});
