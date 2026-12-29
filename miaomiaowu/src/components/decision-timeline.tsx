import { useMemo, useState } from "react";
import {
  Activity,
  ArrowDownRight,
  ArrowRight,
  ArrowRightLeft,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Clock3,
  History,
  Repeat2,
  Search,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  X,
  ZapOff,
} from "lucide-react";
import { SR_TARGET_IP } from "@/lib/smartrealm-config";
import { useNowSec } from "@/hooks/use-now-sec";
import s from "./decision-timeline.module.css";

export type TimelineEventRow = {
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

type EventTone = "danger" | "warn" | "switch" | "ok" | "muted";
type SeverityCode = "P0" | "P1" | "P2" | "P3";
type EventSeverity = {
  code: SeverityCode;
  label: string;
  tone: EventTone;
};

type FoldedEvent = TimelineEventRow & {
  repeatCount: number;
  earliestTime: number;
};

const NODE_PALETTE = [
  "#3b82f6",
  "#10b981",
  "#8b5cf6",
  "#f59e0b",
  "#06b6d4",
  "#ec4899",
  "#6366f1",
  "#14b8a6",
];

const REASONS: Record<string, string> = {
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
  open: "连续失败，熔断隔离",
  recovered: "探测恢复，重新参评",
  changed: "中转变更",
  exit: "出口异常",
  verified: "出口验证通过",
  select: "手动切换",
  smart_switch: "评分托管自动切线",
  auto: "恢复自动择优",
  policy: "调度偏好更新",
  business: "业务探测完成",
};

const HEARTBEAT_KINDS = new Set([
  "best",
  "margin",
  "streak",
  "cooldown",
  "manual",
  "noData",
]);

function prettyNode(n?: string): string {
  return n
    ? n
        .replace(/\s*→\s*SmartRealm$/i, "")
        .trim()
        .replace(/^(WgetCloud|JMS)-/, "$1 · ")
    : "";
}

function clockShort(t: number): string {
  return new Date(t * 1000).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function hmShort(t: number): string {
  return new Date(t * 1000).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function fullDateTime(t: number): string {
  const d = new Date(t * 1000);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${mm}-${dd} ${clockShort(t)}`;
}

function dayKey(t: number): string {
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
}

function fmtGap(sec: number): string {
  const sAbs = Math.max(0, Math.floor(sec));
  if (sAbs < 60) return `${sAbs}s`;
  const m = Math.floor(sAbs / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d`;
}

function eventSeverity(kind: string): EventSeverity {
  if (["exit", "failure", "rollback", "guard"].includes(kind)) {
    return { code: "P0", label: "严重", tone: "danger" };
  }
  if (["open", "retry"].includes(kind)) {
    return { code: "P1", label: "熔断", tone: "warn" };
  }
  if (
    [
      "changed",
      "verifiedSwitch",
      "take",
      "select",
      "auto",
      "release",
      "policy",
      "smart_switch",
    ].includes(kind)
  ) {
    return { code: "P1", label: "调度", tone: "switch" };
  }
  if (["recovered", "verified", "business"].includes(kind)) {
    return { code: "P2", label: "恢复", tone: "ok" };
  }
  return { code: "P3", label: "常规", tone: "muted" };
}

function EventGlyph({ kind }: { kind: string }) {
  if (kind === "open") return <ZapOff size={12} />;
  if (kind === "exit" || kind === "guard") return <ShieldAlert size={12} />;
  if (["failure", "rollback", "retry"].includes(kind)) {
    return <CircleAlert size={12} />;
  }
  if (
    [
      "changed",
      "verifiedSwitch",
      "take",
      "select",
      "auto",
      "release",
      "smart_switch",
    ].includes(kind)
  ) {
    return <ArrowRightLeft size={12} />;
  }
  if (kind === "verified") return <ShieldCheck size={12} />;
  if (kind === "recovered") return <CircleCheck size={12} />;
  if (kind === "business") return <Activity size={12} />;
  if (kind === "policy") return <SlidersHorizontal size={12} />;
  return <Clock3 size={11} />;
}

function foldHeartbeats(rows: TimelineEventRow[]): FoldedEvent[] {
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
  allEvents: TimelineEventRow[],
  e: TimelineEventRow,
  currentNode?: string,
): { mode: "failover" | "unaffected"; node: string } | null {
  if (e.kind !== "open" || !e.node) return null;
  const switched = allEvents.find(
    (ev) =>
      Math.abs(ev.time - e.time) <= 120 &&
      [
        "changed",
        "failure",
        "take",
        "rollback",
        "verifiedSwitch",
        "smart_switch",
      ].includes(ev.kind) &&
      ev.before === e.node &&
      ev.node &&
      ev.node !== e.node,
  );
  if (switched?.node) {
    return { mode: "failover", node: switched.node };
  }
  const activeEv = allEvents.find(
    (ev) =>
      ev.time <= e.time + 120 &&
      ev.node &&
      ev.node !== e.node &&
      [
        "best",
        "margin",
        "streak",
        "cooldown",
        "manual",
        "changed",
        "verified",
        "take",
        "smart_switch",
      ].includes(ev.kind),
  );
  const active =
    activeEv?.node ||
    (currentNode && currentNode !== e.node ? currentNode : "");
  return active ? { mode: "unaffected", node: active } : null;
}

function nodeColorMap(nodes: string[]): Map<string, string> {
  const m = new Map<string, string>();
  let idx = 0;
  for (const raw of nodes) {
    const label = prettyNode(raw);
    if (!label || m.has(label)) continue;
    m.set(label, NODE_PALETTE[idx % NODE_PALETTE.length]);
    idx++;
  }
  return m;
}

function eventVerb(e: TimelineEventRow): string {
  const nodeLabel = prettyNode(e.node);
  if (e.kind === "open" && nodeLabel) {
    return `${nodeLabel} 熔断隔离 15 分钟`;
  }
  if (e.kind === "recovered" && nodeLabel) {
    return `${nodeLabel} 连续 2 次探测成功，恢复参评`;
  }
  if (e.kind === "verified" && nodeLabel) {
    return `出口验证通过 · ${nodeLabel}`;
  }
  if (e.kind === "exit" && e.ip) {
    return `出口偏离目标 · 实测 ${e.ip}`;
  }
  return REASONS[e.kind] ?? e.kind;
}

export function DecisionTimeline({
  events,
  allEvents,
  currentNode,
  nowSec,
  title = "决策时间轴",
}: {
  events: TimelineEventRow[];
  allEvents?: TimelineEventRow[];
  currentNode?: string;
  nowSec?: number;
  title?: string;
}) {
  const [filter, setFilter] = useState<string>("重要");
  const [nodeFilter, setNodeFilter] = useState<string | null>(null);
  const [bucketFilter, setBucketFilter] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);

  const contextEvents = allEvents ?? events;
  const clockNow = useNowSec();
  const refNow = nowSec ?? Math.floor(clockNow);

  // Severity buckets
  const { p0, p1, p2, p3, important } = useMemo(() => {
    const g = {
      p0: [] as TimelineEventRow[],
      p1: [] as TimelineEventRow[],
      p2: [] as TimelineEventRow[],
      p3: [] as TimelineEventRow[],
      important: [] as TimelineEventRow[],
    };
    for (const e of events) {
      const code = eventSeverity(e.kind).code;
      if (code === "P0") g.p0.push(e);
      else if (code === "P1") g.p1.push(e);
      else if (code === "P2") g.p2.push(e);
      else g.p3.push(e);
      if (code !== "P3") g.important.push(e);
    }
    return g;
  }, [events]);

  const activeFilter =
    filter === "重要" && important.length === 0 ? "全部" : filter;

  const counts: Record<string, number> = {
    重要: important.length,
    全部: foldHeartbeats(events).length,
    P0: p0.length,
    P1: p1.length,
    P2: p2.length,
    P3: foldHeartbeats(p3).length,
  };

  // Detect short-window oscillations (A -> B -> A within 5 minutes)
  const { bounceKeys, bounceCount, switchCount, avgDeltaMs, exitDriftCount } =
    useMemo(() => {
      const switches = events
        .filter((e) => e.before && e.node && e.before !== e.node)
        .sort((a, b) => a.time - b.time);

      const bKeys = new Set<string>();
      let bCnt = 0;
      for (let i = 1; i < switches.length; i++) {
        const prev = switches[i - 1];
        const cur = switches[i];
        if (
          cur.time - prev.time <= 300 &&
          cur.before === prev.node &&
          cur.node === prev.before
        ) {
          bCnt++;
          bKeys.add(`${cur.time}-${cur.kind}-${cur.node}`);
        }
      }

      let deltaSum = 0;
      let deltaCnt = 0;
      for (const sw of switches) {
        if (sw.was && sw.delay && sw.was > 0 && sw.delay > 0) {
          deltaSum += sw.delay - sw.was;
          deltaCnt++;
        }
      }

      const drift = events.filter(
        (e) => e.kind === "exit" || (e.ip && e.ip !== SR_TARGET_IP),
      ).length;

      return {
        bounceKeys: bKeys,
        bounceCount: bCnt,
        switchCount: switches.length,
        avgDeltaMs: deltaCnt > 0 ? Math.round(deltaSum / deltaCnt) : null,
        exitDriftCount: drift,
      };
    }, [events]);

  // Build consistent colors for all nodes appearing in events
  const colors = useMemo(() => {
    const names: string[] = [];
    if (currentNode) names.push(currentNode);
    for (const e of events) {
      if (e.node) names.push(e.node);
      if (e.before) names.push(e.before);
    }
    return nodeColorMap(names);
  }, [events, currentNode]);

  // 24-bucket Activity Histogram across the event span
  const histogram = useMemo(() => {
    if (!events.length) {
      return {
        minT: refNow - 3600,
        maxT: refNow,
        step: 150,
        buckets: [] as {
          idx: number;
          start: number;
          end: number;
          p0: number;
          p1w: number;
          p1s: number;
          p2: number;
          p3: number;
          total: number;
        }[],
        maxTotal: 1,
      };
    }
    const times = events.map((e) => e.time);
    const minT = Math.min(...times);
    const maxT = Math.max(...times, refNow);
    const span = Math.max(600, maxT - minT);
    const step = span / 24;

    const buckets = Array.from({ length: 24 }, (_, idx) => ({
      idx,
      start: minT + idx * step,
      end: minT + (idx + 1) * step,
      p0: 0,
      p1w: 0,
      p1s: 0,
      p2: 0,
      p3: 0,
      total: 0,
    }));

    for (const e of events) {
      const idx = Math.min(23, Math.max(0, Math.floor((e.time - minT) / step)));
      const sev = eventSeverity(e.kind);
      const b = buckets[idx];
      if (sev.code === "P0") b.p0++;
      else if (sev.tone === "warn") b.p1w++;
      else if (sev.code === "P1") b.p1s++;
      else if (sev.code === "P2") b.p2++;
      else b.p3++;
      b.total++;
    }

    const maxTotal = Math.max(1, ...buckets.map((b) => b.total));
    return { minT, maxT, step, buckets, maxTotal };
  }, [events, refNow]);

  // Reconstruct Active Route Flight Ribbon (swimlane segments across time)
  const routeRibbon = useMemo(() => {
    const switches = events
      .filter((e) => e.before && e.node)
      .sort((a, b) => a.time - b.time);

    if (!switches.length) {
      const fallback = prettyNode(currentNode || events[0]?.node);
      if (!fallback) return { segments: [], shareList: [] };
      return {
        segments: [
          {
            node: fallback,
            start: histogram.minT,
            end: histogram.maxT,
            pct: 100,
          },
        ],
        shareList: [{ node: fallback, pct: 100, duration: histogram.maxT - histogram.minT }],
      };
    }

    const startT = Math.min(histogram.minT, switches[0].time - 300);
    const endT = Math.max(histogram.maxT, switches[switches.length - 1].time + 60);
    const totalSpan = Math.max(1, endT - startT);

    const rawSegs: { node: string; start: number; end: number }[] = [];
    let cursor = startT;
    let curLabel = prettyNode(switches[0].before);

    for (const sw of switches) {
      if (sw.time > cursor && curLabel) {
        rawSegs.push({ node: curLabel, start: cursor, end: sw.time });
      }
      curLabel = prettyNode(sw.node);
      cursor = sw.time;
    }
    if (endT > cursor && curLabel) {
      rawSegs.push({ node: curLabel, start: cursor, end: endT });
    }

    const shareMap = new Map<string, number>();
    const segments = rawSegs.map((seg) => {
      const dur = Math.max(1, seg.end - seg.start);
      shareMap.set(seg.node, (shareMap.get(seg.node) ?? 0) + dur);
      return {
        ...seg,
        pct: (dur / totalSpan) * 100,
      };
    });

    const shareList = [...shareMap.entries()]
      .map(([node, duration]) => ({
        node,
        duration,
        pct: Math.round((duration / totalSpan) * 100),
      }))
      .sort((a, b) => b.duration - a.duration)
      .slice(0, 6);

    return { segments, shareList };
  }, [events, currentNode, histogram.minT, histogram.maxT]);

  // Apply all filters (severity, node, time bucket, search)
  const folded = useMemo(() => {
    const q = query.trim().toLowerCase();
    const rawFiltered = events.filter((e) => {
      const code = eventSeverity(e.kind).code;
      if (activeFilter === "重要" && code === "P3") return false;
      if (
        activeFilter !== "重要" &&
        activeFilter !== "全部" &&
        code !== activeFilter
      ) {
        return false;
      }
      if (nodeFilter) {
        const n1 = prettyNode(e.node);
        const n2 = prettyNode(e.before);
        const n3 = prettyNode(e.other);
        if (n1 !== nodeFilter && n2 !== nodeFilter && n3 !== nodeFilter) {
          return false;
        }
      }
      if (bucketFilter !== null) {
        const b = histogram.buckets[bucketFilter];
        if (b && (e.time < b.start || e.time > b.end + 0.001)) {
          return false;
        }
      }
      if (q) {
        const hay = [
          eventVerb(e),
          prettyNode(e.node),
          prettyNode(e.before),
          prettyNode(e.other),
          e.ip ?? "",
          e.kind,
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return activeFilter === "全部" || activeFilter === "P3"
      ? foldHeartbeats(rawFiltered)
      : rawFiltered.map((e) => ({
          ...e,
          repeatCount: 1,
          earliestTime: e.time,
        }));
  }, [events, activeFilter, nodeFilter, bucketFilter, query, histogram.buckets]);

  const visible = showAll ? folded : folded.slice(0, 15);
  const dayGroups = useMemo(() => {
    const out: { day: string; items: FoldedEvent[] }[] = [];
    for (const item of visible) {
      const day = dayKey(item.time);
      const last = out[out.length - 1];
      if (last && last.day === day) last.items.push(item);
      else out.push({ day, items: [item] });
    }
    return out;
  }, [visible]);

  const activeNodeDisplay = prettyNode(currentNode);

  return (
    <section className={s.shell}>
      {/* === Top Header === */}
      <div className={s.header}>
        <div className={s.headerLeft}>
          <div className={s.iconBox}>
            <History size={17} />
          </div>
          <div className={s.titleGroup}>
            <div className={s.titleLine}>
              <h2 className={s.title}>{title}</h2>
              <span className={s.countChip}>{events.length} 条记录</span>
              {activeNodeDisplay && (
                <span className={s.activeNodePill}>
                  <i className={s.livePulse} />
                  执飞 {activeNodeDisplay}
                </span>
              )}
            </div>
            <span className={s.subtitle}>
              自动追踪线路切换收益、短时震荡回弹、熔断隔离与出口合规状态
            </span>
          </div>
        </div>

        <div className={s.headerControls}>
          <div className={s.segBar} role="group" aria-label="按事件等级筛选">
            {(
              [
                ["重要", "重要 P0–P2", ""],
                ["全部", "全部", ""],
                ["P0", "P0 严重", "#f43f5e"],
                ["P1", "P1 调度", "#3b82f6"],
                ["P2", "P2 恢复", "#10b981"],
                ["P3", "P3 常规", "#94a3b8"],
              ] as const
            ).map(([key, label, dot]) => (
              <button
                key={key}
                type="button"
                className={s.segBtn}
                data-active={activeFilter === key ? "true" : undefined}
                onClick={() => {
                  setFilter(key);
                  setShowAll(false);
                }}
              >
                {dot && (
                  <span
                    className={s.segDot}
                    style={{ background: dot }}
                  />
                )}
                {label}
                {counts[key] > 0 && (
                  <em className={s.segNum}>{counts[key]}</em>
                )}
              </button>
            ))}
          </div>

          <div className={s.searchWrap}>
            <Search size={13} className={s.searchIcon} />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索节点、原因、IP…"
              className={s.searchInput}
            />
            {query && (
              <button
                type="button"
                className={s.searchClear}
                onClick={() => setQuery("")}
                aria-label="清空搜索"
              >
                <X size={11} />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* === Flight Recorder Analytics Bento === */}
      {events.length > 0 && (
        <div className={s.analyticsGrid}>
          {/* Left: Activity Histogram + Active Route Swimlane */}
          <div className={s.flightCard}>
            <div className={s.cardMicroHead}>
              <span>
                <strong>决策时间分布</strong> · 点击柱条定位时段
              </span>
              <span className={s.cardMicroMeta}>
                {hmShort(histogram.minT)} – {hmShort(histogram.maxT)}
              </span>
            </div>

            <div className={s.histWrap}>
              {histogram.buckets.map((b) => {
                const hPct = (n: number) =>
                  n > 0 ? `${Math.max(8, (n / histogram.maxTotal) * 100)}%` : "0%";
                const tip = `${hmShort(b.start)}–${hmShort(b.end)} · 共 ${b.total} 条（P0:${b.p0} 调度:${b.p1s} 熔断:${b.p1w} 恢复:${b.p2}）`;
                return (
                  <button
                    key={b.idx}
                    type="button"
                    className={s.histCol}
                    data-empty={b.total === 0 ? "true" : undefined}
                    data-selected={bucketFilter === b.idx ? "true" : undefined}
                    title={tip}
                    onClick={() => {
                      if (b.total === 0) return;
                      setBucketFilter((cur) => (cur === b.idx ? null : b.idx));
                    }}
                  >
                    {b.p3 > 0 && (
                      <span
                        className={s.histSeg}
                        style={{ height: hPct(b.p3), background: "#94a3b8" }}
                      />
                    )}
                    {b.p2 > 0 && (
                      <span
                        className={s.histSeg}
                        style={{ height: hPct(b.p2), background: "#10b981" }}
                      />
                    )}
                    {b.p1s > 0 && (
                      <span
                        className={s.histSeg}
                        style={{ height: hPct(b.p1s), background: "#3b82f6" }}
                      />
                    )}
                    {b.p1w > 0 && (
                      <span
                        className={s.histSeg}
                        style={{ height: hPct(b.p1w), background: "#f59e0b" }}
                      />
                    )}
                    {b.p0 > 0 && (
                      <span
                        className={s.histSeg}
                        style={{ height: hPct(b.p0), background: "#f43f5e" }}
                      />
                    )}
                  </button>
                );
              })}
            </div>

            <div className={s.histAxis}>
              <span>{hmShort(histogram.minT)}</span>
              <span>{hmShort((histogram.minT + histogram.maxT) / 2)}</span>
              <span>{hmShort(histogram.maxT)}</span>
            </div>

            {routeRibbon.segments.length > 0 && (
              <div className={s.ribbonSection}>
                <div className={s.cardMicroHead}>
                  <span>
                    <strong>线路执飞轨迹</strong> · 点击节点筛选
                  </span>
                </div>
                <div className={s.ribbonTrack}>
                  {routeRibbon.segments.map((seg, i) => (
                    <button
                      key={`${seg.node}-${i}`}
                      type="button"
                      className={s.ribbonSeg}
                      data-dim={
                        nodeFilter && nodeFilter !== seg.node
                          ? "true"
                          : undefined
                      }
                      style={{
                        width: `${Math.max(seg.pct, 2)}%`,
                        background: colors.get(seg.node) ?? "#3b82f6",
                      }}
                      title={`${seg.node} · ${hmShort(seg.start)}–${hmShort(seg.end)} (${fmtGap(seg.end - seg.start)})`}
                      onClick={() =>
                        setNodeFilter((cur) =>
                          cur === seg.node ? null : seg.node,
                        )
                      }
                    />
                  ))}
                </div>
                <div className={s.ribbonLegend}>
                  {routeRibbon.shareList.map((item) => (
                    <button
                      key={item.node}
                      type="button"
                      className={s.nodeFilterChip}
                      data-active={
                        nodeFilter === item.node ? "true" : undefined
                      }
                      onClick={() =>
                        setNodeFilter((cur) =>
                          cur === item.node ? null : item.node,
                        )
                      }
                    >
                      <span
                        className={s.nodeFilterDot}
                        style={{
                          background: colors.get(item.node) ?? "#3b82f6",
                        }}
                      />
                      <span>{item.node}</span>
                      <span className={s.nodeFilterPct}>{item.pct}%</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Right: 2x2 Decision Intelligence HUD */}
          <div className={s.hudGrid}>
            <div className={s.hudTile}>
              <div className={s.hudLabel}>
                <span>调度切线</span>
                <ArrowRightLeft size={12} />
              </div>
              <div
                className={s.hudValue}
                data-tone={bounceCount > 0 ? "warn" : "switch"}
              >
                {switchCount} 次
              </div>
              <div className={s.hudSub}>
                {bounceCount > 0
                  ? `检测到 ${bounceCount} 次短时往返`
                  : "线路切换平稳无震荡"}
              </div>
            </div>

            <div className={s.hudTile}>
              <div className={s.hudLabel}>
                <span>切线平均收益</span>
                {avgDeltaMs != null && avgDeltaMs <= 0 ? (
                  <ArrowDownRight size={13} className="text-emerald-500" />
                ) : (
                  <ArrowUpRight size={13} className="text-amber-500" />
                )}
              </div>
              <div
                className={s.hudValue}
                data-tone={
                  avgDeltaMs == null
                    ? undefined
                    : avgDeltaMs <= 0
                      ? "ok"
                      : "warn"
                }
              >
                {avgDeltaMs == null
                  ? "—"
                  : `${avgDeltaMs > 0 ? "+" : ""}${avgDeltaMs} ms`}
              </div>
              <div className={s.hudSub}>
                {avgDeltaMs == null
                  ? "暂无含延迟对比的切换"
                  : avgDeltaMs <= 0
                    ? "平均延迟进一步降低"
                    : "综合稳定分优先触发"}
              </div>
            </div>

            <div className={s.hudTile}>
              <div className={s.hudLabel}>
                <span>异常与自愈</span>
                <CircleCheck size={12} />
              </div>
              <div
                className={s.hudValue}
                data-tone={p0.length > 0 ? "danger" : "ok"}
              >
                {p0.length} / {p2.length}
              </div>
              <div className={s.hudSub}>
                P0 严重 {p0.length} · 自动恢复 {p2.length}
              </div>
            </div>

            <div className={s.hudTile}>
              <div className={s.hudLabel}>
                <span>固定出口合规</span>
                <ShieldCheck size={12} />
              </div>
              <div
                className={s.hudValue}
                data-tone={exitDriftCount > 0 ? "danger" : "ok"}
              >
                {exitDriftCount === 0 ? "100%" : `${exitDriftCount} 次异常`}
              </div>
              <div className={s.hudSub}>
                {exitDriftCount === 0
                  ? `全程锁定 ${SR_TARGET_IP}`
                  : "存在出口 IP 偏离记录"}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Active Slice Filter Indicator */}
      {(nodeFilter || bucketFilter !== null) && (
        <div className={s.activeFiltersBar}>
          <span className="text-muted-foreground">已应用聚焦筛选：</span>
          {nodeFilter && (
            <button
              type="button"
              className={s.activeFilterTag}
              onClick={() => setNodeFilter(null)}
            >
              节点：{nodeFilter}
              <X size={11} />
            </button>
          )}
          {bucketFilter !== null && histogram.buckets[bucketFilter] && (
            <button
              type="button"
              className={s.activeFilterTag}
              onClick={() => setBucketFilter(null)}
            >
              时段：{hmShort(histogram.buckets[bucketFilter].start)}–
              {hmShort(histogram.buckets[bucketFilter].end)}
              <X size={11} />
            </button>
          )}
        </div>
      )}

      {/* === Chronology Stream === */}
      {!folded.length ? (
        <div className={s.empty}>
          <CircleCheck size={20} className="opacity-45" />
          <span>当前筛选条件下暂无决策记录</span>
        </div>
      ) : (
        <div className={s.stream}>
          {dayGroups.map((g) => (
            <div key={g.day} className={s.daySection}>
              <div className={s.dayHeader}>
                <span className={s.dayBadge}>
                  {g.day}
                  <span className={s.dayCount}>· {g.items.length} 条</span>
                </span>
                <span className={s.dayRule} />
              </div>

              <div>
                {g.items.map((e, idx) => {
                  const sev = eventSeverity(e.kind);
                  const isFolded = e.repeatCount > 1;
                  const rowKey = `${e.time}-${e.kind}-${idx}`;
                  const expanded = expandedKey === rowKey;
                  const nextOlder = g.items[idx + 1];
                  const gapLabel =
                    nextOlder && e.time > nextOlder.time
                      ? `+${fmtGap(e.time - nextOlder.time)}`
                      : "";
                  const hasSwitch = Boolean(e.before && e.node);
                  const deltaMs =
                    e.was && e.delay && e.was > 0 && e.delay > 0
                      ? e.delay - e.was
                      : null;
                  const isBounce = bounceKeys.has(
                    `${e.time}-${e.kind}-${e.node}`,
                  );
                  const fromName = prettyNode(e.before);
                  const toName = prettyNode(e.node);
                  const failoverCtx =
                    e.kind === "open"
                      ? resolveFailoverContext(contextEvents, e, currentNode)
                      : null;
                  const remainMin =
                    e.kind === "open" && e.until
                      ? Math.ceil((e.until - refNow) / 60)
                      : 0;

                  return (
                    <div key={rowKey} className={s.rowWrap}>
                      <div
                        className={s.eventRow}
                        data-expanded={expanded ? "true" : undefined}
                        onClick={() =>
                          setExpandedKey((k) => (k === rowKey ? null : rowKey))
                        }
                      >
                        {/* Col 1: Monospace Timestamp */}
                        <div className={s.timeCol}>
                          <span className={s.timeMain}>
                            {isFolded
                              ? `${hmShort(e.earliestTime)}–${hmShort(e.time)}`
                              : clockShort(e.time)}
                          </span>
                          {gapLabel && (
                            <span
                              className={s.timeGap}
                              title="距离上一条事件的时间间隔"
                            >
                              {gapLabel}
                            </span>
                          )}
                        </div>

                        {/* Col 2: Precision Spine */}
                        <div className={s.spineCol} aria-hidden="true">
                          <span className={s.spineLine} />
                          <span className={s.nodeIcon} data-tone={sev.tone}>
                            <EventGlyph kind={e.kind} />
                          </span>
                        </div>

                        {/* Col 3: Structured Event Body (No duplicate headlines!) */}
                        <div className={s.contentCol}>
                          <div className={s.contentTop}>
                            <span className={s.sevTag} data-tone={sev.tone}>
                              {sev.code} {sev.label}
                            </span>
                            <span className={s.verbTitle}>{eventVerb(e)}</span>
                            {isBounce && (
                              <span
                                className={s.bounceBadge}
                                title="5 分钟内与前一次切换形成往返"
                              >
                                <Repeat2 size={10.5} />
                                短时回弹
                              </span>
                            )}
                            {isFolded && (
                              <span className={s.repeatTag}>
                                ×{e.repeatCount} 轮
                              </span>
                            )}
                          </div>

                          {hasSwitch ? (
                            <div className={s.routeDiff}>
                              <span className={s.fromNode}>
                                <span
                                  className={s.nodeDotSm}
                                  style={{
                                    background:
                                      colors.get(fromName) ?? "#94a3b8",
                                  }}
                                />
                                {fromName}
                                {e.was ? (
                                  <span className={s.latencyTag}>
                                    {e.was}ms
                                  </span>
                                ) : null}
                              </span>
                              <ArrowRight size={13} className={s.diffArrow} />
                              <span className={s.toNode}>
                                <span
                                  className={s.nodeDotSm}
                                  style={{
                                    background: colors.get(toName) ?? "#3b82f6",
                                  }}
                                />
                                {toName}
                                {e.delay ? (
                                  <span className={s.latencyTag}>
                                    {e.delay}ms
                                  </span>
                                ) : null}
                              </span>
                            </div>
                          ) : (
                            <div className={s.contextLine}>
                              {e.kind === "open" && failoverCtx && (
                                <span className={s.ctxPill} data-tone="ok">
                                  {failoverCtx.mode === "failover"
                                    ? `已自动容灾切至 ${prettyNode(failoverCtx.node)}`
                                    : `备用线路隔离 · 持续由 ${prettyNode(failoverCtx.node)} 执飞`}
                                </span>
                              )}
                              {e.kind === "open" && e.until && (
                                <span
                                  className={s.ctxPill}
                                  data-tone={remainMin > 0 ? "warn" : undefined}
                                >
                                  {remainMin > 0
                                    ? `冷却至 ${hmShort(e.until)}（剩 ${remainMin}m）`
                                    : `冷却于 ${hmShort(e.until)} 结束`}
                                </span>
                              )}
                              {e.kind === "recovered" && (
                                <span className={s.ctxPill} data-tone="ok">
                                  已重新加入自动调度候选池
                                </span>
                              )}
                              {e.node &&
                                e.kind !== "open" &&
                                e.kind !== "recovered" &&
                                e.kind !== "verified" && (
                                  <span className={s.ctxPill}>
                                    {toName}
                                    {e.delay ? ` · ${e.delay} ms` : ""}
                                  </span>
                                )}
                              {e.other && e.other !== e.node && (
                                <span className={s.ctxPill}>
                                  候选 {prettyNode(e.other)}
                                </span>
                              )}
                              {e.kind === "business" && e.count != null && (
                                <span
                                  className={s.ctxPill}
                                  data-tone={
                                    e.count >= (e.total ?? 6) * 0.8
                                      ? "ok"
                                      : "warn"
                                  }
                                >
                                  {e.count} / {e.total ?? 6} 站点正常
                                </span>
                              )}
                              {["margin", "streak", "cooldown"].includes(
                                e.kind,
                              ) && (
                                <>
                                  {e.gap != null && e.margin != null && (
                                    <span className={s.ctxPill}>
                                      分差 {e.gap} / 门槛 {e.margin}
                                    </span>
                                  )}
                                  {!!e.streak && (
                                    <span className={s.ctxPill}>
                                      连胜 {e.streak} 轮
                                    </span>
                                  )}
                                  {e.kind === "cooldown" && !!e.remaining && (
                                    <span className={s.ctxPill}>
                                      冷却剩 {e.remaining}s
                                    </span>
                                  )}
                                </>
                              )}
                            </div>
                          )}
                        </div>

                        {/* Col 4: Right Telemetry Badges */}
                        <div className={s.rightCol}>
                          {deltaMs !== null && (
                            <span
                              className={s.deltaPill}
                              data-dir={
                                deltaMs < 0
                                  ? "better"
                                  : deltaMs > 0
                                    ? "worse"
                                    : "flat"
                              }
                              title={`切换后延迟变化：${e.was}ms → ${e.delay}ms`}
                            >
                              {deltaMs < 0 ? (
                                <ArrowDownRight size={12} />
                              ) : deltaMs > 0 ? (
                                <ArrowUpRight size={12} />
                              ) : null}
                              {deltaMs > 0 ? `+${deltaMs}` : deltaMs} ms
                            </span>
                          )}
                          {e.ip && (
                            <span
                              className={s.ipBadge}
                              data-ok={e.ip === SR_TARGET_IP ? "true" : "false"}
                              title={
                                e.ip === SR_TARGET_IP
                                  ? "实测出口与固定出口一致"
                                  : `警告：实测出口偏离固定出口 ${SR_TARGET_IP}`
                              }
                            >
                              {e.ip === SR_TARGET_IP ? (
                                <ShieldCheck size={12} />
                              ) : (
                                <ShieldAlert size={12} />
                              )}
                              {e.ip}
                            </span>
                          )}
                          <ChevronRight
                            size={14}
                            className={s.expandChevron}
                          />
                        </div>
                      </div>

                      {/* Expanded Diagnostic Strip */}
                      {expanded && (
                        <div className={s.detailDrawer}>
                          {hasSwitch && e.was && e.delay && (
                            <div className={s.compareBarWrap}>
                              <div className={s.detailKey}>
                                切线前后延迟对比
                              </div>
                              {(() => {
                                const maxMs = Math.max(e.was, e.delay, 1);
                                return (
                                  <>
                                    <div className={s.compareRow}>
                                      <span className="truncate text-muted-foreground">
                                        切前 · {fromName}
                                      </span>
                                      <div className={s.compareTrack}>
                                        <div
                                          className={s.compareFill}
                                          style={{
                                            width: `${(e.was / maxMs) * 100}%`,
                                            background: "#94a3b8",
                                          }}
                                        />
                                      </div>
                                      <span className="text-right font-mono text-muted-foreground">
                                        {e.was} ms
                                      </span>
                                    </div>
                                    <div className={s.compareRow}>
                                      <span className="truncate font-semibold text-foreground">
                                        切后 · {toName}
                                      </span>
                                      <div className={s.compareTrack}>
                                        <div
                                          className={s.compareFill}
                                          style={{
                                            width: `${(e.delay / maxMs) * 100}%`,
                                            background:
                                              e.delay <= e.was
                                                ? "#10b981"
                                                : "#3b82f6",
                                          }}
                                        />
                                      </div>
                                      <span className="text-right font-mono font-semibold text-foreground">
                                        {e.delay} ms
                                      </span>
                                    </div>
                                  </>
                                );
                              })()}
                            </div>
                          )}

                          <div className={s.detailGrid}>
                            <div className={s.detailCell}>
                              <span className={s.detailKey}>精确时间</span>
                              <span className={s.detailVal}>
                                {fullDateTime(e.time)}
                              </span>
                            </div>
                            <div className={s.detailCell}>
                              <span className={s.detailKey}>事件代码</span>
                              <span className={s.detailVal}>
                                {sev.code} · {e.kind}
                              </span>
                            </div>
                            {e.ip && (
                              <div className={s.detailCell}>
                                <span className={s.detailKey}>实测出口 IP</span>
                                <span className={s.detailVal}>
                                  {e.ip}{" "}
                                  {e.ip === SR_TARGET_IP ? "（合规）" : "（异常）"}
                                </span>
                              </div>
                            )}
                            {e.other && (
                              <div className={s.detailCell}>
                                <span className={s.detailKey}>对照候选</span>
                                <span className={s.detailVal}>
                                  {prettyNode(e.other)}
                                </span>
                              </div>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}

          {folded.length > 15 && (
            <div className={s.moreWrap}>
              <button
                type="button"
                className={s.moreBtn}
                onClick={() => setShowAll((v) => !v)}
              >
                <span>
                  {showAll
                    ? "收起更早记录"
                    : `展开更早 ${folded.length - 15} 条记录`}
                </span>
                <ChevronDown
                  size={14}
                  style={{
                    transform: showAll ? "rotate(180deg)" : undefined,
                    transition: "transform 0.16s ease",
                  }}
                />
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
