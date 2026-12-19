import { DeviceSummary } from "./route-summary";
import type { ComputerInventory } from "./computer-hardware";
import s from "./route-view.module.css";
import { useState, useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Activity, Gauge, RotateCcw, Waypoints, CheckCircle2, Loader2, AlertTriangle } from "lucide-react";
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
    /** 电脑硬件清单(Agent v0.4.1+),见 computer-hardware.tsx */
    hw?: ComputerInventory;
  };
  displayName?: string;
  received: number;
  node: string;
  delay: number;
  ip: string;
  routes?: string[];
  fixed?: string;
  strategy?: "scored" | "native" | "manual";
  cold?: number;
  warm?: number;
  values?: Record<string, number>;
  tested?: number;
  state?: string;
  action?: string;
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
  preferences: "策略更新",
};
export function RouteControls({ d }: { d: Device }) {
  const [open, setOpen] = useState(false);
  const [posting, setPosting] = useState(false);
  const [flashKey, setFlashKey] = useState(0);
  const prevStateRef = useRef<string | undefined>(d.state);
  const cache = useQueryClient();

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
      }
    } else if (d.state === "failed") {
      const act = actions[d.action as keyof typeof actions] ?? "操作";
      toast.error(`${act}失败，请核对本机代理与出口状态`);
    } else if (d.state === "expired") {
      toast.error("设备响应超时，请确认 Mac 监控客户端在线");
    }
  }, [d.state, d.action, d.cold, d.warm, d.ip, d.node, d.routes, d.values]);

  if (!d.routes) return null;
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
          正在下发至 Mac…
        </span>
      ) : d.state === "queued" ? (
        <span className={s.fbChip} data-tone="busy">
          <Loader2 size={12} className="animate-spin" />
          等待 Mac 接收…
        </span>
      ) : d.state === "working" ? (
        <span className={s.fbChip} data-tone="busy">
          <Loader2 size={12} className="animate-spin" />
          Mac 正在执行{label}…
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
            setOpen(true);
            run("all");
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
            disabled={blocked}
            title="通知本机 Mac 立即实测当前链路的首次/复用延迟与出口 IP"
            onClick={() => run("measure")}
          >
            <Activity />
            测当前线路
          </button>
          <button
            disabled={blocked}
            onClick={() => {
              setOpen(true);
              run("all");
            }}
          >
            <Gauge />
            全量测速
          </button>
          <button onClick={() => setOpen(true)}>
            <Waypoints />
            手动切换
          </button>
          {d.fixed && !scored && (
            <button disabled={blocked} onClick={() => run("auto")}>
              <RotateCcw />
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
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>选择中转节点</DialogTitle>
            <DialogDescription>
              仅此 Mac · 出口固定 {SR_TARGET_IP}。手动选择后可恢复自动择优。
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm">
              {nodes.length} 条线路 ·{" "}
              {d.tested
                ? "上次测速 " + new Date(d.tested * 1000).toLocaleTimeString()
                : "尚未全量测速"}
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={blocked}
              onClick={() => run("all")}
            >
              重新测速
            </Button>
          </div>
          {feedback}
          <div className="max-h-[50dvh] divide-y overflow-y-auto text-sm">
            {nodes.map((n) => (
              <div key={n} className="flex items-center gap-3 py-2 pr-1">
                <div className="min-w-0 flex-1 break-words">
                  {n}
                  {d.node === n && (
                    <span className="ml-2 text-xs text-teal-600 dark:text-teal-300">
                      当前
                    </span>
                  )}
                </div>
                <span className="tabular-nums text-muted-foreground">
                  {d.values?.[n] === 0 ? "失败" : latency(d.values?.[n])}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={blocked || (!scored && d.fixed === n)}
                  onClick={() => run("select", n)}
                >
                  {!scored && d.fixed === n
                    ? "已锁定"
                    : d.node === n
                      ? "锁定"
                      : "切换"}
                </Button>
              </div>
            ))}
          </div>
        </DialogContent>
      </Dialog>
    </section>
  );
}
