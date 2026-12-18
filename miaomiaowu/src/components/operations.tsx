import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./ui/select";
import { Switch } from "./ui/switch";
import {
  Laptop,
  SlidersHorizontal,
  History,
  LayoutDashboard,
  Wallet,
  ChartNoAxesColumn,
} from "lucide-react";
import { useState, useRef, useLayoutEffect, useEffect, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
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
  Copy,
  Check,
  Sparkles,
  Gauge,
} from "lucide-react";
import { api } from "@/lib/api";
import { SR_TARGET_IP } from "@/lib/smartrealm-config";
import { Trends, type Status } from "./monitor";
import { RouteControls, type Device } from "./route-controls";
import { NotifyPanel, type NotifyState } from "./notify-panel";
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
  streak?: number;
};
type Prefs = {
  profile: string;
  prefer: string;
  avoid: string[];
  quiet: boolean;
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
type Pilot = Device & { dispatch: Dispatch };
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
type Live = Status & {
  certs?: Record<string, number | null>;
  vendors?: Vendor[];
  notify?: NotifyState;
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
  n ? n.replace(/^(WgetCloud|JMS)-/, "$1 · ") : "";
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
const SWITCH_KINDS = [
  "changed",
  "select",
  "auto",
  "verifiedSwitch",
  "rollback",
  "failure",
  "take",
  "release",
];
const CIRCUIT_KINDS = ["open", "recovered"];
const EXIT_KINDS = ["verified", "exit"];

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
function eventTone(kind: string): EventTone {
  return eventSeverity(kind).tone;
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
  const refNow = nowSec ?? Math.floor(Date.now() / 1000);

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
                              data-kind={e.count >= 5 ? "ok" : "warn"}
                            >
                              {e.count} / 6 正常响应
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
        toast.success(r.status === 202 ? "已提交设备探测" : "已保存");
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

  const biz = d?.dispatch.business ?? [];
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
            onClick={() => save({ action: "business", device: d.device })}
          >
            {busy ? "体检执行中…" : "一键全链路体检"}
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
        <Timeline events={a.events} currentNode={d.node} />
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
function Business({ d }: { d: Pilot }) {
  const { pending, save } = useSave(),
    busy = ["queued", "working"].includes(d.state ?? ""),
    results = d.dispatch.business;
  return (
    <section className={s.panel}>
      <div className={s.row}>
        <h2>
          <Activity />
          业务质量
        </h2>
        <button
          className={s.cta}
          disabled={busy || pending}
          onClick={() => save({ action: "business", device: d.device })}
        >
          {busy ? "设备执行中…" : "立即探测"}
        </button>
      </div>
      <p>
        从本机代理发起 HTTPS
        HEAD，记录从开始到各阶段的累计耗时。仅看连通与响应，不代表账号可用。
      </p>
      {d.action === "business" &&
        ["expired", "failed"].includes(d.state ?? "") && (
          <p>本次未通过验证或已超时，未覆盖历史结果。</p>
        )}
      {results.length ? (
        <>
          <Metrics
            items={[
              [results[0].data[0], time(results[0].time)],
              [
                "2xx / 3xx",
                results.filter((r) => r.data[1] >= 200 && r.data[1] < 400)
                  .length +
                  " / " +
                  results.length,
              ],
            ]}
          />
          <div className={s.scroll}>
            <table>
              <thead>
                <tr>
                  {[
                    "站点",
                    "HTTP",
                    "本地 SOCKS",
                    "TLS 就绪",
                    "首字节",
                    "总耗时",
                    "7 日成功",
                  ].map((k) => (
                    <th key={k}>{k}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {results.map(
                  ({ site, data: [, code, ...values], ok, count }) => {
                    const tone =
                      code >= 200 && code < 400
                        ? "ok"
                        : code === 403 || code === 405
                          ? "warn"
                          : "danger";
                    return (
                      <tr key={site}>
                        <th>{site}</th>
                        <td>
                          <span className={s.httpPill} data-tone={tone}>
                            <i />
                            {code || "未响应"}
                          </span>
                        </td>
                        {values.map((v, i) => (
                          <td key={i}>{code && v === 0 ? "<1 ms" : ms(v)}</td>
                        ))}
                        <td>
                          <span
                            className={s.ratioPill}
                            data-tone={
                              count > 0 && ok === count
                                ? "ok"
                                : ok > 0
                                  ? "warn"
                                  : "danger"
                            }
                          >
                            {ok} / {count}
                          </span>
                        </td>
                      </tr>
                    );
                  },
                )}
              </tbody>
            </table>
          </div>
          <p>403 / 405 表示站点拒绝请求或不支持 HEAD，不等于线路中断。</p>
        </>
      ) : (
        <p>待探测 · GitHub、Google、ChatGPT、Claude、Gemini、SmartRealm</p>
      )}
    </section>
  );
}
function Security({ live, d }: { live: Live; d?: Pilot }) {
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
      if (live.time - d.received > 130) a.add(who + " · 设备上报超时");
      else if (d.ip !== target) a.add(who + " · 出口不匹配 " + d.ip);
      const tripped = Object.entries(d.scores ?? {})
        .filter(([, x]) => x.until)
        .map(([n]) => prettyNode(n));
      if (tripped.length) {
        const listText =
          tripped.length <= 2
            ? tripped.join("、")
            : `${tripped.slice(0, 2).join("、")} 等 ${tripped.length} 条`;
        const activeText = d.node
          ? `（当前仍由 ${prettyNode(d.node)} 正常执飞）`
          : "";
        a.add(`${who} · 备用线路 ${listText} 熔断观察中${activeText}`);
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
  ShieldCheck,
  Wallet,
  Bell,
];
const pages = [
  "总览",
  "智能调度",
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
  if (!events.length) return null;
  const p0Count = events.filter((e) => eventSeverity(e.kind).code === "P0").length;
  const p1Count = events.filter((e) => eventSeverity(e.kind).code === "P1").length;
  const p2Count = events.filter((e) => eventSeverity(e.kind).code === "P2").length;
  const key = events.filter((e) => eventSeverity(e.kind).code !== "P3");
  const preview = (key.length ? key : foldHeartbeats(events)).slice(0, 4);

  return (
    <section className={s.pulseCard} aria-label="近期关键决策动态">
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
        <button type="button" className={s.pulseMoreBtn} onClick={onOpenFull}>
          完整时间轴与分级筛选
          <ArrowRight size={13} />
        </button>
      </div>
      <div className={s.pulseList}>
        {preview.map((e, idx) => {
          const sev = eventSeverity(e.kind);
          const ctx = resolveFailoverContext(events, e, currentNode);
          const remainMin = e.until ? Math.ceil((e.until - nowSec) / 60) : 0;
          return (
            <div key={`${e.time}-${e.kind}-${idx}`} className={s.pulseRow} data-tone={sev.tone}>
              <span className={s.tlSevBadge} data-tone={sev.tone}>
                {sev.code} {sev.label}
              </span>
              <strong>{eventHeadline(e)}</strong>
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
              {e.kind === "open" && e.until && remainMin > 0 && (
                <span className={s.pulseNode}>剩 {remainMin} 分钟解封</span>
              )}
              {e.ip && <span className={s.pulseIp}>{e.ip}</span>}
              <time>{clockShort(e.time)}</time>
            </div>
          );
        })}
      </div>
    </section>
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

  const allowed = live ? [0, 1, 2, 3, 4] : [];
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
    .filter((d): d is Pilot => !!(d as Pilot).dispatch);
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
              {n === 4 && !!issues.length && (
                <em className={s.badge}>{issues.length}</em>
              )}
            </button>
          ))}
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
            <button className={s.notice} onClick={() => set(4)}>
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
                onClick={() => set(1)}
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
          {d && d.dispatch.events.length > 0 && (
            <TimelinePulse
              events={d.dispatch.events}
              deviceName={d.displayName}
              currentNode={d.node}
              nowSec={live.time}
              onOpenFull={() => set(1)}
            />
          )}
        </>
      ) : (
        <div className={s.body} data-page={i}>
          {[1, 2].includes(i) && pilots.length > 0 && (
            <div className={s.identity}>
              <Laptop size={16} />
              {pilots.length === 1 ? (
                <strong>{d.displayName}</strong>
              ) : (
                <Picker
                  label="设备"
                  value={d.device}
                  change={choose}
                  options={pilots.map((x) => [
                    x.device,
                    x.displayName || "Mac",
                  ])}
                />
              )}
              <span className={live.time - d.received > 130 ? s.warn : s.good}>
                {live.time - d.received > 130 ? "● 上报过期" : "● 在线"}
              </span>
              <span>最近上报 {time(d.received)}</span>
            </div>
          )}
          {i === 1 && !d && <PublicPoolPreview live={live} />}
          {i === 1 && d && <Schedule d={d} key={d.device} />}
          {i === 2 && (
            <>
              <HealthDiagnosticBanner live={live} d={d} />
              {d ? (
                <Business d={d} />
              ) : (
                <section className={s.panel}>
                  等待已授权的设备上报，未接入的客户端不会参与业务探测。
                </section>
              )}
              <Security live={live} d={d} />
            </>
          )}
          {i === 3 && (
            <>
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
          {i === 4 && (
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
