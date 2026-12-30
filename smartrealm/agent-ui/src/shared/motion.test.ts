import { describe, expect, it, vi } from 'vitest';

vi.mock('./motion.css', () => ({}));
import { pressScale } from './motion';

describe('pressScale', () => {
  it('大小按钮按下时缩进的像素差不多，且不会缩得太夸张', () => {
    expect(pressScale(0)).toBe(1);
    expect(pressScale(28)).toBe(0.92);
    expect(300 * (1 - pressScale(300))).toBeCloseTo(6);
    expect(1000 * (1 - pressScale(1000))).toBeCloseTo(6);
  });
});
