import { describe, expect, it } from 'vitest';
import { eventUnix, groupEvents, latestByKind } from './logGroups';

const ev = (time: string, title: string, level = 'ok', date = '2026-12-30') => ({ date, time, title, level, module: 'mesh' });

describe('groupEvents', () => {
  it('按日期和小时分段，并统计异常', () => {
    const g = groupEvents([ev('15:20:00', 'A'), ev('15:01:00', 'B', 'err'), ev('14:59:00', 'A'), ev('14:58:00', 'A', 'ok', '2026-12-29')]);
    expect(g.map((h) => [h.date, h.range, h.newDate, h.count, h.bad])).toEqual([
      ['2026-12-30', '15:00 – 16:00', true, 2, 1],
      ['2026-12-30', '14:00 – 15:00', false, 1, 0],
      ['2026-12-29', '14:00 – 15:00', true, 1, 0],
    ]);
  });

  it('连着的同类事件合成一行，级别不同不合并', () => {
    const g = groupEvents([ev('15:03:00', 'A'), ev('15:02:00', 'A'), ev('15:01:00', 'A', 'err'), ev('15:00:00', 'A')]);
    expect(g[0].rows.map((r) => r.items.length)).toEqual([2, 1, 1]);
  });

  it('新事件并进来后，行的标识不变', () => {
    const old = [ev('15:02:00', 'A'), ev('15:01:00', 'A')];
    expect(groupEvents([ev('15:03:00', 'A'), ...old])[0].rows[0].key).toBe(groupEvents(old)[0].rows[0].key);
  });

  it('同一秒的同名事件标识不重复；没有时间也能显示', () => {
    const g = groupEvents([ev('15:00:00', 'A'), ev('15:00:00', 'B'), ev('15:00:00', 'A')]);
    expect(new Set(g[0].rows.map((r) => r.key)).size).toBe(3);
    expect(groupEvents([{ title: 'x' }])[0].range).toBe('');
  });
});

describe('latestByKind', () => {
  const logs = [ev('15:09:00', '核验通过'), ev('15:08:00', '连接恢复'), ev('15:06:00', '核验通过'), ev('15:05:00', '连接恢复', 'err'), ev('15:03:00', '核验通过')];

  it('隔开的同类事件也合成一行，最近发生的在前', () => {
    expect(latestByKind(logs, 9).map((r) => [r.items[0].title, r.items[0].level, r.items.length])).toEqual([
      ['核验通过', 'ok', 3],
      ['连接恢复', 'ok', 1],
      ['连接恢复', 'err', 1],
    ]);
  });

  it('只取前几类，但次数仍按全部统计', () => {
    const [row, ...rest] = latestByKind(logs, 1);
    expect([row.items.length, rest.length]).toEqual([3, 0]);
  });

  it('没有时间的日志不报错', () => expect(eventUnix({ title: 'x' })).toBe(0));
});
