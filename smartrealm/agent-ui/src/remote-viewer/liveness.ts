// 判断和被控端的连接是不是已经死了。
// 对方突然重启、断网时，WebSocket 往往不会马上报断开，页面会以为还连着、一直黑屏，
// 所以要靠「多久没收到对方任何消息」来判断。

/** 多久检查一次，同时也是发送心跳的间隔 */
export const LINK_CHECK_MS = 2000;
/** 连续这么久没有任何回应，就认为连接已经断了 */
export const LINK_DEAD_MS = 8000;
/** 一直停在「连接中」的上限，比本机中转的拨号超时（10 秒）略长 */
export const LINK_CONNECT_MS = 12000;

export class LinkWatch {
  private heardAt = 0;
  private checkedAt = 0;

  /** 连接刚建立，重新开始计时 */
  start(now: number) {
    this.heardAt = now;
    this.checkedAt = now;
  }

  /** 收到对方的任何消息都算活着 */
  heard(now: number) {
    this.heardAt = now;
  }

  /** 定时检查，返回 true 表示连接已死 */
  check(now: number): boolean {
    // 电脑睡眠或窗口在后台时定时器会停很久，这段时间收不到消息不能怪对方，重新计时
    const paused = now - this.checkedAt > LINK_CHECK_MS * 3;
    this.checkedAt = now;
    if (paused) this.heardAt = now;
    return now - this.heardAt >= LINK_DEAD_MS;
  }
}
