import type { CoreEngineStatus } from '../../shared/types';

export interface SsfpSwitch {
  on: boolean;
  /** 点了也没用时才禁用；订阅旧了不算，点一下会先同步再打开。 */
  disabled: boolean;
  /** 悬停说明：现在是什么状态，点不了时说清为什么。 */
  tip: string;
}

type Core = Pick<CoreEngineStatus, 'coreRunning' | 'mode' | 'ssfpAvailable' | 'ssfpEnabled'>;

/** 「抗指纹」开关的状态。pending 是刚点下、还没有结果的目标状态。 */
export function ssfpSwitch(c: Core, pending: boolean | null, label: string): SsfpSwitch {
  const running = !!(c.coreRunning || c.mode === 'builtin');
  const on = pending ?? !!(c.ssfpEnabled && c.ssfpAvailable);
  // 从上往下，第一条符合的就是当前情况
  const cases: Array<[boolean, string]> = [
    [pending === true && !c.ssfpAvailable, '正在同步最新订阅，完成后自动开启'],
    [pending !== null, pending ? '正在开启…' : '正在关闭…'],
    [!running, '内置代理没有开启，先到「总览」打开代理再用抗指纹'],
    [on, `已开启 ${label}，对外连接的特征与本机系统一致`],
    [!c.ssfpAvailable, '本机订阅里还没有抗指纹通道，点一下会先同步最新订阅，再自动开启'],
  ];
  return {
    on,
    disabled: !running || pending !== null,
    tip: cases.find(([hit]) => hit)?.[1] ?? '开启后，对外连接的特征与本机系统一致',
  };
}
