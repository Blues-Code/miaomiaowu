import { useEffect, useMemo, useState } from 'react';
import { apiPost } from '../../shared/api';
import type { ProfilesSnapshot, RouteItem, TaskItem } from '../../shared/types';
import { NodeName } from '../components/Icons';
import { CustomSelect } from '../components/CustomSelect';
import { groupRoutesByProvider } from './nodeGroups';

interface NodesPageProps {
  routes: RouteItem[];
  fastRoutes?: RouteItem[];
  fastNode?: string;
  fastFixed?: string;
  guardNode?: string;
  guardFixed?: string;
  guardFixedSource?: '' | 'manual' | 'smart';
  splitMode?: string;
  speedTests?: Record<string, { done: number; total: number }>;
  tasks?: TaskItem[];
  profiles?: ProfilesSnapshot;
  switchingProfile?: boolean;
  onAction: (action: string, tip?: string, extra?: Record<string, unknown>) => void;
  onSwitchProfile: (id: string) => void;
  onOpenImportProfile: () => void;
  onRefreshState: () => Promise<void>;
  onToast: (msg: string, isErr?: boolean) => void;
}

const ALL_TAB = '__ALL__';

export function NodesPage({
  routes,
  fastRoutes = [],
  fastNode = '',
  fastFixed = '',
  guardNode = '',
  guardFixed = '',
  guardFixedSource = '',
  splitMode = 'smart',
  speedTests,
  tasks = [],
  profiles,
  switchingProfile,
  onAction,
  onSwitchProfile,
  onOpenImportProfile,
  onRefreshState,
  onToast,
}: NodesPageProps) {
  const [search, setSearch] = useState('');
  const [selectedProvider, setSelectedProvider] = useState<string>(ALL_TAB);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [busyProfileId, setBusyProfileId] = useState<string>('');
  const [track, setTrack] = useState<'guard' | 'fast'>('guard');
  const [optimisticTrack, setOptimisticTrack] = useState<'' | 'guard' | 'fast'>('');
  const [optimisticAction, setOptimisticAction] = useState<'' | 'refreshSub' | 'auto' | 'autoFast'>('');

  const activeKind = profiles?.activeKind || 'smartrealm';
  const isCustom = activeKind === 'custom';
  const activeId = profiles?.activeId || 'smartrealm';
  const profileList = profiles?.profiles || [
    { id: 'smartrealm', name: '灵域官方订阅', kind: 'smartrealm' },
  ];
  const availGroups = profiles?.availableGroups || [];
  const activeCustomGroup = profiles?.activeGroup || '';
  const dualTrackReady = !isCustom && splitMode === 'smart' && fastRoutes.length > 0;
  const effectiveTrack: 'guard' | 'fast' = dualTrackReady ? track : 'guard';
  const activeRoutes = effectiveTrack === 'fast' ? fastRoutes : routes;
  const trackProg = speedTests?.[effectiveTrack];
  const testingDone = trackProg?.done || 0;
  const testingTotal = trackProg?.total || 0;
  const backendTestingThisTrack = testingTotal > 0;

  useEffect(() => {
    if (optimisticTrack && (speedTests?.[optimisticTrack]?.total || 0) > 0) {
      setOptimisticTrack('');
    }
  }, [speedTests, optimisticTrack]);

  useEffect(() => {
    if (!optimisticTrack) return;
    const t = window.setTimeout(() => setOptimisticTrack(''), 3500);
    return () => window.clearTimeout(t);
  }, [optimisticTrack]);

  const backendSubRunning = tasks.some((t) => t.action === 'refreshSub' && t.status === 'running');
  const autoActionName = effectiveTrack === 'fast' ? 'autoFast' : 'auto';
  const backendAutoRunning = tasks.some((t) => t.action === autoActionName && t.status === 'running');

  useEffect(() => {
    if (!optimisticAction) return;
    if (tasks.some((t) => t.action === optimisticAction && t.status === 'running')) {
      setOptimisticAction('');
      return;
    }
    const timer = window.setTimeout(() => setOptimisticAction(''), 2200);
    return () => window.clearTimeout(timer);
  }, [optimisticAction, tasks]);

  const isSubRunning = backendSubRunning || optimisticAction === 'refreshSub';
  const isAutoRunning = backendAutoRunning || optimisticAction === autoActionName;

  const optimisticTestingThisTrack = !backendTestingThisTrack && optimisticTrack === effectiveTrack;
  const isTestingThisTrack = backendTestingThisTrack || optimisticTestingThisTrack;

  const allGroups = useMemo(() => groupRoutesByProvider(activeRoutes), [activeRoutes]);

  const visibleGroups = useMemo(() => {
    const base = groupRoutesByProvider(activeRoutes, search);
    const validSelected =
      selectedProvider === ALL_TAB || allGroups.some((g) => g.provider === selectedProvider)
        ? selectedProvider
        : ALL_TAB;
    if (validSelected === ALL_TAB) return base;
    return base.filter((g) => g.provider === validSelected);
  }, [activeRoutes, search, selectedProvider, allGroups]);

  const effectiveSelected =
    selectedProvider === ALL_TAB || allGroups.some((g) => g.provider === selectedProvider)
      ? selectedProvider
      : ALL_TAB;

  const toggleCollapse = (provider: string) => {
    setCollapsed((prev) => ({ ...prev, [provider]: !prev[provider] }));
  };

  async function handleRefreshProfile(id: string, name: string) {
    setBusyProfileId(id);
    try {
      const res = await apiPost<{ ok: boolean; error?: string }>('/api/profiles/refresh', { id });
      if (!res.ok) {
        onToast(res.error || `刷新「${name}」失败`, true);
      } else {
        onToast(`已更新订阅「${name}」`);
        await onRefreshState();
      }
    } catch (e) {
      onToast(e instanceof Error ? e.message : `刷新「${name}」失败`, true);
    } finally {
      setBusyProfileId('');
    }
  }

  async function handleDeleteProfile(id: string, name: string) {
    setBusyProfileId(id);
    try {
      const res = await apiPost<{ ok: boolean; error?: string }>('/api/profiles/delete', { id });
      if (!res.ok) {
        onToast(res.error || `删除「${name}」失败`, true);
      } else {
        onToast(`已删除外部订阅「${name}」`);
        await onRefreshState();
      }
    } catch (e) {
      onToast(e instanceof Error ? e.message : `删除「${name}」失败`, true);
    } finally {
      setBusyProfileId('');
    }
  }

  async function handleSelectCustomGroup(group: string) {
    try {
      await apiPost('/api/profiles/group', { group });
      setSelectedProvider(ALL_TAB);
      await onRefreshState();
    } catch (e) {
      onToast(e instanceof Error ? e.message : '切换代理分组失败', true);
    }
  }

  const profileSwitcher = (
    <div className="card prof-bar-card">
      <div className="prof-bar-row">
        <span className="prof-bar-title">订阅源</span>
        <div className="prof-pill-list">
          {profileList.map((p) => {
            const active = p.id === activeId;
            const isSR = p.kind === 'smartrealm' || p.id === 'smartrealm';
            const busy = switchingProfile || busyProfileId === p.id;
            return (
              <div key={p.id} className={`prof-pill${active ? ' active' : ''}${isSR ? ' sr' : ' custom'}`}>
                <button
                  type="button"
                  className="prof-pill-main"
                  disabled={busy}
                  onClick={() => {
                    if (!active) onSwitchProfile(p.id);
                  }}
                  title={
                    isSR
                      ? '灵域官方订阅：包含固定家宽、安全加固、异地组网与远程控制全套能力'
                      : `外部自定义订阅（${p.url || '本地 YAML'}）：纯本地原样运行，不占灵域服务器资源`
                  }
                >
                  <span className={`prof-pill-dot${active ? ' on' : ''}`} />
                  <span className="prof-pill-name">{p.name}</span>
                  {isSR ? (
                    <span className="prof-pill-tag sr">
                      {profiles?.smartRealmState === 'syncing'
                        ? '拉取中'
                        : profiles?.smartRealmReady
                          ? '官方'
                          : '未分配'}
                    </span>
                  ) : (
                    <span className="prof-pill-tag custom">外部</span>
                  )}
                  {(() => {
                    const displayCnt = isSR && routes.length > 0 ? routes.length : p.nodeCount;
                    return typeof displayCnt === 'number' && displayCnt > 0 ? (
                      <span className="prof-pill-cnt">{displayCnt}</span>
                    ) : null;
                  })()}
                </button>
                {!isSR && p.url ? (
                  <button
                    type="button"
                    className="prof-pill-act"
                    disabled={busy}
                    title="手动刷新此外部订阅链接"
                    onClick={() => void handleRefreshProfile(p.id, p.name)}
                  >
                    ↻
                  </button>
                ) : null}
                {!isSR ? (
                  <button
                    type="button"
                    className="prof-pill-act danger"
                    disabled={busy}
                    title="删除此外部订阅"
                    onClick={() => void handleDeleteProfile(p.id, p.name)}
                  >
                    ×
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
        <button type="button" className="btn btn-sm prof-import-btn" onClick={onOpenImportProfile}>
          + 导入外部订阅
        </button>
      </div>

      {isCustom ? (
        <div className="prof-bar-note">
          <span>
            当前运行外部订阅（原样配置，零规则注入、零云端上报）；<b>本地代理接管、节点切换与本机测速</b>正常可用，
            <b>安全加固 / 异地组网 / 远程控制</b>已自动停用。
          </span>
          {availGroups.length > 1 ? (
            <div className="prof-group-sel">
              <span>代理分组：</span>
              <CustomSelect
                className="prof-group-select"
                style={{ minWidth: 148 }}
                align="right"
                ariaLabel="选择外部订阅代理分组"
                value={activeCustomGroup || availGroups[0]}
                options={availGroups.map((g) => ({ value: g, label: g }))}
                onChange={(val) => void handleSelectCustomGroup(val)}
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );

  if (!routes.length) {
    const srSyncing = !isCustom && profiles?.smartRealmState === 'syncing';
    const srMissing = !isCustom && !profiles?.smartRealmReady;
    return (
      <section className="content">
        {profileSwitcher}
        <div className="empty-card">
          <div className="empty-icon">
            <svg viewBox="0 0 24 24" width={24} height={24} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
            </svg>
          </div>
          <div className="empty-title">
            {srSyncing
              ? '正在自动拉取账号订阅…'
              : srMissing
                ? '当前账号暂未分配灵域订阅'
                : '代理服务未开启'}
          </div>
          <div className="empty-sub">
            {srSyncing
              ? '检测到本机暂无可用节点，客户端正在后台自动拉取您账号绑定的灵域订阅配置…'
              : srMissing
                ? '后台会持续自动检测并在分配订阅后自动拉取。你也可以直接点击上方「导入外部订阅」作为纯本地代理使用（不受灵域管控）。'
                : '开启内置加速引擎后，自动加载当前订阅全部节点并支持一键测速与秒切。'}
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
            <button type="button" className="btn btn-primary" onClick={() => onAction('startCore', '正在拉取订阅并启动内置引擎…')}>
              {srMissing ? '重新检测并拉取灵域订阅' : '一键开启加速'}
            </button>
            <button type="button" className="btn" onClick={onOpenImportProfile}>
              导入外部订阅
            </button>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="content">
      {profileSwitcher}

      {dualTrackReady ? (
        <div className="node-track-panel">
          <div className="node-track-head">
            <span className="node-track-head-title">双轨独立选线（智能分流模式）</span>
            <span className="node-track-head-note">
              复用同一份 {routes.length} 个订阅节点 · 总览主卡片显示的是「轨道 A · 固定家宽」
            </span>
          </div>
          <div className="node-track-bar">
            <button
              type="button"
              className={`node-track-card${effectiveTrack === 'guard' ? ' active guard' : ''}`}
              onClick={() => {
                setTrack('guard');
                setSelectedProvider(ALL_TAB);
              }}
            >
              <div className="node-track-top">
                <div className="node-track-title-wrap">
                  <span className="node-track-label">轨道 A · 固定家宽中转</span>
                  <span className="node-track-origin">与总览同步</span>
                </div>
                <span
                  className={`pill ${
                    guardFixed
                      ? guardFixedSource === 'smart'
                        ? 'pill-blue'
                        : 'pill-amber'
                      : 'pill-green'
                  }`}
                  style={{ fontSize: 10, padding: '1px 6px' }}
                >
                  {guardFixed
                    ? guardFixedSource === 'smart'
                      ? '云端智能择优'
                      : '手动锁定'
                    : '自动择优'}
                </span>
              </div>
              <div className="node-track-route">
                {guardNode ? <NodeName name={guardNode} /> : 'SmartRealm'}
                <span className="node-track-arrow">→</span>
                <span>固定家宽出口</span>
              </div>
              <div className="node-track-desc">
                用于 Claude / ChatGPT / 风控流量 · 切节点只影响中转速度，出口 IP 固定不变
              </div>
            </button>
            <button
              type="button"
              className={`node-track-card${effectiveTrack === 'fast' ? ' active fast' : ''}`}
              onClick={() => {
                setTrack('fast');
                setSelectedProvider(ALL_TAB);
              }}
            >
              <div className="node-track-top">
                <div className="node-track-title-wrap">
                  <span className="node-track-label">轨道 B · 极速单跳</span>
                  <span className="node-track-code">SR-FAST</span>
                </div>
                <span className={`pill ${fastFixed ? 'pill-amber' : 'pill-blue'}`} style={{ fontSize: 10, padding: '1px 6px' }}>
                  {fastFixed ? '手动锁定' : '自动择优'}
                </span>
              </div>
              <div className="node-track-route">
                {fastNode ? <NodeName name={fastNode} /> : '自动单跳'}
                <span className="node-track-arrow">→</span>
                <span>直接出海</span>
              </div>
              <div className="node-track-desc">
                用于普通海外网页 / GitHub / 测速 · 不绕道家宽，更快更省流
              </div>
            </button>
          </div>
        </div>
      ) : null}

      <div className="nodes-toolbar">
        <div className="search-wrap">
          <svg className="search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <circle cx="11" cy="11" r="8" />
            <line x1="21" y1="21" x2="16.65" y2="16.65" />
          </svg>
          <input
            className="search-input"
            type="text"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            placeholder={
              effectiveTrack === 'fast'
                ? '搜索极速单跳节点（点击可手动锁定普通海外出口，如切换至 JMS / 日本等）…'
                : '搜索节点或分组名称（点击任意节点立即切换）…'
            }
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            type="button"
            className="btn btn-sm"
            disabled={isTestingThisTrack}
            onClick={() => {
              setOptimisticTrack(effectiveTrack);
              if (effectiveTrack === 'fast') {
                onAction('allFast', '正在测速全部极速单跳节点…');
              } else {
                onAction('all', '正在全量测速所有节点…');
              }
            }}
          >
            {isTestingThisTrack ? (
              <span className="btn-spin-inline">
                <span className="spin-dot" />
                {backendTestingThisTrack ? `测速中 ${testingDone}/${testingTotal}` : '测速中…'}
              </span>
            ) : (
              '全量测速'
            )}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={isSubRunning}
            onClick={() => {
              setOptimisticAction('refreshSub');
              onAction('refreshSub', isCustom ? '正在更新外部订阅…' : '正在同步最新订阅…');
            }}
          >
            {isSubRunning ? (
              <span className="btn-spin-inline">
                <span className="spin-dot" />
                {isCustom ? '更新中…' : '同步中…'}
              </span>
            ) : isCustom ? (
              '更新外部订阅'
            ) : (
              '同步订阅'
            )}
          </button>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={isAutoRunning}
            onClick={() => {
              setOptimisticAction(autoActionName);
              if (effectiveTrack === 'fast') {
                onAction('autoFast', '极速单跳正在恢复自动择优…');
              } else {
                onAction('auto', '正在恢复自动择优…');
              }
            }}
          >
            {isAutoRunning ? (
              <span className="btn-spin-inline">
                <span className="spin-dot" />
                择优中…
              </span>
            ) : (
              '自动择优'
            )}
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
          全部分组 {activeRoutes.length}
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
            const groupTesting =
              optimisticTestingThisTrack || g.nodes.some((n) => !!n.testing);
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
                    {groupTesting ? (
                      <span className="node-group-testing">
                        <span className="spin-dot" />
                        {g.bestDelayMs > 0 ? `测速中 · 最低 ${g.bestDelayMs} ms` : '测速中…'}
                      </span>
                    ) : g.bestDelayMs > 0 ? (
                      <span className={`node-delay ${bestCls}`}>最低 {g.bestDelayMs} ms</span>
                    ) : (
                      <span className="node-group-muted">未测速</span>
                    )}
                  </span>
                </button>

                {!isCollapsed && (
                  <div className="node-grid">
                    {g.nodes.map((r) => {
                      const d = r.delayMs || 0;
                      const nodeTesting = !!r.testing || optimisticTestingThisTrack;
                      const dCls = d > 0 ? (d < 260 ? 'fast' : d < 500 ? 'mid' : 'slow') : d < 0 ? 'slow' : '';
                      return (
                        <button
                          type="button"
                          key={r.name}
                          className={`node-card${r.active ? ' active' : ''}${nodeTesting ? ' testing' : ''}`}
                          onClick={() =>
                            effectiveTrack === 'fast'
                              ? onAction('selectFast', `正在将极速单跳切换至 ${r.name}…`, { node: r.name })
                              : onAction('select', `正在切换至 ${r.name}…`, { node: r.name })
                          }
                        >
                          <span className="node-name">
                            <NodeName name={r.name} />
                          </span>
                          {nodeTesting ? (
                            <span className="node-delay testing" aria-label="测速中">
                              <span className="spin-dot" />
                            </span>
                          ) : (
                            <span className={`node-delay ${dCls}`}>
                              {d > 0 ? `${d} ms` : d < 0 ? '超时' : '—'}
                            </span>
                          )}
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
