import type { ReactNode } from 'react';
import type { LaneView } from '../pages/lanes';

/** 画布坐标系。横向随窗口拉伸，线宽不跟着变（non-scaling-stroke），所以窗口多宽都不会变形。 */
const W = 944;
const H = 270;
const START = { x: 116, y: 136 };
const END_X = 540;
/** 每条线终点的高度，按线路数量取。 */
const END_Y: Record<number, number[]> = { 2: [84, 188], 3: [58, 136, 214] };

function lanePath(endY: number): string {
  return `M${START.x} ${START.y}C${START.x + 190} ${START.y} ${START.x + 210} ${endY} ${END_X} ${endY}`;
}

export interface LaneDetail {
  /** 主名称的内容，可以是可点的按钮。 */
  name: ReactNode;
  /** 第三行小字。 */
  note: ReactNode;
}

interface LaneHeroProps {
  lanes: LaneView[];
  details: Record<LaneView['id'], LaneDetail>;
  /** 左上角的提醒。 */
  alerts: ReactNode;
  power: ReactNode;
  /** 底部一行。 */
  footer: ReactNode;
}

/** 总览主视觉：电源键连出几条线路，越粗表示当前连接越多。 */
export function LaneHero({ lanes, details, alerts, power, footer }: LaneHeroProps) {
  const ys = END_Y[lanes.length] || END_Y[3];
  return (
    <section className="lane-hero" aria-label="线路状态">
      <div className="lane-stage">
        <svg className="lane-flow" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
          <defs>
            {lanes.map((l) => (
              <linearGradient key={l.id} id={`lane-${l.id}`} gradientUnits="userSpaceOnUse" x1="150" y1="0" x2={END_X} y2="0">
                <stop offset="0" className={`lane-stop ${l.status} tone-${l.tone}`} stopOpacity="0.12" />
                <stop offset="0.55" className={`lane-stop ${l.status} tone-${l.tone}`} stopOpacity="0.75" />
                <stop offset="1" className={`lane-stop ${l.status} tone-${l.tone}`} />
              </linearGradient>
            ))}
          </defs>
          {lanes.map((l, i) => (
            <path key={l.id} className={`lane-ribbon ${l.status}`} d={lanePath(ys[i])} stroke={`url(#lane-${l.id})`} style={{ strokeWidth: l.width }} />
          ))}
          {lanes.map((l, i) =>
            l.status === 'flow' ? <path key={l.id} className={`lane-dots${i ? ' slow' : ''}`} d={lanePath(ys[i])} /> : null,
          )}
        </svg>

        <div className="lane-alerts">{alerts}</div>
        {power}

        {lanes.map((l, i) => (
          <div key={l.id} className={`lane-end ${l.status}`} style={{ top: `${(ys[i] / H) * 100}%` }}>
            <div className="lane-end-main">
              <small>
                <i className={`lane-key tone-${l.tone}`} />
                {l.title} · {l.scope}
              </small>
              <div className="lane-end-name">{details[l.id].name}</div>
              <div className="lane-end-note">{details[l.id].note}</div>
            </div>
            <span className="lane-end-num">
              {l.status === 'blocked' ? <em>已熔断</em> : l.value === null ? '—' : <>{l.value}<i>{l.unit}</i></>}
            </span>
          </div>
        ))}
      </div>
      {footer}
    </section>
  );
}
