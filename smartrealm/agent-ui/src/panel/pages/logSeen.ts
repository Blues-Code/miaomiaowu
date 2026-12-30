import type { LogEntryItem } from '../../shared/types';

/** 日志时间，形如「2026-12-30 16:40:37」，可以直接比较先后；没带日期的日志返回空。 */
const stamp = (l?: LogEntryItem) => (l?.date && l.time ? `${l.date} ${l.time}` : '');

/** 最新一条的时间。输入新的在前。 */
export const newestStamp = (events: LogEntryItem[]) => stamp(events.find((l) => stamp(l)));

/** 上次看过之后新出现的异常。同一种问题反复出现只算一条。 */
export function unseenErrors(events: LogEntryItem[], seen: string): number {
  return new Set(events.filter((l) => l.level === 'err' && stamp(l) > seen).map((l) => `${l.module}|${l.title}`)).size;
}
