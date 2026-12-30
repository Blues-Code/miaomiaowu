import { describe, expect, it } from 'vitest';
import type { LogEntryItem } from '../../shared/types';
import { newestStamp, unseenErrors } from './logSeen';

const ev = (time: string, title: string, level = 'err', date = '2026-12-30'): LogEntryItem => ({ date, time, title, level, module: 'mesh' });
const events = [ev('16:42:00', '组网异常'), ev('16:41:00', '出口线路已同步', 'ok'), ev('16:40:37', '组网异常'), ev('16:40:27', '更新失败'), ev('23:00:00', '更新失败', 'err', '2026-12-29')];

describe('日志角标', () => {
  it('同一种异常只算一条', () => expect(unseenErrors(events, '')).toBe(2));
  it('看过的不再计数', () => {
    expect(unseenErrors(events, newestStamp(events))).toBe(0);
    expect(unseenErrors(events, '2026-12-30 16:40:30')).toBe(1);
  });
  it('看过之后又有新的才出现', () => expect(unseenErrors([ev('16:50:00', '更新失败'), ...events], newestStamp(events))).toBe(1));
  it('没有日志时不报错', () => expect([newestStamp([]), unseenErrors([], '')]).toEqual(['', 0]));
});
