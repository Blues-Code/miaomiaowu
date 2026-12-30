import { describe, expect, it } from 'vitest';
import type { MonitorDomainRecord } from '../../shared/types';
import { groupByTrack, otherTracksWithResults } from './monitorFilter';

const rec = (host: string, track: string, processes: string[] = []) =>
  ({ host, track, processes, lastRule: '' }) as unknown as MonitorDomainRecord;

const list = [
  rec('git.example.com', 'guard_ssfp', ['Codex']),
  rec('git.example.com', 'direct', ['curl']),
  rec('ai.example.com', 'guard'),
  rec('cdn.example.net', 'fast'),
  rec('ads.example.net', 'reject'),
];
const sizes = (search: string) => Object.values(groupByTrack(list, search)).map((x) => x.length);

describe('域名监控的页签与搜索', () => {
  it('没有搜索词时按线路分组，两种家宽合并', () => {
    expect(sizes('')).toEqual([2, 1, 1, 1, 5]);
  });

  it('页签数量跟着搜索词变，改线路前后的记录都能看到', () => {
    expect(sizes(' GIT.example.com ')).toEqual([1, 0, 1, 0, 2]);
    expect(sizes('curl')).toEqual([0, 0, 1, 0, 1]);
  });

  it('当前页签没有结果时，指出有结果的页签', () => {
    const g = groupByTrack(list, 'git.example.com');
    expect(otherTracksWithResults(g, 'fast', 'git.example.com')).toEqual(['guard', 'direct']);
    expect(otherTracksWithResults(g, 'direct', 'git.example.com')).toEqual([]);
    expect(otherTracksWithResults(groupByTrack(list, 'none'), 'fast', 'none')).toEqual([]);
  });
});
