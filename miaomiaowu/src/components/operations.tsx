import { MobileFollow, FollowHistory } from "./mobile-follow";
import { SubscriptionGroups } from "./subscription-groups";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./ui/select";
import { Switch } from "./ui/switch";
import { useState, useRef, useLayoutEffect, useEffect, type ReactNode } from "react";
import { useNowSec } from "@/hooks/use-now-sec";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { toast } from "sonner";
import {
  Activity,
  ShieldCheck,
  ShieldAlert,
  Route,
  Bell,
  CircleCheck,
  CircleAlert,
  ArrowRightLeft,
  ArrowRight,
  ZapOff,
  Clock3,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Pause,
  Play,
  Copy,
  Check,
  Sparkles,
  Gauge,
  Plus,
  X,
  Download,
  Pencil,
  Waypoints,
  ArrowUpRight,
  Database,
  RefreshCw,
  AlertTriangle,
  Lock,
  Laptop,
  SlidersHorizontal,
  History,
  LayoutDashboard,
  Wallet,
  ChartNoAxesColumn,
} from "lucide-react";
import { api } from "@/lib/api";
import { SR_TARGET_IP, SR_SITE_HOST } from "@/lib/smartrealm-config";
import { Trends, type Status } from "./monitor";
import { RouteControls, type Device } from "./route-controls";
import { NotifyPanel, type NotifyState } from "./notify-panel";
import { LiveConnectionsDrawer } from "./live-connections-drawer";
import { MobileDevicesPanel } from "./mobile-devices-panel";
import { ComputerHardwarePanel } from "./computer-hardware";
import s from "./operations.module.css";

type EventRow = {
  kind: string;
  time: number;
  until?: number;
  node?: string;
  other?: string;
  before?: string;
  was?: number;
  delay?: number;
  gap?: number;
  margin?: number;
  remaining?: number;
  ip?: string;
  count?: number;
  total?: number;
  streak?: number;
};
type Prefs = {
  profile: string;
  prefer: string;
  avoid: string[];
  quiet: boolean;
  smartAuto?: boolean;
};
type Dispatch = {
  events: EventRow[];
  changes: number;
  period: string;
  prefs: Prefs;
  business: {
    site: string;
    time: number;
    data: [string, number, number, number, number, number];
    ok: number;
    count: number;
  }[];
};
type Pilot = Device & { dispatch: Dispatch; offline?: boolean };
type Vendor = {
  name: string;
  price: { price?: number; currency?: string };
  used: number | null;
  total: number;
  days?: number;
  expire?: string;
  last_sync_at: string;
  auto_update: boolean;
};
type CustomSite = {
  id: string;
  name: string;
  url: string;
  cat: "global_ai" | "cn_ai" | "core" | "custom";
  enabled: boolean;
};
type CustomSiteResult = {
  site: string;
  url: string;
  cat: "global_ai" | "cn_ai" | "core" | "custom";
  time: number;
  data: [string, number, number, number, number, number];
  ok: number;
  count: number;
};
type CustomSitesState = {
  sites: CustomSite[];
  results: CustomSiteResult[];
  lastTime: number;
};
type EnrolledDevice = {
  device: string;
  fid: string;
  label: string;
  os: string;
  arch: string;
  hostname: string;
  model?: string;
  source: "static" | "enrolled";
  createdAt: number;
  owner: string;
  sourceIp?: string;
  online?: boolean;
  lastSeen?: number;
  node?: string;
  ip?: string;
  delay?: number;
};
type EnrolledDevicesState = {
  devices: EnrolledDevice[];
  pendingTokens: { fid: string; label: string; expiresAt: number }[];
};
type VpsBillingState = {
  config: {
    quotaGb: number;
    resetDay: number;
    tzOffsetHours: number;
    annualCost: number;
    currency: string;
    renewalDate: string;
    baseUsedGb: number;
  };
  cycle: {
    cycleStart: string;
    cycleEnd: string;
    resetDay: number;
    quotaGb: number;
    sampledGb: number;
    baseUsedGb: number;
    usedGb: number;
    remainGb: number;
    pct: number;
    dailyAvgGb: number;
    projectedGb: number;
    projectedPct: number;
    elapsedDays: number;
    daysLeft: number;
    totalDays: number;
    annualCost: number;
    currency: string;
    renewalDate: string;
    daysToRenew: number | null;
    status: "ok" | "warn" | "danger";
    topSubs: { name: string; gb: number }[];
  };
};
type OpsMetaState = {
  backups?: {
    ok: boolean;
    count: number;
    latestFile: string;
    latestTime: number;
    latestBytes: number;
    files: { name: string; bytes: number; mtime: number }[];
  };
  audit?: {
    time: string;
    kind: "login_ok" | "login_fail" | "admin" | "security";
    username: string;
    ip: string;
    detail: string;
  }[];
};
type Live = Status & {
  quality?: { time:number; exit?:string; error?:boolean; rows:(Dispatch["business"][number] & {official:string;challenge:boolean})[] };
  certs?: Record<string, number | null>;
  vendors?: Vendor[];
  notify?: NotifyState;
  customSites?: CustomSitesState;
  enrolledDevices?: EnrolledDevicesState;
  vpsBilling?: VpsBillingState;
  blockedNodes?: string[];
  opsMeta?: OpsMetaState;
};
type Row = { id: number; name: string; total: number };
const target = SR_TARGET_IP,
  gb = 2 ** 30;
const time = (t: number) =>
  new Date(t * 1000).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
const fmt = (n: number) => n.toFixed(2) + " GiB";
const ms = (n?: number) => (n ? n + " ms" : "—");
const profiles: Record<string, string> = {
  default: "默认",
  home: "家庭",
  office: "办公",
  mobile: "移动网络",
};
const reasons: Record<string, string> = {
  best: "当前已是最优",
  margin: "领先不足，保持当前线路",
  streak: "等待连续领先",
  cooldown: "冷却期内保持线路",
  manual: "尊重手动选择",
  noData: "等待有效样本",
  take: "评分接管",
  failure: "故障切换",
  retry: "候选复测未通过",
  rollback: "验证失败，已尝试回退",
  release: "交还原生择优",
  guard: "出口保护",
  verifiedSwitch: "切换验证通过",
  open: "连续失败，熔断 15 分钟",
  recovered: "连续两次成功，恢复参评",
  changed: "中转变更",
  exit: "出口异常",
  verified: "出口验证通过",
  select: "手动选择",
  smart_switch: "评分托管自动切线",
  auto: "恢复自动",
  policy: "调度偏好更新",
  business: "业务探测完成",
};
type ChoiceProps = {
  label: string;
  value: string;
  options: [string, string][];
  change: (v: string) => void;
};
function Picker({ label, value, options, change }: ChoiceProps) {
  return (
    <Select value={value} onValueChange={change}>
      <SelectTrigger
        aria-label={label}
        className="w-auto min-w-28 rounded-lg bg-background"
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map(([k, v]) => (
          <SelectItem key={k} value={k}>
            {v}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
function Segments({ label, value, options, change }: ChoiceProps) {
  return (
    <div className={s.segments} role="group" aria-label={label}>
      {options.map(([k, v]) => (
        <button
          type="button"
          key={k}
          aria-pressed={value === k}
          onClick={() => change(k)}
        >
          {v}
        </button>
      ))}
    </div>
  );
}
const prettyNode = (n?: string) =>
  n
    ? n
        .replace(/\s*→\s*SmartRealm$/i, "")
        .trim()
        .replace(/^(WgetCloud|JMS)-/, "$1 · ")
    : "";
const clockShort = (t: number) =>
  new Date(t * 1000).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
const hmShort = (t: number) =>
  new Date(t * 1000).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
const dayKey = (t: number) => {
  const d = new Date(t * 1000);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const today = new Date();
  const yest = new Date(Date.now() - 86400_000);
  const same = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate();
  if (same(d, today)) return `今天 · ${mm}-${dd}`;
  if (same(d, yest)) return `昨天 · ${mm}-${dd}`;
  return `${mm}-${dd}`;
};

const HEARTBEAT_KINDS = new Set([
  "best",
  "margin",
  "streak",
  "cooldown",
  "manual",
  "noData",
]);
type EventTone = "danger" | "warn" | "switch" | "ok" | "muted";
type EventSeverity = {
  code: "P0" | "P1" | "P2" | "P3";
  label: string;
  tone: EventTone;
};
function eventSeverity(kind: string): EventSeverity {
  if (["exit", "failure", "rollback"].includes(kind)) {
    return { code: "P0", label: "严重", tone: "danger" };
  }
  if (["open", "retry"].includes(kind)) {
    return { code: "P1", label: "熔断", tone: "warn" };
  }
  if (["changed", "verifiedSwitch", "take", "select", "auto", "release", "policy"].includes(kind)) {
    return { code: "P1", label: "调度", tone: "switch" };
  }
  if (["recovered", "verified", "business"].includes(kind)) {
    return { code: "P2", label: "恢复", tone: "ok" };
  }
  return { code: "P3", label: "常规", tone: "muted" };
}
function EventGlyph({ kind }: { kind: string }) {
  if (kind === "open") return <ZapOff size={13} />;
  if (kind === "exit") return <ShieldAlert size={13} />;
  if (["failure", "rollback", "retry"].includes(kind))
    return <CircleAlert size={13} />;
  if (["changed", "verifiedSwitch", "take", "select", "auto", "release"].includes(kind))
    return <ArrowRightLeft size={13} />;
  if (kind === "verified") return <ShieldCheck size={13} />;
  if (kind === "recovered") return <CircleCheck size={13} />;
  if (kind === "business") return <Activity size={13} />;
  if (kind === "policy") return <SlidersHorizontal size={13} />;
  return <Clock3 size={12} />;
}

type FoldedEvent = EventRow & {
  repeatCount: number;
  earliestTime: number;
};

function foldHeartbeats(rows: EventRow[]): FoldedEvent[] {
  const out: FoldedEvent[] = [];
  for (const e of rows) {
    const prev = out[out.length - 1];
    if (
      prev &&
      HEARTBEAT_KINDS.has(e.kind) &&
      prev.kind === e.kind &&
      prev.node === e.node &&
      prev.other === e.other &&
      dayKey(prev.time) === dayKey(e.time)
    ) {
      prev.repeatCount += 1;
      prev.earliestTime = e.time;
    } else {
      out.push({ ...e, repeatCount: 1, earliestTime: e.time });
    }
  }
  return out;
}

function resolveFailoverContext(
  allEvents: EventRow[],
  e: EventRow,
  currentNode?: string,
): { mode: "failover" | "unaffected"; node: string } | null {
  if (e.kind !== "open" || !e.node) return null;
  // Look for an actual switch/failover from this tripped node within ±120s
  const switched = allEvents.find(
    (ev) =>
      Math.abs(ev.time - e.time) <= 120 &&
      ["changed", "failure", "take", "rollback", "verifiedSwitch"].includes(ev.kind) &&
      ev.before === e.node &&
      ev.node &&
      ev.node !== e.node,
  );
  if (switched?.node) {
    return { mode: "failover", node: switched.node };
  }
  // Otherwise find which route was actively carrying traffic around this timestamp
  const activeEv = allEvents.find(
    (ev) =>
      ev.time <= e.time + 120 &&
      ev.node &&
      ev.node !== e.node &&
      ["best", "margin", "streak", "cooldown", "manual", "changed", "verified", "take"].includes(
        ev.kind,
      ),
  );
  const active = activeEv?.node || (currentNode && currentNode !== e.node ? currentNode : "");
  return active ? { mode: "unaffected", node: active } : null;
}

function eventHeadline(e: EventRow): string {
  const nodeLabel = e.node ? prettyNode(e.node) : "";
  if (e.kind === "open" && nodeLabel) {
    return `${nodeLabel} 连续 3 次探测失败，熔断隔离 15 分钟`;
  }
  if (e.kind === "recovered" && nodeLabel) {
    return `${nodeLabel} 连续 2 次探测成功，恢复参评`;
  }
  if (e.before && e.node) {
    return `${reasons[e.kind] ?? e.kind} · ${prettyNode(e.before)} → ${nodeLabel}`;
  }
  if (e.kind === "verified" && nodeLabel) {
    return `出口验证通过 · ${nodeLabel}`;
  }
  if (e.kind === "exit" && e.ip) {
    return `出口偏离目标 · 实测 ${e.ip}`;
  }
  return reasons[e.kind] ?? e.kind;
}

function Timeline({
  events,
  allEvents,
  currentNode,
  nowSec,
  title = "决策时间轴",
}: {
  events: EventRow[];
  allEvents?: EventRow[];
  currentNode?: string;
  nowSec?: number;
  title?: string;
}) {
  const [filter, set] = useState("重要");
  const [showAll, setShowAll] = useState(false);
  const contextEvents = allEvents ?? events;
  // 调用方未传 nowSec 时用定时刷新的本地时钟兜底,保持渲染纯净
  const localNow = useNowSec();
  const refNow = nowSec ?? Math.floor(localNow);

  const p0 = events.filter((e) => eventSeverity(e.kind).code === "P0");
  const p1 = events.filter((e) => eventSeverity(e.kind).code === "P1");
  const p2 = events.filter((e) => eventSeverity(e.kind).code === "P2");
  const p3 = events.filter((e) => eventSeverity(e.kind).code === "P3");
  const important = events.filter((e) => eventSeverity(e.kind).code !== "P3");

  // If no P0-P2 events exist yet, fall back cleanly to showing 全部
  const activeFilter = filter === "重要" && important.length === 0 ? "全部" : filter;

  const counts: Record<string, number> = {
    重要: important.length,
    全部: foldHeartbeats(events).length,
    P0: p0.length,
    P1: p1.length,
    P2: p2.length,
    P3: foldHeartbeats(p3).length,
  };

  const rawFiltered = events.filter((e) => {
    const code = eventSeverity(e.kind).code;
    if (activeFilter === "全部") return true;
    if (activeFilter === "重要") return code !== "P3";
    return code === activeFilter;
  });

  const folded =
    activeFilter === "全部" || activeFilter === "P3"
      ? foldHeartbeats(rawFiltered)
      : rawFiltered.map((e) => ({
          ...e,
          repeatCount: 1,
          earliestTime: e.time,
        }));

  const visible = showAll ? folded : folded.slice(0, 12);
  const groups: { day: string; items: FoldedEvent[] }[] = [];
  for (const item of visible) {
    const day = dayKey(item.time);
    const last = groups[groups.length - 1];
    if (last && last.day === day) last.items.push(item);
    else groups.push({ day, items: [item] });
  }

  return (
    <section className={s.panel}>
      <div className={s.row}>
        <h2>
          <History />
          {title}
          {!!events.length && (
            <span className={s.tlCountPill}>{events.length} 条记录</span>
          )}
        </h2>
        <div className={s.segments} role="group" aria-label="按事件等级筛选">
          {(
            [
              ["重要", "重要 P0–P2"],
              ["全部", "全部"],
              ["P0", "P0 严重"],
              ["P1", "P1 调度"],
              ["P2", "P2 恢复"],
              ["P3", "P3 常规"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              aria-pressed={activeFilter === key}
              onClick={() => {
                set(key);
                setShowAll(false);
              }}
            >
              {label}
              {counts[key] > 0 && <em className={s.segCount}>{counts[key]}</em>}
            </button>
          ))}
        </div>
      </div>

      {/* Severity Overview Strip */}
      <div className={s.tlLevelBar}>
        {(
          [
            ["P0", "严重 · 出口漂移 / 故障 / 回退", "danger", p0.length],
            ["P1", "调度 · 切换 / 熔断 / 策略", "switch", p1.length],
            ["P2", "恢复 · 校验 / 恢复 / 探测", "ok", p2.length],
            ["P3", "常规 · 保持最优 / 冷却心跳", "muted", foldHeartbeats(p3).length],
          ] as const
        ).map(([code, desc, tone, count]) => (
          <button
            key={code}
            type="button"
            className={s.tlLevelStat}
            data-tone={tone}
            data-active={activeFilter === code ? "true" : undefined}
            onClick={() => {
              set(activeFilter === code ? "重要" : code);
              setShowAll(false);
            }}
          >
            <span className={s.tlLevelTag} data-tone={tone}>
              {code}
            </span>
            <span className={s.tlLevelDesc}>{desc}</span>
            <strong>{count}</strong>
          </button>
        ))}
      </div>

      {!folded.length ? (
        <div className={s.tlEmpty}>
          <CircleCheck size={16} />
          <span>当前等级下暂无此类决策记录</span>
        </div>
      ) : (
        <div className={s.tlRoot}>
          {groups.map((g) => (
            <div key={g.day} className={s.tlGroup}>
              <div className={s.tlDay}>
                <span>{g.day}</span>
                <i />
              </div>
              <div className={s.tlRail}>
                {g.items.map((e, idx) => {
                  const sev = eventSeverity(e.kind);
                  const tone = sev.tone;
                  const isFolded = e.repeatCount > 1;
                  return (
                    <div
                      key={`${e.time}-${e.kind}-${idx}`}
                      className={s.tlItem}
                      data-tone={tone}
                    >
                      <span className={s.tlNode} data-tone={tone} aria-hidden>
                        <EventGlyph kind={e.kind} />
                      </span>
                      <div className={s.tlCard} data-tone={tone}>
                        <div className={s.tlCardHead}>
                          <span className={s.tlSevBadge} data-tone={tone}>
                            {sev.code} {sev.label}
                          </span>
                          <strong>{eventHeadline(e)}</strong>
                          {isFolded && (
                            <span className={s.tlRepeat}>
                              ×{e.repeatCount} 轮
                            </span>
                          )}
                          <time>
                            {isFolded
                              ? `${hmShort(e.earliestTime)} – ${hmShort(e.time)}`
                              : clockShort(e.time)}
                          </time>
                        </div>
                        <div className={s.tlChips}>
                          {e.kind === "open" && (() => {
                            const ctx = resolveFailoverContext(contextEvents, e, currentNode);
                            const remainMin = e.until ? Math.ceil((e.until - refNow) / 60) : 0;
                            return (
                              <>
                                {ctx?.mode === "failover" ? (
                                  <span className={s.tlChip} data-kind="ok">
                                    已自动容灾切至 {prettyNode(ctx.node)}
                                  </span>
                                ) : ctx?.mode === "unaffected" ? (
                                  <span className={s.tlChip} data-kind="ok">
                                    备用线路隔离 · 持续由 {prettyNode(ctx.node)} 执飞（业务无影响）
                                  </span>
                                ) : null}
                                {e.until && (
                                  <span className={s.tlChip} data-kind={remainMin > 0 ? "warn" : undefined}>
                                    {remainMin > 0
                                      ? `冷却至 ${hmShort(e.until)}（剩 ${remainMin} 分钟）· 连续成功 2 次恢复`
                                      : `冷却观察于 ${hmShort(e.until)} 结束`}
                                  </span>
                                )}
                              </>
                            );
                          })()}
                          {e.kind === "recovered" && (
                            <span className={s.tlChip} data-kind="ok">
                              已重新加入自动调度候选池
                            </span>
                          )}
                          {e.before && e.node ? (
                            <span className={s.tlHop}>
                              <span>
                                {prettyNode(e.before)}
                                {e.was ? ` (${e.was}ms)` : ""}
                              </span>
                              <ArrowRight size={11} />
                              <b>
                                {prettyNode(e.node)}
                                {e.delay ? ` (${e.delay}ms)` : ""}
                              </b>
                            </span>
                          ) : (
                            e.node &&
                            e.kind !== "open" &&
                            e.kind !== "recovered" && (
                              <span className={s.tlChip} data-kind="node">
                                {prettyNode(e.node)}
                                {e.delay ? ` · ${e.delay} ms` : ""}
                              </span>
                            )
                          )}
                          {e.other && e.other !== e.node && (
                            <span className={s.tlChip}>
                              候选 {prettyNode(e.other)}
                            </span>
                          )}
                          {e.ip && (
                            <span
                              className={s.tlChip}
                              data-kind={e.ip === target ? "ok" : "danger"}
                            >
                              {e.ip === target ? (
                                <ShieldCheck size={11} />
                              ) : (
                                <ShieldAlert size={11} />
                              )}
                              {e.ip}
                            </span>
                          )}
                          {e.kind === "business" && e.count != null && (
                            <span
                              className={s.tlChip}
                              data-kind={e.count >= (e.total ?? 6) * 0.8 ? "ok" : "warn"}
                            >
                              {e.count} / {e.total ?? 6} 正常响应
                            </span>
                          )}
                          {["margin", "streak", "cooldown"].includes(e.kind) && (
                            <>
                              {e.gap != null && e.margin != null && (
                                <span className={s.tlChip}>
                                  分差 {e.gap} / 门槛 {e.margin}
                                </span>
                              )}
                              {!!e.streak && (
                                <span className={s.tlChip}>
                                  连胜 {e.streak} 轮
                                </span>
                              )}
                            </>
                          )}
                          {e.kind === "cooldown" && !!e.remaining && (
                            <span className={s.tlChip}>
                              冷却剩 {e.remaining}s
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
          {folded.length > 12 && (
            <button
              type="button"
              className={s.tlMore}
              aria-expanded={showAll}
              onClick={() => setShowAll(!showAll)}
            >
              <span>
                {showAll
                  ? "收起更早记录"
                  : `展开更早 ${folded.length - 12} 条记录`}
              </span>
              <ChevronDown size={14} />
            </button>
          )}
        </div>
      )}
    </section>
  );
}
function useSave() {
  const cache = useQueryClient(),
    [pending, set] = useState(false);
  return {
    pending,
    save: async (body: object) => {
      set(true);
      try {
        const r = await api.post("/api/smartrealm/overview", body, {
          timeout: 10000,
        });
        await cache.invalidateQueries({ queryKey: ["sr-overview"] });
        toast.success(r.status === 202 ? "已提交探测" : "已保存");
        return true;
      } catch (e: any) {
        toast.error(
          (
            {
              409: "设备离线或任务进行中",
              429: "请间隔一分钟再探测",
              400: "请检查输入和可用节点",
            } as Record<number, string>
          )[e.response?.status] ?? "提交失败，请刷新确认",
        );
      } finally {
        set(false);
      }
    },
  };
}
function Metrics({ items }: { items: [string, ReactNode][] }) {
  return (
    <div className={s.metrics}>
      {items.map(([k, v]) => (
        <div key={k}>
          <span>{k}</span>
          <strong>{v}</strong>
        </div>
      ))}
    </div>
  );
}
function ScoreBreakdown({ d }: { d: Pilot }) {
  const [sortBy, setSortBy] = useState<"combined" | "speed" | "stable">("combined");
  const [vendorFilter, setVendorFilter] = useState<string>("全部");
  const { pending, save } = useSave();
  const busy = ["queued", "working"].includes(d.state ?? "");
  const scores = d.scores ?? {};
  const prefs = d.dispatch.prefs;

  const entries = Object.entries(scores);
  if (!entries.length) return null;

  const validEffectives = entries
    .filter(([, sc]) => !sc.reason && typeof sc.effective === "number" && sc.effective > 0)
    .map(([, sc]) => sc.effective as number);
  const fastest = validEffectives.length
    ? Math.min(...validEffectives)
    : Math.min(
        ...entries
          .map(([, sc]) => sc.effective ?? sc.median ?? Infinity)
          .filter((v) => Number.isFinite(v) && v > 0),
        1,
      );

  const vendors = Array.from(
    new Set(
      entries
        .map(([n]) => (n.includes("-") ? n.slice(0, n.indexOf("-")) : ""))
        .filter(Boolean),
    ),
  );

  const allItems = entries.map(([name, sc]) => {
    const bonus = prefs.prefer && name.startsWith(prefs.prefer + "-") ? 1 : 0;
    const eff = sc.effective ?? sc.median ?? null;
    const stablePart = 0.35 * (sc.stable ?? 0);
    const rawSpeedPart = eff && eff > 0 ? Math.min(65, (65 * fastest) / eff) : 0;
    const scoreVal =
      sc.combined ?? Math.min(100, rawSpeedPart + stablePart + bonus);
    const speedPart =
      sc.combined != null
        ? Math.max(0, Math.min(65, scoreVal - stablePart - bonus))
        : rawSpeedPart;
    const avail = sc.count > 0 ? (1 - sc.failed / sc.count) * 100 : 0;
    const avoided = prefs.avoid.includes(name);
    const vendor = name.includes("-") ? name.slice(0, name.indexOf("-")) : "其他";
    return {
      name,
      vendor,
      sc,
      scoreVal,
      speedPart,
      stablePart,
      bonus,
      avail,
      avoided,
    };
  });

  // Sort for duel headline (always by combined among healthy candidates)
  const byCombined = [...allItems].sort((a, b) => {
    if (!a.sc.reason && b.sc.reason) return -1;
    if (a.sc.reason && !b.sc.reason) return 1;
    return b.scoreVal - a.scoreVal;
  });
  const currentItem = allItems.find((x) => x.name === d.node) ?? byCombined[0];
  const challengerItem = byCombined.find((x) => x.name !== currentItem.name);

  // Filtered + sorted top 6 for the 2-column telemetry matrix
  const ranked = allItems
    .filter((x) => vendorFilter === "全部" || x.vendor === vendorFilter)
    .sort((a, b) => {
      if (!a.sc.reason && b.sc.reason) return -1;
      if (a.sc.reason && !b.sc.reason) return 1;
      if (sortBy === "speed") {
        return (a.sc.median ?? 99999) - (b.sc.median ?? 99999);
      }
      if (sortBy === "stable") {
        return (b.sc.stable ?? 0) - (a.sc.stable ?? 0);
      }
      return b.scoreVal - a.scoreVal;
    })
    .slice(0, 6);

  const bestMedian = Math.min(
    ...ranked.map((x) => x.sc.median ?? Infinity).filter(Number.isFinite),
  );
  const bestSpread = Math.min(
    ...ranked.map((x) => x.sc.spread ?? Infinity).filter(Number.isFinite),
  );

  const duelGap =
    challengerItem ? currentItem.scoreVal - challengerItem.scoreVal : 0;
  const speedGap =
    challengerItem ? currentItem.speedPart - challengerItem.speedPart : 0;
  const stableGap =
    challengerItem ? currentItem.stablePart - challengerItem.stablePart : 0;
  const medianGap =
    challengerItem &&
    currentItem.sc.median != null &&
    challengerItem.sc.median != null
      ? currentItem.sc.median - challengerItem.sc.median
      : null;
  const spreadGap =
    challengerItem &&
    currentItem.sc.spread != null &&
    challengerItem.sc.spread != null
      ? currentItem.sc.spread - challengerItem.sc.spread
      : null;
  const fmtSigned = (n: number, suffix = "") =>
    (n > 0 ? "+" : "") + n.toFixed(1) + suffix;

  return (
    <section className={s.panel}>
      <div className={s.sbHeader}>
        <div className={s.sbTitleBlock}>
          <h2>
            <Gauge />
            Top 候选线路评分拆解
          </h2>
          <div className={s.sbLegend}>
            <span>
              <i className={s.sbDotSpeed} />
              速度 65%
            </span>
            <span>
              <i className={s.sbDotStable} />
              稳定 35%
            </span>
            {prefs.prefer && (
              <span>
                <i className={s.sbDotBonus} />
                偏好 +1 ({prefs.prefer})
              </span>
            )}
            <span>
              <i className={s.sbTickLegend} />
              当前执飞基准线
            </span>
          </div>
        </div>
        <div className={s.sbControls}>
          {vendors.length > 1 && (
            <div className={s.segments} role="group" aria-label="按供应商筛选候选">
              {["全部", ...vendors].map((v) => (
                <button
                  key={v}
                  type="button"
                  aria-pressed={vendorFilter === v}
                  onClick={() => setVendorFilter(v)}
                >
                  {v}
                </button>
              ))}
            </div>
          )}
          <div className={s.segments} role="group" aria-label="候选排序维度">
            {(
              [
                ["combined", "综合分"],
                ["speed", "最快"],
                ["stable", "最稳"],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                aria-pressed={sortBy === k}
                onClick={() => setSortBy(k)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Head-to-Head Champion vs Runner-up Duel Strip */}
      {challengerItem && (
        <div className={s.duelStrip} data-lead={duelGap >= 0 ? "ok" : "warn"}>
          <div className={s.duelSide}>
            <span className={s.duelRole} data-tone="ok">
              当前执飞
            </span>
            <strong className={s.duelName}>{prettyNode(currentItem.name)}</strong>
            <span className={s.duelScore}>{currentItem.scoreVal.toFixed(1)}</span>
          </div>

          <div className={s.duelCenter}>
            <span className={s.duelVerdict} data-tone={duelGap >= 0 ? "ok" : "warn"}>
              {duelGap >= 0
                ? `领先头号对手 +${duelGap.toFixed(1)} 分`
                : `对手领先 +${Math.abs(duelGap).toFixed(1)} 分`}
            </span>
            <div className={s.duelDeltas}>
              <span data-good={speedGap >= 0 ? "true" : "false"}>
                速度 {fmtSigned(speedGap)}
              </span>
              <span data-good={stableGap >= 0 ? "true" : "false"}>
                稳定 {fmtSigned(stableGap)}
              </span>
              {medianGap !== null && (
                <span data-good={medianGap <= 0 ? "true" : "false"}>
                  延迟 {medianGap > 0 ? `+${medianGap}` : medianGap}ms
                </span>
              )}
              {spreadGap !== null && (
                <span data-good={spreadGap <= 0 ? "true" : "false"}>
                  抖动 {spreadGap > 0 ? `+${spreadGap}` : spreadGap}ms
                </span>
              )}
            </div>
          </div>

          <div className={`${s.duelSide} ${s.duelSideRight}`}>
            <span className={s.duelRole} data-tone="accent">
              头号挑战者
            </span>
            <strong className={s.duelName}>{prettyNode(challengerItem.name)}</strong>
            <span className={s.duelScoreMuted}>
              {challengerItem.scoreVal.toFixed(1)}
            </span>
          </div>
        </div>
      )}

      {/* 2-Column Precision Telemetry Bento Matrix */}
      <div className={s.scoreGrid}>
        {ranked.map(
          (
            { name, sc, scoreVal, speedPart, stablePart, bonus, avail, avoided },
            idx,
          ) => {
            const isCurrent = name === d.node;
            const delta = scoreVal - currentItem.scoreVal;
            const isFastest = sc.median != null && sc.median === bestMedian;
            const isSteadiest = sc.spread != null && sc.spread === bestSpread;
            const refPos = Math.min(99, Math.max(2, currentItem.scoreVal));
            return (
              <article
                key={name}
                className={s.scoreTile}
                data-current={isCurrent ? "true" : undefined}
                data-blocked={sc.until || avoided ? "true" : undefined}
              >
                <div className={s.scoreTileTop}>
                  <span
                    className={s.rankPill}
                    data-rank={idx === 0 ? "1" : idx === 1 ? "2" : idx === 2 ? "3" : "n"}
                  >
                    #{idx + 1}
                  </span>
                  <div className={s.scoreTileTitle}>
                    <strong title={name}>{prettyNode(name)}</strong>
                    <div className={s.scoreTags}>
                      {isCurrent && (
                        <span className={s.scoreBadge} data-tone="ok">
                          当前执飞
                        </span>
                      )}
                      {isFastest && (
                        <span className={s.scoreBadge} data-tone="accent">
                          最快
                        </span>
                      )}
                      {isSteadiest && (
                        <span className={s.scoreBadge} data-tone="teal">
                          最稳
                        </span>
                      )}
                      {bonus > 0 && (
                        <span className={s.scoreBadge} data-tone="warn">
                          +1 偏好
                        </span>
                      )}
                      {sc.until && (
                        <span className={s.scoreBadge} data-tone="warn">
                          熔断观察
                        </span>
                      )}
                      {avoided && (
                        <span className={s.scoreBadge} data-tone="muted">
                          已排除
                        </span>
                      )}
                    </div>
                  </div>
                  <div className={s.scoreValueCol}>
                    <strong className={s.scoreTotal}>{scoreVal.toFixed(1)}</strong>
                    <span
                      className={s.scoreDelta}
                      data-tone={
                        isCurrent ? "ok" : delta > 0 ? "warn" : "muted"
                      }
                    >
                      {isCurrent ? "基准" : fmtSigned(delta)}
                    </span>
                  </div>
                </div>

                {/* True Stacked Score Decomposition Bar (65% Speed + 35% Stability + Bonus) */}
                <div className={s.stackWrap}>
                  <div
                    className={s.stackTrack}
                    title={`速度贡献 ${speedPart.toFixed(1)} + 稳定贡献 ${stablePart.toFixed(1)}${bonus ? " + 偏好 1.0" : ""} = ${scoreVal.toFixed(1)}`}
                  >
                    <span
                      className={s.segSpeed}
                      style={{ width: `${Math.max(0, speedPart)}%` }}
                    />
                    <span
                      className={s.segStable}
                      style={{ width: `${Math.max(0, stablePart)}%` }}
                    />
                    {bonus > 0 && (
                      <span className={s.segBonus} style={{ width: `${bonus}%` }} />
                    )}
                    {!isCurrent && (
                      <i
                        className={s.refTick}
                        style={{ left: `${refPos}%` }}
                        title={`当前执飞线路分值：${currentItem.scoreVal.toFixed(1)}`}
                      />
                    )}
                  </div>
                  <div className={s.stackLegend}>
                    <span>
                      <i className={s.sbDotSpeed} />
                      速度 <b>{speedPart.toFixed(1)}</b>
                    </span>
                    <span>
                      <i className={s.sbDotStable} />
                      稳定 <b>{stablePart.toFixed(1)}</b>
                    </span>
                    {bonus > 0 && (
                      <span>
                        <i className={s.sbDotBonus} />
                        偏好 <b>+1.0</b>
                      </span>
                    )}
                  </div>
                </div>

                {/* 3-Cell Recessed Telemetry Strip */}
                <div className={s.metricCells}>
                  <div className={s.metricCell} data-best={isFastest ? "true" : undefined}>
                    <span>中位延迟</span>
                    <strong>{sc.median != null ? `${sc.median} ms` : "—"}</strong>
                  </div>
                  <div className={s.metricCell} data-best={isSteadiest ? "true" : undefined}>
                    <span>P95 抖动</span>
                    <strong>{sc.spread != null ? `${sc.spread} ms` : "—"}</strong>
                  </div>
                  <div
                    className={s.metricCell}
                    data-best={avail >= 99.9 ? "true" : undefined}
                  >
                    <span>24h 可用</span>
                    <strong>{avail.toFixed(1)}%</strong>
                  </div>
                </div>

                <div className={s.scoreTileFoot}>
                  <span className={s.sampleMeta}>
                    有效 {ms(sc.effective)} · {sc.count} 样本
                  </span>
                  {isCurrent ? (
                    <span className={s.activeNow}>
                      <i />
                      正在使用
                    </span>
                  ) : !sc.until && !avoided && d.routes?.includes(name) ? (
                    <button
                      type="button"
                      className={s.quickSwitchBtn}
                      disabled={busy || pending}
                      onClick={() =>
                        save({ action: "select", device: d.device, node: name })
                      }
                    >
                      切到此线
                    </button>
                  ) : (
                    <span className={s.sampleMeta}>{sc.reason || "暂不可切"}</span>
                  )}
                </div>
              </article>
            );
          },
        )}
      </div>
    </section>
  );
}

function HealthDiagnosticBanner({ live, d }: { live: Live; d?: Pilot }) {
  const { pending, save } = useSave();
  const [copied, setCopied] = useState(false);
  const busy = ["queued", "working"].includes(d?.state ?? "");

  // Composite 0-100 health score
  let score = 0;
  const exitFresh = Boolean(d && live.time - d.received < 130);
  const exitOk = exitFresh
    ? d!.ip === target
    : Boolean(live.network && live.network.ip === target);
  if (exitOk) score += 25;

  const biz = live.quality?.rows ?? [];
  const bizOk = biz.filter((r) => r.data[1] >= 200 && r.data[1] < 400).length;
  score += biz.length ? Math.round((bizOk / biz.length) * 25) : 15;

  const certs = Object.entries(live.certs ?? {});
  const certsOk = certs.filter(([, t]) => t && t - live.time >= 14 * 86400).length;
  score += certs.length ? Math.round((certsOk / certs.length) * 20) : 20;

  const svcs = Object.entries(live.host?.services ?? {});
  const svcsOk = svcs.filter(([, ok]) => ok).length;
  score += svcs.length ? Math.round((svcsOk / svcs.length) * 15) : 15;

  const delayVal = d?.delay ?? 0;
  score += !delayVal ? 10 : delayVal <= 260 ? 15 : delayVal <= 450 ? 10 : 5;

  const tone = score >= 85 ? "ok" : score >= 60 ? "warn" : "danger";

  const copyReport = async () => {
    const maskIp = (ip?: string | null) =>
      ip ? ip.replace(/^(\d+\.\d+)\.\d+\.\d+$/, "$1.*.*") : "未知";
    const lines = [
      `# SmartRealm 全链路体检报告`,
      `- 综合健康评分：${score} / 100`,
      `- 生成时间：${time(live.time)} UTC+8`,
      `- 当前代理线路：${d ? prettyNode(d.node) + " (" + ms(d.delay) + ")" : "未接入试点设备"}`,
      `- 出口校验：${exitOk ? "✅ 匹配固定出口" : "⚠ 异常"}（本机 ${maskIp(d?.ip)} / 服务器 ${maskIp(live.network?.ip)}）`,
      `- 业务探测：${biz.length ? `${bizOk}/${biz.length} 个 2xx/3xx（${biz.map((r) => `${r.site}:${r.data[1] || "ERR"}`).join("、")}）` : "暂无近期探测"}`,
      `- TLS 证书：${certs.length ? certs.map(([h, t]) => `${h} ${t ? `剩 ${Math.max(0, Math.floor((t - live.time) / 86400))} 天` : "失败"}`).join("；") : "无数据"}`,
      `- 主机服务：${svcs.length ? svcs.map(([k, ok]) => `${k}:${ok ? "正常" : "异常"}`).join(" / ") : "无数据"}`,
    ];
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      setCopied(true);
      toast.success("已复制脱敏全链路体检报告");
      setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error("复制失败");
    }
  };

  return (
    <section className={s.diagBanner} data-tone={tone}>
      <div className={s.diagScoreRing} data-tone={tone}>
        <strong>{score}</strong>
        <small>健康分</small>
      </div>
      <div className={s.diagSummary}>
        <strong>
          <Sparkles size={15} />
          全链路综合体检 · {score >= 85 ? "运行稳健" : score >= 60 ? "存在轻微波动" : "需要关注"}
        </strong>
        <div className={s.diagPills}>
          <span>出口 {exitOk ? "✓ 正常" : "✕ 异常"}</span>
          <span>业务 {biz.length ? `${bizOk}/${biz.length} 正常` : "待探测"}</span>
          <span>证书 {certs.length ? `${certsOk}/${certs.length} 健康` : "—"}</span>
          <span>服务 {svcs.length ? `${svcsOk}/${svcs.length} 在线` : "—"}</span>
        </div>
      </div>
      <div className={s.diagActions}>
        {d && (
          <button
            type="button"
            className={s.cta}
            disabled={busy || pending}
            onClick={() => save({ action: "business" })}
          >
            {busy ? "体检执行中…" : "复测出口状态"}
          </button>
        )}
        <button type="button" className={s.secondaryBtn} onClick={copyReport}>
          {copied ? <Check size={14} /> : <Copy size={14} />}
          {copied ? "已复制报告" : "复制脱敏报告"}
        </button>
      </div>
    </section>
  );
}

function Schedule({ d }: { d: Pilot }) {
  const a = d.dispatch,
    [p, set] = useState(a.prefs),
    { save, pending } = useSave();
  const routes = d.routes ?? [],
    scores = d.scores ?? {};
  return (
    <div className={s.workspace}>
      <div className={s.primary}>
        <section className={s.panel}>
          <h2>
            <Route />
            智能调度 · {a.period}
          </h2>
          <Metrics
            items={[
              ["全链路探测", ms(d.delay)],
              [
                "参与评分",
                Object.values(scores).filter((x) => !x.reason).length +
                  " / " +
                  routes.length,
              ],
              [
                "熔断与观察",
                Object.values(scores).filter((x) => x.until).length,
              ],
              ["24 小时切换", a.changes + " 次"],
            ]}
          />
          <RouteControls d={d} />
        </section>
        <ScoreBreakdown d={d} />
      </div>
      <aside className={s.side}>
        <section className={s.panel}>
          <h2>
            <SlidersHorizontal />
            本机策略
          </h2>
          <p>
            按网络场景独立记分，手动选择场景，不采集 Wi-Fi 名称。偏好只加 1
            分，手动锁定优先。
          </p>
          <div className={s.fields}>
            <div>
              网络场景
              <Segments
                label="网络场景"
                value={p.profile}
                change={(profile) => set({ ...p, profile })}
                options={Object.entries(profiles)}
              />
            </div>
            <label>
              供应商偏好
              <Picker
                label="供应商偏好"
                value={p.prefer || "none"}
                change={(v) => set({ ...p, prefer: v === "none" ? "" : v })}
                options={[
                  ["none", "不偏好"],
                  ["JMS", "JMS"],
                  ["WgetCloud", "WgetCloud"],
                ]}
              />
            </label>
            <label>
              总览免打扰
              <Switch
                checked={p.quiet}
                onCheckedChange={(quiet) => set({ ...p, quiet })}
              />
            </label>
            <label title="开启后将结合综合评分、熔断状态与免打扰时段自动优选切换（领先 ≥6 分且快 ≥150ms、10 分钟冷却防抖）">
              评分托管自动切线
              <Switch
                checked={Boolean(p.smartAuto)}
                onCheckedChange={(smartAuto) => set({ ...p, smartAuto })}
              />
            </label>
          </div>
          <details>
            <summary>
              排除评分候选 · 已选 {p.avoid.length} / {routes.length}
            </summary>
            <div className={s.options}>
              {routes.map((n) => (
                <label key={n}>
                  <input
                    type="checkbox"
                    checked={p.avoid.includes(n)}
                    onChange={(e) =>
                      set({
                        ...p,
                        avoid: e.target.checked
                          ? [...p.avoid, n]
                          : p.avoid.filter((x) => x !== n),
                      })
                    }
                  />
                  {n} · {scores[n]?.reason || ms(scores[n]?.effective)}
                </label>
              ))}
            </div>
          </details>
          <div className={s.row}>
            <p>
              连续 3 次失败暂停参评 15 分钟，再连续成功 2
              次恢复。原生模式不受排除列表约束。
            </p>
            <button
              className={s.cta}
              disabled={pending || p.avoid.length >= routes.length}
              onClick={() =>
                save({
                  action: "preferences",
                  device: d.device,
                  prefs: {
                    ...p,
                    avoid: p.avoid.filter((n) => routes.includes(n)),
                  },
                })
              }
            >
              保存策略
            </button>
          </div>
        </section>
        <section className={s.panel}>
          <h2>
            <ChartNoAxesColumn />
            线路池健康度
          </h2>
          {["JMS", "WgetCloud"].map((provider) => {
            const pool = routes.filter((n) => n.startsWith(provider + "-"));
            if (!pool.length) return null;
            const active = pool.filter((n) => scores[n] && !scores[n].reason);
            const values = active
              .map((n) => scores[n].effective ?? scores[n].median)
              .filter((v): v is number => !!v);
            return (
              <div className={s.pool} key={provider}>
                <div className={s.row}>
                  <strong>{provider}</strong>
                  <span>
                    {active.length} / {pool.length} 参评
                  </span>
                </div>
                <div className={s.bands}>
                  {pool.map((n) => (
                    <i
                      key={n}
                      title={
                        n +
                        " · " +
                        (scores[n]?.reason || ms(scores[n]?.effective))
                      }
                      data-state={
                        scores[n]?.until
                          ? "open"
                          : active.includes(n)
                            ? "ok"
                            : "wait"
                      }
                    />
                  ))}
                </div>
                <span>
                  {values.length
                    ? "最低有效延迟 " + ms(Math.min(...values))
                    : "等待有效样本"}
                </span>
              </div>
            );
          })}
          <p>绿色参评 · 橙色熔断 · 灰色暂未参评</p>
        </section>
      </aside>
    </div>
  );
}
type BizCategory = "global_ai" | "cn_ai" | "core" | "custom";
const BIZ_META: Record<
  string,
  { cat: BizCategory; color: string; short: string; domain: string }
> = {
  ChatGPT: { cat: "global_ai", color: "#10a37f", short: "GPT", domain: "chatgpt.com" },
  Claude: { cat: "global_ai", color: "#d97706", short: "CL", domain: "claude.ai" },
  Gemini: { cat: "global_ai", color: "#2563eb", short: "GM", domain: "gemini.google.com" },
  Grok: { cat: "global_ai", color: "#334155", short: "GK", domain: "grok.com" },
  Copilot: { cat: "global_ai", color: "#0284c7", short: "CP", domain: "copilot.microsoft.com" },
  Perplexity: { cat: "global_ai", color: "#0d9488", short: "PX", domain: "perplexity.ai" },
  Mistral: { cat: "global_ai", color: "#ea580c", short: "MS", domain: "chat.mistral.ai" },
  DeepSeek: { cat: "cn_ai", color: "#4f46e5", short: "DS", domain: "chat.deepseek.com" },
  Qwen: { cat: "cn_ai", color: "#7c3aed", short: "QW", domain: "chat.qwen.ai" },
  Kimi: { cat: "cn_ai", color: "#0f766e", short: "KM", domain: "kimi.com" },
  豆包: { cat: "cn_ai", color: "#2563eb", short: "豆", domain: "doubao.com" },
  文心一言: { cat: "cn_ai", color: "#1d4ed8", short: "文", domain: "yiyan.baidu.com" },
  智谱清言: { cat: "cn_ai", color: "#4338ca", short: "智", domain: "chatglm.cn" },
  GitHub: { cat: "core", color: "#334155", short: "GH", domain: "github.com" },
  Google: { cat: "core", color: "#2563eb", short: "GG", domain: "google.com" },
  SmartRealm: { cat: "core", color: "#0d9488", short: "SR", domain: "SmartRealm" },
  YouTube: { cat: "custom", color: "#dc2626", short: "YT", domain: "youtube.com" },
  "X (Twitter)": { cat: "custom", color: "#0f172a", short: "X", domain: "x.com" },
  Netflix: { cat: "custom", color: "#e11d48", short: "NF", domain: "netflix.com" },
  Cursor: { cat: "custom", color: "#2563eb", short: "CR", domain: "cursor.com" },
  Notion: { cat: "custom", color: "#334155", short: "NT", domain: "notion.so" },
  Spotify: { cat: "custom", color: "#16a34a", short: "SP", domain: "open.spotify.com" },
};
const BIZ_QUICK_PRESETS: Array<{ name: string; url: string; cat: BizCategory }> = [
  { name: "YouTube", url: "https://www.youtube.com/", cat: "custom" },
  { name: "X (Twitter)", url: "https://x.com/", cat: "custom" },
  { name: "Netflix", url: "https://www.netflix.com/", cat: "custom" },
  { name: "Cursor", url: "https://www.cursor.com/", cat: "custom" },
  { name: "Notion", url: "https://www.notion.so/", cat: "custom" },
  { name: "Spotify", url: "https://open.spotify.com/", cat: "custom" },
];
const BIZ_CAT_LABELS: Record<BizCategory, string> = {
  global_ai: "海外 AI 服务",
  cn_ai: "国产 AI 服务",
  core: "基础与核心服务",
  custom: "自定义站点",
};
const BIZ_CAT_ORDER: BizCategory[] = ["global_ai", "cn_ai", "core", "custom"];
const BIZ_CODE_HINTS: Record<number, string> = {
  401: "需认证",
  403: "拒绝",
  405: "受限",
  429: "限流",
};

function bizMeta(site: string, url?: string, catOverride?: BizCategory) {
  const preset = BIZ_META[site];
  if (preset) {
    return { ...preset, cat: catOverride ?? preset.cat };
  }
  let host = site;
  if (url) {
    try {
      host = new URL(url).hostname.replace(/^www\./, "");
    } catch {
      host = site;
    }
  }
  return {
    cat: (catOverride ?? "custom") as BizCategory,
    color: "#2563eb",
    short: site.slice(0, 2).toUpperCase(),
    domain: host,
  };
}

function PathQuality({live,d}:{live:Live;d?:Pilot}) {
  const {pending,save}=useSave();
  const [order,setOrder]=useState<"total"|"median"|"p95">("total");
  const run=d?.fullPath;
  const busy=["queued","working"].includes(d?.state ?? "");
  const stale=run && live.time-run.time>7*3600;
  const official=new Map(live.quality?.rows.map(r=>[r.site,r.official]));
  const rows=Object.entries(run?.rows ?? {}).map(([site,row])=>{
    const value=order==="total" ? (row.code ? row.total : null) : row.week[order];
    return {site,...row,value};
  }).sort((a,b)=>(a.value??Infinity)-(b.value??Infinity)||a.site.localeCompare(b.site));
  const latency=(v:number|null)=>v==null?"—":v+" ms";
  return <section className={s.panel}>
    <div className={s.row}>
      <h2><Activity/>完整链路 · 累计质量</h2>
      {d && <button className={s.cta} disabled={busy||pending} onClick={()=>save({action:"fullPath",device:d.device})}>
        {busy?"设备任务进行中…":"复测完整链路"}
      </button>}
    </div>
    {d?.pathLog && <details>
      <summary style={{cursor:"pointer"}}>探测记录 · 共 {d.pathLog.total} 次（自动 {d.pathLog.automatic} · 手动 {d.pathLog.total-d.pathLog.automatic}）</summary>
      <p>最近 20 次 · {d.displayName || "当前设备"} · 未完成时显示触发时的节点</p>
      {d.pathLog.recent.map(r=><div className={s.pathGrid} key={r.start}>
        <small>{time(r.start)} · {r.automatic?"自动":"手动"}</small>
        <strong>{prettyNode(r.node)} → {r.exit || "出口未确认"}</strong>
        <span>{r.targets}/16 回执 · {r.state==="done" ? (r.counted?"计入累计":"仅复测") : ({pending:"进行中",expired:"超时",failed:"失败"})[r.state]}</span>
      </div>)}
    </details>}
    {d?.action==="fullPath" && ["failed","expired"].includes(d.state??"") && <p>本轮未完成，未计入统计。请检查设备在线状态和出口。</p>}
    {run ? <>
      <div className={s.pathGrid}>
        <div>
          <strong>{d?.displayName || "设备"} → {prettyNode(run.node)} → {run.exit} → 目标站点</strong>
          <small>{stale?"历史结果 · ":""}{time(run.time)}{d?.node!==run.node?" · 当前节点已改变":""}{"\u3000"}{live.quality && "官方状态更新于 "+time(live.quality.time)}</small>
        </div>
        <div className={s.segments} role="group" aria-label="完整链路排序">
          {([["total","本次延迟"],["median","累计中位"],["p95","累计 P95"]] as const).map(([key,label])=>
            <button key={key} aria-pressed={order===key} onClick={()=>setOrder(key)}>{label} ↑</button>)}
        </div>
      </div>
      <div className={s.scroll}>
        <table className={s.pathTable}>
          <thead><tr>{["站点","完整往返","出口耗时","HTTP","官方状态","累计中位","累计 P95","响应率","2xx/3xx","样本"].map(k=><th key={k}>{k}</th>)}</tr></thead>
          <tbody>{rows.map(({site,code,week:w,server,total})=>
            <tr key={site}>
              <th><i style={{background:bizMeta(site).color}}/>{site}</th>
              <td>{code?latency(total):"未响应"}</td>
              <td>{code?latency(server):"—"}</td>
              <td><span className={s.httpPill} data-tone={!code?"danger":code<400?"ok":"warn"}>{code||"—"}</span></td>
              <td>{official.get(site)??"未接入"}</td>
              <td>{latency(w.median)}</td><td>{latency(w.p95)}</td>
              <td>{(100*w.responses/w.count).toFixed(1)}%</td><td>{w.ok}/{w.count}</td><td>{w.count}</td>
            </tr>)}</tbody>
        </table>
      </div>
      <p>完整往返含客户端到 144 的请求、服务器访问站点及回传。设备在线时每 6 小时自动采样一次，按设备和站点累计。周期内复测只更新本次结果。403 计为响应，不计为成功。</p>
      {rows.some(x=>x.week.count<20) && <p>样本积累中 · 不足 20 个样本时，P95 仅供参考。</p>}
    </>:<p>{d?"等待首轮完整链路探测。":"需要已授权的客户端上报，以下仅显示服务器探测。"}</p>}
  </section>
}

function Business({ live, d }: { live: Live; d?: Pilot }) {
  const qc = useQueryClient();
  const { pending, save } = useSave();
  const [catFilter, setCatFilter] = useState<"all" | BizCategory | "issue">("all");
  const [viewMode, setViewMode] = useState<"cards" | "waterfall">("cards");
  const [sortBy, setSortBy] = useState<"group" | "fast" | "slow">("fast");
  const [manageOpen, setManageOpen] = useState(false);
  const [draftSites, setDraftSites] = useState<CustomSite[]>([]);
  const [newName, setNewName] = useState("");
  const [newUrl, setNewUrl] = useState("");
  const [newCat, setNewCat] = useState<BizCategory>("custom");
  const [savingSites, setSavingSites] = useState(false);
  const [probingCustom, setProbingCustom] = useState(false);

  const customSitesState = live.customSites;
  useEffect(() => {
    if (customSitesState?.sites && !manageOpen) {
      setDraftSites(customSitesState.sites);
    }
  }, [customSitesState?.sites, manageOpen]);

  const busy = ["queued", "working"].includes(d?.state ?? "") || probingCustom;
  const deviceResults = live.quality?.rows ?? [];
  const customResults = customSitesState?.results ?? [];

  // Keep configured sites separate from the signed full-path results.
  const mergedRaw = (() => {
    const map = new Map<
      string,
      {
        site: string;
        url?: string;
        cat?: BizCategory;
        time: number;
        data: [string, number, number, number, number, number];
        ok: number;
        count: number;
        source: "device" | "custom";
      }
    >();
    for (const r of customResults) {
      map.set(r.site, { ...r, source: "custom" });
    }
    for (const r of deviceResults) {
      const existing = map.get(r.site);
      // Prefer the freshest server-side measurement for matching endpoints
      if (!existing || (!existing.url && r.time >= existing.time)) {
        map.set(r.site, { ...r, url: existing?.url, cat: existing?.cat, source: "device" });
      }
    }
    // Preserve configured order for configured sites, then append any extra device-only sites
    const ordered: Array<NonNullable<ReturnType<typeof map.get>>> = [];
    const seen = new Set<string>();
    for (const sItem of customSitesState?.sites ?? []) {
      if (!sItem.enabled) continue;
      const hit = map.get(sItem.name);
      if (hit) {
        ordered.push({ ...hit, url: sItem.url, cat: sItem.cat });
        seen.add(sItem.name);
      }
    }
    for (const [name, item] of map.entries()) {
      if (!seen.has(name)) ordered.push(item);
    }
    return ordered;
  })();

  const handleProbeAll = async () => {
    setProbingCustom(true);
    try {
      const res = await api.post(
        "/api/smartrealm/overview",
        { action: "sites_probe" },
        { timeout: 30000 },
      );
      if (!res.data?.ok) {
        toast.error(res.data?.detail || "站点探测失败");
      } else {
        toast.success(`已完成 ${res.data?.data?.results?.length ?? 0} 个站点并发探测`);
        await qc.invalidateQueries({ queryKey: ["sr-overview"] });
      }
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || e?.message || "站点探测失败");
    } finally {
      setProbingCustom(false);
    }
  };

  const handleSaveSites = async (andProbe = false) => {
    if (!draftSites.length) {
      toast.error("请至少保留 1 个探测站点");
      return;
    }
    setSavingSites(true);
    try {
      const res = await api.post(
        "/api/smartrealm/overview",
        { action: "sites_save", sites: draftSites },
        { timeout: 15000 },
      );
      if (!res.data?.ok) {
        toast.error(res.data?.detail || "保存站点失败");
        return;
      }
      toast.success("自定义探测站点已保存");
      setManageOpen(false);
      await qc.invalidateQueries({ queryKey: ["sr-overview"] });
      if (andProbe) {
        await handleProbeAll();
      }
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || e?.message || "保存站点失败");
    } finally {
      setSavingSites(false);
    }
  };

  const handleAddCustomSite = () => {
    const name = newName.trim();
    let url = newUrl.trim();
    if (!name || !url) {
      toast.error("请填写站点名称和 HTTPS 地址");
      return;
    }
    if (!/^https?:\/\//i.test(url)) url = "https://" + url;
    if (!url.startsWith("https://")) {
      toast.error("仅支持 https:// 开头的公网站点");
      return;
    }
    if (draftSites.some((x) => x.name.toLowerCase() === name.toLowerCase())) {
      toast.error(`已存在同名站点「${name}」`);
      return;
    }
    if (draftSites.length >= 24) {
      toast.error("最多支持配置 24 个探测站点");
      return;
    }
    setDraftSites((prev) => [
      ...prev,
      {
        id: `custom-${Date.now()}`,
        name,
        url,
        cat: newCat,
        enabled: true,
      },
    ]);
    setNewName("");
    setNewUrl("");
  };

  const enriched = mergedRaw.map((r) => {
    const [routeName, code, connect = 0, tls = 0, ttfb = 0, total = 0] = r.data;
    const tone: "ok" | "warn" | "danger" =
      code >= 200 && code < 400
        ? "ok"
        : [401, 403, 405, 429].includes(code)
          ? "warn"
          : "danger";
    const meta = bizMeta(r.site, r.url, r.cat);
    const rate = r.count > 0 ? Math.round((r.ok / r.count) * 100) : 0;
    const segConnect = Math.max(0, connect);
    const segTls = Math.max(0, tls - connect);
    const segTtfb = Math.max(0, ttfb - tls);
    const segTransfer = Math.max(0, total - ttfb);
    return {
      ...r,
      routeName,
      code,
      connect,
      tls,
      ttfb,
      total,
      tone,
      meta,
      rate,
      segConnect,
      segTls,
      segTtfb,
      segTransfer,
    };
  });

  const okCount = enriched.filter((x) => x.tone === "ok").length;
  const warnCount = enriched.filter((x) => x.tone === "warn").length;
  const failCount = enriched.filter((x) => x.tone === "danger").length;
  const respondedCount = okCount + warnCount;
  const maxTotal = Math.max(
    400,
    ...enriched.map((x) => (x.code ? x.total : 0)),
  );

  const avgMs = (list: typeof enriched) => {
    const valid = list.filter((x) => x.code > 0 && x.total > 0).map((x) => x.total);
    if (!valid.length) return null;
    return Math.round(valid.reduce((a, b) => a + b, 0) / valid.length);
  };
  const globalAiAvg = avgMs(enriched.filter((x) => x.meta.cat === "global_ai"));
  const cnAiAvg = avgMs(enriched.filter((x) => x.meta.cat === "cn_ai"));

  const catCounts = {
    all: enriched.length,
    global_ai: enriched.filter((x) => x.meta.cat === "global_ai").length,
    cn_ai: enriched.filter((x) => x.meta.cat === "cn_ai").length,
    core: enriched.filter((x) => x.meta.cat === "core").length,
    custom: enriched.filter((x) => x.meta.cat === "custom").length,
    issue: warnCount + failCount,
  };

  const filtered = enriched
    .filter((x) => {
      if (catFilter === "all") return true;
      if (catFilter === "issue") return x.tone !== "ok";
      return x.meta.cat === catFilter;
    })
    .sort((a, b) => {
      if (sortBy === "fast") {
        const av = a.code ? a.total : 999999;
        const bv = b.code ? b.total : 999999;
        return av - bv;
      }
      if (sortBy === "slow") {
        const av = a.code ? a.total : -1;
        const bv = b.code ? b.total : -1;
        return bv - av;
      }
      return 0;
    });

  const groupedSections: Array<{ cat: BizCategory; items: typeof filtered }> =
    catFilter === "all" && sortBy === "group"
      ? BIZ_CAT_ORDER.map((cat) => ({
          cat,
          items: filtered.filter((x) => x.meta.cat === cat),
        })).filter((g) => g.items.length > 0)
      : [{ cat: "global_ai", items: filtered }];

  const fmtStage = (code: number, v: number) =>
    !code ? "—" : v === 0 ? "<1 ms" : `${v} ms`;
  const enabledDraftCount = draftSites.filter((x) => x.enabled).length;

  return (
    <section className={s.panel}>
      <div className={s.bizHeader}>
        <div className={s.bizTitleBlock}>
          <h2>
            <Activity />
            业务质量矩阵
            <span className={s.tlCountPill}>
              已启 {enabledDraftCount || enriched.length} 站
            </span>
          </h2>
          <p className={s.bizSub}>
            支持自定义探测任意公网 HTTPS 站点（内置 16 个 AI 与基础站点），并发拆解建连、TLS、首字节与总耗时。
          </p>
        </div>
        <div className={s.bizHeadActions}>
          <button
            type="button"
            className={s.secondaryBtn}
            aria-expanded={manageOpen}
            onClick={() => {
              if (!manageOpen && customSitesState?.sites) {
                setDraftSites(customSitesState.sites);
              }
              setManageOpen((v) => !v);
            }}
          >
            <SlidersHorizontal size={14} />
            {manageOpen ? "收起配置" : "自定义站点"}
          </button>
          {d && (
            <button
              type="button"
              className={s.secondaryBtn}
              disabled={busy || pending}
              title="从固定 VPS 刷新官方状态和出口响应"
              onClick={() => save({ action: "business" })}
            >
              出口状态复测
            </button>
          )}
          <button
            type="button"
            className={s.cta}
            disabled={busy || pending}
            onClick={handleProbeAll}
          >
            {probingCustom ? "并发探测中…" : "立即探测全部"}
          </button>
        </div>
      </div>

      {/* Collapsible Custom Site Manager */}
      {manageOpen && (
        <div className={s.siteManager}>
          <div className={s.siteManagerHead}>
            <strong>自定义探测站点（最多 24 个 · 仅公网 HTTPS · SSRF 防护）</strong>
            <span>已启用 {enabledDraftCount} / {draftSites.length}</span>
          </div>

          <div className={s.presetRow}>
            <span className={s.presetLabel}>一键添加常用站：</span>
            {BIZ_QUICK_PRESETS.map((p) => {
              const exists = draftSites.some((x) => x.name.toLowerCase() === p.name.toLowerCase());
              return (
                <button
                  key={p.name}
                  type="button"
                  className={s.presetChip}
                  disabled={exists || draftSites.length >= 24}
                  onClick={() =>
                    setDraftSites((prev) => [
                      ...prev,
                      { id: `preset-${p.name.toLowerCase()}-${Date.now()}`, ...p, enabled: true },
                    ])
                  }
                >
                  <Plus size={11} />
                  {p.name}
                </button>
              );
            })}
          </div>

          <div className={s.addSiteRow}>
            <input
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="站点名称（如 Cursor）"
              maxLength={32}
            />
            <input
              value={newUrl}
              onChange={(e) => setNewUrl(e.target.value)}
              placeholder="https://example.com/"
            />
            <Select
              value={newCat}
              onValueChange={(v) => setNewCat(v as BizCategory)}
            >
              <SelectTrigger
                className={s.siteCatSelect}
                size="sm"
                aria-label="站点分组"
              >
                <SelectValue placeholder="选择分组" />
              </SelectTrigger>
              <SelectContent align="end">
                <SelectItem value="global_ai">海外 AI</SelectItem>
                <SelectItem value="cn_ai">国产 AI</SelectItem>
                <SelectItem value="core">基础服务</SelectItem>
                <SelectItem value="custom">自定义</SelectItem>
              </SelectContent>
            </Select>
            <button type="button" className={s.secondaryBtn} onClick={handleAddCustomSite}>
              <Plus size={14} />
              添加
            </button>
          </div>

          <div className={s.siteChipList}>
            {draftSites.map((item) => (
              <div
                key={item.id}
                className={s.siteEditChip}
                data-on={item.enabled ? "true" : "false"}
              >
                <button
                  type="button"
                  className={s.siteToggleBtn}
                  onClick={() =>
                    setDraftSites((prev) =>
                      prev.map((x) => (x.id === item.id ? { ...x, enabled: !x.enabled } : x)),
                    )
                  }
                  title={item.enabled ? "点击停用此站点" : "点击启用此站点"}
                >
                  <i />
                  <span>{item.name}</span>
                </button>
                <button
                  type="button"
                  className={s.siteDelBtn}
                  title={`删除 ${item.name}`}
                  aria-label={`删除 ${item.name}`}
                  onClick={() => setDraftSites((prev) => prev.filter((x) => x.id !== item.id))}
                >
                  <X size={12} />
                </button>
              </div>
            ))}
          </div>

          <div className={s.siteManagerFoot}>
            <button
              type="button"
              className={s.secondaryBtn}
              disabled={savingSites}
              onClick={() => handleSaveSites(false)}
            >
              仅保存列表
            </button>
            <button
              type="button"
              className={s.cta}
              disabled={savingSites || probingCustom}
              onClick={() => handleSaveSites(true)}
            >
              {savingSites ? "保存中…" : "保存并立即探测"}
            </button>
          </div>
        </div>
      )}

      {d?.action === "business" &&
        ["expired", "failed"].includes(d.state ?? "") && (
          <div className={s.bizWarnNote}>
            本次出口状态复测未通过验证或已超时，保留最近一次有效探测结果。
          </div>
        )}

      {enriched.length ? (
        <>
          {/* 4-Card KPI Telemetry Summary */}
          <div className={s.bizKpiGrid}>
            <div className={s.bizKpi}>
              <span>最近探测源</span>
              <strong className={s.bizKpiRoute} title={enriched[0].routeName}>
                {prettyNode(enriched[0].routeName)}
              </strong>
              <small>{time(enriched[0].time)}</small>
            </div>
            <div className={s.bizKpi}>
              <span>站点连通概览</span>
              <strong>
                {respondedCount} / {enriched.length}
                <em>{Math.round((respondedCount / enriched.length) * 100)}%</em>
              </strong>
              <div className={s.bizKpiPills}>
                <span data-tone="ok">正常 {okCount}</span>
                {warnCount > 0 && <span data-tone="warn">受限 {warnCount}</span>}
                {failCount > 0 && <span data-tone="danger">超时 {failCount}</span>}
              </div>
            </div>
            <div className={s.bizKpi}>
              <span>海外 AI 均耗</span>
              <strong>{globalAiAvg != null ? `${globalAiAvg} ms` : "—"}</strong>
              <small>{catCounts.global_ai} 个海外站点</small>
            </div>
            <div className={s.bizKpi}>
              <span>国产 AI 均耗</span>
              <strong>{cnAiAvg != null ? `${cnAiAvg} ms` : "—"}</strong>
              <small>{catCounts.cn_ai} 个国产站点</small>
            </div>
          </div>

          {/* Interactive Filter, Sort & View Mode Toolbar */}
          <div className={s.bizToolbar}>
            <div className={s.segments} role="group" aria-label="按站点分类筛选">
              {(
                [
                  ["all", "全部", catCounts.all],
                  ["global_ai", "海外 AI", catCounts.global_ai],
                  ["cn_ai", "国产 AI", catCounts.cn_ai],
                  ["core", "基础服务", catCounts.core],
                  ["custom", "自定义", catCounts.custom],
                  ["issue", "受限/异常", catCounts.issue],
                ] as const
              )
                .filter(([k, , c]) => k === "all" || c > 0)
                .map(([k, label, count]) => (
                  <button
                    key={k}
                    type="button"
                    aria-pressed={catFilter === k}
                    onClick={() => setCatFilter(k)}
                  >
                    {label}
                    <em className={s.segCount}>{count}</em>
                  </button>
                ))}
            </div>

            <div className={s.bizToolbarRight}>
              <div className={s.segments} role="group" aria-label="排序方式">
                {(
                  [
                    ["group", "分组"],
                    ["fast", "最快"],
                    ["slow", "最慢"],
                  ] as const
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    aria-pressed={sortBy === k}
                    onClick={() => setSortBy(k)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className={s.segments} role="group" aria-label="视图切换">
                <button
                  type="button"
                  aria-pressed={viewMode === "cards"}
                  onClick={() => setViewMode("cards")}
                >
                  矩阵卡片
                </button>
                <button
                  type="button"
                  aria-pressed={viewMode === "waterfall"}
                  onClick={() => setViewMode("waterfall")}
                >
                  瀑布明细
                </button>
              </div>
            </div>
          </div>

          {viewMode === "cards" ? (
            <div className={s.bizSections}>
              {groupedSections.map((sec, secIdx) => {
                const showGroupHeader = catFilter === "all" && sortBy === "group";
                const secReachable = sec.items.filter((x) => x.tone !== "danger").length;
                return (
                  <div key={`${sec.cat}-${secIdx}`} className={s.bizSection}>
                    {showGroupHeader && (
                      <div className={s.bizSectionHead}>
                        <strong>{BIZ_CAT_LABELS[sec.cat]}</strong>
                        <span>
                          {secReachable} / {sec.items.length} 有响应
                        </span>
                        <i />
                      </div>
                    )}
                    <div
                      className={s.bizGrid}
                      data-cols={
                        sec.items.length <= 3 || sec.items.length === 6
                          ? "3"
                          : "4"
                      }
                    >
                      {sec.items.map((item) => {
                        const denom = Math.max(1, item.total);
                        const wConn = item.code ? (item.segConnect / denom) * 100 : 0;
                        const wTls = item.code ? (item.segTls / denom) * 100 : 0;
                        const wTtfb = item.code ? (item.segTtfb / denom) * 100 : 0;
                        const wTx = item.code ? Math.max(2, (item.segTransfer / denom) * 100) : 0;
                        const speedTone = !item.code
                          ? "danger"
                          : item.total <= 500
                            ? "ok"
                            : item.total <= 1200
                              ? "normal"
                              : "warn";
                        const codeHint = BIZ_CODE_HINTS[item.code];
                        return (
                          <article
                            key={item.site}
                            className={s.bizTile}
                            data-tone={item.tone}
                          >
                            <div className={s.bizTileTop}>
                              <span
                                className={s.bizMonogram}
                                style={{
                                  background: `color-mix(in srgb, ${item.meta.color} 13%, var(--card))`,
                                  color: item.meta.color,
                                  borderColor: `color-mix(in srgb, ${item.meta.color} 28%, transparent)`,
                                }}
                              >
                                {item.meta.short}
                              </span>
                              <div className={s.bizSiteMeta}>
                                <strong>{item.site}</strong>
                                <small>{item.meta.domain}</small>
                              </div>
                              <span className={s.httpPill} data-tone={item.tone}>
                                <i />
                                {item.code || "超时"}
                                {codeHint ? `·${codeHint}` : ""}
                              </span>
                            </div>

                            <div className={s.bizHeroRow}>
                              <strong className={s.bizTotalMs} data-speed={speedTone}>
                                {item.code ? (item.total === 0 ? "<1 ms" : `${item.total} ms`) : "未响应"}
                              </strong>
                              <span
                                className={s.ratioPill}
                                data-tone={
                                  item.count > 0 && item.ok === item.count
                                    ? "ok"
                                    : item.ok > 0
                                      ? "warn"
                                      : "danger"
                                }
                                title={`累计成功 ${item.ok} / ${item.count} 次`}
                              >
                                累计 {item.rate}%
                              </span>
                            </div>

                            <div
                              className={s.wfMiniTrack}
                              title={
                                item.code
                                  ? `TCP ${fmtStage(item.code, item.connect)} · TLS ${fmtStage(item.code, item.tls)} · 首字节 ${fmtStage(item.code, item.ttfb)} · 总耗时 ${fmtStage(item.code, item.total)}`
                                  : "探测超时，未收到响应"
                              }
                            >
                              {item.code > 0 && (
                                <>
                                  {wConn > 0 && <span className={s.wfConn} style={{ width: `${wConn}%` }} />}
                                  {wTls > 0 && <span className={s.wfTls} style={{ width: `${wTls}%` }} />}
                                  {wTtfb > 0 && <span className={s.wfTtfb} style={{ width: `${wTtfb}%` }} />}
                                  <span className={s.wfTx} style={{ width: `${wTx}%` }} />
                                </>
                              )}
                            </div>

                            <div className={s.bizStages}>
                              <span>TLS {fmtStage(item.code, item.tls)}</span>
                              <span>首字节 {fmtStage(item.code, item.ttfb)}</span>
                              <span>
                                {item.ok}/{item.count}
                              </span>
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className={s.scroll}>
              <table>
                <thead>
                  <tr>
                    {[
                      "站点",
                      "HTTP",
                      "阶段耗时瀑布（统一比例）",
                      "TCP",
                      "TLS",
                      "首字节",
                      "总耗时",
                      "累计成功",
                    ].map((k) => (
                      <th key={k}>{k}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((item) => {
                    const codeHint = BIZ_CODE_HINTS[item.code];
                    const scale = (v: number) =>
                      item.code ? Math.min(100, (v / maxTotal) * 100) : 0;
                    return (
                      <tr key={item.site}>
                        <th>
                          <span className={s.wfSiteCell}>
                            <i
                              className={s.wfSiteDot}
                              style={{ background: item.meta.color }}
                            />
                            {item.site}
                          </span>
                        </th>
                        <td>
                          <span className={s.httpPill} data-tone={item.tone}>
                            <i />
                            {item.code || "未响应"}
                            {codeHint ? ` · ${codeHint}` : ""}
                          </span>
                        </td>
                        <td className={s.wfBarCell}>
                          <div className={s.wfTableTrack}>
                            {item.code > 0 && (
                              <>
                                <span
                                  className={s.wfConn}
                                  style={{ width: `${scale(item.segConnect)}%` }}
                                />
                                <span
                                  className={s.wfTls}
                                  style={{ width: `${scale(item.segTls)}%` }}
                                />
                                <span
                                  className={s.wfTtfb}
                                  style={{ width: `${scale(item.segTtfb)}%` }}
                                />
                                <span
                                  className={s.wfTx}
                                  style={{ width: `${Math.max(1.5, scale(item.segTransfer))}%` }}
                                />
                              </>
                            )}
                          </div>
                        </td>
                        <td>{fmtStage(item.code, item.connect)}</td>
                        <td>{fmtStage(item.code, item.tls)}</td>
                        <td>{fmtStage(item.code, item.ttfb)}</td>
                        <td>
                          <strong>{fmtStage(item.code, item.total)}</strong>
                        </td>
                        <td>
                          <span
                            className={s.ratioPill}
                            data-tone={
                              item.count > 0 && item.ok === item.count
                                ? "ok"
                                : item.ok > 0
                                  ? "warn"
                                  : "danger"
                            }
                          >
                            {item.ok} / {item.count}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <div className={s.bizLegend}>
            <div className={s.bizLegendItems}>
              <span>
                <i className={s.wfConn} />
                TCP 建连
              </span>
              <span>
                <i className={s.wfTls} />
                TLS 握手
              </span>
              <span>
                <i className={s.wfTtfb} />
                等待首字节
              </span>
              <span>
                <i className={s.wfTx} />
                传输完成
              </span>
            </div>
            <small>
              收到 HTTP 状态码即表示站点可达；401 / 403 / 405 / 429 多为站方风控或不支持 HEAD，不等于线路中断。
            </small>
          </div>
        </>
      ) : (
        <div className={s.tlEmpty}>
          <Activity size={16} />
          <span>待探测 · 覆盖 ChatGPT、Claude、Gemini、DeepSeek、Grok、Qwen、Kimi 等 16 个 AI 与核心站点</span>
        </div>
      )}
    </section>
  );
}
function Security({ live, d }: { live: Live; d?: Pilot }) {
  const qc = useQueryClient();
  const [backingUp, setBackingUp] = useState(false);
  const backups = live.opsMeta?.backups;
  const audit = live.opsMeta?.audit ?? [];

  const handleRunBackup = async () => {
    setBackingUp(true);
    try {
      const res = await api.post("/api/smartrealm/overview", {
        action: "run_backup",
      });
      if (res.data?.ok) {
        toast.success("已立即完成加密快照备份");
        await qc.invalidateQueries({ queryKey: ["sr-overview"] });
      } else {
        toast.error(res.data?.detail || "备份执行失败");
      }
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || "备份执行失败");
    } finally {
      setBackingUp(false);
    }
  };

  return (
    <>
      <section className={s.panel}>
        <h2>
          <ShieldCheck />
          固定出口校验
        </h2>
        <Metrics
          items={[
            ["目标 IPv4", target],
            [
              "代理分流规则",
              d && live.time - d.received < 130 ? "仅 SmartRealm" : "待上报",
            ],
            [
              "本机代理出口",
              d && live.time - d.received < 130 ? d.ip : "暂无近期数据",
            ],
            [
              "服务器出口",
              live.network && live.time - live.network.time <= 420
                ? live.network.ip || "探测失败"
                : "待更新",
            ],
          ]}
        />
        <p>
          {d ? "上报于 " + time(d.received) + " · " + d.node : "尚未接入设备"}
          。切换后检查出口，验证失败尝试回退。仅验证代理路径，不代表系统 DNS 或
          IPv6 已通过防泄漏检查。
        </p>
        {Object.keys(live.certs ?? {}).length > 0 && (
          <div className={s.certGrid}>
            {Object.entries(live.certs ?? {}).map(([name, t]) => {
              const daysLeft = t
                ? Math.max(0, Math.floor((t - live.time) / 86400))
                : null;
              const tone = !t
                ? "danger"
                : daysLeft !== null && daysLeft < 14
                  ? "warn"
                  : "ok";
              const expiry = t
                ? new Date(t * 1000).toLocaleDateString("zh-CN", {
                    year: "numeric",
                    month: "2-digit",
                    day: "2-digit",
                  })
                : "";
              return (
                <div className={s.certCard} data-tone={tone} key={name}>
                  <span className={s.certIcon} data-tone={tone}>
                    {tone === "ok" ? (
                      <ShieldCheck size={16} />
                    ) : (
                      <ShieldAlert size={16} />
                    )}
                  </span>
                  <div className={s.certMeta}>
                    <strong>{name}</strong>
                    <small>
                      {t ? `TLS 有效期至 ${expiry}` : "TLS 证书校验失败"}
                    </small>
                  </div>
                  <span className={s.certBadge} data-tone={tone}>
                    {t ? `剩余 ${daysLeft} 天` : "异常"}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </section>
      {live.host && backups && (
        <section className={s.panel}>
          <div className={s.row}>
            <h2>
              <Database />
              加密快照备份保障
            </h2>
            <button
              type="button"
              className={s.secondaryBtn}
              disabled={backingUp}
              onClick={() => void handleRunBackup()}
            >
              <RefreshCw
                size={13}
                className={backingUp ? "animate-spin" : ""}
              />
              {backingUp ? "正在备份…" : "立即手动备份"}
            </button>
          </div>
          <Metrics
            items={[
              ["备份状态", backups.ok ? "健康 · 每日自动加密" : "待检查"],
              ["保留快照数", `${backups.count} 份 (.tar.gz.enc)`],
              [
                "最近备份时间",
                backups.latestTime ? time(backups.latestTime) : "暂无",
              ],
              [
                "最新包体积",
                backups.latestBytes
                  ? `${(backups.latestBytes / 1024).toFixed(0)} KiB`
                  : "—",
              ],
            ]}
          />
          {backups.files.length > 0 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 10 }}>
              {backups.files.slice(0, 5).map((f) => (
                <span
                  key={f.name}
                  style={{
                    fontSize: 11.5,
                    fontFamily: "var(--font-mono, monospace)",
                    padding: "3px 8px",
                    borderRadius: 8,
                    border: "1px solid var(--border)",
                    background: "var(--muted)",
                    color: "var(--muted-foreground)",
                  }}
                >
                  {f.name} · {(f.bytes / 1024).toFixed(0)}K
                </span>
              ))}
            </div>
          )}
        </section>
      )}
      {live.host && audit.length > 0 && (
        <section className={s.panel}>
          <h2>
            <Lock />
            安全与登录审计
          </h2>
          <p>
            实时汇总面板登录（含 2FA 校验）、管理员敏感操作与外部非法路径探测拦截记录。
          </p>
          <div
            style={{
              marginTop: 10,
              display: "grid",
              gap: 6,
              maxHeight: 280,
              overflowY: "auto",
            }}
          >
            {audit.slice(0, 18).map((ev, idx) => {
              const badgeMap = {
                login_ok: { text: "登录成功", bg: "rgba(16,185,129,.12)", fg: "#047857" },
                login_fail: { text: "登录失败", bg: "rgba(239,68,68,.14)", fg: "#b91c1c" },
                admin: { text: "管理操作", bg: "rgba(59,130,246,.12)", fg: "#1d4ed8" },
                security: { text: "扫描拦截", bg: "rgba(245,158,11,.14)", fg: "#b45309" },
              }[ev.kind];
              return (
                <div
                  key={`${ev.time}-${idx}`}
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    padding: "6px 10px",
                    borderRadius: 9,
                    border: "1px solid var(--border)",
                    fontSize: 12,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                    <span
                      style={{
                        padding: "1px 7px",
                        borderRadius: 999,
                        fontSize: 11,
                        fontWeight: 600,
                        background: badgeMap.bg,
                        color: badgeMap.fg,
                        flexShrink: 0,
                      }}
                    >
                      {badgeMap.text}
                    </span>
                    {ev.username && <strong>{ev.username}</strong>}
                    <span style={{ color: "var(--muted-foreground)", overflow: "hidden", textOverflow: "ellipsis" }}>
                      {ev.detail}
                    </span>
                  </div>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 10,
                      fontSize: 11,
                      fontFamily: "var(--font-mono, monospace)",
                      color: "var(--muted-foreground)",
                    }}
                  >
                    {ev.ip && <span>{ev.ip}</span>}
                    <span>{ev.time}</span>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}
      <Timeline
        events={
          d?.dispatch.events.filter((e) =>
            ["exit", "verified", "changed", "rollback"].includes(e.kind),
          ) ?? []
        }
        allEvents={d?.dispatch.events}
        currentNode={d?.node}
        nowSec={live.time}
      />
    </>
  );
}
function VpsBillingCard({ billing }: { billing?: VpsBillingState }) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const cfg = billing?.config;
  const cyc = billing?.cycle;
  const [draft, setDraft] = useState({
    quotaGb: String(cfg?.quotaGb ?? 500),
    resetDay: String(cfg?.resetDay ?? 24),
    annualCost: String(cfg?.annualCost ?? 55.82),
    currency: cfg?.currency ?? "USD",
    renewalDate: cfg?.renewalDate ?? "2027-10-24",
    baseUsedGb: String(cfg?.baseUsedGb ?? 0),
  });

  useEffect(() => {
    if (cfg && !editing) {
      setDraft({
        quotaGb: String(cfg.quotaGb),
        resetDay: String(cfg.resetDay),
        annualCost: String(cfg.annualCost),
        currency: cfg.currency,
        renewalDate: cfg.renewalDate,
        baseUsedGb: String(cfg.baseUsedGb),
      });
    }
  }, [cfg, editing]);

  if (!cyc) return null;
  const statusLabel =
    cyc.status === "ok"
      ? "余量充裕"
      : cyc.status === "warn"
        ? "增速偏高"
        : "预计超配额";
  const actualPct = Math.min(100, Math.max(0, cyc.pct));
  const projPct = Math.min(100, Math.max(actualPct, cyc.projectedPct));
  const monthlyCost = cyc.annualCost > 0 ? cyc.annualCost / 12 : 0;

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await api.post(
        "/api/smartrealm/overview",
        {
          action: "vps_billing_save",
          billing: {
            quotaGb: Number(draft.quotaGb) || 500,
            resetDay: Number(draft.resetDay) || 24,
            annualCost: Number(draft.annualCost) || 0,
            currency: draft.currency,
            renewalDate: draft.renewalDate.trim(),
            baseUsedGb: Number(draft.baseUsedGb) || 0,
          },
        },
        { timeout: 10000 },
      );
      if (!res.data?.ok) throw new Error(res.data?.detail || "保存失败");
      toast.success("VPS 账单周期参数已保存");
      setEditing(false);
      await qc.invalidateQueries({ queryKey: ["sr-overview"] });
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || err?.message || "保存失败");
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className={`${s.panel} ${s.vpsCard}`}>
      <div className={s.row}>
        <div className={s.vpsHeadLeft}>
          <h2>
            <Gauge />
            落地 VPS 周期用量与成本预测
          </h2>
          <span className={s.vpsCycleTag}>
            {cyc.cycleStart} ~ {cyc.cycleEnd} · 每月 {cyc.resetDay} 日重置
          </span>
          <span className={s.vpsStatusPill} data-tone={cyc.status}>
            {statusLabel}
          </span>
        </div>
        <button
          type="button"
          className={s.secondaryBtn}
          onClick={() => setEditing((v) => !v)}
        >
          <Pencil size={13} />
          {editing ? "收起设置" : "校准账单参数"}
        </button>
      </div>

      <Metrics
        items={[
          ["本周期已用 / 配额", `${cyc.usedGb.toFixed(2)} / ${cyc.quotaGb} GB`],
          ["实测日均增速", `${cyc.dailyAvgGb.toFixed(2)} GB / 天`],
          [
            `预计本周期总消耗（剩 ${cyc.daysLeft.toFixed(1)} 天）`,
            `${cyc.projectedGb.toFixed(1)} GB (${cyc.projectedPct.toFixed(0)}%)`,
          ],
          [
            cyc.renewalDate
              ? `年付续费（${cyc.renewalDate}）`
              : "服务器年付成本",
            cyc.annualCost > 0
              ? `${cyc.currency === "USD" ? "$" : cyc.currency + " "}${cyc.annualCost.toFixed(2)}/年${cyc.daysToRenew != null ? ` · 剩 ${cyc.daysToRenew} 天` : ""}`
              : "未设置",
          ],
        ]}
      />

      <div className={s.vpsProgressWrap}>
        <div className={s.vpsProgressHead}>
          <span>
            实际已用 <strong>{cyc.pct.toFixed(1)}%</strong>（剩余{" "}
            {cyc.remainGb.toFixed(2)} GB）
          </span>
          <span>
            按当前速率预计月底达 <strong>{cyc.projectedPct.toFixed(0)}%</strong>
            {monthlyCost > 0
              ? ` · 折合 ${cyc.currency === "USD" ? "$" : ""}${monthlyCost.toFixed(2)}/月`
              : ""}
          </span>
        </div>
        <div className={s.vpsBarTrack}>
          <div
            className={s.vpsBarProjected}
            data-tone={cyc.status}
            style={{ width: `${projPct}%` }}
            title={`预计本周期总消耗 ${cyc.projectedGb.toFixed(1)} GB (${cyc.projectedPct.toFixed(1)}%)`}
          />
          <div
            className={s.vpsBarActual}
            data-tone={cyc.status}
            style={{ width: `${actualPct}%` }}
            title={`当前已用 ${cyc.usedGb.toFixed(2)} GB (${cyc.pct.toFixed(1)}%)`}
          />
        </div>
        {cyc.topSubs.length > 0 && (() => {
          const sampledSum = cyc.topSubs.reduce((acc, x) => acc + x.gb, 0);
          return (
            <div className={s.vpsTopSubs}>
              <span>本周期采样构成与月成本分摊：</span>
              {cyc.topSubs.map((sub) => {
                const share = sampledSum > 0 ? sub.gb / sampledSum : 0;
                const estShareCost = monthlyCost > 0 ? monthlyCost * share : 0;
                return (
                  <span key={sub.name} className={s.vpsSubChip}>
                    {sub.name} <b>{sub.gb.toFixed(2)} GB</b>
                    {sampledSum > 0 && (
                      <small style={{ opacity: 0.78, marginLeft: 4 }}>
                        ({(share * 100).toFixed(0)}%
                        {estShareCost > 0.01
                          ? ` · ≈${cyc.currency === "USD" ? "$" : ""}${estShareCost.toFixed(2)}/月`
                          : ""})
                      </small>
                    )}
                  </span>
                );
              })}
              {cyc.baseUsedGb > 0 && (
                <span className={s.vpsSubChip}>
                  历史校准基准 <b>+{cyc.baseUsedGb.toFixed(2)} GB</b>
                </span>
              )}
            </div>
          );
        })()}
      </div>

      {editing && (
        <form className={s.vpsEditForm} onSubmit={handleSave}>
          <label>
            月流量配额 (GB)
            <input
              type="number"
              step="1"
              min="1"
              value={draft.quotaGb}
              onChange={(e) =>
                setDraft((d) => ({ ...d, quotaGb: e.target.value }))
              }
            />
          </label>
          <label>
            每月重置日 (1–28)
            <input
              type="number"
              min="1"
              max="28"
              value={draft.resetDay}
              onChange={(e) =>
                setDraft((d) => ({ ...d, resetDay: e.target.value }))
              }
            />
          </label>
          <label>
            本周期校准基准 (GB)
            <input
              type="number"
              step="0.01"
              min="0"
              value={draft.baseUsedGb}
              onChange={(e) =>
                setDraft((d) => ({ ...d, baseUsedGb: e.target.value }))
              }
            />
          </label>
          <label>
            年付费用 ({draft.currency})
            <input
              type="number"
              step="0.01"
              min="0"
              value={draft.annualCost}
              onChange={(e) =>
                setDraft((d) => ({ ...d, annualCost: e.target.value }))
              }
            />
          </label>
          <label>
            下次续费日期
            <input
              type="date"
              value={draft.renewalDate}
              onChange={(e) =>
                setDraft((d) => ({ ...d, renewalDate: e.target.value }))
              }
            />
          </label>
          <div className={s.vpsEditActions}>
            <button type="submit" className={s.cta} disabled={saving}>
              {saving ? "保存中…" : "保存账单参数"}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

function Supplier({ v, live }: { v: Vendor; live: Live }) {
  const [price, set] = useState(String(v.price.price ?? "")),
    [currency, unit] = useState(v.price.currency ?? "CNY"),
    { pending, save } = useSave();
  const lines = live.network?.lines.filter((l) => l.provider === v.name) ?? [],
    used = v.used;
  const pct =
    used != null && v.total > 0
      ? Math.min(100, Math.max(0, (used / v.total) * 100))
      : null;
  const pctTone =
    pct == null ? "ok" : pct >= 90 ? "danger" : pct >= 75 ? "warn" : "ok";
  return (
    <section className={s.panel}>
      <div className={s.row}>
        <h2>
          <Wallet />
          {v.name}
        </h2>
        <span className={s.syncPill}>
          <Clock3 size={12} />
          {v.auto_update ? "自动同步" : "手动同步"} ·{" "}
          {v.last_sync_at
            ? new Date(v.last_sync_at).toLocaleString("zh-CN", {
                month: "2-digit",
                day: "2-digit",
                hour: "2-digit",
                minute: "2-digit",
              })
            : "未同步"}
        </span>
      </div>
      <Metrics
        items={[
          ["套餐用量", used == null ? "未提供" : fmt(used / gb)],
          ["套餐总量", v.total ? fmt(v.total / gb) : "未提供"],
          [
            "服务器探测可达",
            lines.length
              ? lines.filter((l) => l.ms !== null).length + " / " + lines.length
              : "待探测",
          ],
          ["到期日", v.expire ? String(v.expire).slice(0, 10) : "未提供"],
        ]}
      />
      {used != null && v.total > 0 && pct != null && (
        <div className={s.quotaBlock}>
          <div className={s.quotaHead}>
            <span className={s.quotaPct} data-tone={pctTone}>
              已用 {pct.toFixed(1)}%
            </span>
            <span className={s.quotaRemain}>
              剩余 {fmt(Math.max(0, v.total - used) / gb)}
            </span>
            <span className={s.quotaDays}>
              {v.days != null
                ? `预计可用 ${v.days} 天`
                : "等待更多用量样本"}
            </span>
          </div>
          <div
            className={s.quotaTrack}
            role="progressbar"
            aria-valuenow={Math.round(pct)}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label={`${v.name} 套餐用量进度`}
          >
            <span
              className={s.quotaFill}
              data-tone={pctTone}
              style={{ width: `${Math.max(pct, 1.5)}%` }}
            />
          </div>
        </div>
      )}
      <div className={`${s.fields} ${s.controlStrip}`}>
        <label>
          本周期费用
          <input
            type="number"
            min="0"
            max="100000"
            placeholder="未录入"
            value={price}
            onChange={(e) => set(e.target.value)}
          />
        </label>
        <Picker
          label="币种"
          value={currency}
          change={unit}
          options={[
            ["CNY", "CNY"],
            ["USD", "USD"],
          ]}
        />
        <button
          className={s.cta}
          disabled={pending || !price || +price < 0 || +price > 100000}
          onClick={() =>
            save({ action: "cost", price: +price, currency, provider: v.name })
          }
        >
          保存费用
        </button>
        {v.price.price != null && !!used && (
          <span className={s.unitPrice}>
            已用单价 {((v.price.price * gb) / used).toFixed(2)}{" "}
            {v.price.currency} / GiB
          </span>
        )}
      </div>
    </section>
  );
}
function totals(live: Live, id: number) {
  const today = Math.floor((live.time / 3600 + 8) / 24) * 24 - 8;
  return [1, 7, 30].map((days) =>
    (live.clients[id]?.history ?? []).reduce(
      (a, [t, u, d]) => a + (t >= today - 24 * (days - 1) ? (u + d) / gb : 0),
      0,
    ),
  );
}
function AliasEditor({ d, user }: { d: Device; user: string }) {
  const legacy = user + ":alias:" + d.device;
  const [name, set] = useState(d.alias ?? localStorage.getItem(legacy) ?? "");
  const { save, pending } = useSave();
  return (
    <div className={s.alias}>
      <label>
        设备别名
        <input
          value={name}
          placeholder={d.displayName}
          maxLength={32}
          onChange={(e) => set(e.target.value)}
        />
      </label>
      <button
        className={s.cta}
        disabled={pending || name.trim() === (d.alias ?? "")}
        onClick={async () => {
          if (
            await save({
              action: "alias",
              device: d.device,
              alias: name.trim(),
            })
          )
            localStorage.removeItem(legacy);
        }}
      >
        保存别名
      </button>
      <span className={s.deviceIdBadge} title={`设备短 ID：${d.device}`}>
        ID · {d.device}
      </span>
    </div>
  );
}
function Personal({
  live,
  rows,
  user,
}: {
  live: Live;
  rows: Row[];
  user: string;
}) {
  const [id, select] = useState(rows[0].id),
    r = rows.find((x) => x.id === id) ?? rows[0],
    c = live.clients[r.id];
  const [today, week, month] = totals(live, r.id);
  return (
    <>
      <section className={s.panel}>
        <div className={s.row}>
          <h2>
            <Wallet />
            个人用量
          </h2>
          {rows.length === 1 ? (
            <strong>{r.name}</strong>
          ) : (
            <Picker
              label="订阅"
              value={String(r.id)}
              change={(v) => select(+v)}
              options={rows.map((x) => [String(x.id), x.name])}
            />
          )}
        </div>
        <Metrics
          items={[
            ["今天", fmt(today)],
            ["近 7 天", fmt(week)],
            ["近 30 天", fmt(month)],
            ["订阅累计", fmt(r.total)],
          ]}
        />
        <p>
          按 UTC+8 自然日汇总，仅包含
          {c?.started
            ? new Date(c.started * 1000).toLocaleString() + " 起的"
            : ""}
          已采集时段。
        </p>
        <div className={`${s.fields} ${s.controlStrip}`}>
          <label>
            近 30 天预算（GiB）
            <input
              key={r.id}
              type="number"
              min="0"
              placeholder="不限制"
              defaultValue={
                localStorage.getItem(user + ":budget:" + r.id) ?? ""
              }
              onChange={(e) =>
                localStorage.setItem(
                  user + ":budget:" + r.id,
                  +e.target.value > 0 ? e.target.value : "",
                )
              }
            />
          </label>
          {c?.devices?.map((d) => (
            <AliasEditor
              key={JSON.stringify([user, d.device, d.alias])}
              d={d}
              user={user}
            />
          ))}
        </div>
        <p>
          别名保存在当前账号，跨浏览器同步。预算仅保存在此浏览器，超额时提醒。
        </p>
      </section>
      <Trends data={live} id={r.id} name={r.name} />
    </>
  );
}
function alerts(live: Live, rows: Row[], user: string) {
  const a = new Set<string>();
  for (const r of rows) {
    const [today, week, month] = totals(live, r.id),
      limit = Number(localStorage.getItem(user + ":budget:" + r.id));
    if (limit > 0 && month >= limit)
      a.add(r.name + " · 近 30 天已超过 " + limit + " GiB 预算");
    const c = live.clients[r.id];
    if (
      c?.started &&
      live.time - c.started > 7 * 86400 &&
      today > ((week - today) / 6) * 3 &&
      today > 1
    )
      a.add(r.name + " · 今日用量超过前六日均值的三倍");
    for (const d of c?.devices ?? []) {
      const who = r.name + " · " + (d.displayName || "Mac");
      const isOnline = d.received > 0 && live.time - d.received <= 130;
      if (isOnline && d.ip && d.ip !== target)
        a.add(who + " · 出口不匹配 " + d.ip);
      const scoreEntries = Object.entries(d.scores ?? {});
      const totalScored = scoreEntries.length;
      const tripped = scoreEntries
        .filter(([, x]) => x.until)
        .map(([n]) => prettyNode(n));
      const activeBroken = Boolean(d.node && d.scores?.[d.node]?.until);
      const widespreadBroken =
        tripped.length >= Math.max(5, Math.ceil(totalScored * 0.3)) ||
        (totalScored > 0 && totalScored - tripped.length <= 3);
      if (isOnline && tripped.length && (activeBroken || widespreadBroken)) {
        const listText =
          tripped.length <= 2
            ? tripped.join("、")
            : `${tripped.slice(0, 2).join("、")} 等 ${tripped.length} 条`;
        const activeText = activeBroken
          ? `（当前主用线路 ${prettyNode(d.node!)} 异常）`
          : d.node
            ? `（当前由 ${prettyNode(d.node)} 执飞，可用备份仅剩 ${Math.max(0, totalScored - tripped.length)} 条）`
            : "";
        a.add(`${who} · 线路大面积熔断 ${listText}${activeText}`);
      }
    }
  }
  if (live.host && live.host.disk[0] > 0.9 * live.host.disk[1])
    a.add("磁盘占用超过 90%");
  if (
    live.host &&
    !rows.some((r) => live.clients[r.id]?.devices?.length) &&
    rows.some((r) => r.id === 1)
  )
    a.add("Mac 试点 · 暂无设备上报");
  if (!live.network || live.time - live.network.time > 420)
    a.add("线路和出口数据待更新");
  else if (!live.network.ip) a.add("服务器出口检测失败");
  else if (live.network.ip !== target)
    a.add("服务器出口异常 · " + live.network.ip);
  for (const [name, t] of Object.entries(live.certs ?? {}))
    if (!t || t - live.time < 14 * 86400)
      a.add(name + (t ? " · 证书剩余不足 14 天" : " · 证书验证失败"));
  for (const [name, ok] of Object.entries(live.host?.services ?? {}))
    if (!ok) a.add(name + " · 服务状态异常");
  for (const v of live.vendors ?? []) {
    const lines = live.network?.lines.filter((l) => l.provider === v.name);
    if (
      lines?.length &&
      live.network &&
      live.time - live.network.time <= 420 &&
      lines.every((l) => l.ms === null)
    )
      a.add(v.name + " · 服务器探测全部失败");
    if (v.total && v.used != null && v.used >= 0.9 * v.total)
      a.add(v.name + " · 套餐用量已达到 90%");
    if (v.expire && Date.parse(v.expire) / 1000 - live.time < 7 * 86400)
      a.add(v.name + " · 套餐即将或已经到期");
  }
  return [...a];
}
const icons = [
  LayoutDashboard,
  Route,
  History,
  ShieldCheck,
  Wallet,
  Bell,
];
const pages = [
  "总览",
  "智能调度",
  "决策时间轴",
  "链路与安全",
  "用量与成本",
  "告警中心",
];
function icon(n: number) {
  const Icon = icons[n];
  return <Icon size={15} />;
}
function TimelinePulse({
  events,
  deviceName,
  currentNode,
  nowSec,
  onOpenFull,
}: {
  events: EventRow[];
  deviceName?: string;
  currentNode?: string;
  nowSec: number;
  onOpenFull: () => void;
}) {
  const key = events.filter((e) => eventSeverity(e.kind).code !== "P3");
  const items = (key.length ? key : foldHeartbeats(events)).slice(0, 10);
  const total = items.length;

  const [activeIdx, setActiveIdx] = useState(0);
  const [paused, setPaused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const wheelLockRef = useRef(0);

  useEffect(() => {
    if (activeIdx >= total && total > 0) setActiveIdx(0);
  }, [activeIdx, total]);

  const autoPlaying = total > 1 && !paused && !hovered;

  useEffect(() => {
    if (!autoPlaying) return;
    const timer = window.setInterval(() => {
      setActiveIdx((prev) => (prev + 1) % total);
    }, 4500);
    return () => window.clearInterval(timer);
  }, [autoPlaying, total]);

  if (!total) return null;

  const p0Count = events.filter((e) => eventSeverity(e.kind).code === "P0").length;
  const p1Count = events.filter((e) => eventSeverity(e.kind).code === "P1").length;
  const p2Count = events.filter((e) => eventSeverity(e.kind).code === "P2").length;

  const safeIdx = activeIdx % total;
  const current = items[safeIdx];
  const sev = eventSeverity(current.kind);
  const ctx = resolveFailoverContext(events, current, currentNode);
  const remainMin = current.until ? Math.ceil((current.until - nowSec) / 60) : 0;

  const step = (delta: number) => {
    if (total <= 1) return;
    setActiveIdx((prev) => (prev + delta + total) % total);
  };

  const handleWheel = (ev: React.WheelEvent<HTMLDivElement>) => {
    if (total <= 1) return;
    // Only intercept horizontal swipe/wheel so normal vertical page scroll is never hijacked
    if (Math.abs(ev.deltaX) < 12 || Math.abs(ev.deltaX) <= Math.abs(ev.deltaY)) return;
    const now = Date.now();
    if (now - wheelLockRef.current < 260) return;
    wheelLockRef.current = now;
    step(ev.deltaX > 0 ? 1 : -1);
  };

  return (
    <section
      className={s.pulseCard}
      aria-label="近期关键决策动态"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onWheel={handleWheel}
    >
      <div className={s.pulseHead}>
        <div className={s.pulseTitle}>
          <History size={16} />
          <strong>决策时间轴 · 近期动态</strong>
          {deviceName && <span className={s.pulseDevice}>{deviceName}</span>}
          <div className={s.pulseCounts}>
            {p0Count > 0 && <span className={s.tlSevBadge} data-tone="danger">P0 {p0Count}</span>}
            {p1Count > 0 && <span className={s.tlSevBadge} data-tone="switch">P1 {p1Count}</span>}
            {p2Count > 0 && <span className={s.tlSevBadge} data-tone="ok">P2 {p2Count}</span>}
          </div>
        </div>
        <div className={s.pulseActions}>
          {total > 1 && (
            <div className={s.pulseControls} role="group" aria-label="轮播控制">
              <button
                type="button"
                className={s.pulseNavBtn}
                title="上一条"
                aria-label="上一条动态"
                onClick={() => step(-1)}
              >
                <ChevronLeft size={14} />
              </button>
              <span className={s.pulseCounter}>
                {safeIdx + 1} / {total}
              </span>
              <button
                type="button"
                className={s.pulseNavBtn}
                title="下一条"
                aria-label="下一条动态"
                onClick={() => step(1)}
              >
                <ChevronRight size={14} />
              </button>
              <button
                type="button"
                className={s.pulseNavBtn}
                data-active={paused ? "true" : undefined}
                title={paused ? "继续自动轮播" : "暂停自动轮播"}
                aria-label={paused ? "继续自动轮播" : "暂停自动轮播"}
                onClick={() => setPaused((v) => !v)}
              >
                {paused ? <Play size={12} /> : <Pause size={12} />}
              </button>
            </div>
          )}
          <button type="button" className={s.pulseMoreBtn} onClick={onOpenFull}>
            完整时间轴与分级筛选
            <ArrowRight size={13} />
          </button>
        </div>
      </div>

      {/* Active Carousel Slide */}
      <div className={s.pulseStage}>
        <div
          key={`${current.time}-${current.kind}-${safeIdx}`}
          className={`${s.pulseRow} ${s.pulseSlide}`}
          data-tone={sev.tone}
        >
          <span className={s.tlSevBadge} data-tone={sev.tone}>
            {sev.code} {sev.label}
          </span>
          <strong>{eventHeadline(current)}</strong>
          {ctx?.mode === "failover" && (
            <span className={s.tlChip} data-kind="ok">
              已容灾至 {prettyNode(ctx.node)}
            </span>
          )}
          {ctx?.mode === "unaffected" && (
            <span className={s.tlChip} data-kind="ok">
              仍由 {prettyNode(ctx.node)} 执飞
            </span>
          )}
          {current.kind === "open" && current.until && remainMin > 0 && (
            <span className={s.pulseNode}>剩 {remainMin} 分钟解封</span>
          )}
          {current.ip && <span className={s.pulseIp}>{current.ip}</span>}
          <time>{clockShort(current.time)}</time>
        </div>
        {total > 1 && (
          <div className={s.pulseProgressTrack} aria-hidden="true">
            <span
              key={`bar-${safeIdx}-${autoPlaying ? "run" : "hold"}`}
              className={s.pulseProgressBar}
              data-playing={autoPlaying ? "true" : "false"}
            />
          </div>
        )}
      </div>

      {/* Interactive Mouse-Selectable Event Pill Strip */}
      {total > 1 && (
        <div className={s.pulseRail} role="tablist" aria-label="切换近期动态">
          {items.map((item, idx) => {
            const itemSev = eventSeverity(item.kind);
            const active = idx === safeIdx;
            return (
              <button
                key={`pill-${item.time}-${item.kind}-${idx}`}
                type="button"
                role="tab"
                aria-selected={active}
                className={s.pulsePill}
                data-active={active ? "true" : undefined}
                data-tone={itemSev.tone}
                title={`${clockShort(item.time)} · ${eventHeadline(item)}`}
                onClick={() => setActiveIdx(idx)}
              >
                <span className={s.pulsePillDot} data-tone={itemSev.tone} />
                <span className={s.pulsePillTime}>{clockShort(item.time)}</span>
                <span className={s.pulsePillLabel}>{itemSev.label}</span>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}

function DeviceFleetBar({
  live,
  rows,
  pilots,
  active,
  username,
  onChoose,
}: {
  live: Live;
  rows: Row[];
  pilots: Pilot[];
  active?: Pilot;
  username: string;
  onChoose: (id: string) => void;
}) {
  const qc = useQueryClient();
  const { save, pending } = useSave();
  const [open, setOpen] = useState(false);
  const [topoOpen, setTopoOpen] = useState(false);
  const [fid, setFid] = useState(() => (rows[0] ? String(rows[0].id) : ""));
  const [label, setLabel] = useState("");
  const [creating, setCreating] = useState(false);
  const [revokingId, setRevokingId] = useState("");
  const [pairPlat, setPairPlat] = useState<"unix" | "win" | "manual">("unix");
  const [uninstallPlat, setUninstallPlat] = useState<"macos" | "linux" | "win" | "legacy">("macos");
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [copiedUninstall, setCopiedUninstall] = useState(false);
  const [pairInfo, setPairInfo] = useState<{
    token: string;
    fid: string;
    label: string;
    expiresAt: number;
  } | null>(null);
  const [editingAliasId, setEditingAliasId] = useState<string | null>(null);
  const [aliasDraft, setAliasDraft] = useState("");
  const [savingAlias, setSavingAlias] = useState(false);
  const [connDrawerOpen, setConnDrawerOpen] = useState(false);

  const { data: routingData } = useQuery({
    queryKey: ["routing-topo-preview"],
    queryFn: async () =>
      (
        await api.get<{
          personal: {
            revision: number;
            rules: Array<{
              kind: string;
              value: string;
              action: "DIRECT" | "SmartRealm" | "REJECT";
              enabled: boolean;
            }>;
          };
          global: {
            revision: number;
            rules: Array<{
              kind: string;
              value: string;
              action: "DIRECT" | "SmartRealm" | "REJECT";
              enabled: boolean;
            }>;
          };
        }>("/api/user/routing")
      ).data,
    enabled: topoOpen,
    staleTime: 30_000,
    retry: false,
  });

  const handleSaveDeviceAlias = async (devId: string) => {
    setSavingAlias(true);
    try {
      await api.post("/api/smartrealm/overview", {
        action: "alias",
        device: devId,
        alias: aliasDraft.trim(),
      });
      toast.success(aliasDraft.trim() ? "已更新设备备注" : "已恢复默认名称");
      setEditingAliasId(null);
      await qc.invalidateQueries({ queryKey: ["sr-overview"] });
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || e?.message || "保存备注失败");
    } finally {
      setSavingAlias(false);
    }
  };

  useEffect(() => {
    if (!fid && rows[0]) setFid(String(rows[0].id));
  }, [fid, rows]);

  const enrolled = live.enrolledDevices?.devices ?? [];
  const onlineCount = enrolled.filter((x) => x.online).length || pilots.length;
  const subName = (f: string) =>
    rows.find((r) => String(r.id) === String(f))?.name ?? `订阅 #${f}`;

  const handleGeneratePair = async () => {
    const targetFid = fid || (rows[0] ? String(rows[0].id) : "");
    if (!targetFid) {
      toast.error("暂无可用订阅");
      return;
    }
    setCreating(true);
    try {
      const res = await api.post("/api/smartrealm/overview", {
        action: "device_pair",
        fid: targetFid,
        label: label.trim(),
      });
      if (!res.data?.ok) {
        toast.error(res.data?.detail || "生成配对码失败");
      } else {
        setPairInfo(res.data.data);
        toast.success("已生成 10 分钟一次性配对码");
        await qc.invalidateQueries({ queryKey: ["sr-overview"] });
      }
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || e?.message || "生成配对码失败");
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (devId: string) => {
    setRevokingId(devId);
    try {
      const res = await api.post("/api/smartrealm/overview", {
        action: "device_revoke",
        device: devId,
      });
      if (!res.data?.ok) {
        toast.error(res.data?.detail || "吊销设备失败");
      } else {
        toast.success(`已吊销设备 ${devId}`);
        await qc.invalidateQueries({ queryKey: ["sr-overview"] });
      }
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || e?.message || "吊销设备失败");
    } finally {
      setRevokingId("");
    }
  };

  const enrollCmd = pairInfo
    ? pairPlat === "unix"
      ? `curl -fsSL https://${SR_SITE_HOST}/agent/install.sh | bash -s -- --server https://${SR_SITE_HOST} --token ${pairInfo.token}${pairInfo.label ? ` --name "${pairInfo.label}"` : ""}`
      : pairPlat === "win"
        ? `$env:SR_SERVER="https://${SR_SITE_HOST}"; $env:SR_TOKEN="${pairInfo.token}";${pairInfo.label ? ` $env:SR_NAME="${pairInfo.label}";` : ""} irm https://${SR_SITE_HOST}/agent/install.ps1 | iex`
        : `smartrealm-agent enroll --server https://${SR_SITE_HOST} --token ${pairInfo.token}${pairInfo.label ? ` --name "${pairInfo.label}"` : ""} && smartrealm-agent run`
    : "";

  const copyCommand = async () => {
    if (!enrollCmd) return;
    try {
      await navigator.clipboard.writeText(enrollCmd);
      setCopiedCmd(true);
      toast.success("已复制设备接入命令");
      setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      toast.error("复制失败");
    }
  };

  const cleanNodeName = (n?: string) =>
    prettyNode((n ?? "").replace(/\s*→\s*SmartRealm$/i, "").trim());
  const formatOsBadge = (os?: string, arch?: string) => {
    const map: Record<string, string> = {
      darwin: "macOS",
      windows: "Windows",
      linux: "Linux",
    };
    const o = map[(os ?? "").toLowerCase()] || os || "";
    return [o, arch].filter(Boolean).join(" · ") || "客户端";
  };
  const humanDeviceName = (p?: Pilot, meta?: EnrolledDevice) => {
    const isIp = (v?: string) =>
      /^\d{1,3}(\.\d{1,3}){3}$/.test((v ?? "").trim());
    const computer = (p?.access?.computer || "").replace(/\.local$/i, "").trim();
    const pLabel = (p?.label ?? "").trim();
    const mLabel = (meta?.label ?? "").trim();
    const safePLabel = pLabel && (!isIp(pLabel) || !computer) ? pLabel : "";
    const safeMLabel = mLabel && (!isIp(mLabel) || !computer) ? mLabel : "";
    const safeHost = (meta?.hostname || p?.hostname || "")
      .replace(/\.local$/i, "")
      .trim();
    return (
      p?.alias ||
      safePLabel ||
      safeMLabel ||
      (computer && !isIp(computer) ? computer : "") ||
      (p?.displayName && !p.displayName.startsWith("未命名设备")
        ? p.displayName
        : "") ||
      (safeHost && !isIp(safeHost) ? safeHost : "") ||
      pLabel ||
      mLabel ||
      "未命名设备"
    );
  };
  const humanModelTag = (p?: Pilot, meta?: EnrolledDevice, primary?: string) => {
    const model = (p?.model || p?.access?.model || meta?.model || "").trim();
    if (model && model !== primary) return model;
    const host = (meta?.hostname || p?.access?.computer || "")
      .replace(/\.local$/i, "")
      .trim();
    if (host && host !== primary) return host;
    return formatOsBadge(p?.os || meta?.os, p?.arch || meta?.arch);
  };

  const activeEnrolled = active
    ? enrolled.find((e) => e.device === active.device)
    : undefined;
  const activeName = active ? humanDeviceName(active, activeEnrolled) : "";
  const activeTag = active
    ? humanModelTag(active, activeEnrolled, activeName)
    : "";
  const activeMode = active
    ? active.strategy === "scored"
      ? "评分择优"
      : active.fixed
        ? "手动锁定"
        : "原生自动"
    : "";
  const activeScores = active
    ? Object.entries(active.scores ?? {})
        .filter(([, v]) => v.combined != null && !v.reason)
        .sort(([, a], [, b]) => (b.combined ?? 0) - (a.combined ?? 0))
    : [];
  const activeCurrentScore = active ? active.scores?.[active.node] : undefined;
  const activeRank = active
    ? activeScores.findIndex(([n]) => n === active.node) + 1
    : 0;
  const activeBrokenCount = active
    ? Object.values(active.scores ?? {}).filter((v) => v.until).length
    : 0;
  const activeTopAlts = active
    ? activeScores
        .filter(([n]) => n !== active.node && active.routes?.includes(n))
        .slice(0, 3)
    : [];
  const activeBusy = ["queued", "working"].includes(active?.state ?? "");
  const latestShift = active?.dispatch.events.find((e) =>
    ["changed", "take", "failure", "select", "open", "rollback"].includes(
      e.kind,
    ),
  );
  const activeRow = active
    ? rows.find((r) =>
        (live.clients[r.id]?.devices ?? []).some(
          (x) => x.device === active.device,
        ),
      )
    : undefined;
  const activeSubName =
    activeRow?.name || (activeEnrolled ? subName(activeEnrolled.fid) : "");
  const isOwnSub =
    !live.host ||
    !activeSubName ||
    activeSubName.toLowerCase() === username.toLowerCase();
  const enabledGlobalRules = (routingData?.global?.rules ?? []).filter(
    (r) => r.enabled,
  );
  const enabledPersonalRules = isOwnSub
    ? (routingData?.personal?.rules ?? []).filter((r) => r.enabled)
    : [];
  const enabledRoutingRules = [...enabledGlobalRules, ...enabledPersonalRules];
  const rProxy = enabledRoutingRules.filter((r) => r.action === "SmartRealm").length;
  const rDirect = enabledRoutingRules.filter((r) => r.action === "DIRECT").length;
  const rReject = enabledRoutingRules.filter((r) => r.action === "REJECT").length;

  return (
    <div className={s.fleetShell}>
      {/* Live Multi-Device Telemetry Strip (Replaces Dropdown!) */}
      <div className={s.fleetDeck}>
        <div className={s.fleetTileStrip} role="tablist" aria-label="在线终端切换">
          {pilots.length > 0 ? (
            pilots.map((p) => {
              const isSelected = active?.device === p.device;
              const offline = !p.received || live.time - p.received > 130;
              const meta = enrolled.find((e) => e.device === p.device);
              const name = humanDeviceName(p, meta);
              const modeShort = offline
                ? "离线"
                : p.strategy === "scored"
                  ? "评分"
                  : p.fixed
                    ? "锁定"
                    : "自动";
              return (
                <button
                  key={p.device}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  className={s.fleetTile}
                  data-active={isSelected ? "true" : "false"}
                  data-stale={offline ? "true" : "false"}
                  title={
                    offline
                      ? `${name} 当前已休眠或离线（点击仍可回看历史时间轴与评分）`
                      : `${name} 在线 · ${cleanNodeName(p.node)}`
                  }
                  onClick={() => onChoose(p.device)}
                >
                  <div className={s.fleetTileTop}>
                    <span
                      className={s.fleetTileDot}
                      data-stale={offline ? "true" : "false"}
                    />
                    <strong>{name}</strong>
                    {!offline && p.subDrift?.stale && (
                      <span
                        title={p.subDrift.reasons.join("；")}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 3,
                          fontSize: 10,
                          fontWeight: 600,
                          padding: "1px 6px",
                          borderRadius: 999,
                          background: "rgba(245, 158, 11, 0.16)",
                          color: "#b45309",
                        }}
                      >
                        <AlertTriangle size={10} />
                        订阅待更新
                      </span>
                    )}
                    <em
                      className={s.fleetTileMode}
                      data-offline={offline ? "true" : "false"}
                    >
                      {modeShort}
                    </em>
                  </div>
                  <div className={s.fleetTileRoute}>
                    <Route size={11.5} />
                    <span>
                      {offline
                        ? p.received
                          ? `最后在线 ${time(p.received).slice(6, 11)}`
                          : "休眠 / 可查历史"
                        : cleanNodeName(p.node) || "等待选路"}
                    </span>
                    <b>{offline ? "回看" : ms(p.delay)}</b>
                  </div>
                </button>
              );
            })
          ) : (
            <div className={s.fleetEmptyTile}>
              <Laptop size={15} />
              <strong>尚未接入自治探针</strong>
              <span>支持 macOS / Windows / Linux / OpenWrt</span>
            </div>
          )}
        </div>

        <div className={s.fleetDeckActions}>
          {active && !active.offline && (
            <button
              type="button"
              className={s.secondaryBtn}
              onClick={() => setConnDrawerOpen(true)}
              title={`查看 ${activeName} 实时活跃连接与命中规则`}
            >
              <Activity size={14} />
              实时流量
            </button>
          )}
          {active && (
            <button
              type="button"
              className={s.topoToggleBtn}
              data-open={topoOpen ? "true" : "false"}
              onClick={() => {
                setTopoOpen((v) => !v);
                if (!topoOpen) setOpen(false);
              }}
            >
              <Waypoints size={14} />
              {topoOpen ? "收起路由拓扑" : "查看实时路由"}
            </button>
          )}
          <button
            type="button"
            className={s.secondaryBtn}
            onClick={() => {
              setOpen((v) => !v);
              if (!open) setTopoOpen(false);
            }}
          >
            {open ? <X size={14} /> : <Plus size={14} />}
            {open
              ? "收起管理"
              : `设备与接入 (${onlineCount}/${enrolled.length || pilots.length})`}
          </button>
        </div>
      </div>

      {/* Live Connections & 1-Click Routing Inspector */}
      {active && (
        <LiveConnectionsDrawer
          open={connDrawerOpen}
          onOpenChange={setConnDrawerOpen}
          deviceId={active.device}
          deviceName={activeName}
        />
      )}

      {/* 4-Hop Live Device Router Topology Visualizer */}
      {topoOpen && active && (
        <div className={s.topoDrawer}>
          <div className={s.topoHeader}>
            <div className={s.topoTitle}>
              <Waypoints size={15} />
              <strong>实时路由拓扑 · {activeName}</strong>
              <code
                className={s.fleetIdCode}
                title={`内部密钥 ID: ${active.device}`}
              >
                {activeTag}
              </code>
              <span className={s.topoFresh}>
                {active.received
                  ? active.offline
                    ? `离线 · 最后在线 ${time(active.received)}`
                    : `最近上报 ${time(active.received)}`
                  : "离线 · 仅历史记录"}
              </span>
            </div>
            <div className={s.topoHeaderActions}>
              {editingAliasId === active.device ? (
                <form
                  className={s.fleetAliasForm}
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleSaveDeviceAlias(active.device);
                  }}
                >
                  <input
                    autoFocus
                    maxLength={32}
                    value={aliasDraft}
                    onChange={(e) => setAliasDraft(e.target.value)}
                    placeholder="输入设备备注名"
                    aria-label="设备备注名"
                  />
                  <button
                    type="submit"
                    className={s.quickSwitchBtn}
                    disabled={savingAlias}
                  >
                    保存
                  </button>
                  <button
                    type="button"
                    className={s.fleetRevokeBtn}
                    disabled={savingAlias}
                    onClick={() => setEditingAliasId(null)}
                  >
                    取消
                  </button>
                </form>
              ) : (
                <button
                  type="button"
                  className={s.fleetAliasBtn}
                  onClick={() => {
                    setEditingAliasId(active.device);
                    setAliasDraft(active.alias ?? active.displayName ?? "");
                  }}
                >
                  <Pencil size={11.5} />
                  修改备注
                </button>
              )}
            </div>
          </div>

          {/* 硬件详情放在拓扑链上方整行展示:链路是横向分段布局,塞进第一段会挤坏 */}
          <ComputerHardwarePanel
            hw={active.access?.hw}
            agentVersion={active.access?.agentVersion || active.agentVersion}
          />
          <div className={s.topoChain}>
            {/* Hop 1: Device Ingress */}
            <div className={s.topoHop} data-hop="device">
              <div className={s.topoHopTag}>
                <Laptop size={13} />
                <span>① 终端入口</span>
                <em>{activeEnrolled?.os || "client"}</em>
              </div>
              <strong className={s.topoHopMain}>{activeName}</strong>
              <div className={s.topoHopSub}>
                <span>
                  订阅：{activeEnrolled ? subName(activeEnrolled.fid) : "当前订阅"}
                  {(active.access?.osUser || active.osUser)
                    ? ` · 用户 ${active.access?.osUser || active.osUser}`
                    : ""}
                </span>
                {active.access?.source || activeEnrolled?.sourceIp ? (
                  <span
                    title={`第一出口公网 IP：${active.access?.source || activeEnrolled?.sourceIp}${active.access?.region ? ` · ${active.access.region}` : ""}${active.access?.isp ? ` · ${active.access.isp}` : ""}`}
                  >
                    第一出口：{active.access?.source || activeEnrolled?.sourceIp}
                    {active.access?.region
                      ? ` · ${active.access.region
                          .split("·")
                          .map((x) => x.trim())
                          .filter((x) => x && x !== "中国")
                          .map((x) => x.replace(/(省|市|自治区|特别行政区)$/, ""))
                          .join(" ")}`
                      : ""}
                    {active.access?.isp
                      ? ` ${active.access.isp.split("/")[0].split("·")[0].trim()}`
                      : ""}
                  </span>
                ) : (
                  <span>Ed25519 独立密钥鉴权</span>
                )}
              </div>
            </div>

            <div className={s.topoLink}>
              <span className={s.topoLinkMetric}>{ms(active.delay)}</span>
              <i />
              <ArrowRight size={13} />
            </div>

            {/* Hop 2: Transit Router */}
            <div className={s.topoHop} data-hop="transit">
              <div className={s.topoHopTag}>
                <Route size={13} />
                <span>② 中转 Router</span>
                <em>{activeMode}</em>
              </div>
              <strong className={s.topoHopMain}>
                {active.node ? cleanNodeName(active.node) : "暂无当前中转（设备离线）"}
              </strong>
              <div className={s.topoHopSub}>
                <span>
                  {active.offline
                    ? active.node
                      ? "设备当前离线 · 显示最近已知中转"
                      : "设备当前休眠 · 下方时间轴可查历史"
                    : activeCurrentScore?.combined != null
                      ? `综合分 ${activeCurrentScore.combined.toFixed(1)} · 第 ${activeRank}/${activeScores.length} 名`
                      : "已连接中转链路"}
                </span>
                <span>
                  {active.offline
                    ? active.received
                      ? `最后在线 ${time(active.received)}`
                      : "唤醒后自动恢复实时探测"
                    : `首次 ${ms(active.cold)} · 复用 ${ms(active.warm)}${activeBrokenCount > 0 ? ` · ${activeBrokenCount} 线熔断` : ""}`}
                </span>
              </div>
              {activeTopAlts.length > 0 && (
                <div className={s.topoAltRow}>
                  <small>快切备选：</small>
                  {activeTopAlts.map(([nodeName, sc]) => (
                    <button
                      key={nodeName}
                      type="button"
                      className={s.topoAltPill}
                      disabled={activeBusy || pending}
                      title={`点击立即将 ${activeName} 切到 ${cleanNodeName(nodeName)}`}
                      onClick={() =>
                        save({
                          action: "select",
                          device: active.device,
                          node: nodeName,
                        })
                      }
                    >
                      {cleanNodeName(nodeName).replace(/^(WgetCloud|JMS)\s*·\s*/, "")}
                      <em>{sc.combined?.toFixed(0)}</em>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className={s.topoLink}>
              <span className={s.topoLinkMetric}>VLESS</span>
              <i />
              <ArrowRight size={13} />
            </div>

            {/* Hop 3: Fixed Exit */}
            <div
              className={s.topoHop}
              data-hop="exit"
              data-alert={
                !active.offline && active.ip && active.ip !== target
                  ? "true"
                  : "false"
              }
            >
              <div className={s.topoHopTag}>
                {active.offline || !active.ip || active.ip === target ? (
                  <ShieldCheck size={13} />
                ) : (
                  <ShieldAlert size={13} />
                )}
                <span>③ 固定落地出口</span>
                <em>
                  {active.offline
                    ? active.ip
                      ? "历史出口"
                      : "离线"
                    : active.ip
                      ? active.ip === target
                        ? "一致"
                        : "漂移"
                      : "检测中"}
                </em>
              </div>
              <strong className={s.topoHopMain} style={{ fontFamily: "var(--font-mono)" }}>
                {active.ip || (active.offline ? "休眠/离线" : "检测中")}
              </strong>
              <div className={s.topoHopSub}>
                <span>
                  {active.offline
                    ? active.ip
                      ? "最近一次校验出口（设备当前休眠）"
                      : "设备休眠期间暂不检测出口"
                    : active.ip
                      ? active.ip === target
                        ? "实测出口与目标完全一致"
                        : `偏离目标出口 ${target}`
                      : "正在校验出口 IP"}
                </span>
                <span>
                  {active.offline
                    ? "唤醒后将自动恢复链式校验"
                    : "TLS 链式防泄漏校验通过"}
                </span>
              </div>
            </div>

            <div className={s.topoLink}>
              <span className={s.topoLinkMetric}>分流</span>
              <i />
              <ArrowRight size={13} />
            </div>

            {/* Hop 4: Active Routing Policy */}
            <div className={s.topoHop} data-hop="policy">
              <div className={s.topoHopTag}>
                <Sparkles size={13} />
                <span>④ 生效路由策略</span>
                <em>
                  {!routingData
                    ? "同步中"
                    : isOwnSub
                      ? `${enabledRoutingRules.length} 条`
                      : enabledGlobalRules.length > 0
                        ? `全局 ${enabledGlobalRules.length} 条`
                        : "默认分流"}
                </em>
              </div>
              {routingData ? (
                isOwnSub ? (
                  <>
                    <div className={s.topoRuleSplit}>
                      <span data-tone="proxy">固定出口 {rProxy}</span>
                      <span data-tone="direct">直连 {rDirect}</span>
                      <span data-tone="reject">拦截 {rReject}</span>
                    </div>
                    <div className={s.topoRulePreview}>
                      {enabledRoutingRules.slice(0, 3).map((r, idx) => (
                        <span key={idx} data-tone={r.action}>
                          {r.kind === "UDP-PORT"
                            ? "UDP 443"
                            : r.kind === "PROCESS-PATH"
                              ? r.value.split("/").pop() || r.value
                              : r.value}
                        </span>
                      ))}
                    </div>
                  </>
                ) : (
                  <>
                    {enabledGlobalRules.length > 0 ? (
                      <div className={s.topoRuleSplit}>
                        <span data-tone="proxy">全局代理 {rProxy}</span>
                        <span data-tone="direct">全局直连 {rDirect}</span>
                        <span data-tone="reject">全局拦截 {rReject}</span>
                      </div>
                    ) : (
                      <strong className={s.topoHopMain}>
                        仅全站默认分流
                      </strong>
                    )}
                    <div className={s.topoHopSub}>
                      <span>个人规则按订阅严格隔离，不会混入管理员规则</span>
                      <span>
                        {activeSubName
                          ? `${activeSubName} 可登录个人账号维护专属规则`
                          : "成员可登录个人账号维护专属规则"}
                      </span>
                    </div>
                  </>
                )
              ) : (
                <div className={s.topoHopSub}>
                  <span>正在读取该订阅生效的 Mihomo 分流策略…</span>
                </div>
              )}
              <Link
                to="/routing"
                search={
                  isOwnSub
                    ? undefined
                    : ({ scope: "global", from: activeSubName || undefined } as never)
                }
                className={s.topoRoutingLink}
              >
                {isOwnSub ? "进入流量分流画布" : "管理全站全局策略"}
                <ArrowUpRight size={13} />
              </Link>
            </div>
          </div>

          {latestShift && (
            <div className={s.topoTrail}>
              <Clock3 size={13} />
              <span>
                最近路由动态（{time(latestShift.time)}）：
                <strong>{reasons[latestShift.kind] ?? latestShift.kind}</strong>
                {latestShift.before && latestShift.node
                  ? ` · ${cleanNodeName(latestShift.before)} → ${cleanNodeName(latestShift.node)}`
                  : latestShift.node
                    ? ` · ${cleanNodeName(latestShift.node)}`
                    : ""}
              </span>
            </div>
          )}
        </div>
      )}

      {open && (
        <div className={s.fleetDrawer}>
          {live.host && <MobileFollow rows={rows} />}
          <SubscriptionGroups admin={Boolean(live.host)} rows={rows} devices={enrolled}>
            {(dev) => {
                const pilotMatch = pilots.find((p) => p.device === dev.device);
                const isCurrent = active?.device === dev.device;
                const displayLabel = humanDeviceName(pilotMatch, dev);
                const osLabel = formatOsBadge(dev.os, dev.arch);
                const modelOrHost = humanModelTag(pilotMatch, dev, displayLabel);
                return (
                  <div
                    key={dev.device}
                    className={s.fleetCard}
                    data-active={isCurrent ? "true" : "false"}
                  >
                    <div className={s.fleetCardTop}>
                      <span
                        className={s.fleetDot}
                        data-online={dev.online ? "true" : "false"}
                      />
                      {editingAliasId === dev.device ? (
                        <form
                          className={s.fleetAliasForm}
                          onSubmit={(e) => {
                            e.preventDefault();
                            void handleSaveDeviceAlias(dev.device);
                          }}
                        >
                          <input
                            autoFocus
                            maxLength={32}
                            value={aliasDraft}
                            onChange={(e) => setAliasDraft(e.target.value)}
                            placeholder="输入设备备注名"
                            aria-label="设备备注名"
                          />
                          <button
                            type="submit"
                            className={s.quickSwitchBtn}
                            disabled={savingAlias}
                          >
                            保存
                          </button>
                          <button
                            type="button"
                            className={s.fleetRevokeBtn}
                            disabled={savingAlias}
                            onClick={() => setEditingAliasId(null)}
                          >
                            取消
                          </button>
                        </form>
                      ) : (
                        <>
                          <strong>{displayLabel}</strong>
                          <em className={s.fleetOsPill}>{osLabel}</em>
                          {modelOrHost !== osLabel && (
                            <code
                              className={s.fleetIdCode}
                              title={`内部密钥 ID: ${dev.device}`}
                            >
                              {modelOrHost}
                            </code>
                          )}
                        </>
                      )}
                    </div>
                    <div className={s.fleetCardMeta}>
                      <span>订阅：{subName(dev.fid)}</span>
                      {dev.sourceIp && <span>接入来源 IP：{dev.sourceIp}</span>}
                      {dev.online && dev.ip && <span>出口 IP：{dev.ip}</span>}
                      {dev.online && dev.node ? (
                        <span>
                          当前：{prettyNode(dev.node)} · {ms(dev.delay)}
                        </span>
                      ) : (
                        <span>{dev.online ? "在线上报中" : "暂未上线"}</span>
                      )}
                    </div>
                    <div className={s.fleetCardActions}>
                      {editingAliasId !== dev.device && (
                        <button
                          type="button"
                          className={s.fleetAliasBtn}
                          onClick={() => {
                            setEditingAliasId(dev.device);
                            setAliasDraft(
                              pilotMatch?.alias ||
                                pilotMatch?.displayName ||
                                dev.label ||
                                dev.hostname ||
                                "",
                            );
                          }}
                        >
                          <Pencil size={11.5} />
                          备注
                        </button>
                      )}
                      {pilotMatch && !isCurrent && (
                        <button
                          type="button"
                          className={s.quickSwitchBtn}
                          onClick={() => onChoose(dev.device)}
                        >
                          切换查看
                        </button>
                      )}
                      {isCurrent && (
                        <span className={s.fleetCurrentTag}>当前视图</span>
                      )}
                      {dev.source === "static" && dev.online ? (
                        <span className={s.fleetProtectedTag}>内置主控</span>
                      ) : (
                        <button
                          type="button"
                          className={s.fleetRevokeBtn}
                          disabled={revokingId === dev.device}
                          onClick={() => handleRevoke(dev.device)}
                        >
                          {revokingId === dev.device
                            ? "移除中…"
                            : dev.online
                              ? "吊销"
                              : "删除"}
                        </button>
                      )}
                    </div>
                  </div>
                );
            }}
          </SubscriptionGroups>

          <div className={s.enrollBox}>
            <div className={s.fleetSectionHead}>
              <strong>接入 Agent（可选 · 配对码 10 分钟有效）</strong>
              <span>手机和电脑更新订阅即可记录访问。仅持续监测和远程切换节点需要安装 Agent。</span>
            </div>
            <div className={s.enrollForm}>
              <Select value={fid} onValueChange={setFid}>
                <SelectTrigger
                  className={s.siteCatSelect}
                  size="sm"
                  aria-label="绑定订阅"
                >
                  <SelectValue placeholder="选择订阅" />
                </SelectTrigger>
                <SelectContent align="start">
                  {rows.map((r) => (
                    <SelectItem key={r.id} value={String(r.id)}>
                      {r.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <input
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="设备备注名（选填）"
                maxLength={32}
              />
              <button
                type="button"
                className={s.cta}
                disabled={creating || !rows.length}
                onClick={handleGeneratePair}
              >
                {creating ? "生成中…" : "生成配对码"}
              </button>
            </div>

            <div className={s.agentDownloadBar}>
              <span className={s.agentDlTitle}>
                <Download size={13} />
                探针直链下载
              </span>
              <a
                className={s.agentDlPill}
                href="/agent/smartrealm-agent-darwin-arm64"
                download
              >
                macOS Apple Silicon
              </a>
              <a
                className={s.agentDlPill}
                href="/agent/smartrealm-agent-darwin-amd64"
                download
              >
                macOS Intel
              </a>
              <a
                className={s.agentDlPill}
                href="/agent/smartrealm-agent-linux-amd64"
                download
              >
                Linux x64
              </a>
              <a
                className={s.agentDlPill}
                href="/agent/smartrealm-agent-linux-arm64"
                download
              >
                Linux ARM64
              </a>
              <a
                className={s.agentDlPill}
                href="/agent/smartrealm-agent-windows-amd64.exe"
                download
              >
                Windows x64
              </a>
              <a
                className={s.agentDlSum}
                href="/agent/SHA256SUMS.txt"
                target="_blank"
                rel="noreferrer"
              >
                SHA256
              </a>
            </div>

            {pairInfo && (
              <div className={s.pairResult}>
                <div className={s.pairResultHead}>
                  <div>
                    <span className={s.pairTokenLabel}>一次性配对码</span>
                    <code className={s.pairTokenCode}>{pairInfo.token}</code>
                  </div>
                  <div className={s.pairPlatTabs}>
                    <button
                      type="button"
                      data-active={pairPlat === "unix" ? "true" : "false"}
                      onClick={() => setPairPlat("unix")}
                    >
                      macOS / Linux 一键安装
                    </button>
                    <button
                      type="button"
                      data-active={pairPlat === "win" ? "true" : "false"}
                      onClick={() => setPairPlat("win")}
                    >
                      Windows 一键安装
                    </button>
                    <button
                      type="button"
                      data-active={pairPlat === "manual" ? "true" : "false"}
                      onClick={() => setPairPlat("manual")}
                    >
                      手动命令
                    </button>
                  </div>
                </div>
                <pre className={s.pairCmdPre}>{enrollCmd}</pre>
                <div className={s.pairResultFoot}>
                  <span>
                    绑定订阅：{subName(pairInfo.fid)} · 有效期至{" "}
                    {time(pairInfo.expiresAt)}（自动校验 SHA256 · 单次使用即失效）
                  </span>
                  <button
                    type="button"
                    className={s.secondaryBtn}
                    onClick={copyCommand}
                  >
                    {copiedCmd ? <Check size={14} /> : <Copy size={14} />}
                    {copiedCmd ? "已复制命令" : "复制接入命令"}
                  </button>
                </div>
              </div>
            )}

            <details className="mt-3 rounded-xl border border-border/70 bg-muted/20 px-3.5 py-2.5 text-xs">
              <summary className="cursor-pointer select-none font-medium text-muted-foreground hover:text-foreground">
                需要卸载本机 Agent 或清理早期采集器（ai.smartrealm.wei-monitor）？展开复制命令
              </summary>
              <div className="mt-2.5 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] text-muted-foreground">
                    停掉后台自启进程并彻底删除本地二进制与配置文件
                  </span>
                  <div className={s.pairPlatTabs}>
                    {(
                      [
                        ["macos", "macOS"],
                        ["linux", "Linux"],
                        ["win", "Windows"],
                        ["legacy", "早期版 Mac"],
                      ] as const
                    ).map(([k, lbl]) => (
                      <button
                        key={k}
                        type="button"
                        data-active={uninstallPlat === k ? "true" : "false"}
                        onClick={() => setUninstallPlat(k)}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>
                </div>
                {(() => {
                  const uCmd =
                    uninstallPlat === "macos"
                      ? "launchctl unload -w ~/Library/LaunchAgents/ai.smartrealm.agent.plist 2>/dev/null; rm -f ~/Library/LaunchAgents/ai.smartrealm.agent.plist ~/.local/bin/smartrealm-agent; rm -rf ~/.smartrealm-agent"
                      : uninstallPlat === "linux"
                        ? "systemctl --user disable --now smartrealm-agent.service 2>/dev/null; pkill -f smartrealm-agent 2>/dev/null; rm -f ~/.config/systemd/user/smartrealm-agent.service ~/.local/bin/smartrealm-agent; rm -rf ~/.smartrealm-agent"
                        : uninstallPlat === "win"
                          ? 'Get-Process smartrealm-agent -EA 0 | Stop-Process -Force; Remove-Item -Recurse -Force "$env:LOCALAPPDATA\\SmartRealm","$env:USERPROFILE\\.smartrealm-agent" -EA 0'
                          : "launchctl unload -w ~/Library/LaunchAgents/ai.smartrealm.wei-monitor.plist 2>/dev/null; rm -f ~/Library/LaunchAgents/ai.smartrealm.wei-monitor.plist; rm -rf ~/Library/Application\\ Support/SmartRealm\\ Monitor";
                  return (
                    <div className="flex items-center gap-2">
                      <code className="min-w-0 flex-1 overflow-x-auto rounded-lg border border-border bg-background px-2.5 py-1.5 font-mono text-[11px] whitespace-nowrap">
                        {uCmd}
                      </code>
                      <button
                        type="button"
                        className={s.secondaryBtn}
                        onClick={async () => {
                          try {
                            await navigator.clipboard.writeText(uCmd);
                            setCopiedUninstall(true);
                            toast.success("已复制卸载命令");
                            setTimeout(() => setCopiedUninstall(false), 1800);
                          } catch {
                            toast.error("复制失败，请手动复制");
                          }
                        }}
                      >
                        {copiedUninstall ? <Check size={13} /> : <Copy size={13} />}
                        {copiedUninstall ? "已复制" : "复制"}
                      </button>
                    </div>
                  );
                })()}
              </div>
            </details>
          </div>
        </div>
      )}
    </div>
  );
}

function PublicPoolPreview({ live }: { live: Live }) {
  const lines = live.network?.lines ?? [];
  const providers = Array.from(new Set(lines.map((l) => l.provider)));
  return (
    <section className={s.panel}>
      <div className={s.row}>
        <h2>
          <Route />
          智能调度与线路池实时态势
        </h2>
        <span className={s.tlCountPill}>当前账号未绑定本机守护客户端</span>
      </div>
      <p>
        当前已为你开放完整的智能调度视图；接入支持上报的本机客户端后，即可在此实时查看评分拆解、切换线路、配置网络场景偏好并追踪 P0–P3 决策时间轴。
      </p>
      {providers.length > 0 && (
        <div className={s.publicPoolGrid}>
          {providers.map((provider) => {
            const pool = lines.filter((l) => l.provider === provider);
            const reachable = pool.filter((l) => l.ms !== null);
            const bestMs = reachable.length
              ? Math.min(...reachable.map((l) => l.ms as number))
              : null;
            return (
              <div key={provider} className={s.publicPoolCard}>
                <div className={s.row}>
                  <strong>{provider}</strong>
                  <span className={s.tlSevBadge} data-tone={reachable.length ? "ok" : "danger"}>
                    {reachable.length} / {pool.length} 可达
                  </span>
                </div>
                <div className={s.bands}>
                  {pool.map((l) => (
                    <i
                      key={l.name}
                      title={`${l.provider} ${l.name} · ${l.ms != null ? l.ms + " ms" : "不可达"}`}
                      data-state={l.ms !== null ? "ok" : "open"}
                    />
                  ))}
                </div>
                <span className={s.sampleMeta}>
                  最低入口延迟 {bestMs != null ? `${bestMs} ms` : "待探测"}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

export function Operations({
  live,
  rows,
  username,
  title,
  stamp,
  action,
  children,
}: {
  live?: Live;
  rows: Row[];
  username: string;
  title?: string;
  stamp?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  const [page, set] = useState(() => {
      const saved = window.sessionStorage.getItem("sr:open-tab");
      if (saved) {
        window.sessionStorage.removeItem("sr:open-tab");
        const n = Number(saved);
        if (!Number.isNaN(n)) return n;
      }
      return 0;
    }),
    [device, choose] = useState("");
  useEffect(() => {
    const onSwitch = (e: Event) => {
      const idx = Number((e as CustomEvent).detail);
      if (!Number.isNaN(idx)) set(idx);
    };
    window.addEventListener("sr:switch-tab", onSwitch);
    return () => window.removeEventListener("sr:switch-tab", onSwitch);
  }, []);
  const navRef = useRef<HTMLElement>(null);
  const btnRefs = useRef<Record<number, HTMLButtonElement | null>>({});
  const [glider, setGlider] = useState<{ left: number; width: number; ready: boolean }>({
    left: 0,
    width: 0,
    ready: false,
  });

  const allowed = live ? [0, 1, 2, 3, 4, 5] : [];
  const i = allowed.includes(page) ? page : 0;

  useLayoutEffect(() => {
    const sync = () => {
      const btn = btnRefs.current[i];
      const nav = navRef.current;
      if (!btn || !nav) return;
      setGlider({
        left: btn.offsetLeft,
        width: btn.offsetWidth,
        ready: true,
      });
    };
    sync();
    document.fonts?.ready?.then(sync);
    if (!navRef.current) return;
    const ro = new ResizeObserver(sync);
    ro.observe(navRef.current);
    return () => ro.disconnect();
  }, [i, allowed.length, !!live]);

  useEffect(() => {
    const btn = btnRefs.current[i];
    if (btn && navRef.current && navRef.current.scrollWidth > navRef.current.clientWidth) {
      btn.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });
    }
  }, [i]);

  if (!live) {
    return (
      <>
        {title && (
          <div className={s.deck}>
            <div className={s.deckBrand}>
              <span className={s.beacon} data-state="idle" />
              <h1>{title}</h1>
            </div>
            <div className={s.deckActions}>
              {stamp && <span className={s.stamp}>{stamp}</span>}
              {action}
            </div>
          </div>
        )}
        {children}
      </>
    );
  }
  const pilots = rows
    .flatMap((r) => live.clients[r.id]?.devices ?? [])
    .filter((d): d is Pilot => !!(d as Pilot).dispatch)
    .sort((a, b) => {
      const aOn = a.received > 0 && live.time - a.received <= 130 ? 1 : 0;
      const bOn = b.received > 0 && live.time - b.received <= 130 ? 1 : 0;
      if (aOn !== bOn) return bOn - aOn;
      return (b.received ?? 0) - (a.received ?? 0);
    });
  const d = pilots.find((x) => x.device === device) ?? pilots[0],
    issues = alerts(live, rows, username);
  return (
    <>
      <div className={s.deck}>
        <div className={s.deckBrand}>
          <span
            className={s.beacon}
            data-state={issues.length ? "warn" : "ok"}
            title={issues.length ? `${issues.length} 条告警` : "全链路健康"}
          />
          <h1>{title ?? "综合监控中心"}</h1>
        </div>
        <nav ref={navRef} className={s.nav} aria-label="监控视图">
          {glider.ready && (
            <span
              className={s.glider}
              aria-hidden
              style={{
                transform: `translate3d(${glider.left}px, 0, 0)`,
                width: `${glider.width}px`,
              }}
            />
          )}
          {allowed.map((n) => (
            <button
              key={n}
              ref={(el) => {
                btnRefs.current[n] = el;
              }}
              aria-current={n === i ? "page" : undefined}
              onClick={() => set(n)}
            >
              {icon(n)}
              <span>{pages[n]}</span>
              {n === 2 &&
                d &&
                d.dispatch.events.some(
                  (e) =>
                    ["P0", "P1"].includes(eventSeverity(e.kind).code) &&
                    live.time - e.time <= 1800,
                ) && <em className={s.badge}>!</em>}
              {n === 5 && !!issues.length && (
                <em className={s.badge}>{issues.length}</em>
              )}
            </button>
          ))}
          <Link to="/routing">
            <Route size={15} />
            <span>路由策略</span>
          </Link>
        </nav>
        <div className={s.deckActions}>
          {stamp && (
            <span className={s.stamp} title={"累计更新于 " + stamp}>
              {stamp.replace(/\s*UTC\+8/i, "")}
            </span>
          )}
          {action}
        </div>
      </div>
      <div key={i} className={s.viewStage}>
      {i === 0 ? (
        <>
          {!!issues.length && !d?.dispatch.prefs.quiet && (
            <button className={s.notice} onClick={() => set(5)}>
              <Bell size={15} />
              <span>{issues[0]}</span>
              <b>查看全部 ({issues.length})</b>
            </button>
          )}
          {(() => {
            const recentP0 = d?.dispatch.events.find(
              (e) =>
                eventSeverity(e.kind).code === "P0" &&
                live.time - e.time <= 1800,
            );
            if (!recentP0) return null;
            return (
              <button
                type="button"
                className={s.p0Ribbon}
                onClick={() => set(2)}
              >
                <span className={s.tlSevBadge} data-tone="danger">
                  P0 严重
                </span>
                <span>
                  {reasons[recentP0.kind] ?? recentP0.kind}
                  {recentP0.node ? ` · ${prettyNode(recentP0.node)}` : ""}
                  {recentP0.ip ? ` · ${recentP0.ip}` : ""}
                </span>
                <b>查看决策时间轴 →</b>
              </button>
            );
          })()}
          {children}
          <MobileDevicesPanel nowSec={live.time} />
          {live.host && <FollowHistory compact onOpen={() => set(2)} />}
          {d && d.dispatch.events.length > 0 && (
            <TimelinePulse
              events={d.dispatch.events}
              deviceName={d.displayName}
              currentNode={d.node}
              nowSec={live.time}
              onOpenFull={() => set(2)}
            />
          )}
        </>
      ) : (
        <div className={s.body} data-page={i}>
          {[1, 2, 3].includes(i) && (
            <DeviceFleetBar
              live={live}
              rows={rows}
              pilots={pilots}
              active={d}
              username={username}
              onChoose={choose}
            />
          )}
          {i === 2 && live.host && <FollowHistory />}
          {i === 1 && !d && <PublicPoolPreview live={live} />}
          {i === 1 && d && <Schedule d={d} key={d.device} />}
          {i === 2 &&
            (d ? (
              <Timeline
                events={d.dispatch.events}
                allEvents={d.dispatch.events}
                currentNode={d.node}
                nowSec={live.time}
              />
            ) : (
              <section className={s.panel}>
                <h2>
                  <History />
                  决策时间轴
                </h2>
                <p>
                  当前订阅下尚未接入自治探针设备。点击上方「接入新设备」完成配对后，所有线路切线、连续失败熔断、容灾切换与自动恢复记录都将在此按 P0–P3 严重等级实时呈现。
                </p>
              </section>
            ))}
          {i === 3 && (
            <>
              <HealthDiagnosticBanner live={live} d={d} />
              <PathQuality live={live} d={d} />
              <Business live={live} d={d} />
              <Security live={live} d={d} />
            </>
          )}
          {i === 4 && (
            <>
              {live.host && <VpsBillingCard billing={live.vpsBilling} />}
              <div className={s.splitGrid}>
                <Personal live={live} rows={rows} user={username} />
              </div>
              {live.host && (
                <div className={s.vendorGrid}>
                  {live.vendors?.length ? (
                    live.vendors.map((v) => (
                      <Supplier key={v.name} live={live} v={v} />
                    ))
                  ) : (
                    <section className={s.panel}>
                      暂无供应商数据，请刷新重试。
                    </section>
                  )}
                </div>
              )}
            </>
          )}
          {i === 5 && (
            <>
              <section className={s.panel}>
                <div className={s.row}>
                  <h2>
                    <Bell />
                    当前告警
                  </h2>
                  <span
                    className={s.alertCountPill}
                    data-tone={issues.length ? "warn" : "ok"}
                  >
                    {issues.length ? `${issues.length} 条待处理` : "0 条异常"}
                  </span>
                </div>
                {issues.length ? (
                  <div className={s.alertList}>
                    {issues.map((t) => (
                      <div key={t} className={s.alertCard}>
                        <span className={s.alertCardIcon}>
                          <CircleAlert size={16} />
                        </span>
                        <strong>{t}</strong>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className={s.nominalBanner}>
                    <span className={s.nominalIcon}>
                      <ShieldCheck size={20} />
                    </span>
                    <div className={s.nominalText}>
                      <strong>全链路运行正常 · 未触发告警</strong>
                      <small>
                        当前采集的线路探测、固定出口、TLS 证书、主机服务与套餐余量均处于健康状态
                      </small>
                    </div>
                  </div>
                )}
                <p>
                  相同异常仅显示一次，恢复后自动移除。支持站内提醒与下方纯个人微信实时推送（管理员监控全部接入订阅，个人账户仅监控自己名下订阅）。
                </p>
              </section>
              <NotifyPanel state={live.notify} isAdmin={Boolean(live.host)} />
              {d && (
                <Timeline
                  events={d.dispatch.events.filter((e) =>
                    [
                      "open",
                      "recovered",
                      "failure",
                      "rollback",
                      "exit",
                      "verified",
                    ].includes(e.kind),
                  )}
                  allEvents={d.dispatch.events}
                  currentNode={d.node}
                  nowSec={live.time}
                />
              )}
            </>
          )}
        </div>
      )}
      </div>
    </>
  );
}
