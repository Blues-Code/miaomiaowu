import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  AppWindow,
  ArrowDown,
  ArrowUp,
  Ban,
  ChevronRight,
  Cpu,
  Globe,
  Layers,
  List,
  Lock,
  Pause,
  Play,
  Radio,
  RefreshCw,
  Search,
  Shield,
  Terminal,
  Waypoints,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { SR_TARGET_IP } from "@/lib/smartrealm-config";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import s from "./live-connections-drawer.module.css";

export interface LiveConnItem {
  id: string;
  host: string;
  dstIp?: string;
  dstPort?: string;
  network: string;
  process?: string;
  rule: string;
  rulePayload?: string;
  chains: string[];
  upload: number;
  download: number;
  start: string;
}

export interface LiveConnSnapshot {
  time: number;
  count: number;
  uploadTotal: number;
  downloadTotal: number;
  connections: LiveConnItem[];
}

type OutKind = "direct" | "reject" | "proxy";
type GroupOutKind = OutKind | "mixed";
type ViewLens = "domains" | "apps" | "raw";
type SortMode = "bytes" | "count" | "recent";

interface RatePoint {
  down: number;
  up: number;
}

interface DomainAggregate {
  key: string;
  host: string;
  ports: string[];
  apps: string[];
  rules: string[];
  chains: string[];
  outKind: GroupOutKind;
  outNode: string;
  upload: number;
  download: number;
  total: number;
  latestStartMs: number;
  internal: boolean;
  protectedExit: boolean;
  items: LiveConnItem[];
}

interface AppAggregate {
  key: string;
  appName: string;
  rawNames: string[];
  category: "browser" | "dev" | "system" | "other";
  upload: number;
  download: number;
  total: number;
  proxyBytes: number;
  directBytes: number;
  rejectBytes: number;
  outKind: GroupOutKind;
  latestStartMs: number;
  domains: DomainAggregate[];
  connCount: number;
}

interface RoutingPolicyResp {
  personal?: {
    revision: number;
    rules: { kind: string; value: string; action: string; enabled: boolean }[];
  };
}

const MULTI_PART_TLDS = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "com.cn",
  "net.cn",
  "org.cn",
  "gov.cn",
  "com.hk",
  "com.tw",
  "co.jp",
  "ne.jp",
  "or.jp",
  "com.au",
  "com.sg",
  "co.kr",
  "com.br",
]);

function fmtBytes(n: number): string {
  if (!n || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

function fmtRate(bps: number): string {
  if (!bps || bps < 10) return "0 B/s";
  return `${fmtBytes(bps)}/s`;
}

function fmtDuration(startIso?: string, nowMs = Date.now()): string {
  if (!startIso) return "—";
  const ts = Date.parse(startIso);
  if (!Number.isFinite(ts) || ts <= 0) return "—";
  const sec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ${min % 60}m`;
  return `${Math.floor(hr / 24)}d ${hr % 24}h`;
}

function isIpAddr(h: string): boolean {
  return (
    /^\d{1,3}(\.\d{1,3}){3}$/.test(h) ||
    (/^[0-9a-fA-F:]+$/.test(h) && h.includes(":"))
  );
}

function extractRootDomain(host: string): string | null {
  const clean = host.trim().toLowerCase().replace(/\.$/, "");
  if (!clean || isIpAddr(clean) || !clean.includes(".")) return null;
  const parts = clean.split(".").filter(Boolean);
  if (parts.length <= 2) return null; // already root domain
  const last2 = parts.slice(-2).join(".");
  if (MULTI_PART_TLDS.has(last2) && parts.length >= 3) {
    if (parts.length === 3) return null;
    return parts.slice(-3).join(".");
  }
  return last2;
}

function classifyOutbound(chains: string[]): OutKind {
  const joined = chains.join(" ").toUpperCase();
  if (joined.includes("REJECT")) return "reject";
  if (joined.includes("DIRECT")) return "direct";
  return "proxy";
}

function isInternalTunnel(c: LiveConnItem): boolean {
  const firstChain = (c.chains?.[0] ?? "").trim();
  const isHopChain =
    firstChain.startsWith("Hop ·") || firstChain.startsWith("Hop ");
  const isExitHost =
    Boolean(SR_TARGET_IP) &&
    (c.host === SR_TARGET_IP || c.dstIp === SR_TARGET_IP);
  return (!c.rule && (isHopChain || isExitHost)) || (isHopChain && isExitHost);
}

function prettifyNode(name: string): string {
  return name.replace(/^(WgetCloud|JMS)-/, "$1 · ").trim();
}

function prettifyProcess(raw?: string): {
  label: string;
  category: "browser" | "dev" | "system" | "other";
} {
  const p = (raw ?? "").trim();
  if (!p) return { label: "未知进程", category: "other" };
  const low = p.toLowerCase();
  if (low.includes("chrome")) return { label: "Chrome", category: "browser" };
  if (low.includes("safari") || low.includes("webkit"))
    return { label: "Safari", category: "browser" };
  if (low.includes("firefox")) return { label: "Firefox", category: "browser" };
  if (low.includes("arc")) return { label: "Arc", category: "browser" };
  if (low.includes("edge")) return { label: "Edge", category: "browser" };
  if (low.includes("claude")) return { label: "Claude", category: "dev" };
  if (low.includes("cursor")) return { label: "Cursor", category: "dev" };
  if (low.includes("language_server"))
    return { label: "Language Server", category: "dev" };
  if (low.includes("code") || low.includes("electron"))
    return { label: "VS Code", category: "dev" };
  if (
    low.includes("node") ||
    low.includes("python") ||
    low.includes("go") ||
    low.includes("curl") ||
    low.includes("git") ||
    low.includes("ssh")
  ) {
    return { label: p.replace(/\.exe$/i, ""), category: "dev" };
  }
  if (
    low.includes("nsurlsessiond") ||
    low.includes("cloudd") ||
    low.includes("trustd") ||
    low.includes("apsd") ||
    low.includes("mds") ||
    low.includes("rapportd") ||
    low.includes("launchd")
  ) {
    return { label: `系统 · ${p}`, category: "system" };
  }
  // Strip verbose macOS Helper suffixes
  const cleaned = p
    .replace(/\s+Helper(\s*\([^)]*\))?$/i, "")
    .replace(/\.exe$/i, "")
    .trim();
  return { label: cleaned || p, category: "other" };
}

function fmtRuleLabel(rule?: string, payload?: string): string {
  if (!rule) return "内部链路";
  if (payload && payload !== rule) return `${rule} · ${payload}`;
  return rule;
}

function outKindText(k: GroupOutKind): string {
  if (k === "direct") return "本地直连";
  if (k === "reject") return "已拦截";
  if (k === "mixed") return "混合分流";
  return "固定出口";
}

function Sparkline({ history }: { history: RatePoint[] }) {
  const pts = history.length > 0 ? history : [{ down: 0, up: 0 }];
  const maxVal = Math.max(
    1024,
    ...pts.map((p) => Math.max(p.down, p.up)),
  );
  const w = 76;
  const h = 26;
  const step = pts.length > 1 ? w / (pts.length - 1) : w;

  const buildPath = (key: "down" | "up") => {
    if (pts.length === 1) {
      const y = h - 2 - (pts[0][key] / maxVal) * (h - 5);
      return `M 0 ${y.toFixed(1)} L ${w} ${y.toFixed(1)}`;
    }
    return pts
      .map((p, i) => {
        const x = i * step;
        const y = h - 2 - (p[key] / maxVal) * (h - 5);
        return `${i === 0 ? "M" : "L"} ${x.toFixed(1)} ${y.toFixed(1)}`;
      })
      .join(" ");
  };

  const downLine = buildPath("down");
  const upLine = buildPath("up");
  const downArea = `${downLine} L ${w} ${h} L 0 ${h} Z`;

  return (
    <svg className={s.sparkline} viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
      <defs>
        <linearGradient id="srLiveDownGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#10b981" stopOpacity="0.32" />
          <stop offset="100%" stopColor="#10b981" stopOpacity="0.02" />
        </linearGradient>
      </defs>
      <path d={downArea} fill="url(#srLiveDownGrad)" />
      <path
        d={upLine}
        fill="none"
        stroke="#3b82f6"
        strokeOpacity="0.55"
        strokeWidth="1.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d={downLine}
        fill="none"
        stroke="#10b981"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function AppCategoryIcon({
  category,
}: {
  category: "browser" | "dev" | "system" | "other";
}) {
  if (category === "browser") return <Globe className="size-3.5 text-blue-500" />;
  if (category === "dev") return <Terminal className="size-3.5 text-violet-500" />;
  if (category === "system") return <Cpu className="size-3.5 text-amber-500" />;
  return <AppWindow className="size-3.5 text-muted-foreground" />;
}

export function LiveConnectionsDrawer({
  open,
  onOpenChange,
  deviceId,
  deviceName,
  onRuleAdded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  deviceId?: string;
  deviceName?: string;
  onRuleAdded?: () => void;
}) {
  const qc = useQueryClient();
  const [snap, setSnap] = useState<LiveConnSnapshot | null>(null);
  const [sourceMode, setSourceMode] = useState<"local" | "remote" | null>(null);
  const [loading, setLoading] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [lens, setLens] = useState<ViewLens>("domains");
  const [filter, setFilter] = useState<"all" | OutKind>("all");
  const [appFilter, setAppFilter] = useState<string | null>(null);
  const [sortMode, setSortMode] = useState<SortMode>("bytes");
  const [showInternal, setShowInternal] = useState(false);
  const [query, setQuery] = useState("");
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [scopeChoice, setScopeChoice] = useState<
    Record<string, "exact" | "suffix">
  >({});
  const [addingKey, setAddingKey] = useState<string | null>(null);
  const [rateHistory, setRateHistory] = useState<RatePoint[]>([]);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);

  const reqSeqRef = useRef(0);
  const prevTotalsRef = useRef<{
    ts: number;
    up: number;
    down: number;
  } | null>(null);

  // Immediately clear stale state whenever target device changes
  useEffect(() => {
    reqSeqRef.current += 1;
    prevTotalsRef.current = null;
    setSnap(null);
    setSourceMode(null);
    setErrMsg(null);
    setRateHistory([]);
    setExpandedKey(null);
    setAppFilter(null);
    setLastUpdated(null);
  }, [deviceId]);

  const applySnapshot = useCallback(
    (data: LiveConnSnapshot, mode: "local" | "remote") => {
      const nowMs = Date.now();
      const prev = prevTotalsRef.current;
      if (prev && nowMs > prev.ts) {
        const dtSec = (nowMs - prev.ts) / 1000;
        const dDown = Math.max(0, (data.downloadTotal ?? 0) - prev.down);
        const dUp = Math.max(0, (data.uploadTotal ?? 0) - prev.up);
        const pt: RatePoint = {
          down: dtSec > 0 ? dDown / dtSec : 0,
          up: dtSec > 0 ? dUp / dtSec : 0,
        };
        setRateHistory((h) => [...h.slice(-23), pt]);
      }
      prevTotalsRef.current = {
        ts: nowMs,
        up: data.uploadTotal ?? 0,
        down: data.downloadTotal ?? 0,
      };
      setSnap(data);
      setSourceMode(mode);
      setLastUpdated(nowMs);
    },
    [],
  );

  const fetchSnapshot = useCallback(
    async (silent = false) => {
      const seq = ++reqSeqRef.current;
      if (!silent) setLoading(true);
      setErrMsg(null);
      try {
        // 1. Try local Agent direct loopback first if no remote deviceId or matches local deviceId
        let tryLocal = !deviceId;
        if (deviceId) {
          try {
            const vRes = await fetch("http://127.0.0.1:28931/version", {
              mode: "cors",
              signal: AbortSignal.timeout(900),
            });
            if (vRes.ok) {
              const vData = (await vRes.json()) as {
                deviceId?: string;
                canInspect?: boolean;
              };
              const localId = (vData.deviceId ?? "").trim();
              if (
                vData.canInspect &&
                localId.length >= 6 &&
                (deviceId === localId || deviceId.startsWith(localId))
              ) {
                tryLocal = true;
              }
            }
          } catch {
            // ignore
          }
        }

        if (seq !== reqSeqRef.current) return;

        if (tryLocal) {
          try {
            const res = await fetch("http://127.0.0.1:28931/connections", {
              mode: "cors",
              signal: AbortSignal.timeout(2500),
            });
            if (seq !== reqSeqRef.current) return;
            if (res.ok) {
              const data = (await res.json()) as LiveConnSnapshot;
              applySnapshot(data, "local");
              return;
            }
          } catch {
            if (seq !== reqSeqRef.current) return;
            if (!deviceId) {
              setErrMsg(
                "未探测到本机 Agent v0.4.0+（127.0.0.1:28931）。请确认本机 Agent 与 v2rayN 正在运行。",
              );
              return;
            }
          }
        }

        // 2. Fallback / remote device path via VPS relay
        if (deviceId) {
          const res = await api.post<LiveConnSnapshot>(
            "/api/smartrealm/overview",
            {
              action: "connections",
              device: deviceId,
            },
          );
          if (seq !== reqSeqRef.current) return;
          applySnapshot(res.data, "remote");
        } else {
          setErrMsg(
            "未探测到本机 Agent，请先在「监控中心」接入或升级至 v0.4.0+。",
          );
        }
      } catch (e: any) {
        if (seq !== reqSeqRef.current) return;
        const st = e?.response?.status;
        if (st === 504) {
          setErrMsg(
            "设备响应超时：该设备可能仍在 v0.3.x（升级至 v0.4.0+ 后即支持远程实时连接透视）。",
          );
        } else if (st === 409) {
          setErrMsg("该设备当前离线或 v2rayN 处于待机状态。");
        } else {
          setErrMsg(
            e?.response?.data?.detail || "拉取实时连接失败，请稍后重试。",
          );
        }
      } finally {
        if (seq === reqSeqRef.current && !silent) setLoading(false);
      }
    },
    [deviceId, applySnapshot],
  );

  useEffect(() => {
    if (!open) return;
    void fetchSnapshot(false);
  }, [open, fetchSnapshot]);

  useEffect(() => {
    if (!open || !autoRefresh) return;
    const ms = sourceMode === "local" ? 2500 : 5000;
    const id = window.setInterval(() => {
      void fetchSnapshot(true);
    }, ms);
    return () => window.clearInterval(id);
  }, [open, autoRefresh, sourceMode, fetchSnapshot]);

  // Split raw connections into business vs internal 2-hop outer tunnels
  const { visibleRaw, internalCount, primaryNode } = useMemo(() => {
    const all = snap?.connections ?? [];
    let intCnt = 0;
    const nodeFreq = new Map<string, number>();
    const out: LiveConnItem[] = [];
    for (const c of all) {
      const internal = isInternalTunnel(c);
      if (internal) {
        intCnt++;
        if (!showInternal) continue;
      } else if (classifyOutbound(c.chains) === "proxy" && c.chains[0]) {
        const n = prettifyNode(c.chains[0]);
        nodeFreq.set(n, (nodeFreq.get(n) ?? 0) + 1);
      }
      out.push(c);
    }
    let topNode = "";
    let topCount = 0;
    for (const [n, cnt] of nodeFreq.entries()) {
      if (cnt > topCount) {
        topNode = n;
        topCount = cnt;
      }
    }
    return {
      visibleRaw: out,
      internalCount: intCnt,
      primaryNode: topNode,
    };
  }, [snap, showInternal]);

  // Aggregate metrics for Insight Ribbon
  const summary = useMemo(() => {
    let proxyCount = 0;
    let directCount = 0;
    let rejectCount = 0;
    let proxyBytes = 0;
    let directBytes = 0;
    let rejectBytes = 0;
    const appMap = new Map<string, { name: string; bytes: number; count: number }>();

    for (const c of visibleRaw) {
      const bytes = (c.upload ?? 0) + (c.download ?? 0);
      const k = classifyOutbound(c.chains);
      if (k === "direct") {
        directCount++;
        directBytes += bytes;
      } else if (k === "reject") {
        rejectCount++;
        rejectBytes += bytes;
      } else {
        proxyCount++;
        proxyBytes += bytes;
      }
      if (!isInternalTunnel(c) && c.process) {
        const { label } = prettifyProcess(c.process);
        const cur = appMap.get(label) ?? { name: label, bytes: 0, count: 0 };
        cur.bytes += bytes;
        cur.count += 1;
        appMap.set(label, cur);
      }
    }

    const totalBytes = Math.max(1, proxyBytes + directBytes + rejectBytes);
    const topApps = [...appMap.values()]
      .sort((a, b) => b.bytes - a.bytes || b.count - a.count)
      .slice(0, 4);

    return {
      allCount: visibleRaw.length,
      proxyCount,
      directCount,
      rejectCount,
      proxyBytes,
      directBytes,
      rejectBytes,
      proxyPct: (proxyBytes / totalBytes) * 100,
      directPct: (directBytes / totalBytes) * 100,
      rejectPct: (rejectBytes / totalBytes) * 100,
      topApps,
    };
  }, [visibleRaw]);

  // Apply filter + appFilter + search query to raw connections
  const filteredRaw = useMemo(() => {
    const q = query.trim().toLowerCase();
    return visibleRaw.filter((c) => {
      if (filter !== "all" && classifyOutbound(c.chains) !== filter) {
        return false;
      }
      if (appFilter) {
        const { label } = prettifyProcess(c.process);
        if (label !== appFilter) return false;
      }
      if (!q) return true;
      const { label } = prettifyProcess(c.process);
      return (
        c.host.toLowerCase().includes(q) ||
        (c.dstIp ?? "").toLowerCase().includes(q) ||
        (c.process ?? "").toLowerCase().includes(q) ||
        label.toLowerCase().includes(q) ||
        (c.rule ?? "").toLowerCase().includes(q) ||
        (c.rulePayload ?? "").toLowerCase().includes(q) ||
        c.chains.join(" ").toLowerCase().includes(q)
      );
    });
  }, [visibleRaw, filter, appFilter, query]);

  // Build Domain Aggregates
  const domainGroups = useMemo<DomainAggregate[]>(() => {
    const map = new Map<string, DomainAggregate>();
    for (const c of filteredRaw) {
      const internal = isInternalTunnel(c);
      const host = c.host || c.dstIp || "(unknown)";
      const key = internal ? `internal::${host}` : host.toLowerCase();
      const k = classifyOutbound(c.chains);
      const node =
        k === "direct"
          ? "DIRECT"
          : k === "reject"
            ? "REJECT"
            : prettifyNode(c.chains[0] || "SmartRealm");
      const startMs = Date.parse(c.start || "") || 0;
      const appLabel = c.process ? prettifyProcess(c.process).label : "";
      const ruleText = fmtRuleLabel(c.rule, c.rulePayload);

      let g = map.get(key);
      if (!g) {
        g = {
          key,
          host,
          ports: c.dstPort ? [c.dstPort] : [],
          apps: appLabel ? [appLabel] : [],
          rules: [ruleText],
          chains: c.chains,
          outKind: k,
          outNode: node,
          upload: c.upload ?? 0,
          download: c.download ?? 0,
          total: (c.upload ?? 0) + (c.download ?? 0),
          latestStartMs: startMs,
          internal,
          protectedExit:
            internal || (Boolean(SR_TARGET_IP) && host === SR_TARGET_IP),
          items: [c],
        };
        map.set(key, g);
      } else {
        g.items.push(c);
        g.upload += c.upload ?? 0;
        g.download += c.download ?? 0;
        g.total += (c.upload ?? 0) + (c.download ?? 0);
        if (startMs > g.latestStartMs) g.latestStartMs = startMs;
        if (c.dstPort && !g.ports.includes(c.dstPort)) g.ports.push(c.dstPort);
        if (appLabel && !g.apps.includes(appLabel)) g.apps.push(appLabel);
        if (!g.rules.includes(ruleText)) g.rules.push(ruleText);
        if (g.outKind !== k) g.outKind = "mixed";
      }
    }

    const list = [...map.values()];
    list.sort((a, b) => {
      if (sortMode === "count") {
        return b.items.length - a.items.length || b.total - a.total;
      }
      if (sortMode === "recent") {
        return b.latestStartMs - a.latestStartMs || b.total - a.total;
      }
      return b.total - a.total || b.items.length - a.items.length;
    });
    return list;
  }, [filteredRaw, sortMode]);

  // Build App Aggregates
  const appGroups = useMemo<AppAggregate[]>(() => {
    const map = new Map<
      string,
      {
        appName: string;
        rawNames: Set<string>;
        category: "browser" | "dev" | "system" | "other";
        items: LiveConnItem[];
      }
    >();

    for (const c of filteredRaw) {
      const info = prettifyProcess(c.process);
      let entry = map.get(info.label);
      if (!entry) {
        entry = {
          appName: info.label,
          rawNames: new Set<string>(),
          category: info.category,
          items: [],
        };
        map.set(info.label, entry);
      }
      if (c.process) entry.rawNames.add(c.process);
      entry.items.push(c);
    }

    const result: AppAggregate[] = [];
    for (const entry of map.values()) {
      let upload = 0;
      let download = 0;
      let proxyBytes = 0;
      let directBytes = 0;
      let rejectBytes = 0;
      let latestStartMs = 0;
      const kinds = new Set<OutKind>();
      const domMap = new Map<string, DomainAggregate>();

      for (const c of entry.items) {
        const bytes = (c.upload ?? 0) + (c.download ?? 0);
        upload += c.upload ?? 0;
        download += c.download ?? 0;
        const k = classifyOutbound(c.chains);
        kinds.add(k);
        if (k === "direct") directBytes += bytes;
        else if (k === "reject") rejectBytes += bytes;
        else proxyBytes += bytes;
        const ms = Date.parse(c.start || "") || 0;
        if (ms > latestStartMs) latestStartMs = ms;

        const internal = isInternalTunnel(c);
        const host = c.host || c.dstIp || "(unknown)";
        const dKey = host.toLowerCase();
        const node =
          k === "direct"
            ? "DIRECT"
            : k === "reject"
              ? "REJECT"
              : prettifyNode(c.chains[0] || "SmartRealm");
        let dg = domMap.get(dKey);
        if (!dg) {
          dg = {
            key: `${entry.appName}::${dKey}`,
            host,
            ports: c.dstPort ? [c.dstPort] : [],
            apps: [entry.appName],
            rules: [fmtRuleLabel(c.rule, c.rulePayload)],
            chains: c.chains,
            outKind: k,
            outNode: node,
            upload: c.upload ?? 0,
            download: c.download ?? 0,
            total: bytes,
            latestStartMs: ms,
            internal,
            protectedExit:
              internal || (Boolean(SR_TARGET_IP) && host === SR_TARGET_IP),
            items: [c],
          };
          domMap.set(dKey, dg);
        } else {
          dg.items.push(c);
          dg.upload += c.upload ?? 0;
          dg.download += c.download ?? 0;
          dg.total += bytes;
          if (dg.outKind !== k) dg.outKind = "mixed";
        }
      }

      const outKind: GroupOutKind =
        kinds.size === 1 ? [...kinds][0] : "mixed";
      const domains = [...domMap.values()].sort((a, b) => b.total - a.total);
      result.push({
        key: `app::${entry.appName}`,
        appName: entry.appName,
        rawNames: [...entry.rawNames],
        category: entry.category,
        upload,
        download,
        total: upload + download,
        proxyBytes,
        directBytes,
        rejectBytes,
        outKind,
        latestStartMs,
        domains,
        connCount: entry.items.length,
      });
    }

    result.sort((a, b) => {
      if (sortMode === "count") {
        return b.connCount - a.connCount || b.total - a.total;
      }
      if (sortMode === "recent") {
        return b.latestStartMs - a.latestStartMs || b.total - a.total;
      }
      return b.total - a.total || b.connCount - a.connCount;
    });
    return result;
  }, [filteredRaw, sortMode]);

  // Sorted raw connections
  const sortedRaw = useMemo(() => {
    const list = [...filteredRaw];
    list.sort((a, b) => {
      if (sortMode === "recent") {
        return (Date.parse(b.start || "") || 0) - (Date.parse(a.start || "") || 0);
      }
      return (
        (b.upload ?? 0) +
        (b.download ?? 0) -
        ((a.upload ?? 0) + (a.download ?? 0))
      );
    });
    return list;
  }, [filteredRaw, sortMode]);

  const maxDomainBytes = Math.max(1, ...domainGroups.map((d) => d.total));
  const maxAppBytes = Math.max(1, ...appGroups.map((a) => a.total));
  const maxRawBytes = Math.max(
    1,
    ...sortedRaw.map((c) => (c.upload ?? 0) + (c.download ?? 0)),
  );

  const latestRate = rateHistory[rateHistory.length - 1] ?? { down: 0, up: 0 };

  const quickAddRule = async (
    host: string,
    action: "DIRECT" | "SmartRealm" | "REJECT",
    mode: "exact" | "suffix" = "exact",
  ) => {
    const cleanHost = host.trim();
    if (!cleanHost) return;
    const isIp = isIpAddr(cleanHost);
    const rootDomain = !isIp ? extractRootDomain(cleanHost) : null;
    const useSuffix = mode === "suffix" && Boolean(rootDomain);
    const kind = isIp ? "IP-CIDR" : useSuffix ? "DOMAIN-SUFFIX" : "DOMAIN";
    const value = isIp
      ? cleanHost.includes(":")
        ? `${cleanHost}/128`
        : `${cleanHost}/32`
      : useSuffix && rootDomain
        ? rootDomain
        : cleanHost;
    const opKey = `${kind}:${value}:${action}`;
    setAddingKey(opKey);
    try {
      const cur = await api.get<RoutingPolicyResp>("/api/user/routing");
      const personal = cur.data?.personal;
      const existing = personal?.rules ?? [];
      const dupIdx = existing.findIndex(
        (r) =>
          r.kind === kind && r.value.toLowerCase() === value.toLowerCase(),
      );
      let nextRules = [...existing];
      if (dupIdx >= 0) {
        nextRules[dupIdx] = { ...nextRules[dupIdx], action, enabled: true };
      } else {
        nextRules = [{ kind, value, action, enabled: true }, ...existing];
      }
      await api.put("/api/user/routing", {
        scope: "personal",
        revision: personal?.revision ?? 0,
        rules: nextRules,
      });
      const label =
        action === "DIRECT"
          ? "本地直连"
          : action === "REJECT"
            ? "阻断拦截"
            : "固定出口";
      const displayVal = useSuffix ? `*.${value}` : value;
      toast.success(
        `已将 ${displayVal} 设为「${label}」（刷新客户端订阅生效）`,
      );
      await qc.invalidateQueries({ queryKey: ["routing"] });
      onRuleAdded?.();
    } catch (e: any) {
      toast.error(e?.response?.data?.error || "写入路由策略失败");
    } finally {
      setAddingKey(null);
    }
  };

  const renderQuickSwitcher = (
    host: string,
    outKind: GroupOutKind,
    protectedExit: boolean,
  ) => {
    if (protectedExit) {
      return (
        <span className={s.protectedPill} title="两跳代理外层载体隧道，受系统保护">
          <Lock className="size-3" />
          外层隧道
        </span>
      );
    }
    return (
      <>
        <span
          className={s.statusPill}
          data-kind={outKind}
          data-switchable="true"
        >
          {outKind === "direct" ? (
            <Globe className="size-3" />
          ) : outKind === "reject" ? (
            <Ban className="size-3" />
          ) : (
            <Waypoints className="size-3" />
          )}
          {outKindText(outKind)}
        </span>
        <div
          className={s.quickSwitch}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className={s.qsBtn}
            data-tone="direct"
            data-current={outKind === "direct" ? "true" : undefined}
            disabled={Boolean(addingKey)}
            onClick={() => void quickAddRule(host, "DIRECT", "exact")}
            title={`将 ${host} 设为本地直连`}
          >
            直连
          </button>
          <button
            type="button"
            className={s.qsBtn}
            data-tone="proxy"
            data-current={outKind === "proxy" ? "true" : undefined}
            disabled={Boolean(addingKey)}
            onClick={() => void quickAddRule(host, "SmartRealm", "exact")}
            title={`将 ${host} 设为固定出口`}
          >
            代理
          </button>
          <button
            type="button"
            className={s.qsBtn}
            data-tone="reject"
            data-current={outKind === "reject" ? "true" : undefined}
            disabled={Boolean(addingKey)}
            onClick={() => void quickAddRule(host, "REJECT", "exact")}
            title={`阻断拦截 ${host}`}
          >
            拦截
          </button>
        </div>
      </>
    );
  };

  const renderDomainInspector = (dg: DomainAggregate) => {
    const rootDomain = !isIpAddr(dg.host) ? extractRootDomain(dg.host) : null;
    const chosenScope =
      scopeChoice[dg.key] ?? (rootDomain ? "suffix" : "exact");
    const chainDisplay = [...dg.chains].reverse().map(prettifyNode);
    const nowMs = Date.now();

    return (
      <div className={s.inspector} onClick={(e) => e.stopPropagation()}>
        {/* Routing Chain Breadcrumb */}
        <div className={s.chainStrip}>
          <span className={s.scopeLabel}>链路追踪</span>
          {dg.apps[0] && <span className={s.chainNode}>{dg.apps[0]}</span>}
          {dg.apps[0] && <span className={s.chainArrow}>→</span>}
          <span className={s.chainNode}>
            <Shield className="size-3 text-muted-foreground" />
            {dg.rules[0]}
          </span>
          {chainDisplay.map((hop, idx) => (
            <span key={`${hop}-${idx}`} className="inline-flex items-center gap-1.5">
              <span className={s.chainArrow}>→</span>
              <span className={s.chainNode}>{hop}</span>
            </span>
          ))}
        </div>

        {/* One-Click Policy Scope & Action */}
        {!dg.protectedExit && (
          <div className={s.policyBar}>
            <div className={s.scopeToggle}>
              <span className={s.scopeLabel}>分流作用范围</span>
              <button
                type="button"
                className={s.scopePill}
                data-active={chosenScope === "exact" ? "true" : undefined}
                onClick={() =>
                  setScopeChoice((prev) => ({ ...prev, [dg.key]: "exact" }))
                }
              >
                仅 {dg.host}
              </button>
              {rootDomain && (
                <button
                  type="button"
                  className={s.scopePill}
                  data-active={chosenScope === "suffix" ? "true" : undefined}
                  onClick={() =>
                    setScopeChoice((prev) => ({ ...prev, [dg.key]: "suffix" }))
                  }
                >
                  整站 *.{rootDomain}
                </button>
              )}
            </div>
            <div className={s.policyActions}>
              <button
                type="button"
                className={s.policyBtn}
                data-tone="direct"
                disabled={Boolean(addingKey)}
                onClick={() => void quickAddRule(dg.host, "DIRECT", chosenScope)}
              >
                <Globe className="size-3" />
                设为本地直连
              </button>
              <button
                type="button"
                className={s.policyBtn}
                data-tone="proxy"
                disabled={Boolean(addingKey)}
                onClick={() =>
                  void quickAddRule(dg.host, "SmartRealm", chosenScope)
                }
              >
                <Waypoints className="size-3" />
                设为固定出口
              </button>
              <button
                type="button"
                className={s.policyBtn}
                data-tone="reject"
                disabled={Boolean(addingKey)}
                onClick={() => void quickAddRule(dg.host, "REJECT", chosenScope)}
              >
                <Ban className="size-3" />
                阻断拦截
              </button>
            </div>
          </div>
        )}

        {/* Active sockets list */}
        <div className={s.socketList}>
          {dg.items.slice(0, 8).map((c) => (
            <div key={c.id} className={s.socketRow}>
              <span className={s.protoTag}>{c.network || "TCP"}</span>
              <span className={s.socketMono} title={`${c.host}:${c.dstPort || ""}`}>
                {c.dstIp || c.host}
                {c.dstPort ? `:${c.dstPort}` : ""}
              </span>
              <span className={s.socketMuted} title={c.process || ""}>
                {c.process || "—"}
              </span>
              <span className={s.socketMuted}>
                {fmtDuration(c.start, nowMs)}
              </span>
              <span className={s.socketBytes}>
                ↓ {fmtBytes(c.download)} · ↑ {fmtBytes(c.upload)}
              </span>
            </div>
          ))}
          {dg.items.length > 8 && (
            <div className="px-2 pt-0.5 text-[11px] text-muted-foreground">
              另有 {dg.items.length - 8} 条并发连接已折叠
            </div>
          )}
        </div>
      </div>
    );
  };

  const nowMs = Date.now();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={s.dialog}>
        <DialogTitle className="sr-only">实时流量与分流透视</DialogTitle>
        <DialogDescription className="sr-only">
          实时查看活跃连接、按域名或应用聚合分析流量占比，并一键下发精确域名或泛域名分流策略。
        </DialogDescription>

        {/* === Zone A: Cockpit Header === */}
        <div className={s.header}>
          <div className={s.headerLeft}>
            <div className={s.brandMark}>
              <Activity className="size-4" />
              <span
                className={s.liveDot}
                data-live={autoRefresh && Boolean(snap) ? "true" : "false"}
                data-paused={!autoRefresh ? "true" : "false"}
              />
            </div>
            <div className={s.titleBlock}>
              <div className={s.titleRow}>
                <h2 className={s.titleText}>实时流量与分流透视</h2>
                {deviceName && (
                  <span className={s.deviceChip}>{deviceName}</span>
                )}
                {sourceMode && (
                  <span className={s.modeChip} data-mode={sourceMode}>
                    <Radio className="size-2.5" />
                    {sourceMode === "local" ? "本机直连 · 毫秒级" : "远端中继"}
                  </span>
                )}
              </div>
              <div className={s.subtitleRow}>
                {primaryNode ? (
                  <>
                    <span>当前主出口</span>
                    <span className={s.primaryNodeTag}>
                      <Waypoints className="size-3" />
                      {primaryNode}
                    </span>
                  </>
                ) : (
                  <span>点击任意行可查看完整链路并按精确域名或整站泛域名一键分流</span>
                )}
              </div>
            </div>
          </div>

          <div className={s.headerRight}>
            <div className={s.rateCard} title="相邻两次采样之间的实时吞吐速率">
              <div className={s.rateNums}>
                <span className={s.rateDown}>
                  <ArrowDown className="size-3" />
                  {fmtRate(latestRate.down)}
                </span>
                <span className={s.rateUp}>
                  <ArrowUp className="size-3" />
                  {fmtRate(latestRate.up)}
                </span>
              </div>
              <Sparkline history={rateHistory} />
            </div>

            <div className={s.iconBtnGroup}>
              <button
                type="button"
                className={s.ctrlBtn}
                onClick={() => setAutoRefresh((v) => !v)}
              >
                {autoRefresh ? (
                  <>
                    <Pause className="size-3" />
                    暂停
                  </>
                ) : (
                  <>
                    <Play className="size-3" />
                    继续
                  </>
                )}
              </button>
              <button
                type="button"
                className={s.ctrlBtn}
                disabled={loading}
                onClick={() => void fetchSnapshot(false)}
              >
                <RefreshCw
                  className={`size-3 ${loading ? "animate-spin" : ""}`}
                />
                刷新
              </button>
            </div>
          </div>
        </div>

        {/* === Zone B: Traffic Insight Ribbon === */}
        {snap && !errMsg && (
          <div className={s.insightRibbon}>
            <div className={s.distBlock}>
              <div className={s.distLegend}>
                <button
                  type="button"
                  className={s.legendPill}
                  data-active={filter === "all" ? "true" : undefined}
                  onClick={() => setFilter("all")}
                >
                  全部 <strong>{summary.allCount}</strong>
                </button>
                <button
                  type="button"
                  className={s.legendPill}
                  data-active={filter === "proxy" ? "true" : undefined}
                  onClick={() =>
                    setFilter((f) => (f === "proxy" ? "all" : "proxy"))
                  }
                >
                  <span
                    className={s.legendDot}
                    style={{ background: "#3b82f6" }}
                  />
                  固定出口 <strong>{summary.proxyCount}</strong>
                  <span className={s.legendBytes}>
                    {fmtBytes(summary.proxyBytes)}
                  </span>
                </button>
                <button
                  type="button"
                  className={s.legendPill}
                  data-active={filter === "direct" ? "true" : undefined}
                  onClick={() =>
                    setFilter((f) => (f === "direct" ? "all" : "direct"))
                  }
                >
                  <span
                    className={s.legendDot}
                    style={{ background: "#10b981" }}
                  />
                  直连 <strong>{summary.directCount}</strong>
                  <span className={s.legendBytes}>
                    {fmtBytes(summary.directBytes)}
                  </span>
                </button>
                <button
                  type="button"
                  className={s.legendPill}
                  data-active={filter === "reject" ? "true" : undefined}
                  onClick={() =>
                    setFilter((f) => (f === "reject" ? "all" : "reject"))
                  }
                >
                  <span
                    className={s.legendDot}
                    style={{ background: "#f43f5e" }}
                  />
                  拦截 <strong>{summary.rejectCount}</strong>
                </button>
              </div>
              <div className={s.distTrack}>
                {summary.proxyPct > 0 && (
                  <div
                    className={s.distSeg}
                    style={{
                      width: `${Math.max(summary.proxyPct, 2)}%`,
                      background: "linear-gradient(90deg, #60a5fa, #2563eb)",
                    }}
                  />
                )}
                {summary.directPct > 0 && (
                  <div
                    className={s.distSeg}
                    style={{
                      width: `${Math.max(summary.directPct, 2)}%`,
                      background: "linear-gradient(90deg, #34d399, #059669)",
                    }}
                  />
                )}
                {summary.rejectPct > 0 && (
                  <div
                    className={s.distSeg}
                    style={{
                      width: `${Math.max(summary.rejectPct, 2)}%`,
                      background: "#f43f5e",
                    }}
                  />
                )}
              </div>
            </div>

            {summary.topApps.length > 0 && (
              <div className={s.topAppsBlock}>
                <span className={s.topAppsLabel}>流量大户</span>
                {summary.topApps.map((a) => (
                  <button
                    key={a.name}
                    type="button"
                    className={s.appChip}
                    data-active={appFilter === a.name ? "true" : undefined}
                    onClick={() =>
                      setAppFilter((cur) => (cur === a.name ? null : a.name))
                    }
                    title={`点击仅查看 ${a.name} 的连接`}
                  >
                    <span>{a.name}</span>
                    <span className={s.appChipBytes}>{fmtBytes(a.bytes)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* === Zone C: Precision Toolbar === */}
        <div className={s.toolbar}>
          <div className={s.lensSwitch} role="tablist" aria-label="视图切换">
            <button
              type="button"
              role="tab"
              aria-selected={lens === "domains"}
              className={s.lensBtn}
              data-active={lens === "domains" ? "true" : undefined}
              onClick={() => {
                setLens("domains");
                setExpandedKey(null);
              }}
            >
              <Layers className="size-3.5" />
              按域名
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={lens === "apps"}
              className={s.lensBtn}
              data-active={lens === "apps" ? "true" : undefined}
              onClick={() => {
                setLens("apps");
                setExpandedKey(null);
              }}
            >
              <AppWindow className="size-3.5" />
              按应用
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={lens === "raw"}
              className={s.lensBtn}
              data-active={lens === "raw" ? "true" : undefined}
              onClick={() => {
                setLens("raw");
                setExpandedKey(null);
              }}
            >
              <List className="size-3.5" />
              连接流
            </button>
          </div>

          <div className={s.toolbarRight}>
            <div className={s.searchWrap}>
              <Search className={`${s.searchIcon} size-3.5`} />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="筛选域名、应用、IP 或命中规则…"
                className={s.searchInput}
              />
              {query && (
                <button
                  type="button"
                  className={s.searchClear}
                  onClick={() => setQuery("")}
                  aria-label="清空搜索"
                >
                  <X className="size-3" />
                </button>
              )}
            </div>

            <Select
              value={sortMode}
              onValueChange={(val) => setSortMode(val as SortMode)}
            >
              <SelectTrigger
                size="sm"
                aria-label="排序方式"
                className="h-8 w-auto min-w-[118px] rounded-[9px] border-border bg-card/90 px-2.5 text-xs font-semibold text-foreground shadow-xs hover:border-primary/60"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent
                align="end"
                className="z-[120] rounded-[11px] border-border/80 bg-popover/95 shadow-lg backdrop-blur-md"
              >
                <SelectItem value="bytes" className="text-xs font-medium">
                  按流量降序
                </SelectItem>
                <SelectItem value="count" className="text-xs font-medium">
                  按连接数降序
                </SelectItem>
                <SelectItem value="recent" className="text-xs font-medium">
                  按最新建立
                </SelectItem>
              </SelectContent>
            </Select>

            {internalCount > 0 && (
              <button
                type="button"
                className={s.tunnelToggle}
                data-active={showInternal ? "true" : undefined}
                onClick={() => setShowInternal((v) => !v)}
                title="两跳代理连接固定出口节点的外层载体隧道，默认隐藏"
              >
                <Lock className="size-3" />
                外层隧道 {internalCount}
              </button>
            )}
          </div>
        </div>

        {/* === Zone D: Main Telemetry Table === */}
        {!errMsg && (
          <div className={s.tableHeader}>
            <span>
              {lens === "domains"
                ? "目标域名 · 应用与命中规则"
                : lens === "apps"
                  ? "进程 / 应用 · 活跃域名分布"
                  : "目标地址 · 协议、应用与规则"}
            </span>
            <span className={s.thRight}>累计流量与占比</span>
            <span className={s.thRight}>当前流向 · 悬停瞬切</span>
          </div>
        )}

        <div className={s.scrollBody}>
          {errMsg ? (
            <div className={s.errorBanner}>{errMsg}</div>
          ) : loading && !snap ? (
            <div className={s.skeletonWrap}>
              {Array.from({ length: 7 }).map((_, i) => (
                <div key={i} className={s.skeletonRow} />
              ))}
            </div>
          ) : lens === "domains" ? (
            domainGroups.length === 0 ? (
              <div className={s.emptyState}>
                <Activity className="size-6 opacity-35" />
                <span>当前筛选条件下没有匹配的活跃域名</span>
              </div>
            ) : (
              domainGroups.map((dg) => {
                const expanded = expandedKey === dg.key;
                const pct = Math.max(
                  3,
                  Math.round((dg.total / maxDomainBytes) * 100),
                );
                const showAltNode =
                  dg.outKind === "proxy" &&
                  Boolean(dg.outNode) &&
                  dg.outNode !== primaryNode;

                return (
                  <div key={dg.key} className={s.rowGroup}>
                    <div
                      className={s.row}
                      data-expanded={expanded ? "true" : undefined}
                      data-internal={dg.internal ? "true" : undefined}
                      onClick={() =>
                        setExpandedKey((k) => (k === dg.key ? null : dg.key))
                      }
                    >
                      <span className={s.rowBar} data-kind={dg.outKind} />

                      <div className={s.rowMain}>
                        <div className={s.rowPrimary}>
                          <ChevronRight className={`${s.chevron} size-3.5`} />
                          <span className={s.hostName} title={dg.host}>
                            {dg.host}
                            {dg.ports.length === 1 && dg.ports[0] && (
                              <span className={s.portMuted}>
                                :{dg.ports[0]}
                              </span>
                            )}
                          </span>
                          {dg.items.length > 1 && (
                            <span
                              className={s.countBadge}
                              title={`${dg.items.length} 条并发连接`}
                            >
                              ×{dg.items.length}
                            </span>
                          )}
                        </div>
                        <div className={s.rowMeta}>
                          {dg.apps.slice(0, 2).map((app) => (
                            <span key={app} className={s.appTag}>
                              {app}
                            </span>
                          ))}
                          {dg.apps.length > 2 && (
                            <span className={s.appTag}>
                              +{dg.apps.length - 2}
                            </span>
                          )}
                          <span className={s.ruleMeta}>
                            <Shield className="size-3 opacity-65 shrink-0" />
                            {dg.rules[0]}
                          </span>
                          {showAltNode && (
                            <span className={s.altNodeTag}>{dg.outNode}</span>
                          )}
                        </div>
                      </div>

                      <div className={s.trafficCol}>
                        <div className={s.trafficNums}>
                          <span className={s.trafficTotal}>
                            {fmtBytes(dg.total)}
                          </span>
                          <span className={s.trafficSplit}>
                            ↓{fmtBytes(dg.download)}
                          </span>
                        </div>
                        <div className={s.heatTrack}>
                          <div
                            className={s.heatFill}
                            data-kind={dg.outKind}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </div>

                      <div className={s.actionCol}>
                        {renderQuickSwitcher(
                          dg.host,
                          dg.outKind,
                          dg.protectedExit,
                        )}
                      </div>
                    </div>

                    {expanded && renderDomainInspector(dg)}
                  </div>
                );
              })
            )
          ) : lens === "apps" ? (
            appGroups.length === 0 ? (
              <div className={s.emptyState}>
                <AppWindow className="size-6 opacity-35" />
                <span>当前没有匹配的活跃进程</span>
              </div>
            ) : (
              appGroups.map((ag) => {
                const expanded = expandedKey === ag.key;
                const pct = Math.max(
                  3,
                  Math.round((ag.total / maxAppBytes) * 100),
                );
                return (
                  <div key={ag.key} className={s.rowGroup}>
                    <div
                      className={s.row}
                      data-expanded={expanded ? "true" : undefined}
                      onClick={() =>
                        setExpandedKey((k) => (k === ag.key ? null : ag.key))
                      }
                    >
                      <span className={s.rowBar} data-kind={ag.outKind} />

                      <div className={s.rowMain}>
                        <div className={s.rowPrimary}>
                          <ChevronRight className={`${s.chevron} size-3.5`} />
                          <AppCategoryIcon category={ag.category} />
                          <span className={s.hostName}>{ag.appName}</span>
                          <span className={s.countBadge}>
                            {ag.domains.length} 域名 · {ag.connCount} 连接
                          </span>
                        </div>
                        <div className={s.rowMeta}>
                          <span className={s.ruleMeta}>
                            {ag.domains
                              .slice(0, 3)
                              .map((d) => d.host)
                              .join("、")}
                            {ag.domains.length > 3
                              ? ` 等 ${ag.domains.length} 个`
                              : ""}
                          </span>
                        </div>
                      </div>

                      <div className={s.trafficCol}>
                        <div className={s.trafficNums}>
                          <span className={s.trafficTotal}>
                            {fmtBytes(ag.total)}
                          </span>
                          <span className={s.trafficSplit}>
                            ↑{fmtBytes(ag.upload)}
                          </span>
                        </div>
                        <div className={s.heatTrack}>
                          <div
                            className={s.heatFill}
                            data-kind={ag.outKind}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </div>

                      <div className={s.actionCol}>
                        <span className={s.statusPill} data-kind={ag.outKind}>
                          {outKindText(ag.outKind)}
                        </span>
                      </div>
                    </div>

                    {expanded && (
                      <div
                        className={s.inspector}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                          <span>
                            原始进程：{ag.rawNames.join(" / ") || ag.appName}
                          </span>
                          <span>
                            代理 {fmtBytes(ag.proxyBytes)} · 直连{" "}
                            {fmtBytes(ag.directBytes)}
                          </span>
                        </div>
                        <div className={s.socketList}>
                          {ag.domains.map((dg) => (
                            <div key={dg.key} className={s.appDomainRow}>
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5">
                                  <span
                                    className="truncate font-mono font-semibold text-foreground"
                                    title={dg.host}
                                  >
                                    {dg.host}
                                  </span>
                                  {dg.items.length > 1 && (
                                    <span className={s.countBadge}>
                                      ×{dg.items.length}
                                    </span>
                                  )}
                                </div>
                                <div className="text-[10.5px] text-muted-foreground truncate">
                                  {dg.rules[0]}
                                </div>
                              </div>
                              <div className="text-right font-mono text-[11px] font-medium">
                                {fmtBytes(dg.total)}
                              </div>
                              <div className="flex items-center justify-end gap-1">
                                {dg.protectedExit ? (
                                  <span className={s.protectedPill}>
                                    外层隧道
                                  </span>
                                ) : (
                                  <div
                                    className={s.quickSwitch}
                                    style={{ display: "inline-flex" }}
                                  >
                                    <button
                                      type="button"
                                      className={s.qsBtn}
                                      data-tone="direct"
                                      data-current={
                                        dg.outKind === "direct"
                                          ? "true"
                                          : undefined
                                      }
                                      disabled={Boolean(addingKey)}
                                      onClick={() =>
                                        void quickAddRule(
                                          dg.host,
                                          "DIRECT",
                                          "exact",
                                        )
                                      }
                                    >
                                      直连
                                    </button>
                                    <button
                                      type="button"
                                      className={s.qsBtn}
                                      data-tone="proxy"
                                      data-current={
                                        dg.outKind === "proxy"
                                          ? "true"
                                          : undefined
                                      }
                                      disabled={Boolean(addingKey)}
                                      onClick={() =>
                                        void quickAddRule(
                                          dg.host,
                                          "SmartRealm",
                                          "exact",
                                        )
                                      }
                                    >
                                      代理
                                    </button>
                                    <button
                                      type="button"
                                      className={s.qsBtn}
                                      data-tone="reject"
                                      data-current={
                                        dg.outKind === "reject"
                                          ? "true"
                                          : undefined
                                      }
                                      disabled={Boolean(addingKey)}
                                      onClick={() =>
                                        void quickAddRule(
                                          dg.host,
                                          "REJECT",
                                          "exact",
                                        )
                                      }
                                    >
                                      拦截
                                    </button>
                                  </div>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })
            )
          ) : sortedRaw.length === 0 ? (
            <div className={s.emptyState}>
              <List className="size-6 opacity-35" />
              <span>当前没有匹配的活跃连接</span>
            </div>
          ) : (
            sortedRaw.map((c) => {
              const internal = isInternalTunnel(c);
              const protectedExit =
                internal || (Boolean(SR_TARGET_IP) && c.host === SR_TARGET_IP);
              const outKind = classifyOutbound(c.chains);
              const total = (c.upload ?? 0) + (c.download ?? 0);
              const pct = Math.max(3, Math.round((total / maxRawBytes) * 100));
              const expanded = expandedKey === c.id;
              const procLabel = c.process ? prettifyProcess(c.process).label : "";
              const nodeName =
                outKind === "proxy" && c.chains[0]
                  ? prettifyNode(c.chains[0])
                  : "";
              const showAltNode = Boolean(nodeName && nodeName !== primaryNode);

              const syntheticGroup: DomainAggregate = {
                key: c.id,
                host: c.host || c.dstIp || "(unknown)",
                ports: c.dstPort ? [c.dstPort] : [],
                apps: procLabel ? [procLabel] : [],
                rules: [fmtRuleLabel(c.rule, c.rulePayload)],
                chains: c.chains,
                outKind,
                outNode: nodeName || outKindText(outKind),
                upload: c.upload ?? 0,
                download: c.download ?? 0,
                total,
                latestStartMs: Date.parse(c.start || "") || 0,
                internal,
                protectedExit,
                items: [c],
              };

              return (
                <div key={c.id} className={s.rowGroup}>
                  <div
                    className={s.row}
                    data-expanded={expanded ? "true" : undefined}
                    data-internal={internal ? "true" : undefined}
                    onClick={() =>
                      setExpandedKey((k) => (k === c.id ? null : c.id))
                    }
                  >
                    <span className={s.rowBar} data-kind={outKind} />

                    <div className={s.rowMain}>
                      <div className={s.rowPrimary}>
                        <ChevronRight className={`${s.chevron} size-3.5`} />
                        <span className={s.protoTag}>
                          {c.network || "TCP"}
                        </span>
                        <span className={s.hostName} title={c.host}>
                          {c.host}
                          {c.dstPort && (
                            <span className={s.portMuted}>:{c.dstPort}</span>
                          )}
                        </span>
                      </div>
                      <div className={s.rowMeta}>
                        {procLabel && (
                          <span className={s.appTag} title={c.process}>
                            {procLabel}
                          </span>
                        )}
                        <span className={s.ruleMeta}>
                          <Shield className="size-3 opacity-65 shrink-0" />
                          {fmtRuleLabel(c.rule, c.rulePayload)}
                        </span>
                        <span className={s.ruleMeta}>
                          · {fmtDuration(c.start, nowMs)}
                        </span>
                        {showAltNode && (
                          <span className={s.altNodeTag}>{nodeName}</span>
                        )}
                      </div>
                    </div>

                    <div className={s.trafficCol}>
                      <div className={s.trafficNums}>
                        <span className={s.trafficTotal}>
                          {fmtBytes(total)}
                        </span>
                        <span className={s.trafficSplit}>
                          ↓{fmtBytes(c.download)}
                        </span>
                      </div>
                      <div className={s.heatTrack}>
                        <div
                          className={s.heatFill}
                          data-kind={outKind}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </div>

                    <div className={s.actionCol}>
                      {renderQuickSwitcher(c.host, outKind, protectedExit)}
                    </div>
                  </div>

                  {expanded && renderDomainInspector(syntheticGroup)}
                </div>
              );
            })
          )}
        </div>

        {/* === Zone E: Status Footer === */}
        {snap && (
          <div className={s.footer}>
            <div className={s.footerStats}>
              <span>
                业务连接 <strong>{summary.allCount}</strong> 条 ·{" "}
                <strong>{domainGroups.length}</strong> 个域名 ·{" "}
                <strong>{appGroups.length}</strong> 个应用
              </span>
              {internalCount > 0 && !showInternal && (
                <span>· 已隐藏 {internalCount} 条两跳外层隧道</span>
              )}
              {appFilter && (
                <button
                  type="button"
                  className="inline-flex items-center gap-1 rounded bg-primary/10 px-1.5 py-0.5 text-[10.5px] font-medium text-primary cursor-pointer"
                  onClick={() => setAppFilter(null)}
                >
                  应用筛选：{appFilter}
                  <X className="size-2.5" />
                </button>
              )}
            </div>
            <div className={s.footerStats}>
              <span className={s.footerMono}>
                会话累计 ↑ {fmtBytes(snap.uploadTotal)} · ↓{" "}
                {fmtBytes(snap.downloadTotal)}
              </span>
              {lastUpdated && (
                <span>
                  {new Date(lastUpdated).toLocaleTimeString("zh-CN", {
                    hour12: false,
                  })}
                </span>
              )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
