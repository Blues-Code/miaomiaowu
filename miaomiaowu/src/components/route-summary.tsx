import { useState } from "react";
import { ChevronDown, Network, ShieldCheck, ShieldAlert } from "lucide-react";
import type { Device } from "./route-controls";
import type { Status } from "./monitor";
import s from "./route-view.module.css";
import { SR_TARGET_IP } from "@/lib/smartrealm-config";

function pretty(name: string) {
  return name.replace(/^(WgetCloud|JMS)-/, "$1 · ");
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
          {d.displayName || d.alias || "Mac"}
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
    { name: string; users: number; scores: number[] }
  >();
  function group(name: string) {
    const row = groups.get(name) ?? { name, users: 0, scores: [] };
    groups.set(name, row);
    return row;
  }
  const fresh = devices.filter((d) => now - d.received <= 130);
  let voters = 0;
  for (const device of fresh) {
    group(device.node).users++;
    if (device.ip !== SR_TARGET_IP) continue;
    let participated = false;
    for (const [name, v] of Object.entries(device.scores ?? {})) {
      if (v.reason || v.combined == null || now - v.last > 180) continue;
      group(name).scores.push(v.combined);
      participated = true;
    }
    if (participated) voters++;
  }
  const rows = [...groups.values()].map(({ name, users, scores }) => ({
    name,
    users,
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
  const [all, setAll] = useState(false);
  const { rows, voters, total } = fleetRows(
    Object.values(live.clients).flatMap((c) => c.devices ?? []),
    Math.max(live.time, Date.now() / 1000),
  );
  const used = rows.filter((r) => r.users).sort((a, b) => b.users - a.users);
  const scored = rows.filter((r) => r.mean != null);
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
        <div className={s.columns}>
          <div className={s.usage}>
            <div>当前使用分布</div>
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
            <div className={s.stacks}>
              {used.map((r, i) => (
                <div key={r.name}>
                  <i style={{ background: "var(--h" + (i % 5) + ")" }} />
                  <span>{pretty(r.name)}</span>
                  <b>{r.users} 台</b>
                </div>
              ))}
            </div>
          </div>
          <div className={s.board}>
            <div className={s.grid}>
              <span>节点</span>
              <span>在用</span>
              <span>参评</span>
              <span>平均分</span>
            </div>
            {(all ? scored : scored.slice(0, 5)).map((r, i) => (
              <div key={r.name} className={s.grid}>
                <span title={r.name}>
                  <em>{String(i + 1).padStart(2, "0")}</em>
                  {pretty(r.name)}
                </span>
                <span>{r.users} 台</span>
                <span>{r.count} 台</span>
                <b>{r.mean!.toFixed(2)}</b>
              </div>
            ))}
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
      ) : (
        <p>暂无近期设备上报</p>
      )}
    </section>
  );
}
