/** 还没结束的读取请求，按发出顺序编号。切换页面时靠它知道新页面在等哪些数据。 */
const pending = new Map<number, Promise<unknown>>();
let seq = 0;

export const getMark = () => seq;

export function getsStartedSince(mark: number): Promise<unknown>[] {
  return [...pending].filter(([n]) => n > mark).map(([, p]) => p);
}

export function trackGet<T>(req: Promise<T>): Promise<T> {
  const n = ++seq;
  const tracked = req.finally(() => pending.delete(n));
  pending.set(n, tracked);
  return tracked;
}

/** 等数据超过这么久才显示骨架；数据来得快就不显示，免得闪一下。和 motion.css 里骨架的延迟一致。 */
const SKELETON_AFTER_MS = 120;
/** 骨架一旦出现，至少停留这么久。 */
const SKELETON_MIN_MS = 260;

/** 骨架出现过就要停够时间，没出现过可以马上放出页面。返回还要等多久。 */
export function remainingHold(elapsed: number): number {
  return elapsed < SKELETON_AFTER_MS ? 0 : Math.max(0, SKELETON_AFTER_MS + SKELETON_MIN_MS - elapsed);
}
