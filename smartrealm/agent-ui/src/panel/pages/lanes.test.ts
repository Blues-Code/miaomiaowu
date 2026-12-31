import { describe, expect, it } from 'vitest';
import type { AgentState } from '../../shared/types';
import { laneViews, laneWidth, toneOfTrack } from './lanes';

const smart: AgentState = {
  online: true, exitIP: '192.0.2.10', delayMs: 259, fastNode: 'Hop · 示例节点', fastRoutes: [{ name: '示例节点', delayMs: 86 }] as AgentState['fastRoutes'],
  core: { coreRunning: true, mode: 'builtin', splitMode: 'smart', fastAvailable: true },
};

describe('按实时吞吐量绘制线路', () => {
  const width = (down: number, up = 0) => laneWidth({ down, up, connections: 100 });
  it('未采样、空闲、大流量有不同宽度，按上下行合计映射并封顶', () => {
    expect(laneWidth()).toBeLessThan(width(0));
    const steps = [0, 10240, 512000, 5 * 1024 ** 2, 50 * 1024 ** 2].map((n) => width(n));
    steps.slice(1).forEach((n, i) => expect(n).toBeGreaterThan(steps[i]));
    expect(width(2 ** 30)).toBe(54);
    expect(width(8192, 8192)).toBe(width(16384));
  });
  it('长连接和累计字节不能冒充实时流量，熔断、停用时丢弃残留速率', () => {
    const guard = { down: 0, up: 0, connections: 300 };
    const fast = { down: 1e6, up: 0, connections: 1 };
    const direct = { down: 0, up: 2000, connections: 7 };
    const snap = { profile: 'smartrealm', builtin: true, showSources: true, lanes: { guard, fast, direct } };
    const v = laneViews(smart, snap);
    expect(v[0].width).toBeLessThan(v[1].width);
    expect(v[2].value).toBe(7);
    expect(laneViews(smart)[0].traffic).toBeUndefined();
    const stopped = laneViews({ ...smart, core: { ...smart.core, exitGuardBlocked: true, splitMode: 'global' } }, snap);
    expect(stopped.slice(0, 2).every((l) => l.traffic === undefined)).toBe(true);
  });
});

describe('laneViews', () => {
  it('智能分流：三条线都在用，数字取各自的真实来源', () => {
    const v = laneViews(smart, { profile: 'smartrealm', builtin: true, showSources: true, lanes: { direct: { connections: 3, down: 0, up: 0 } } });
    expect(v.map((l) => [l.id, l.status, l.name, l.value])).toEqual([
      ['guard', 'flow', '192.0.2.10', 259],
      ['fast', 'flow', '示例节点', 86],
      ['direct', 'flow', '本地网络', 3],
    ]);
  });
  it('读不到实时采样时，直连不显示编造的 0', () => {
    expect(laneViews(smart, null)[2].value).toBeNull();
  });
  it('暂停来源监控后只保留实时速率与连接总数', () => {
    const direct = { up: 0, down: 1024, connections: 2 };
    const v = laneViews(smart, { profile: 'smartrealm', builtin: true, showSources: false, lanes: { direct } });
    expect(v[2]).toMatchObject({ traffic: direct, value: 2 });
  });
  it('全局家宽：极速线路待机，家宽说明变成全部国外网站', () => {
    const v = laneViews({ ...smart, core: { ...smart.core, splitMode: 'global' } }, null);
    expect(v[1]).toMatchObject({ status: 'idle', value: null, width: 2 });
    expect(v[0].scope).toBe('全部国外网站');
  });
  it('熔断只影响固定家宽', () => {
    const v = laneViews({ ...smart, core: { ...smart.core, exitGuardBlocked: true } }, null);
    expect(v.map((l) => l.status)).toEqual(['blocked', 'flow', 'flow']);
    expect(v[0].value).toBeNull();
  });
  it('没开代理时全部关闭', () => {
    expect(laneViews({ online: false, core: {} }, null).map((l) => l.status)).toEqual(['off', 'off', 'off']);
  });
  it('离线的外部订阅也不显示固定家宽或假连接', () => {
    const profiles = { activeKind: 'custom', localOnly: true, activeName: '本机线路' } as AgentState['profiles'];
    const lanes = laneViews({ online: false, profiles }, null);
    expect(lanes.map((l) => l.title)).toEqual(['外部订阅', '直连']);
    expect(lanes[0]).toMatchObject({ name: '未开启', status: 'off', scope: '本机线路' });
  });
  it('外部订阅和外部代理只有两条，不冒充家宽和极速', () => {
    const custom = laneViews({ ...smart, node: 'N1', profiles: { activeKind: 'custom', activeName: '我的订阅' } as AgentState['profiles'] }, null);
    expect(custom.map((l) => l.title)).toEqual(['外部订阅', '直连']);
    const ext = laneViews({ online: true, node: 'N2', delayMs: 50, core: { mode: 'external' } }, null);
    expect(ext.map((l) => [l.title, l.value])).toEqual([['外部代理', 50], ['直连', null]]);
  });
});

describe('toneOfTrack', () => {
  it('轨道和颜色一一对应', () => {
    expect(['guard_ssfp', 'guard', 'fast', 'direct', 'reject'].map(toneOfTrack)).toEqual(['a', 'a', 'b', 'c', 'bad']);
  });
});
