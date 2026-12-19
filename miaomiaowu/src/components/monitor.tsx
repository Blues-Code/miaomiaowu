import type { Device } from "./route-controls";
import { useState } from "react";
import {
  AreaChart,
  Area,
  ResponsiveContainer,
  Tooltip,
  XAxis,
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
export type Status = {
  time: number;
  network: { time: number; ip: string | null; lines: Line[] } | null;
  clients: Record<number, Client>;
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
export function Overview({
  data,
  busy,
  probe,
}: {
  data: Status;
  busy: string | null;
  probe: () => void;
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
  return (
    <div className={s.overview}>
      {alerts.length > 0 && (
        <div role="alert" className={s.alert}>
          {alerts.join(" · ")}
        </div>
      )}
      {h && (
        <div className={s.grid}>
          <section className={s.net}>
            <h2>
              <Activity size={18} />
              实时网络
              <span className={s.liveBadge}>
                <i />
                LIVE
              </span>
              <small>VPS · {clock(time)} UTC+8</small>
            </h2>
            <div className={s.numbers}>
              <div>
                <span>↑ 发送</span>
                {speed(h.tx)}
              </div>
              <div>
                <span>↓ 接收</span>
                {speed(h.rx)}
              </div>
            </div>
            <div className={s.plot}>
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart
                  data={samples}
                  margin={{ left: 2, right: 2, top: 8, bottom: 0 }}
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
                        <stop offset="0%" stopColor={c} stopOpacity={0.28} />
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
            <div className={s.bottom}>
              <span>
                近 60 秒活跃{" "}
                <b>
                  {values.filter((v) => active(v, time)).length} /{" "}
                  {values.length}
                </b>
              </span>
              <span>
                入站 TCP 连接 <b>{h.connections}</b>
              </span>
            </div>
          </section>
          <section className={s.box}>
            <h2>
              <Server size={18} />
              主机资源
              <small>
                <Clock3 size={14} />
                已运行 {Math.floor(h.uptime / 86400)} 天{" "}
                {Math.floor(h.uptime / 3600) % 24} 小时
              </small>
            </h2>
            {["CPU", "内存", "磁盘"].map((key, i) => {
              const v = i === 1 ? h.memory : h.disk,
                p = i ? (v[0] / v[1]) * 100 : h.cpu;
              return (
                <div key={key} className={s.metric}>
                  <div>
                    {key}
                    <span>
                      {i
                        ? bytes(v[0]) + " / " + bytes(v[1])
                        : h.cores + " 核 · 1 分钟负载 " + h.load}
                    </span>
                    <b>{p.toFixed(1)}%</b>
                  </div>
                  <div>
                    <i
                      style={{
                        width: p + "%",
                        background:
                          p >= 90
                            ? "var(--sr-danger)"
                            : ["#2563eb", "#0d9488", "#6366f1"][i],
                      }}
                    />
                  </div>
                </div>
              );
            })}
            <div className={s.svc}>
              {Object.entries(h.services).map(([k, v]) => (
                <span key={k} title={v ? "运行中" : "异常"}>
                  <i data-up={v} />
                  {k}
                </span>
              ))}
            </div>
          </section>
        </div>
      )}
      <section className={s.routes}>
        <div className={s.controls}>
          <button
            className={s.bar}
            aria-expanded={expanded}
            onClick={() => set(!expanded)}
          >
            <Radio size={19} />
            线路探测{" "}
            <b>{stale ? "—" : good.length + " / " + lines.length} 可达</b>
            <span>
              VPS 出口 <strong>{stale ? "待检测" : n?.ip || "检测失败"}</strong>
            </span>
            <small>{n && clock(n.time)} · TCP</small>
            <ChevronDown
              size={18}
              style={{ transform: expanded ? "rotate(180deg)" : "" }}
            />
          </button>
          {h && (
            <button
              className={s.probe}
              disabled={!!busy}
              onClick={() => {
                set(true);
                probe();
              }}
            >
              <Radio size={16} />
              {busy === "probe" ? "探测中…" : "立即探测"}
            </button>
          )}
        </div>
        {expanded && (
          <div className={s.details}>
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
        )}
      </section>
    </div>
  );
}
export function Trends({
  data,
  id,
  name,
}: {
  data: Status;
  id?: number;
  name: string;
}) {
  const [days, set] = useState(1);
  const [mode, setMode] = useState<"combo" | "bar" | "line">("combo");
  const people = id
    ? [data.clients[id]].filter(Boolean)
    : Object.values(data.clients);
  if (!people.length) return null;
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
  const peak = Math.max(0, ...points.map((p) => p.total ?? 0));
  const first = Math.max(...people.map((x) => x.started));
  const showBars = mode === "combo" || mode === "bar";
  const showLines = mode === "combo" || mode === "line";
  return (
    <section className={s.trend}>
      <h2>
        {name} · 流量趋势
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
      <div className={s.trendMeta}>
        <p>
          已采集 {bytes(total)}
          {peak > 0 ? " · 峰值 " + bytes(peak) : ""}
          {" · "}
          {first > start * 3600
            ? "起始 " + date(first) + " " + clock(first) + " · "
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
            margin={{ top: 10, right: 6, left: 6, bottom: 0 }}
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
