import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Ban,
  Check,
  ChevronDown,
  Globe,
  Laptop,
  LayoutGrid,
  List,
  Network,
  Pencil,
  RotateCcw,
  Search,
  ShieldAlert,
  ShieldCheck,
  User,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { Device } from "./route-controls";
import type { Status } from "./monitor";
import s from "./route-view.module.css";
import { SR_TARGET_IP } from "@/lib/smartrealm-config";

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
        <span data-alert={!exit}>
          {exit ? <ShieldCheck size={15} /> : <ShieldAlert size={15} />}
          {stale ? "上次出口" : exit ? "实测出口" : "出口异常"} {d.ip}
        </span>
      </div>
    </div>
  );
}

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

export function FleetSummary({ live }: { live: Status }) {
  const qc = useQueryClient();
  const [all, setAll] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [aliasInput, setAliasInput] = useState("");
  const [savingAlias, setSavingAlias] = useState(false);
  const [blockingNode, setBlockingNode] = useState<string | null>(null);
  const [nodeFilter, setNodeFilter] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<"all" | "outdated" | "drift">("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [showAllDevs, setShowAllDevs] = useState(false);

  const liveExt = live as Status & {
    latestAgentVersion?: string;
    blockedNodes?: string[];
  };
  const isAdmin = Boolean(live.host);
  const blockedNodes = liveExt.blockedNodes ?? [];

  const { rows, voters, total } = fleetRows(
    Object.values(live.clients).flatMap((c) => c.devices ?? []),
    Math.max(live.time, Date.now() / 1000),
  );
  const latestAgentVer = normalizeVer(liveExt.latestAgentVersion);
  const used = rows.filter((r) => r.users).sort((a, b) => b.users - a.users);
  const scored = rows.filter((r) => r.mean != null);

  const [viewMode, setViewMode] = useState<"grid" | "table">(() =>
    total > 9 ? "table" : "grid",
  );

  const nodeColorMap = useMemo(() => {
    const m = new Map<string, string>();
    used.forEach((r, idx) => m.set(r.name, `var(--h${idx % 5})`));
    return m;
  }, [used]);

  const flatDevices = useMemo(() => {
    const list: Array<{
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
    }> = [];
    for (const r of used) {
      const color = nodeColorMap.get(r.name) || "var(--h0)";
      for (const dev of r.devices) {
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
    return list;
  }, [used, nodeColorMap, latestAgentVer]);

  const outdatedCount = flatDevices.filter((x) => x.outdated).length;
  const driftCount = flatDevices.filter((x) => x.drift).length;

  const filteredDevices = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return flatDevices.filter((item) => {
      if (nodeFilter && item.relay !== nodeFilter) return false;
      if (statusFilter === "outdated" && !item.outdated) return false;
      if (statusFilter === "drift" && !item.drift) return false;
      if (!q) return true;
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
  }, [flatDevices, nodeFilter, statusFilter, searchQuery]);

  const visibleDevices = showAllDevs
    ? filteredDevices
    : filteredDevices.slice(0, 12);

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
        `${label} (${curVer}) 已开启后台静默热更，约 1–2 分钟内将自动升至 ${latestAgentVer}（升至 v0.3.9+ 后即支持页面秒级触发）`,
      );
      return;
    }
    const origin =
      typeof window !== "undefined" && window.location.origin
        ? window.location.origin
        : "";
    const isWin = (dev.os ?? "").toLowerCase() === "windows";
    const cmd = isWin
      ? `irm ${origin}/agent/upgrade.ps1 | iex`
      : `curl -fsSL ${origin}/agent/upgrade.sh | bash`;
    try {
      await navigator.clipboard.writeText(cmd);
      toast.success(
        `${label} 当前版本需最后一次终端升级，已复制离线验签升级命令`,
      );
    } catch {
      toast.error("复制失败，请手动复制");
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

  return (
    <section className={s.fleet}>
      <div className={s.fleetHead}>
        <h2>
          <Network size={20} />
          全局节点评分
        </h2>
        <span>
          {voters < 2
            ? voters
              ? "仅 1 台设备参评"
              : "暂无参评设备"
            : voters + " 台设备等权平均"}{" "}
          · 仅供比较，不参与选路
        </span>
      </div>
      {total ? (
        <>
          <div className={s.columns}>
            <div className={s.usage}>
              <div>当前使用分布（点击节点联动筛选）</div>
              <p>
                <b>{total}</b> 台上报设备 <i /> <b>{used.length}</b> 个中转节点
              </p>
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
              <div className={s.grid}>
                <span>节点</span>
                <span>在用</span>
                <span>参评</span>
                <span>平均分</span>
              </div>
              {(all ? scored : scored.slice(0, 5)).map((r, i) => {
                const cleanN = normalizeNode(r.name);
                const isBlocked = blockedNodes.includes(cleanN);
                return (
                  <div key={r.name} className={s.grid}>
                    <span title={r.name}>
                      <em>{String(i + 1).padStart(2, "0")}</em>
                      {pretty(r.name)}
                    </span>
                    <span>{r.users} 台</span>
                    <span>{r.count} 台</span>
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "flex-end",
                        gap: 6,
                      }}
                    >
                      <b>{r.mean!.toFixed(2)}</b>
                      {isAdmin && (
                        <button
                          type="button"
                          disabled={blockingNode === cleanN}
                          onClick={() =>
                            void toggleGlobalBlock(cleanN, !isBlocked)
                          }
                          title={
                            isBlocked
                              ? `恢复全局节点 ${pretty(cleanN)}`
                              : `全员订阅临时屏蔽 ${pretty(cleanN)}`
                          }
                          style={{
                            border: "1px solid var(--border)",
                            borderRadius: 6,
                            padding: "1px 6px",
                            fontSize: 10.5,
                            cursor: "pointer",
                            background: isBlocked
                              ? "rgba(245, 158, 11, 0.14)"
                              : "transparent",
                            color: isBlocked
                              ? "#b45309"
                              : "var(--muted-foreground)",
                          }}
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

          {/* Lower Full-Width Scalable Online Device Matrix */}
          <div className={s.rosterSection}>
            <div className={s.rosterToolbar}>
              <div className={s.rosterTitleGroup}>
                <span className={s.rosterTitle}>
                  <Laptop size={15} />
                  在线终端明细 ({filteredDevices.length}
                  {filteredDevices.length !== flatDevices.length
                    ? ` / ${flatDevices.length}`
                    : ""}
                  )
                </span>
                <div className={s.rosterFilterPills}>
                  <button
                    type="button"
                    className={s.rosterPill}
                    data-active={
                      statusFilter === "all" && !nodeFilter ? "true" : "false"
                    }
                    onClick={() => {
                      setStatusFilter("all");
                      setNodeFilter(null);
                    }}
                  >
                    全部 {flatDevices.length}
                  </button>
                  {outdatedCount > 0 && (
                    <button
                      type="button"
                      className={s.rosterPill}
                      data-tone="warn"
                      data-active={statusFilter === "outdated" ? "true" : "false"}
                      onClick={() =>
                        setStatusFilter((v) =>
                          v === "outdated" ? "all" : "outdated",
                        )
                      }
                    >
                      Agent 可更新 {outdatedCount}
                    </button>
                  )}
                  {driftCount > 0 && (
                    <button
                      type="button"
                      className={s.rosterPill}
                      data-tone="warn"
                      data-active={statusFilter === "drift" ? "true" : "false"}
                      onClick={() =>
                        setStatusFilter((v) => (v === "drift" ? "all" : "drift"))
                      }
                    >
                      订阅待刷新 {driftCount}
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
              </div>

              <div className={s.rosterControls}>
                <div className={s.rosterSearch}>
                  <Search size={13} />
                  <input
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="搜索设备 / 用户 / 地区 / IP…"
                    aria-label="搜索在线终端"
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

            {filteredDevices.length === 0 ? (
              <div className={s.rosterEmpty}>
                没有匹配的在线设备，可清空搜索词或筛选条件。
              </div>
            ) : viewMode === "grid" ? (
              <div className={s.rosterGrid}>
                {visibleDevices.map((item) => {
                  const {
                    dev,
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
                    <div key={dev.device} className={s.devCard}>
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
                          <div className={s.devCardTop}>
                            <Laptop size={13.5} className={s.stackDevIcon} />
                            <strong
                              className={s.stackDevName}
                              title={`${label} · 密钥 ID: ${dev.device}`}
                            >
                              {label}
                            </strong>
                            {isLegacy ? (
                              <span
                                className={s.stackDevVer}
                                data-state="legacy"
                                title="早期静态采集器，请在「+ 设备与接入」迁移"
                              >
                                早期版
                              </span>
                            ) : outdated ? (
                              <button
                                type="button"
                                className={s.stackDevVer}
                                data-state="outdated"
                                title={`当前 ${ver || "旧版未上报"} · 最新 ${latestAgentVer}（${ver && compareVer(ver, "v0.3.9") >= 0 ? "点击直接页面热更新" : ver && compareVer(ver, "v0.3.6") >= 0 ? "后台静默热更中" : "点击复制升级命令"}）`}
                                onClick={() =>
                                  void triggerOrCopyDeviceUpgrade(dev, label)
                                }
                              >
                                {ver ? `${ver} · 可更新` : "旧版 · 可更新"}
                              </button>
                            ) : ver ? (
                              <span
                                className={s.stackDevVer}
                                data-state="latest"
                                title={`Agent 已为最新版本 ${ver}`}
                              >
                                {ver}
                              </span>
                            ) : null}
                            <span
                              className={s.stackDevMeta}
                              data-alert={!exitOk ? "true" : undefined}
                              title={
                                exitOk
                                  ? `出口校验正常 (${dev.ip})`
                                  : `出口不匹配 (${dev.ip})`
                              }
                            >
                              {dev.delay ? `${dev.delay} ms` : "在线"}
                              {!exitOk ? " · 异常" : ""}
                            </span>
                            <button
                              type="button"
                              className={s.stackEditBtn}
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

                          <div className={s.devCardMid}>
                            <code className={s.stackDevId}>{tag}</code>
                            {osUser && (
                              <span
                                className={s.stackDevUser}
                                title={`设备登录用户: ${osUser}`}
                              >
                                <User size={10.5} />
                                {osUser}
                              </span>
                            )}
                            {drift && (
                              <span
                                className={s.devDriftTag}
                                title={dev.subDrift?.reasons?.join("；")}
                              >
                                <AlertTriangle size={10} />
                                订阅待更新
                              </span>
                            )}
                          </div>

                          <div className={s.devCardBottom}>
                            <span className={s.devRelayPill} title={relay}>
                              <i style={{ background: color }} />
                              <span>{pretty(relay)}</span>
                            </span>
                            {dev.access?.source && (
                              <span
                                className={s.stackDevGeo}
                                title={`第一出口公网 IP: ${dev.access.source}${dev.access.region ? ` · ${dev.access.region}` : ""}${dev.access.isp ? ` · ${dev.access.isp}` : ""}`}
                              >
                                <Globe size={11} />
                                <span>{dev.access.source}</span>
                                {geoShort && <em>{geoShort}</em>}
                              </span>
                            )}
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
                      <th>当前中转</th>
                      <th>入口 IP 与归属地</th>
                      <th>Agent 版本</th>
                      <th>延迟</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleDevices.map((item) => {
                      const {
                        dev,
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
                        <tr key={dev.device}>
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
                                {drift && (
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
                              <span>{pretty(relay)}</span>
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
                            {isLegacy ? (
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
                              data-alert={!exitOk ? "true" : undefined}
                            >
                              {dev.delay ? `${dev.delay} ms` : "在线"}
                              {!exitOk ? " · 异常" : ""}
                            </span>
                          </td>
                          <td>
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
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {filteredDevices.length > 12 && (
              <button
                type="button"
                className={s.more}
                aria-expanded={showAllDevs}
                onClick={() => setShowAllDevs((v) => !v)}
              >
                <ChevronDown size={14} />
                {showAllDevs
                  ? "收起设备列表"
                  : `展开全部 ${filteredDevices.length} 台设备`}
              </button>
            )}
          </div>
        </>
      ) : (
        <p>暂无近期设备上报</p>
      )}
    </section>
  );
}
