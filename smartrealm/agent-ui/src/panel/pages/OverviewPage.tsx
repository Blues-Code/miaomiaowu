import { useEffect, useState, type ReactNode } from 'react';
import { apiGet } from '../../shared/api';
import { useKept } from '../../shared/useKept';
import { PowerText, powerLook } from '../../shared/power';
import { fmtAgo, fmtBytes, fmtRate, friendlyLink, isDesktopPeer } from '../../shared/format';
import type {
  AgentState,
  LogEntryItem,
  MeshPeer,
  PanelTab,
  RemoteDeskSessionInfo,
  TrafficMonitorSnapshot,
} from '../../shared/types';
import { EnvUpdateCard } from '../components/EnvUpdateCard';
import { isSelfRemoteTarget } from '../invite';
import { NodeName, OsIcon } from '../components/Icons';
import { EventIcon } from '../components/EventTimeline';
import { LaneHero, type LaneDetail } from '../components/LaneHero';
import { eventUnix, latestByKind } from './logGroups';
import { envTile, type CheckErrors, type EnvRowAction } from './envUpdate';
import { fastNodeName, laneViews, type LaneId } from './lanes';
import { SetupOverview } from '../components/ProfileGate';
import { remoteStatus, isMeshAllowed, isRemoteAllowed, isProtectionAllowed, isServicesAllowed, needsMeshSetup } from '../../shared/serviceStatus';

interface OverviewPageProps {
  state: AgentState | null;
  logEvents: LogEntryItem[];
  proxyPowerPending: 'starting' | 'stopping' | 'migrating' | null;
  connectingPeers: Record<string, boolean>;
  switchingProfile?: boolean;
  /** 窗口不可见时停止读取线路流量。 */
  uiVisible: boolean;
  /** 左上角的状态提醒，与其他页面页头里的是同一套。 */
  alerts: ReactNode;
  alertCount: number;
  /** 熔断时占据主视觉底部一行，没有熔断时为 null。 */
  exitGuardAlert: ReactNode;
  findRemoteSession: (deviceId?: string, ip?: string) => RemoteDeskSessionInfo | null;
  onToggleProxyPower: () => void;
  onAction: (action: string, tip?: string, extra?: Record<string, unknown>) => void;
  onSelectTab: (tab: PanelTab) => void;
  onCopyExitIP: () => void;
  onCopyMeshIP: () => void;
  onConnectPeer: (peer: MeshPeer) => void;
  onResumeRemote: (sessionId?: string) => void;
  onOpenConnectModal: () => void;
  onSetMeshMode: (mode: string) => void;
  onReadNotice: (id: number) => void;
  onSwitchSmartRealm: () => void;
  onImport: () => void;
  onSignIn: (mode: 'default' | 'self') => void;
  onOpenSelfHostedRemote: () => void;
  onOpenSelfHostedMesh: () => void;
  checkingAll: boolean;
  checkErrors: CheckErrors;
  onCheckAll: () => void;
  onUpdateAction: (action: EnvRowAction) => void;
  onOpenChangelog: () => void;
  onRefreshState: () => Promise<void>;
  onToast: (msg: string, isErr?: boolean) => void;
}

/** 三个接管开关。说明写在悬停提示里，方块上只留名称和一句状态。 */
const TAKEOVERS = [
  {
    key: 'sysProxy',
    action: 'toggleSysProxy',
    name: '系统代理',
    on: '浏览器和常用软件',
    tip: () => 'HTTP / SOCKS5 系统代理，不需要管理员权限，浏览器和主流软件立即生效',
    icon: <path d="M5 9h11M13 5.5 16.5 9 13 12.5M19 15H8M11 11.5 7.5 15 11 18.5" />,
  },
  {
    key: 'tun',
    action: 'toggleTun',
    name: 'TUN 全局',
    on: '终端和游戏',
    tip: () => '虚拟网卡，接管终端、游戏等不走系统代理的程序，自动放行内网和企业 DNS',
    icon: <path d="M4 18v-5a8 8 0 0 1 16 0v5M9 18v-5a3 3 0 0 1 6 0v5" />,
  },
  {
    key: 'allowLan',
    action: 'toggleAllowLan',
    name: '局域网共享',
    on: '手机和平板',
    tip: (port: number) => `同一 Wi-Fi 下的手机、平板可以通过本机 ${port} 端口上网`,
    icon: <><path d="M5 10.5a10 10 0 0 1 14 0M8 14a5.7 5.7 0 0 1 8 0" /><circle cx="12" cy="17.5" r="1" /></>,
  },
] as const;

/** 数值好坏的分档：超过第一个值提醒，超过第二个值标红。 */
function gradeUp(v: number, warn: number, bad: number): string {
  return v > bad ? 'bad' : v > warn ? 'mid' : '';
}

export function OverviewPage({
  state,
  logEvents,
  proxyPowerPending,
  connectingPeers,
  switchingProfile,
  uiVisible,
  alerts,
  alertCount,
  exitGuardAlert,
  findRemoteSession,
  onToggleProxyPower,
  onAction,
  onSelectTab,
  onCopyExitIP,
  onCopyMeshIP,
  onConnectPeer,
  onResumeRemote,
  onOpenConnectModal,
  onSetMeshMode,
  onReadNotice,
  onSwitchSmartRealm,
  onImport,
  onSignIn,
  onOpenSelfHostedRemote,
  onOpenSelfHostedMesh,
  checkingAll,
  checkErrors,
  onCheckAll,
  onUpdateAction,
  onOpenChangelog,
  onRefreshState,
  onToast,
}: OverviewPageProps) {
  const [optimisticAct, setOptimisticAct] = useState<'' | 'measure' | 'all' | 'auto'>('');
  const [pendingSwitch, setPendingSwitch] = useState<{
    sysProxy?: boolean;
    tun?: boolean;
    allowLan?: boolean;
  }>({});
  const [envOpen, setEnvOpen] = useState(false);
  const [monitor, setMonitor] = useKept<TrafficMonitorSnapshot | null>('overview.monitor', null);
  const s = state || {};
  const c = s.core || {};

  // 各线路当前的连接数。只在总览看得见、代理开着时每 5 秒读一次；读失败保留上一次的结果。
  const pollLanes = uiVisible && !!s.online;
  useEffect(() => {
    if (!pollLanes) return;
    let alive = true;
    const load = () =>
      apiGet<TrafficMonitorSnapshot>('/api/security/monitor')
        .then((snap) => alive && setMonitor(snap))
        .catch(() => {});
    void load();
    const timer = window.setInterval(load, 5000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [pollLanes]);

  useEffect(() => {
    if (!envOpen) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setEnvOpen(false);
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [envOpen]);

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

  const m = s.mesh || {};
  const r = s.remote || {};
  const prof = s.profiles;
  const isCustomProfile = prof?.activeKind === 'custom';
  const servicesAllowed = isServicesAllowed(prof);
  const protectionAllowed = isProtectionAllowed(prof);
  const remoteAllowed = isRemoteAllowed(prof);
  const meshAllowed = isMeshAllowed(prof);
  const online = !!s.online;
  const builtinOn = !!(c.coreRunning || c.mode === 'builtin');
  const showProxy = servicesAllowed || isCustomProfile || online || builtinOn;
  const pBusy = !!(c.downloading || proxyPowerPending);
  const topUnreadNotice = (s.notices || []).find((n) => !n.read);
  const takeoverNow = { sysProxy: !!c.systemProxy, tun: !!c.tunEnabled, allowLan: !!c.allowLan };

  const showSecurityBadge = protectionAllowed && (builtinOn || !!c.ssfpAvailable);
  const allPeers = (m.peers || []).filter((p) => !isSelfRemoteTarget(s, p));
  const deskPeers = allPeers.filter(isDesktopPeer);
  const quickPeers = [...(deskPeers.length ? deskPeers : allPeers)]
    .sort((a, b) => (b.online ? 2 : 0) + (b.deviceId ? 1 : 0) - ((a.online ? 2 : 0) + (a.deviceId ? 1 : 0)))
    .slice(0, 3);
  const recentEvents = latestByKind(logEvents, 3);

  const lanes = laneViews(s, monitor);
  const tile = envTile(s, checkErrors, checkingAll);
  const loss = s.lossPct || 0;
  const smartOn = c.splitMode === 'smart' && !!c.fastAvailable;
  const fingerprintOn = !!(c.ssfpEnabled && c.ssfpAvailable);
  const showMode = showSecurityBadge || (protectionAllowed && builtinOn && smartOn);
  const risk = protectionAllowed && builtinOn && c.ippure?.ok && typeof c.ippure.fraudScore === 'number' ? c.ippure : null;

  /** 主线路是谁选的：手动锁定时可以直接点「解锁」。 */
  function renderPickedBy() {
    if (!online) return null;
    if (s.fixed && s.fixedSource === 'smart') {
      return <span data-tip="云端按综合评分选的线路，不是手动锁定。点「自动择优」可以换回本机测速结果">云端择优</span>;
    }
    if (!s.fixed) return <span data-tip="内核按实时延迟自动选择线路">自动择优</span>;
    return (
      <button
        type="button"
        className="lane-link warn"
        disabled={isAutoing}
        onClick={() => {
          setOptimisticAct('auto');
          onAction('auto', '正在解除手动锁定并恢复自动择优…');
        }}
        data-tip="当前节点是手动锁定的，点击解除并恢复自动择优"
      >
        手动锁定 · 解锁
      </button>
    );
  }

  const relay = s.node ? <><NodeName name={s.node} /> · </> : null;
  const managedDetail: LaneDetail = {
    name: s.exitIP ? (
      <button
        type="button"
        className="lane-name-btn"
        onClick={onCopyExitIP}
        data-tip={
          risk
            ? `点击复制固定出口 IP · IPPure 风险 ${risk.fraudScore}/100（${risk.grade}，${risk.isResidential ? '原生住宅' : '非住宅'}）`
            : '点击复制固定出口 IP'
        }
      >
        {s.exitIP}
        {risk ? <em>风险 {risk.fraudScore}</em> : null}
      </button>
    ) : (
      '—'
    ),
    note: online ? <>{relay}{renderPickedBy()}</> : '代理未开启',
  };
  const plainDetail: LaneDetail = { name: <NodeName name={lanes[0].name} />, note: renderPickedBy() };
  const details: Record<LaneId, LaneDetail> = {
    guard: lanes.length === 3 ? managedDetail : plainDetail,
    fast: {
      name: smartOn && online ? <NodeName name={fastNodeName(s) || '自动选择'} /> : '—',
      note: !online ? '代理未开启' : smartOn ? (s.fastFixed ? '手动锁定' : '自动择优') : '全局家宽模式下不使用',
    },
    direct: { name: '本地网络', note: online ? '不经过代理' : '代理未开启' },
  };

  const powerTip = c.downloading
    ? '正在准备内置内核'
    : builtinOn
      ? '点击关闭代理'
      : online
        ? '正在用外部代理，点击换成内置内核'
        : '点击开启代理';
  const powerBusyText =
    !c.downloading && proxyPowerPending
      ? { starting: '正在开启…', stopping: '正在关闭…', migrating: '正在切换…' }[proxyPowerPending]
      : '正在准备内核…';
  const look = powerLook({ online, busy: pBusy, blocked: !!c.exitGuardBlocked });

  const metrics = [
    { label: '丢包', value: online ? `${loss}%` : '—', cls: online ? gradeUp(loss, 0, 5) : '' },
    { label: '抖动', value: online ? `${s.jitterMs || 0} ms` : '—', cls: online ? gradeUp(s.jitterMs || 0, 80, 200) : '' },
    { label: '实测吞吐', value: online && s.downMbps ? `${s.downMbps.toFixed(1)} Mbps` : '—', cls: '' },
    { label: '本机累计', value: fmtBytes((s.trafficUp || 0) + (s.trafficDown || 0)), cls: '', extra: true },
  ];

  const setup = !servicesAllowed && prof ? (
    <SetupOverview
      state={s}
      switching={switchingProfile}
      onSwitchSmartRealm={onSwitchSmartRealm}
      onImport={onImport}
      onSignIn={onSignIn}
      onSelectTab={onSelectTab}
      onOpenSelfHostedRemote={onOpenSelfHostedRemote}
      onOpenSelfHostedMesh={onOpenSelfHostedMesh}
    />
  ) : null;

  const speedButtons = [
    { act: 'measure' as const, busy: isMeasuring, text: '测当前线', busyText: '实测中', tip: '正在实测当前线路…' },
    {
      act: 'all' as const,
      busy: isTestingAll,
      text: '全量测速',
      busyText: guardSpeedProg?.total ? `测速 ${guardSpeedProg.done || 0}/${guardSpeedProg.total}` : '测速中',
      tip: '正在全量测速所有节点…',
    },
    { act: 'auto' as const, busy: isAutoing, text: '自动择优', busyText: '择优中', tip: '正在恢复自动择优…' },
  ];

  return (
    <section className="content" id="tabOverview">
      {showProxy ? <LaneHero
        lanes={lanes}
        details={details}
        alerts={
          <>
            {/* 提醒多的时候让出分流方式的位置，避免一排放不下压到彩带 */}
            {showMode && !c.exitGuardBlocked && alertCount < 2 ? (
              <button
                type="button"
                className="pill pill-click pill-plain"
                onClick={() => onSelectTab('security')}
                data-tip={
                  smartOn
                    ? '智能分流：AI 和风控网站走固定家宽，其他国外网站走极速线路，国内直连。点击去「安全」调整'
                    : `全局家宽：国外网站全部走固定家宽${fingerprintOn ? `，已开启 ${c.ssfpGroup || 'SSFP'} 抗指纹` : ''}。点击去「安全」调整`
                }
              >
                {smartOn ? '智能分流' : '全局家宽'}
                {fingerprintOn ? ' · 抗指纹' : ''}
              </button>
            ) : null}
            {online && !builtinOn && !isCustomProfile ? <span className="pill pill-amber">外部代理软件</span> : null}
            {alerts}
          </>
        }
        power={
          <div className="power">
            <button type="button" className={`power-btn is-${look}`} disabled={pBusy} onClick={onToggleProxyPower} aria-label={powerTip}>
              {pBusy ? (
                <span className="spin-dot spin-lg" />
              ) : (
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M12 4v8M7.2 7a7.2 7.2 0 1 0 9.6 0" />
                </svg>
              )}
            </button>
            <PowerText
              look={look}
              busyText={powerBusyText}
              builtin={builtinOn}
              sub={online ? `↓ ${fmtRate(s.downSpeed)}  ↑ ${fmtRate(s.upSpeed)}` : pBusy ? '请稍等' : '点一下开启'}
            />
          </div>
        }
        footer={
          exitGuardAlert || (
            <div className="lane-foot">
              {metrics.map((x) => (
                <div key={x.label} className={x.extra ? 'extra' : ''}>
                  {x.label} <b className={x.cls}>{x.value}</b>
                </div>
              ))}
              <span className="lane-foot-actions">
                {speedButtons.map((b) => (
                  <button
                    key={b.act}
                    type="button"
                    className="btn"
                    disabled={!online || b.busy}
                    onClick={() => {
                      setOptimisticAct(b.act);
                      onAction(b.act, b.tip);
                    }}
                  >
                    {b.busy ? <span className="spin-dot" /> : null}
                    {b.busy ? b.busyText : b.text}
                  </button>
                ))}
              </span>
            </div>
          )
        }
      /> : (
        <>
          {alertCount ? <div className="setup-actions">{alerts}</div> : null}
          {exitGuardAlert}
        </>
      )}

      {topUnreadNotice ? (
        <div className={`notice-banner${topUnreadNotice.level === 'warn' || topUnreadNotice.level === 'critical' ? ' warn' : ''}`}>
          <span className={`pill pill-xs ${topUnreadNotice.category === 'security' ? 'pill-amber' : 'pill-gray'}`}>
            {topUnreadNotice.category === 'security' ? '安全提醒' : '公告'}
          </span>
          <strong className="notice-banner-title">{topUnreadNotice.title}</strong>
          <span className="notice-banner-body" title={topUnreadNotice.body}>{topUnreadNotice.body}</span>
          <button type="button" className="link-btn" onClick={() => onReadNotice(topUnreadNotice.id)}>
            知道了
          </button>
        </div>
      ) : null}

      {!showProxy ? setup : null}

      <div className={showProxy ? "tiles" : "setup-env"}>
        {showProxy && TAKEOVERS.map((t) => {
          const now = takeoverNow[t.key];
          const pending = pendingSwitch[t.key];
          const on = builtinOn && (pending ?? now);
          return (
            <button
              key={t.key}
              type="button"
              role="switch"
              aria-checked={on}
              className={`tile${pending !== undefined ? ' busy' : ''}`}
              disabled={!builtinOn || pending !== undefined}
              data-tip={t.tip(c.mixedPort || 28933)}
              onClick={() => handleToggleTakeover(t.key, now, t.action, `正在${now ? '关闭' : '开启'}${t.name}…`)}
            >
              <span className="tile-ico">
                {pending !== undefined ? (
                  <span className="spin-dot" />
                ) : (
                  <svg viewBox="0 0 24 24" aria-hidden="true">{t.icon}</svg>
                )}
              </span>
              <span className="tile-main">
                <b>{t.name}</b>
                <small>{!builtinOn ? (online ? '需用内置内核' : '代理未开启') : pending !== undefined ? (pending ? '正在开启…' : '正在关闭…') : on ? t.on : '已关闭'}</small>
              </span>
            </button>
          );
        })}
        <div className={`tile tile-env ${tile.tone}`}>
          <button type="button" className="tile-open" onClick={() => setEnvOpen(true)} data-tip="查看代理环境、客户端和内核更新">
            <span className="tile-ico">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                {tile.tone === 'green' ? <path d="m6 12.5 4 4 8-9" /> : tile.tone === 'blue' ? <path d="M12 4.5v11M7.5 11.5 12 16l4.5-4.5M5.5 19.5h13" /> : <path d="M12 6v7.5M12 17.5v.1" />}
              </svg>
            </span>
            <span className="tile-main">
              <b>{tile.title}</b>
              <small>{tile.sub}</small>
            </span>
          </button>
          <button type="button" className="link-btn" onClick={() => (tile.opens ? setEnvOpen(true) : onCheckAll())}>
            {tile.action}
          </button>
        </div>
      </div>

      {showProxy ? setup : null}

      <div className={remoteAllowed || meshAllowed ? "home-cols" : "setup-history"}>
        {remoteAllowed || meshAllowed ? (
          <div className="card home-box">
            <div className="home-head">
              <span>我的设备</span>
              <span
                className={`home-state${remoteAllowed && r.running ? (r.activeSessions ? ' bad' : r.publicReady && !r.needsPerm ? ' ok' : '') : ''}`}
                data-tip={m.running && m.selfIP ? `本机组网 IP ${m.selfIP}，点击复制` : ''}
                onClick={() => m.running && m.selfIP && onCopyMeshIP()}
              >
                {!remoteAllowed ? '仅组网' : remoteStatus(r)}
              </span>
              <button className="link-btn" type="button" onClick={() => onSelectTab(remoteAllowed ? 'remote' : 'mesh')}>
                全部
              </button>
            </div>
            <div className="home-list">
              {!meshAllowed ? (
                <div className="home-empty-hint">
                  <button type="button" className="link-btn" onClick={onOpenConnectModal}>使用设备 ID 连接</button>
                </div>
              ) : !m.running ? (
                <div className="home-empty-hint">
                  {m.connecting ? (
                    m.awaitingApproval ? '组网等待管理员批准' : '正在连接异地组网…'
                  ) : needsMeshSetup(s) ? (
                    <button type="button" className="link-btn" onClick={() => onSelectTab('mesh')}>配置组网</button>
                  ) : (
                    <>
                      设备互联未开启 ·{' '}
                      <button type="button" className="link-btn" onClick={() => onSetMeshMode('builtin')}>
                        开启组网
                      </button>
                    </>
                  )}
                </div>
              ) : !quickPeers.length ? (
                <div className="home-empty-hint">
                  暂无其他组网设备
                  {remoteAllowed ? (
                    <button type="button" className="link-btn" onClick={onOpenConnectModal}>使用设备 ID 连接</button>
                  ) : null}
                </div>
              ) : (
                quickPeers.map((p) => {
                  const canCtrl = !!(remoteAllowed && p.online && p.deviceId);
                  const key = p.deviceId || p.ip;
                  const busy = !!connectingPeers[key];
                  const activeSess = findRemoteSession(p.deviceId, p.ip);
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
                        <button type="button" className="btn btn-sm" onClick={() => onResumeRemote(activeSess.id)}>
                          远控窗口
                        </button>
                      ) : canCtrl ? (
                        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onConnectPeer(p)}>
                          {busy ? '连接中…' : '进入桌面'}
                        </button>
                      ) : (
                        <span className="pill pill-gray">{p.online ? (remoteAllowed ? '无设备 ID' : '在线') : '离线'}</span>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        ) : null}
        <div className="card home-box">
          <div className="home-head">
            <span>最近动态</span>
            <button className="link-btn" type="button" onClick={() => onSelectTab('logs')}>
              全部
            </button>
          </div>
          <div className="home-list">
            {!recentEvents.length ? (
              <div className="home-empty-hint">暂无近期动态</div>
            ) : (
              recentEvents.map(({ key, items }) => {
                const ev = items[0];
                const oldest = items[items.length - 1];
                const times = items.length;
                const at = eventUnix(ev);
                const since = `${oldest.date === ev.date ? '' : `${oldest.date} `}${(oldest.time || '').slice(0, 5)}`;
                return (
                  <button
                    type="button"
                    className={`home-ev-row${ev.level === 'err' ? ' bad' : ev.level === 'warn' ? ' warn' : ''}`}
                    key={key}
                    onClick={() => onSelectTab('logs')}
                    data-tip={times > 1 ? `最近一次 ${ev.time}，${since} 起共 ${times} 次` : `${ev.date || ''} ${ev.time || ''}`.trim()}
                  >
                    <span className="home-peer-ico">
                      <EventIcon event={ev} />
                    </span>
                    <span className="home-ev-body">
                      <span className="home-ev-title">
                        <b>{ev.title || ev.raw || ''}</b>
                        {times > 1 ? <em>{times} 次</em> : null}
                      </span>
                      {ev.detail ? <span className="home-ev-sub">{ev.detail}</span> : null}
                    </span>
                    <time>{at ? fmtAgo(at) : ev.time || ''}</time>
                  </button>
                );
              })
            )}
          </div>
        </div>
      </div>

      {envOpen ? (
        <div className="modal-backdrop open" onMouseDown={(e) => e.target === e.currentTarget && setEnvOpen(false)}>
          <div className="modal env-sheet" role="dialog" aria-modal="true" aria-label="运行环境与更新">
            <EnvUpdateCard
              state={state}
              checking={checkingAll}
              checkErrors={checkErrors}
              onCheckAll={onCheckAll}
              onRowAction={(action) => {
                // 更新和换内核各有自己的弹窗，先收起这一层，避免叠在一起。
                setEnvOpen(false);
                onUpdateAction(action);
              }}
              onOpenChangelog={() => {
                setEnvOpen(false);
                onOpenChangelog();
              }}
              onRefreshState={onRefreshState}
              onToast={onToast}
            />
            <div className="modal-foot">
              <button type="button" className="btn" onClick={() => setEnvOpen(false)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
