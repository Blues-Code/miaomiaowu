import { describe, expect, it } from 'vitest';
import type { AgentState, MonitorDomainRecord, TrafficMonitorSnapshot } from '../../shared/types';
import { laneUsage, laneViews, laneWidths, toneOfTrack } from './lanes';

const rec = (track: string, activeCount: number, bytes = 0): MonitorDomainRecord => ({
  host: `${track}.example`, track, hitCount: 1, activeCount, upload: 0, download: bytes,
  firstSeen: 1, lastSeen: 1, processes: [], lastRule: '',
});
const mon = (domains: MonitorDomainRecord[], enabled = true): TrafficMonitorSnapshot => ({
  enabled, startedAt: 1, summary: { guard: 0, fast: 0, direct: 0, reject: 0, total: 0 }, domains, processes: [],
});
const smart: AgentState = {
  online: true, exitIP: '192.0.2.10', delayMs: 259, fastNode: 'Hop · 示例节点', fastRoutes: [{ name: '示例节点', delayMs: 86 }] as AgentState['fastRoutes'],
  core: { coreRunning: true, mode: 'builtin', splitMode: 'smart', fastAvailable: true },
};

describe('laneUsage', () => {
  it('两种家宽合成一条，被拦截的不算进任何线路', () => {
    const u = laneUsage([rec('guard', 2, 10), rec('guard_ssfp', 3, 5), rec('direct', 4), rec('reject', 9, 99)]);
    expect(u).toEqual({ guard: { conns: 5, bytes: 15 }, fast: { conns: 0, bytes: 0 }, direct: { conns: 4, bytes: 0 } });
  });
});

describe('laneWidths', () => {
  it('连接多的更粗，没有连接的保留最细宽度', () => {
    const [a, b, c] = laneWidths([{ conns: 9, bytes: 0 }, { conns: 1, bytes: 999 }, { conns: 0, bytes: 0 }]);
    expect(a).toBeGreaterThan(b);
    expect(b).toBeGreaterThan(c);
    expect(c).toBe(14);
  });
  it('此刻没有连接时按累计流量算，都没有就一样粗', () => {
    const [a, b] = laneWidths([{ conns: 0, bytes: 10 }, { conns: 0, bytes: 90 }]);
    expect(b).toBeGreaterThan(a);
    expect(new Set(laneWidths([{ conns: 0, bytes: 0 }, { conns: 0, bytes: 0 }])).size).toBe(1);
  });
});

describe('laneViews', () => {
  it('智能分流：三条线都在用，数字取各自的真实来源', () => {
    const v = laneViews(smart, mon([rec('direct', 3)]));
    expect(v.map((l) => [l.id, l.status, l.name, l.value])).toEqual([
      ['guard', 'flow', '192.0.2.10', 259],
      ['fast', 'flow', '示例节点', 86],
      ['direct', 'flow', '本地网络', 3],
    ]);
  });
  it('监控暂停或读不到时，直连不显示编造的 0', () => {
    expect(laneViews(smart, null)[2].value).toBeNull();
    expect(laneViews(smart, mon([rec('direct', 3)], false))[2].value).toBeNull();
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
