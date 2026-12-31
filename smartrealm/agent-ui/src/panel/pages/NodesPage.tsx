import { useEffect, useMemo, useState } from 'react';
import { apiPost } from '../../shared/api';
import type { ProfilesSnapshot, RouteItem, TaskItem } from '../../shared/types';
import { accountStatus } from '../../shared/serviceStatus';
import { NodeName } from '../components/Icons';
import { CustomSelect } from '../components/CustomSelect';
import { plainNodeName } from './lanes';
import { groupRoutesByProvider } from './nodeGroups';
import { delayLevel, labelNodes, nodeLabel, type NodeLabel } from './nodeLabel';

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
  onOpenLocalNodes: () => void;
  onRefreshState: () => Promise<void>;
  onToast: (msg: string, isErr?: boolean) => void;
}

const ALL_TAB = '__ALL__';

/** 节点名：国旗、名称、流量额度分开排，长名只省略中间的名称。 */
function NodeTitle({ label }: { label: NodeLabel }) {
  return (
    <>
      <span className="node-flag">{label.flag ? <NodeName name={label.flag} /> : null}</span>
      <span className="node-name">
        <NodeName name={label.text} />
      </span>
      {label.quota ? <span className="node-quota">{label.quota}</span> : null}
    </>
  );
}

/** 延迟：信号格表示快慢，数字是毫秒。 */
function NodeDelay({ ms, testing }: { ms: number; testing: boolean }) {
  if (testing) {
    return (
      <span className="node-delay testing" aria-label="测速中">
        <span className="spin-dot" />
      </span>
    );
  }
  const level = delayLevel(ms);
  return (
    <span className={`node-delay ${level}`}>
      {level === 'none' ? '未测' : level === 'dead' ? '超时' : <><b>{ms}</b> ms</>}
      <span className="node-bars" aria-hidden="true"><i /><i /><i /></span>
    </span>
  );
}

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
  onOpenLocalNodes,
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
  const localOnly = !!profiles?.localOnly;
  const profileList = profiles?.profiles || [];
  const localEmpty = localOnly && !isCustom;
  const saved = localEmpty && profileList.length > 0;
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

  // 卡片上的节点名和下面列表用同一种简化写法，方便对上
  const shortName = (name: string) => {
    const l = nodeLabel(name, [...routes, ...fastRoutes].find((r) => r.name === name)?.provider || '');
    return l.flag && l.flag !== l.text ? `${l.flag} ${l.text}` : l.text;
  };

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
                  title={isSR ? accountStatus(profiles) : p.url ? '从订阅链接更新' : '保存在本机的配置'}
                >
                  <span className={`prof-pill-dot${active ? ' on' : ''}`} />
                  <span className="prof-pill-name">{p.name}</span>
                  {isSR ? (
                    <span className="prof-pill-tag sr">
                      {accountStatus(profiles, true)}
                    </span>
                  ) : (
                    <span className="prof-pill-tag custom">外部</span>
                  )}
                  {(() => {
                    const displayCnt = active && routes.length > 0 ? routes.length : p.nodeCount;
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
          + 导入订阅
        </button>
        <button type="button" className="btn btn-sm" onClick={onOpenLocalNodes}>
          我的节点{profiles?.localNodes?.length ? ` ${profiles.localNodes.length}` : ''}
        </button>
      </div>

      {isCustom ? (
        <div className="prof-bar-note">
          <span>
            正在使用「{profiles?.activeName}」。{profiles?.localExit?.enabled
              ? `固定出口：${profiles.localExit.node}。`
              : '可在「安全」设置固定出口和分流规则。'}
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
    const accountPending = !localOnly && !isCustom && !profiles?.smartRealmReady;
    const syncing = accountPending && profiles?.smartRealmState === 'syncing';
    const title = localEmpty ? (saved ? '选择要使用的订阅' : '添加你的第一条线路')
      : accountPending ? accountStatus(profiles) : '当前没有可用线路';
    const hint = localEmpty ? (saved ? '点击上方的订阅名称即可切换，也可以继续导入。' : '导入 Clash / Mihomo 订阅链接、YAML 文件或粘贴配置。只有一个节点？也可以单独添加。')
      : accountPending ? (syncing ? '正在从账号服务器获取线路，请稍候。' : '请检查服务器连接和账号的订阅配置，也可以导入自己的订阅。')
      : '开启内置代理后，可以查看节点、切换线路和测速。';
    return (
      <section className="content">
        {!localEmpty || saved ? profileSwitcher : null}
        <div className="empty-card">
          <div className="empty-icon">
            <svg viewBox="0 0 24 24" width={24} height={24} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
            </svg>
          </div>
          <div className="empty-title">{title}</div>
          <div className="empty-sub">{hint}</div>
          <div className="setup-actions">
            {!localEmpty && !syncing ? (
              <button type="button" className="btn btn-primary" onClick={() => onAction('startCore', '正在加载订阅并启动内置代理…')}>
                {accountPending ? '重新获取订阅并启动' : '开启代理'}
              </button>
            ) : null}
            <button type="button" className={localEmpty && !saved ? 'btn btn-primary' : 'btn'} onClick={onOpenImportProfile}>
              导入订阅
            </button>
            <button type="button" className="btn" onClick={onOpenLocalNodes}>
              添加单个节点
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
                  <span className="node-track-label">固定家宽</span>
                </div>
                <span
                  className={`pill pill-xs ${
                    guardFixed
                      ? guardFixedSource === 'smart'
                        ? 'pill-blue'
                        : 'pill-amber'
                      : 'pill-green'
                  }`}

                >
                  {guardFixed
                    ? guardFixedSource === 'smart'
                      ? '云端智能择优'
                      : '手动锁定'
                    : '自动择优'}
                </span>
              </div>
              <div className="node-track-route">
                <span className="node-track-name" title={guardNode}>{guardNode ? <NodeName name={shortName(guardNode)} /> : 'SmartRealm'}</span>
                <span className="node-track-arrow">→</span>
                <span className="node-track-end">固定家宽出口</span>
              </div>
              <div className="node-track-desc">
                AI 和风控网站走这里。换节点只影响速度，出口 IP 不变
              </div>
            </button>
            <button
              type="button"
              className={`node-track-card lane-fast${effectiveTrack === 'fast' ? ' active fast' : ''}`}
              onClick={() => {
                setTrack('fast');
                setSelectedProvider(ALL_TAB);
              }}
            >
              <div className="node-track-top">
                <div className="node-track-title-wrap">
                  <span className="node-track-label">极速线路</span>
                </div>
                <span className={`pill pill-xs ${fastFixed ? 'pill-amber' : 'pill-blue'}`} >
                  {fastFixed ? '手动锁定' : '自动择优'}
                </span>
              </div>
              <div className="node-track-route">
                <span className="node-track-name" title={fastNode}>{fastNode ? <NodeName name={shortName(plainNodeName(fastNode))} /> : '自动选择'}</span>
                <span className="node-track-arrow">→</span>
                <span className="node-track-end">直接出海</span>
              </div>
              <div className="node-track-desc">
                普通国外网站走这里，不绕道家宽，更快
              </div>
            </button>
          </div>
        </div>
      ) : null}

      {/* 标题写明正在给哪条线路选节点，和上面选中的卡片对应 */}
      <div className="nodes-head">
        <h2 className={effectiveTrack === 'fast' ? 'tone-b' : 'tone-a'}>
          {dualTrackReady ? (
            <>
              <i className="lane-key" />
              {effectiveTrack === 'fast' ? '极速线路' : '固定家宽'}的节点
            </>
          ) : (
            '选择节点'
          )}
          <small>{activeRoutes.length} 个，点一下就切换</small>
        </h2>
        <div className="nodes-actions">
          <button
            type="button"
            className="btn btn-sm"
            disabled={isTestingThisTrack}
            onClick={() => {
              setOptimisticTrack(effectiveTrack);
              if (effectiveTrack === 'fast') {
                onAction('allFast', '正在测速全部极速线路节点…');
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
                onAction('autoFast', '极速线路正在恢复自动择优…');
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

      <div className="nodes-toolbar">
        <div className="filter-pills">
          <button
            type="button"
            className={`chip${effectiveSelected === ALL_TAB ? ' active' : ''}`}
            onClick={() => setSelectedProvider(ALL_TAB)}
          >
            全部 {activeRoutes.length}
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
            placeholder="搜索节点或服务商"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
      </div>

      {visibleGroups.length === 0 ? (
        <div className="node-groups-empty">未找到匹配「{search.trim()}」的节点或分组</div>
      ) : (
        <div className={`node-groups lane-${effectiveTrack}`}>
          {visibleGroups.map((g) => {
            const isCollapsed = effectiveSelected === ALL_TAB && !search.trim() && !!collapsed[g.provider];
            const labels = labelNodes(g.nodes, g.provider);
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
                    <span className="node-group-count">{g.nodes.length} 个</span>
                    {g.hasActive && (
                      <span className="node-group-live-badge">使用中</span>
                    )}
                  </span>
                  <span className="node-group-meta">
                    {groupTesting ? (
                      <span className="node-group-testing">
                        <span className="spin-dot" />
                        {g.bestDelayMs > 0 ? `测速中 · 最低 ${g.bestDelayMs} ms` : '测速中…'}
                      </span>
                    ) : g.bestDelayMs > 0 ? (
                      <span>最快 {g.bestDelayMs} ms</span>
                    ) : (
                      <span>还没测速</span>
                    )}
                  </span>
                </button>

                {!isCollapsed && (
                  <div className="node-grid">
                    {g.nodes.map((r) => {
                      const d = r.delayMs || 0;
                      const nodeTesting = !!r.testing || optimisticTestingThisTrack;
                      return (
                        <button
                          type="button"
                          key={r.name}
                          title={r.name}
                          aria-pressed={!!r.active}
                          className={`node-card${r.active ? ' active' : ''}${nodeTesting ? ' testing' : ''}`}
                          onClick={() =>
                            effectiveTrack === 'fast'
                              ? onAction('selectFast', `正在将极速线路切换至 ${r.name}…`, { node: r.name })
                              : onAction('select', `正在切换至 ${r.name}…`, { node: r.name })
                          }
                        >
                          <NodeTitle label={labels.get(r.name)!} />
                          <NodeDelay ms={d} testing={nodeTesting} />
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
