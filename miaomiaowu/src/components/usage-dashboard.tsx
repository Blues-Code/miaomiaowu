import { Operations } from "./operations";
import { FleetSummary } from "./route-summary";
import { toast } from "sonner";
import { RouteControls } from "./route-controls";
import { Fragment, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowDownLeft,
  ArrowUpRight,
  RefreshCw,
  X,
  ArrowDown,
  ArrowUp,
} from "lucide-react";
import { profileQueryFn } from "@/lib/profile";
import { api } from "@/lib/api";
import { personalUsage } from "./personal-usage";
import { Chain, Overview, Trends, LiveRate, type Status } from "./monitor";
import s from "./usage-dashboard.module.css";

type FileInfo = { id: number; name: string; description?: string };
const palette = ["#6485ff", "#1fc4a6", "#ffb454", "#c68af9", "#ef728c"];
const fmt = (n: number) =>
  n.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
const percent = (ratio: number) =>
  ratio > 0 && ratio < 0.0005 ? "<0.1%" : (ratio * 100).toFixed(1) + "%";
const metrics = { up: "上传", down: "下载", total: "累计" };
type Metric = keyof typeof metrics;

export function UsageDashboard({ fallback }: { fallback: ReactNode }) {
  const profile = useQuery({ queryKey: ["profile"], queryFn: profileQueryFn });
  const query = useQuery({
    queryKey: ["user-subscriptions", profile.data?.username],
    queryFn: async () =>
      (await api.get("/api/subscriptions")).data as {
        subscriptions: FileInfo[];
      },
    enabled: !!profile.data?.username,
    refetchInterval: 60000,
    staleTime: 30000,
  });
  const monitor = useQuery({
    queryKey: ["sr-overview", profile.data?.username],
    enabled: !!profile.data?.username,
    queryFn: async () =>
      (await api.get("/api/smartrealm/overview", { timeout: 8000 }))
        .data as Status,
    refetchInterval: (q) =>
      Object.values(q.state.data?.clients ?? {}).some((c) =>
        c.devices?.some((d) => d.state === "queued" || d.state === "working"),
      )
        ? 2000
        : 10000,
    retry: false,
    gcTime: 0,
  });
  const [busy, setBusy] = useState<"host" | "probe" | null>(null);
  async function trigger(action: "host" | "probe") {
    if (busy) return;
    setBusy(action);
    try {
      await api.post(
        "/api/smartrealm/overview",
        { action },
        { timeout: 52000 },
      );
      const { data, isError } = await monitor.refetch();
      if (!data || isError) throw new Error();
      if (action === "host") {
        query.refetch();
        toast.success("服务器状态已刷新");
      } else {
        const lines = data.network?.lines ?? [];
        toast.success(
          "探测完成 · " +
            lines.filter((x) => x.ms !== null).length +
            " / " +
            lines.length +
            " 可达",
        );
      }
    } catch (e: any) {
      const code = e.response?.status;
      toast.error(
        code === 429
          ? action === "probe"
            ? "探测进行中或距上次不足 20 秒"
            : "请间隔 3 秒再刷新"
          : code === 403
            ? "需要管理员权限"
            : "本次更新未完成，请稍后重试",
      );
    } finally {
      setBusy(null);
    }
  }
  const snapshot = monitor.isError ? undefined : monitor.data;
  const [selected, select] = useState<number | null>(null);
  const [sort, setSort] = useState<{ key: Metric; desc: boolean }>({
    key: "total",
    desc: true,
  });
  if (profile.isError || query.isError)
    return (
      <div className="pt-32 text-center">
        流量读取失败。
        <button
          className="underline"
          onClick={() =>
            profile.isError ? profile.refetch() : query.refetch()
          }
        >
          重新加载
        </button>
      </div>
    );
  if (!query.data)
    return (
      <div className="pt-32 text-center text-muted-foreground">
        正在读取流量…
      </div>
    );
  const files = query.data.subscriptions ?? [];
  const rows = files
    .flatMap((f) => {
      const d = personalUsage(f.description);
      return d
        ? [
            {
              id: f.id,
              name: f.name.replace(/^SmartRealm\s*[·｜|_-]\s*/i, ""),
              up: +d.up,
              down: +d.down,
              total: +d.total,
              time: d.timestamp,
            },
          ]
        : [];
    })
    .sort((a, b) => b.total - a.total)
    .map((r, i) => ({ ...r, color: palette[i % palette.length] }));
  if (!rows.length) return fallback;
  const live =
    snapshot &&
    ({
      ...snapshot,
      clients: Object.fromEntries(
        Object.entries(snapshot.clients).map(([fid, c]) => {
          const owner = rows.find((r) => String(r.id) === fid)?.name || "我的";
          return [
            fid,
            {
              ...c,
              devices: c.devices?.map((d, index) => ({
                ...d,
                displayName:
                  d.alias ||
                  owner +
                    " 的 Mac" +
                    ((c.devices?.length ?? 0) > 1 ? " " + (index + 1) : ""),
              })),
            },
          ];
        }),
      ),
    } as Status | undefined);
  const sum = rows.reduce(
    (acc, r) => ({
      up: acc.up + r.up,
      down: acc.down + r.down,
      total: acc.total + r.total,
    }),
    { up: 0, down: 0, total: 0 },
  );
  const active = rows.find((r) => r.id === selected);
  const current = active ?? sum;
  const single = rows.length === 1;
  const ratio = (v: number) => (sum.total ? v / sum.total : 0);
  const split = current.up / (current.up + current.down || 1);
  const toggle = (id: number) => select(selected === id ? null : id);
  const slices = single
    ? [
        { id: 0, name: "上传", fraction: split, color: "#a499ff" },
        {
          id: 1,
          name: "下载",
          fraction: current.down / (current.up + current.down || 1),
          color: "#43dfc2",
        },
      ]
    : rows.map((r) => ({ ...r, fraction: ratio(r.total) }));
  let offset = 0;
  const ordered = [...rows].sort(
    (a, b) => (b[sort.key] - a[sort.key]) * (sort.desc ? 1 : -1),
  );
  const stamp =
    active?.time ??
    (rows.every((r) => r.time === rows[0].time)
      ? rows[0].time
      : "各订阅更新时间不同");
  return (
    <main className={s.page}>
      <header>
        <h1>综合监控中心</h1>
        <div>
          <span>累计更新于 {stamp}</span>
          <button
            aria-label={live?.host ? "刷新服务器" : "刷新流量"}
            disabled={!!busy || query.isFetching}
            onClick={() => {
              if (live?.host) {
                trigger("host");
                return;
              }
              query.refetch();
              monitor.refetch();
            }}
          >
            <RefreshCw
              size={16}
              className={
                busy === "host" || query.isFetching ? "animate-spin" : ""
              }
            />
            {live?.host
              ? busy === "host"
                ? "刷新中…"
                : "刷新服务器"
              : "刷新流量"}
          </button>
        </div>
      </header>
      <Operations live={live} rows={rows} username={profile.data!.username}>
        {live ? (
          <Overview data={live} busy={busy} probe={() => trigger("probe")} />
        ) : (
          <p className="mb-4 text-muted-foreground">
            {monitor.isError
              ? "实时监控暂不可用，保留上次流量统计"
              : "正在读取监控数据…"}
          </p>
        )}
        {single && live && (
          <LiveRate client={live.clients[rows[0].id]} time={live.time} />
        )}
        {single && live?.clients[rows[0].id] && (
          <Chain
            client={live.clients[rows[0].id]}
            name={rows[0].name}
            network={live.network}
            time={live.time}
          />
        )}
        <section className={s.hero}>
          <svg
            className={s.wave}
            viewBox="0 0 600 300"
            preserveAspectRatio="none"
            aria-hidden
          >
            {Array.from({ length: 26 }, (_, i) => (
              <path
                key={i}
                d={
                  "M-20 " +
                  (180 + i * 6) +
                  " C 240 " +
                  (430 - i * 9) +
                  " 325 " +
                  (-140 + i * 8) +
                  " 630 " +
                  (90 + i * 4)
                }
              />
            ))}
          </svg>
          <div className={s.stats}>
            <div className={s.caption}>
              {active?.name ?? (single ? rows[0].name : "全部订阅")} · 累计流量{" "}
              {active && (
                <button onClick={() => select(null)} aria-label="返回全部订阅">
                  <X size={16} />
                </button>
              )}
            </div>
            <div className={s.number} aria-live="polite">
              {fmt(current.total)} <small>GiB</small>
            </div>
            <div className={s.track}>
              {current.up + current.down > 0 && (
                <>
                  <i style={{ width: split * 100 + "%" }} />
                  <i />
                </>
              )}
            </div>
            <div className={s.pair}>
              <div>
                <span>
                  <ArrowUpRight size={18} />
                  上传
                </span>
                {fmt(current.up)} <small>GiB</small>
              </div>
              <div>
                <span>
                  <ArrowDownLeft size={18} />
                  下载
                </span>
                {fmt(current.down)} <small>GiB</small>
              </div>
            </div>
          </div>
          <div className={s.chart}>
            <div className={s.ring}>
              <svg viewBox="0 0 120 120" aria-hidden>
                <circle cx="60" cy="60" r="51" stroke="#ffffff12" />
                {slices.map((r) => {
                  const start = offset;
                  offset += r.fraction * 100;
                  const len = r.fraction * 100;
                  if (!len) return null;
                  return (
                    <circle
                      key={r.id}
                      cx="60"
                      cy="60"
                      r="51"
                      pathLength={100}
                      stroke={r.color}
                      strokeDasharray={
                        Math.max(len * 0.84, len - (len === 100 ? 0 : 0.55)) +
                        " 100"
                      }
                      strokeDashoffset={-start}
                      opacity={active && active.id !== r.id ? 0.3 : 1}
                      onClick={single ? undefined : () => toggle(r.id)}
                      style={{ cursor: single ? "default" : "pointer" }}
                    >
                      <title>
                        {r.name} {percent(r.fraction)}
                      </title>
                    </circle>
                  );
                })}
              </svg>
              <div>
                <strong>
                  {active
                    ? percent(ratio(active.total))
                    : single
                      ? percent(slices[1].fraction)
                      : rows.length}
                </strong>
                {active
                  ? active.name + " 占比"
                  : single
                    ? "下载占比"
                    : "订阅数"}
              </div>
            </div>
            <div className={s.legend}>
              {slices.map((r) => (
                <button
                  key={r.id}
                  disabled={single}
                  aria-pressed={active?.id === r.id}
                  onClick={() => toggle(r.id)}
                >
                  <i style={{ background: r.color }} />
                  {r.name}
                  <b>{percent(r.fraction)}</b>
                </button>
              ))}
            </div>
          </div>
        </section>
        {profile.data?.is_admin && live && <FleetSummary live={live} />}
        {!single && (
          <section className={s.list}>
            <h2>
              订阅明细 <small>GiB</small>
            </h2>
            <div className={s.head}>
              <span>客户端</span>
              <span>用量占比</span>
              {(Object.keys(metrics) as Metric[]).map((k) => (
                <button
                  key={k}
                  onClick={() =>
                    setSort({ key: k, desc: sort.key !== k || !sort.desc })
                  }
                >
                  {metrics[k]}
                  {sort.key === k &&
                    (sort.desc ? (
                      <ArrowDown size={14} />
                    ) : (
                      <ArrowUp size={14} />
                    ))}
                </button>
              ))}
            </div>
            {ordered.map((r) => (
              <Fragment key={r.id}>
                <button
                  className={s.row}
                  aria-pressed={active?.id === r.id}
                  onClick={() => toggle(r.id)}
                  title={r.time}
                >
                  <strong>
                    <i style={{ background: r.color }} />
                    {r.name}
                  </strong>
                  <span className={s.share}>
                    <span>
                      <i
                        style={{
                          width: 100 * ratio(r.total) + "%",
                          background: r.color,
                        }}
                      />
                    </span>
                    {percent(ratio(r.total))}
                  </span>
                  <span>
                    <em>上传 </em>
                    {fmt(r.up)}
                  </span>
                  <span>
                    <em>下载 </em>
                    {fmt(r.down)}
                  </span>
                  <b>{fmt(r.total)}</b>
                  {live && (
                    <LiveRate client={live.clients[r.id]} time={live.time} />
                  )}
                  {live?.clients[r.id] && (
                    <Chain
                      client={live.clients[r.id]}
                      name={r.name}
                      network={live.network}
                      time={live.time}
                    />
                  )}
                </button>
                {profile.data?.is_admin &&
                  live?.clients[r.id]?.devices?.map((d) => (
                    <RouteControls key={d.device} d={d} />
                  ))}
                {profile.data?.is_admin && live?.clients[r.id]?.receipts && (
                  <ReceiptList receipts={live.clients[r.id].receipts!} />
                )}
              </Fragment>
            ))}
          </section>
        )}
        {live && (
          <Trends
            data={live}
            id={active?.id}
            name={active?.name ?? (single ? rows[0].name : "全部订阅")}
          />
        )}
        <footer>
          3X-UI 客户端累计流量 · 每分钟刷新
          {files.length > rows.length
            ? " · 未计入 " + (files.length - rows.length) + " 个无统计订阅"
            : ""}
        </footer>
      </Operations>
    </main>
  );
}

function ReceiptList({
  receipts,
}: {
  receipts: { node: string; last: number; minutes: number }[];
}) {
  const recent = receipts.filter(
    (x) => Date.now() / 1000 - x.last < 360,
  ).length;
  return (
    <details className="mx-[3%] mb-4 rounded-xl border px-4 py-3 text-sm">
      <summary className="cursor-pointer font-medium">
        免安装探测 ·{" "}
        {recent ? "近 6 分钟收到 " + recent + " 条线路回执" : "等待新回执"}
      </summary>
      <p className="my-3 text-xs text-muted-foreground">
        每 5 分钟探测。仅统计请求到达，不代表在线设备、当前选路或客户端延迟。
      </p>
      {!!receipts.length && (
        <div className="max-h-72 overflow-auto">
          <table className="w-full text-right text-xs tabular-nums">
            <thead>
              <tr>
                <th className="py-2 text-left">线路</th>
                <th>最后到达</th>
                <th>24h 有回执的分钟数</th>
              </tr>
            </thead>
            <tbody>
              {receipts.map((x) => (
                <tr key={x.node} className="border-t">
                  <td className="py-2 text-left">{x.node}</td>
                  <td>
                    {new Date(x.last * 1000).toLocaleTimeString("zh-CN", {
                      hour12: false,
                    })}
                  </td>
                  <td>{x.minutes}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </details>
  );
}
