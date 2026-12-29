import { useEffect, useState } from 'react';
import { apiPost } from '../../shared/api';
import { friendlyLink, isDesktopPeer } from '../../shared/format';
import type { AgentState, LogEntryItem, MeshPeer, PanelTab, ProxyConflictReport, RemoteDeskSessionInfo } from '../../shared/types';
import { NodeName, OsIcon } from '../components/Icons';
import { SubscriptionCapabilityMatrix, isMeshAllowed, isRemoteAllowed, isServicesAllowed } from '../components/ProfileGate';

interface OverviewPageProps {
  state: AgentState | null;
  logEvents: LogEntryItem[];
  proxyPowerPending: 'starting' | 'stopping' | 'migrating' | null;
  connectingPeers: Record<string, boolean>;
  switchingProfile?: boolean;
  findRemoteSession: (deviceId?: string, ip?: string, name?: string) => RemoteDeskSessionInfo | null;
  onToggleProxyPower: () => void;
  onAction: (action: string, tip?: string, extra?: Record<string, unknown>) => void;
  onSelectTab: (tab: PanelTab) => void;
  onCopyExitIP: () => void;
  onConnectPeer: (peer: MeshPeer) => void;
  onResumeRemote: (sessionId?: string) => void;
  onOpenConnectModal: () => void;
  onSetMeshMode: (mode: string) => void;
  onReadNotice: (id: number) => void;
  onSwitchSmartRealm: () => void;
  onOpenSelfHostedRemote: () => void;
  onOpenSelfHostedMesh: () => void;
  onRefreshState: () => Promise<void>;
  onToast: (msg: string, isErr?: boolean) => void;
}

export function OverviewPage({
  state,
  logEvents,
  proxyPowerPending,
  connectingPeers,
  switchingProfile,
  findRemoteSession,
  onToggleProxyPower,
  onAction,
  onSelectTab,
  onCopyExitIP,
  onConnectPeer,
  onResumeRemote,
  onOpenConnectModal,
  onSetMeshMode,
  onReadNotice,
  onSwitchSmartRealm,
  onOpenSelfHostedRemote,
  onOpenSelfHostedMesh,
  onRefreshState,
  onToast,
}: OverviewPageProps) {
  const [conflictBusy, setConflictBusy] = useState(false);
  const [killingPid, setKillingPid] = useState<number | 'all' | null>(null);
  const [optimisticAct, setOptimisticAct] = useState<'' | 'measure' | 'all' | 'auto'>('');
  const [pendingSwitch, setPendingSwitch] = useState<{
    sysProxy?: boolean;
    tun?: boolean;
    allowLan?: boolean;
  }>({});
  const s = state || {};
  const c = s.core || {};
  const conflicts = c.conflicts;
  const tasks = s.tasks || [];
  const guardSpeedProg = s.speedTests?.guard;
  const backendTestingAll = (guardSpeedProg?.total || 0) > 0 || tasks.some((t) => t.action === 'all' && t.status === 'running');
  const backendMeasuring = tasks.some((t) => t.action === 'measure' && t.status === 'running');
  const backendAutoing = tasks.some((t) => t.action === 'auto' && t.status === 'running');

  useEffect(() => {
    setPendingSwitch((prev) => {
      let changed = false;
      const next = { ...prev };
      if (prev.sysProxy !== undefined && !!c.systemProxy === prev.sysProxy) {
        delete next.sysProxy;
        changed = true;
      }
      if (prev.tun !== undefined && !!c.tunEnabled === prev.tun) {
        delete next.tun;
        changed = true;
      }
      if (prev.allowLan !== undefined && !!c.allowLan === prev.allowLan) {
        delete next.allowLan;
        changed = true;
      }
      return changed ? next : prev;
    });
  }, [c.systemProxy, c.tunEnabled, c.allowLan]);

  function handleToggleTakeover(key: 'sysProxy' | 'tun' | 'allowLan', curVal: boolean, action: string, tip: string) {
    if (pendingSwitch[key] !== undefined) return;
    const targetVal = !curVal;
    setPendingSwitch((prev) => ({ ...prev, [key]: targetVal }));
    onAction(action, tip);
    window.setTimeout(() => {
      setPendingSwitch((prev) => {
        if (prev[key] === undefined) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }, key === 'tun' ? 9000 : 3500);
  }

  useEffect(() => {
    if (!optimisticAct) return;
    const isRunningNow =
      (optimisticAct === 'all' && backendTestingAll) ||
      (optimisticAct === 'measure' && backendMeasuring) ||
      (optimisticAct === 'auto' && backendAutoing);
    if (isRunningNow) {
      setOptimisticAct('');
      return;
    }
    const timer = window.setTimeout(() => setOptimisticAct(''), 2200);
    return () => window.clearTimeout(timer);
  }, [optimisticAct, backendTestingAll, backendMeasuring, backendAutoing]);

  const isMeasuring = backendMeasuring || optimisticAct === 'measure';
  const isTestingAll = backendTestingAll || optimisticAct === 'all';
  const isAutoing = backendAutoing || optimisticAct === 'auto';

  async function handleRepairSysProxy() {
    if (conflictBusy) return;
    setConflictBusy(true);
    try {
      const res = await apiPost<{ ok: boolean; error?: string; conflicts?: ProxyConflictReport }>('/api/action', {
        action: 'repairSysProxy',
      });
      if (!res.ok) {
        onToast(res.error || '修复系统代理失败', true);
      } else {
        onToast('系统代理指向已修复并重新核验');
      }
      await onRefreshState();
    } catch (e) {
      onToast(e instanceof Error ? e.message : '修复系统代理失败', true);
    } finally {
      setConflictBusy(false);
    }
  }

  async function handleRecheckConflicts() {
    if (conflictBusy) return;
    setConflictBusy(true);
    try {
      const res = await apiPost<{ ok: boolean; conflicts?: ProxyConflictReport }>('/api/action', {
        action: 'checkConflicts',
      });
      if (res.conflicts && !res.conflicts.hasConflict) {
        onToast('检测通过：已无第三方代理冲突');
      } else {
        onToast('已刷新代理冲突状态');
      }
      await onRefreshState();
    } catch (e) {
      onToast(e instanceof Error ? e.message : '重新检测失败', true);
    } finally {
      setConflictBusy(false);
    }
  }

  async function handleKillCompeting(pid: number, label: string) {
    if (killingPid !== null || conflictBusy) return;
    setKillingPid(pid > 0 ? pid : 'all');
    setConflictBusy(true);
    try {
      const res = await apiPost<{
        ok: boolean;
        error?: string;
        killed?: string[];
        failed?: string[];
        conflicts?: ProxyConflictReport;
      }>('/api/action', {
        action: 'killCompetingProcs',
        pid,
      });
      if (!res.ok) {
        onToast(res.error || `结束 ${label} 失败`, true);
      } else if (res.killed && res.killed.length > 0) {
        onToast(`已结束外部代理：${res.killed.join('、')}`);
      } else {
        onToast('未发现运行中的外部代理进程');
      }
      await onRefreshState();
    } catch (e) {
      onToast(e instanceof Error ? e.message : `结束 ${label} 失败`, true);
    } finally {
      setKillingPid(null);
      setConflictBusy(false);
    }
  }
  const m = s.mesh || {};
  const r = s.remote || {};
  const prof = s.profiles;
  const isCustomProfile = prof?.activeKind === 'custom';
  const servicesAllowed = isServicesAllowed(prof);
  const remoteAllowed = isRemoteAllowed(prof);
  const meshAllowed = isMeshAllowed(prof);
  const online = !!s.online;
  const builtinOn = !!(c.coreRunning || c.mode === 'builtin');
  const pBusy = !!(c.downloading || proxyPowerPending);
  const pOn = proxyPowerPending === 'stopping' ? false : proxyPowerPending ? true : online;
  const topUnreadNotice = (s.notices || []).find((n) => !n.read);
  const effectiveSysProxy = pendingSwitch.sysProxy !== undefined ? pendingSwitch.sysProxy : !!c.systemProxy;
  const effectiveTun = pendingSwitch.tun !== undefined ? pendingSwitch.tun : !!c.tunEnabled;
  const effectiveAllowLan = pendingSwitch.allowLan !== undefined ? pendingSwitch.allowLan : !!c.allowLan;

  const showSecurityBadge = servicesAllowed && (builtinOn || !!c.ssfpAvailable);
  const allPeers = (m.peers || []).filter((p) => !p.self);
  const deskPeers = allPeers.filter(isDesktopPeer);
  const quickPeers = [...(deskPeers.length ? deskPeers : allPeers)]
    .sort((a, b) => (b.online ? 2 : 0) + (b.deviceId ? 1 : 0) - ((a.online ? 2 : 0) + (a.deviceId ? 1 : 0)))
    .slice(0, 3);
  const recentEvents = logEvents.slice(0, 4);

  const delayCls =
    online && s.delayMs && s.delayMs > 0
      ? s.delayMs < 260
        ? 'good'
        : s.delayMs < 500
          ? 'mid'
          : 'bad'
      : '';
  const lossVal = s.lossPct || 0;
  const lossCls = online ? (lossVal === 0 ? 'good' : lossVal <= 5 ? 'mid' : 'bad') : '';
  const jitterCls =
    online && s.jitterMs && s.jitterMs > 0
      ? s.jitterMs < 80
        ? 'good'
        : s.jitterMs < 200
          ? 'mid'
          : 'bad'
      : '';
  const mbpsCls =
    online && s.downMbps && s.downMbps > 0
      ? s.downMbps >= 10
        ? 'good'
        : s.downMbps >= 3
          ? 'mid'
          : 'bad'
      : '';

  return (
    <section className="content" id="tabOverview">
      {!servicesAllowed ? (
        <SubscriptionCapabilityMatrix
          profiles={prof}
          switching={switchingProfile}
          onSwitchSmartRealm={onSwitchSmartRealm}
          onManageProfiles={() => onSelectTab('nodes')}
          onConfigSelfHostedRemote={onOpenSelfHostedRemote}
          onConfigSelfHostedMesh={onOpenSelfHostedMesh}
        />
      ) : null}

      {topUnreadNotice ? (
        <div className={`notice-banner${topUnreadNotice.level === 'warn' || topUnreadNotice.level === 'critical' ? ' warn' : ''}`}>
          <div className="notice-banner-main">
            <span className={`pill ${topUnreadNotice.category === 'security' ? 'pill-amber' : 'pill-blue'}`} style={{ fontSize: 10.5, padding: '1px 7px' }}>
              {topUnreadNotice.category === 'security' ? '安全提醒' : '公告'}
            </span>
            <strong className="notice-banner-title">{topUnreadNotice.title}</strong>
            {topUnreadNotice.body ? (
              <span className="notice-banner-body">{topUnreadNotice.body}</span>
            ) : null}
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => onReadNotice(topUnreadNotice.id)}
          >
            知道了
          </button>
        </div>
      ) : null}

      <div className="card hero">
        <div className="hero-main">
          <button
            type="button"
            className={`power-btn${pOn ? ' on' : ''}${pBusy ? ' busy' : ''}`}
            disabled={pBusy}
            onClick={onToggleProxyPower}
            data-tip={
              builtinOn
                ? '点击关闭内置加速引擎'
                : online
                  ? '当前为外部代理，点击平滑切换至内置内核'
                  : '点击一键启动内置加速引擎'
            }
          >
            {pBusy ? (
              <span className="spin-dot" style={{ width: 18, height: 18, borderWidth: 2.4 }} />
            ) : (
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round">
                <path d="M18.36 6.64a9 9 0 1 1-12.73 0" />
                <line x1="12" y1="2" x2="12" y2="12" />
              </svg>
            )}
          </button>
          <div className="hero-left">
            <div className="hero-node">
              {c.downloading ? '正在准备内置加速内核…' : online ? <NodeName name={s.node || '已连接'} /> : '代理未开启'}
            </div>
            <div className="hero-tags">
              {!online ? (
                <span className="pill pill-gray">待机中</span>
              ) : s.fixed && s.fixedSource === 'smart' ? (
                <span
                  className="pill pill-blue"
                  data-tip="云端智能调度已按综合评分优选当前线路（并非手动锁定）；点击右侧「自动择优」可切回本机原生测速"
                >
                  云端智能择优
                </span>
              ) : s.fixed ? (
                <button
                  type="button"
                  className="pill pill-amber pill-click"
                  disabled={isAutoing}
                  onClick={() => {
                    setOptimisticAct('auto');
                    onAction('auto', '正在解除手动锁定并恢复自动择优…');
                  }}
                  data-tip="当前节点已被手动锁定（点击立即解除锁定并恢复自动择优）"
                >
                  手动锁定 · 解锁
                </button>
              ) : (
                <span className="pill pill-blue" data-tip="代理内核正在按实时延迟自动择优选择线路">
                  自动择优
                </span>
              )}
              <span className={`pill ${builtinOn ? 'pill-green' : online ? 'pill-amber' : 'pill-gray'}`}>
                {builtinOn ? '内置内核' : online ? '外部代理' : '未运行'}
              </span>
              {isCustomProfile ? (
                <button
                  type="button"
                  className="pill pill-amber pill-click"
                  onClick={() => onSelectTab('nodes')}
                  data-tip="当前使用外部自定义订阅（原样运行、不受灵域管控），点击切换订阅源"
                >
                  外部订阅 · {prof?.activeName || '自定义'}
                </button>
              ) : (
                <span
                  className="ip-chip"
                  data-tip={
                    servicesAllowed && builtinOn && c.ippure?.ok
                      ? `点击复制固定出口 IP · IPPure 风险 ${c.ippure.fraudScore}/100（${c.ippure.grade}，${c.ippure.isResidential ? '原生住宅' : '非住宅'}）`
                      : '点击复制固定出口 IP'
                  }
                  onClick={onCopyExitIP}
                >
                  {s.exitIP ? `出口 ${s.exitIP}` : '出口 —'}
                  {servicesAllowed && builtinOn && c.ippure?.ok && typeof c.ippure.fraudScore === 'number'
                    ? ` · 风险 ${c.ippure.fraudScore}`
                    : ''}
                </span>
              )}
              {showSecurityBadge || (servicesAllowed && builtinOn && c.splitMode === 'smart' && c.fastAvailable) ? (
                <button
                  type="button"
                  className={`pill pill-click ${
                    c.exitGuardBlocked
                      ? 'pill-red'
                      : c.ssfpEnabled && c.ssfpAvailable
                        ? 'pill-green'
                        : 'pill-blue'
                  }`}
                  onClick={() => onSelectTab('security')}
                  data-tip={
                    c.exitGuardBlocked
                      ? '固定出口核验异常已触发熔断，点击进入「安全加固」排查'
                      : c.splitMode === 'smart' && c.fastAvailable
                        ? `智能分流中（两条独立轨道）：\n· 轨道 A 家宽中转：${s.node || 'SmartRealm'}（即本页显示线路）\n· 轨道 B 极速单跳：${s.fastNode || c.fastActiveNode || '自动择优'}（普通海外/测速直出）\n点击进入安全加固切换模式`
                        : `全局固定家宽模式${c.ssfpEnabled && c.ssfpAvailable ? ` · 已开启 ${c.ssfpGroup || 'SSFP'} 抗指纹` : ''} · 点击进入安全加固`
                  }
                >
                  {c.exitGuardBlocked
                    ? '出口已熔断'
                    : `${c.splitMode === 'smart' && c.fastAvailable ? '智能分流' : '全局家宽'}${c.ssfpEnabled && c.ssfpAvailable ? ' · 抗指纹' : ''}`}
                </button>
              ) : null}
            </div>
          </div>
        </div>
        <div className="hero-actions">
          <button
            type="button"
            className="btn hero-btn-measure"
            disabled={!online || isMeasuring}
            onClick={() => {
              setOptimisticAct('measure');
              onAction('measure', '正在实测当前线路…');
            }}
          >
            {isMeasuring ? (
              <span className="btn-spin-inline">
                <span className="spin-dot" />
                实测中…
              </span>
            ) : (
              '测当前线'
            )}
          </button>
          <button
            type="button"
            className="btn hero-btn-all"
            disabled={!online || isTestingAll}
            onClick={() => {
              setOptimisticAct('all');
              onAction('all', '正在全量测速所有节点…');
            }}
          >
            {isTestingAll ? (
              <span className="btn-spin-inline">
                <span className="spin-dot" />
                {(guardSpeedProg?.total || 0) > 0
                  ? `测速 ${guardSpeedProg?.done || 0}/${guardSpeedProg?.total || 0}`
                  : '测速中…'}
              </span>
            ) : (
              '全量测速'
            )}
          </button>
          <button
            type="button"
            className="btn btn-primary hero-btn-auto"
            disabled={!online || isAutoing}
            onClick={() => {
              setOptimisticAct('auto');
              onAction('auto', '正在恢复自动择优…');
            }}
          >
            {isAutoing ? (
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

      <div className="metrics-grid">
        <div className="metric-card">
          <div className="metric-label">往返延迟</div>
          <div className={`metric-val ${delayCls}`}>{online && s.delayMs && s.delayMs > 0 ? `${s.delayMs} ms` : '—'}</div>
        </div>
        <div className="metric-card">
          <div className="metric-label">实时丢包</div>
          <div className={`metric-val ${lossCls}`}>{online ? `${lossVal}%` : '—'}</div>
        </div>
        <div className="metric-card">
          <div className="metric-label">网络抖动</div>
          <div className={`metric-val ${jitterCls}`}>
            {online && s.jitterMs && s.jitterMs > 0 ? `${s.jitterMs} ms` : online ? '0 ms' : '—'}
          </div>
        </div>
        <div className="metric-card">
          <div className="metric-label">实测吞吐</div>
          <div className={`metric-val ${mbpsCls}`}>
            {online && s.downMbps && s.downMbps > 0 ? `${s.downMbps.toFixed(1)} Mbps` : online ? '就绪' : '—'}
          </div>
        </div>
      </div>

      <div className="two-col">
        <div className="card">
          <div className="ctrl-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              <span className="ctrl-title">环境与代理冲突</span>
              {conflicts?.hasConflict ? (
                <span className={`pill ${conflicts.severity === 'err' ? 'pill-red' : 'pill-amber'}`}>
                  {conflicts.sysProxyHijacked
                    ? '代理被篡改'
                    : (conflicts.competingProcs?.length || 0) > 0
                      ? `${conflicts.competingProcs!.length} 个冲突进程`
                      : '需关注'}
                </span>
              ) : (
                <span className="pill pill-green">环境纯净</span>
              )}
            </div>
            <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
              {(conflicts?.competingProcs?.length || 0) > 0 ? (
                <button
                  type="button"
                  className="btn btn-sm btn-danger-soft"
                  disabled={conflictBusy}
                  onClick={() => void handleKillCompeting(0, '全部外部代理')}
                >
                  {killingPid === 'all' ? '结束中…' : '一键结束全部'}
                </button>
              ) : null}
              <button
                type="button"
                className="btn btn-sm"
                disabled={conflictBusy}
                onClick={() => void handleRecheckConflicts()}
              >
                {conflictBusy && killingPid === null ? '检测中…' : '重新检测'}
              </button>
            </div>
          </div>

          {!conflicts?.hasConflict ? (
            <div className="env-clean-box">
              <div className="env-clean-title">未检测到其他 VPN / 代理进程</div>
              <div className="env-clean-desc">
                {c.downloading
                  ? '正在安全下载并校验内置 Mihomo 内核，请稍候几秒…'
                  : builtinOn
                    ? '当前仅由灵域内置内核接管，不会出现双重代理套娃。'
                    : online
                      ? '检测到外部代理正在运行，点击上方电源按钮可一键迁移至内置内核。'
                      : '本机环境纯净，点击上方电源按钮即可一键启动内置内核。'}
              </div>
            </div>
          ) : (
            <div className="env-conflict-list">
              {conflicts.sysProxyHijacked ? (
                <div className="env-conflict-row err">
                  <div className="env-conflict-meta">
                    <span className="env-conflict-name">系统代理指向异常</span>
                    <span className="env-conflict-sub">{conflicts.sysProxyCurrent || '未指向灵域本地端口'}</span>
                  </div>
                  {builtinOn ? (
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={conflictBusy}
                      onClick={() => void handleRepairSysProxy()}
                    >
                      {conflictBusy && killingPid === null ? '修复中…' : '一键修复'}
                    </button>
                  ) : null}
                </div>
              ) : null}

              {(conflicts.competingProcs || []).map((proc) => (
                <div key={`${proc.name}-${proc.pid || 0}`} className="env-conflict-row">
                  <div className="env-conflict-meta">
                    <span className="env-conflict-name">{proc.name}</span>
                    <span className="env-conflict-sub">
                      {proc.pid ? `PID ${proc.pid}` : '运行中'}
                      {proc.path ? ` · ${proc.path}` : ''}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm btn-danger-soft"
                    disabled={conflictBusy || !proc.pid}
                    onClick={() => void handleKillCompeting(proc.pid || 0, proc.name)}
                  >
                    {killingPid === proc.pid ? '结束中…' : '结束进程'}
                  </button>
                </div>
              ))}

              {((conflicts.competingPorts?.length || 0) > 0 || (conflicts.envVars?.length || 0) > 0) && (
                <div className="env-conflict-extra">
                  {(conflicts.competingPorts?.length || 0) > 0 ? (
                    <span>监听端口：{conflicts.competingPorts!.join(' / ')}</span>
                  ) : null}
                  {(conflicts.envVars?.length || 0) > 0 ? (
                    <span>环境变量：{conflicts.envVars!.join(', ')}</span>
                  ) : null}
                </div>
              )}
            </div>
          )}
          {c.lastError ? <div className="err-box">{c.lastError}</div> : null}
        </div>

        <div className="card">
          <div className="ctrl-head">
            <span className="ctrl-title">接管模式（内置内核）</span>
          </div>
          <div className="switch-row">
            <div className="switch-meta">
              <span className="switch-name">系统代理（HTTP / SOCKS5）</span>
              <span className="switch-desc">免管理员权限，浏览器与主流软件即时生效</span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={builtinOn && effectiveSysProxy}
              className={`switch${builtinOn && effectiveSysProxy ? ' on' : ''}${pendingSwitch.sysProxy !== undefined ? ' busy' : ''}`}
              disabled={!builtinOn || pendingSwitch.sysProxy !== undefined}
              onClick={() =>
                handleToggleTakeover(
                  'sysProxy',
                  !!c.systemProxy,
                  'toggleSysProxy',
                  c.systemProxy ? '正在关闭系统代理…' : '正在开启系统代理…',
                )
              }
            />
          </div>
          <div className="switch-row">
            <div className="switch-meta">
              <span className="switch-name">TUN 全局虚拟网卡</span>
              <span className="switch-desc">全局接管终端与游戏（自动放行内网与企业分流 DNS）</span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={builtinOn && effectiveTun}
              className={`switch${builtinOn && effectiveTun ? ' on' : ''}${pendingSwitch.tun !== undefined ? ' busy' : ''}`}
              disabled={!builtinOn || pendingSwitch.tun !== undefined}
              onClick={() =>
                handleToggleTakeover(
                  'tun',
                  !!c.tunEnabled,
                  'toggleTun',
                  c.tunEnabled ? '正在关闭 TUN 全局…' : '正在开启 TUN 全局…',
                )
              }
            />
          </div>
          <div className="switch-row">
            <div className="switch-meta">
              <span className="switch-name">局域网共享代理（Allow LAN）</span>
              <span className="switch-desc">{`同 Wi-Fi 手机、平板或主机通过本机 ${c.mixedPort || 28933} 端口共享加速`}</span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={builtinOn && effectiveAllowLan}
              className={`switch${builtinOn && effectiveAllowLan ? ' on' : ''}${pendingSwitch.allowLan !== undefined ? ' busy' : ''}`}
              disabled={!builtinOn || pendingSwitch.allowLan !== undefined}
              onClick={() =>
                handleToggleTakeover(
                  'allowLan',
                  !!c.allowLan,
                  'toggleAllowLan',
                  c.allowLan ? '正在关闭局域网共享代理…' : '正在开启局域网共享代理…',
                )
              }
            />
          </div>
        </div>
      </div>

      <div className="two-col ov-bottom-row">
        <div className="card">
          <div className="ctrl-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              <span className="ctrl-title">快速远程 · 我的设备</span>
              <span
                className={`pill ${!remoteAllowed ? 'pill-amber' : r.running && (r.activeSessions || 0) > 0 ? 'pill-red' : r.running ? 'pill-green' : 'pill-gray'}`}
              >
                {!remoteAllowed ? '需灵域或自建中转' : r.running && (r.activeSessions || 0) > 0 ? '正在被控' : r.running ? '被控已就绪' : '本机被控未开'}
              </span>
            </div>
            <button className="link-btn" type="button" onClick={() => onSelectTab('remote')}>
              {remoteAllowed ? '全部设备 →' : '查看说明 →'}
            </button>
          </div>
          <div className="home-list">
            {!remoteAllowed && !meshAllowed ? (
              <div className="home-empty-hint">
                非灵域订阅下官方组网与远控已停用 ·{' '}
                <button type="button" className="link-btn" onClick={onOpenSelfHostedRemote}>
                  配置自建中转
                </button>
                {' / '}
                <button type="button" className="link-btn" onClick={onSwitchSmartRealm}>
                  切回灵域订阅
                </button>
              </div>
            ) : !m.running ? (
              <div className="home-empty-hint">
                {m.connecting ? (
                  '正在连接内置异地组网…'
                ) : (
                  <>
                    设备互联未开启 ·{' '}
                    <button type="button" className="link-btn" onClick={() => onSetMeshMode('builtin')}>
                      一键开启组网
                    </button>
                  </>
                )}
              </div>
            ) : !quickPeers.length ? (
              <div className="home-empty-hint">
                暂无其他同账号设备 ·{' '}
                <button type="button" className="link-btn" onClick={onOpenConnectModal}>
                  使用连接码远程
                </button>
              </div>
            ) : (
              quickPeers.map((p) => {
                const canCtrl = !!(p.online && p.deviceId);
                const key = p.deviceId || p.ip;
                const busy = !!connectingPeers[key];
                const activeSess = findRemoteSession(p.deviceId, p.ip, p.name);
                const lk = p.online ? friendlyLink(p.linkType) || '在线' : '离线';
                return (
                  <div className="home-peer-row" key={key}>
                    <div className="home-peer-left">
                      <div className="home-peer-ico">
                        <OsIcon os={p.os} />
                      </div>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="home-peer-name">{p.name || p.ip}</div>
                        <div className="home-peer-sub">
                          <span className={`dot-sm${p.online ? ' on' : ''}`} />
                          <span>{p.ip || ''}</span>
                          <span>·</span>
                          <span>{lk}</span>
                        </div>
                      </div>
                    </div>
                    {activeSess ? (
                      <button type="button" className="btn btn-sm btn-primary" onClick={() => onResumeRemote(activeSess.id)}>
                        远控窗口
                      </button>
                    ) : canCtrl ? (
                      <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => onConnectPeer(p)}>
                        {busy ? '连接中…' : '进入桌面'}
                      </button>
                    ) : (
                      <span className="pill pill-gray">{p.online ? '未装客户端' : '离线'}</span>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>

        <div className="card">
          <div className="ctrl-head">
            <span className="ctrl-title">最近事件动态</span>
            <button className="link-btn" type="button" onClick={() => onSelectTab('logs')}>
              全部日志 →
            </button>
          </div>
          <div className="home-list">
            {!recentEvents.length ? (
              <div className="home-empty-hint">暂无近期运行动态</div>
            ) : (
              recentEvents.map((ev, idx) => {
                const bCls = ev.level === 'err' ? 'm-err' : ev.level === 'warn' ? 'm-warn' : `m-${ev.module || 'system'}`;
                return (
                  <button type="button" className="home-ev-row" key={`${ev.time}-${idx}`} onClick={() => onSelectTab('logs')}>
                    <span className={`ev-badge ${bCls}`}>{ev.tag || '系统'}</span>
                    <span className="home-ev-title">{ev.title || ev.raw || ''}</span>
                    <span className="home-ev-time">{ev.time || ''}</span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
