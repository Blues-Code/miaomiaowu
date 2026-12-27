import type { RouteItem } from '../../shared/types';

export interface NodeProviderGroup {
  provider: string;
  hasActive: boolean;
  bestDelayMs: number;
  totalCount: number;
  nodes: RouteItem[];
}

function sortNodes(a: RouteItem, b: RouteItem): number {
  if (a.active !== b.active) return a.active ? -1 : 1;
  const da = a.delayMs > 0 ? a.delayMs : 999999;
  const db = b.delayMs > 0 ? b.delayMs : 999999;
  if (da !== db) return da - db;
  return (a.name || '').localeCompare(b.name || '');
}

/**
 * Groups proxy routes by provider, always pinning the provider containing the
 * currently active node to index 0, and pinning the active node to index 0 inside its group.
 */
export function groupRoutesByProvider(routes: RouteItem[], searchQuery = ''): NodeProviderGroup[] {
  const byProvider = new Map<string, RouteItem[]>();
  const totals = new Map<string, number>();

  for (const r of routes) {
    const p = (r.provider || '').trim() || '其他';
    totals.set(p, (totals.get(p) || 0) + 1);
    const list = byProvider.get(p);
    if (list) list.push(r);
    else byProvider.set(p, [r]);
  }

  const q = searchQuery.trim().toLowerCase();
  const groups: NodeProviderGroup[] = [];

  for (const [provider, allNodes] of byProvider.entries()) {
    const hasActive = allNodes.some((n) => !!n.active);
    const filtered = q
      ? allNodes.filter((n) => (n.name || '').toLowerCase().includes(q) || provider.toLowerCase().includes(q))
      : allNodes.slice();
    if (q && filtered.length === 0) continue;

    filtered.sort(sortNodes);
    let bestDelay = 0;
    for (const n of filtered) {
      if (n.delayMs > 0 && (bestDelay === 0 || n.delayMs < bestDelay)) {
        bestDelay = n.delayMs;
      }
    }

    groups.push({
      provider,
      hasActive,
      bestDelayMs: bestDelay,
      totalCount: totals.get(provider) || filtered.length,
      nodes: filtered,
    });
  }

  groups.sort((a, b) => {
    // Active provider ALWAYS pinned first
    if (a.hasActive !== b.hasActive) return a.hasActive ? -1 : 1;
    // Next: providers with a measured delay before unmeasured ones, then fastest latency
    const da = a.bestDelayMs > 0 ? a.bestDelayMs : 999999;
    const db = b.bestDelayMs > 0 ? b.bestDelayMs : 999999;
    if (da !== db) return da - db;
    // Tie-breaker: larger group first, then name
    if (a.totalCount !== b.totalCount) return b.totalCount - a.totalCount;
    return a.provider.localeCompare(b.provider);
  });

  return groups;
}
