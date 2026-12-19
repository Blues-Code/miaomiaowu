import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  ArrowDownLeft,
  ArrowUpRight,
  Ban,
  Globe,
  Pause,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Search,
  Shield,
  Waypoints,
} from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { SR_TARGET_IP } from "@/lib/smartrealm-config";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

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

function fmtBytes(n: number): string {
  if (!n || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

function isIpAddr(h: string): boolean {
  return (
    /^\d{1,3}(\.\d{1,3}){3}$/.test(h) ||
    /^[0-9a-fA-F:]+$/.test(h)
  );
}

function classifyOutbound(chains: string[]): "direct" | "reject" | "proxy" {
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

interface RoutingPolicyResp {
  personal?: {
    revision: number;
    rules: { kind: string; value: string; action: string; enabled: boolean }[];
  };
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
  const [filter, setFilter] = useState<"all" | "proxy" | "direct" | "reject">(
    "all",
  );
  const [showInternal, setShowInternal] = useState(false);
  const [query, setQuery] = useState("");
  const [addingKey, setAddingKey] = useState<string | null>(null);
  const reqSeqRef = useRef(0);

  // Immediately clear stale snapshot/sourceMode whenever target device changes
  useEffect(() => {
    reqSeqRef.current += 1;
    setSnap(null);
    setSourceMode(null);
    setErrMsg(null);
  }, [deviceId]);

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
              setSnap(data);
              setSourceMode("local");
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
          setSnap(res.data);
          setSourceMode("remote");
        } else {
          setErrMsg("未探测到本机 Agent，请先在「监控中心」接入或升级至 v0.4.0+。");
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
          setErrMsg(e?.response?.data?.detail || "拉取实时连接失败，请稍后重试。");
        }
      } finally {
        if (seq === reqSeqRef.current && !silent) setLoading(false);
      }
    },
    [deviceId],
  );

  useEffect(() => {
    if (!open) return;
    void fetchSnapshot(false);
  }, [open, fetchSnapshot]);

  useEffect(() => {
    if (!open || !autoRefresh) return;
    const ms = sourceMode === "local" ? 3000 : 6000;
    const id = window.setInterval(() => {
      void fetchSnapshot(true);
    }, ms);
    return () => window.clearInterval(id);
  }, [open, autoRefresh, sourceMode, fetchSnapshot]);

  const rows = useMemo(() => {
    const list = snap?.connections ?? [];
    const visible = showInternal
      ? list
      : list.filter((c) => !isInternalTunnel(c));
    const q = query.trim().toLowerCase();
    return visible.filter((c) => {
      if (filter !== "all" && classifyOutbound(c.chains) !== filter) {
        return false;
      }
      if (!q) return true;
      return (
        c.host.toLowerCase().includes(q) ||
        (c.process ?? "").toLowerCase().includes(q) ||
        (c.rule ?? "").toLowerCase().includes(q) ||
        (c.rulePayload ?? "").toLowerCase().includes(q) ||
        c.chains.join(" ").toLowerCase().includes(q)
      );
    });
  }, [snap, showInternal, filter, query]);

  const counts = useMemo(() => {
    const list = snap?.connections ?? [];
    let proxy = 0;
    let direct = 0;
    let reject = 0;
    let internal = 0;
    for (const c of list) {
      if (isInternalTunnel(c)) {
        internal++;
        if (!showInternal) continue;
      }
      const k = classifyOutbound(c.chains);
      if (k === "direct") direct++;
      else if (k === "reject") reject++;
      else proxy++;
    }
    const total = showInternal ? list.length : list.length - internal;
    return { all: total, proxy, direct, reject, internal };
  }, [snap, showInternal]);

  const quickAddRule = async (
    host: string,
    action: "DIRECT" | "SmartRealm" | "REJECT",
  ) => {
    const cleanHost = host.trim();
    if (!cleanHost) return;
    const isIp = isIpAddr(cleanHost);
    const kind = isIp ? "IP-CIDR" : "DOMAIN";
    const value = isIp
      ? cleanHost.includes(":")
        ? `${cleanHost}/128`
        : `${cleanHost}/32`
      : cleanHost;
    const opKey = `${cleanHost}:${action}`;
    setAddingKey(opKey);
    try {
      const cur = await api.get<RoutingPolicyResp>("/api/user/routing");
      const personal = cur.data?.personal;
      const existing = personal?.rules ?? [];
      const dupIdx = existing.findIndex(
        (r) =>
          r.kind === kind &&
          r.value.toLowerCase() === value.toLowerCase(),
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
      toast.success(`已将 ${cleanHost} 设为「${label}」（刷新客户端订阅生效）`);
      await qc.invalidateQueries({ queryKey: ["routing"] });
      onRuleAdded?.();
    } catch (e: any) {
      toast.error(e?.response?.data?.error || "写入路由策略失败");
    } finally {
      setAddingKey(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[88vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-[880px]">
        <DialogHeader className="border-b border-border/70 px-6 pt-5 pb-4 pr-12 text-left">
          <DialogTitle className="flex flex-wrap items-center gap-2 text-[16px] font-semibold">
            <span className="flex size-7 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <Activity className="size-4" />
            </span>
            实时流量与分流透视
            {deviceName && (
              <span className="rounded-md bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                {deviceName}
              </span>
            )}
            {sourceMode && (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[10.5px] font-medium text-emerald-700 dark:text-emerald-300">
                <Radio className="size-2.5" />
                {sourceMode === "local" ? "本机直连 (毫秒级)" : "远端中继"}
              </span>
            )}
          </DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            查看 Mihomo 当前活跃连接、命中规则与实际出站链路；支持点选域名一键加入个人分流策略。
          </DialogDescription>
        </DialogHeader>

        {/* Controls Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-muted/25 px-6 py-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ["all", `全部 ${counts.all}`],
                ["proxy", `固定出口 ${counts.proxy}`],
                ["direct", `直连 ${counts.direct}`],
                ["reject", `拦截 ${counts.reject}`],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                onClick={() => setFilter(k)}
                className={`h-7 cursor-pointer rounded-md px-2.5 text-xs font-medium transition-colors ${
                  filter === k
                    ? "bg-primary text-primary-foreground shadow-xs"
                    : "bg-background/80 text-muted-foreground hover:text-foreground border border-border/60"
                }`}
              >
                {label}
              </button>
            ))}
            {counts.internal > 0 && (
              <button
                type="button"
                onClick={() => setShowInternal((v) => !v)}
                title="两跳代理连接固定出口节点的外层载体隧道，默认隐藏"
                className={`h-7 cursor-pointer rounded-md px-2 text-[11px] font-medium transition-colors ${
                  showInternal
                    ? "bg-muted text-foreground border border-border"
                    : "bg-transparent text-muted-foreground/80 hover:text-foreground border border-dashed border-border/70"
                }`}
              >
                {showInternal ? "隐藏" : "显示"}内部隧道 {counts.internal}
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="筛选域名 / 进程 / 规则…"
                className="h-7.5 w-48 rounded-md border border-border bg-background pr-2.5 pl-8 text-xs outline-none focus:border-primary"
              />
            </div>
            <Button
              variant="outline"
              size="sm"
              className="h-7.5 gap-1 px-2.5 text-xs"
              onClick={() => setAutoRefresh((v) => !v)}
            >
              {autoRefresh ? (
                <>
                  <Pause className="size-3" /> 暂停
                </>
              ) : (
                <>
                  <Play className="size-3" /> 自动刷新
                </>
              )}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="h-7.5 gap-1 px-2.5 text-xs"
              disabled={loading}
              onClick={() => void fetchSnapshot(false)}
            >
              <RefreshCw
                className={`size-3 ${loading ? "animate-spin" : ""}`}
              />
              刷新
            </Button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-6 py-3">
          {errMsg ? (
            <div className="my-6 rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-amber-800 dark:text-amber-300">
              {errMsg}
            </div>
          ) : rows.length === 0 ? (
            <div className="py-12 text-center text-xs text-muted-foreground">
              {loading ? "正在读取实时连接快照…" : "当前没有匹配的活跃连接"}
            </div>
          ) : (
            <div className="space-y-1.5">
              {rows.map((c) => {
                const internal = isInternalTunnel(c);
                const protectedExit =
                  internal ||
                  (Boolean(SR_TARGET_IP) && c.host === SR_TARGET_IP);
                const outKind = classifyOutbound(c.chains);
                const outLabel =
                  outKind === "direct"
                    ? "DIRECT"
                    : outKind === "reject"
                      ? "REJECT"
                      : c.chains[0] || "SmartRealm";
                return (
                  <div
                    key={c.id}
                    className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs transition-colors ${
                      internal
                        ? "border-dashed border-border/60 bg-muted/25 opacity-80"
                        : "border-border/70 bg-card/60 hover:border-primary/35"
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${
                            outKind === "direct"
                              ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                              : outKind === "reject"
                                ? "bg-rose-500/15 text-rose-700 dark:text-rose-300"
                                : "bg-blue-500/15 text-blue-700 dark:text-blue-300"
                          }`}
                        >
                          {outKind === "direct" ? (
                            <Globe className="size-2.5" />
                          ) : outKind === "reject" ? (
                            <Ban className="size-2.5" />
                          ) : (
                            <Waypoints className="size-2.5" />
                          )}
                          {outLabel}
                        </span>
                        <span className="truncate font-mono text-[12px] font-semibold text-foreground">
                          {c.host}
                          {c.dstPort ? `:${c.dstPort}` : ""}
                        </span>
                        {c.process && (
                          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground">
                            {c.process}
                          </span>
                        )}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground">
                        <span className="inline-flex items-center gap-1">
                          <Shield className="size-3 opacity-70" />
                          命中：{c.rule || "内部链路"}
                          {c.rulePayload ? ` (${c.rulePayload})` : ""}
                        </span>
                        <span className="inline-flex items-center gap-0.5 font-mono">
                          <ArrowUpRight className="size-3 text-blue-500" />
                          {fmtBytes(c.upload)}
                        </span>
                        <span className="inline-flex items-center gap-0.5 font-mono">
                          <ArrowDownLeft className="size-3 text-emerald-500" />
                          {fmtBytes(c.download)}
                        </span>
                      </div>
                    </div>

                    {/* 1-click quick rule buttons (never allow overriding internal 2-hop exit tunnel) */}
                    {protectedExit ? (
                      <span className="shrink-0 rounded-md bg-muted/70 px-2 py-1 text-[10.5px] font-medium text-muted-foreground">
                        两跳外层隧道
                      </span>
                    ) : c.host ? (
                      <div className="flex shrink-0 items-center gap-1">
                        {outKind !== "direct" && (
                          <button
                            type="button"
                            disabled={Boolean(addingKey)}
                            onClick={() => void quickAddRule(c.host, "DIRECT")}
                            className="inline-flex h-6.5 cursor-pointer items-center gap-0.5 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2 text-[11px] font-medium text-emerald-700 hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-300"
                            title={`将 ${c.host} 加入本地直连`}
                          >
                            <Plus className="size-3" />
                            直连
                          </button>
                        )}
                        {outKind !== "proxy" && (
                          <button
                            type="button"
                            disabled={Boolean(addingKey)}
                            onClick={() =>
                              void quickAddRule(c.host, "SmartRealm")
                            }
                            className="inline-flex h-6.5 cursor-pointer items-center gap-0.5 rounded-md border border-blue-500/30 bg-blue-500/10 px-2 text-[11px] font-medium text-blue-700 hover:bg-blue-500/20 disabled:opacity-50 dark:text-blue-300"
                            title={`将 ${c.host} 加入固定出口`}
                          >
                            <Plus className="size-3" />
                            代理
                          </button>
                        )}
                        {outKind !== "reject" && (
                          <button
                            type="button"
                            disabled={Boolean(addingKey)}
                            onClick={() => void quickAddRule(c.host, "REJECT")}
                            className="inline-flex h-6.5 cursor-pointer items-center gap-0.5 rounded-md border border-rose-500/30 bg-rose-500/10 px-2 text-[11px] font-medium text-rose-700 hover:bg-rose-500/20 disabled:opacity-50 dark:text-rose-300"
                            title={`阻断拦截 ${c.host}`}
                          >
                            <Ban className="size-2.5" />
                            拦截
                          </button>
                        )}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Footer summary */}
        {snap && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 bg-muted/20 px-6 py-2.5 text-[11px] text-muted-foreground">
            <span>
              当前活跃连接 <strong>{snap.count}</strong> 条（业务连接{" "}
              {counts.all} 条
              {counts.internal > 0 && !showInternal
                ? ` · 已隐藏 ${counts.internal} 条内部隧道`
                : ""}
              ）
            </span>
            <span className="font-mono">
              累计 ↑ {fmtBytes(snap.uploadTotal)} · ↓{" "}
              {fmtBytes(snap.downloadTotal)}
            </span>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
