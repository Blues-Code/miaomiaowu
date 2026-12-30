// 远程桌面断线后自动重连的节奏。
// 画面页自己会先尝试接回原来的会话；接不回（对方重启后旧凭证作废）时，由外层重新申请一次会话。

/** 刚断线时先让画面页自己恢复，过了这段时间外层再重新申请会话 */
export const RECONNECT_GRACE_MS = 15_000;
/** 重新申请成功后，等画面出来的时间 */
export const RECONNECT_VIDEO_MS = 20_000;
/** 超过这么久还没恢复，就告诉用户连不上了 */
export const RECONNECT_GIVE_UP_MS = 180_000;

const RETRY_DELAYS_MS = [3_000, 5_000, 10_000, 20_000, 30_000];

/** 第 attempt 次（从 0 数）失败后隔多久再试；null 表示时间太久，不再自动重试 */
export function reconnectDelay(attempt: number, waitedMs: number): number | null {
  if (waitedMs >= RECONNECT_GIVE_UP_MS) return null;
  return RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
}

/** 只有对方明确要求验证码、或主动拒绝时，重试才没有意义 */
export function isFinalReconnectError(msg: string): boolean {
  return ['验证码', '密码', '锁定'].some((k) => msg.includes(k));
}
