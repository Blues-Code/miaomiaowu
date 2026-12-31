import { describe, it, expect } from 'vitest';
import { sameRemoteDevice, formatDeviceCode, isSelfRemoteTarget, parseRemoteInvite, remoteTargetFromInput } from './invite';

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

const state = {
  remote: { deviceId: 'e940a61b11223344', deviceCode: 'E940 A61B' },
  mesh: { selfIP: '100.64.0.3' },
};

describe('远程设备识别', () => {
  it.each([
    'e940 a61b', 'E940-A61B', 'E940\u00a0A61B', 'E940A61B11223344', 'E940A61B-1122-3344',
    '设备 ID：E940 A61B\n临时验证码：ABC234', 'E940-A61B ABC234',
    '100.64.0.3', '100.64.0.3 ABC234', 'http://100.64.0.3:7444/t/ABC234',
    'https://100.64.0.3:7444/', 'http://127.0.0.1:7444/t/ABC234', 'http://[::1]:7444',
  ])('识别本机输入 %s', (text) => {
    const dev = parseRemoteInvite(text)?.device || text;
    expect(isSelfRemoteTarget(state, remoteTargetFromInput(dev))).toBe(true);
  });

  it('同账号列表同时检查标记、设备标识和专网地址，忽略名称与旧版缓存的本机转发链接', () => {
    expect(isSelfRemoteTarget(state, { self: true })).toBe(true);
    expect(isSelfRemoteTarget(state, { self: false, deviceId: state.remote.deviceId })).toBe(true);
    expect(isSelfRemoteTarget(state, { deviceId: '11112222', ip: state.mesh.selfIP })).toBe(true);
    expect(isSelfRemoteTarget(state, { deviceId: '11112222', name: 'E940 A61B', ip: '100.64.0.30',
      remoteUrl: 'http://127.0.0.1:7444' })).toBe(false);
    expect(isSelfRemoteTarget(state, { deviceId: 'e940a61b55667788', ip: '100.64.0.8' })).toBe(false);
    expect(isSelfRemoteTarget({ mesh: { selfIP: '' } }, { deviceId: '11112222' })).toBe(false);
    expect(isSelfRemoteTarget(null, {})).toBe(false);
  });
});

it('同名或旧 IP 相同的不同设备不复用会话', () => {
  const session = { deviceId: 'AA11BB22', ip: '100.64.0.1', name: 'Windows' };
  expect(sameRemoteDevice(session, 'CC33DD44', session.ip)).toBe(false);
  expect(sameRemoteDevice(session, 'aa11 bb22', '100.64.0.2')).toBe(true);
  expect(sameRemoteDevice(session, '', session.ip)).toBe(true);
  expect(sameRemoteDevice(session, '', '')).toBe(false);
});
