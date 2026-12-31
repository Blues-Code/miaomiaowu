import { describe, expect, it, vi } from 'vitest';

vi.mock('./motion.css', () => ({}));
import { pressScale, springFrames, SWITCH_MS } from './motion';

describe('pressScale', () => {
  it('大小按钮按下时缩进的像素差不多，且不会缩得太夸张', () => {
    expect(pressScale(0)).toBe(1);
    expect(pressScale(28)).toBe(0.92);
    expect(300 * (1 - pressScale(300))).toBeCloseTo(6);
    expect(1000 * (1 - pressScale(1000))).toBeCloseTo(6);
  });
});

describe('开关弹簧', () => {
  it.each([12, 18])('行程 %dpx：双向拉伸、越过终点后回正', distance => {
    const on = springFrames(true, distance);
    const off = springFrames(false, distance);
    const x = (frame: Keyframe) => parseFloat(String(frame.transform).split('(')[1]);
    expect(SWITCH_MS).toBe(390);
    expect(on.map(x)).toHaveLength(6);
    on.forEach((frame, index) => expect(x(frame) + x(off[index])).toBeCloseTo(distance));
    expect(x(on[0])).toBe(0);
    expect(on[2].transform).toContain('scale(1.29, 0.9)');
    expect(x(on[3])).toBeGreaterThan(distance);
    expect(x(on[4])).toBeLessThan(distance);
    expect(x(on[5])).toBe(distance);
    expect(x(off[5])).toBe(0);
  });
  it('连续反向从中途画面开始', () => {
    const current = 'matrix(1.2, 0, 0, .9, 7, 0)';
    expect(springFrames(false, 18, current)[0].transform).toBe(current);
  });
});
