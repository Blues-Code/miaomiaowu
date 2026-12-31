import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { fmtRate } from '../../shared/format';
import { sourceShares, type LaneId, type LaneView, type SourceShare } from '../pages/lanes';
import { createRibbonRenderer, rowPosition } from './laneRibbon';
import './laneActivity.css';

interface ActivityProps {
  lanes: LaneView[];
  heights: number[];
  showSources: boolean;
  mini?: boolean;
}

interface Selection {
  lane: LaneId;
  source?: string;
}

// 采样只提供进程名或主机名。用本地图形和首字标识，不把来源发给图标服务。
function SourceGlyph({ name }: { name: string }) {
  const symbol = /safari|chrome|firefox|msedge|browser|浏览器/i.test(name)
    ? <><circle cx="12" cy="12" r="9" /><path d="m8 16 2-6 6-2-2 6z" fill="currentColor" /></>
    : /cloud|drive|网盘|云盘/i.test(name)
      ? <path d="M6 18a4 4 0 0 1 0-8 6 6 0 0 1 11-1 4.5 4.5 0 1 1 1 9z" fill="currentColor" />
      : /mail|outlook|邮件/i.test(name)
        ? <><rect x="3" y="5" width="18" height="14" rx="3" /><path d="m4 7 8 6 8-6" /></>
        : null;
  return <span className="source-icon">{symbol
    ? <svg viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.6" fill="none">{symbol}</svg>
    : Array.from(name)[0]?.toUpperCase()}</span>;
}

function Meter({ down, rate, part }: { down?: boolean; rate: number; part: number | null }) {
  const [value, unit] = fmtRate(rate).split(' ');
  const pct = part === null ? '—' : part > 0 && part < .005 ? '<1%' : Math.round(part * 100) + '%';
  return (
    <span className={down ? 'source-meter down' : 'source-meter up'}>
      <svg viewBox="0 0 16 16" aria-label={down ? '下载' : '上传'}>
        <path d="M8 2v12m-5-5 5 5 5-5" />
      </svg>
      <span>{value} <small>{unit}</small></span>
      <span className="source-scale"><i style={{ width: 100 * (part ?? 0) + '%' }} /></span>
      <span className="source-percent">{pct}</span>
    </span>
  );
}

function SourceReading({ row }: { row: SourceShare }) {
  return (
    <>
      <span className="source-hub" aria-hidden="true">
        <svg className="source-arc" viewBox="0 0 64 64">
          <circle cx="32" cy="32" r="30" />
          <circle cx="32" cy="32" r="30" pathLength="100" strokeDasharray={`${100 * row.part} 100`} />
        </svg>
        <SourceGlyph name={row.name} />
      </span>
      <span className="source-reading">
        <span className="source-heading">
          <b>{row.name}</b><span><small>总占比</small> {row.percent || '<1'}%</span>
        </span>
        <Meter down rate={row.down} part={row.download} />
        <Meter rate={row.up} part={row.upload} />
      </span>
    </>
  );
}

export function LaneActivity({ lanes, heights, showSources, mini = false }: ActivityProps) {
  const root = useRef<HTMLDivElement>(null);
  const renderer = useRef<ReturnType<typeof createRibbonRenderer> | null>(null);
  const [preview, setPreview] = useState<Selection>();
  const [pinned, setPinned] = useState<Selection>();
  const current = preview ?? pinned;
  const selected = lanes.find(l => l.id === current?.lane && l.status === 'flow');
  const t = selected?.traffic;
  const sources = sourceShares(t, showSources);
  const focus = sources.find(r => r.name === current?.source)?.name;
  const unavailable = !t ? '暂未取得线路速率' : !showSources ? '监控已暂停，不显示来源'
    : !t.up && !t.down ? '当前没有流量' : '暂无来源明细';

  useLayoutEffect(() => {
    const painter = createRibbonRenderer(root.current!);
    renderer.current = painter;
    return () => painter.dispose();
  }, []);
  useLayoutEffect(() => {
    renderer.current?.update({ lanes, heights, mini, selected, sources, focus });
  });

  function close() {
    setPreview(undefined);
    setPinned(undefined);
  }
  function toggle(lane: LaneId, source?: string) {
    setPreview(undefined);
    setPinned(pinned?.lane === lane && pinned.source === source ? undefined : { lane, source });
  }

  useEffect(() => {
    if (!selected) { close(); return; }
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [selected?.id]);
  // 暂停监控或来源掉出前三后，不应把固定高亮转移到同一排名的另一个应用。
  useEffect(() => {
    const clearMissing = (s?: Selection) => {
      if (!s) return;
      const lane = lanes.find(l => l.id === s.lane && l.status === 'flow');
      if (!lane) return;
      return s.source && (!showSources || !lane.traffic?.sources?.some(r => r.name === s.source))
        ? { lane: s.lane } : s;
    };
    setPreview(clearMissing);
    setPinned(clearMissing);
  }, [lanes, showSources]);

  function sourceEvents(source: string) {
    const lane = selected!.id;
    return {
      // 展开时命中区会移到原指针下方；等鼠标真的移动再聚焦，避免误选中间一条。
      onPointerMove: () => {
        if (focus !== source) setPreview({ lane, source });
      },
      onPointerLeave: () => setPreview(pinned?.lane === lane ? undefined : { lane }),
      onClick: () => toggle(lane, source),
    };
  }

  return (
    <div ref={root} className={`lane-activity${selected ? ' inspecting tone-' + selected.tone : ''}${mini ? ' compact' : ''}`}
      onPointerLeave={() => setPreview(undefined)}
      onClick={e => { if (e.target === e.currentTarget) close(); }}
      onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setPreview(undefined); }}>
      <canvas aria-hidden="true" />
      <svg className="ribbon-hits" aria-label="实时线路流量">
        {lanes.map(l => l.status === 'flow' && (
          <path key={l.id} data-lane={l.id} className="lane-hit" strokeWidth={Math.max(mini ? 16 : 24, l.width * (mini ? .4 : 1))}
            role="button" tabIndex={0} aria-label={l.title + '流量来源'} aria-pressed={pinned?.lane === l.id}
            onPointerEnter={() => setPreview({ lane: l.id })} onFocus={() => setPreview({ lane: l.id })}
            onClick={() => toggle(l.id)}
            onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(l.id); } }} />
        ))}
        {sources.map((r, k) => (
          <path key={r.name} data-arm={k} className="lane-hit" strokeWidth={mini ? 10 : 18}
            aria-hidden="true" {...sourceEvents(r.name)} />
        ))}
      </svg>
      {selected && (
        <>
          <div className="source-summary">
            <b><i className="lane-key" />{selected.title}</b>
            <span className="source-exit">{selected.name}</span>
            {t && <><span className="source-count">{t.connections} 条连接</span>
              <span>↓ {fmtRate(t.down)}</span><span>↑ {fmtRate(t.up)}</span></>}
            <button type="button" aria-label="收起流量来源" onClick={close}>×</button>
          </div>
          {sources.length === 0 && <span className="source-empty">{unavailable}</span>}
          {sources.map((row, k) => (
            <button type="button" key={row.name} className={`source-row${focus ? row.name === focus ? ' chosen' : ' muted' : ''}`}
              style={{ top: rowPosition(k, sources.length) * 100 + '%' }}
              aria-pressed={pinned?.lane === selected.id && pinned.source === row.name}
              onFocus={() => setPreview({ lane: selected.id, source: row.name })}
              {...sourceEvents(row.name)}>
              <SourceReading row={row} />
            </button>
          ))}
        </>
      )}
    </div>
  );
}
