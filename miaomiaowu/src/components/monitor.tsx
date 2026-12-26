import type { Device } from "./route-controls";
import { useState } from "react";
import {
  AreaChart,
  Area,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  CartesianGrid,
  ComposedChart,
  Bar,
  Line,
} from "recharts";
import {
  ArrowRight,
  Laptop,
  Waypoints,
  Globe2,
  ChevronDown,
  Activity,
  Server,
  Radio,
  Clock3,
  X,
} from "lucide-react";
import s from "./monitor.module.css";
import { SR_TARGET_IP } from "@/lib/smartrealm-config";
type Client = {
  receipts?: { node: string; last: number; minutes: number }[];
  devices?: Device[];
  landing?: string;
  last: number;
  started: number;
  rate: [number, number] | null;
  history: number[][];
};
type Line = {
  country?: string;
  provider: string;
  name: string;
  ms: number | null;
  ok: number;
  tests: number;
};
export type HardeningStatus = {
  ntp: boolean;
  bbr: string;
  tcpRmemMax: number;
  conntrackAcct: boolean;
  ssfpActive: boolean;
  ssfpVersion: string;
  ebpf: {
    rewritten: number;
    unchanged: number;
    adjust_fail: number;
    parse_fail: number;
    marked: number;
  };
  latencyActive: boolean;
  handshakeDelayMs: number;
  handshakeJitterMs: number;
  ackDelayMs: number;
  dropped: number;
  overlimits: number;
  updatedAt?: number;
};

export type Status = {
  time: number;
  network: { time: number; ip: string | null; lines: Line[] } | null;
  clients: Record<number, Client>;
  subscriptionVisits?: Record<string, { client: string; visited: number }>;
  hardening?: HardeningStatus;
  samples?: number[][];
  host?: {
    uptime: number;
    cores: number;
    load: number;
    memory: number[];
    disk: number[];
    cpu: number;
    tx: number;
    rx: number;
    services: Record<string, boolean>;
    connections: number;
  };
};
const clock = (t: number) =>
  new Date(t * 1000).toLocaleTimeString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
  });
const date = (t: number) =>
  new Date((t + 28800) * 1000).toISOString().slice(5, 10);
function bytes(x: number) {
  const i = Math.min(4, Math.floor(Math.log(Math.max(x, 1)) / Math.log(1024)));
  return (
    (x / 1024 ** i).toFixed(i ? 1 : 0) +
    " " +
    ["B", "KiB", "MiB", "GiB", "TiB"][i]
  );
}
const speed = (x: number) => bytes(x) + "/s";
const active = (v: Client, t: number) => v.last > 0 && t - v.last <= 60;
const tip = {
  color: "var(--popover-foreground)",
  background: "var(--popover)",
  border: "1px solid var(--border)",
  borderRadius: 10,
  fontSize: 12,
  boxShadow: "var(--sr-shadow-md)",
};
export function LiveRate({ client, time }: { client?: Client; time: number }) {
  if (!client) return null;
  return (
    <small className={s.rate}>
      <i data-up={active(client, time)} />
      {active(client, time) ? "活跃" : "空闲"}{" "}
      {client.rate && (
        <>
          ↑ {speed(client.rate[0])}{'\u3000'}↓ {speed(client.rate[1])}
        </>
      )}
    </small>
  );
}
export function Chain({
  client,
  name,
  network,
  time,
}: {
  client: Client;
  name: string;
  network: Status["network"];
  time: number;
}) {
  const exit = network && time - network.time < 420 ? network.ip : null;
  const devices = client.devices?.length ? client.devices : [null];
  return (
    <>
      {devices.map((device) => {
        const fresh = device && time - device.received <= 150;
        const country = network?.lines.find(
          (l) => "JMS-" + l.name === device?.node,
        )?.country;
        return (
          <span key={device?.device ?? name} className={s.chain}>
            <span>
              <Laptop size={16} />
              {device ? device.displayName || device.alias || name : name}
            </span>
            <ArrowRight size={14} />
            <span>
              <Waypoints size={16} />
              {device
                ? (fresh ? "" : "上次：") +
                  device.node +
                  (country ? " · " + country : "") +
                  " · " +
                  (device.delay ? device.delay + " ms" : "待测")
                : "自动择快 · 中转未上报"}
            </span>
            <ArrowRight size={14} />
            <span>
              <Server size={16} />
              配置落地 {client.landing ?? "未确认"}
            </span>
            <ArrowRight size={14} />
            <span
              data-alert={device && device.ip !== client.landing ? "yes" : "no"}
            >
              <Globe2 size={16} />
              {device
                ? (fresh ? "实测出口 " : "上次出口 ") + device.ip
                : "VPS 出口 " + (exit ?? "待检测")}
            </span>
            {device && (
              <span>
                {fresh ? "上报于 " : "已过期 · "}
                {clock(device.received)}
              </span>
            )}
          </span>
        );
      })}
    </>
  );
}
export type OverviewTraffic = {
  title: string;
  total: string;
  up: string;
  down: string;
  single: boolean;
  activeId: number | null;
  activeName?: string;
  activeRatioText?: string;
  subCount: number;
  slices: { id: number; name: string; fraction: number; color: string; pct: string }[];
  onToggle: (id: number) => void;
  onClear: () => void;
};
export function Overview({
  data,
  busy,
  probe,
  traffic,
}: {
  data: Status;
  busy: string | null;
  probe: () => void;
  traffic?: OverviewTraffic;
}) {
  const { host: h, network: n, clients, time } = data;
  const [expanded, set] = useState(false);
  const [filter, choose] = useState("全部");
  const lines = n?.lines ?? [];
  const good = lines.filter((x) => x.ms !== null);
  const stale = !n || time - n.time > 420;
  const alerts: string[] = [];
  if (stale) alerts.push("线路与出口数据待更新");
  else if (n?.ip !== SR_TARGET_IP)
    alerts.push(n?.ip ? "出口偏离 " + SR_TARGET_IP : "出口检测失败");
  if (h) {
    for (const [name, ok] of Object.entries(h.services))
      if (!ok) alerts.push(name + " 异常");
    if (h.disk[0] / h.disk[1] > 0.9) alerts.push("磁盘已用超过 90%");
  }
  const list = lines
    .filter((l) => filter === "全部" || l.provider === filter)
    .sort((a, b) => (a.ms ?? -1) - (b.ms ?? -1));
  const values = Object.values(clients);
  const samples =
    data.samples?.map(([t, tx, rx]) => ({ t: clock(t), tx, rx })) ?? [];
  let donutOffset = 0;

  return (
    <div className={s.overview}>
      {alerts.length > 0 && (
        <div role="alert" className={s.alert}>
          {alerts.join(" · ")}
        </div>
      )}
      {h && (
        <div className={s.grid}>
          {/* Left Hero: Live VPS Network + Cumulative Traffic + Integrated Probe Footer */}
          <section className={s.net}>
            <div className={s.netHead}>
              <h2>
                <Activity size={17} />
                实时态势
                <span className={s.liveBadge}>
                  <i />
                  LIVE
                </span>
              </h2>
              <div className={s.netHeadMeta}>
                {traffic?.activeName && (
                  <button
                    type="button"
                    className={s.focusChip}
                    onClick={traffic.onClear}
                    title="返回全部订阅"
                  >
                    聚焦：{traffic.activeName}
                    <X size={11.5} />
                  </button>
                )}
                <small>VPS · {clock(time)}</small>
              </div>
            </div>

            <div className={s.heroKpis}>
              <div className={s.liveSpeedBlock}>
                <div className={s.kpiItem}>
                  <span className={s.kpiLabelUp}>↑ 实时发送</span>
                  <strong>{speed(h.tx)}</strong>
                </div>
                <div className={s.kpiItem}>
                  <span className={s.kpiLabelDown}>↓ 实时接收</span>
                  <strong>{speed(h.rx)}</strong>
                </div>
              </div>
              {traffic && (
                <div className={s.cumBlock}>
                  <span className={s.cumLabel}>
                    {traffic.title} · 累计流量
                  </span>
                  <div className={s.cumValRow}>
                    <b>{traffic.total}</b>
                    <small>GiB</small>
                  </div>
                  <div className={s.cumSplit}>
                    <span>
                      <em>↑</em> {traffic.up}
                    </span>
                    <span>
                      <em>↓</em> {traffic.down}
                    </span>
                  </div>
                </div>
              )}
            </div>

            <div className={s.plot}>
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart
                  data={samples}
                  margin={{ left: 2, right: 2, top: 6, bottom: 0 }}
                >
                  <defs>
                    {["#3b82f6", "#14b8a6"].map((c, i) => (
                      <linearGradient
                        key={i}
                        id={"net" + i}
                        x1="0"
                        y1="0"
                        x2="0"
                        y2="1"
                      >
                        <stop offset="0%" stopColor={c} stopOpacity={0.26} />
                        <stop offset="100%" stopColor={c} stopOpacity={0.01} />
                      </linearGradient>
                    ))}
                  </defs>
                  <CartesianGrid
                    vertical={false}
                    stroke="var(--border)"
                    strokeDasharray="3 3"
                  />
                  <XAxis dataKey="t" hide />
                  <Tooltip
                    contentStyle={tip}
                    formatter={(v) => speed(Number(v))}
                  />
                  {["tx", "rx"].map((k, i) => (
                    <Area
                      key={k}
                      dataKey={k}
                      type="monotone"
                      name={i ? "接收" : "发送"}
                      isAnimationActive={false}
                      stroke={i ? "#14b8a6" : "#3b82f6"}
                      strokeWidth={2}
                      fill={"url(#net" + i + ")"}
                    />
                  ))}
                </AreaChart>
              </ResponsiveContainer>
            </div>
            <div className={s.axis}>
              <span>{samples[0]?.t}</span>
              <span>每 10 秒采样</span>
              <span>{samples[samples.length - 1]?.t}</span>
            </div>

            {/* Integrated Telemetry & Line Probe Footer (replaces the old floating routes bar!) */}
            <div className={s.bottom}>
              <div className={s.bottomStats}>
                <span>
                  活跃{" "}
                  <b>
                    {values.filter((v) => active(v, time)).length}/{values.length}
                  </b>
                </span>
                <span className={s.footDot}>·</span>
                <span>
                  TCP <b>{h.connections}</b>
                </span>
                <span className={s.footDot}>·</span>
                <span>
                  出口 <b>{stale ? "待检测" : n?.ip || "失败"}</b>
                </span>
              </div>
              <div className={s.bottomActions}>
                <button
                  type="button"
                  className={s.inlineProbeToggle}
                  aria-expanded={expanded}
                  onClick={() => set(!expanded)}
                  title="展开或收起 35 条中转线路 TCP 探测详情"
                >
                  <Radio size={13} />
                  <span>
                    线路 {stale ? "—" : `${good.length}/${lines.length}`}
                  </span>
                  <ChevronDown
                    size={13}
                    style={{
                      transform: expanded ? "rotate(180deg)" : "",
                      transition: "transform 0.2s ease",
                    }}
                  />
                </button>
                <button
                  type="button"
                  className={s.inlineProbeRun}
                  disabled={!!busy}
                  onClick={() => {
                    set(true);
                    probe();
                  }}
                >
                  {busy === "probe" ? "探测中…" : "探测"}
                </button>
              </div>
            </div>
          </section>

          {/* Right Card: Compact 3-Column Host Pulse + Interactive Traffic Share Ring */}
          <section className={s.box}>
            <div className={s.hostTop}>
              <h2>
                <Server size={16} />
                主机脉搏
                <small>
                  <Clock3 size={13} />
                  {Math.floor(h.uptime / 86400)}天
                  {Math.floor(h.uptime / 3600) % 24}时
                </small>
              </h2>
              <div className={s.hostGauges}>
                {["CPU", "内存", "磁盘"].map((key, i) => {
                  const v = i === 1 ? h.memory : h.disk;
                  const p = i ? (v[0] / v[1]) * 100 : h.cpu;
                  const sub = i
                    ? `${bytes(v[0])} / ${bytes(v[1])}`
                    : `${h.cores}核 · 负载 ${h.load}`;
                  return (
                    <div key={key} className={s.gaugeCard} title={sub}>
                      <div className={s.gaugeHead}>
                        <span>{key}</span>
                        <b>{p.toFixed(1)}%</b>
                      </div>
                      <div className={s.gaugeTrack}>
                        <i
                          style={{
                            width: `${Math.min(100, Math.max(2, p))}%`,
                            background:
                              p >= 90
                                ? "var(--sr-danger)"
                                : ["#2563eb", "#0d9488", "#6366f1"][i],
                          }}
                        />
                      </div>
                      <em className={s.gaugeSub}>{sub}</em>
                    </div>
                  );
                })}
              </div>
              <div className={s.svcCompact}>
                {Object.entries(h.services).map(([k, v]) => (
                  <span key={k} title={v ? "运行中" : "异常"}>
                    <i data-up={v} />
                    {k}
                  </span>
                ))}
              </div>
            </div>

            {traffic && (
              <div className={s.sharePanel}>
                <div className={s.miniRing}>
                  <svg viewBox="0 0 120 120" aria-hidden>
                    <circle
                      cx="60"
                      cy="60"
                      r="48"
                      stroke="var(--muted)"
                      strokeWidth="11"
                    />
                    {traffic.slices.map((r) => {
                      const start = donutOffset;
                      donutOffset += r.fraction * 100;
                      const len = r.fraction * 100;
                      if (!len) return null;
                      return (
                        <circle
                          key={r.id}
                          cx="60"
                          cy="60"
                          r="48"
                          pathLength={100}
                          stroke={r.color}
                          strokeWidth="11"
                          strokeDasharray={
                            Math.max(
                              len * 0.84,
                              len - (len === 100 ? 0 : 0.65),
                            ) + " 100"
                          }
                          strokeDashoffset={-start}
                          opacity={
                            traffic.activeId !== null &&
                            traffic.activeId !== r.id
                              ? 0.28
                              : 1
                          }
                          onClick={
                            traffic.single
                              ? undefined
                              : () => traffic.onToggle(r.id)
                          }
                          style={{
                            cursor: traffic.single ? "default" : "pointer",
                          }}
                        >
                          <title>
                            {r.name} {r.pct}
                          </title>
                        </circle>
                      );
                    })}
                  </svg>
                  <div className={s.miniRingCenter}>
                    <strong>
                      {traffic.activeRatioText ??
                        (traffic.single
                          ? traffic.slices[1]?.pct
                          : traffic.subCount)}
                    </strong>
                    <span>
                      {traffic.activeName
                        ? traffic.activeName
                        : traffic.single
                          ? "下载占比"
                          : "个订阅"}
                    </span>
                  </div>
                </div>
                <div className={s.miniLegend}>
                  {traffic.slices.map((r) => (
                    <button
                      key={r.id}
                      type="button"
                      disabled={traffic.single}
                      aria-pressed={traffic.activeId === r.id}
                      onClick={() => traffic.onToggle(r.id)}
                    >
                      <i style={{ background: r.color }} />
                      <span className="truncate">{r.name}</span>
                      <b>{r.pct}</b>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </section>
        </div>
      )}

      {/* Expandable 35-line probe matrix (only visible when expanded, OR compact bar for non-admin without host) */}
      {!h && (
        <section className={s.routes}>
          <div className={s.controls}>
            <button
              className={s.bar}
              aria-expanded={expanded}
              onClick={() => set(!expanded)}
            >
              <Radio size={18} />
              线路探测{" "}
              <b>{stale ? "—" : good.length + " / " + lines.length} 可达</b>
              <span>
                VPS 出口{" "}
                <strong>{stale ? "待检测" : n?.ip || "检测失败"}</strong>
              </span>
              <small>{n && clock(n.time)} · TCP</small>
              <ChevronDown
                size={17}
                style={{ transform: expanded ? "rotate(180deg)" : "" }}
              />
            </button>
          </div>
        </section>
      )}
      {expanded && (
        <section className={s.routes} style={{ marginTop: 12 }}>
          <div className={s.details} style={{ borderTop: "none", marginTop: 0, paddingTop: 0 }}>
            <p>
              每 5 分钟自动从 VPS 探测中转入口，数值为 TCP
              建连耗时。可达率取过去 24 小时内的实际样本。JMS 地区按入口 IP
              标注。客户端独立测量完整链路。
            </p>
            <div className={s.tabs}>
              {["全部", "JMS", "WgetCloud"].map((k) => (
                <button
                  key={k}
                  aria-pressed={filter === k}
                  onClick={() => choose(k)}
                >
                  {k}
                </button>
              ))}
            </div>
            <div className={s.lines}>
              {list.map((r, i) => (
                <div key={i}>
                  <i data-up={r.ms !== null} />
                  {r.provider} {r.name}
                  {r.provider === "JMS"
                    ? " · " + (r.country ?? "地区待核实")
                    : ""}
                  <small title={r.ok + " / " + r.tests + " 次可达"}>
                    {r.tests ? ((100 * r.ok) / r.tests).toFixed(1) + "%" : "—"}
                  </small>
                  <b>{r.ms === null ? "不可达" : r.ms + " ms"}</b>
                </div>
              ))}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
export function Trends({
  data,
  id,
  name,
  deviceId,
  devices,
  onSelectDevice,
  onResetAll,
}: {
  data: Status;
  id?: number;
  name: string;
  deviceId?: string | null;
  devices?: Device[];
  onSelectDevice?: (deviceId: string | null) => void;
  onResetAll?: () => void;
}) {
  const [days, set] = useState(1);
  const [mode, setMode] = useState<"combo" | "bar" | "line">("combo");
  const people = id
    ? [data.clients[id]].filter(Boolean)
    : Object.values(data.clients);
  if (!people.length) return null;
  const scopedDevices = devices ?? (id ? (data.clients[id]?.devices ?? []) : []);
  const activeDevice =
    deviceId && scopedDevices.length > 0
      ? scopedDevices.find((d) => d.device === deviceId) ?? null
      : null;

  const end = Math.floor(data.time / 3600),
    today = Math.floor((end + 8) / 24) * 24 - 8;
  const start = today - (days - 1) * 24;
  const points = Array.from(
    { length: days === 1 ? end - start + 1 : days },
    (_, i) => ({
      label:
        days === 1
          ? String(i).padStart(2, "0") + ":00"
          : date((start + 24 * i) * 3600),
      up: null as null | number,
      down: null as null | number,
      total: null as null | number,
    }),
  );
  let total = 0;
  if (activeDevice) {
    const devHist = activeDevice.traffic?.history ?? [];
    if (devHist.length > 0) {
      devHist.forEach(([bucket, u, d]) => {
        const p = points[Math.floor((bucket - start) / (days === 1 ? 1 : 24))];
        if (p) {
          p.up = (p.up ?? 0) + u;
          p.down = (p.down ?? 0) + d;
          p.total = p.up + p.down;
          total += u + d;
        }
      });
    } else if (
      activeDevice.traffic &&
      activeDevice.traffic.todayUp + activeDevice.traffic.todayDown > 0
    ) {
      const p = points[points.length - 1];
      if (p) {
        p.up = activeDevice.traffic.todayUp;
        p.down = activeDevice.traffic.todayDown;
        p.total = p.up + p.down;
        total = p.total;
      }
    }
  } else {
    people.forEach((c) =>
      c.history.forEach(([bucket, u, d]) => {
        const p = points[Math.floor((bucket - start) / (days === 1 ? 1 : 24))];
        if (p) {
          p.up = (p.up ?? 0) + u;
          p.down = (p.down ?? 0) + d;
          p.total = p.up + p.down;
          total += u + d;
        }
      }),
    );
  }
  const peak = Math.max(0, ...points.map((p) => p.total ?? 0));
  const nonEmptyBuckets = points.filter((p) => (p.total ?? 0) > 0).length;
  const avgBucket = nonEmptyBuckets > 0 ? total / nonEmptyBuckets : 0;
  const first = Math.max(...people.map((x) => x.started));
  const showBars = mode === "combo" || mode === "bar";
  const showLines = mode === "combo" || mode === "line";
  const devicePalette = ["#0ea5a4", "#3b82f6", "#f59e0b", "#8b5cf6", "#ec4899"];
  const deviceShares = scopedDevices.map((d, idx) => {
    const val = d.traffic ? d.traffic.todayUp + d.traffic.todayDown : 0;
    return {
      device: d,
      val,
      color: devicePalette[idx % devicePalette.length],
    };
  });
  const deviceSumToday = deviceShares.reduce((acc, x) => acc + x.val, 0);
  const showShareBar = Boolean(scopedDevices.length > 0 && onSelectDevice);
  return (
    <section className={s.trend}>
      <h2>
        <nav className={s.trendBreadcrumb} aria-label="流量视图层级">
          {onResetAll ? (
            <>
              <button
                type="button"
                className={s.trendCrumbLink}
                onClick={onResetAll}
                title="返回全部订阅汇总视图"
              >
                全部订阅
              </button>
              <span className={s.trendCrumbSep} aria-hidden>›</span>
              {activeDevice && onSelectDevice ? (
                <>
                  <button
                    type="button"
                    className={s.trendCrumbLink}
                    onClick={() => onSelectDevice(null)}
                    title={`返回 ${name} 全部流量趋势`}
                  >
                    {name}
                  </button>
                  <span className={s.trendCrumbSep} aria-hidden>›</span>
                  <strong className={s.trendCrumbCurrent} title={activeDevice.displayName || activeDevice.device}>
                    {activeDevice.displayName || activeDevice.device}
                  </strong>
                </>
              ) : (
                <strong className={s.trendCrumbCurrent}>{name} · 流量趋势</strong>
              )}
            </>
          ) : activeDevice && onSelectDevice ? (
            <>
              <button
                type="button"
                className={s.trendCrumbLink}
                onClick={() => onSelectDevice(null)}
              >
                {name}
              </button>
              <span className={s.trendCrumbSep} aria-hidden>›</span>
              <strong className={s.trendCrumbCurrent} title={activeDevice.displayName || activeDevice.device}>
                {activeDevice.displayName || activeDevice.device}
              </strong>
            </>
          ) : (
            <strong className={s.trendCrumbCurrent}>{name} · 流量趋势</strong>
          )}
        </nav>
        <div className={s.trendControls}>
          <div className={s.tabs} role="group" aria-label="图表样式">
            {(
              [
                ["combo", "组合"],
                ["bar", "柱状"],
                ["line", "折线"],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                aria-pressed={mode === k}
                onClick={() => setMode(k)}
              >
                {label}
              </button>
            ))}
          </div>
          <div className={s.tabs} role="group" aria-label="时间范围">
            {[1, 7, 30].map((n) => (
              <button
                key={n}
                type="button"
                aria-pressed={days === n}
                onClick={() => set(n)}
              >
                {n === 1 ? "今日" : "近 " + n + " 天"}
              </button>
            ))}
          </div>
        </div>
      </h2>

      {/* Compact Single-Row KPI Strip (matches right-side Global Score card density) */}
      <div className={s.trendKpiStrip}>
        <div className={s.trendKpiMetrics}>
          <div className={s.trendKpiItem}>
            <span>{days === 1 ? "今日合计" : `近 ${days} 天合计`}</span>
            <b>{bytes(total)}</b>
          </div>
          <i className={s.trendKpiDiv} aria-hidden />
          <div className={s.trendKpiItem}>
            <span>{days === 1 ? "小时峰值" : "单日峰值"}</span>
            <b>{peak > 0 ? bytes(peak) : "—"}</b>
          </div>
          <i className={s.trendKpiDiv} aria-hidden />
          <div className={s.trendKpiItem}>
            <span>{days === 1 ? "活跃时均" : "活跃日均"}</span>
            <b>{avgBucket > 0 ? bytes(avgBucket) : "—"}</b>
          </div>
        </div>
        <span
          className={s.trendScopeTag}
          data-mode={activeDevice ? "device" : "account"}
          title={
            activeDevice
              ? "统计自该设备本地 Mihomo 代理内核流量"
              : "统计自 3X-UI 服务端账单总流量（含电脑与手机全部终端）"
          }
        >
          {activeDevice ? "本机代理口径" : "出口账单口径"}
        </span>
      </div>

      {/* Proportional Device Share Bar + Compact Switcher (mirrors Global Score distribution bar) */}
      {showShareBar && (
        <div className={s.trendShareBlock}>
          {deviceSumToday > 0 && (
            <div className={s.trendShareTrack} aria-hidden>
              {deviceShares.map((item) => {
                if (item.val <= 0) return null;
                const pct = Math.max(3, (item.val / deviceSumToday) * 100);
                const dimmed = Boolean(
                  activeDevice && activeDevice.device !== item.device.device,
                );
                return (
                  <span
                    key={item.device.device}
                    style={{
                      width: `${pct}%`,
                      background: item.color,
                      opacity: dimmed ? 0.25 : 1,
                    }}
                  />
                );
              })}
            </div>
          )}
          <div className={s.trendShareLegend} role="group" aria-label="按设备切换流量趋势">
            <button
              type="button"
              className={s.trendShareChip}
              aria-pressed={!activeDevice}
              onClick={() => onSelectDevice?.(null)}
            >
              <span>{name} 全部</span>
            </button>
            {deviceShares.map((item) => {
              const pct =
                deviceSumToday > 0
                  ? Math.round((item.val / deviceSumToday) * 100)
                  : 0;
              return (
                <button
                  key={item.device.device}
                  type="button"
                  className={s.trendShareChip}
                  aria-pressed={activeDevice?.device === item.device.device}
                  onClick={() => onSelectDevice?.(item.device.device)}
                >
                  <i style={{ background: item.color }} />
                  <span className={s.trendShareName}>
                    {item.device.displayName || item.device.device}
                  </span>
                  {item.val > 0 && (
                    <small>
                      {bytes(item.val)}
                      {deviceShares.length > 1 && pct > 0 ? ` (${pct}%)` : ""}
                    </small>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}
      <div className={s.trendMeta}>
        <p>
          {activeDevice && activeDevice.traffic
            ? `累计 ↑${bytes(activeDevice.traffic.totalUp)} · ↓${bytes(activeDevice.traffic.totalDown)} · `
            : first > start * 3600
              ? "采样自 " + date(first) + " " + clock(first) + " · "
              : ""}
          UTC+8
        </p>
        <div className={s.trendLegend} aria-hidden>
          <span>
            <i className={s.swatchBar} style={{ background: "#3b82f6" }} />
            上传
          </span>
          <span>
            <i className={s.swatchBar} style={{ background: "#14b8a6" }} />
            下载
          </span>
          {showLines && (
            <span>
              <i className={s.swatchLine} />
              总计趋势
            </span>
          )}
        </div>
      </div>
      <div className={s.plot}>
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart
            data={points}
            margin={{ top: 10, right: 8, left: 0, bottom: 0 }}
          >
            <defs>
              <linearGradient id="trendTotalFill" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#f59e0b" stopOpacity={0.22} />
                <stop offset="100%" stopColor="#f59e0b" stopOpacity={0.01} />
              </linearGradient>
            </defs>
            <CartesianGrid
              vertical={false}
              stroke="var(--border)"
              strokeDasharray="3 3"
            />
            <XAxis
              dataKey="label"
              minTickGap={20}
              tickLine={false}
              axisLine={false}
              fontSize={11}
            />
            <YAxis
              width={52}
              tickLine={false}
              axisLine={false}
              fontSize={10.5}
              tickFormatter={(v) => (v === 0 ? "0" : bytes(Number(v)))}
              tick={{ fill: "var(--muted-foreground)" }}
            />
            <Tooltip
              contentStyle={tip}
              formatter={(v) => bytes(Number(v))}
              cursor={{
                fill: showBars ? "color-mix(in srgb, var(--muted) 70%, transparent)" : "transparent",
                stroke: "var(--border)",
                strokeDasharray: "3 3",
              }}
            />
            {showBars && (
              <>
                <Bar
                  dataKey="up"
                  name="上传"
                  fill="#3b82f6"
                  fillOpacity={mode === "combo" ? 0.76 : 0.92}
                  stackId="a"
                  maxBarSize={28}
                  isAnimationActive={false}
                />
                <Bar
                  dataKey="down"
                  name="下载"
                  fill="#14b8a6"
                  fillOpacity={mode === "combo" ? 0.76 : 0.92}
                  stackId="a"
                  radius={[4, 4, 0, 0]}
                  maxBarSize={28}
                  isAnimationActive={false}
                />
              </>
            )}
            {mode === "line" && (
              <>
                <Area
                  dataKey="total"
                  type="monotone"
                  stroke="none"
                  fill="url(#trendTotalFill)"
                  legendType="none"
                  tooltipType="none"
                  isAnimationActive={false}
                />
                <Line
                  dataKey="up"
                  name="上传"
                  type="monotone"
                  stroke="#3b82f6"
                  strokeWidth={1.75}
                  dot={false}
                  activeDot={{ r: 3.5 }}
                  isAnimationActive={false}
                />
                <Line
                  dataKey="down"
                  name="下载"
                  type="monotone"
                  stroke="#14b8a6"
                  strokeWidth={1.75}
                  dot={false}
                  activeDot={{ r: 3.5 }}
                  isAnimationActive={false}
                />
              </>
            )}
            {showLines && (
              <Line
                dataKey="total"
                name="总计趋势"
                type="monotone"
                stroke="#f59e0b"
                strokeWidth={2.25}
                dot={{
                  r: 2.5,
                  fill: "var(--card)",
                  stroke: "#f59e0b",
                  strokeWidth: 2,
                }}
                activeDot={{
                  r: 4.5,
                  fill: "#f59e0b",
                  stroke: "var(--card)",
                  strokeWidth: 2,
                }}
                isAnimationActive={false}
              />
            )}
          </ComposedChart>
        </ResponsiveContainer>
      </div>
    </section>
  );
}
