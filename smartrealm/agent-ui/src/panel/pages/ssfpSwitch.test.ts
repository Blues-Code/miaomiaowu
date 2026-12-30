import { describe, expect, it } from 'vitest';
import { ssfpSwitch } from './ssfpSwitch';

const view = (c: Parameters<typeof ssfpSwitch>[0], pending: boolean | null = null) => ssfpSwitch(c, pending, 'Windows 画像');

describe('抗指纹开关', () => {
  it('订阅里没有通道时仍可点，并说明点了会先同步', () => {
    const s = view({ coreRunning: true });
    expect(s).toMatchObject({ on: false, disabled: false });
    expect(s.tip).toContain('同步最新订阅');
  });

  it('代理没开时不能点，并说明原因', () => {
    const s = view({ mode: 'stopped', ssfpAvailable: true });
    expect(s.disabled).toBe(true);
    expect(s.tip).toContain('没有开启');
  });

  it('点下后立刻显示目标状态，出结果前不能再点', () => {
    expect(view({ coreRunning: true }, true)).toEqual({ on: true, disabled: true, tip: '正在同步最新订阅，完成后自动开启' });
    expect(view({ coreRunning: true, ssfpAvailable: true, ssfpEnabled: true }, false)).toMatchObject({ on: false, tip: '正在关闭…' });
  });

  it('正常开和关', () => {
    expect(view({ coreRunning: true, ssfpAvailable: true, ssfpEnabled: true }).tip).toContain('已开启 Windows 画像');
    expect(view({ coreRunning: true, ssfpAvailable: true })).toMatchObject({ on: false, disabled: false, tip: '开启后，对外连接的特征与本机系统一致' });
  });
});
