/**
 * 远程桌面会话质量回传。
 *
 * 浏览器的 getStats() 给的都是从连上起的累计值（解码帧数、冻结次数、NACK 数……）。这里每隔一个窗口取差值，
 * 作为一份报告经 sr-ctrl 发给被控端，被控端把它和自己的发送数据合成一行日志（见 agent/native_remote_quality.go）。
 * 只在查看端能看到的东西才需要回传：画面有没有冻结、帧在抖动缓冲里等了多久、解码花了多久、实际收到多少。
 *
 * 字段名必须和 Go 端 viewerQualityReport 的 json 标签一致。
 */

/** 浏览器 inbound-rtp（视频）里用到的累计值。拿不到的字段按 0 处理，旧浏览器只是少几项数据。 */
export interface InboundVideoTotals {
  framesDecoded: number;
  framesDropped: number;
  freezeCount: number;
  totalFreezesDuration: number; // 秒
  nackCount: number;
  pliCount: number;
  packetsReceived: number;
  packetsLost: number;
  totalDecodeTime: number; // 秒
  jitterBufferDelay: number; // 秒，所有帧在缓冲里等待时间之和
  jitterBufferEmittedCount: number;
  bytesReceived: number;
}

export interface QualityReport {
  windowMs: number;
  frames: number;
  dropped: number;
  freezes: number;
  freezeMs: number;
  nack: number;
  pli: number;
  packets: number;
  lost: number;
  decodeMs: number;
  bufferMs: number;
  rttMs: number;
  kbps: number;
}

/** 每 10 秒回传一次：被控端 30 秒写一行日志，一行里能合三份，又不至于让控制通道变忙。 */
export const QUALITY_WINDOW_MS = 10_000;

const ZERO: InboundVideoTotals = {
  framesDecoded: 0,
  framesDropped: 0,
  freezeCount: 0,
  totalFreezesDuration: 0,
  nackCount: 0,
  pliCount: 0,
  packetsReceived: 0,
  packetsLost: 0,
  totalDecodeTime: 0,
  jitterBufferDelay: 0,
  jitterBufferEmittedCount: 0,
  bytesReceived: 0,
};

/** 从一条 inbound-rtp 统计里取累计值；非数字一律当 0。 */
export function readInboundTotals(st: Record<string, unknown>): InboundVideoTotals {
  const out = { ...ZERO };
  for (const k of Object.keys(ZERO) as Array<keyof InboundVideoTotals>) {
    const v = Number(st[k]);
    out[k] = Number.isFinite(v) && v > 0 ? v : 0;
  }
  return out;
}

/**
 * 按窗口取差值。累计值变小（重新协商、换了视频流）时从新值重新起算，这一个窗口不出报告，免得出现负数。
 * rtt 取窗口内见到的最大值：卡的那一下才是要找的。
 */
export class QualityWindow {
  private base: InboundVideoTotals | null = null;
  private startedAt = 0;
  private rttMax = 0;

  constructor(private readonly windowMs = QUALITY_WINDOW_MS) {}

  /** 喂一次统计；窗口满了返回报告，否则返回 null。 */
  add(totals: InboundVideoTotals, rttMs: number, now: number): QualityReport | null {
    if (!this.base || totals.framesDecoded < this.base.framesDecoded || totals.packetsReceived < this.base.packetsReceived) {
      this.restart(totals, now);
      this.rttMax = Math.max(0, rttMs); // 重新起算的这一刻也算进新窗口
      return null;
    }
    if (rttMs > this.rttMax) this.rttMax = rttMs;
    const elapsed = now - this.startedAt;
    if (elapsed < this.windowMs) return null;

    const b = this.base;
    const d = (k: keyof InboundVideoTotals) => Math.max(0, totals[k] - b[k]);
    const frames = d('framesDecoded');
    const emitted = d('jitterBufferEmittedCount');
    const report: QualityReport = {
      windowMs: Math.round(elapsed),
      frames,
      dropped: d('framesDropped'),
      freezes: d('freezeCount'),
      freezeMs: round1(d('totalFreezesDuration') * 1000),
      nack: d('nackCount'),
      pli: d('pliCount'),
      packets: d('packetsReceived'),
      lost: d('packetsLost'),
      decodeMs: frames > 0 ? round1((d('totalDecodeTime') / frames) * 1000) : 0,
      bufferMs: emitted > 0 ? round1((d('jitterBufferDelay') / emitted) * 1000) : 0,
      rttMs: Math.round(this.rttMax),
      kbps: Math.round((d('bytesReceived') * 8) / elapsed),
    };
    this.restart(totals, now);
    return report;
  }

  /** 视频流断开时调用，下次从头起算。 */
  reset(): void {
    this.base = null;
    this.rttMax = 0;
  }

  private restart(totals: InboundVideoTotals, now: number): void {
    this.base = totals;
    this.startedAt = now;
    this.rttMax = 0;
  }
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}
