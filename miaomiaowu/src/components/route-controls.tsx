import { DeviceSummary } from "./route-summary";
import type { ComputerInventory } from "./computer-hardware";
import s from "./route-view.module.css";
import { useState, useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Activity, Gauge, Monitor, RefreshCw, RotateCcw, Waypoints, CheckCircle2, Loader2, AlertTriangle, Search } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { SR_TARGET_IP } from "@/lib/smartrealm-config";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";

import { RouteRanking, type Score } from "./route-ranking";
export type Device = {
  webRemoteReady?: boolean;
  scores?: Record<string, Score>;
  scoreError?: boolean;
  device: string;
  pathLog?: {
    total: number; automatic: number;
    recent: Array<{ start: number; automatic: boolean; node: string; exit: string | null;
      state: "pending" | "expired" | "done" | "failed"; counted: boolean; targets: number }>;
  };
  fullPath?: {
    time: number; node: string; exit: string;
    rows: Record<string, {
      total: number; server: number; code: number;
      week: { count: number; responses: number; ok: number; median: number | null; p95: number | null };
    }>;
  };
  alias?: string;
  label?: string;
  hostname?: string;
  model?: string;
  osUser?: string;
  agentVersion?: string;
  source?: string;
  os?: string;
  arch?: string;
  access?: {
    computer?: string;
    model?: string;
    osUser?: string;
    agentVersion?: string;
    source?: string;
    region?: string;
    isp?: string;
    seen?: number;
    engineMode?: "builtin" | "external" | "stopped";
    meshMode?: "builtin" | "external" | "stopped";
    meshIp?: string;
    remoteRunning?: boolean;
    remoteUrl?: string;
    /** 电脑硬件清单(Agent v0.4.1+),见 computer-hardware.tsx */
    hw?: ComputerInventory;
  };
  displayName?: string;
  received: number;
  /** 概览接口按最近上报时间(>130s)判定的离线标记 */
  offline?: boolean;
  node: string;
  delay: number;
  ip: string;
  routes?: string[];
  fixed?: string;
  strategy?: "scored" | "native" | "manual";
  cold?: number;
  warm?: number;
  lossPct?: number;
  jitterMs?: number;
  p95Ms?: number;
  downMbps?: number;
  traffic?: {
    todayUp: number;
    todayDown: number;
    totalUp: number;
    totalDown: number;
    upRate: number;
    downRate: number;
    day?: string;
    history?: [number, number, number][];
  };
  values?: Record<string, number>;
  tested?: number;
  state?: string;
  action?: string;
  jobId?: string;
  jobError?: string;
  subDrift?: {
    stale: boolean;
    reasons: string[];
    ruleCount?: number | null;
    expectedRuleCount?: number | null;
    switches1h?: number;
  };
};
const latency = (n?: number) => (n ? n + " ms" : "—");
const clockTime = (t?: number) =>
  t
    ? new Date(t * 1000).toLocaleTimeString("zh-CN", {
        hour12: false,
      })
    : "";
const prettyNode = (name: string) => name.replace(/^(WgetCloud|JMS)-/, "$1 · ");
const actions = {
  business: "业务探测",
  measure: "测当前线路",
  all: "全量测速",
  select: "手动切换",
  auto: "恢复自动择优",
  connections: "实时流量采集",
  fullPath: "全链路探测",
  upgrade: "Agent 升级",
  refreshSub: "远程刷新订阅",
  preferences: "策略更新",
};
export function RouteControls({ d }: { d: Device }) {
  const [open, setOpen] = useState(false);
  const [confirmFullTest, setConfirmFullTest] = useState(false);
  const [nodeSearch, setNodeSearch] = useState("");
  const [posting, setPosting] = useState(false);
  const [flashKey, setFlashKey] = useState(0);
  const prevStateRef = useRef<string | undefined>(d.state);
  const cache = useQueryClient();
  const navigate = useNavigate();

  useEffect(() => {
    const prev = prevStateRef.current;
    prevStateRef.current = d.state;
    const wasRunning = prev === "queued" || prev === "working";
    if (!wasRunning) return;
    if (d.state === "done") {
      setFlashKey((n) => n + 1);
      if (d.action === "measure") {
        const summary = `首次 ${latency(d.cold)} · 复用 ${latency(d.warm)} · 出口 ${d.ip}`;
        if (d.ip !== SR_TARGET_IP) {
          toast.warning(`探测完成但出口异常 · ${summary}`);
        } else {
          toast.success(`当前线路探测完成 · ${summary}`);
        }
      } else if (d.action === "all") {
        const total = d.routes?.length ?? 0;
        const ok = (d.routes ?? []).filter((n) => d.values?.[n]).length;
        toast.success(`全量测速完成 · ${ok} / ${total} 条可达`);
      } else if (d.action === "select") {
        toast.success(`已切换至 ${prettyNode(d.node)} · 出口验证通过`);
      } else if (d.action === "auto") {
        toast.success(`已恢复自动择优 · 当前 ${prettyNode(d.node)}`);
      } else if (d.action === "refreshSub") {
        toast.success("已远程热重载最新订阅与路由规则");
      }
    } else if (d.state === "failed") {
      const act = actions[d.action as keyof typeof actions] ?? "操作";
      toast.error(
        d.jobError
          ? `${act}失败：${d.jobError}`
          : `${act}失败，请核对本机代理与出口状态`,
      );
    } else if (d.state === "expired") {
      toast.error("设备响应超时，请确认灵域客户端在线");
    }
  }, [d.state, d.action, d.jobError, d.cold, d.warm, d.ip, d.node, d.routes, d.values]);

  if (!d.routes) {
    return (
      <section className={s.panel}>
        <DeviceSummary d={d} stale={true} flashKey={flashKey} />
        <div className={s.tools}>
          <span className={s.fbChip} data-tone="warn">
            <AlertTriangle size={12} />
            设备当前离线或正在同步线路列表，上线后自动恢复测速、切线与远程刷新控制
          </span>
        </div>
      </section>
    );
  }
  const stale = Date.now() / 1000 - d.received > 130;
  const busy = posting || d.state === "queued" || d.state === "working";
  const blocked = busy || stale;
  const label = actions[d.action as keyof typeof actions] ?? "操作";
  const scored = d.strategy === "scored";
  const highLatency = (d.warm ?? 0) > 500 || (d.cold ?? 0) > 1500;

  async function run(action: keyof typeof actions, node = "") {
    if (blocked) return;
    setPosting(true);
    try {
      await api.post(
        "/api/smartrealm/overview",
        { action, device: d.device, node },
        { timeout: 10000 },
      );
      await cache.invalidateQueries({ queryKey: ["sr-overview"] });
      if (action === "select") setOpen(false);
    } catch (e: any) {
      toast.error(
        e.response?.status === 429
          ? "两次全量测速请间隔 20 秒"
          : "请求未确认，请刷新查看设备状态",
      );
    } finally {
      setPosting(false);
    }
  }
  const nodes = [...d.routes].sort(
    (a, b) => (d.values?.[a] || Infinity) - (d.values?.[b] || Infinity),
  );
  const filteredNodes = nodeSearch.trim()
    ? nodes.filter((n) =>
        n.toLowerCase().includes(nodeSearch.trim().toLowerCase()),
      )
    : nodes;
  const targetLabel = d.displayName || d.label || d.access?.computer || d.hostname || "客户端";
  const feedback = (
    <div aria-live="polite" className={s.feedbackWrap}>
      {stale ? (
        <span className={s.fbChip} data-tone="warn">
          <AlertTriangle size={12} />
          设备上报已过期
        </span>
      ) : posting ? (
        <span className={s.fbChip} data-tone="busy">
          <Loader2 size={12} className="animate-spin" />
          正在下发至 {targetLabel}…
        </span>
      ) : d.state === "queued" ? (
        <span className={s.fbChip} data-tone="busy">
          <Loader2 size={12} className="animate-spin" />
          等待 {targetLabel} 接收…
        </span>
      ) : d.state === "working" ? (
        <span className={s.fbChip} data-tone="busy">
          <Loader2 size={12} className="animate-spin" />
          {targetLabel} 正在执行{label}…
        </span>
      ) : d.state === "expired" ? (
        <span className={s.fbChip} data-tone="warn">
          <AlertTriangle size={12} />
          请求超时，请核对设备在线状态
        </span>
      ) : d.state === "failed" ? (
        <span className={s.fbChip} data-tone="warn">
          <AlertTriangle size={12} />
          {label}失败，请核对设备和出口
        </span>
      ) : d.state === "done" ? (
        <span className={s.fbChip} data-tone="ok">
          <CheckCircle2 size={12} />
          {d.action === "measure"
            ? `${clockTime(d.received)} 实测 · 首次 ${latency(d.cold)} · 复用 ${latency(d.warm)}`
            : d.action === "connections"
              ? `${clockTime(d.received)} · 实时流量已刷新`
              : `${clockTime(d.received)} · ${label}已完成`}
        </span>
      ) : null}
      {d.state === "done" && d.action === "measure" && highLatency && !busy && (
        <button
          type="button"
          className={s.fbHint}
          onClick={() => {
            setConfirmFullTest(true);
            setOpen(true);
          }}
        >
          延迟偏高 · 全量测速对比
        </button>
      )}
    </div>
  );
  return (
    <section className={s.panel}>
      <DeviceSummary d={d} stale={stale} flashKey={flashKey} />
      <div className={s.tools}>
        <div className={s.buttons}>
          <button
            type="button"
            className={s.btnPrimary}
            disabled={blocked}
            title={`通知 ${targetLabel} 立即实测当前链路的首次/复用延迟与出口 IP`}
            onClick={() => run("measure")}
          >
            <Activity size={13.5} />
            测当前线路
          </button>
          <button
            type="button"
            disabled={blocked}
            title="打开节点对比并确认是否下发全量测速"
            onClick={() => {
              setConfirmFullTest(true);
              setOpen(true);
            }}
          >
            <Gauge size={13.5} />
            全量测速
          </button>
          <button type="button" onClick={() => setOpen(true)}>
            <Waypoints size={13.5} />
            手动切换
          </button>
          <button
            type="button"
            disabled={blocked}
            title="通知该电脑立即拉取最新订阅并热重载本地 Mihomo 节点与路由规则（需 Agent v0.4.5+）"
            onClick={() => run("refreshSub")}
          >
            <RefreshCw size={13.5} />
            远程刷新订阅
          </button>
          {d.webRemoteReady && (
            <button
              type="button"
              disabled={stale}
              title="需要目标电脑本机确认"
              onClick={() =>
                void navigate({
                  to: "/remote",
                  search: {
                    device: d.device,
                    name: d.displayName || d.access?.computer || d.device.slice(0, 8),
                  },
                })
              }
            >
              <Monitor size={13.5} />
              请求协助
            </button>
          )}
          {d.fixed && !scored && (
            <button
              type="button"
              className={s.btnWarn}
              disabled={blocked}
              onClick={() => run("auto")}
            >
              <RotateCcw size={13.5} />
              恢复自动择优
            </button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {feedback}
          {d.tested && (
            <button
              type="button"
              className="font-mono text-xs text-muted-foreground underline decoration-border underline-offset-4 transition-colors hover:text-foreground"
              onClick={() => setOpen(true)}
            >
              上次测速 {new Date(d.tested * 1000).toLocaleTimeString("zh-CN", { hour12: false })} ·{" "}
              {nodes.filter((n) => d.values?.[n]).length}/{nodes.length} 可达
            </button>
          )}
        </div>
      </div>
      <RouteRanking d={d} />
      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setConfirmFullTest(false);
        }}
      >
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>选择中转节点 · {targetLabel}</DialogTitle>
            <DialogDescription>
              出口固定 {SR_TARGET_IP} · 手动切换后会锁定该节点，可随时一键恢复自动择优。
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="relative flex-1 min-w-[180px]">
              <Search
                size={13.5}
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
              />
              <input
                value={nodeSearch}
                onChange={(e) => setNodeSearch(e.target.value)}
                placeholder={`筛选 ${nodes.length} 条中转线路（如 香港 / 日本 / 美国）…`}
                className="h-8 w-full rounded-lg border border-border bg-background pl-8 pr-3 text-xs outline-none focus:border-primary"
              />
            </div>
            <Button
              variant="outline"
              size="sm"
              disabled={blocked}
              onClick={() => setConfirmFullTest((v) => !v)}
            >
              <Gauge size={13} className="mr-1" />
              全量测速
            </Button>
          </div>
          {confirmFullTest && !busy && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs">
              <span className="text-amber-800 dark:text-amber-200">
                将向 <strong>{d.displayName || d.label || "该设备"}</strong> 下发全量测速（共{" "}
                <strong>{nodes.length}</strong> 条线路，预计 15–30 秒），确认执行？
              </span>
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2.5 text-xs"
                  onClick={() => setConfirmFullTest(false)}
                >
                  取消
                </Button>
                <Button
                  type="button"
                  size="sm"
                  className="h-7 px-3 text-xs"
                  disabled={blocked}
                  onClick={() => {
                    setConfirmFullTest(false);
                    void run("all");
                  }}
                >
                  确认下发测速
                </Button>
              </div>
            </div>
          )}
          {feedback}
          <div className="max-h-[52dvh] space-y-1 overflow-y-auto pr-1 text-sm">
            {filteredNodes.map((n) => {
              const isCur = d.node === n;
              const ms = d.values?.[n];
              const sc = d.scores?.[n]?.combined;
              return (
                <div
                  key={n}
                  className={
                    "flex items-center gap-3 rounded-lg border px-3 py-2 transition-colors " +
                    (isCur
                      ? "border-teal-500/35 bg-teal-500/5"
                      : "border-transparent hover:border-border hover:bg-muted/40")
                  }
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-medium">
                        {prettyNode(n)}
                      </span>
                      {isCur && (
                        <span className="shrink-0 rounded-full bg-teal-500/15 px-2 py-0.5 text-[10.5px] font-semibold text-teal-700 dark:text-teal-300">
                          当前使用
                        </span>
                      )}
                    </div>
                  </div>
                  {sc != null && (
                    <span className="shrink-0 rounded bg-teal-500/10 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-teal-700 dark:text-teal-300">
                      {sc.toFixed(1)}
                    </span>
                  )}
                  <span
                    className={
                      "w-14 shrink-0 text-right font-mono text-xs tabular-nums " +
                      (ms === 0
                        ? "text-red-500"
                        : ms && ms < 260
                          ? "text-teal-600 dark:text-teal-400"
                          : "text-muted-foreground")
                    }
                  >
                    {ms === 0 ? "失败" : latency(ms)}
                  </span>
                  <Button
                    size="sm"
                    variant={isCur ? "secondary" : "outline"}
                    disabled={blocked || (!scored && d.fixed === n)}
                    onClick={() => run("select", n)}
                  >
                    {!scored && d.fixed === n
                      ? "已锁定"
                      : isCur
                        ? "锁定"
                        : "切换"}
                  </Button>
                </div>
              );
            })}
            {filteredNodes.length === 0 && (
              <p className="py-8 text-center text-xs text-muted-foreground">
                没有匹配「{nodeSearch}」的中转线路
              </p>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </section>
  );
}
