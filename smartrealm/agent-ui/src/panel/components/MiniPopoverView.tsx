import { useMemo, useState } from 'react';
import { MiniSky } from '../../shared/atmosphere/WindowSky';
import { buildSparkPoints, fmtBytes, fmtRate } from '../../shared/format';
import type { AgentState } from '../../shared/types';
import { BrandLogoSvg, NodeName } from './Icons';

interface MiniPopoverViewProps {
  visible: boolean;
  state: AgentState | null;
  speedHistory: number[];
  onAction: (action: string, tip?: string, extra?: Record<string, unknown>) => void;
}

export function MiniPopoverView({ visible, state, speedHistory, onAction }: MiniPopoverViewProps) {
  const [search, setSearch] = useState('');
  const s = state || {};
  const online = !!s.online;
  const routes = s.routes || [];

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = q ? routes.filter((r) => (r.name || '').toLowerCase().includes(q)) : [...routes];
    return list.sort((a, b) => {
      if (!!a.active !== !!b.active) return a.active ? -1 : 1;
      const da = (a.delayMs || 0) > 0 ? a.delayMs! : 999999;
      const db = (b.delayMs || 0) > 0 ? b.delayMs! : 999999;
      return da - db;
    });
  }, [routes, search]);

  return (
    <div className="mini-shell">
      {state && <MiniSky prefs={state.atmosphere} visible={visible} />}
      <div className="mini-head">
        <div className="mini-brand">
          <div className="brand-logo" style={{ width: 24, height: 24, borderRadius: 7 }}>
            <BrandLogoSvg size={15} />
          </div>
          <span>灵域 · CloudRealm</span>
          <span className={`pill ${online ? 'pill-green' : 'pill-gray'}`} id="miniPill">
            {online ? '已连接' : '待机'}
          </span>
        </div>
        <button className="btn btn-sm btn-primary" type="button" onClick={() => onAction('showMain')}>
          打开主窗口
        </button>
      </div>

      <div className="mini-card">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div
            style={{
              fontSize: 14,
              fontWeight: 700,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
            id="miniNode"
          >
            {online ? s.node || '已连接' : '加速未开启'}
          </div>
          <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--green)' }} id="miniDelay">
            {(s.delayMs || 0) > 0 ? `${s.delayMs} ms` : '—'}
          </span>
        </div>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            fontSize: 11.5,
            color: 'var(--text-2)',
          }}
        >
          <span id="miniExit">{s.exitIP ? `出口 ${s.exitIP}` : '出口 —'}</span>
          <span id="miniTraffic">{`累计 ${fmtBytes((s.trafficUp || 0) + (s.trafficDown || 0))}`}</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div style={{ fontSize: 11.5, display: 'flex', gap: 10 }}>
            <span className="c-up" id="miniUp">{`↑ ${fmtRate(s.upSpeed)}`}</span>
            <span className="c-dn" id="miniDn">{`↓ ${fmtRate(s.downSpeed)}`}</span>
          </div>
          <svg style={{ width: 96, height: 22 }} viewBox="0 0 180 24" preserveAspectRatio="none">
            <polyline
              id="miniSparkLine"
              fill="none"
              stroke="var(--green)"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              points={buildSparkPoints(speedHistory, 180, 24)}
            />
          </svg>
        </div>
      </div>

      <div className="mini-actions">
        <button className="mini-act-btn" type="button" onClick={() => onAction('measure', '正在测当前线…')}>
          测当前线
        </button>
        <button className="mini-act-btn" type="button" onClick={() => onAction('all', '正在全量测速…')}>
          全量测速
        </button>
        <button className="mini-act-btn" type="button" onClick={() => onAction('auto', '正在恢复自动择优…')}>
          自动择优
        </button>
        <button className="mini-act-btn" type="button" onClick={() => onAction('showMain')}>
          远程控制
        </button>
      </div>

      <input
        className="search-input"
        id="miniSearch"
        style={{ paddingLeft: 11 }}
        type="text"
        placeholder="搜索并点击节点秒切…"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />

      <div className="mini-nodes" id="miniNodes">
        {!routes.length ? (
          <div style={{ textAlign: 'center', color: 'var(--muted)', padding: '28px 10px', fontSize: 12 }}>
            代理未开启，点击上方「打开主窗口」一键开启
          </div>
        ) : (
          filtered.map((r) => {
            const delay = r.delayMs || 0;
            const dText = delay > 0 ? `${delay} ms` : '—';
            const dCls = delay > 0 ? (delay < 260 ? 'fast' : delay < 500 ? 'mid' : 'slow') : '';
            return (
              <button
                key={r.name}
                type="button"
                className={`node-card ${r.active ? 'active' : ''}`}
                style={{ padding: '8px 11px', borderRadius: 10 }}
                onClick={() => onAction('select', `正在切换至 ${r.name}…`, { node: r.name })}
              >
                <span className="node-name" style={{ fontSize: 12 }}>
                  <NodeName name={r.name} />
                </span>
                <span className={`node-delay ${dCls}`} style={{ fontSize: 11.5 }}>
                  {dText}
                </span>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
