import { Operations } from "./operations";
import { FleetSummary } from "./route-summary";
import { ProviderGroupMatrix } from "./provider-group-matrix";
import { toast } from "sonner";
import { RouteControls } from "./route-controls";
import { useRef, useState, type ReactNode } from "react";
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
  FolderKanban,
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
function shortNode(name: string) {
  return prettyNode(name).replace(/^(WgetCloud|JMS)\s*·\s*/i, "");
}
function MemberSparkline({
  history,
  nowSec,
  color,
  uid,
}: {
  history?: number[][];
  nowSec: number;
  color: string;
  uid: number;
}) {
  const endHour = Math.floor(nowSec / 3600);
  const startHour = endHour - 23;
  const buckets = new Array<number>(24).fill(0);
  if (history) {
    for (const [b, u, d] of history) {
      const idx = b - startHour;
      if (idx >= 0 && idx < 24) {
        buckets[idx] += (u || 0) + (d || 0);
      }
    }
  }
  const max = Math.max(...buckets);
  const w = 240;
  const h = 30;
  const padY = 3;
  const pts = buckets.map((v, i) => {
    const x = (i / 23) * w;
    const y =
      max > 0 ? h - padY - (v / max) * (h - padY * 2) : h - padY;
    return [x, y] as const;
  });
  const lineD = pts
    .map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`)
    .join(" ");
  const areaD = `${lineD} L${w},${h} L0,${h} Z`;
  const gradId = `srSpark-${uid}`;
  return (
    <svg
      className={s.sparkSvg}
      viewBox={`0 0 ${w} ${h}`}
      preserveAspectRatio="none"
      aria-hidden
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity={max > 0 ? 0.22 : 0.05} />
          <stop offset="100%" stopColor={color} stopOpacity={0} />
        </linearGradient>
      </defs>
      <path d={areaD} fill={`url(#${gradId})`} />
      <path
        d={lineD}
        fill="none"
        stroke={color}
        strokeWidth={max > 0 ? 1.6 : 1}
        strokeOpacity={max > 0 ? 0.85 : 0.3}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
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
  const [drawerFocus, setDrawerFocus] = useState<Record<number, string>>({});
  const inspectorRef = useRef<HTMLDivElement | null>(null);
  const focusInspector = () => {
    requestAnimationFrame(() => {
      inspectorRef.current?.scrollIntoView({
        behavior: "smooth",
        block: "nearest",
      });
    });
  };
  const [listView, setListView] = useState<"subs" | "terminals" | "groups">("subs");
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
  const activeMobileList: MobileDeviceRecord[] = mobileList.filter(
    (m) => m.status !== "pending",
  );
  const adminSubFilesQuery = useQuery({
    queryKey: ["subscribe-files"],
    queryFn: async () => {
      const res = await api.get("/api/admin/subscribe-files");
      return res.data as {
        files: Array<{
          id: number;
          name: string;
          selected_tags?: string[];
        }>;
      };
    },
    enabled: Boolean(profile.data?.is_admin),
    staleTime: 30_000,
  });
  const adminExtSubsQuery = useQuery({
    queryKey: ["external-subscriptions"],
    queryFn: async () => {
      const res = await api.get("/api/user/external-subscriptions");
      return (res.data?.subscriptions ?? res.data ?? []) as Array<{
        id: number;
        name: string;
      }>;
    },
    enabled: Boolean(profile.data?.is_admin),
    staleTime: 30_000,
  });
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
  const hasAnyPersonalUsage = files.some((f) =>
    Boolean(personalUsage(f.description)),
  );
  const rows = hasAnyPersonalUsage
    ? files
        .map((f) => {
          const d = personalUsage(f.description);
          return {
            id: f.id,
            name: f.name.replace(/^SmartRealm\s*[·｜|_-]\s*/i, ""),
            up: d ? +d.up : 0,
            down: d ? +d.down : 0,
            total: d ? +d.total : 0,
            time: d ? d.timestamp : "",
          };
        })
        .sort((a, b) => b.total - a.total || a.id - b.id)
        .map((r, i) => ({ ...r, color: palette[i % palette.length] }))
    : [];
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
  for (const m of activeMobileList) {
    const arr = mobilesByFid.get(m.fid) ?? [];
    arr.push(m);
    mobilesByFid.set(m.fid, arr);
  }
  const poolInfoByFid = (() => {
    const map = new Map<
      number,
      { groupName: string; providers: string[]; exitTag?: string }
    >();
    const rawFiles = adminSubFilesQuery.data;
    const fileList = Array.isArray(rawFiles)
      ? rawFiles
      : (rawFiles?.files ?? []);
    const allExtNames = (Array.isArray(adminExtSubsQuery.data)
      ? adminExtSubsQuery.data
      : []
    )
      .map((x) => (x.name || "").trim())
      .filter((n) => n && !/^smartrealm/i.test(n));
    let customPresets: Array<{ name: string; providers: string[] }> = [];
    try {
      const raw = localStorage.getItem("sr_provider_preset_groups_v1");
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) customPresets = parsed;
      }
    } catch {
      // ignore
    }
    const sameSet = (a: string[], b: string[]) =>
      a.length === b.length && a.every((x) => b.includes(x));
    for (const f of fileList) {
      const tags = Array.isArray(f.selected_tags) ? f.selected_tags : [];
      const providers = tags.filter((t) => t && !/^smartrealm/i.test(t));
      const exitTag = tags.find((t) => /^smartrealm/i.test(t));
      let groupName = "未分配";
      if (providers.length > 0) {
        const matched = customPresets.find(
          (g) => Array.isArray(g.providers) && sameSet(g.providers, providers),
        );
        if (matched) groupName = matched.name;
        else if (
          allExtNames.length > 0 &&
          sameSet(allExtNames, providers)
        )
          groupName = "全量池";
        else groupName = `自定义 (${providers.length}源)`;
      }
      map.set(f.id, { groupName, providers, exitTag });
    }
    return map;
  })();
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
  const totalMobileCount = activeMobileList.length;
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
                {profile.data?.is_admin && (
                  <button
                    type="button"
                    aria-pressed={listView === "groups"}
                    onClick={() => setListView("groups")}
                  >
                    <FolderKanban size={12} />
                    订阅分组
                  </button>
                )}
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

          {/* Razor-thin Interactive Global Traffic Spectrum Hairline */}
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
                        opacity: dimmed ? 0.24 : 1,
                      }}
                      data-active={isSel ? "true" : undefined}
                      title={`${r.name} · ${fmt(r.total)} GiB (${percent(ratio(r.total))})`}
                      onClick={() => toggle(r.id)}
                    />
                  );
                })}
              </div>
            </div>
          )}

          {listView === "groups" && profile.data?.is_admin ? (
            <ProviderGroupMatrix />
          ) : listView === "terminals" ? (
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
                  {activeMobileList.length === 0 ? (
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
                      {activeMobileList.map((m) => (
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
                  if (nextOpen) focusInspector();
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
                    {/* Top Bento Band: Calm Typographic Header + 24h Sparkline */}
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
                              <span className={s.laneShareText}>
                                {percent(sharePct)}
                              </span>
                            </div>
                            <div className={s.laneRateRow}>
                              {live && hasRate && client?.rate ? (
                                <span className={s.liveSpeedText}>
                                  <Activity size={10.5} />
                                  <span>↑{fmtBytes(client.rate[0])}/s</span>
                                  <b>↓{fmtBytes(client.rate[1])}/s</b>
                                </span>
                              ) : (
                                <span className={s.rateMuted}>
                                  {hasLivePhone ? "手机 VPN 在线" : "当前空闲"}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>

                        <div className={s.laneMetricRight}>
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
                      </div>

                      <div className={s.sparkWrap} title="近 24 小时逐时流量波形">
                        <MemberSparkline
                          history={client?.history}
                          nowSec={refNowSec}
                          color={r.color}
                          uid={r.id}
                        />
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

                    {/* Group & External Airports Strip (Admin visibility, single compact line) */}
                    {profile.data?.is_admin && poolInfoByFid.has(r.id) && (() => {
                      const pool = poolInfoByFid.get(r.id)!;
                      const shown = pool.providers.slice(0, 2);
                      const extra = pool.providers.length - shown.length;
                      return (
                        <div className={s.lanePoolStrip}>
                          <button
                            type="button"
                            className={s.lanePoolGroupBtn}
                            title="点击前往调整该成员的外部订阅分组"
                            onClick={(e) => {
                              e.stopPropagation();
                              setListView("groups");
                            }}
                          >
                            <FolderKanban size={11} />
                            <span>{pool.groupName}</span>
                          </button>
                          {shown.length > 0 ? (
                            <>
                              {shown.map((p) => (
                                <span key={p} className={s.lanePoolPill} title={p}>
                                  {p}
                                </span>
                              ))}
                              {extra > 0 && (
                                <span
                                  className={s.lanePoolMore}
                                  title={pool.providers.slice(2).join("、")}
                                >
                                  +{extra}
                                </span>
                              )}
                            </>
                          ) : (
                            <span className={s.lanePoolPill}>未分配机场</span>
                          )}
                        </div>
                      );
                    })()}

                    {/* Middle Band: Borderless Hairline Terminal Rows */}
                    <div className={s.laneDock}>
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
                                  setDrawerFocus((prev) => ({
                                    ...prev,
                                    [r.id]: `d:${d.device}`,
                                  }));
                                  setExpandedRow(r.id);
                                  if (!single && active?.id !== r.id)
                                    toggle(r.id);
                                  focusInspector();
                                }}
                              title={`${d.displayName || "电脑"} · ${d.node ? prettyNode(d.node) : "自动择快"} · 出口 ${d.ip || SR_TARGET_IP}`}
                            >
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
                              <span className={s.dockRowRoute}>
                                {d.node ? shortNode(d.node) : "自动择快"}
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
                                setDrawerFocus((prev) => ({
                                  ...prev,
                                  [r.id]: `m:${m.id}`,
                                }));
                                setExpandedRow(r.id);
                                setExpandedPhoneId(m.id);
                                if (!single && active?.id !== r.id)
                                  toggle(r.id);
                                focusInspector();
                              }}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  setDrawerFocus((prev) => ({
                                    ...prev,
                                    [r.id]: `m:${m.id}`,
                                  }));
                                  setExpandedRow(r.id);
                                  setExpandedPhoneId(m.id);
                                  if (!single && active?.id !== r.id)
                                    toggle(r.id);
                                  focusInspector();
                                }
                              }}
                              title={`点击管理手机 ${m.label}`}
                            >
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
                              <span className={s.dockRowRoute}>
                                {prettyClient || "手机"}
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
                          );
                        })}

                        {totalTerms === 0 && (
                          <div className={s.dockEmptyLine}>
                            <Waypoints size={12} />
                            <span>
                              自动择快 · 落地 {client?.landing ?? SR_TARGET_IP}
                            </span>
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Minimal Airy Footer Action */}
                    <button
                      type="button"
                      className={s.laneFootBtn}
                      aria-expanded={isExpanded}
                      onClick={toggleLane}
                    >
                      <SlidersHorizontal size={11.5} />
                      <span>
                        {isExpanded
                          ? "正在下方管控 · 点击收起"
                          : totalTerms > 0
                            ? `调度与管控 · ${totalTerms} 台`
                            : "查看链路与接入"}
                      </span>
                      <ChevronDown size={13} className={s.laneChevron} />
                    </button>
                  </article>
                );
              })}
            </div>
          )}

          {/* Docked Full-Width Member Control Deck (Master-Detail: zero grid breakage, zero duplication) */}
          {listView === "subs" && expandedRow !== null && (() => {
            const r = ordered.find((x) => x.id === expandedRow);
            if (!r) return null;
            const client = live?.clients[r.id];
            const rawDevices = client?.devices ?? [];
            const devices = [...rawDevices].sort((a, b) => {
              const aFresh = live ? live.time - a.received <= 150 : false;
              const bFresh = live ? live.time - b.received <= 150 : false;
              if (aFresh !== bFresh) return aFresh ? -1 : 1;
              return (b.received || 0) - (a.received || 0);
            });
            const rowMobiles = mobilesByFid.get(r.id) ?? [];
            const totalTerms = devices.length + rowMobiles.length;
            const hasRate = Boolean(
              client?.rate && (client.rate[0] > 0 || client.rate[1] > 0),
            );
            const pool = poolInfoByFid.get(r.id);
            const defaultTab = devices[0]
              ? `d:${devices[0].device}`
              : rowMobiles[0]
                ? `m:${rowMobiles[0].id}`
                : "chain";
            const validKeys = new Set<string>([
              ...devices.map((d) => `d:${d.device}`),
              ...rowMobiles.map((m) => `m:${m.id}`),
              ...(client?.receipts?.length ? ["receipts"] : []),
              ...(totalTerms === 0 ? ["chain"] : []),
            ]);
            const activeTab =
              drawerFocus[r.id] && validKeys.has(drawerFocus[r.id])
                ? drawerFocus[r.id]
                : defaultTab;
            const focusedDesktop = activeTab.startsWith("d:")
              ? devices.find((d) => `d:${d.device}` === activeTab)
              : undefined;
            const focusedMobile = activeTab.startsWith("m:")
              ? rowMobiles.find((m) => `m:${m.id}` === activeTab)
              : undefined;

            return (
              <div
                ref={inspectorRef}
                className={s.inspectorDeck}
                style={{ "--lane-accent": r.color } as React.CSSProperties}
              >
                {/* Compact Identity & Summary Header */}
                <div className={s.inspectorHead}>
                  <div className={s.inspectorWho}>
                    <div className={s.laneAvatar}>
                      <span>{memberInitial(r.name)}</span>
                    </div>
                    <div className={s.inspectorTitleBlock}>
                      <div className={s.inspectorTitleRow}>
                        <strong>{r.name}</strong>
                        <span className={s.inspectorStat}>
                          {fmt(r.total)} GiB
                          <em>
                            ↑{fmt(r.up)} · ↓{fmt(r.down)}
                          </em>
                        </span>
                        {live && hasRate && client?.rate && (
                          <span className={s.liveSpeedText}>
                            <Activity size={10.5} />
                            <span>↑{fmtBytes(client.rate[0])}/s</span>
                            <b>↓{fmtBytes(client.rate[1])}/s</b>
                          </span>
                        )}
                      </div>
                      {profile.data?.is_admin && pool && (
                        <div className={s.inspectorPoolRow}>
                          <button
                            type="button"
                            className={s.lanePoolGroupBtn}
                            onClick={() => setListView("groups")}
                            title="前往调整该成员的外部机场分组"
                          >
                            <FolderKanban size={11} />
                            <span>{pool.groupName}</span>
                          </button>
                          {pool.providers.length > 0 ? (
                            pool.providers.map((p) => (
                              <span key={p} className={s.lanePoolPill} title={p}>
                                {p}
                              </span>
                            ))
                          ) : (
                            <span className={s.lanePoolPill}>未分配机场</span>
                          )}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className={s.deckBarActions}>
                    {client?.receipts && client.receipts.length > 0 && (
                      <button
                        type="button"
                        className={s.deckUtilBtn}
                        aria-pressed={activeTab === "receipts"}
                        onClick={() =>
                          setDrawerFocus((prev) => ({
                            ...prev,
                            [r.id]:
                              activeTab === "receipts" ? defaultTab : "receipts",
                          }))
                        }
                      >
                        <Radio size={12} />
                        免安装探测 ({client.receipts.length})
                      </button>
                    )}
                    <button
                      type="button"
                      className={s.deckAddBtn}
                      onClick={() => openAddPhone(r.id)}
                    >
                      <Plus size={12} />
                      添加手机
                    </button>
                    <button
                      type="button"
                      className={s.inspectorCloseBtn}
                      title="收起管控面板"
                      onClick={() => {
                        setExpandedRow(null);
                        if (!single && active?.id === r.id) toggle(r.id);
                      }}
                    >
                      <X size={14} />
                      <span>收起</span>
                    </button>
                  </div>
                </div>

                {/* Terminal Switcher Bar (only when member has terminals) */}
                {totalTerms > 0 && (
                  <div className={s.deckBar}>
                    <div
                      className={s.deckTabs}
                      role="tablist"
                      aria-label={`${r.name} 终端切换`}
                    >
                      {devices.map((d) => {
                        const fresh = live
                          ? live.time - d.received <= 150
                          : false;
                        const score = d.scores?.[d.node]?.combined;
                        const key = `d:${d.device}`;
                        return (
                          <button
                            key={key}
                            type="button"
                            role="tab"
                            aria-selected={activeTab === key}
                            className={s.deckTab}
                            data-kind="desktop"
                            data-fresh={fresh ? "true" : "false"}
                            onClick={() =>
                              setDrawerFocus((prev) => ({
                                ...prev,
                                [r.id]: key,
                              }))
                            }
                          >
                            <i
                              className={s.dockDot}
                              data-state={fresh ? "online" : "sleep"}
                            />
                            <Laptop size={12.5} />
                            <span className="truncate">
                              {d.displayName || "Mac"}
                            </span>
                            {fresh && score != null ? (
                              <em>{score.toFixed(1)}</em>
                            ) : !fresh ? (
                              <small>休眠</small>
                            ) : null}
                          </button>
                        );
                      })}
                      {rowMobiles.map((m) => {
                        const recentPull =
                          m.lastSeen > 0 && refNowSec - m.lastSeen < 86400;
                        const key = `m:${m.id}`;
                        return (
                          <button
                            key={key}
                            type="button"
                            role="tab"
                            aria-selected={activeTab === key}
                            className={s.deckTab}
                            data-kind="mobile"
                            onClick={() => {
                              setDrawerFocus((prev) => ({
                                ...prev,
                                [r.id]: key,
                              }));
                              setExpandedPhoneId(m.id);
                            }}
                          >
                            <i
                              className={s.dockDot}
                              data-state={
                                m.vpnOnline
                                  ? "online"
                                  : recentPull
                                    ? "active"
                                    : "sleep"
                              }
                            />
                            <Smartphone size={12.5} />
                            <span className="truncate">{m.label}</span>
                            <small>
                              {m.vpnOnline
                                ? "VPN"
                                : recentPull
                                  ? "活跃"
                                  : "手机"}
                            </small>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Focused Terminal Workspace */}
                <div className={s.deckStage}>
                  {focusedDesktop ? (
                    <RouteControls
                      key={focusedDesktop.device}
                      d={focusedDesktop}
                    />
                  ) : focusedMobile ? (
                    <div className={s.deckPhoneStage}>
                      <MobileDeviceCard
                        key={focusedMobile.id}
                        device={focusedMobile}
                        nowSec={refNowSec}
                        subLabel={subNameByFid(focusedMobile.fid)}
                        scope={mobileScope}
                        hideSubLabel
                        expanded={expandedPhoneId === focusedMobile.id}
                        onToggleExpand={() =>
                          setExpandedPhoneId((cur) =>
                            cur === focusedMobile.id ? null : focusedMobile.id,
                          )
                        }
                        onReportModel={() =>
                          setReportingPhoneId(focusedMobile.id)
                        }
                      />
                    </div>
                  ) : activeTab === "receipts" && client?.receipts ? (
                    <ReceiptList receipts={client.receipts} defaultOpen />
                  ) : (
                    <div className={s.deckChainWrap}>
                      {client && live && (
                        <Chain
                          client={client}
                          name={r.name}
                          network={live.network}
                          time={live.time}
                        />
                      )}
                      <div className={s.drawerPhoneEmpty}>
                        <span>
                          {r.name} 暂未接入电脑 Agent 或手机凭证（固定落地{" "}
                          {client?.landing ?? SR_TARGET_IP}
                          ）。客户端导入订阅即可使用，或扫码添加手机以独立追踪在线状态与流量。
                        </span>
                        <div className={s.deckEmptyActions}>
                          <button
                            type="button"
                            className={s.drawerMiniAddBtn}
                            onClick={() => openAddPhone(r.id)}
                          >
                            <Plus size={12} />
                            生成扫码二维码
                          </button>
                          {profile.data?.is_admin && (
                            <button
                              type="button"
                              className={s.deckUtilBtn}
                              onClick={() => setListView("groups")}
                            >
                              <FolderKanban size={12} />
                              配置机场分组
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            );
          })()}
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
  defaultOpen = false,
}: {
  receipts: { node: string; last: number; minutes: number }[];
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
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
