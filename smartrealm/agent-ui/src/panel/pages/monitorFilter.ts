import type { MonitorDomainRecord } from '../../shared/types';

export type TrackFilter = 'guard' | 'fast' | 'direct' | 'reject' | 'all';

export const TRACK_LABEL: Record<TrackFilter, string> = {
  guard: '家宽',
  fast: '极速单跳',
  direct: '直连',
  reject: '已拦截',
  all: '全部',
};

const KEYS: TrackFilter[] = ['guard', 'fast', 'direct', 'reject', 'all'];

/** 家宽分普通和抗指纹两种，在页签里合并成一类。 */
function trackOf(d: MonitorDomainRecord): string {
  return d.track === 'guard_ssfp' ? 'guard' : d.track;
}

/**
 * 按搜索词把域名记录分到各页签。
 * 同一个域名换线路后会留下多条记录（例如先走家宽、后改直连），页签数量必须跟着搜索词变，
 * 否则用户停在旧线路的页签上，会以为改完没有数据。
 */
export function groupByTrack(domains: MonitorDomainRecord[], search: string): Record<TrackFilter, MonitorDomainRecord[]> {
  const q = search.trim().toLowerCase();
  const matched = q
    ? domains.filter(
        (d) =>
          d.host.toLowerCase().includes(q) ||
          (d.lastRule || '').toLowerCase().includes(q) ||
          (d.processes || []).some((p) => p.toLowerCase().includes(q)),
      )
    : domains;
  return Object.fromEntries(
    KEYS.map((k) => [k, k === 'all' ? matched : matched.filter((d) => trackOf(d) === k)]),
  ) as Record<TrackFilter, MonitorDomainRecord[]>;
}

/** 当前页签为空时，给出有结果的其他页签；没有搜索词时不提示，各页签数量已经写明。 */
export function otherTracksWithResults(
  groups: Record<TrackFilter, MonitorDomainRecord[]>,
  current: TrackFilter,
  search: string,
): TrackFilter[] {
  if (!search.trim() || groups[current].length > 0) return [];
  return KEYS.filter((k) => k !== 'all' && k !== current && groups[k].length > 0);
}
