import type { AgentState, MonitorDomainRecord, TrafficMonitorSnapshot } from '../../shared/types';

/**
 * 三条线路的展示数据：总览的彩带和「安全」页的线路卡片共用。
 * 这里只做推导，拿不到的数据一律返回空，由界面显示「—」，不猜、不补默认值。
 */

export type LaneId = 'guard' | 'fast' | 'direct';
/** 线路颜色。a / b / c 只用来表示线路，不作他用。 */
export type LaneTone = 'a' | 'b' | 'c';
/** flow 正在用；idle 当前模式用不到；blocked 已熔断；off 代理没开。 */
export type LaneStatus = 'flow' | 'idle' | 'blocked' | 'off';

export interface LaneView {
  id: LaneId;
  tone: LaneTone;
  status: LaneStatus;
  title: string;
  scope: string;
  /** 主名称：出口 IP、节点名或「本地网络」。 */
  name: string;
  /** 右侧大数字，null 表示没有数据。 */
  value: number | null;
  unit: string;
  /** 彩带粗细（像素）。 */
  width: number;
}

export interface LaneUse {
  conns: number;
  bytes: number;
}

export const LANE_TONE: Record<LaneId, LaneTone> = { guard: 'a', fast: 'b', direct: 'c' };

/** 监控里的轨道名 → 线路。家宽分普通和抗指纹两种，合成一条；「已拦截」没有走任何线路，不在表里。 */
const TRACK_LANE: Record<string, LaneId> = {
  guard_ssfp: 'guard',
  ssfp: 'guard',
  guard: 'guard',
  vless: 'guard',
  fast: 'fast',
  direct: 'direct',
};

export function laneOfTrack(track: string): LaneId | null {
  return TRACK_LANE[track] || null;
}

/** 列表里用的线路颜色名，被拦截的返回 'bad'。 */
export function toneOfTrack(track: string): LaneTone | 'bad' {
  if (track === 'reject') return 'bad';
  return LANE_TONE[laneOfTrack(track) || 'direct'];
}

export function laneUsage(domains: MonitorDomainRecord[]): Record<LaneId, LaneUse> {
  const use: Record<LaneId, LaneUse> = {
    guard: { conns: 0, bytes: 0 },
    fast: { conns: 0, bytes: 0 },
    direct: { conns: 0, bytes: 0 },
  };
  for (const d of domains) {
    const lane = laneOfTrack(d.track);
    if (!lane) continue;
    use[lane].conns += d.activeCount || 0;
    use[lane].bytes += (d.upload || 0) + (d.download || 0);
  }
  return use;
}

const MIN_WIDTH = 14;
const MAX_WIDTH = 58;
/** 没在走流量的线只画一条细线。 */
const THIN_WIDTH = 2;

/**
 * 彩带粗细按当前连接数的占比算；此刻没有连接时改用累计流量，两者都没有就画成一样粗。
 * 开方是为了让占比很小的线路仍然看得见，不至于和粗的差十几倍。
 */
export function laneWidths(uses: LaneUse[]): number[] {
  const pick = (key: keyof LaneUse) => uses.map((u) => u[key]);
  const base = [pick('conns'), pick('bytes')].find((list) => list.some((v) => v > 0));
  if (!base) return uses.map(() => 28);
  const total = base.reduce((a, b) => a + b, 0);
  return base.map((v) => Math.round(MIN_WIDTH + (MAX_WIDTH - MIN_WIDTH) * Math.sqrt(v / total)));
}

function positive(n?: number): number | null {
  return n && n > 0 ? n : null;
}

/** 去掉内核里用来分组的「Hop ·」前缀。 */
export function plainNodeName(name: string): string {
  return name.replace(/^Hop\s*·\s*/i, '').trim();
}

/** 当前极速线路的节点名。 */
export function fastNodeName(s: AgentState): string {
  return plainNodeName(s.fastNode || s.core?.fastActiveNode || '');
}

export function laneViews(s: AgentState, monitor: TrafficMonitorSnapshot | null): LaneView[] {
  const c = s.core || {};
  const online = !!s.online;
  const builtin = !!(c.coreRunning || c.mode === 'builtin');
  const custom = s.profiles?.activeKind === 'custom';
  const hasMonitor = !!monitor?.enabled;
  const use = laneUsage(hasMonitor ? monitor!.domains || [] : []);
  const directLane = {
    id: 'direct' as const,
    title: '直连',
    scope: '国内与白名单',
    name: '本地网络',
    value: hasMonitor && builtin ? use.direct.conns : null,
    unit: '条连接',
    status: 'flow' as LaneStatus,
  };

  // 外部订阅和外部代理软件没有「家宽 / 极速」之分，只画代理和直连两条，不冒充灵域的线路。
  const managed = !custom && !s.profiles?.localOnly && (builtin || !online);
  const lanes: Array<Omit<LaneView, 'tone' | 'width'>> = managed
    ? [
        {
          id: 'guard',
          title: '固定家宽',
          scope: c.splitMode === 'smart' && c.fastAvailable ? 'AI 与风控网站' : '全部国外网站',
          name: s.exitIP || c.exitGuardLastIP || c.expectedExit || '—',
          value: positive(s.delayMs),
          unit: 'ms',
          status: c.exitGuardBlocked ? 'blocked' : 'flow',
        },
        {
          id: 'fast',
          title: '极速线路',
          scope: '普通国外网站',
          name: fastNodeName(s) || '自动选择',
          value: positive((s.fastRoutes || []).find((r) => r.name === fastNodeName(s))?.delayMs),
          unit: 'ms',
          status: c.splitMode === 'smart' && c.fastAvailable ? 'flow' : 'idle',
        },
        directLane,
      ]
    : [
        {
          id: 'guard',
          title: custom ? '外部订阅' : '外部代理',
          scope: custom ? s.profiles?.activeName || '自定义' : '由其他软件提供',
          name: s.node || (online ? '已连接' : '未开启'),
          value: positive(s.delayMs),
          unit: 'ms',
          status: 'flow',
        },
        directLane,
      ];

  const status = (st: LaneStatus): LaneStatus => (online ? st : 'off');
  const flowing = lanes.filter((l) => status(l.status) === 'flow');
  const widths = laneWidths(flowing.map((l) => use[l.id]));
  return lanes.map((l) => {
    const st = status(l.status);
    const idx = flowing.indexOf(l);
    const live = st === 'flow';
    return {
      ...l,
      tone: LANE_TONE[l.id],
      status: st,
      value: live ? l.value : null,
      width: live ? widths[idx] : THIN_WIDTH,
    };
  });
}
