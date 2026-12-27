import { describe, it, expect } from 'vitest';
import { splitAnnexBNALUs, annexBToAVCC } from './avcc';
import { escHtml, fmtBytes, fmtRate, fmtElapsed, compareSemver } from '../shared/format';

describe('H.264 Annex-B to AVCC', () => {
  it('extracts SPS/PPS into avcC and prefixes IDR NALU with 4-byte length', () => {
    const sps = new Uint8Array([0x67, 0x64, 0x00, 0x28, 0xac, 0xd9]);
    const pps = new Uint8Array([0x68, 0xee, 0x3c, 0x80]);
    const idr = new Uint8Array([0x65, 0x88, 0x84, 0x00, 0x11]);
    const annexB = new Uint8Array([
      0, 0, 0, 1, ...sps,
      0, 0, 0, 1, ...pps,
      0, 0, 1, ...idr,
    ]);

    const nalus = splitAnnexBNALUs(annexB);
    expect(nalus).toHaveLength(3);

    const { avccData, avcC, codecStr } = annexBToAVCC(annexB);
    expect(codecStr).toBe('avc1.640028');
    expect(avcC).not.toBeNull();
    expect(avcC![0]).toBe(1);
    expect(avcC!.length).toBe(11 + sps.length + pps.length);
    expect(avccData.length).toBe(4 + idr.length);
    expect(avccData[3]).toBe(idr.length);
    expect(avccData[4]).toBe(0x65);
  });

  it('handles P-frame without SPS/PPS', () => {
    const pFrame = new Uint8Array([0, 0, 0, 1, 0x41, 0x9a, 0x02]);
    const { avccData, avcC, codecStr } = annexBToAVCC(pFrame);
    expect(avcC).toBeNull();
    expect(codecStr).toBe('');
    expect(avccData.length).toBe(7);
    expect(avccData[3]).toBe(3);
  });
});

describe('shared format helpers', () => {
  it('escapes HTML entities safely', () => {
    expect(escHtml('<script>"a&b\'</script>')).toBe('&lt;script&gt;&quot;a&amp;b&#39;&lt;/script&gt;');
  });

  it('formats bytes, rates, and elapsed duration', () => {
    expect(fmtBytes(0)).toBe('0 B');
    expect(fmtBytes(1536)).toBe('1.5 KB');
    expect(fmtRate(2048)).toBe('2.0 KB/s');
    expect(fmtElapsed(3661000)).toBe('01:01:01');
    expect(compareSemver('v2.3.1', 'v2.3.0')).toBe(1);
    expect(compareSemver('v2.2.8', 'v2.3.0')).toBe(-1);
    expect(compareSemver('2.3.1', 'v2.3.1')).toBe(0);
  });
});
