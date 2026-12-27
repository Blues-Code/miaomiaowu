import { useMemo, useState } from 'react';
import type { RouteItem } from '../../shared/types';
import { NodeName } from '../components/Icons';

interface NodesPageProps {
  routes: RouteItem[];
  onAction: (action: string, tip?: string, extra?: Record<string, unknown>) => void;
}

export function NodesPage({ routes, onAction }: NodesPageProps) {
  const [search, setSearch] = useState('');
  const [selectedProvider, setSelectedProvider] = useState('全部');

  const { providers, counts, filtered } = useMemo(() => {
    const cnt: Record<string, number> = { 全部: routes.length };
    for (const r of routes) {
      const p = r.provider || '其他';
      cnt[p] = (cnt[p] || 0) + 1;
    }
    const provs = ['全部', ...Object.keys(cnt).filter((k) => k !== '全部')];
    const activeProv = cnt[selectedProvider] ? selectedProvider : '全部';
    const q = search.trim().toLowerCase();
    const list = routes
      .filter((r) => {
        if (activeProv !== '全部' && (r.provider || '其他') !== activeProv) return false;
        if (q && !(r.name || '').toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => {
        if (a.active !== b.active) return a.active ? -1 : 1;
        const da = a.delayMs > 0 ? a.delayMs : 999999;
        const db = b.delayMs > 0 ? b.delayMs : 999999;
        if (da !== db) return da - db;
        return (a.name || '').localeCompare(b.name || '');
      });
    return { providers: provs, counts: cnt, filtered: list };
  }, [routes, search, selectedProvider]);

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
            placeholder="搜索节点名称（点击任意节点立即切换）…"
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

      <div className="filter-pills">
        {providers.map((p) => (
          <button
            type="button"
            key={p}
            className={`chip${p === (counts[selectedProvider] ? selectedProvider : '全部') ? ' active' : ''}`}
            onClick={() => setSelectedProvider(p)}
          >
            {p} {counts[p]}
          </button>
        ))}
      </div>

      <div className="node-grid">
        {filtered.map((r) => {
          const dCls = r.delayMs > 0 ? (r.delayMs < 260 ? 'fast' : r.delayMs < 500 ? 'mid' : 'slow') : '';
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
    </section>
  );
}
