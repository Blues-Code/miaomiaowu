import { useState } from 'react';
import { createPortal } from 'react-dom';
import { fmtRate } from '../../shared/format';
import { laneIntensity, type LaneView } from '../pages/lanes';
import './laneActivity.css';

// 120 是各档光点间距的公倍数。每轮走满 120 × scale 像素，首尾相接；上行沿路径，下载反向。
function FlowDots({ lane, path, scale }: { lane: LaneView; path: string; scale: number }) {
  const rate = lane.traffic;
  if (!rate) return null;
  const offset = rate.up && rate.down ? Math.min(6, lane.width * 0.18) * scale : 0;
  return (['down', 'up'] as const).map((dir) => {
    if (!rate[dir]) return null;
    const level = laneIntensity(rate[dir]);
    const gap = (level < .15 ? 60 : level < .4 ? 40 : level < .7 ? 24 : 15) * scale;
    const length = (0.2 + 3.5 * level) * scale;
    return (
      <path
        key={dir}
        d={path}
        className={`lane-dots ${dir}`}
        transform={`translate(0 ${dir === 'down' ? -offset : offset})`}
        strokeDashoffset={120 * scale}
        strokeDasharray={`${length} ${gap - length}`}
        strokeWidth={(2.4 + level) * Math.sqrt(scale)}
        style={{ opacity: (dir === 'down' ? .8 : .6) + level * .2 }}
      />
    );
  });
}

interface Hover {
  id: LaneView['id'];
  x: number;
  y: number;
}

function TrafficTip({ lane, anchor, showSources }: { lane: LaneView; anchor: Hover; showSources: boolean }) {
  const t = lane.traffic;
  const left = Math.max(8, Math.min(window.innerWidth - 292, anchor.x - 142));
  const above = anchor.y + 244 > window.innerHeight;
  const top = anchor.y + (above ? -1 : 1) * (Math.max(24, lane.width) / 2 + 12);
  return createPortal(
    <div id="lane-tip" role="tooltip" className="lane-tip" style={{ left, top, transform: above ? 'translateY(-100%)' : undefined }}>
      <div className="lane-tip-head">
        <i className={`lane-key tone-${lane.tone}`} />
        <b>{lane.title}</b>
        {t && <span>{t.connections} 条连接</span>}
      </div>
      {t ? (
        <>
          <div className="lane-tip-rates">
            <span>↓ 下载 <b>{fmtRate(t.down)}</b></span>
            <span>↑ 上传 <b>{fmtRate(t.up)}</b></span>
          </div>
          {!showSources ? '监控已暂停，不显示来源' : !t.up && !t.down ? '当前没有流量' : (
            <>
              <div className="lane-tip-row"><span>主要来源</span><span>下载</span><span>上传</span></div>
              {t.sources?.map((src) => (
                <div className="lane-tip-row source" key={src.name}>
                  <span>{src.name}</span><span>{fmtRate(src.down)}</span><span>{fmtRate(src.up)}</span>
                </div>
              ))}
            </>
          )}
        </>
      ) : '暂未取得线路速率'}
    </div>,
    document.body,
  );
}

interface ActivityProps {
  lanes: LaneView[];
  paths: string[];
  showSources: boolean;
  scale?: number;
}

/** 主窗口与菜单栏小窗共用同一套流量方向、来源和键盘交互。 */
export function LaneActivity({ lanes, paths, showSources, scale = 1 }: ActivityProps) {
  const [hover, setHover] = useState<Hover | null>(null);
  const selected = lanes.find((lane) => lane.id === hover?.id && lane.status === 'flow');
  return (
    <>
      {lanes.map((l, i) => <FlowDots key={l.id} lane={l} path={paths[i]} scale={scale} />)}
      {lanes.map((l, i) => l.status === 'flow' && (
        <path
          key={l.id} d={paths[i]} className="lane-hit" strokeWidth={Math.max(16, 24 * scale, l.width * scale)}
          role="img" tabIndex={0} aria-label={`${l.title}流量来源`}
          aria-describedby={selected === l ? 'lane-tip' : undefined}
          onPointerEnter={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            // 优先把浮层放在彩带内，避开右边的线路读数。
            const x = scale < 1 ? window.innerWidth / 2 : Math.min(rect.right - 114, Math.max(rect.left + 208, e.clientX));
            setHover({ id: l.id, x, y: e.clientY });
          }}
          onPointerLeave={() => setHover(null)}
          onFocus={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            setHover({ id: l.id, x: rect.left + rect.width * .7, y: rect.top + rect.height / 2 });
          }}
          onBlur={() => setHover(null)}
          onKeyDown={(e) => { if (e.key === 'Escape') e.currentTarget.blur(); }}
        />
      ))}
      {hover && selected && <TrafficTip lane={selected} anchor={hover} showSources={showSources} />}
    </>
  );
}
