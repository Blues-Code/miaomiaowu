import { describe, expect, it } from 'vitest';
import { QualityWindow, readInboundTotals, type InboundVideoTotals } from './quality';

const totals = (over: Partial<InboundVideoTotals>): InboundVideoTotals => ({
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
  ...over,
});

describe('会话质量回传', () => {
  it('读统计时非数字和缺失字段当 0', () => {
    const t = readInboundTotals({ framesDecoded: 10, freezeCount: 'x', nackCount: -3, pliCount: undefined, bytesReceived: 1e6 });
    expect(t).toMatchObject({ framesDecoded: 10, freezeCount: 0, nackCount: 0, pliCount: 0, bytesReceived: 1e6 });
  });

  it('窗口满了才出报告，内容是这一窗口的差值', () => {
    const w = new QualityWindow(10_000);
    expect(w.add(totals({ framesDecoded: 100, packetsReceived: 1000, bytesReceived: 1_000_000 }), 20, 0)).toBeNull();
    expect(w.add(totals({ framesDecoded: 200, packetsReceived: 2000 }), 90, 5_000)).toBeNull();
    const r = w.add(
      totals({
        framesDecoded: 400,
        framesDropped: 3,
        freezeCount: 2,
        totalFreezesDuration: 0.65,
        nackCount: 12,
        pliCount: 1,
        packetsReceived: 10_000,
        packetsLost: 50,
        totalDecodeTime: 0.9,
        jitterBufferDelay: 24,
        jitterBufferEmittedCount: 300,
        bytesReceived: 8_500_000,
      }),
      40,
      10_000,
    );
    expect(r).toEqual({
      windowMs: 10_000,
      frames: 300,
      dropped: 3,
      freezes: 2,
      freezeMs: 650,
      nack: 12,
      pli: 1,
      packets: 9000,
      lost: 50,
      decodeMs: 3,
      bufferMs: 80,
      rttMs: 90, // 窗口里最差的那一下
      kbps: 6000,
    });
  });

  it('累计值变小（重新协商）时重新起算，不出负数', () => {
    const w = new QualityWindow(10_000);
    w.add(totals({ framesDecoded: 1000, packetsReceived: 5000 }), 10, 0);
    expect(w.add(totals({ framesDecoded: 5, packetsReceived: 20 }), 10, 12_000)).toBeNull();
    const r = w.add(totals({ framesDecoded: 305, packetsReceived: 3020 }), 10, 22_000);
    expect(r).toMatchObject({ frames: 300, packets: 3000, windowMs: 10_000 });
  });

  it('重新起算那一刻的往返时延计入新窗口', () => {
    const w = new QualityWindow(10_000);
    w.add(totals({ framesDecoded: 1 }), 10, 0);
    w.add(totals({ framesDecoded: 0 }), 250, 1_000); // 累计值变小，重新起算
    expect(w.add(totals({ framesDecoded: 30 }), 20, 11_000)).toMatchObject({ rttMs: 250 });
  });

  it('断开后从头起算', () => {
    const w = new QualityWindow(10_000);
    w.add(totals({ framesDecoded: 10 }), 10, 0);
    w.reset();
    expect(w.add(totals({ framesDecoded: 20 }), 10, 20_000)).toBeNull();
  });
});
