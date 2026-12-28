import { Operations } from "./operations";
import { FleetSummary } from "./route-summary";
import { ProviderGroupMatrix } from "./provider-group-matrix";
import { toast } from "sonner";
import { RouteControls } from "./route-controls";
import { useRef, useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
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
import { useLocalAgentDeviceId } from "@/lib/local-agent";
import { SR_TARGET_IP } from "@/lib/smartrealm-config";
import { personalUsage } from "./personal-usage";
import { Chain, Overview, Trends, type Status } from "./monitor";
import s from "./usage-dashboard.module.css";

type FileInfo = { id: number; name: string; description?: string };
const palette = ["#2563eb", "#0d9488", "#d97706", "#7c3aed", "#e11d48"];
// Desktop agent counts as online if its last heartbeat is within this window (seconds)
const DESKTOP_FRESH_SECS = 150;
// Member counts as active if traffic was seen within this window (seconds)
const MEMBER_ACTIVE_SECS = 60;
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
const MATRIX_AIRPORT_PALETTE = [
  {
    bg: "color-mix(in srgb, #2563eb 10%, var(--card))",
    border: "color-mix(in srgb, #2563eb 30%, var(--border))",
    fg: "#2563eb",
    dot: "#3b82f6",
  },
  {
    bg: "color-mix(in srgb, #0d9488 10%, var(--card))",
    border: "color-mix(in srgb, #0d9488 30%, var(--border))",
    fg: "#0f766e",
    dot: "#14b8a6",
  },
  {
    bg: "color-mix(in srgb, #7c3aed 10%, var(--card))",
    border: "color-mix(in srgb, #7c3aed 30%, var(--border))",
    fg: "#7c3aed",
    dot: "#8b5cf6",
  },
  {
    bg: "color-mix(in srgb, #d97706 10%, var(--card))",
    border: "color-mix(in srgb, #d97706 30%, var(--border))",
    fg: "#b45309",
    dot: "#f59e0b",
  },
  {
    bg: "color-mix(in srgb, #e11d48 10%, var(--card))",
    border: "color-mix(in srgb, #e11d48 30%, var(--border))",
    fg: "#be123c",
    dot: "#f43f5e",
  },
];

function matrixAirportTone(name: string) {
  const low = name.trim().toLowerCase();
  if (low === "wgetcloud") return MATRIX_AIRPORT_PALETTE[0];
  if (low === "jms") return MATRIX_AIRPORT_PALETTE[1];
  let h = 0;
  for (let i = 0; i < low.length; i++) h = (h * 31 + low.charCodeAt(i)) >>> 0;
  return MATRIX_AIRPORT_PALETTE[2 + (h % (MATRIX_AIRPORT_PALETTE.length - 2))];
}

function memberInitial(name: string) {
  const clean = name.trim();
  return clean ? clean.slice(0, 1).toUpperCase() : "?";
}
function formatSubClient(raw?: string) {
  const k = (raw || "").trim().toLowerCase();
  if (!k) return "第三方客户端";
  if (k === "clash") return "Clash";
  if (k === "v2ray") return "v2ray";
  if (k === "singbox" || k === "sing-box") return "sing-box";
  if (k === "shadowrocket") return "Shadowrocket";
  if (k === "stash") return "Stash";
  if (k === "surge") return "Surge";
  return raw!.trim();
}
function formatVisitAgo(visitedSec?: number, nowSec?: number) {
  if (!visitedSec || visitedSec <= 0) return "";
  const ref = nowSec && nowSec > 0 ? nowSec : Math.floor(Date.now() / 1000);
  const diff = Math.max(0, ref - visitedSec);
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  return `${Math.floor(diff / 86400)} 天前`;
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
  const [hardeningBusy, setHardeningBusy] = useState<string | null>(null);
  const [hardeningErr, setHardeningErr] = useState<string | null>(null);
  async function triggerHardening(op: string, delayMs?: number) {
    if (hardeningBusy) return;
    setHardeningBusy(op);
    setHardeningErr(null);
    try {
      await api.post("/api/smartrealm/overview", {
        action: "hardening",
        op,
        ...(delayMs ? { delayMs } : {}),
      });
      await monitor.refetch();
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : "操作失败，请重试";
      setHardeningErr(msg);
    } finally {
      setHardeningBusy(null);
    }
  }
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
  const localAgentDeviceId = useLocalAgentDeviceId(true);
  const [trendDeviceId, setTrendDeviceId] = useState<string | null>(null);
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
  const adminProviderGroupsQuery = useQuery({
    queryKey: ["provider-groups"],
    queryFn: async () => {
      const res = await api.get("/api/admin/provider-groups");
      return (res.data?.groups ?? []) as Array<{
        id: string;
        name: string;
        providers: string[];
      }>;
    },
    enabled: Boolean(profile.data?.is_admin),
    staleTime: 30_000,
    retry: false,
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
    let customPresets: Array<{ name: string; providers: string[] }> = Array.isArray(
      adminProviderGroupsQuery.data,
    )
      ? adminProviderGroupsQuery.data
      : [];
    if (customPresets.length === 0) {
      try {
        const raw = localStorage.getItem("sr_provider_preset_groups_v1");
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) customPresets = parsed;
        }
      } catch {
        // ignore
      }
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
      const aFresh = live ? live.time - a.device.received <= DESKTOP_FRESH_SECS : false;
      const bFresh = live ? live.time - b.device.received <= DESKTOP_FRESH_SECS : false;
      if (aFresh !== bFresh) return aFresh ? -1 : 1;
      return (b.device.received || 0) - (a.device.received || 0);
    });
  const totalDesktopCount = allDesktops.length;
  const totalMobileCount = activeMobileList.length;
  const onlineDesktopCount = live
    ? allDesktops.filter(({ device }) => live.time - device.received <= DESKTOP_FRESH_SECS).length
    : 0;
  const onlineMobileCount = rows
    .flatMap((r) => mobilesByFid.get(r.id) ?? [])
    .filter((m) => m.vpnOnline).length;
  const onlineTerminalCount = onlineDesktopCount + onlineMobileCount;
  const activeMemberCount = live
    ? rows.filter((r) => {
        const c = live.clients[r.id];
        const hasOnlineDev = (c?.devices ?? []).some(
          (d) => live.time - d.received <= DESKTOP_FRESH_SECS,
        );
        const hasVpnPhone = (mobilesByFid.get(r.id) ?? []).some(
          (m) => m.vpnOnline,
        );
        return (
          hasOnlineDev ||
          hasVpnPhone ||
          Boolean(c && c.last > 0 && live.time - c.last <= MEMBER_ACTIVE_SECS)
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
            terminals={{
              onlineDesktops: onlineDesktopCount,
              totalDesktops: totalDesktopCount,
              onlineMobiles: onlineMobileCount,
              totalMobiles: totalMobileCount,
              items: [
                ...allDesktops.map(({ device }) => ({
                  id: device.device,
                  name: device.displayName || device.alias || device.hostname || "未命名电脑",
                  kind: "desktop" as const,
                  online: live.time - device.received <= DESKTOP_FRESH_SECS,
                })),
                ...activeMobileList.map((m) => ({
                  id: m.id,
                  name: m.label || "手机",
                  kind: "mobile" as const,
                  online: Boolean(m.vpnOnline),
                })),
              ],
            }}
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
              onToggle: (id: number) => {
                setTrendDeviceId(null);
                toggle(id);
              },
              onClear: () => {
                select(null);
                setTrendDeviceId(null);
              },
            }}
          />
        ) : null}
        {profile.data?.is_admin && live?.hardening && (
          <section
            style={{
              marginTop: 14,
              padding: "14px 16px",
              borderRadius: 14,
              border: "1px solid var(--border)",
              background: "var(--card)",
              display: "grid",
              gap: 12,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: 8,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <strong style={{ fontSize: 13.5 }}>落地机抗指纹与时序加固（{SR_TARGET_IP}）</strong>
                <span
                  style={{
                    fontSize: 11,
                    padding: "2px 8px",
                    borderRadius: 999,
                    background: "rgba(16,185,129,0.12)",
                    color: "#059669",
                    fontWeight: 600,
                  }}
                >
                  仅影响 SSFP 独立端口 · 443 主链路 0 影响
                </span>
              </div>
              <span style={{ fontSize: 11.5, color: "var(--muted-foreground)" }}>
                SSFP {live.hardening.ssfpVersion ? `v${live.hardening.ssfpVersion}` : ""} · ens3 eBPF + nftables
              </span>
            </div>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
                gap: 10,
              }}
            >
              <div
                style={{
                  padding: "10px 12px",
                  borderRadius: 10,
                  border: "1px solid var(--border)",
                  background: "var(--background)",
                  display: "grid",
                  gap: 6,
                }}
              >
                <div style={{ fontSize: 12, fontWeight: 600 }}>1. 内核与时钟基线</div>
                <div style={{ fontSize: 11.5, color: "var(--muted-foreground)", display: "flex", flexWrap: "wrap", gap: 6 }}>
                  <span>NTP: {live.hardening.ntp ? "已同步 ✓" : "未同步"}</span>
                  <span>·</span>
                  <span>拥塞: {live.hardening.bbr || "—"}</span>
                  <span>·</span>
                  <span>rmem: {Math.round((live.hardening.tcpRmemMax || 0) / 1048576)}MB</span>
                  <span>·</span>
                  <span>conntrack: {live.hardening.conntrackAcct ? "开启 ✓" : "关闭"}</span>
                </div>
              </div>
              <div
                style={{
                  padding: "10px 12px",
                  borderRadius: 10,
                  border: "1px solid var(--border)",
                  background: "var(--background)",
                  display: "grid",
                  gap: 6,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <span style={{ fontSize: 12, fontWeight: 600 }}>
                    2. SSFP eBPF 指纹伪装
                  </span>
                  <button
                    type="button"
                    disabled={!!hardeningBusy}
                    onClick={() => triggerHardening(live.hardening!.ssfpActive ? "ssfp_off" : "ssfp_on")}
                    style={{
                      fontSize: 11,
                      padding: "2px 10px",
                      borderRadius: 999,
                      border: "1px solid var(--border)",
                      cursor: hardeningBusy ? "wait" : "pointer",
                      background: live.hardening.ssfpActive ? "rgba(16,185,129,0.14)" : "var(--muted)",
                      color: live.hardening.ssfpActive ? "#059669" : "var(--muted-foreground)",
                      fontWeight: 600,
                    }}
                  >
                    {hardeningBusy === "ssfp_on" || hardeningBusy === "ssfp_off"
                      ? "切换中…"
                      : live.hardening.ssfpActive
                        ? "运行中 · 点击停用"
                        : "已停用 · 点击开启"}
                  </button>
                </div>
                <div style={{ fontSize: 11.5, color: "var(--muted-foreground)" }}>
                  已改写 SYN <strong>{live.hardening.ebpf?.rewritten ?? 0}</strong> · 漏改 {live.hardening.ebpf?.unchanged ?? 0} · 失败 {live.hardening.ebpf?.adjust_fail ?? 0}
                </div>
              </div>
              <div
                style={{
                  padding: "10px 12px",
                  borderRadius: 10,
                  border: "1px solid var(--border)",
                  background: "var(--background)",
                  display: "grid",
                  gap: 6,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <span style={{ fontSize: 12, fontWeight: 600 }}>
                    3. 双段 RTT 时序整形
                  </span>
                  <button
                    type="button"
                    disabled={!!hardeningBusy}
                    onClick={() => triggerHardening(live.hardening!.latencyActive ? "latency_off" : "latency_on")}
                    style={{
                      fontSize: 11,
                      padding: "2px 10px",
                      borderRadius: 999,
                      border: "1px solid var(--border)",
                      cursor: hardeningBusy ? "wait" : "pointer",
                      background: live.hardening.latencyActive ? "rgba(16,185,129,0.14)" : "var(--muted)",
                      color: live.hardening.latencyActive ? "#059669" : "var(--muted-foreground)",
                      fontWeight: 600,
                    }}
                  >
                    {hardeningBusy === "latency_on" || hardeningBusy === "latency_off"
                      ? "切换中…"
                      : live.hardening.latencyActive
                        ? `运行中 ${live.hardening.handshakeDelayMs}±${live.hardening.handshakeJitterMs}ms`
                        : "已停用 · 点击开启"}
                  </button>
                </div>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 11.5, color: "var(--muted-foreground)", gap: 6 }}>
                  <span>丢包 {live.hardening.dropped} · 超限 {live.hardening.overlimits}</span>
                  <span style={{ display: "inline-flex", gap: 4 }}>
                    {[145, 165, 185].map((ms) => (
                      <button
                        key={ms}
                        type="button"
                        disabled={!!hardeningBusy}
                        onClick={() => triggerHardening("latency_set", ms)}
                        style={{
                          fontSize: 10.5,
                          padding: "1px 6px",
                          borderRadius: 6,
                          border: "1px solid var(--border)",
                          cursor: hardeningBusy ? "wait" : "pointer",
                          background: live.hardening!.handshakeDelayMs === ms ? "var(--primary)" : "transparent",
                          color: live.hardening!.handshakeDelayMs === ms ? "var(--primary-foreground)" : "var(--muted-foreground)",
                        }}
                      >
                        {ms}ms
                      </button>
                    ))}
                  </span>
                </div>
              </div>
            </div>
            {hardeningErr && (
              <div style={{ fontSize: 11.5, color: "#dc2626" }}>
                操作失败：{hardeningErr}
              </div>
            )}
          </section>
        )}
        {!live && (
          <p className="mb-4 text-muted-foreground">
            {monitor.isError
              ? "实时监控暂不可用，保留上次流量统计"
              : "正在读取监控数据…"}
          </p>
        )}
        {!live && (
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
                    data-idle={
                      activeMemberCount === 0 && onlineTerminalCount === 0
                        ? "true"
                        : undefined
                    }
                  >
                    <i />
                    {single
                      ? onlineTerminalCount > 0
                        ? `${onlineTerminalCount} 台在线`
                        : activeMemberCount > 0
                          ? "实时活跃"
                          : "当前空闲"
                      : onlineTerminalCount > 0
                        ? `${activeMemberCount} 位活跃 · ${onlineTerminalCount} 台在线`
                        : activeMemberCount > 0
                          ? `${activeMemberCount} 位活跃`
                          : "当前空闲"}
                  </span>
                )}
                {!single && active && listView === "subs" && (
                  <button
                    type="button"
                    className={s.filterPill}
                    onClick={() => {
                      select(null);
                      setTrendDeviceId(null);
                    }}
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
                  {single ? "设备控制台" : "成员矩阵"}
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
              <Link
                to="/subscription"
                className={s.addPhoneBtn}
                title="前往「订阅与接入」统一管理订阅链接、灵域客户端与手机扫码"
              >
                <Plus size={13} />
                接入 / 管理设备
              </Link>
            </div>
          </div>

          {/* Split-Plane Master-Detail Workspace (Zero uneven cards, zero blank voids) */}
          {listView === "groups" && profile.data?.is_admin ? (
            <ProviderGroupMatrix />
          ) : listView === "terminals" ? (
            live ? (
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
                      <span>暂无在线的灵域桌面客户端</span>
                    </div>
                  ) : (
                    <div className={s.desktopMiniGrid}>
                      {allDesktops.map(({ subId, subName, device }) => {
                        const fresh = live
                          ? live.time - device.received <= DESKTOP_FRESH_SECS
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
          ) : (() => {
            const focusedMemberId =
              expandedRow !== null && ordered.some((x) => x.id === expandedRow)
                ? expandedRow
                : active?.id ?? ordered[0]?.id ?? null;
            const focusedRow = ordered.find((x) => x.id === focusedMemberId) ?? ordered[0];
            if (!focusedRow) return null;

            const client = live?.clients[focusedRow.id];
            const rawDevices = client?.devices ?? [];
            const devices = [...rawDevices].sort((a, b) => {
              const aSelf = Boolean(localAgentDeviceId && a.device === localAgentDeviceId);
              const bSelf = Boolean(localAgentDeviceId && b.device === localAgentDeviceId);
              if (aSelf !== bSelf) return aSelf ? -1 : 1;
              const aFresh = live ? live.time - a.received <= DESKTOP_FRESH_SECS : false;
              const bFresh = live ? live.time - b.received <= DESKTOP_FRESH_SECS : false;
              if (aFresh !== bFresh) return aFresh ? -1 : 1;
              if (aFresh) {
                return (a.displayName || a.device).localeCompare(
                  b.displayName || b.device,
                  "zh-CN",
                );
              }
              return (b.received || 0) - (a.received || 0);
            });
            const rowMobiles = mobilesByFid.get(focusedRow.id) ?? [];
            const totalTerms = devices.length + rowMobiles.length;
            const hasRate = Boolean(
              client?.rate && (client.rate[0] > 0 || client.rate[1] > 0),
            );
            const pool = profile.data?.is_admin
              ? poolInfoByFid.get(focusedRow.id)
              : undefined;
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
              drawerFocus[focusedRow.id] && validKeys.has(drawerFocus[focusedRow.id])
                ? drawerFocus[focusedRow.id]
                : defaultTab;
            const focusedDesktop = activeTab.startsWith("d:")
              ? devices.find((d) => `d:${d.device}` === activeTab)
              : undefined;
            const focusedMobile = activeTab.startsWith("m:")
              ? rowMobiles.find((m) => `m:${m.id}` === activeTab)
              : undefined;

            return (
              <div className={s.splitMatrix} data-single={single ? "true" : undefined}>
                {/* Left Member Ledger Rail: Uniform, Crisp, Zero-Clutter Rows */}
                {!single && (
                  <aside className={s.memberRail} role="tablist" aria-label="成员订阅列表">
                    {ordered.map((r) => {
                      const c = live?.clients[r.id];
                      const devs = c?.devices ?? [];
                      const mobs = mobilesByFid.get(r.id) ?? [];
                      const onlineDevs = devs.filter((d) =>
                        live ? live.time - d.received <= DESKTOP_FRESH_SECS : false,
                      ).length;
                      const onlineMobs = mobs.filter((m) => m.vpnOnline).length;
                      const isLive = Boolean(
                        onlineMobs > 0 ||
                          onlineDevs > 0 ||
                          (c && live && c.last > 0 && live.time - c.last <= MEMBER_ACTIVE_SECS),
                      );
                      const rateActive = Boolean(
                        c?.rate && (c.rate[0] > 0 || c.rate[1] > 0),
                      );
                      const isCur = r.id === focusedRow.id;
                      const sharePct = ratio(r.total) * 100;
                      const termCount = devs.length + mobs.length;
                      const subVisit = live?.subscriptionVisits?.[String(r.id)];
                      const visitAgo = subVisit ? formatVisitAgo(subVisit.visited, live?.time) : "";

                      return (
                        <button
                          key={r.id}
                          type="button"
                          role="tab"
                          aria-selected={isCur}
                          className={s.railRow}
                          data-active={isCur ? "true" : undefined}
                          style={{ "--lane-accent": r.color } as React.CSSProperties}
                          onClick={() => {
                            setExpandedRow(r.id);
                            setTrendDeviceId(null);
                            if (active?.id !== r.id) select(r.id);
                          }}
                        >
                          <div className={s.railRowTop}>
                            <span className={s.railWho}>
                              <i
                                className={s.railDot}
                                data-live={isLive ? "true" : "false"}
                              />
                              <strong className={s.railName}>{r.name}</strong>
                              {termCount > 0 && (
                                <span className={s.railCount}>
                                  {onlineDevs + onlineMobs > 0
                                    ? `${onlineDevs + onlineMobs}/${termCount} 在线`
                                    : `${termCount} 台`}
                                </span>
                              )}
                            </span>
                            <span className={s.railTotal}>
                              <b>{fmt(r.total)}</b>
                              <small>GiB</small>
                            </span>
                          </div>
                          <div className={s.railRowSub}>
                            <span className={s.railMeta}>
                              {live && rateActive && c?.rate ? (
                                <span className={s.railSpeed}>
                                  ↑{fmtBytes(c.rate[0])}/s · ↓{fmtBytes(c.rate[1])}/s
                                </span>
                              ) : onlineMobs > 0 ? (
                                <span className={s.railSpeed}>手机 VPN 在线</span>
                              ) : termCount > 0 ? (
                                <span>
                                  {devs.length > 0 ? `${devs.length} 电脑` : ""}
                                  {devs.length > 0 && mobs.length > 0 ? " · " : ""}
                                  {mobs.length > 0 ? `${mobs.length} 手机` : ""}
                                </span>
                              ) : subVisit ? (
                                <span title={`第三方客户端 ${formatSubClient(subVisit.client)} · ${visitAgo}拉取订阅`}>
                                  {formatSubClient(subVisit.client)}
                                  {visitAgo ? ` · ${visitAgo}` : ""}
                                </span>
                              ) : (
                                <span>未接入终端</span>
                              )}
                            </span>
                            <span className={s.railPct}>
                              {sharePct > 0 ? percent(ratio(r.total)) : "—"}
                            </span>
                          </div>
                          <span className={s.railTrack} aria-hidden="true">
                            {sharePct > 0 && (
                              <i style={{ width: `${Math.max(sharePct, 2)}%` }} />
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </aside>
                )}

                {/* Right Live Member Detail & Terminal Control Stage */}
                <div
                  ref={inspectorRef}
                  className={s.detailStage}
                  style={{ "--lane-accent": focusedRow.color } as React.CSSProperties}
                >
                  {/* Clean Member Summary Bar */}
                  <div className={s.detailHead}>
                    <div className={s.detailWho}>
                      <div className={s.laneAvatar}>
                        <span>{memberInitial(focusedRow.name)}</span>
                      </div>
                      <div className={s.inspectorTitleBlock}>
                        <div className={s.inspectorTitleRow}>
                          <strong>{focusedRow.name}</strong>
                          <span className={s.inspectorStat}>
                            {fmt(focusedRow.total)} GiB
                            <em>
                              ↑{fmt(focusedRow.up)} · ↓{fmt(focusedRow.down)}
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
                        {pool && (
                          <div className={s.inspectorPoolRow}>
                            <button
                              type="button"
                              className={s.lanePoolGroupBtn}
                              onClick={() => setListView("groups")}
                              title="点击维护外部机场分组与授权"
                            >
                              <FolderKanban size={11} />
                              <span>{pool.groupName}</span>
                            </button>
                            {pool.providers.length > 0 ? (
                              pool.providers.map((p) => {
                                const tone = matrixAirportTone(p);
                                return (
                                  <span
                                    key={p}
                                    className={s.lanePoolPill}
                                    title={p}
                                    style={{
                                      background: tone.bg,
                                      borderColor: tone.border,
                                      color: tone.fg,
                                      fontWeight: 600,
                                    }}
                                  >
                                    <i
                                      className="inline-block h-1.5 w-1.5 shrink-0 rounded-full mr-1"
                                      style={{ background: tone.dot }}
                                    />
                                    {p}
                                  </span>
                                );
                              })
                            ) : (
                              <span className={s.lanePoolPill}>未分配机场</span>
                            )}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className={s.deckBarActions}>
                      {client?.history && client.history.length > 0 && (
                        <div
                          className="hidden sm:inline-flex items-center gap-2 rounded-lg border border-border/70 bg-muted/25 px-2.5 py-1 shrink-0"
                          title="近 24 小时逐时流量波形"
                        >
                          <span className="text-[10.5px] font-medium text-muted-foreground whitespace-nowrap">
                            24h 趋势
                          </span>
                          <div className="w-20">
                            <MemberSparkline
                              history={client.history}
                              nowSec={refNowSec}
                              color={focusedRow.color}
                              uid={focusedRow.id}
                            />
                          </div>
                        </div>
                      )}
                      {client?.receipts && client.receipts.length > 0 && (
                        <button
                          type="button"
                          className={s.deckUtilBtn}
                          aria-pressed={activeTab === "receipts"}
                          onClick={() =>
                            setDrawerFocus((prev) => ({
                              ...prev,
                              [focusedRow.id]:
                                activeTab === "receipts" ? defaultTab : "receipts",
                            }))
                          }
                        >
                          <Radio size={12} />
                          节点连通探测 ({client.receipts.length})
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Single-Row Terminal Switcher */}
                  {totalTerms > 0 && (
                    <div className={s.deckBar}>
                      <div
                        className={s.deckTabs}
                        role="tablist"
                        aria-label={`${focusedRow.name} 终端切换`}
                      >
                        {devices.map((d) => {
                          const fresh = live
                            ? live.time - d.received <= DESKTOP_FRESH_SECS
                            : false;
                          const score = d.scores?.[d.node]?.combined;
                          const lat = d.warm || d.delay || 0;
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
                              onClick={() => {
                                setDrawerFocus((prev) => ({
                                  ...prev,
                                  [focusedRow.id]: key,
                                }));
                                if (!single && active?.id !== focusedRow.id) {
                                  select(focusedRow.id);
                                }
                                setTrendDeviceId(d.device);
                              }}
                            >
                              <i
                                className={s.dockDot}
                                data-state={fresh ? "online" : "sleep"}
                              />
                              <Laptop size={12.5} />
                              <span className="truncate">
                                {d.displayName || "Mac"}
                              </span>
                              {localAgentDeviceId && d.device === localAgentDeviceId && (
                                <span
                                  style={{
                                    fontSize: 10,
                                    lineHeight: 1,
                                    padding: "2px 5px",
                                    borderRadius: 999,
                                    background: "color-mix(in srgb, var(--primary) 16%, transparent)",
                                    color: "var(--primary)",
                                    fontWeight: 700,
                                    flexShrink: 0,
                                  }}
                                >
                                  本机
                                </span>
                              )}
                              {fresh && score != null ? (
                                <em>{score.toFixed(1)}</em>
                              ) : fresh && lat > 0 ? (
                                <small>{lat}ms</small>
                              ) : !fresh ? (
                                <small>休眠</small>
                              ) : null}
                              {d.traffic &&
                                d.traffic.todayUp + d.traffic.todayDown > 0 && (
                                  <small
                                    title={`本机今日流量 ↑${fmtBytes(d.traffic.todayUp)} ↓${fmtBytes(d.traffic.todayDown)} · 累计 ${fmtBytes(d.traffic.totalUp + d.traffic.totalDown)}`}
                                  >
                                    {fmtBytes(
                                      d.traffic.todayUp + d.traffic.todayDown,
                                    )}
                                  </small>
                                )}
                            </button>
                          );
                        })}
                        {rowMobiles.map((m) => {
                          const key = `m:${m.id}`;
                          return (
                            <button
                              key={key}
                              type="button"
                              role="tab"
                              aria-selected={activeTab === key}
                              className={s.deckTab}
                              data-kind="mobile"
                              data-fresh={m.vpnOnline ? "true" : "false"}
                              onClick={() => {
                                setDrawerFocus((prev) => ({
                                  ...prev,
                                  [focusedRow.id]: key,
                                }));
                                setExpandedPhoneId(m.id);
                              }}
                            >
                              <i
                                className={s.dockDot}
                                data-state={m.vpnOnline ? "online" : "sleep"}
                              />
                              <Smartphone size={12.5} />
                              <span className="truncate">{m.label}</span>
                              <small>
                                {m.vpnOnline ? "VPN 在线" : "离线"}
                              </small>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* Focused Terminal Control Workspace */}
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
                            name={focusedRow.name}
                            network={live.network}
                            time={live.time}
                          />
                        )}
                        <div className={s.drawerPhoneEmpty}>
                          <span>
                            {(() => {
                              const sv = live?.subscriptionVisits?.[String(focusedRow.id)];
                              if (sv) {
                                const ago = formatVisitAgo(sv.visited, live?.time);
                                return `${focusedRow.name} 当前通过第三方客户端（${formatSubClient(sv.client)}${ago ? ` · ${ago}拉取订阅` : ""}）接入，暂未安装灵域客户端或绑定手机（固定落地 ${client?.landing ?? SR_TARGET_IP}）。如需自动择快、异地组网或远程控制，可前往「订阅与接入」安装灵域。`;
                              }
                              return `${focusedRow.name} 暂未接入电脑 Agent 或手机凭证（固定落地 ${client?.landing ?? SR_TARGET_IP}）。导入订阅即可直接使用，或前往「订阅与接入」绑定电脑 / 手机。`;
                            })()}
                          </span>
                          <div className={s.deckEmptyActions}>
                            <Link to="/subscription" className={s.drawerMiniAddBtn}>
                              <Plus size={12} />
                              前往订阅与接入
                            </Link>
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
            data-single={
              !profile.data?.is_admin && totalDesktopCount === 0
                ? "true"
                : undefined
            }
          >
            <div className={s.analyticsPrimary}>
              <Trends
                data={live}
                id={active?.id ?? (single ? rows[0]?.id : undefined)}
                name={active?.name ?? (single ? rows[0].name : "全部订阅")}
                deviceId={trendDeviceId}
                devices={
                  active
                    ? live.clients[active.id]?.devices ?? []
                    : single && rows[0]
                      ? live.clients[rows[0].id]?.devices ?? []
                      : []
                }
                mobiles={
                  active
                    ? (mobilesByFid.get(active.id) ?? []).map((m) => ({
                        id: m.id,
                        label: m.label || "手机",
                        vpnOnline: m.vpnOnline,
                        xuiUp: m.xuiUp,
                        xuiDown: m.xuiDown,
                      }))
                    : single && rows[0]
                      ? (mobilesByFid.get(rows[0].id) ?? []).map((m) => ({
                          id: m.id,
                          label: m.label || "手机",
                          vpnOnline: m.vpnOnline,
                          xuiUp: m.xuiUp,
                          xuiDown: m.xuiDown,
                        }))
                      : []
                }
                onSelectDevice={(did) => {
                  setTrendDeviceId(did);
                  if (did) {
                    const targetFid = active?.id ?? (single ? rows[0]?.id : undefined);
                    if (targetFid != null) {
                      setExpandedRow(targetFid);
                      setDrawerFocus((prev) => ({
                        ...prev,
                        [targetFid]: `d:${did}`,
                      }));
                    }
                  }
                }}
                onResetAll={
                  !single && active
                    ? () => {
                        select(null);
                        setTrendDeviceId(null);
                      }
                    : undefined
                }
              />
            </div>
            {(profile.data?.is_admin || totalDesktopCount > 0) && (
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
