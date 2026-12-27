import { describe, expect, it } from 'vitest';
import { groupRoutesByProvider } from './nodeGroups';
import type { RouteItem } from '../../shared/types';

function mk(name: string, provider: string, delayMs: number, active = false): RouteItem {
  return { name, provider, delayMs, active };
}

describe('groupRoutesByProvider', () => {
  it('pins the currently active provider first even if it has fewer nodes or higher delay', () => {
    const routes: RouteItem[] = [
      mk('JMS-US-01', 'JMS', 120, false),
      mk('WgetCloud-HK-01', 'WgetCloud', 60, false),
      mk('WgetCloud-HK-02', 'WgetCloud', 80, false),
      mk('fu-dmit-direct', '付总', 171, true),
    ];
    const groups = groupRoutesByProvider(routes);
    expect(groups.map((g) => g.provider)).toEqual(['付总', 'WgetCloud', 'JMS']);
    expect(groups[0].hasActive).toBe(true);
    expect(groups[0].nodes[0].name).toBe('fu-dmit-direct');
  });

  it('pins the active node first inside its own group and sorts others by delay', () => {
    const routes: RouteItem[] = [
      mk('WgetCloud-JP-01', 'WgetCloud', 110, false),
      mk('WgetCloud-HK-02', 'WgetCloud', 240, true),
      mk('WgetCloud-HK-01', 'WgetCloud', 70, false),
    ];
    const groups = groupRoutesByProvider(routes);
    expect(groups).toHaveLength(1);
    expect(groups[0].nodes.map((n) => n.name)).toEqual(['WgetCloud-HK-02', 'WgetCloud-HK-01', 'WgetCloud-JP-01']);
  });

  it('filters nodes while preserving provider grouping and matches provider name', () => {
    const routes: RouteItem[] = [
      mk('JMS-US-01', 'JMS', 120, false),
      mk('WgetCloud-HK-01', 'WgetCloud', 60, false),
      mk('fu-dmit-direct', '付总', 171, true),
    ];
    const byNode = groupRoutesByProvider(routes, 'dmit');
    expect(byNode).toHaveLength(1);
    expect(byNode[0].provider).toBe('付总');

    const byProv = groupRoutesByProvider(routes, 'wget');
    expect(byProv).toHaveLength(1);
    expect(byProv[0].provider).toBe('WgetCloud');
  });
});
