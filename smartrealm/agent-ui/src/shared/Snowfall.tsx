import type { CSSProperties } from 'react';
import type { AgentState } from './types';
import './snowfall.css';

export function snowEnabled(state: AgentState | null) {
  return state?.atmosphere?.enabled !== false;
}

export function Snowflake() {
  return (
    <svg aria-hidden="true" width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 2v20M3.34 7l17.32 10M3.34 17l17.32-10M9.6 4l2.4 2.4L14.4 4M9.6 20l2.4-2.4 2.4 2.4M4 10l3-1-.7-3.1M4 14l3 1-.7 3.1M20 10l-3-1 .7-3.1M20 14l-3 1 .7 3.1" />
    </svg>
  );
}

// 每个窗口只生成一次。分列撒开，负延时错开高度，切页和状态轮询不重置。
const flakes = Array.from({ length: 96 }, (_, i) => {
  const crystal = i % 8 === 0;
  const depth = Math.random();
  const duration = 36 - depth * 19;
  const style = {
    left: ((i % 11 + Math.random()) / 11) * 100 + '%',
    fontSize: crystal ? 9 + depth * 6 : 1.6 + depth * 2.6,
    opacity: (crystal ? 0.32 : 0.17) + depth * 0.22,
    '--drift': (i % 3 === 0 ? -1 : 1) * (9 + depth * 25) + 'px',
    animationDuration: duration + 's',
    animationDelay: -Math.random() * duration + 's',
  } as CSSProperties;
  return <i key={i} style={style}>{crystal && <Snowflake />}</i>;
});

export function Snowfall({ state, visible }: { state: AgentState | null; visible: boolean }) {
  if (!visible || !state || state.needsEnroll || !snowEnabled(state)) return null;
  return <div className="snowfall" aria-hidden="true">{flakes}</div>;
}
