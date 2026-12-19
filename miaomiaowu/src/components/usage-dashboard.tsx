import { Operations } from "./operations";
import { FleetSummary } from "./route-summary";
import { toast } from "sonner";
import { RouteControls } from "./route-controls";
import { useState, type ReactNode } from "react";
import { useNowSec } from "@/hooks/use-now-sec";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowDownLeft,
  ArrowUpRight,
  RefreshCw,
  X,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ShieldAlert,
  Radio,
  Waypoints,
  Laptop,
  Smartphone,
  Plus,
  LayoutGrid,
  Layers,
  Activity,
  ScanLine,
  SlidersHorizontal,
} from "lucide-react";
import {
  AddPhoneDialog,
  MobileDeviceCard,
  ReportModelDialog,
  needsModelReport,
  useMobileDevices,
  type MobileDeviceRecord,
} from "./mobile-devices-panel";
import { profileQueryFn } from "@/lib/profile";
import { api } from "@/lib/api";
import { SR_TARGET_IP } from "@/lib/smartrealm-config";
import { personalUsage } from "./personal-usage";
import { Chain, Overview, Trends, type Status } from "./monitor";
import s from "./usage-dashboard.module.css";

type FileInfo = { id: number; name: string; description?: string };
const palette = ["#2563eb", "#0d9488", "#d97706", "#7c3aed", "#e11d48"];
const fmt = (n: number) =>
  n.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
const percent = (ratio: number) =>
  ratio > 0 && ratio < 0.0005 ? "<0.1%" : (ratio * 100).toFixed(1) + "%";
const metrics = { total: "累计", down: "下载", up: "上传" };
type Metric = keyof typeof metrics;
function fmtBytes(x: number) {
  const i = Math.min(4, Math.floor(Math.log(Math.max(x, 1)) / Math.log(1024)));
  return (
    (x / 1024 ** i).toFixed(i ? 1 : 0) +
    " " +
    ["B", "KiB", "MiB", "GiB", "TiB"][i]
  );
}
function prettyNode(name: string) {
  return name
    .replace(/\s*→\s*SmartRealm$/i, "")
    .trim()
    .replace(/^(WgetCloud|JMS)-/, "$1 · ");
}
function memberInitial(name: string) {
  const clean = name.trim();
  return clean ? clean.slice(0, 1).toUpperCase() : "?";
}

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
  const [expandedRow, setExpandedRow] = useState<number | null>(null);
  const [listView, setListView] = useState<"subs" | "terminals">("subs");
  const [termFilter, setTermFilter] = useState<"all" | "desktop" | "mobile">("all");
  const [expandedPhoneId, setExpandedPhoneId] = useState<string | null>(null);
  const [reportingPhoneId, setReportingPhoneId] = useState<string | null>(null);
  const [addPhoneOpen, setAddPhoneOpen] = useState(false);
  const [addPhoneFid, setAddPhoneFid] = useState<number | undefined>(undefined);
  const [sort, setSort] = useState<{ key: Metric; desc: boolean }>({
    key: "total",
    desc: true,
  });
  const mobileScope = profile.data?.is_admin ? "admin" : "user";
  const mobileQuery = useMobileDevices(
    Boolean(profile.data?.username),
    mobileScope,
    reportingPhoneId !== null,
  );
  const mobileList: MobileDeviceRecord[] = mobileQuery.isError
    ? []
    : (mobileQuery.data ?? []);
  const nowSecLocal = useNowSec(5_000);
  const refNowSec = snapshot?.time ?? Math.floor(nowSecLocal);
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
          return [
            fid,
            {
              ...c,
              devices: c.devices?.map((d, index) => {
                const isIp = (v?: string) =>
                  /^\d{1,3}(\.\d{1,3}){3}$/.test((v ?? "").trim());
                const computer = (d.access?.computer ?? "")
                  .replace(/\.local$/i, "")
                  .trim();
                const safeLabel =
                  d.label && (!isIp(d.label) || !computer) ? d.label : "";
                const safeHost = (d.hostname ?? "")
                  .replace(/\.local$/i, "")
                  .trim();
                return {
                  ...d,
                  displayName:
                    d.alias ||
                    safeLabel ||
                    (computer && !isIp(computer) ? computer : "") ||
                    (safeHost && !isIp(safeHost) ? safeHost : "") ||
                    d.label ||
                    "未命名设备" +
                      ((c.devices?.length ?? 0) > 1 ? " " + (index + 1) : ""),
                };
              }),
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
        { id: 0, name: "上传", fraction: split, color: "#3b82f6" },
        {
          id: 1,
          name: "下载",
          fraction: current.down / (current.up + current.down || 1),
          color: "#14b8a6",
        },
      ]
    : rows.map((r) => ({ ...r, fraction: ratio(r.total) }));
  let offset = 0;
  const ordered = [...rows].sort(
    (a, b) => (b[sort.key] - a[sort.key]) * (sort.desc ? 1 : -1),
  );
  const mobilesByFid = new Map<number, MobileDeviceRecord[]>();
  for (const m of mobileList) {
    const arr = mobilesByFid.get(m.fid) ?? [];
    arr.push(m);
    mobilesByFid.set(m.fid, arr);
  }
  const allDesktops = rows
    .flatMap((r) =>
      (live?.clients[r.id]?.devices ?? []).map((d) => ({
        subId: r.id,
        subName: r.name,
        subColor: r.color,
        device: d,
      })),
    )
    .sort((a, b) => {
      const aFresh = live ? live.time - a.device.received <= 150 : false;
      const bFresh = live ? live.time - b.device.received <= 150 : false;
      if (aFresh !== bFresh) return aFresh ? -1 : 1;
      return (b.device.received || 0) - (a.device.received || 0);
    });
  const totalDesktopCount = allDesktops.length;
  const totalMobileCount = mobileList.length;
  const activeMemberCount = live
    ? rows.filter((r) => {
        const c = live.clients[r.id];
        const hasVpnPhone = (mobilesByFid.get(r.id) ?? []).some(
          (m) => m.vpnOnline,
        );
        return (
          hasVpnPhone || Boolean(c && c.last > 0 && live.time - c.last <= 60)
        );
      }).length
    : 0;
  const subNameByFid = (fid: number) =>
    files.find((f) => f.id === fid)?.name ?? `订阅 #${fid}`;
  const openAddPhone = (fid?: number) => {
    setAddPhoneFid(fid);
    setAddPhoneOpen(true);
  };
  const stamp =
    active?.time ??
    (rows.every((r) => r.time === rows[0].time)
      ? rows[0].time
      : "各订阅更新时间不同");
  const refreshBtn = (
    <button
      type="button"
      className={s.refreshBtn}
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
        size={14}
        className={busy === "host" || query.isFetching ? "animate-spin" : ""}
      />
      <span>
        {live?.host
          ? busy === "host"
            ? "刷新中…"
            : "刷新"
          : "刷新"}
      </span>
    </button>
  );
  return (
    <main className={s.page}>
      <Operations
        live={live}
        rows={rows}
        username={profile.data!.username}
        title="综合监控中心"
        stamp={stamp}
        action={refreshBtn}
      >
        {live ? (
          <Overview
            data={live}
            busy={busy}
            probe={() => trigger("probe")}
            traffic={{
              title: active?.name ?? (single ? rows[0].name : "全部订阅"),
              total: fmt(current.total),
              up: fmt(current.up),
              down: fmt(current.down),
              single,
              activeId: active?.id ?? null,
              activeName: active?.name,
              activeRatioText: active ? percent(ratio(active.total)) : undefined,
              subCount: rows.length,
              slices: slices.map((sl) => ({
                id: sl.id,
                name: sl.name,
                fraction: sl.fraction,
                color: sl.color,
                pct: percent(sl.fraction),
              })),
              onToggle: toggle,
              onClear: () => select(null),
            }}
          />
        ) : (
          <p className="mb-4 text-muted-foreground">
            {monitor.isError
              ? "实时监控暂不可用，保留上次流量统计"
              : "正在读取监控数据…"}
          </p>
        )}
        {!live?.host && (
        <section className={s.hero}>
          <div className={s.stats}>
            <div className={s.caption}>
              {active?.name ?? (single ? rows[0].name : "全部订阅")} · 累计流量{" "}
              {active && (
                <button onClick={() => select(null)} aria-label="返回全部订阅">
                  <X size={14} />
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
                  <ArrowUpRight size={16} />
                  上传
                </span>
                {fmt(current.up)} <small>GiB</small>
              </div>
              <div>
                <span>
                  <ArrowDownLeft size={16} />
                  下载
                </span>
                {fmt(current.down)} <small>GiB</small>
              </div>
            </div>
          </div>
          <div className={s.chart}>
            <div className={s.ring}>
              <svg viewBox="0 0 120 120" aria-hidden>
                <circle
                  cx="60"
                  cy="60"
                  r="57"
                  stroke="var(--border)"
                  strokeWidth="1.5"
                  strokeDasharray="1.5 4.46"
                  opacity="0.85"
                />
                <circle cx="60" cy="60" r="49" stroke="var(--muted)" />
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
                      r="49"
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
        )}
        <section className={s.list}>
          <div className={s.listHead}>
            <div className={s.listTitleBlock}>
              <div className={s.listTitle}>
                <h2>{single ? "我的订阅与终端" : "订阅与终端矩阵"}</h2>
                {live && (
                  <span
                    className={s.activePill}
                    data-idle={activeMemberCount === 0 ? "true" : undefined}
                  >
                    <i />
                    {single
                      ? activeMemberCount > 0
                        ? "实时活跃"
                        : "当前空闲"
                      : `${activeMemberCount} 活跃`}
                  </span>
                )}
                {!single && active && listView === "subs" && (
                  <button
                    type="button"
                    className={s.filterPill}
                    onClick={() => select(null)}
                  >
                    聚焦：{active.name}
                    <X size={12} />
                  </button>
                )}
              </div>
              <p className={s.listSubline}>
                {!single && <span>{rows.length} 位成员</span>}
                {!single && <span className={s.subDot}>·</span>}
                <span>
                  <Laptop size={11.5} /> {totalDesktopCount} 电脑
                </span>
                <span className={s.subDot}>·</span>
                <span>
                  <Smartphone size={11.5} /> {totalMobileCount} 手机
                </span>
                <span className={s.subDot}>·</span>
                <span>点击成员轨道或任意终端卡片展开调度与管理</span>
              </p>
            </div>
            <div className={s.listControls}>
              <div className={s.viewLens} role="group" aria-label="视图切换">
                <button
                  type="button"
                  aria-pressed={listView === "subs"}
                  onClick={() => setListView("subs")}
                >
                  <LayoutGrid size={12} />
                  成员矩阵
                </button>
                <button
                  type="button"
                  aria-pressed={listView === "terminals"}
                  onClick={() => setListView("terminals")}
                >
                  <Layers size={12} />
                  全部终端 ({totalDesktopCount + totalMobileCount})
                </button>
              </div>
              {listView === "subs" && !single && (
                <div className={s.sortGroup} role="group" aria-label="排序方式">
                  {(Object.keys(metrics) as Metric[]).map((k) => (
                    <button
                      key={k}
                      type="button"
                      aria-pressed={sort.key === k}
                      onClick={() =>
                        setSort({
                          key: k,
                          desc: sort.key !== k || !sort.desc,
                        })
                      }
                    >
                      {metrics[k]}
                      {sort.key === k &&
                        (sort.desc ? (
                          <ArrowDown size={11.5} />
                        ) : (
                          <ArrowUp size={11.5} />
                        ))}
                    </button>
                  ))}
                </div>
              )}
              <button
                type="button"
                className={s.addPhoneBtn}
                onClick={() => openAddPhone(active?.id ?? rows[0]?.id)}
              >
                <Plus size={13} />
                添加手机
              </button>
            </div>
          </div>

          {/* Interactive Global Traffic Spectrum Ribbon */}
          {listView === "subs" && !single && sum.total > 0 && (
            <div className={s.spectrumWrap}>
              <div
                className={s.spectrumBar}
                role="group"
                aria-label="成员流量占比光谱"
              >
                {ordered.map((r) => {
                  const pct = ratio(r.total) * 100;
                  if (pct <= 0) return null;
                  const isSel = active?.id === r.id;
                  const dimmed = Boolean(active && !isSel);
                  return (
                    <button
                      key={r.id}
                      type="button"
                      className={s.spectrumSeg}
                      style={{
                        width: `${Math.max(pct, 1.8)}%`,
                        background: r.color,
                        opacity: dimmed ? 0.28 : 1,
                      }}
                      data-active={isSel ? "true" : undefined}
                      title={`${r.name} · ${fmt(r.total)} GiB (${percent(ratio(r.total))})`}
                      onClick={() => toggle(r.id)}
                    />
                  );
                })}
              </div>
              <div className={s.spectrumLegend}>
                {ordered.map((r) => {
                  const isSel = active?.id === r.id;
                  return (
                    <button
                      key={r.id}
                      type="button"
                      className={s.spectrumChip}
                      data-active={isSel ? "true" : undefined}
                      onClick={() => toggle(r.id)}
                    >
                      <i style={{ background: r.color }} />
                      <span>{r.name}</span>
                      <b>{percent(ratio(r.total))}</b>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {listView === "terminals" ? (
            profile.data?.is_admin && live ? (
              <FleetSummary live={live} layout="rosterOnly" />
            ) : (
            <div className={s.allTerminalsWrap}>
              <div className={s.termFilterBar}>
                <div className={s.viewLens} role="group" aria-label="按终端类型筛选">
                  {(
                    [
                      ["all", `全部 (${totalDesktopCount + totalMobileCount})`],
                      ["desktop", `电脑 (${totalDesktopCount})`],
                      ["mobile", `手机 (${totalMobileCount})`],
                    ] as const
                  ).map(([k, label]) => (
                    <button
                      key={k}
                      type="button"
                      aria-pressed={termFilter === k}
                      onClick={() => setTermFilter(k)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <span className="text-xs text-muted-foreground">
                  点击电脑卡片可直达该成员的实时切线与评分面板；手机支持改名、扫码补全机型与单台吊销
                </span>
              </div>

              {(termFilter === "all" || termFilter === "desktop") && (
                <div className={s.termGroupBlock}>
                  <div className={s.termGroupHeader}>
                    <span className={s.drawerSectionTitle}>
                      <span className={s.drawerSectionIcon} data-kind="desktop">
                        <Laptop size={13} />
                      </span>
                      电脑终端
                      <span className={s.drawerSectionCount}>
                        {totalDesktopCount} 台
                      </span>
                    </span>
                  </div>
                  {allDesktops.length === 0 ? (
                    <div className={s.drawerPhoneEmpty}>
                      <span>暂无上报中的电脑 Agent 终端</span>
                    </div>
                  ) : (
                    <div className={s.desktopMiniGrid}>
                      {allDesktops.map(({ subId, subName, device }) => {
                        const fresh = live
                          ? live.time - device.received <= 150
                          : false;
                        const lat = device.warm || device.delay || 0;
                        return (
                          <button
                            key={`${subId}-${device.device}`}
                            type="button"
                            className={s.desktopMiniCard}
                            onClick={() => {
                              setListView("subs");
                              setExpandedRow(subId);
                              if (!single && active?.id !== subId) toggle(subId);
                            }}
                          >
                            <div className={s.desktopMiniTop}>
                              <span className={s.desktopMiniName}>
                                <span
                                  className={s.desktopMiniDot}
                                  data-stale={!fresh ? "true" : undefined}
                                />
                                <span className="truncate">
                                  {device.displayName || "未命名电脑"}
                                </span>
                              </span>
                              <span className={s.desktopMiniOwner}>
                                {subName}
                              </span>
                            </div>
                            <div className={s.desktopMiniRoute}>
                              <span className="truncate">
                                {device.node ? prettyNode(device.node) : "自动择快"}
                              </span>
                              <span className="font-mono text-xs text-muted-foreground">
                                {fresh && lat > 0 ? `${lat} ms` : fresh ? "在线" : "离线/休眠"}
                              </span>
                            </div>
                            <div className={s.desktopMiniMeta}>
                              <span>
                                出口 {device.ip || SR_TARGET_IP}
                              </span>
                              <span>
                                {device.agentVersion || ""}
                              </span>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {(termFilter === "all" || termFilter === "mobile") && (
                <div className={s.termGroupBlock}>
                  <div className={s.termGroupHeader}>
                    <span className={s.drawerSectionTitle}>
                      <span className={s.drawerSectionIcon} data-kind="mobile">
                        <Smartphone size={13} />
                      </span>
                      手机终端
                      <span className={s.drawerSectionCount}>
                        {totalMobileCount} 台
                      </span>
                    </span>
                    <button
                      type="button"
                      className={s.drawerMiniAddBtn}
                      onClick={() => openAddPhone(active?.id ?? rows[0]?.id)}
                    >
                      <Plus size={12} />
                      添加手机
                    </button>
                  </div>
                  {mobileList.length === 0 ? (
                    <div className={s.drawerPhoneEmpty}>
                      <span>
                        还没有绑定手机。点击「添加手机」生成二维码，手机扫码后会自动登记机型并引导导入客户端。
                      </span>
                      <button
                        type="button"
                        className={s.drawerMiniAddBtn}
                        onClick={() => openAddPhone(active?.id ?? rows[0]?.id)}
                      >
                        <Plus size={12} />
                        立即扫码添加
                      </button>
                    </div>
                  ) : (
                    <div className={s.drawerPhoneGrid}>
                      {mobileList.map((m) => (
                        <MobileDeviceCard
                          key={m.id}
                          device={m}
                          nowSec={refNowSec}
                          subLabel={subNameByFid(m.fid)}
                          scope={mobileScope}
                          expanded={expandedPhoneId === m.id}
                          onToggleExpand={() =>
                            setExpandedPhoneId((cur) =>
                              cur === m.id ? null : m.id,
                            )
                          }
                          onReportModel={() => setReportingPhoneId(m.id)}
                        />
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
            )
          ) : (
            <div
              className={s.lanesGrid}
              data-single={single ? "true" : undefined}
            >
              {ordered.map((r) => {
                const client = live?.clients[r.id];
                const rawDevices = client?.devices ?? [];
                // Online desktops first, then most recently seen — never bury an online Mac under a sleeping one!
                const devices = [...rawDevices].sort((a, b) => {
                  const aFresh = live ? live.time - a.received <= 150 : false;
                  const bFresh = live ? live.time - b.received <= 150 : false;
                  if (aFresh !== bFresh) return aFresh ? -1 : 1;
                  return (b.received || 0) - (a.received || 0);
                });
                const rowMobiles = mobilesByFid.get(r.id) ?? [];
                const hasLivePhone = rowMobiles.some((m) => m.vpnOnline);
                const isUp = Boolean(
                  hasLivePhone ||
                    (client &&
                      live &&
                      client.last > 0 &&
                      live.time - client.last <= 60),
                );
                const hasRate = Boolean(
                  client?.rate && (client.rate[0] > 0 || client.rate[1] > 0),
                );
                const isExpanded = expandedRow === r.id;
                const isSelected = !single && active?.id === r.id;
                const isDimmed = Boolean(!single && active && !isSelected);
                const totalTerms = devices.length + rowMobiles.length;
                const upRatio =
                  r.up + r.down > 0 ? (r.up / (r.up + r.down)) * 100 : 0;
                const sharePct = ratio(r.total);
                const toggleLane = () => {
                  const nextOpen = !isExpanded;
                  setExpandedRow(nextOpen ? r.id : null);
                  if (!single) {
                    if (nextOpen && active?.id !== r.id) toggle(r.id);
                    else if (!nextOpen && active?.id === r.id) toggle(r.id);
                  }
                };
                return (
                  <article
                    key={r.id}
                    className={s.laneCard}
                    data-live={isUp ? "true" : "false"}
                    data-selected={isSelected ? "true" : undefined}
                    data-dimmed={isDimmed ? "true" : undefined}
                    data-expanded={isExpanded ? "true" : undefined}
                    style={
                      {
                        "--lane-accent": r.color,
                      } as React.CSSProperties
                    }
                  >
                    {/* Top Bento Band: Compact Vertical Card Header */}
                    <div
                      role="button"
                      tabIndex={0}
                      className={s.laneHeader}
                      aria-expanded={isExpanded}
                      onClick={toggleLane}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          toggleLane();
                        }
                      }}
                    >
                      <div className={s.laneHeadTop}>
                        <div className={s.laneIdentity}>
                          <div className={s.laneAvatar}>
                            <span>{memberInitial(r.name)}</span>
                            <i
                              className={s.laneAvatarDot}
                              data-live={isUp ? "true" : "false"}
                            />
                          </div>
                          <div className={s.laneIdBody}>
                            <div className={s.laneNameRow}>
                              <strong className={s.laneName}>{r.name}</strong>
                              {live && (
                                <span
                                  className={s.statusTag}
                                  data-live={isUp ? "true" : "false"}
                                >
                                  <i />
                                  {isUp ? "活跃" : "空闲"}
                                </span>
                              )}
                            </div>
                            <div className={s.laneRateRow}>
                              {live && hasRate && client?.rate ? (
                                <span className={s.liveSpeedPill}>
                                  <Activity size={10.5} />
                                  <span>↑{fmtBytes(client.rate[0])}/s</span>
                                  <b>↓{fmtBytes(client.rate[1])}/s</b>
                                </span>
                              ) : (
                                <span className={s.rateMuted}>
                                  {hasLivePhone
                                    ? "手机 VPN 在线"
                                    : "当前无实时吞吐"}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>
                        <span className={s.laneShareTag}>
                          {percent(sharePct)}
                        </span>
                      </div>

                      {/* Traffic Metric Strip */}
                      <div className={s.laneMetricBox}>
                        <div className={s.laneMetricTop}>
                          <div className={s.laneTotalWrap}>
                            <b className={s.laneTotalVal}>{fmt(r.total)}</b>
                            <small className={s.laneTotalUnit}>GiB</small>
                          </div>
                          <div className={s.laneUpDown}>
                            <span>
                              <em>↑</em>
                              {fmt(r.up)}
                            </span>
                            <span>
                              <em>↓</em>
                              {fmt(r.down)}
                            </span>
                          </div>
                        </div>
                        <div
                          className={s.laneSplitTrack}
                          title={`上传 ${fmt(r.up)} GiB · 下载 ${fmt(r.down)} GiB`}
                        >
                          <i
                            className={s.laneSplitUp}
                            style={{
                              width: `${Math.min(100, Math.max(r.up > 0 ? 5 : 0, upRatio))}%`,
                            }}
                          />
                          <i className={s.laneSplitDown} />
                        </div>
                      </div>
                    </div>

                    {/* Middle Band: Compact Terminal Dock (Zero Void!) */}
                    <div className={s.laneDock}>
                      <div className={s.dockBarHead}>
                        <span className={s.dockBarLabel}>
                          终端 · {totalTerms} 台
                        </span>
                        <button
                          type="button"
                          className={s.dockInlineAdd}
                          onClick={(e) => {
                            e.stopPropagation();
                            openAddPhone(r.id);
                          }}
                          title={`为 ${r.name} 生成手机绑定二维码`}
                        >
                          <Plus size={11} />
                          <span>添手机</span>
                        </button>
                      </div>

                      <div className={s.dockList}>
                        {devices.map((d) => {
                          const fresh = live
                            ? live.time - d.received <= 150
                            : false;
                          const lat = d.warm || d.delay || 0;
                          const score = d.scores?.[d.node]?.combined;
                          const exitOk =
                            !d.ip || d.ip === (client?.landing ?? SR_TARGET_IP);
                          return (
                            <button
                              key={d.device}
                              type="button"
                              className={s.dockRow}
                              data-kind="desktop"
                              data-fresh={fresh ? "true" : "false"}
                              onClick={() => {
                                setExpandedRow(r.id);
                                if (!single && active?.id !== r.id)
                                  toggle(r.id);
                              }}
                              title={`点击管理 ${d.displayName || "电脑"} · 出口 ${d.ip || SR_TARGET_IP}`}
                            >
                              <div className={s.dockRowTop}>
                                <span className={s.dockChipTitle}>
                                  <i
                                    className={s.dockDot}
                                    data-state={fresh ? "online" : "sleep"}
                                  />
                                  <Laptop size={12} className={s.dockIcon} />
                                  <strong className="truncate">
                                    {d.displayName || "Mac"}
                                  </strong>
                                </span>
                                <span className={s.dockChipRight}>
                                  {d.ip && !exitOk && fresh && (
                                    <ShieldAlert
                                      size={11}
                                      className="text-red-500"
                                    />
                                  )}
                                  {fresh && score != null && (
                                    <span className={s.dockScore}>
                                      {score.toFixed(1)}
                                    </span>
                                  )}
                                  {fresh && lat > 0 ? (
                                    <span className={s.dockMs}>{lat}ms</span>
                                  ) : (
                                    <span className={s.dockSleepTag}>
                                      {fresh ? "在线" : "休眠"}
                                    </span>
                                  )}
                                </span>
                              </div>
                              <div className={s.dockRowRoute}>
                                {d.node ? prettyNode(d.node) : "自动择快"}
                              </div>
                            </button>
                          );
                        })}

                        {rowMobiles.map((m) => {
                          const recentPull =
                            m.lastSeen > 0 && refNowSec - m.lastSeen < 86400;
                          const missingModel = needsModelReport(m);
                          const prettyClient = m.client
                            ? m.client.toLowerCase() === "v2rayng"
                              ? "v2rayNG"
                              : m.client.toLowerCase() === "flclash"
                                ? "FlClash"
                                : m.client.toLowerCase() === "shadowrocket"
                                  ? "Shadowrocket"
                                  : m.client
                            : "";
                          const osMeta = [
                            m.platform === "ios"
                              ? "iOS"
                              : m.platform === "android"
                                ? "Android"
                                : "",
                            m.osVersion,
                          ]
                            .filter(Boolean)
                            .join(" ");
                          const subMeta = [osMeta, prettyClient]
                            .filter(Boolean)
                            .join(" · ");
                          return (
                            <div
                              key={m.id}
                              role="button"
                              tabIndex={0}
                              className={s.dockRow}
                              data-kind="mobile"
                              data-fresh={
                                m.vpnOnline || recentPull ? "true" : "false"
                              }
                              onClick={() => {
                                setExpandedRow(r.id);
                                setExpandedPhoneId(m.id);
                                if (!single && active?.id !== r.id)
                                  toggle(r.id);
                              }}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  setExpandedRow(r.id);
                                  setExpandedPhoneId(m.id);
                                  if (!single && active?.id !== r.id)
                                    toggle(r.id);
                                }
                              }}
                              title={`点击管理手机 ${m.label}`}
                            >
                              <div className={s.dockRowTop}>
                                <span className={s.dockChipTitle}>
                                  <i
                                    className={s.dockDot}
                                    data-state={
                                      m.vpnOnline
                                        ? "online"
                                        : recentPull
                                          ? "active"
                                          : m.status === "pending"
                                            ? "pending"
                                            : "sleep"
                                    }
                                  />
                                  <Smartphone size={12} className={s.dockIcon} />
                                  <strong className="truncate">{m.label}</strong>
                                </span>
                                <span className={s.dockChipRight}>
                                  {missingModel ? (
                                    <button
                                      type="button"
                                      className={s.dockWarnBtn}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setReportingPhoneId(m.id);
                                      }}
                                    >
                                      <ScanLine size={10} />
                                      补全
                                    </button>
                                  ) : (
                                    <span
                                      className={s.dockPhoneState}
                                      data-live={m.vpnOnline ? "true" : undefined}
                                    >
                                      {m.vpnOnline
                                        ? "VPN 在线"
                                        : m.status === "pending"
                                          ? "待扫码"
                                          : recentPull
                                            ? "24h 活跃"
                                            : "已绑定"}
                                    </span>
                                  )}
                                </span>
                              </div>
                              <div className={s.dockRowRoute}>
                                {subMeta || "独立手机凭证"}
                              </div>
                            </div>
                          );
                        })}

                        {totalTerms === 0 && (
                          <div className={s.dockEmptyChip}>
                            <Waypoints size={12} />
                            <span>
                              自动择快 · 落地 {client?.landing ?? SR_TARGET_IP}
                            </span>
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Pinned Card Footer Action */}
                    <button
                      type="button"
                      className={s.laneFootBtn}
                      aria-expanded={isExpanded}
                      onClick={toggleLane}
                    >
                      <SlidersHorizontal size={12} />
                      <span>
                        {isExpanded
                          ? "收起调度面板"
                          : totalTerms > 0
                            ? `展开管控 (${totalTerms} 台终端)`
                            : "查看链路详情"}
                      </span>
                      <ChevronDown size={13.5} className={s.laneChevron} />
                    </button>

                    {/* Smooth Expandable Detail Drawer */}
                    <div
                      className={s.drawerShell}
                      data-open={isExpanded ? "true" : "false"}
                      aria-hidden={!isExpanded}
                    >
                      <div className={s.drawerClip}>
                        <div className={s.drawer}>
                          {/* Section 1: Desktop Terminals */}
                          <div className={s.drawerSection}>
                            <div className={s.drawerSectionHead}>
                              <span className={s.drawerSectionTitle}>
                                <span
                                  className={s.drawerSectionIcon}
                                  data-kind="desktop"
                                >
                                  <Laptop size={13} />
                                </span>
                                电脑终端
                                <span className={s.drawerSectionCount}>
                                  {devices.length} 台
                                </span>
                              </span>
                            </div>
                            {devices.length > 0 ? (
                              devices.map((d) => (
                                <RouteControls key={d.device} d={d} />
                              ))
                            ) : (
                              client &&
                              live && (
                                <Chain
                                  client={client}
                                  name={r.name}
                                  network={live.network}
                                  time={live.time}
                                />
                              )
                            )}
                          </div>

                          {/* Section 2: Mobile Terminals */}
                          <div className={s.drawerSection}>
                            <div className={s.drawerSectionHead}>
                              <span className={s.drawerSectionTitle}>
                                <span
                                  className={s.drawerSectionIcon}
                                  data-kind="mobile"
                                >
                                  <Smartphone size={13} />
                                </span>
                                手机终端
                                <span className={s.drawerSectionCount}>
                                  {rowMobiles.length} 台
                                </span>
                              </span>
                              <button
                                type="button"
                                className={s.drawerMiniAddBtn}
                                onClick={() => openAddPhone(r.id)}
                              >
                                <Plus size={12} />
                                为 {r.name} 添加手机
                              </button>
                            </div>
                            {rowMobiles.length > 0 ? (
                              <div className={s.drawerPhoneGrid}>
                                {rowMobiles.map((m) => (
                                  <MobileDeviceCard
                                    key={m.id}
                                    device={m}
                                    nowSec={refNowSec}
                                    subLabel={subNameByFid(m.fid)}
                                    scope={mobileScope}
                                    hideSubLabel
                                    expanded={expandedPhoneId === m.id}
                                    onToggleExpand={() =>
                                      setExpandedPhoneId((cur) =>
                                        cur === m.id ? null : m.id,
                                      )
                                    }
                                    onReportModel={() =>
                                      setReportingPhoneId(m.id)
                                    }
                                  />
                                ))}
                              </div>
                            ) : (
                              <div className={s.drawerPhoneEmpty}>
                                <span>
                                  {r.name} 暂未绑定独立手机凭证，扫码后可单独查看机型与单台吊销。
                                </span>
                                <button
                                  type="button"
                                  className={s.drawerMiniAddBtn}
                                  onClick={() => openAddPhone(r.id)}
                                >
                                  <Plus size={12} />
                                  生成扫码二维码
                                </button>
                              </div>
                            )}
                          </div>

                          {/* Section 3: Passive Receipts */}
                          {client?.receipts && (
                            <ReceiptList receipts={client.receipts} />
                          )}
                        </div>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>

        <AddPhoneDialog
          open={addPhoneOpen}
          onOpenChange={setAddPhoneOpen}
          subs={files.map((f) => ({ id: f.id, name: f.name }))}
          devices={mobileList}
          defaultFid={addPhoneFid}
          scope={mobileScope}
        />
        <ReportModelDialog
          device={mobileList.find((d) => d.id === reportingPhoneId) ?? null}
          subName={subNameByFid}
          onClose={() => setReportingPhoneId(null)}
        />
        {live && (
          <div
            className={s.analyticsBand}
            data-single={!profile.data?.is_admin ? "true" : undefined}
          >
            <div className={s.analyticsPrimary}>
              <Trends
                data={live}
                id={active?.id}
                name={active?.name ?? (single ? rows[0].name : "全部订阅")}
              />
            </div>
            {profile.data?.is_admin && (
              <div className={s.analyticsSide}>
                <FleetSummary live={live} layout="scoresOnly" />
              </div>
            )}
          </div>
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
  const [open, setOpen] = useState(false);
  const [vendor, setVendor] = useState("全部");
  // 定时刷新的当前时间,用于统计最近 6 分钟内有回执的节点
  const nowSec = useNowSec();
  const recent = receipts.filter((x) => nowSec - x.last < 360).length;
  const maxMin = Math.max(1, ...receipts.map((x) => x.minutes));
  const providers = Array.from(
    new Set(
      receipts.map((x) =>
        x.node.startsWith("WgetCloud-")
          ? "WgetCloud"
          : x.node.startsWith("JMS-")
            ? "JMS"
            : "其他",
      ),
    ),
  );
  const filtered = receipts.filter(
    (x) => vendor === "全部" || x.node.startsWith(vendor + "-"),
  );
  return (
    <div className={s.receiptCard}>
      <button
        type="button"
        className={s.receiptHead}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Radio size={15} />
        <strong>免安装探测</strong>
        <span
          className={s.receiptPill}
          data-active={recent > 0 ? "true" : undefined}
        >
          {recent ? "近 6 分钟 " + recent + " / " + receipts.length + " 活跃" : "等待新回执"}
        </span>
        <ChevronDown size={15} className={s.receiptChevron} />
      </button>
      <div
        className={s.receiptShell}
        data-open={open ? "true" : "false"}
        aria-hidden={!open}
      >
        <div className={s.receiptClip}>
          <div className={s.receiptBody}>
            <div className={s.receiptToolbar}>
              <p className={s.receiptNote}>
                每 5 分钟被动回执 · 仅统计请求到达，不代表客户端选路或延迟
              </p>
              {providers.length > 1 && (
                <div className={s.receiptFilters} role="group" aria-label="按供应商筛选回执">
                  {["全部", ...providers].map((p) => (
                    <button
                      key={p}
                      type="button"
                      aria-pressed={vendor === p}
                      onClick={() => setVendor(p)}
                    >
                      {p}
                    </button>
                  ))}
                </div>
              )}
            </div>
            {!!filtered.length && (
              <div className={s.receiptScrollWrap}>
                <div className={s.receiptGrid}>
                  {filtered.map((x) => {
                    const fresh = nowSec - x.last < 360;
                    const ratio = Math.min(100, Math.round((x.minutes / maxMin) * 100));
                    return (
                      <div
                        key={x.node}
                        className={s.beaconTile}
                        data-fresh={fresh ? "true" : "false"}
                      >
                        <div className={s.beaconTop}>
                          <i className={s.beaconDot} />
                          <span className={s.beaconName} title={x.node}>
                            {prettyNode(x.node)}
                          </span>
                          <time className={s.beaconTime}>
                            {new Date(x.last * 1000).toLocaleTimeString("zh-CN", {
                              hour12: false,
                            })}
                          </time>
                        </div>
                        <div className={s.beaconBarRow}>
                          <div
                            className={s.beaconSegments}
                            title={`24h 活跃 ${x.minutes} 分钟（相对峰值 ${ratio}%）`}
                          >
                            {Array.from({ length: 12 }).map((_, segIdx) => {
                              const lit = segIdx < Math.max(1, Math.round((ratio / 100) * 12));
                              return (
                                <i
                                  key={segIdx}
                                  data-lit={lit ? "true" : "false"}
                                  data-fresh={fresh ? "true" : "false"}
                                />
                              );
                            })}
                          </div>
                          <span className={s.beaconMin} title="24h 有回执的分钟数">
                            {x.minutes}m · {ratio}%
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
