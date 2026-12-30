import type { LogEntryItem } from '../../shared/types';

export interface EventRow {
  key: string;
  /** 合并在一起的同类事件，新的在前。 */
  items: LogEntryItem[];
}

export interface EventHour {
  key: string;
  date: string;
  /** 这一段是当天的第一段，上面要写日期。 */
  newDate: boolean;
  /** 如「15:00 – 16:00」；日志没带时间时为空。 */
  range: string;
  count: number;
  bad: number;
  rows: EventRow[];
}

export const isBad = (l: LogEntryItem) => l.level === 'err' || l.level === 'warn';

const pad = (n: number) => String(n).padStart(2, '0');

function hourRange(time?: string): string {
  const h = Number.parseInt(time || '', 10);
  return Number.isNaN(h) ? '' : `${pad(h)}:00 – ${pad(h + 1)}:00`;
}

/** 事件按小时分段；段内连着出现的同一种事件合成一行，只记次数。输入要求新的在前。 */
export function groupEvents(logs: LogEntryItem[]): EventHour[] {
  const hours: EventHour[] = [];
  for (const l of logs) {
    const date = l.date || '';
    const range = hourRange(l.time);
    let hour = hours[hours.length - 1];
    if (!hour || hour.date !== date || hour.range !== range) {
      hour = { key: `${date} ${range}#${hours.length}`, date, newDate: !hour || hour.date !== date, range, count: 0, bad: 0, rows: [] };
      hours.push(hour);
    }
    hour.count++;
    if (isBad(l)) hour.bad++;
    const head = hour.rows[hour.rows.length - 1]?.items[0];
    if (head && head.title === l.title && head.level === l.level && head.module === l.module) {
      hour.rows[hour.rows.length - 1].items.push(l);
    } else {
      hour.rows.push({ key: '', items: [l] });
    }
  }
  // 用一行里最早的那条当标识：新日志不断进来，已经展开的行不会错位
  const used = new Map<string, number>();
  for (const row of hours.flatMap((h) => h.rows)) {
    const first = row.items[row.items.length - 1];
    const id = `${first.date}|${first.time}|${first.title}`;
    const n = used.get(id) || 0;
    used.set(id, n + 1);
    row.key = n ? `${id}|${n}` : id;
  }
  return hours;
}

/** 每类事件只留一行，按最近一次发生的先后排列。总览用：定时检查每隔几分钟就有一条，逐条列会把别的事挤掉。 */
export function latestByKind(logs: LogEntryItem[], limit: number): EventRow[] {
  const rows = new Map<string, EventRow>();
  for (const l of logs) {
    const key = `${l.module}|${l.level}|${l.title}`;
    const row = rows.get(key);
    if (row) row.items.push(l);
    else rows.set(key, { key, items: [l] });
  }
  return [...rows.values()].slice(0, limit);
}

/** 日志时间转成秒；没带日期或时间时为 0。 */
export function eventUnix(l: LogEntryItem): number {
  const ms = l.date && l.time ? new Date(`${l.date}T${l.time}`).getTime() : 0;
  return Number.isNaN(ms) ? 0 : Math.floor(ms / 1000);
}
