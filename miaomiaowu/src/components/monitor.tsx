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
  Smartphone,
  Waypoints,
  Globe2,
  ChevronDown,
  Calendar as CalendarIcon,
  Activity,
  Server,
  Radio,
  Clock3,
  CircleHelp,
  X,
} from "lucide-react";
import { zhCN } from "date-fns/locale";
import type { DateRange } from "react-day-picker";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Tooltip as UiTooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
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
const ymd = (t: number) =>
  new Date((t + 28800) * 1000).toISOString().slice(0, 10);
const dayStartBucket = (s: string) =>
  Math.floor(Date.parse(`${s}T00:00:00+08:00`) / 3600000);
const shiftYmd = (s: string, deltaDays: number) => {
  const ms = Date.parse(`${s}T00:00:00+08:00`);
  if (!Number.isFinite(ms)) return s;
  return new Date(ms + deltaDays * 86400000 + 28800000)
    .toISOString()
    .slice(0, 10);
};
const parseLocalDate = (s: string) => {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
};
const formatLocalYmd = (dt: Date) =>
  `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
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
export type OverviewTerminals = {
  onlineDesktops: number;
  totalDesktops: number;
  onlineMobiles: number;
  totalMobiles: number;
  items: {
    id: string;
    name: string;
    kind: "desktop" | "mobile";
    online: boolean;
  }[];
};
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
  terminals,
}: {
  data: Status;
  busy: string | null;
  probe: () => void;
  traffic?: OverviewTraffic;
  terminals?: OverviewTerminals;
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
  const hostSamples =
    data.samples?.map(([t, tx, rx]) => ({ t: clock(t), tx, rx })) ?? [];

  // User-scoped telemetry (used for unified Bento overview when !h)
  const userTx = values.reduce((sum, c) => sum + (c.rate?.[0] ?? 0), 0);
  const userRx = values.reduce((sum, c) => sum + (c.rate?.[1] ?? 0), 0);
  const userDevices = values.flatMap((c) => c.devices ?? []);
  const freshUserDevices = userDevices.filter((d) => time - d.received <= 150);
  const userLanding =
    values.find((c) => c.landing)?.landing ?? SR_TARGET_IP ?? "待确认";
  const userOnlineDesktops = terminals?.onlineDesktops ?? freshUserDevices.length;
  const userTotalDesktops = terminals?.totalDesktops ?? userDevices.length;
  const userOnlineMobiles = terminals?.onlineMobiles ?? 0;
  const userTotalMobiles = terminals?.totalMobiles ?? 0;
  const userOnlineTotal = userOnlineDesktops + userOnlineMobiles;
  const userTotalTerms = userTotalDesktops + userTotalMobiles;
  const userIsLive =
    userOnlineTotal > 0 || values.some((v) => active(v, time));

  const userBestDev = [...freshUserDevices].sort(
    (a, b) => (a.warm || a.delay || 9999) - (b.warm || b.delay || 9999),
  )[0];
  const userBestMs = userBestDev ? userBestDev.warm || userBestDev.delay || 0 : 0;
  const userBestNode = userBestDev?.node
    ? userBestDev.node
        .replace(/\s*→\s*SmartRealm$/i, "")
        .replace(/^(WgetCloud|JMS)-/, "$1 · ")
    : userOnlineDesktops > 0
      ? "自动择快"
      : userOnlineMobiles > 0
        ? "手机 VPN 在线"
        : "等待设备接入";

  const userExitMismatch = freshUserDevices.find(
    (d) => d.ip && d.ip !== SR_TARGET_IP,
  );
  const userExitVerified = freshUserDevices.find(
    (d) => d.ip && d.ip === SR_TARGET_IP,
  );
  const userExitState = userExitMismatch
    ? {
        label: "偏离",
        pct: 100,
        color: "var(--sr-danger)",
        sub: `实测 ${userExitMismatch.ip}`,
      }
    : userExitVerified
      ? {
          label: "一致 ✓",
          pct: 100,
          color: "#0d9488",
          sub: userExitVerified.ip,
        }
      : !stale && n?.ip === SR_TARGET_IP
        ? {
            label: "正常 ✓",
            pct: 100,
            color: "#0d9488",
            sub: `落地 ${n.ip}`,
          }
        : {
            label: "待上报",
            pct: 18,
            color: "#6366f1",
            sub: `配置 ${userLanding}`,
          };

  const userSamples = (() => {
    if (h) return [];
    const byHour = new Map<number, [number, number]>();
    for (const c of values) {
      for (const row of c.history ?? []) {
        const hr = Number(row[0] ?? 0);
        if (!hr) continue;
        const prev = byHour.get(hr) ?? [0, 0];
        prev[0] += Number(row[1] ?? 0);
        prev[1] += Number(row[2] ?? 0);
        byHour.set(hr, prev);
      }
    }
    const endHour = Math.floor(time / 3600);
    const out: { t: string; tx: number; rx: number }[] = [];
    for (let hr = endHour - 23; hr <= endHour; hr++) {
      const pair = byHour.get(hr) ?? [0, 0];
      const label = new Date(hr * 3600 * 1000).toLocaleTimeString("zh-CN", {
        timeZone: "Asia/Shanghai",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });
      out.push({ t: label, tx: pair[0], rx: pair[1] });
    }
    return out;
  })();

  const chartSamples = h ? hostSamples : userSamples;
  const userPills =
    terminals?.items ??
    userDevices.map((d) => ({
      id: d.device,
      name: d.displayName || d.alias || d.hostname || "未命名电脑",
      kind: "desktop" as const,
      online: time - d.received <= 150,
    }));

  return (
    <div className={s.overview}>
      {alerts.length > 0 && (
        <div role="alert" className={s.alert}>
          {alerts.join(" · ")}
        </div>
      )}
      <div className={s.grid}>
        {/* Left Hero: Live Network + Cumulative Traffic + Integrated Probe Footer */}
        <section className={s.net}>
          <div className={s.netHead}>
            <h2>
              <Activity size={17} />
              {h ? "实时态势" : "我的实时态势"}
              {(h || userIsLive) && (
                <span className={s.liveBadge}>
                  <i />
                  LIVE
                </span>
              )}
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
              <small>
                {h ? "VPS" : "账户"} · {clock(time)}
              </small>
            </div>
          </div>

          <div className={s.heroKpis}>
            <div className={s.liveSpeedBlock}>
              <div className={s.kpiItem}>
                <span className={s.kpiLabelUp}>
                  {h ? "↑ 实时发送" : "↑ 实时上传"}
                </span>
                <strong>{speed(h ? h.tx : userTx)}</strong>
              </div>
              <div className={s.kpiItem}>
                <span className={s.kpiLabelDown}>
                  {h ? "↓ 实时接收" : "↓ 实时下载"}
                </span>
                <strong>{speed(h ? h.rx : userRx)}</strong>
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
                data={chartSamples}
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
                  formatter={(v) =>
                    h ? speed(Number(v)) : `${bytes(Number(v))} / 时`
                  }
                />
                {["tx", "rx"].map((k, i) => (
                  <Area
                    key={k}
                    dataKey={k}
                    type="monotone"
                    name={h ? (i ? "接收" : "发送") : i ? "下载" : "上传"}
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
            <span>{chartSamples[0]?.t}</span>
            <span>{h ? "每 10 秒采样" : "近 24 小时逐时流量"}</span>
            <span>{chartSamples[chartSamples.length - 1]?.t}</span>
          </div>

          {/* Integrated Telemetry & Line Probe Footer */}
          <div className={s.bottom}>
            {h ? (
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
            ) : (
              <div className={s.bottomStats}>
                <span>
                  在线终端{" "}
                  <b>
                    {userOnlineTotal}/{userTotalTerms}
                  </b>
                </span>
                <span className={s.footDot}>·</span>
                <span>
                  固定出口 <b>{stale ? userLanding : n?.ip || userLanding}</b>
                </span>
              </div>
            )}
            <div className={s.bottomActions}>
              <button
                type="button"
                className={s.inlineProbeToggle}
                aria-expanded={expanded}
                onClick={() => set(!expanded)}
                title="展开或收起中转线路 TCP 探测详情"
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
              {h && (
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
              )}
            </div>
          </div>
        </section>

        {/* Right Card: Compact 3-Column Pulse (Host for Admin, Account Terminals for User) + Traffic Share Ring */}
        <section className={s.box}>
          {h ? (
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
          ) : (
            <div className={s.hostTop}>
              <h2>
                <Laptop size={16} />
                账户终端脉搏
                <small>
                  <Clock3 size={13} />
                  共 {userTotalTerms} 台终端
                </small>
              </h2>
              <div className={s.hostGauges}>
                <div
                  className={s.gaugeCard}
                  title={`${userOnlineDesktops}/${userTotalDesktops} 台电脑在线 · ${userOnlineMobiles}/${userTotalMobiles} 台手机在线`}
                >
                  <div className={s.gaugeHead}>
                    <span>在线终端</span>
                    <b>
                      {userOnlineTotal}/{userTotalTerms}
                    </b>
                  </div>
                  <div className={s.gaugeTrack}>
                    <i
                      style={{
                        width: `${userTotalTerms > 0 ? Math.min(100, Math.max(userOnlineTotal > 0 ? 12 : 2, (userOnlineTotal / userTotalTerms) * 100)) : 2}%`,
                        background: "#2563eb",
                      }}
                    />
                  </div>
                  <em className={s.gaugeSub}>
                    {userTotalDesktops} 电脑 · {userTotalMobiles} 手机
                  </em>
                </div>
                <div className={s.gaugeCard} title={userBestNode}>
                  <div className={s.gaugeHead}>
                    <span>链路延迟</span>
                    <b>{userBestMs > 0 ? `${userBestMs} ms` : "—"}</b>
                  </div>
                  <div className={s.gaugeTrack}>
                    <i
                      style={{
                        width: `${userBestMs > 0 ? Math.min(100, Math.max(14, 100 - (userBestMs - 60) / 4)) : 4}%`,
                        background:
                          userBestMs > 320
                            ? "var(--sr-danger)"
                            : "#0d9488",
                      }}
                    />
                  </div>
                  <em className={s.gaugeSub}>{userBestNode}</em>
                </div>
                <div className={s.gaugeCard} title={userExitState.sub}>
                  <div className={s.gaugeHead}>
                    <span>出口核验</span>
                    <b>{userExitState.label}</b>
                  </div>
                  <div className={s.gaugeTrack}>
                    <i
                      style={{
                        width: `${userExitState.pct}%`,
                        background: userExitState.color,
                      }}
                    />
                  </div>
                  <em className={s.gaugeSub}>{userExitState.sub}</em>
                </div>
              </div>
              <div className={s.svcCompact}>
                {userPills.length > 0 ? (
                  userPills.slice(0, 6).map((item) => (
                    <span
                      key={`${item.kind}:${item.id}`}
                      title={`${item.kind === "mobile" ? "手机" : "电脑"} · ${item.online ? "在线" : "离线/休眠"}`}
                    >
                      <i data-up={item.online} />
                      {item.name}
                    </span>
                  ))
                ) : (
                  <span>尚未绑定终端 · 可在下方一键接入电脑或手机</span>
                )}
              </div>
            </div>
          )}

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
                  {traffic.slices.map((r, i) => {
                    const start = traffic.slices
                      .slice(0, i)
                      .reduce((sum, x) => sum + x.fraction * 100, 0);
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

      {/* Expandable 35-line probe matrix */}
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
export type TrendMobile = {
  id: string;
  label: string;
  vpnOnline?: boolean;
  xuiUp?: number;
  xuiDown?: number;
};

export function Trends({
  data,
  id,
  name,
  deviceId,
  devices,
  mobiles,
  onSelectDevice,
  onResetAll,
}: {
  data: Status;
  id?: number;
  name: string;
  deviceId?: string | null;
  devices?: Device[];
  mobiles?: TrendMobile[];
  onSelectDevice?: (deviceId: string | null) => void;
  onResetAll?: () => void;
}) {
  const todayStr = ymd(data.time);
  const [range, setRange] = useState<
    "24h" | "today" | "7d" | "30d" | "custom"
  >("24h");
  const [customMode, setCustomMode] = useState<"day" | "span">("day");
  const [pickDate, setPickDate] = useState<string>(() => ymd(data.time));
  const [pickStart, setPickStart] = useState<string>(() =>
    shiftYmd(ymd(data.time), -6),
  );
  const [pickEnd, setPickEnd] = useState<string>(() => ymd(data.time));
  const [pickerOpen, setPickerOpen] = useState(false);
  const [draftMode, setDraftMode] = useState<"day" | "span">("day");
  const [draftDate, setDraftDate] = useState<string>(() => ymd(data.time));
  const [draftRange, setDraftRange] = useState<DateRange | undefined>(() => ({
    from: parseLocalDate(shiftYmd(ymd(data.time), -6)),
    to: parseLocalDate(ymd(data.time)),
  }));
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

  const end = Math.floor(data.time / 3600);
  const today = Math.floor((end + 8) / 24) * 24 - 8;

  // Earliest available date in history for date-picker min bound & hint
  let earliestBucket = end - 29 * 24;
  if (activeDevice && (activeDevice.traffic?.history?.length ?? 0) > 0) {
    earliestBucket = Math.min(
      ...activeDevice.traffic!.history!.map((r) => r[0]),
    );
  } else {
    const mins = people
      .map((c) => c.history[0]?.[0])
      .filter((b): b is number => typeof b === "number" && b > 0);
    if (mins.length > 0) earliestBucket = Math.min(...mins);
  }
  const minDateStr = ymd(earliestBucket * 3600);

  const safeStartStr = pickStart <= pickEnd ? pickStart : pickEnd;
  const safeEndStr = pickStart <= pickEnd ? pickEnd : pickStart;
  const customSingleDay =
    range === "custom" && (customMode === "day" || safeStartStr === safeEndStr);
  const hourly = range === "24h" || range === "today" || customSingleDay;
  const customSpanDays =
    range === "custom" && !customSingleDay
      ? Math.max(
          1,
          Math.min(
            90,
            Math.round(
              (dayStartBucket(safeEndStr) - dayStartBucket(safeStartStr)) / 24,
            ) + 1,
          ),
        )
      : 1;
  const days =
    range === "30d"
      ? 30
      : range === "7d"
        ? 7
        : range === "custom" && !customSingleDay
          ? customSpanDays
          : 1;
  const start =
    range === "24h"
      ? end - 23
      : range === "today"
        ? today
        : range === "custom"
          ? dayStartBucket(customMode === "day" ? pickDate : safeStartStr)
          : today - (days - 1) * 24;
  const rangeEndBucket =
    range === "custom"
      ? Math.min(
          end,
          dayStartBucket(customMode === "day" ? pickDate : safeEndStr) + 23,
        )
      : end;
  const pointCount = hourly ? 24 : days;
  const points = Array.from({ length: pointCount }, (_, i) => {
    const bucket = start + (hourly ? i : 24 * i);
    const localHour = ((bucket + 8) % 24 + 24) % 24;
    return {
      label: hourly
        ? String(localHour).padStart(2, "0") + ":00"
        : date(bucket * 3600),
      fullLabel: hourly
        ? `${date(bucket * 3600)} ${String(localHour).padStart(2, "0")}:00`
        : date(bucket * 3600),
      up: null as null | number,
      down: null as null | number,
      total: null as null | number,
    };
  });
  let total = 0;
  if (activeDevice) {
    const devHist = activeDevice.traffic?.history ?? [];
    if (devHist.length > 0) {
      devHist.forEach(([bucket, u, d]) => {
        if (bucket < start || bucket > rangeEndBucket) return;
        const idx = Math.floor((bucket - start) / (hourly ? 1 : 24));
        const p = points[idx];
        if (p) {
          p.up = (p.up ?? 0) + u;
          p.down = (p.down ?? 0) + d;
          p.total = p.up + p.down;
          total += u + d;
        }
      });
    } else if (
      activeDevice.traffic &&
      activeDevice.traffic.todayUp + activeDevice.traffic.todayDown > 0 &&
      end >= start &&
      end <= rangeEndBucket
    ) {
      const curIdx = hourly
        ? Math.min(points.length - 1, Math.max(0, end - start))
        : points.length - 1;
      const p = points[curIdx];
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
        if (bucket < start || bucket > rangeEndBucket) return;
        const idx = Math.floor((bucket - start) / (hourly ? 1 : 24));
        const p = points[idx];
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

  // Fair apples-to-apples 环比 (Period-over-Period) comparison:
  // - 今日 / 自定义今天: compares against yesterday's EXACT same hours (e.g. 00:00~03:00 vs yesterday 00:00~03:00)
  // - 近 24h: compares against preceding 24h
  // - 近 7 天 / 近 30 天 / 自定义区间: compares against preceding equal-length window ending at same hour-of-day
  const prevShiftHours =
    range === "24h" || range === "today" || customSingleDay
      ? 24
      : days * 24;
  const prevStart = start - prevShiftHours;
  const prevEnd = rangeEndBucket - prevShiftHours;
  let prevTotal = 0;
  if (activeDevice) {
    const devHist = activeDevice.traffic?.history ?? [];
    for (const [bucket, u, dn] of devHist) {
      if (bucket >= prevStart && bucket <= prevEnd) prevTotal += u + dn;
    }
  } else {
    for (const c of people) {
      for (const [bucket, u, dn] of c.history) {
        if (bucket >= prevStart && bucket <= prevEnd) prevTotal += u + dn;
      }
    }
  }
  const prevSpanLen = Math.max(1, prevEnd - prevStart + 1);
  const coveredPrevHours = Math.max(
    0,
    prevEnd - Math.max(prevStart, earliestBucket) + 1,
  );
  const hasEnoughPrev =
    prevEnd >= earliestBucket && coveredPrevHours >= Math.ceil(prevSpanLen * 0.5);
  const partialPrev = hasEnoughPrev && prevStart < earliestBucket;

  const fmtBucketClock = (b: number) => {
    const h = ((b + 8) % 24 + 24) % 24;
    return `${date(b * 3600)} ${String(h).padStart(2, "0")}:00`;
  };
  const fmtWindowRange = (b0: number, b1: number) => {
    const d0 = date(b0 * 3600);
    const d1 = date(b1 * 3600);
    const h0 = ((b0 + 8) % 24 + 24) % 24;
    const h1 = ((b1 + 8) % 24 + 24) % 24;
    if (d0 === d1 && h0 === 0 && h1 === 23) return `${d0} 全天`;
    if (d0 === d1)
      return `${d0} ${String(h0).padStart(2, "0")}:00~${String(h1).padStart(2, "0")}:59`;
    if (hourly) return `${fmtBucketClock(b0)} ~ ${fmtBucketClock(b1)}`;
    return `${d0} ~ ${d1}`;
  };
  const curWinLabel = fmtWindowRange(start, rangeEndBucket);
  const prevWinLabel = fmtWindowRange(prevStart, prevEnd);
  const momPeriodTitle =
    range === "24h"
      ? "前 24h"
      : range === "today"
        ? "昨日同期"
        : range === "custom"
          ? customSingleDay
            ? "前一日"
            : `前 ${days} 天`
          : `前 ${days} 天同期`;

  const mom = (() => {
    if (!hasEnoughPrev) {
      return {
        text: "环比 —",
        tone: "muted" as const,
        detail: `历史记录始于 ${minDateStr}，暂不足以覆盖${momPeriodTitle}（${prevWinLabel}）对比窗口`,
      };
    }
    if (prevTotal === 0 && total === 0) {
      return {
        text: "环比 0.0%",
        tone: "muted" as const,
        detail: `与${momPeriodTitle}持平（均为 0 B）`,
      };
    }
    if (prevTotal === 0) {
      return {
        text: "环比 新增",
        tone: "up" as const,
        detail: `${momPeriodTitle}为 0 B，本期新增 ${bytes(total)}`,
      };
    }
    const pct = ((total - prevTotal) / prevTotal) * 100;
    const diff = total - prevTotal;
    const pctStr =
      Math.abs(pct) >= 1000
        ? `${pct > 0 ? "+" : ""}${Math.round(pct)}%`
        : `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
    const tone =
      pct > 0.5 ? ("up" as const) : pct < -0.5 ? ("down" as const) : ("muted" as const);
    const arrow = pct > 0.5 ? "↑ " : pct < -0.5 ? "↓ " : "";
    const diffStr = `${diff >= 0 ? "+" : "-"}${bytes(Math.abs(diff))}`;
    return {
      text: `${arrow}${pctStr}`,
      tone,
      detail: `较${momPeriodTitle} ${diff >= 0 ? "增加" : "减少"} ${diffStr}（${pctStr}）`,
    };
  })();

  const first = Math.max(...people.map((x) => x.started));
  const showBars = mode === "combo" || mode === "bar";
  const showLines = mode === "combo" || mode === "line";
  const devicePalette = ["#0ea5a4", "#3b82f6", "#f59e0b", "#8b5cf6", "#ec4899"];
  const scopedMobiles = mobiles ?? [];

  // Account total across the currently selected window (used for accurate share percentages even when drilled into a device)
  let accountWindowTotal = 0;
  people.forEach((c) =>
    c.history.forEach(([bucket, u, d]) => {
      if (bucket < start || bucket > rangeEndBucket) return;
      accountWindowTotal += u + d;
    }),
  );

  // Per-desktop traffic summed over the exact currently selected window (falls back to todayUp+todayDown only if no hourly history)
  const deviceShares = scopedDevices.map((d, idx) => {
    const devHist = d.traffic?.history ?? [];
    let val = 0;
    if (devHist.length > 0) {
      for (const [bucket, u, dn] of devHist) {
        if (bucket >= start && bucket <= rangeEndBucket) val += u + dn;
      }
    } else if (d.traffic && end >= start && end <= rangeEndBucket) {
      val = d.traffic.todayUp + d.traffic.todayDown;
    }
    return {
      device: d,
      val,
      color: devicePalette[idx % devicePalette.length],
    };
  });
  const desktopWindowSum = deviceShares.reduce((acc, x) => acc + x.val, 0);
  const otherWindowTraffic = Math.max(0, accountWindowTotal - desktopWindowSum);
  const shareDenominator = Math.max(accountWindowTotal, desktopWindowSum);
  const showShareBar = Boolean(
    (scopedDevices.length > 0 || scopedMobiles.length > 0) && onSelectDevice,
  );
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
            {(
              [
                ["24h", "近 24h"],
                ["today", "今日"],
                ["7d", "近 7 天"],
                ["30d", "近 30 天"],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                aria-pressed={range === k}
                onClick={() => {
                  setRange(k);
                  setPickerOpen(false);
                }}
              >
                {label}
              </button>
            ))}
            <Popover
              open={pickerOpen}
              onOpenChange={(nextOpen) => {
                if (nextOpen) {
                  setDraftMode(customMode);
                  setDraftDate(pickDate);
                  setDraftRange({
                    from: parseLocalDate(safeStartStr),
                    to: parseLocalDate(safeEndStr),
                  });
                }
                setPickerOpen(nextOpen);
              }}
            >
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className={s.dateToggleBtn}
                  aria-pressed={range === "custom" || pickerOpen}
                  title="按指定日期或日期区间查看流量"
                >
                  <CalendarIcon size={11.5} />
                  <span>
                    {range === "custom"
                      ? customMode === "day" || safeStartStr === safeEndStr
                        ? (customMode === "day" ? pickDate : safeStartStr).slice(5)
                        : `${safeStartStr.slice(5)}~${safeEndStr.slice(5)}`
                      : "日期"}
                  </span>
                </button>
              </PopoverTrigger>
              <PopoverContent
                align="end"
                sideOffset={8}
                className="w-auto p-0 rounded-xl border border-border/90 bg-popover shadow-lg overflow-hidden"
              >
                <div className={s.datePopHead}>
                  <div className={s.dateModeSwitch} role="group" aria-label="日期选择模式">
                    <button
                      type="button"
                      aria-pressed={draftMode === "day"}
                      onClick={() => setDraftMode("day")}
                    >
                      单日 (24h)
                    </button>
                    <button
                      type="button"
                      aria-pressed={draftMode === "span"}
                      onClick={() => setDraftMode("span")}
                    >
                      区间
                    </button>
                  </div>
                  <span className={s.datePopHint}>
                    {draftMode === "day"
                      ? draftDate.slice(5)
                      : draftRange?.from
                        ? draftRange.to &&
                          formatLocalYmd(draftRange.from) !==
                            formatLocalYmd(draftRange.to)
                          ? `${formatLocalYmd(draftRange.from).slice(5)}~${formatLocalYmd(draftRange.to).slice(5)}`
                          : `${formatLocalYmd(draftRange.from).slice(5)} 起`
                        : `${minDateStr.slice(5)}~${todayStr.slice(5)}`}
                  </span>
                </div>
                {draftMode === "day" ? (
                  <Calendar
                    mode="single"
                    locale={zhCN}
                    weekStartsOn={1}
                    selected={parseLocalDate(draftDate)}
                    defaultMonth={parseLocalDate(draftDate)}
                    disabled={{
                      before: parseLocalDate(minDateStr),
                      after: parseLocalDate(todayStr),
                    }}
                    onSelect={(day) => {
                      if (!day) return;
                      setDraftDate(formatLocalYmd(day));
                    }}
                    className="p-2.5 [--cell-size:2rem]"
                  />
                ) : (
                  <Calendar
                    mode="range"
                    locale={zhCN}
                    weekStartsOn={1}
                    selected={draftRange}
                    defaultMonth={draftRange?.to ?? draftRange?.from ?? parseLocalDate(todayStr)}
                    disabled={{
                      before: parseLocalDate(minDateStr),
                      after: parseLocalDate(todayStr),
                    }}
                    onSelect={(sel: DateRange | undefined) => {
                      setDraftRange(sel);
                    }}
                    className="p-2.5 [--cell-size:2rem]"
                  />
                )}
                <div className={s.datePopFoot}>
                  <div className={s.dateQuickRow}>
                    {[
                      { label: "昨天", d: shiftYmd(todayStr, -1) },
                      { label: "前天", d: shiftYmd(todayStr, -2) },
                    ]
                      .filter((q) => q.d >= minDateStr)
                      .map((q) => (
                        <button
                          key={q.label}
                          type="button"
                          className={s.dateQuickBtn}
                          onClick={() => {
                            setDraftMode("day");
                            setDraftDate(q.d);
                          }}
                        >
                          {q.label}
                        </button>
                      ))}
                    <button
                      type="button"
                      className={s.dateQuickBtn}
                      onClick={() => {
                        const s3 = shiftYmd(todayStr, -2);
                        const fromStr = s3 < minDateStr ? minDateStr : s3;
                        setDraftMode("span");
                        setDraftRange({
                          from: parseLocalDate(fromStr),
                          to: parseLocalDate(todayStr),
                        });
                      }}
                    >
                      近 3 天
                    </button>
                  </div>
                  <div className={s.dateActionRow}>
                    <button
                      type="button"
                      className={s.dateCancelBtn}
                      onClick={() => setPickerOpen(false)}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className={s.dateDoneBtn}
                      disabled={draftMode === "span" && !draftRange?.from}
                      onClick={() => {
                        if (draftMode === "day") {
                          setCustomMode("day");
                          setPickDate(draftDate);
                        } else if (draftRange?.from) {
                          const fromStr = formatLocalYmd(draftRange.from);
                          const toStr = draftRange.to
                            ? formatLocalYmd(draftRange.to)
                            : fromStr;
                          setCustomMode("span");
                          setPickStart(fromStr);
                          setPickEnd(toStr);
                        }
                        setRange("custom");
                        setPickerOpen(false);
                      }}
                    >
                      确定
                    </button>
                  </div>
                </div>
              </PopoverContent>
            </Popover>
          </div>
        </div>
      </h2>

      {/* Compact Single-Row KPI Strip (matches right-side Global Score card density) */}
      <div className={s.trendKpiStrip}>
        <div className={s.trendKpiMetrics}>
          <div className={s.trendKpiItem}>
            <span>
              {range === "24h"
                ? "近 24h 合计"
                : range === "today"
                  ? "今日合计"
                  : range === "custom"
                    ? customMode === "day"
                      ? `${pickDate.slice(5)} 合计`
                      : `${safeStartStr.slice(5)}~${safeEndStr.slice(5)} 合计`
                    : `近 ${days} 天合计`}
            </span>
            <b>{bytes(total)}</b>
            <UiTooltip>
              <TooltipTrigger asChild>
                <span className={s.momPill} data-tone={mom.tone} tabIndex={0}>
                  <span>{mom.text}</span>
                  <CircleHelp size={11} />
                </span>
              </TooltipTrigger>
              <TooltipContent
                side="bottom"
                align="start"
                sideOffset={6}
                className="max-w-[280px] rounded-xl border border-border bg-popover p-2.5 text-popover-foreground shadow-lg"
              >
                <div className={s.momTip}>
                  <strong>环比说明（同时长口径）</strong>
                  <div>
                    <span>本期：</span>
                    <em>{curWinLabel}</em>
                    <b>{bytes(total)}</b>
                  </div>
                  <div>
                    <span>{momPeriodTitle}：</span>
                    <em>{prevWinLabel}</em>
                    <b>{hasEnoughPrev ? bytes(prevTotal) : "样本不足"}</b>
                  </div>
                  <p>{mom.detail}</p>
                  {partialPrev && (
                    <small>注：历史采样始于 {minDateStr}，上期按已有样本汇总</small>
                  )}
                  <small>公式：(本期 − 上期) ÷ 上期 × 100%</small>
                </div>
              </TooltipContent>
            </UiTooltip>
          </div>
          <i className={s.trendKpiDiv} aria-hidden />
          <div className={s.trendKpiItem}>
            <span>{hourly ? "小时峰值" : "单日峰值"}</span>
            <b>{peak > 0 ? bytes(peak) : "—"}</b>
          </div>
          <i className={s.trendKpiDiv} aria-hidden />
          <div className={s.trendKpiItem}>
            <span>{hourly ? "活跃时均" : "活跃日均"}</span>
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
          {shareDenominator > 0 && (
            <div className={s.trendShareTrack} aria-hidden>
              {deviceShares.map((item) => {
                if (item.val <= 0) return null;
                const pct = Math.max(3, (item.val / shareDenominator) * 100);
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
              {otherWindowTraffic > 0 && (
                <span
                  title={`${scopedMobiles.length > 0 ? "手机及其他终端" : "其他客户端"}：${bytes(otherWindowTraffic)}`}
                  style={{
                    width: `${Math.max(3, (otherWindowTraffic / shareDenominator) * 100)}%`,
                    background: "#94a3b8",
                    opacity: activeDevice ? 0.2 : 0.65,
                  }}
                />
              )}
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
                shareDenominator > 0
                  ? Math.round((item.val / shareDenominator) * 100)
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
                      {pct > 0 ? ` (${pct}%)` : ""}
                    </small>
                  )}
                </button>
              );
            })}
            {scopedMobiles.map((m) => {
              const mTot = (m.xuiUp ?? 0) + (m.xuiDown ?? 0);
              return (
                <span
                  key={`mob:${m.id}`}
                  className={s.trendShareChip}
                  style={{ cursor: "default", opacity: 0.92 }}
                  title={
                    mTot > 0
                      ? `${m.label} 累计独立流量 ${bytes(mTot)}`
                      : `${m.label}（${m.vpnOnline ? "VPN 在线" : "离线"}）：当前共享订阅主凭证，流量计入「${name} 全部」`
                  }
                >
                  <Smartphone size={11} style={{ color: m.vpnOnline ? "var(--sr-teal)" : "var(--muted-foreground)" }} />
                  <span className={s.trendShareName}>{m.label}</span>
                  <small>
                    {mTot > 0
                      ? bytes(mTot)
                      : scopedMobiles.length === 1 && otherWindowTraffic > 0
                        ? `约 ${bytes(otherWindowTraffic)} · 含其他`
                        : "计入总账单"}
                  </small>
                </span>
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
              width={62}
              tickLine={false}
              axisLine={false}
              fontSize={10.5}
              tickFormatter={(v) => (v === 0 ? "0" : bytes(Number(v)))}
              tick={{ fill: "var(--muted-foreground)" }}
            />
            <Tooltip
              contentStyle={tip}
              labelFormatter={(_, payload) =>
                (payload?.[0]?.payload as { fullLabel?: string } | undefined)
                  ?.fullLabel ?? ""
              }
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
