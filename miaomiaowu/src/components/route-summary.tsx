import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  AlertTriangle,
  Ban,
  Check,
  ChevronDown,
  Copy,
  Globe,
  Laptop,
  LayoutGrid,
  List,
  Monitor,
  Network,
  Pencil,
  RotateCcw,
  ScanLine,
  Search,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Trash2,
  User,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { Device } from "./route-controls";
import type { Status } from "./monitor";
import {
  ReportModelDialog,
  describeMobileDevice,
  describeMobileIP,
  mobileDeviceURL,
  needsModelReport,
  useMobileDeviceActions,
  useMobileDevices,
  type MobileDeviceRecord,
} from "./mobile-devices-panel";
import s from "./route-view.module.css";
import { SR_TARGET_IP, SR_CN_ENTRY_ORIGIN } from "@/lib/smartrealm-config";

function normalizeNode(name: string) {
  return name.replace(/\s*→\s*SmartRealm$/i, "").trim();
}
function pretty(name: string) {
  return normalizeNode(name).replace(/^(WgetCloud|JMS)-/, "$1 · ");
}
function cleanHost(h?: string) {
  return (h ?? "").replace(/\.local$/i, "").trim();
}
function prettyOs(os?: string, arch?: string) {
  const map: Record<string, string> = {
    darwin: "macOS",
    windows: "Windows",
    linux: "Linux",
  };
  const o = map[(os ?? "").toLowerCase()] || os || "";
  return [o, arch].filter(Boolean).join(" · ");
}
function normalizeVer(v?: string) {
  const s = (v ?? "").trim();
  if (!s) return "";
  return s.startsWith("v") || s.startsWith("V") ? "v" + s.slice(1) : "v" + s;
}
function compareVer(a: string, b: string) {
  const pa = a.replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da > db ? 1 : -1;
  }
  return 0;
}
function isLanOrIpLabel(v?: string) {
  const s = (v ?? "").trim();
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(s);
}
function formatShortGeo(region?: string, isp?: string) {
  const cleanRegion = (region ?? "")
    .split("·")
    .map((x) => x.trim())
    .filter((x) => x && x !== "中国")
    .map((x) => x.replace(/(省|市|自治区|特别行政区)$/, ""))
    .join(" ");
  const cleanIsp = (isp ?? "").split("/")[0].split("·")[0].trim();
  return [cleanRegion, cleanIsp].filter(Boolean).join(" · ");
}
function devicePrimaryName(d: Device) {
  const computer = cleanHost(d.access?.computer);
  const rawLabel = (d.label ?? "").trim();
  const safeLabel =
    rawLabel && (!isLanOrIpLabel(rawLabel) || !computer) ? rawLabel : "";
  const safeHost = cleanHost(d.hostname);
  return (
    d.alias ||
    safeLabel ||
    (computer && !isLanOrIpLabel(computer) ? computer : "") ||
    (d.displayName && d.displayName !== "未命名设备" ? d.displayName : "") ||
    (safeHost && !isLanOrIpLabel(safeHost) ? safeHost : "") ||
    rawLabel ||
    "未命名设备"
  );
}
function deviceModelBadge(d: Device, primary: string) {
  const model = (d.model || d.access?.model || "").trim();
  if (model && model !== primary) return model;
  const host = cleanHost(d.hostname || d.access?.computer);
  if (host && host !== primary) return host;
  const osStr = prettyOs(d.os, d.arch);
  return osStr || "客户端";
}
export function DeviceSummary({
  d,
  stale,
  flashKey = 0,
}: {
  d: Device;
  stale: boolean;
  flashKey?: number;
}) {
  const entries = Object.entries(d.scores ?? {})
    .filter(([, x]) => x.combined != null)
    .sort(([a, x], [b, y]) => y.combined! - x.combined! || a.localeCompare(b));
  const current = d.scores?.[d.node];
  const score = current?.combined;
  const rank = entries.findIndex(([n]) => n === d.node) + 1;
  const next = entries[rank === 1 ? 1 : 0];
  const gap =
    score != null && next
      ? Math.abs(score - next[1].combined!).toFixed(2)
      : null;
  const exit = d.ip === SR_TARGET_IP;
  const mode =
    d.strategy === "scored"
      ? "评分择优"
      : d.fixed
        ? "手动锁定"
        : "原生自动择优";
  return (
    <div className={s.hero}>
      <div className={s.dial}>
        <svg viewBox="0 0 120 120" aria-hidden="true">
          <circle
            cx={60}
            cy={60}
            r={53}
            fill="none"
            stroke="currentColor"
            opacity=".17"
            strokeWidth={7}
          />
          <circle
            cx={60}
            cy={60}
            r={53}
            fill="none"
            stroke="currentColor"
            strokeWidth={7}
            strokeLinecap="round"
            pathLength={100}
            strokeDasharray={score ? score + " 100" : "0 100"}
            transform="rotate(-90 60 60)"
          />
          <circle
            cx={60}
            cy={60}
            r={44}
            fill="none"
            stroke="currentColor"
            opacity=".4"
            pathLength={100}
            strokeDasharray=".42 2.08"
            strokeWidth={3}
          />
        </svg>
        <b>{score?.toFixed(2) ?? "—"}</b>
        <span>综合分</span>
      </div>
      <div className={s.identity}>
        <div className={s.status}>
          <b data-dim={stale}>{stale ? "上次上报" : mode}</b>
          {devicePrimaryName(d)}
          {d.access?.source && (
            <span className={s.stackDevGeo}>
              <Globe size={11} />
              <span>{d.access.source}</span>
              {formatShortGeo(d.access.region, d.access.isp) && (
                <em>{formatShortGeo(d.access.region, d.access.isp)}</em>
              )}
            </span>
          )}
        </div>
        <strong>{pretty(d.node)}</strong>
        <div>
          {rank
            ? "本机第 " + rank + " / " + entries.length + " 名"
            : current?.reason || "等待评分"}
          {gap &&
            " · " +
              (Number(gap) === 0
                ? "并列第一"
                : rank === 1
                  ? "领先第二名 " + gap + " 分"
                  : "距第一名 " + gap + " 分")}
        </div>
      </div>
      <div
        key={flashKey}
        className={s.metrics}
        data-flash={flashKey > 0 ? "true" : undefined}
      >
        <div>
          首次连接
          <strong>
            {d.cold || "—"} <small>ms</small>
          </strong>
        </div>
        <div>
          复用连接
          <strong>
            {d.warm || "—"} <small>ms</small>
          </strong>
        </div>
        {typeof d.lossPct === "number" && (
          <div>
            实时丢包
            <strong
              style={{
                color:
                  d.lossPct === 0
                    ? "var(--ok, #10b981)"
                    : d.lossPct < 20
                      ? "var(--warn, #f59e0b)"
                      : "var(--bad, #ef4444)",
              }}
            >
              {d.lossPct}
              <small>%</small>
            </strong>
          </div>
        )}
        {typeof d.jitterMs === "number" && (
          <div>
            抖动
            <strong>
              {d.jitterMs} <small>ms</small>
            </strong>
          </div>
        )}
        {typeof d.downMbps === "number" && d.downMbps > 0 && (
          <div>
            实测吞吐
            <strong>
              {d.downMbps.toFixed(1)} <small>Mbps</small>
            </strong>
          </div>
        )}
        {d.traffic && (d.traffic.totalUp > 0 || d.traffic.totalDown > 0) && (
          <div
            title={`今日 ↑${fmtBytesShort(d.traffic.todayUp)} ↓${fmtBytesShort(d.traffic.todayDown)} · 累计 ↑${fmtBytesShort(d.traffic.totalUp)} ↓${fmtBytesShort(d.traffic.totalDown)}`}
          >
            本机流量
            <strong>
              {fmtBytesShort(d.traffic.todayUp + d.traffic.todayDown)}{" "}
              <small>今日</small>
            </strong>
          </div>
        )}
        <span data-alert={!exit}>
          {exit ? <ShieldCheck size={15} /> : <ShieldAlert size={15} />}
          {stale ? "上次出口" : exit ? "实测出口" : "出口异常"} {d.ip}
        </span>
      </div>
    </div>
  );
}

const fmtBytesShort = (b: number) => {
  if (!b || b <= 0) return "0 B";
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} K`;
  if (b < 1024 * 1024 * 1024) return `${(b / 1024 / 1024).toFixed(1)} M`;
  return `${(b / 1024 / 1024 / 1024).toFixed(2)} G`;
};

export function fleetRows(devices: Device[], now: number) {
  const groups = new Map<
    string,
    { name: string; users: number; devices: Device[]; scores: number[] }
  >();
  function group(rawName: string) {
    const name = normalizeNode(rawName);
    const row = groups.get(name) ?? { name, users: 0, devices: [], scores: [] };
    groups.set(name, row);
    return row;
  }
  const fresh = devices.filter((d) => now - d.received <= 130);
  let voters = 0;
  for (const device of fresh) {
    const g = group(device.node);
    g.users++;
    g.devices.push(device);
    if (device.ip !== SR_TARGET_IP) continue;
    let participated = false;
    for (const [name, v] of Object.entries(device.scores ?? {})) {
      if (v.reason || v.combined == null || now - v.last > 180) continue;
      group(name).scores.push(v.combined);
      participated = true;
    }
    if (participated) voters++;
  }
  const rows = [...groups.values()].map(({ name, users, devices: devs, scores }) => ({
    name,
    users,
    devices: devs,
    count: scores.length,
    mean: scores.length
      ? scores.reduce((a, b) => a + b, 0) / scores.length
      : null,
  }));
  rows.sort(
    (a, b) =>
      (b.mean ?? -1) - (a.mean ?? -1) ||
      b.count - a.count ||
      a.name.localeCompare(b.name),
  );
  return { rows, voters, total: fresh.length };
}

export function FleetSummary({
  live,
  layout = "full",
}: {
  live: Status;
  layout?: "full" | "scoresOnly" | "rosterOnly";
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [all, setAll] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [aliasInput, setAliasInput] = useState("");
  const [savingAlias, setSavingAlias] = useState(false);
  const [blockingNode, setBlockingNode] = useState<string | null>(null);
  const [nodeFilter, setNodeFilter] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<
    "all" | "online" | "offline" | "mobile" | "outdated" | "drift"
  >("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [showAllDevs, setShowAllDevs] = useState(false);
  const [editingPhoneId, setEditingPhoneId] = useState<string | null>(null);
  const [phoneAliasDraft, setPhoneAliasDraft] = useState("");
  const [reportingPhoneId, setReportingPhoneId] = useState<string | null>(null);

  const liveExt = live as Status & {
    latestAgentVersion?: string;
    blockedNodes?: string[];
  };
  const isAdmin = Boolean(live.host);
  const mobileScope = isAdmin ? "admin" : "user";
  const blockedNodes = liveExt.blockedNodes ?? [];
  const nowSec = Math.max(live.time, Date.now() / 1000);

  const mobileQuery = useMobileDevices(
    true,
    mobileScope,
    reportingPhoneId !== null,
  );
  const mobileActions = useMobileDeviceActions(mobileScope);
  const mobileList: MobileDeviceRecord[] = mobileQuery.isError
    ? []
    : (mobileQuery.data ?? []).filter((d) => d.status !== "pending");

  const allClientDevices = useMemo(
    () => Object.values(live.clients).flatMap((c) => c.devices ?? []),
    [live.clients],
  );

  const { rows, voters, total } = fleetRows(allClientDevices, nowSec);
  const latestAgentVer = normalizeVer(liveExt.latestAgentVersion);
  const used = rows.filter((r) => r.users).sort((a, b) => b.users - a.users);
  const scored = rows.filter((r) => r.mean != null);

  const [viewMode, setViewMode] = useState<"grid" | "table">(() =>
    allClientDevices.length + mobileList.length > 9 ? "table" : "grid",
  );

  const nodeColorMap = useMemo(() => {
    const m = new Map<string, string>();
    used.forEach((r, idx) => m.set(r.name, `var(--h${idx % 5})`));
    return m;
  }, [used]);

  type RosterItem =
    | {
        kind: "desktop";
        online: boolean;
        dev: Device;
        relay: string;
        color: string;
        label: string;
        tag: string;
        ver: string;
        isLegacy: boolean;
        outdated: boolean;
        drift: boolean;
        geoShort: string;
        exitOk: boolean;
      }
    | {
        kind: "mobile";
        online: boolean;
        mobile: MobileDeviceRecord;
        label: string;
        desc: string;
        ipText: string;
        missingModel: boolean;
      };

  const flatRoster = useMemo<RosterItem[]>(() => {
    const list: RosterItem[] = [];
    const seen = new Set<string>();

    // 1. Online desktop Agents (grouped by relay order)
    for (const r of used) {
      const color = nodeColorMap.get(r.name) || "var(--h0)";
      for (const dev of r.devices) {
        seen.add(dev.device);
        const label = devicePrimaryName(dev);
        const tag = deviceModelBadge(dev, label);
        const ver = normalizeVer(dev.access?.agentVersion || dev.agentVersion);
        const isLegacy = dev.source === "static";
        const outdated = Boolean(
          !isLegacy &&
            latestAgentVer &&
            (!ver || compareVer(ver, latestAgentVer) < 0),
        );
        const drift = Boolean(dev.subDrift?.stale);
        const geoShort = formatShortGeo(dev.access?.region, dev.access?.isp);
        const exitOk = dev.ip === SR_TARGET_IP;
        list.push({
          kind: "desktop",
          online: true,
          dev,
          relay: r.name,
          color,
          label,
          tag,
          ver,
          isLegacy,
          outdated,
          drift,
          geoShort,
          exitOk,
        });
      }
    }

    // 2. Offline / sleeping desktop Agents
    const offlineDevs = allClientDevices
      .filter((dev) => !seen.has(dev.device))
      .sort((a, b) => (b.received || 0) - (a.received || 0));
    for (const dev of offlineDevs) {
      const label = devicePrimaryName(dev);
      const tag = deviceModelBadge(dev, label);
      const ver = normalizeVer(dev.access?.agentVersion || dev.agentVersion);
      const isLegacy = dev.source === "static";
      const outdated = Boolean(
        !isLegacy &&
          latestAgentVer &&
          (!ver || compareVer(ver, latestAgentVer) < 0),
      );
      const drift = Boolean(dev.subDrift?.stale);
      const geoShort = formatShortGeo(dev.access?.region, dev.access?.isp);
      const relay = dev.node ? normalizeNode(dev.node) : "";
      list.push({
        kind: "desktop",
        online: false,
        dev,
        relay,
        color: "#94a3b8",
        label,
        tag,
        ver,
        isLegacy,
        outdated,
        drift,
        geoShort,
        exitOk: dev.ip === SR_TARGET_IP,
      });
    }

    // 3. Mobile devices (Android / iOS)
    const sortedMobiles = [...mobileList].sort((a, b) => {
      if (Boolean(a.vpnOnline) !== Boolean(b.vpnOnline)) {
        return a.vpnOnline ? -1 : 1;
      }
      return (
        (b.lastVpnPing || b.lastSeen || b.enrolledAt || 0) -
        (a.lastVpnPing || a.lastSeen || a.enrolledAt || 0)
      );
    });
    for (const m of sortedMobiles) {
      const vpnOn = Boolean(m.vpnOnline);
      const recent =
        vpnOn ||
        (m.status === "active" && m.lastSeen > 0 && nowSec - m.lastSeen < 86400);
      list.push({
        kind: "mobile",
        online: recent,
        mobile: m,
        label: m.label || "待扫码手机",
        desc:
          m.status === "pending"
            ? "等待扫码登记"
            : describeMobileDevice(m) || "已登记手机",
        ipText: describeMobileIP(m),
        missingModel: needsModelReport(m),
      });
    }

    return list;
  }, [used, nodeColorMap, latestAgentVer, allClientDevices, mobileList, nowSec]);

  const onlineDesktopCount = flatRoster.filter(
    (x) => x.kind === "desktop" && x.online,
  ).length;
  const offlineDesktopCount = flatRoster.filter(
    (x) => x.kind === "desktop" && !x.online,
  ).length;
  const mobileCount = flatRoster.filter((x) => x.kind === "mobile").length;
  const outdatedCount = flatRoster.filter(
    (x) => x.kind === "desktop" && x.outdated,
  ).length;
  const driftCount = flatRoster.filter(
    (x) => x.kind === "desktop" && x.drift,
  ).length;

  const filteredRoster = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return flatRoster.filter((item) => {
      if (nodeFilter) {
        if (item.kind !== "desktop" || item.relay !== nodeFilter) return false;
      }
      if (statusFilter === "online" && !(item.kind === "desktop" && item.online))
        return false;
      if (
        statusFilter === "offline" &&
        !(item.kind === "desktop" && !item.online)
      )
        return false;
      if (statusFilter === "mobile" && item.kind !== "mobile") return false;
      if (statusFilter === "outdated" && !(item.kind === "desktop" && item.outdated))
        return false;
      if (statusFilter === "drift" && !(item.kind === "desktop" && item.drift))
        return false;
      if (!q) return true;
      if (item.kind === "mobile") {
        const m = item.mobile;
        const hay = [
          item.label,
          item.desc,
          m.owner,
          m.client,
          m.platform,
          m.model,
          m.lastIp,
          item.ipText,
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        return hay.includes(q);
      }
      const hay = [
        item.label,
        item.tag,
        item.dev.access?.osUser,
        item.dev.osUser,
        item.dev.access?.source,
        item.geoShort,
        pretty(item.relay),
        item.ver,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [flatRoster, nodeFilter, statusFilter, searchQuery]);

  const visibleRoster = showAllDevs
    ? filteredRoster
    : filteredRoster.slice(0, 12);

  const fmtHm = (ts?: number) =>
    ts
      ? new Date(ts * 1000).toLocaleTimeString("zh-CN", {
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        })
      : "—";
  const fmtMonthHm = (ts?: number) =>
    ts
      ? new Date(ts * 1000).toLocaleString("zh-CN", {
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        })
      : "尚未拉取";

  const copyPhoneLink = async (m: MobileDeviceRecord) => {
    if (!m.token) return;
    try {
      await navigator.clipboard.writeText(
        `${mobileDeviceURL(m.token)}#${encodeURIComponent(m.owner || "SmartRealm")}`,
      );
      toast.success(`已复制「${m.label || "手机"}」的专属订阅链接`);
    } catch {
      toast.error("复制失败，请手动复制");
    }
  };

  async function toggleGlobalBlock(nodeName: string, shouldBlock: boolean) {
    const clean = normalizeNode(nodeName);
    setBlockingNode(clean);
    try {
      const next = shouldBlock
        ? Array.from(new Set([...blockedNodes, clean]))
        : blockedNodes.filter((n) => n !== clean);
      await api.post("/api/smartrealm/overview", {
        action: "set_blocked_nodes",
        nodes: next,
      });
      toast.success(
        shouldBlock
          ? `已全局屏蔽 ${pretty(clean)}（客户端刷新订阅后自动摘除）`
          : `已恢复全局节点 ${pretty(clean)}`,
      );
      await qc.invalidateQueries({ queryKey: ["sr-overview"] });
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || "操作全局节点屏蔽失败");
    } finally {
      setBlockingNode(null);
    }
  }

  async function triggerOrCopyDeviceUpgrade(dev: Device, label: string) {
    const curVer = normalizeVer(dev.access?.agentVersion || dev.agentVersion);
    const canRemoteHot = Boolean(
      latestAgentVer && curVer && compareVer(curVer, "v0.3.9") >= 0,
    );
    const hasAutoHot = Boolean(
      latestAgentVer && curVer && compareVer(curVer, "v0.3.6") >= 0,
    );
    if (canRemoteHot) {
      try {
        await api.post("/api/smartrealm/overview", {
          action: "upgrade",
          device: dev.device,
        });
        toast.success(
          `已向 ${label} 下发离线验签热更新指令（目标 ${latestAgentVer}），约 3–5 秒自动完成`,
        );
        setTimeout(() => {
          void qc.invalidateQueries({ queryKey: ["sr-overview"] });
        }, 5000);
        return;
      } catch (e: any) {
        toast.error(
          e?.response?.data?.detail ||
            `向 ${label} 下发远程热更失败，可稍后重试`,
        );
        return;
      }
    }
    if (hasAutoHot) {
      toast.info(
        `${label} (${curVer}) 可更新至 ${latestAgentVer}，请在对应设备的「灵域」客户端内点击左上角版本号完成升级`,
      );
      return;
    }
    const origin =
      SR_CN_ENTRY_ORIGIN ||
      (typeof window !== "undefined" && window.location.origin
        ? window.location.origin
        : "");
    const isWin = (dev.os ?? "").toLowerCase() === "windows";
    const cmd = isWin
      ? `$env:SR_SERVER="${origin}"; irm ${origin}/agent/upgrade.ps1 | iex`
      : `curl -fsSL ${origin}/agent/upgrade.sh | bash -s -- --server ${origin}`;
    try {
      await navigator.clipboard.writeText(cmd);
      toast.success(
        `${label} 当前版本需最后一次终端升级，已复制离线验签升级命令`,
      );
    } catch {
      toast.error("复制失败，请手动复制");
    }
  }

  async function sendRemoteDeviceAction(
    dev: Device,
    label: string,
    action: "migrateCore" | "startRemote" | "stopRemote",
  ) {
    const verb =
      action === "migrateCore"
        ? "一键迁移内置内核"
        : action === "startRemote"
          ? "开启远程协助"
          : "关闭远程协助";
    try {
      await api.post("/api/smartrealm/overview", {
        action,
        device: dev.device,
      });
      toast.success(
        action === "migrateCore"
          ? `已向 ${label} 下发「${verb}」指令，约 15 秒完成无感切换`
          : `已向 ${label} 下发「${verb}」指令，稍后自动刷新状态`,
      );
      setTimeout(() => {
        void qc.invalidateQueries({ queryKey: ["sr-overview"] });
      }, action === "migrateCore" ? 6000 : 2500);
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || `下发「${verb}」失败，请稍后重试`);
    }
  }

  async function saveAlias(deviceId: string) {
    setSavingAlias(true);
    try {
      await api.post("/api/smartrealm/overview", {
        action: "alias",
        device: deviceId,
        alias: aliasInput.trim(),
      });
      toast.success(aliasInput.trim() ? "已更新设备备注" : "已恢复默认设备名");
      setEditingId(null);
      await qc.invalidateQueries({ queryKey: ["sr-overview"] });
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || e?.message || "保存备注失败");
    } finally {
      setSavingAlias(false);
    }
  }

  const showScores = layout === "full" || layout === "scoresOnly";
  const showRoster = layout === "full" || layout === "rosterOnly";
  const Wrapper = layout === "rosterOnly" ? "div" : "section";

  return (
    <Wrapper
      className={layout === "rosterOnly" ? s.rosterEmbedded : s.fleet}
      data-mode={layout}
    >
      {showScores && (
        <div className={s.fleetHead}>
          <h2>
            <Network size={18} />
            {isAdmin ? "全局节点评分" : "可用节点评分"}
          </h2>
          <span>
            {voters < 2
              ? voters
                ? "仅 1 台设备参评"
                : "暂无参评设备"
              : voters + " 台设备等权平均"}
          </span>
        </div>
      )}
      {total || flatRoster.length > 0 ? (
        <>
          {showScores && total > 0 && (
          <div className={s.columns} data-compact={layout === "scoresOnly" ? "true" : undefined}>
            <div className={s.usage}>
              <div className={s.usageHeadRow}>
                <span>
                  {layout === "scoresOnly"
                    ? "当前在用分布"
                    : "当前使用分布（点击节点联动筛选）"}
                </span>
                <p>
                  <b>{total}</b> 台上报 <i /> <b>{used.length}</b> 个中转
                </p>
              </div>
              <div className={s.band}>
                {used.map((r, i) => (
                  <span
                    key={r.name}
                    style={{
                      flex: r.users,
                      background: "var(--h" + (i % 5) + ")",
                    }}
                  />
                ))}
              </div>
              <div className={s.distList}>
                {used.map((r, i) => {
                  const pct = Math.round((r.users / Math.max(1, total)) * 100);
                  const active = nodeFilter === r.name;
                  return (
                    <button
                      key={r.name}
                      type="button"
                      className={s.distRow}
                      data-active={active ? "true" : "false"}
                      onClick={() =>
                        setNodeFilter((cur) => (cur === r.name ? null : r.name))
                      }
                      title={
                        active
                          ? "点击取消节点筛选"
                          : `仅查看使用 ${pretty(r.name)} 的 ${r.users} 台设备`
                      }
                    >
                      <i style={{ background: "var(--h" + (i % 5) + ")" }} />
                      <span>{pretty(r.name)}</span>
                      <b>{r.users} 台</b>
                      <em>{pct}%</em>
                    </button>
                  );
                })}
              </div>
            </div>
            <div className={s.board}>
              {blockedNodes.length > 0 && (
                <div
                  style={{
                    marginBottom: 10,
                    padding: "8px 10px",
                    borderRadius: 10,
                    background: "rgba(245, 158, 11, 0.08)",
                    border: "1px solid rgba(245, 158, 11, 0.25)",
                    fontSize: 12,
                    display: "flex",
                    flexWrap: "wrap",
                    alignItems: "center",
                    gap: 6,
                  }}
                >
                  <Ban size={13} style={{ color: "#d97706" }} />
                  <span style={{ color: "var(--muted-foreground)" }}>
                    全局已屏蔽：
                  </span>
                  {blockedNodes.map((bn) => (
                    <span
                      key={bn}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                        padding: "2px 8px",
                        borderRadius: 999,
                        background: "var(--background)",
                        border: "1px solid var(--border)",
                        fontWeight: 500,
                      }}
                    >
                      {pretty(bn)}
                      {isAdmin && (
                        <button
                          type="button"
                          disabled={blockingNode === bn}
                          onClick={() => void toggleGlobalBlock(bn, false)}
                          title={`恢复 ${pretty(bn)}`}
                          style={{
                            border: "none",
                            background: "transparent",
                            cursor: "pointer",
                            color: "var(--primary)",
                            display: "inline-flex",
                            alignItems: "center",
                            padding: 0,
                          }}
                        >
                          <RotateCcw size={11} />
                        </button>
                      )}
                    </span>
                  ))}
                </div>
              )}
              <div className={s.grid} data-compact={layout === "scoresOnly" ? "true" : undefined}>
                <span>节点</span>
                <span>在用</span>
                <span>参评</span>
                <span>综合分</span>
              </div>
              {(all ? scored : scored.slice(0, 5)).map((r, i) => {
                const cleanN = normalizeNode(r.name);
                const isBlocked = blockedNodes.includes(cleanN);
                return (
                  <div
                    key={r.name}
                    className={s.grid}
                    data-compact={layout === "scoresOnly" ? "true" : undefined}
                    data-rank={i === 0 ? "top" : undefined}
                  >
                    <span title={r.name}>
                      <em>{String(i + 1).padStart(2, "0")}</em>
                      {pretty(r.name)}
                    </span>
                    <span>{r.users} 台</span>
                    <span>{r.count} 台</span>
                    <span className={s.scoreActCell}>
                      <b>{r.mean!.toFixed(2)}</b>
                      {isAdmin && (
                        <button
                          type="button"
                          className={s.scoreBlockBtn}
                          data-blocked={isBlocked ? "true" : undefined}
                          disabled={blockingNode === cleanN}
                          onClick={() =>
                            void toggleGlobalBlock(cleanN, !isBlocked)
                          }
                          title={
                            isBlocked
                              ? `恢复全局节点 ${pretty(cleanN)}`
                              : `全员订阅临时屏蔽 ${pretty(cleanN)}`
                          }
                        >
                          {isBlocked ? "恢复" : "屏蔽"}
                        </button>
                      )}
                    </span>
                  </div>
                );
              })}
              {!scored.length && <p>等待完整链路探测</p>}
              {scored.length > 5 && (
                <button
                  className={s.more}
                  aria-expanded={all}
                  onClick={() => setAll(!all)}
                >
                  {all ? "收起" : "查看全部 " + scored.length + " 个节点"}
                  <ChevronDown size={14} />
                </button>
              )}
            </div>
          </div>
          )}

          {/* Lower Full-Width Unified Terminal Matrix (Online Desktops + Offline Desktops + Mobile Phones) */}
          {showRoster && (
          <div className={s.rosterSection} data-embedded={layout === "rosterOnly" ? "true" : undefined}>
            <div className={s.rosterToolbar}>
              <div className={s.rosterTitleGroup}>
                <span className={s.rosterTitle}>
                  <Laptop size={15} />
                  全部终端明细
                  <em className={s.rosterCountNum}>
                    {filteredRoster.length}
                    {filteredRoster.length !== flatRoster.length
                      ? ` / ${flatRoster.length}`
                      : ""}
                  </em>
                </span>
                <div className={s.rosterSegGroup} role="group" aria-label="按终端状态筛选">
                  <button
                    type="button"
                    data-active={
                      statusFilter === "all" && !nodeFilter ? "true" : "false"
                    }
                    onClick={() => {
                      setStatusFilter("all");
                      setNodeFilter(null);
                    }}
                  >
                    全部 <b>{flatRoster.length}</b>
                  </button>
                  <button
                    type="button"
                    data-active={statusFilter === "online" ? "true" : "false"}
                    onClick={() =>
                      setStatusFilter((v) => (v === "online" ? "all" : "online"))
                    }
                  >
                    在线电脑 <b>{onlineDesktopCount}</b>
                  </button>
                  {offlineDesktopCount > 0 && (
                    <button
                      type="button"
                      data-active={statusFilter === "offline" ? "true" : "false"}
                      onClick={() =>
                        setStatusFilter((v) =>
                          v === "offline" ? "all" : "offline",
                        )
                      }
                    >
                      离线 <b>{offlineDesktopCount}</b>
                    </button>
                  )}
                  {mobileCount > 0 && (
                    <button
                      type="button"
                      data-active={statusFilter === "mobile" ? "true" : "false"}
                      onClick={() => {
                        setNodeFilter(null);
                        setStatusFilter((v) =>
                          v === "mobile" ? "all" : "mobile",
                        );
                      }}
                    >
                      手机 <b>{mobileCount}</b>
                    </button>
                  )}
                </div>
                {(outdatedCount > 0 || driftCount > 0 || nodeFilter) && (
                  <div className={s.rosterFilterPills}>
                    {outdatedCount > 0 && (
                      <button
                        type="button"
                        className={s.rosterPill}
                        data-tone="warn"
                        data-active={
                          statusFilter === "outdated" ? "true" : "false"
                        }
                        onClick={() =>
                          setStatusFilter((v) =>
                            v === "outdated" ? "all" : "outdated",
                          )
                        }
                      >
                        可更新 {outdatedCount}
                      </button>
                    )}
                    {driftCount > 0 && (
                      <button
                        type="button"
                        className={s.rosterPill}
                        data-tone="warn"
                        data-active={
                          statusFilter === "drift" ? "true" : "false"
                        }
                        onClick={() =>
                          setStatusFilter((v) =>
                            v === "drift" ? "all" : "drift",
                          )
                        }
                      >
                        待刷新 {driftCount}
                      </button>
                    )}
                    {nodeFilter && (
                      <button
                        type="button"
                        className={s.rosterPill}
                        data-active="true"
                        onClick={() => setNodeFilter(null)}
                      >
                        节点：{pretty(nodeFilter)}
                        <X size={11} />
                      </button>
                    )}
                  </div>
                )}
              </div>

              <div className={s.rosterControls}>
                <div className={s.rosterSearch}>
                  <Search size={13} />
                  <input
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="搜索电脑 / 手机 / 用户 / 地区 / IP…"
                    aria-label="搜索全部终端"
                  />
                </div>
                <div className={s.viewToggle} role="group" aria-label="视图切换">
                  <button
                    type="button"
                    data-active={viewMode === "grid" ? "true" : "false"}
                    onClick={() => setViewMode("grid")}
                    title="网格卡片视图"
                  >
                    <LayoutGrid size={12.5} />
                    卡片
                  </button>
                  <button
                    type="button"
                    data-active={viewMode === "table" ? "true" : "false"}
                    onClick={() => setViewMode("table")}
                    title="高密度表格视图（适合多设备）"
                  >
                    <List size={12.5} />
                    表格
                  </button>
                </div>
              </div>
            </div>

            {filteredRoster.length === 0 ? (
              <div className={s.rosterEmpty}>
                没有匹配的终端设备，可清空搜索词或筛选条件。
              </div>
            ) : viewMode === "grid" ? (
              <div className={s.rosterGrid}>
                {visibleRoster.map((item) => {
                  if (item.kind === "mobile") {
                    const { mobile: m, label, desc, ipText, missingModel, online } = item;
                    const isEditingPhone = editingPhoneId === m.id;
                    const prettyClient = m.client
                      ? m.client.toLowerCase() === "v2rayng"
                        ? "v2rayNG"
                        : m.client.toLowerCase() === "flclash"
                          ? "FlClash"
                          : m.client.toLowerCase() === "shadowrocket"
                            ? "Shadowrocket"
                            : m.client
                      : "";
                    const osPart = [
                      m.platform === "ios"
                        ? "iOS"
                        : m.platform === "android"
                          ? "Android"
                          : "",
                      m.osVersion,
                    ]
                      .filter(Boolean)
                      .join(" ");
                    const subCaption =
                      m.status === "pending"
                        ? "等待手机扫码登记机型"
                        : [osPart, prettyClient, m.owner]
                            .filter(Boolean)
                            .join(" · ");
                    return (
                      <div
                        key={`mobile-${m.id}`}
                        className={s.devCard}
                        data-kind="mobile"
                        data-state={
                          m.vpnOnline
                            ? "online"
                            : online
                              ? "active"
                              : m.status === "pending"
                                ? "pending"
                                : "offline"
                        }
                      >
                        {isEditingPhone ? (
                          <form
                            className={s.inlineAliasForm}
                            onSubmit={async (e) => {
                              e.preventDefault();
                              if (
                                await mobileActions.rename(
                                  m.id,
                                  phoneAliasDraft.trim(),
                                )
                              ) {
                                setEditingPhoneId(null);
                              }
                            }}
                          >
                            <input
                              autoFocus
                              maxLength={40}
                              value={phoneAliasDraft}
                              onChange={(e) =>
                                setPhoneAliasDraft(e.target.value)
                              }
                              placeholder="输入手机名称"
                              aria-label="手机名称"
                            />
                            <button
                              type="submit"
                              className={s.inlineAliasOk}
                              title="保存名称"
                            >
                              <Check size={13} />
                            </button>
                            <button
                              type="button"
                              className={s.inlineAliasCancel}
                              onClick={() => setEditingPhoneId(null)}
                              title="取消"
                            >
                              <X size={13} />
                            </button>
                          </form>
                        ) : (
                          <>
                            <div className={s.devCardHead}>
                              <div className={s.devAvatar} data-kind="mobile">
                                <Smartphone size={16} />
                                <i
                                  className={s.devAvatarDot}
                                  data-state={
                                    m.vpnOnline
                                      ? "online"
                                      : online
                                        ? "active"
                                        : m.status === "pending"
                                          ? "pending"
                                          : "offline"
                                  }
                                />
                              </div>
                              <div className={s.devHeadMain}>
                                <div className={s.devTitleLine}>
                                  <strong
                                    className={s.stackDevName}
                                    title={`${label} · ${desc}`}
                                  >
                                    {label}
                                  </strong>
                                  {m.verified && (
                                    <button
                                      type="button"
                                      className={s.devQuietBtn}
                                      title="修改手机名称"
                                      onClick={() => {
                                        setEditingPhoneId(m.id);
                                        setPhoneAliasDraft(m.label);
                                      }}
                                    >
                                      <Pencil size={11} />
                                    </button>
                                  )}
                                </div>
                                <div
                                  className={s.devSubtitle}
                                  title={desc}
                                >
                                  {subCaption || "独立手机凭证"}
                                </div>
                              </div>
                              <div className={s.devTelemetry}>
                                <span
                                  className={s.devStatusPill}
                                  data-tone={
                                    m.vpnOnline
                                      ? "online"
                                      : m.status === "pending"
                                        ? "warn"
                                        : "muted"
                                  }
                                >
                                  {m.status === "pending"
                                    ? "待扫码"
                                    : m.vpnOnline
                                      ? "VPN 在线"
                                      : "离线"}
                                </span>
                                <span className={s.devSubStat}>
                                  拉取 {m.pullCount} 次
                                </span>
                              </div>
                            </div>

                            <div className={s.devRouteBox}>
                              <div className={s.devRouteTop}>
                                <span className={s.devRelayPill}>
                                  <i
                                    style={{
                                      background: m.vpnOnline
                                        ? "#10b981"
                                        : online
                                          ? "#0ea5e9"
                                          : m.status === "pending"
                                            ? "#f59e0b"
                                            : "#94a3b8",
                                    }}
                                  />
                                  <span>
                                    {m.vpnOnline
                                      ? "VPN 实时连接中"
                                      : m.lastVpnPing
                                        ? `上次 VPN ${fmtMonthHm(m.lastVpnPing)}`
                                        : `最近拉取 ${fmtMonthHm(m.lastSeen)}`}
                                  </span>
                                </span>
                                {missingModel && (
                                  <button
                                    type="button"
                                    className={s.devDriftTag}
                                    style={{ cursor: "pointer" }}
                                    onClick={() => setReportingPhoneId(m.id)}
                                    title="点此扫码补全手机机型"
                                  >
                                    <ScanLine size={10} />
                                    补全机型
                                  </button>
                                )}
                              </div>
                              <div className={s.devRouteFoot}>
                                <span
                                  className={s.devGeoInline}
                                  title={ipText || "手机独立通道"}
                                >
                                  <Globe size={11} />
                                  <span>
                                    {ipText || "手机专属订阅通道"}
                                  </span>
                                </span>
                                <span className={s.devFootActions}>
                                  {m.token && (
                                    <button
                                      type="button"
                                      className={s.devIconAct}
                                      title="复制手机专属链接"
                                      onClick={() => void copyPhoneLink(m)}
                                    >
                                      <Copy size={11.5} />
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    className={s.devIconAct}
                                    data-danger="true"
                                    title={m.verified ? "吊销这台手机" : "移除记录"}
                                    onClick={() => void mobileActions.revoke(m)}
                                  >
                                    <Trash2 size={11.5} />
                                  </button>
                                </span>
                              </div>
                            </div>
                          </>
                        )}
                      </div>
                    );
                  }

                  const {
                    dev,
                    online,
                    relay,
                    color,
                    label,
                    tag,
                    ver,
                    isLegacy,
                    outdated,
                    drift,
                    geoShort,
                    exitOk,
                  } = item;
                  const isEditing = editingId === dev.device;
                  const osUser = dev.access?.osUser || dev.osUser;
                  const cleanTag =
                    tag && tag !== "客户端" ? tag : "";
                  const subCaption = [cleanTag, osUser]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <div
                      key={dev.device}
                      className={s.devCard}
                      data-kind="desktop"
                      data-state={online ? "online" : "offline"}
                      style={
                        online && color
                          ? ({ "--dev-accent": color } as React.CSSProperties)
                          : undefined
                      }
                    >
                      {isEditing ? (
                        <form
                          className={s.inlineAliasForm}
                          onSubmit={(e) => {
                            e.preventDefault();
                            void saveAlias(dev.device);
                          }}
                        >
                          <input
                            autoFocus
                            maxLength={32}
                            value={aliasInput}
                            onChange={(e) => setAliasInput(e.target.value)}
                            placeholder="输入设备备注名（如：公司 MacBook）"
                            aria-label="设备备注名"
                          />
                          <button
                            type="submit"
                            className={s.inlineAliasOk}
                            disabled={savingAlias}
                            title="保存备注"
                          >
                            <Check size={13} />
                          </button>
                          <button
                            type="button"
                            className={s.inlineAliasCancel}
                            disabled={savingAlias}
                            onClick={() => setEditingId(null)}
                            title="取消"
                          >
                            <X size={13} />
                          </button>
                        </form>
                      ) : (
                        <>
                          <div className={s.devCardHead}>
                            <div
                              className={s.devAvatar}
                              data-kind="desktop"
                              data-offline={!online ? "true" : undefined}
                            >
                              <Laptop size={16} />
                              <i
                                className={s.devAvatarDot}
                                data-state={
                                  !online
                                    ? "offline"
                                    : !exitOk
                                      ? "warn"
                                      : "online"
                                }
                              />
                            </div>
                            <div className={s.devHeadMain}>
                              <div className={s.devTitleLine}>
                                <strong
                                  className={s.stackDevName}
                                  title={`${label} · 密钥 ID: ${dev.device}`}
                                >
                                  {label}
                                </strong>
                                <button
                                  type="button"
                                  className={s.devQuietBtn}
                                  title="修改设备备注"
                                  aria-label={`修改 ${label} 备注`}
                                  onClick={() => {
                                    setEditingId(dev.device);
                                    setAliasInput(dev.alias ?? label);
                                  }}
                                >
                                  <Pencil size={11} />
                                </button>
                              </div>
                              <div
                                className={s.devSubtitle}
                                title={subCaption || undefined}
                              >
                                {subCaption ||
                                  (online
                                    ? "桌面探针已接入"
                                    : `上次在线 ${fmtMonthHm(dev.received)}`)}
                              </div>
                            </div>

                            <div className={s.devTelemetry}>
                              {online ? (
                                <span
                                  className={s.devLatencyHero}
                                  data-alert={!exitOk ? "true" : undefined}
                                  title={
                                    exitOk
                                      ? `出口校验正常 (${dev.ip})`
                                      : `出口不匹配 (${dev.ip})`
                                  }
                                >
                                  {dev.delay ? (
                                    <>
                                      {dev.delay}
                                      <small>ms</small>
                                    </>
                                  ) : (
                                    "在线"
                                  )}
                                </span>
                              ) : (
                                <span
                                  className={s.devStatusPill}
                                  data-tone="muted"
                                  title={`最后在线：${fmtMonthHm(dev.received)}`}
                                >
                                  离线
                                </span>
                              )}
                              {!online ? (
                                <span className={s.devSubStat}>
                                  {fmtHm(dev.received)}
                                </span>
                              ) : isLegacy ? (
                                <span
                                  className={s.devSubStat}
                                  title="早期静态采集器，请在「+ 设备与接入」迁移"
                                >
                                  早期版
                                </span>
                              ) : outdated ? (
                                <button
                                  type="button"
                                  className={s.devUpdateBtn}
                                  title={`当前 ${ver || "旧版未上报"} · 最新 ${latestAgentVer}（${ver && compareVer(ver, "v0.3.9") >= 0 ? "点击直接页面热更新" : ver && compareVer(ver, "v0.3.6") >= 0 ? "后台静默热更中" : "点击复制升级命令"}）`}
                                  onClick={() =>
                                    void triggerOrCopyDeviceUpgrade(dev, label)
                                  }
                                >
                                  {ver ? `${ver} 更新` : "旧版更新"}
                                </button>
                              ) : ver ? (
                                <span
                                  className={s.devSubStat}
                                  title={`Agent 已为最新版本 ${ver}`}
                                >
                                  {ver}
                                </span>
                              ) : null}
                            </div>
                          </div>

                          <div className={s.devRouteBox}>
                            <div className={s.devRouteTop}>
                              <span
                                className={s.devRelayPill}
                                title={relay || "未上报"}
                              >
                                <i style={{ background: color }} />
                                <span>
                                  {relay
                                    ? (online ? "" : "上次 ") + pretty(relay)
                                    : "休眠待机"}
                                </span>
                              </span>
                              {online && drift && (
                                <span
                                  className={s.devDriftTag}
                                  title={dev.subDrift?.reasons?.join("；")}
                                >
                                  <AlertTriangle size={10} />
                                  订阅待更新
                                </span>
                              )}
                              {online && !exitOk && (
                                <span className={s.devAlertTag}>
                                  出口异常
                                </span>
                              )}
                              {online && dev.access?.engineMode === "builtin" && (
                                <span
                                  className={s.devStatusPill}
                                  data-tone="ok"
                                  title="使用 SmartRealm 内置 Mihomo 内核，无需 v2rayN"
                                >
                                  内置内核
                                </span>
                              )}
                              {online && dev.access?.engineMode === "external" && (
                                <>
                                  <span
                                    className={s.devStatusPill}
                                    data-tone="muted"
                                    title="当前通过外部 v2rayN 代理运行"
                                  >
                                    v2rayN
                                  </span>
                                  {ver && compareVer(ver, "v0.9.1") >= 0 && (
                                    <button
                                      type="button"
                                      className={s.devUpdateBtn}
                                      title="远程静默拉取内置内核并平滑接管 v2rayN"
                                      onClick={() =>
                                        void sendRemoteDeviceAction(
                                          dev,
                                          label,
                                          "migrateCore",
                                        )
                                      }
                                    >
                                      迁移内置
                                    </button>
                                  )}
                                </>
                              )}
                              {dev.access?.meshIp && (
                                <button
                                  type="button"
                                  className={s.devSubStat}
                                  style={{ cursor: "pointer", fontFamily: "ui-monospace, monospace" }}
                                  title={`点击复制专网 IP (${dev.access.meshMode === "builtin" ? "内置组网" : "Tailscale"})`}
                                  onClick={() => {
                                    void navigator.clipboard.writeText(dev.access!.meshIp!);
                                    toast.success(`已复制专网 IP: ${dev.access!.meshIp}`);
                                  }}
                                >
                                  {dev.access.meshIp}
                                </button>
                              )}
                              {online && (
                                <button
                                  type="button"
                                  className={s.devUpdateBtn}
                                  title="一键在手机/浏览器中远程控制该电脑（同账号免密直连）"
                                  onClick={() =>
                                    void navigate({
                                      to: "/remote",
                                      search: { device: dev.device, name: label },
                                    })
                                  }
                                >
                                  <Monitor size={11} style={{ marginRight: 3 }} />
                                  远程桌面
                                </button>
                              )}
                              {online && dev.access?.remoteRunning && (
                                <button
                                  type="button"
                                  className={s.devQuietBtn}
                                  title="关闭目标电脑远程被控服务"
                                  onClick={() =>
                                    void sendRemoteDeviceAction(
                                      dev,
                                      label,
                                      "stopRemote",
                                    )
                                  }
                                >
                                  <X size={11} />
                                </button>
                              )}
                            </div>
                            <div className={s.devRouteFoot}>
                              {dev.access?.source ? (
                                <span
                                  className={s.devGeoInline}
                                  title={`第一出口公网 IP: ${dev.access.source}${dev.access.region ? ` · ${dev.access.region}` : ""}${dev.access.isp ? ` · ${dev.access.isp}` : ""}`}
                                >
                                  <Globe size={11} />
                                  <span>{dev.access.source}</span>
                                  {geoShort && <em>{geoShort}</em>}
                                </span>
                              ) : (
                                <span className={s.devGeoMuted}>
                                  <Globe size={11} />
                                  <span>
                                    {dev.ip
                                      ? `落地出口 ${dev.ip}`
                                      : online
                                        ? "等待入口归属地上报"
                                        : "休眠中 · 无实时入口"}
                                  </span>
                                </span>
                              )}
                            </div>
                          </div>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className={s.rosterTableWrap}>
                <table className={s.rosterTable}>
                  <thead>
                    <tr>
                      <th>设备与硬件</th>
                      <th>用户</th>
                      <th>线路 / 状态</th>
                      <th>入口 IP 与归属地</th>
                      <th>版本 / 类型</th>
                      <th>延迟 / 拉取</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleRoster.map((item) => {
                      if (item.kind === "mobile") {
                        const { mobile: m, label, desc, ipText, missingModel, online } = item;
                        return (
                          <tr key={`mobile-${m.id}`}>
                            <td>
                              <div
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: 6,
                                }}
                              >
                                <Smartphone
                                  size={13}
                                  className={s.stackDevIcon}
                                  style={{
                                    color: online
                                      ? "#059669"
                                      : "var(--muted-foreground)",
                                  }}
                                />
                                <strong className={s.stackDevName}>
                                  {label}
                                </strong>
                                <code
                                  className={s.stackDevId}
                                  title={desc}
                                  style={{ maxWidth: 240 }}
                                >
                                  {m.status === "pending"
                                    ? "等待扫码登记"
                                    : [
                                        [
                                          m.platform === "ios"
                                            ? "iOS"
                                            : m.platform === "android"
                                              ? "Android"
                                              : "",
                                          m.osVersion,
                                        ]
                                          .filter(Boolean)
                                          .join(" "),
                                        m.client,
                                      ]
                                        .filter(Boolean)
                                        .join(" · ") || desc}
                                </code>
                                {missingModel && (
                                  <button
                                    type="button"
                                    className={s.devDriftTag}
                                    style={{ cursor: "pointer" }}
                                    onClick={() => setReportingPhoneId(m.id)}
                                  >
                                    补全机型
                                  </button>
                                )}
                              </div>
                            </td>
                            <td>
                              {m.owner ? (
                                <span className={s.stackDevUser}>
                                  <User size={10.5} />
                                  {m.owner}
                                </span>
                              ) : (
                                "—"
                              )}
                            </td>
                            <td>
                              <span className={s.devRelayPill}>
                                <i
                                  style={{
                                    background: m.vpnOnline
                                      ? "#10b981"
                                      : online
                                        ? "#0ea5e9"
                                        : m.status === "pending"
                                          ? "#f59e0b"
                                          : "#94a3b8",
                                  }}
                                />
                                <span>
                                  {m.status === "pending"
                                    ? "待扫码"
                                    : m.vpnOnline
                                      ? "VPN 在线"
                                      : m.lastVpnPing
                                        ? `上次 ${fmtMonthHm(m.lastVpnPing)}`
                                        : `最近 ${fmtMonthHm(m.lastSeen)}`}
                                </span>
                              </span>
                            </td>
                            <td>
                              {ipText ? (
                                <span className={s.stackDevGeo}>
                                  <Globe size={11} />
                                  <span>{ipText}</span>
                                </span>
                              ) : (
                                "—"
                              )}
                            </td>
                            <td>
                              <span
                                className={s.stackDevVer}
                                data-state={m.vpnOnline || online ? "latest" : "legacy"}
                              >
                                {m.vpnOnline ? "VPN 在线" : "手机"}
                              </span>
                            </td>
                            <td>
                              <span className={s.stackDevMeta}>
                                共 {m.pullCount} 次
                              </span>
                            </td>
                            <td>
                              <div
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: 4,
                                }}
                              >
                                {m.token && (
                                  <button
                                    type="button"
                                    className={s.stackEditBtn}
                                    onClick={() => void copyPhoneLink(m)}
                                  >
                                    <Copy size={11} />
                                    链接
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className={s.stackEditBtn}
                                  onClick={() => void mobileActions.revoke(m)}
                                >
                                  <Trash2 size={11} />
                                  吊销
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      }

                      const {
                        dev,
                        online,
                        relay,
                        color,
                        label,
                        tag,
                        ver,
                        isLegacy,
                        outdated,
                        drift,
                        geoShort,
                        exitOk,
                      } = item;
                      const isEditing = editingId === dev.device;
                      const osUser = dev.access?.osUser || dev.osUser;
                      return (
                        <tr
                          key={dev.device}
                          style={!online ? { opacity: 0.72 } : undefined}
                        >
                          <td>
                            {isEditing ? (
                              <form
                                className={s.inlineAliasForm}
                                onSubmit={(e) => {
                                  e.preventDefault();
                                  void saveAlias(dev.device);
                                }}
                              >
                                <input
                                  autoFocus
                                  maxLength={32}
                                  value={aliasInput}
                                  onChange={(e) =>
                                    setAliasInput(e.target.value)
                                  }
                                />
                                <button
                                  type="submit"
                                  className={s.inlineAliasOk}
                                  disabled={savingAlias}
                                >
                                  <Check size={12} />
                                </button>
                                <button
                                  type="button"
                                  className={s.inlineAliasCancel}
                                  onClick={() => setEditingId(null)}
                                >
                                  <X size={12} />
                                </button>
                              </form>
                            ) : (
                              <div
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: 6,
                                }}
                              >
                                <Laptop size={13} className={s.stackDevIcon} />
                                <strong className={s.stackDevName}>
                                  {label}
                                </strong>
                                <code className={s.stackDevId}>{tag}</code>
                                {online && drift && (
                                  <span
                                    className={s.devDriftTag}
                                    title={dev.subDrift?.reasons?.join("；")}
                                  >
                                    待更新
                                  </span>
                                )}
                              </div>
                            )}
                          </td>
                          <td>
                            {osUser ? (
                              <span className={s.stackDevUser}>
                                <User size={10.5} />
                                {osUser}
                              </span>
                            ) : (
                              "—"
                            )}
                          </td>
                          <td>
                            <span className={s.devRelayPill}>
                              <i style={{ background: color }} />
                              <span>
                                {relay
                                  ? (online ? "" : "离线 · ") + pretty(relay)
                                  : "离线"}
                              </span>
                            </span>
                          </td>
                          <td>
                            {dev.access?.source ? (
                              <span className={s.stackDevGeo}>
                                <Globe size={11} />
                                <span>{dev.access.source}</span>
                                {geoShort && <em>{geoShort}</em>}
                              </span>
                            ) : (
                              "—"
                            )}
                          </td>
                          <td>
                            {!online ? (
                              <span className={s.stackDevVer} data-state="legacy">
                                离线 {ver || ""}
                              </span>
                            ) : isLegacy ? (
                              <span className={s.stackDevVer} data-state="legacy">
                                早期版
                              </span>
                            ) : outdated ? (
                              <button
                                type="button"
                                className={s.stackDevVer}
                                data-state="outdated"
                                onClick={() =>
                                  void triggerOrCopyDeviceUpgrade(dev, label)
                                }
                              >
                                {ver ? `${ver} · 可更新` : "旧版 · 可更新"}
                              </button>
                            ) : ver ? (
                              <span className={s.stackDevVer} data-state="latest">
                                {ver}
                              </span>
                            ) : (
                              "—"
                            )}
                          </td>
                          <td>
                            <span
                              className={s.stackDevMeta}
                              data-alert={online && !exitOk ? "true" : undefined}
                            >
                              {!online
                                ? fmtHm(dev.received)
                                : dev.delay
                                  ? `${dev.delay} ms`
                                  : "在线"}
                              {online && !exitOk ? " · 异常" : ""}
                            </span>
                          </td>
                          <td>
                            <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                              {online && (
                                <button
                                  type="button"
                                  className={s.stackEditBtn}
                                  title="手机/浏览器一键免密远程控制该电脑"
                                  onClick={() =>
                                    void navigate({
                                      to: "/remote",
                                      search: { device: dev.device, name: label },
                                    })
                                  }
                                >
                                  <Monitor size={11} />
                                  远程
                                </button>
                              )}
                              <button
                                type="button"
                                className={s.stackEditBtn}
                                onClick={() => {
                                  setEditingId(dev.device);
                                  setAliasInput(dev.alias ?? label);
                                }}
                              >
                                <Pencil size={11} />
                                备注
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {filteredRoster.length > 12 && (
              <button
                type="button"
                className={s.more}
                aria-expanded={showAllDevs}
                onClick={() => setShowAllDevs((v) => !v)}
              >
                <ChevronDown size={14} />
                {showAllDevs
                  ? "收起终端列表"
                  : `展开全部 ${filteredRoster.length} 台终端`}
              </button>
            )}
          </div>
          )}

          {showRoster && (
            <ReportModelDialog
              device={mobileList.find((d) => d.id === reportingPhoneId) ?? null}
              subName={(fid) => `订阅 #${fid}`}
              onClose={() => setReportingPhoneId(null)}
            />
          )}
        </>
      ) : (
        <p>暂无近期设备上报</p>
      )}
    </Wrapper>
  );
}
