import { useMemo, useState } from 'react';
import type { RouteItem } from '../../shared/types';
import { NodeName } from '../components/Icons';
import { groupRoutesByProvider } from './nodeGroups';

interface NodesPageProps {
  routes: RouteItem[];
  onAction: (action: string, tip?: string, extra?: Record<string, unknown>) => void;
}

const ALL_TAB = '__ALL__';

export function NodesPage({ routes, onAction }: NodesPageProps) {
  const [search, setSearch] = useState('');
  const [selectedProvider, setSelectedProvider] = useState<string>(ALL_TAB);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  // Full ordered groups (active provider pinned first) for the filter pill bar
  const allGroups = useMemo(() => groupRoutesByProvider(routes), [routes]);

  // Filtered groups matching current search query & provider pill
  const visibleGroups = useMemo(() => {
    const base = groupRoutesByProvider(routes, search);
    const validSelected =
      selectedProvider === ALL_TAB || allGroups.some((g) => g.provider === selectedProvider)
        ? selectedProvider
        : ALL_TAB;
    if (validSelected === ALL_TAB) return base;
    return base.filter((g) => g.provider === validSelected);
  }, [routes, search, selectedProvider, allGroups]);

  const effectiveSelected =
    selectedProvider === ALL_TAB || allGroups.some((g) => g.provider === selectedProvider)
      ? selectedProvider
      : ALL_TAB;

  const toggleCollapse = (provider: string) => {
    setCollapsed((prev) => ({ ...prev, [provider]: !prev[provider] }));
  };

  if (!routes.length) {
    return (
      <section className="content">
        <div className="empty-card">
          <div className="empty-icon">
            <svg viewBox="0 0 24 24" width={24} height={24} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
            </svg>
          </div>
          <div className="empty-title">代理服务未开启</div>
          <div className="empty-sub">开启内置加速引擎后，自动加载全部专属线路并支持一键测速与秒切。</div>
          <button type="button" className="btn btn-primary" onClick={() => onAction('startCore', '正在启动内置加速引擎…')}>
            一键开启加速
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="content">
      <div className="nodes-toolbar">
        <div className="search-wrap">
          <svg className="search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <circle cx="11" cy="11" r="8" />
            <line x1="21" y1="21" x2="16.65" y2="16.65" />
          </svg>
          <input
            className="search-input"
            type="text"
            placeholder="搜索节点或分组名称（点击任意节点立即切换）…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" className="btn btn-sm" onClick={() => onAction('all', '正在全量测速所有节点…')}>
            全量测速
          </button>
          <button type="button" className="btn btn-sm" onClick={() => onAction('refreshSub', '正在同步最新订阅…')}>
            同步订阅
          </button>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => onAction('auto', '已切换至自动择优')}>
            自动择优
          </button>
        </div>
      </div>

      {/* Provider filter bar: active provider ALWAYS pinned first, followed by other groups and "全部分组" */}
      <div className="filter-pills">
        <button
          type="button"
          className={`chip${effectiveSelected === ALL_TAB ? ' active' : ''}`}
          onClick={() => setSelectedProvider(ALL_TAB)}
        >
          全部分组 {routes.length}
        </button>
        {allGroups.map((g) => {
          const isSelected = effectiveSelected === g.provider;
          return (
            <button
              type="button"
              key={g.provider}
              className={`chip${isSelected ? ' active' : ''}${g.hasActive ? ' has-active' : ''}`}
              onClick={() => setSelectedProvider(isSelected ? ALL_TAB : g.provider)}
            >
              {g.hasActive && <span className="chip-live-dot" aria-hidden="true" />}
              {g.provider} {g.totalCount}
            </button>
          );
        })}
      </div>

      {visibleGroups.length === 0 ? (
        <div className="node-groups-empty">未找到匹配「{search.trim()}」的节点或分组</div>
      ) : (
        <div className="node-groups">
          {visibleGroups.map((g) => {
            const isCollapsed = effectiveSelected === ALL_TAB && !search.trim() && !!collapsed[g.provider];
            const bestCls =
              g.bestDelayMs > 0 ? (g.bestDelayMs < 260 ? 'fast' : g.bestDelayMs < 500 ? 'mid' : 'slow') : '';
            return (
              <div key={g.provider} className={`node-group${g.hasActive ? ' active-group' : ''}`}>
                <button
                  type="button"
                  className="node-group-head"
                  onClick={() => {
                    if (effectiveSelected === ALL_TAB && !search.trim()) toggleCollapse(g.provider);
                  }}
                >
                  <span className="node-group-title-wrap">
                    {effectiveSelected === ALL_TAB && !search.trim() && (
                      <svg
                        className={`node-group-chevron${isCollapsed ? ' collapsed' : ''}`}
                        viewBox="0 0 24 24"
                        width={14}
                        height={14}
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <polyline points="6 9 12 15 18 9" />
                      </svg>
                    )}
                    <span className="node-group-name">{g.provider}</span>
                    <span className="node-group-count">{g.nodes.length}</span>
                    {g.hasActive && (
                      <span className="node-group-live-badge">
                        <span className="chip-live-dot" />
                        当前使用
                      </span>
                    )}
                  </span>
                  <span className="node-group-meta">
                    {g.bestDelayMs > 0 ? (
                      <span className={`node-delay ${bestCls}`}>最低 {g.bestDelayMs} ms</span>
                    ) : (
                      <span className="node-group-muted">未测速</span>
                    )}
                  </span>
                </button>

                {!isCollapsed && (
                  <div className="node-grid">
                    {g.nodes.map((r) => {
                      const dCls =
                        r.delayMs > 0 ? (r.delayMs < 260 ? 'fast' : r.delayMs < 500 ? 'mid' : 'slow') : '';
                      return (
                        <button
                          type="button"
                          key={r.name}
                          className={`node-card${r.active ? ' active' : ''}`}
                          onClick={() => onAction('select', `正在切换至 ${r.name}…`, { node: r.name })}
                        >
                          <span className="node-name">
                            <NodeName name={r.name} />
                          </span>
                          <span className={`node-delay ${dCls}`}>{r.delayMs > 0 ? `${r.delayMs} ms` : '—'}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
