import { describe, it, expect } from 'vitest';
import { formatDeviceCode, parseRemoteInvite } from './invite';

describe('remote invite parser', () => {
  it('formats 8-char hex device codes with a space', () => {
    expect(formatDeviceCode('73be85c4')).toBe('73BE 85C4');
    expect(formatDeviceCode('73BE-85C4')).toBe('73BE 85C4');
  });

  it('parses structured Chinese invite text', () => {
    const parsed = parseRemoteInvite('设备 ID：73BE 85C4\n临时验证码：AB12CD');
    expect(parsed).toEqual({ device: '73BE 85C4', code: 'AB12CD', isInvite: true });
  });

  it('parses direct URL invites', () => {
    const parsed = parseRemoteInvite('http://100.64.0.5:7444/t/XYZ987');
    expect(parsed).toEqual({ device: '100.64.0.5', code: 'XYZ987', isInvite: true });
  });

  it('parses compact pair invites', () => {
    expect(parseRemoteInvite('e940a61b G38ZZD')).toEqual({
      device: 'E940 A61B',
      code: 'G38ZZD',
      isInvite: true,
    });
    expect(parseRemoteInvite('100.64.0.6 PASS12')).toEqual({
      device: '100.64.0.6',
      code: 'PASS12',
      isInvite: true,
    });
  });
});
