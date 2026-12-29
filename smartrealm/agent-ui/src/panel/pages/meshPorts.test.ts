import { describe, expect, it } from 'vitest';
import { isShareablePort } from './meshPorts';

describe('isShareablePort', () => {
  it('允许显式共享 SSH/HTTP/HTTPS 与 1024 以上端口', () => {
    for (const p of [22, 80, 443, 1024, 3000, 65535]) expect(isShareablePort(p)).toBe(true);
  });
  it('拒绝其他系统端口与无效端口', () => {
    for (const p of [0, -1, 21, 445, 1023, 65536, Number.NaN, 80.5]) expect(isShareablePort(p)).toBe(false);
  });
});
