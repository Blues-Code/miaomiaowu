import { useMemo, useState, type ReactNode } from 'react';
import { fmtDateLabel } from '../../shared/format';
import type { LogEntryItem } from '../../shared/types';
import { groupEvents, type EventRow } from '../pages/logGroups';

/** 每类事件一个图标，不用读字也能扫出是哪一类。 */
const ICONS: Record<string, ReactNode> = {
  proxy: <path d="M4 8h13l-3-3M20 16H7l3 3" />,
  remote: <path d="M3 5h18v11H3zM9 20h6M12 16v4" />,
  mesh: <path d="M6 8.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM18 8.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM12 20.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM8.5 6h7M7.3 8.2l3.5 7.5M16.7 8.2l-3.5 7.5" />,
  security: <path d="M12 3l7.5 3v5.5c0 4.6-3.1 8-7.5 9.5-4.4-1.5-7.5-4.9-7.5-9.5V6z" />,
  upgrade: <path d="M12 19V6M6.5 11.5L12 6l5.5 5.5" />,
  system: <path d="M12 8v4.5l3 2M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z" />,
};
const ALERT_ICON = <path d="M12 8v5M12 16.5v.01M10.3 4.2L2.9 17a2 2 0 0 0 1.7 3h14.8a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0z" />;

export function EventIcon({ event }: { event: LogEntryItem }) {
  const alert = event.level === 'err' || event.level === 'warn';
  return <svg viewBox="0 0 24 24" aria-hidden="true">{alert ? ALERT_ICON : ICONS[event.module || ''] || ICONS.system}</svg>;
}

const LEVEL_CLS: Record<string, string> = { err: ' lv-err', warn: ' lv-warn' };

const rawLinesOf = (l: LogEntryItem) => (l.steps?.length ? l.steps : [l.raw || l.title || '']);
const hhmm = (t?: string) => (t || '').slice(0, 5);

interface RowProps {
  row: EventRow;
  open: boolean;
  onToggle: () => void;
  onCopyText: (txt: string, okMsg: string) => void;
}

function EventRowView({ row, open, onToggle, onCopyText }: RowProps) {
  const l = row.items[0];
  const times = row.items.length;
  const oldest = row.items[times - 1];
  const steps = l.steps?.length || 0;
  const raw = open ? row.items.flatMap(rawLinesOf) : [];
  return (
    <div className={`ev-row${LEVEL_CLS[l.level || ''] || ''}${open ? ' open' : ''}`}>
      <button className="ev-main" type="button" aria-expanded={open} onClick={onToggle}>
        <span className="ev-ico">
          <EventIcon event={l} />
        </span>
        <span className="ev-body">
          <span className="ev-title">
            {l.title || l.raw || ''}
            {times > 1 ? <em>{times} 次</em> : steps > 1 ? <em>{steps} 步</em> : null}
          </span>
          {l.detail ? <span className="ev-detail">{l.detail}</span> : null}
        </span>
        <span className="ev-time">
          {l.time || ''}
          {times > 1 && hhmm(oldest.time) !== hhmm(l.time) ? <small>从 {hhmm(oldest.time)} 起</small> : null}
        </span>
        <span className="ev-chev" aria-hidden="true">›</span>
      </button>
      {open ? (
        <div className="ev-raw selectable">
          <div className="ev-raw-head">
            <span>原始日志{raw.length > 1 ? ` · ${raw.length} 行` : ''}</span>
            <button className="link-btn" type="button" onClick={() => onCopyText(raw.join('\n'), '已复制原始日志')}>
              复制
            </button>
          </div>
          {raw.map((line, i) => (
            <div className="ev-raw-line" key={i}>{line}</div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

interface EventTimelineProps {
  logs: LogEntryItem[];
  onCopyText: (txt: string, okMsg: string) => void;
}

/** 事件动态：按天、按小时分块，块内连着的同类事件合成一行。 */
export function EventTimeline({ logs, onCopyText }: EventTimelineProps) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const hours = useMemo(() => groupEvents(logs), [logs]);
  if (!hours.length) {
    return (
      <div className="ev-timeline">
        <div className="empty-card">
          <div className="empty-title">没有符合条件的事件</div>
          <div className="empty-sub">可以换个分类，或到「原始日志」查看全部输出。</div>
        </div>
      </div>
    );
  }
  return (
    <div className="ev-timeline">
      {hours.map((h) => (
        <section className="ev-hour" key={h.key}>
          {h.newDate ? <h2 className="ev-date">{fmtDateLabel(h.date)}</h2> : null}
          <header className="ev-hour-head">
            <b>{h.range || '时间未知'}</b>
            <span>{h.count} 条</span>
            {h.bad ? <span className="bad">{h.bad} 条异常</span> : null}
          </header>
          <div className="ev-hour-card">
            {h.rows.map((row) => (
              <EventRowView
                key={row.key}
                row={row}
                open={!!open[row.key]}
                onToggle={() => setOpen((prev) => ({ ...prev, [row.key]: !prev[row.key] }))}
                onCopyText={onCopyText}
              />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
