import type { ReactNode } from 'react';
import { LaneActivity } from './LaneActivity';
import { fmtRate } from '../../shared/format';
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
  showSources: boolean;
  details: Record<LaneView['id'], LaneDetail>;
  /** 左上角的提醒。 */
  alerts: ReactNode;
  power: ReactNode;
  /** 底部一行。 */
  footer: ReactNode;
}

export function LaneHero({ lanes, showSources, details, alerts, power, footer }: LaneHeroProps) {
  const ys = END_Y[lanes.length] || END_Y[3];
  return (
    <section className="lane-hero" aria-label="线路状态">
      <div className="lane-stage">
        <svg className="lane-flow" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-label="实时线路流量">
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
            <path key={l.id} className={`lane-ribbon ${l.status}${l.status === 'flow' && !l.traffic?.up && !l.traffic?.down ? ' quiet' : ''}`} d={lanePath(ys[i])} stroke={`url(#lane-${l.id})`} style={{ strokeWidth: l.width }} />
          ))}
          <LaneActivity lanes={lanes} paths={ys.map(lanePath)} showSources={showSources} />
        </svg>

        <div className="lane-alerts">{alerts}</div>
        {power}

        {lanes.map((l, i) => (
          <div key={l.id} className={`lane-end ${l.status}`} style={{ top: `${(ys[i] / H) * 100}%` }}>
            <div className="lane-end-main">
              <small>
                <i className={`lane-key tone-${l.tone}`} />
                <span>{l.title} · {l.scope}</span>
              </small>
              <div className="lane-end-name">{details[l.id].name}</div>
              <div className="lane-end-note">{details[l.id].note}</div>
            </div>
            <div className="lane-readout">
              <span className="lane-end-num">
                {l.status === 'blocked' ? <em>已熔断</em> : l.value === null ? '—' : <>{l.value}<i>{l.unit}</i></>}
              </span>
              {l.status === 'flow' && (
                <div className="lane-rate">
                  <span>↓ {l.traffic ? fmtRate(l.traffic.down) : '—'}</span>
                  <span>↑ {l.traffic ? fmtRate(l.traffic.up) : '—'}</span>
                </div>
              )}
            </div>
          </div>
        ))}
      </div>
      {footer}
    </section>
  );
}
