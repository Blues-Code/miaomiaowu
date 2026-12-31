import type { AgentState } from '../shared/types';
import { LaneActivity } from '../panel/components/LaneActivity';
import { useLaneTraffic } from '../panel/pages/useLaneTraffic';
import { PowerText, powerLook } from '../shared/power';
import { laneViews, type LaneView } from '../panel/pages/lanes';

/** 画布坐标，和小窗的实际像素一致（小窗固定 380 宽，不会拉伸）。 */
const W = 356;
const H = 128;
const START = { x: 54, y: 50 };
const END_X = 158;
/** 每条线终点的高度，按线路数量取。 */
const END_Y: Record<number, number[]> = { 2: [38, 90], 3: [24, 64, 104] };
/** 主窗口的彩带最粗 54，小窗按比例缩小。 */
const SCALE = 0.4;

function lanePath(endY: number): string {
  return `M${START.x} ${START.y}C${START.x + 52} ${START.y} ${START.x + 50} ${endY} ${END_X} ${endY}`;
}

/** 线路名称下面的数字：熔断写明，没有数据就留空，不猜。 */
function laneValue(l: LaneView) {
  if (l.status === 'blocked') return <em>已熔断</em>;
  if (l.value === null) return null;
  return (
    <>
      {l.value}
      <i>{l.unit === '条连接' ? '条' : l.unit}</i>
    </>
  );
}

interface LaneMiniProps {
  state: AgentState;
  visible: boolean;
  busy: boolean;
  powerTip: string;
  busyText: string;
  speedText: string;
  onPower: () => void;
  onCopyExitIP: () => void;
}

/** 小窗顶部的主视觉：电源键连出几条线路，数据和主窗口总览用同一份推导。 */
export function LaneMini({ state, visible, busy, powerTip, busyText, speedText, onPower, onCopyExitIP }: LaneMiniProps) {
  const snapshot = useLaneTraffic(state, visible);
  const lanes = laneViews(state, snapshot);
  const look = powerLook({ online: !!state.online, busy, blocked: !!state.core?.exitGuardBlocked });
  const ys = END_Y[lanes.length] || END_Y[3];
  return (
    <div className="lanes" style={{ height: H }}>
      <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} aria-label="实时线路流量">
        <defs>
          {lanes.map((l) => (
            <linearGradient key={l.id} id={`pop-${l.id}`} gradientUnits="userSpaceOnUse" x1="70" y1="0" x2={END_X} y2="0">
              <stop offset="0" className={`lane-stop ${l.status} tone-${l.tone}`} stopOpacity="0.15" />
              <stop offset="0.6" className={`lane-stop ${l.status} tone-${l.tone}`} stopOpacity="0.8" />
              <stop offset="1" className={`lane-stop ${l.status} tone-${l.tone}`} />
            </linearGradient>
          ))}
        </defs>
        {lanes.map((l, i) => (
          <path
            key={l.id}
            className={`lane-ribbon ${l.status}`}
            d={lanePath(ys[i])}
            stroke={`url(#pop-${l.id})`}
            strokeWidth={l.status === 'flow' ? Math.max(2, l.width * SCALE) : 1.6}
          />
        ))}
        <LaneActivity lanes={lanes} paths={ys.map(lanePath)} showSources={!!snapshot?.showSources} scale={SCALE} />
      </svg>

      <button
        type="button"
        className={`power-btn is-${look}`}
        style={{ left: START.x - 32, top: START.y - 32 }}
        disabled={busy}
        aria-label={powerTip}
        onClick={onPower}
      >
        {busy ? (
          <span className="task-spin" />
        ) : (
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 4v8M7.2 7a7.2 7.2 0 1 0 9.6 0" />
          </svg>
        )}
      </button>
      <PowerText look={look} busyText={busyText} builtin={state.core?.mode === 'builtin'} sub={speedText} />

      {lanes.map((l, i) => (
        <div key={l.id} className={`lane-end ${l.status}`} style={{ top: ys[i] }}>
          <div className="lane-main">
            <small>
              <i className={`lane-key tone-${l.tone}`} />
              {l.title}
            </small>
            {/* 三条线路齐全时，第一条的名称就是固定出口 IP，可以点击复制 */}
            {l.id === 'guard' && lanes.length === 3 && state.exitIP ? (
              <button type="button" className="lane-name copy" title="点击复制固定出口 IP" onClick={onCopyExitIP}>
                {l.name}
              </button>
            ) : (
              <span className="lane-name" title={l.name}>
                {l.status === 'idle' ? '未使用' : l.name}
              </span>
            )}
          </div>
          <span className="lane-num">{laneValue(l)}</span>
        </div>
      ))}
    </div>
  );
}
