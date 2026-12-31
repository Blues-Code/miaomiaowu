import type { AgentState } from '../../shared/types';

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
  traffic?: LaneTraffic;
  /** 彩带粗细（像素）。 */
  width: number;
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

export interface LaneTraffic {
  up: number;
  down: number;
  connections: number;
  sources?: Array<{ name: string; up: number; down: number }>;
}

export interface LaneSnapshot {
  profile: string;
  builtin: boolean;
  showSources: boolean;
  lanes: Partial<Record<LaneId, LaneTraffic>>;
}

// 全部线路使用相同的绝对刻度。只有一条线在用时，小请求也不会撑满彩带。
export function laneIntensity(bytesPerSecond: number): number {
  return Math.min(1, Math.log1p(bytesPerSecond / 4096) / Math.log1p(50 * 1024 * 1024 / 4096));
}

export function laneWidth(rate?: LaneTraffic): number {
  if (!rate) return 3;
  const sum = rate.up + rate.down;
  return sum ? Math.round(10 + 44 * laneIntensity(sum)) : 4;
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

export function laneViews(s: AgentState, snapshot?: LaneSnapshot | null): LaneView[] {
  const c = s.core || {};
  const online = !!s.online;
  const builtin = !!(c.coreRunning || c.mode === 'builtin');
  const custom = s.profiles?.activeKind === 'custom';
  const directLane = {
    id: 'direct' as const,
    title: '直连',
    scope: '国内与白名单',
    name: '本地网络',
    value: snapshot?.lanes.direct?.connections ?? null,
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
  return lanes.map((l) => {
    const st = status(l.status);
    const live = st === 'flow';
    const traffic = live ? snapshot?.lanes[l.id] : undefined;
    return {
      ...l,
      tone: LANE_TONE[l.id],
      status: st,
      value: live ? l.value : null,
      traffic,
      width: live ? laneWidth(traffic) : 2,
    };
  });
}

/** 服务端只返回最活跃的三个来源。分母必须是整条线路，不能用前三名相加。 */
export function sourceShares(traffic: LaneTraffic | undefined, showSources: boolean) {
  if (!traffic || !showSources || !(traffic.down + traffic.up)) return [];
  const list = (traffic.sources || []).filter(s => s.down + s.up > 0).slice(0, 3);
  // 内核分别取整每个来源与线路速率，极低速时来源之和可能比线路多 1 B/s。
  const sum = (key: 'up' | 'down') => list.reduce((n, s) => n + s[key], 0);
  const down = Math.max(traffic.down, sum('down'));
  const up = Math.max(traffic.up, sum('up'));
  const total = down + up;
  const rows = list.map(s => {
    const part = (s.down + s.up) / total;
    return {
      ...s, part, percent: Math.floor(part * 100),
      download: traffic.down ? s.down / down : null,
      upload: traffic.up ? s.up / up : null,
    };
  });
  // 只分配已显示来源的舍入余数；其余流量仍属于未列出的应用。
  const shown = rows.reduce((sum, r) => sum + r.part, 0);
  const remainder = Math.round(100 * Math.min(1, shown)) - rows.reduce((sum, r) => sum + r.percent, 0);
  const fraction = (r: typeof rows[number]) => 100 * r.part - r.percent;
  const order = [...rows].sort((a, b) => fraction(b) - fraction(a));
  for (const r of order.slice(0, Math.max(0, remainder))) r.percent++;
  return rows;
}

export type SourceShare = ReturnType<typeof sourceShares>[number];
