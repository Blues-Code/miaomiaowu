import { useState } from "react";
import s from "./route-view.module.css";
import { ChevronDown } from "lucide-react";
import type { Device } from "./route-controls";

export type Score = {
  until?: number;
  effective?: number;
  periodCount?: number;
  count: number;
  failed: number;
  median: number | null;
  p95: number | null;
  spread: number | null;
  speed: number;
  stable: number;
  combined?: number;
  reason: string;
  last: number;
};
type Metric = "speed" | "stable" | "combined";
const ms = (n: number | null) => (n === null ? "—" : n + " ms");
const percent = (s: Score) => ((1 - s.failed / s.count) * 100).toFixed(1) + "%";
export function RouteRanking({ d }: { d: Device }) {
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [order, setOrder] = useState<Metric>("combined");
  const [metric, setMetric] = useState<Metric>("combined");
  if (d.scoreError)
    return (
      <p role="alert" className="mt-4 text-destructive">
        评分记录暂不可用
      </p>
    );
  if (!d.scores) return null;
  const rows = Object.entries(d.scores);
  const sorted = (k: Metric) =>
    [...rows].sort(
      ([a, x], [b, y]) =>
        (y[k] ?? -1) - (x[k] ?? -1) ||
        x.failed / x.count - y.failed / y.count ||
        (x.median ?? Infinity) - (y.median ?? Infinity) ||
        a.localeCompare(b),
    );
  const eligible = rows.filter(([, s]) => !s.reason);
  const rounds = Math.max(...rows.map(([, s]) => s.count), 0);
  const keys = { combined: "综合", speed: "低延迟", stable: "最稳定" };
  const list = sorted(metric)
    .filter(([, x]) => !x.reason && x[metric] != null)
    .slice(0, 5);
  return (
    <div className={s.rank} data-open={open ? "true" : "false"}>
      <button
        type="button"
        className={s.disclosure}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <strong>本机 Top 5</strong>
        <span>{eligible.length} 条参评</span>
        <ChevronDown size={17} />
      </button>
      <div className={s.rankShell} data-open={open ? "true" : "false"} aria-hidden={!open}>
        <div className={s.rankClip}>
          <div className={s.rankBody}>
      <div className={s.tabline}>
        <div className={s.tabs}>
          {(Object.keys(keys) as Metric[]).map((k) => (
            <button
              key={k}
              aria-pressed={metric === k}
              onClick={() => setMetric(k)}
            >
              {keys[k]}
            </button>
          ))}
        </div>
        <div className={s.legend}>
          {metric !== "stable" && (
            <span>
              <i style={{ background: "var(--h0)" }} />
              {metric === "combined" ? "延迟 65%" : "速度分"}
            </span>
          )}
          {metric !== "speed" && (
            <span>
              <i style={{ background: "var(--h1)" }} />
              {metric === "combined" ? "稳定 35%" : "稳定分"}
            </span>
          )}
        </div>
      </div>
      {list.length ? (
        <>
          <div className={s.topHead}>
            <span>#</span>
            <span>中转节点</span>
            <span>得分构成</span>
            <span>{metric === "stable" ? "波动" : "中位延迟"}</span>
            <span>可用率</span>
            <span>得分</span>
          </div>
          {list.map(([name, v], i) => {
            const green =
              metric === "speed"
                ? 0
                : metric === "stable"
                  ? v.stable
                  : v.stable * 0.35;
            const blue = Math.max(0, v[metric]! - green);
            return (
              <div key={name} className={s.topRow}>
                <span>{String(i + 1).padStart(2, "0")}</span>
                <div className={s.topName}>
                  <span title={name}>
                    {name.replace(/^(WgetCloud|JMS)-/, "$1 · ")}
                  </span>
                  {name === d.node && <em>当前</em>}
                </div>
                <div
                  className={s.track}
                  title={
                    metric === "combined"
                      ? "延迟贡献 " +
                        blue.toFixed(2) +
                        " · 稳定贡献 " +
                        green.toFixed(2)
                      : keys[metric]
                  }
                >
                  <i style={{ background: "var(--h0)", width: blue + "%" }} />
                  <i style={{ background: "var(--h1)", width: green + "%" }} />
                </div>
                <span>{ms(metric === "stable" ? v.spread : v.median)}</span>
                <span>{percent(v)}</span>
                <b>{v[metric]?.toFixed(2)}</b>
              </div>
            );
          })}
        </>
      ) : (
        <p className="py-4">暂无可排名节点，至少需要 5 个不同分钟的样本。</p>
      )}
      <div className={s.bottom}>
        <span>
          近 24 小时 · 已采集 {rounds} 轮 · {eligible.length}/{d.routes?.length}{" "}
          条参评
        </span>
        <button
          className={s.more}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "收起全部评分" : "全部节点评分"}
          <ChevronDown size={14} />
        </button>
      </div>
      {expanded && (
        <div className="mt-4 max-h-96 overflow-auto rounded-lg border bg-background">
          <table className="w-full whitespace-nowrap text-right text-xs tabular-nums">
            <thead className="sticky top-0 bg-background">
              <tr>
                {[
                  "节点",
                  "样本",
                  "失败",
                  "可用率",
                  "中位 ms",
                  "P95 ms",
                  "波动 ms",
                ].map((t, i) => (
                  <th
                    key={t}
                    scope="col"
                    className={"p-3 " + (i ? "" : "text-left")}
                  >
                    {t}
                  </th>
                ))}
                {(["speed", "stable", "combined"] as const).map((k) => (
                  <th key={k} className="p-3">
                    <button onClick={() => setOrder(k)}>
                      {k === "speed"
                        ? "速度分"
                        : k === "combined"
                          ? "综合分"
                          : "稳定分"}
                      {order === k ? " ↓" : ""}
                    </button>
                  </th>
                ))}
                <th className="p-3">参评</th>
              </tr>
            </thead>
            <tbody>
              {sorted(order).map(([name, s]) => (
                <tr key={name} className="border-t">
                  <td className="p-3 text-left">{name}</td>
                  {[
                    s.count,
                    s.failed,
                    percent(s),
                    s.median ?? "—",
                    s.p95 ?? "—",
                    s.spread ?? "—",
                    s.speed.toFixed(1),
                    s.stable.toFixed(1),
                    s.combined?.toFixed(2) ?? "—",
                    s.reason || "是",
                  ].map((v, i) => (
                    <td key={i} className="p-3">
                      {v}
                    </td>
                  ))}
                </tr>
              ))}
              {d.routes
                ?.filter((n) => !d.scores?.[n])
                .map((name) => (
                  <tr key={name}>
                    <td className="p-3 text-left">{name}</td>
                    <td colSpan={10} className="p-3">
                      待采集
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      )}
      <details className="mt-3 text-xs leading-6 text-muted-foreground">
        <summary className="cursor-pointer">评分规则与入榜条件</summary>
        <p>
          每条线路每分钟取首次探测。失败计入可用率，不当作 0 ms。速度分 = 100 ÷
          (1 + 中位延迟 / 1000)；稳定分 = 100 × 可用率² ÷ (1 + 波动 /
          100)。波动为成功样本的 P95 − P5，单位 ms。
        </p>
        <p>
          至少 5 轮，采样数达到本机最多样本数的 80%，可用率 ≥
          90%，最近计分样本在 3
          分钟内且成功。分数越高越好，样本少时排名仅供参考。
        </p>
        <p>
          综合分 = 65 × 最快有效延迟 ÷ 本节点有效延迟 + 0.35 ×
          稳定分，偏好供应商加 1 分，上限 100 分。同一时段满 10
          个成功样本后，有效延迟取该时段中位数的 60% 加全天中位数的 40%。
          评分择优模式下，连续 3 轮领先至少 4 分（波动大时 6
          分）且当前节点已使用 10 分钟才切换，故障除外。手动选择优先。
        </p>
      </details>
          </div>
        </div>
      </div>
    </div>
  );
}
