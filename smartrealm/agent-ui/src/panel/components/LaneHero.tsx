import type { ReactNode } from 'react';
import { LaneActivity } from './LaneActivity';
import { fmtRate } from '../../shared/format';
import type { LaneView } from '../pages/lanes';

const H = 270;
const END_Y: Record<number, number[]> = { 2: [84, 188], 3: [58, 136, 214] };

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
        <LaneActivity lanes={lanes} heights={ys.map(y => y / H)} showSources={showSources} />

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
