import { useState } from 'react';
import { apiPost } from '../../shared/api';
import { friendlyLink, friendlyOS, isDesktopPeer } from '../../shared/format';
import type { AgentState, MeshPeer, PanelTab, RemoteDeskSessionInfo } from '../../shared/types';
import { OsIcon } from '../components/Icons';
import { isSelfRemoteTarget } from '../invite';
import { FeatureSetup } from '../components/ProfileGate';
import { isMeshAllowed, isRemoteAllowed, shortHostOfURL, needsMeshSetup } from '../../shared/serviceStatus';

interface RemotePageProps {
  state: AgentState | null;
  hostRemotePending: 'starting' | 'stopping' | null;
  connectingPeers: Record<string, boolean>;
  switchingProfile?: boolean;
  findRemoteSession: (deviceId?: string, ip?: string) => RemoteDeskSessionInfo | null;
  onToggleHostRemote: () => void;
  onConnectPeer: (peer: MeshPeer) => void;
  onResumeRemote: (sessionId?: string) => void;
  onCloseRemoteTab: (sessionId: string) => void;
  onOpenConnectModal: () => void;
  onOpenPermPassModal: () => void;
  onOpenMacPermModal: () => void;
  onOpenSelfHostedRemote: () => void;
  onSetMeshMode: (mode: string) => void;
  onSelectTab: (tab: PanelTab) => void;
  onSwitchSmartRealm: () => void;
  onRefresh: () => void;
  onCopyText: (txt: string, okMsg: string) => void;
  onToast: (msg: string, isErr?: boolean) => void;
}

export function RemotePage({
  state,
  hostRemotePending,
  connectingPeers,
  switchingProfile,
  findRemoteSession,
  onToggleHostRemote,
  onConnectPeer,
  onResumeRemote,
  onCloseRemoteTab,
  onOpenConnectModal,
  onOpenPermPassModal,
  onOpenMacPermModal,
  onOpenSelfHostedRemote,
  onSetMeshMode,
  onSelectTab,
  onSwitchSmartRealm,
  onRefresh,
  onCopyText,
  onToast,
}: RemotePageProps) {
  const [showTempCode, setShowTempCode] = useState(false);

  const s = state || {};
  const m = s.mesh || {};
  const r = s.remote || {};
  const usingCustomRelay = !!s.profiles?.remoteUsingCustom;
  const customRelayHost = shortHostOfURL(s.profiles?.customRemoteRelayUrl);
  const manualSetup = needsMeshSetup(s);
  const allPeers = (m.peers || []).filter((p) => !isSelfRemoteTarget(s, p));
  const peers = allPeers.filter(isDesktopPeer);
  const onlinePeers = peers.filter((p) => p.online);

  const isStarting = !!(r.starting || hostRemotePending === 'starting');
  const isStopping = !!(r.stopping || hostRemotePending === 'stopping');
  const isBusy = !!(r.downloading || isStarting || isStopping);
  const switchOn = isStarting ? true : isStopping ? false : !!r.running;
  const incomingCnt = r.running && r.activeSessions ? r.activeSessions : 0;

  let statusPillCls = 'pill pill-gray';
  let statusPillText: React.ReactNode = '未开启';
  let hostSub =
    r.lastError
      ? `上次开启失败：${r.lastError}`
      : '开启后，向信任的人提供本机设备 ID 和临时验证码，即可邀请对方远程协助。';

  if (!r.supported) {
    statusPillText = '暂不支持被控';
    hostSub = '当前系统仅支持发起远程控制';
  } else if (r.downloading) {
    statusPillCls = 'pill pill-blue';
    statusPillText = (
      <>
        <span className="spin-dot" />
        下载组件中…
      </>
    );
    hostSub = '首次开启正在下载并校验远程桌面引擎，请稍候';
  } else if (isStarting) {
    statusPillCls = 'pill pill-blue';
    statusPillText = (
      <>
        <span className="spin-dot" />
        正在开启…
      </>
    );
    hostSub = '正在后台静默启动远程桌面服务，通常需要 1～3 秒…';
  } else if (isStopping) {
    statusPillCls = 'pill pill-amber';
    statusPillText = (
      <>
        <span className="spin-dot" />
        正在关闭…
      </>
    );
    hostSub = '正在断开并停止本机远程被控服务…';
  } else if (r.running && r.needsPerm) {
    statusPillCls = 'pill pill-amber';
    statusPillText = '需系统授权';
    hostSub = '请完成下方 macOS 权限授权，即可允许其他设备远程查看与操作本机';
  } else if (r.running && incomingCnt > 0) {
    statusPillCls = 'pill pill-red';
    statusPillText = '正在被控制';
    hostSub = `当前有 ${incomingCnt} 个活跃远程控制会话正在访问本机桌面`;
  } else if (r.running) {
    statusPillCls = r.publicReady ? 'pill pill-green' : r.publicLastError ? 'pill pill-amber' : 'pill pill-blue';
    statusPillText = r.publicReady ? '中转已连接' : r.publicLastError ? '中转未连接' : '中转连接中';
    hostSub = r.publicReady
      ? '将本机设备 ID 和临时验证码发给信任的人。对方使用同一中转即可连接，无需组网。'
      : r.publicLastError || '正在连接中转服务器，连接后可通过设备 ID 接受远程协助。';
  }

  const missingPerms: string[] = [];
  if (r.needsScreenPerm) missingPerms.push('屏幕录制');
  if (r.needsAccessPerm) missingPerms.push('辅助功能');

  async function rotateTempCode() {
    onToast('正在刷新临时验证码…');
    try {
      await apiPost('/api/action', { action: 'rotateRemoteCode' });
      setShowTempCode(true);
      onToast('已生成新的临时验证码，旧码已作废');
      setTimeout(onRefresh, 300);
    } catch (e) {
      onToast(e instanceof Error ? e.message : '刷新失败', true);
    }
  }

  async function togglePermPass() {
    if (!r.permEnabled && !r.hasPermPassword) {
      onOpenPermPassModal();
      return;
    }
    const next = !r.permEnabled;
    try {
      await apiPost('/api/action', { action: 'setRemotePermPass', enabled: next, password: '' });
      onToast(next ? '已启用永久安全密码' : '已关闭永久安全密码');
      setTimeout(onRefresh, 250);
    } catch (e) {
      onToast(e instanceof Error ? e.message : '切换失败', true);
    }
  }

  async function toggleSameAcctNoCode() {
    const next = !r.sameAccountNoCode;
    try {
      await apiPost('/api/action', { action: 'setRemotePolicy', sameAccountNoCode: next });
      onToast(next ? '已开启同账号设备免密直连' : '已开启全设备验证码保护');
      setTimeout(onRefresh, 250);
    } catch (e) {
      onToast(e instanceof Error ? e.message : '设置失败', true);
    }
  }

  async function updateRotatePolicy(val: string) {
    try {
      await apiPost('/api/action', { action: 'setRemotePolicy', rotatePolicy: val });
      onToast('已更新临时验证码刷新策略');
      setTimeout(onRefresh, 250);
    } catch (e) {
      onToast(e instanceof Error ? e.message : '设置失败', true);
    }
  }

  async function kickSessions() {
    try {
      await apiPost('/api/action', { action: 'kickRemoteSessions' });
      onToast('已立即断开当前远程控制会话');
      setTimeout(onRefresh, 300);
    } catch (e) {
      onToast(e instanceof Error ? e.message : '断开失败', true);
    }
  }

  const sortedPeers = [...peers].sort(
    (a, b) => (b.online ? 2 : 0) + (b.deviceId ? 1 : 0) - ((a.online ? 2 : 0) + (a.deviceId ? 1 : 0)),
  );

  if (!isRemoteAllowed(s.profiles)) {
    return (
      <FeatureSetup
        kind="remote"
        state={s}
        switching={switchingProfile}
        onConfigure={onOpenSelfHostedRemote}
        onSwitchSmartRealm={onSwitchSmartRealm}
      />
    );
  }

  return (
    <section className="content">
      <div className="host-bar">
        <div className="host-bar-top">
          <div className="host-left">
            <div className="host-icon">
              <svg viewBox="0 0 24 24" width={20} height={20} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="2" y="3" width="20" height="14" rx="2" />
                <line x1="8" y1="21" x2="16" y2="21" />
                <line x1="12" y1="17" x2="12" y2="21" />
              </svg>
            </div>
            <div>
              <div className="host-name">
                <span>{m.selfName && m.selfName !== '本机' ? `本机 · ${m.selfName}` : '本机'}</span>
                <span className={statusPillCls} data-tip={r.running ? (r.publicReady ? '两端优先尝试 P2P 直连，无法直连时通过中转传输。' : r.publicLastError) : undefined}>
                  {statusPillText}
                </span>
                {usingCustomRelay ? (
                  <button
                    type="button"
                    className="pill pill-blue pill-click"
                    onClick={onOpenSelfHostedRemote}
                    data-tip={`自建中转：${customRelayHost}，点击修改或清除`}
                  >
                    <span style={{ maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis' }}>自建中转 · {customRelayHost}</span>
                  </button>
                ) : null}
              </div>
              <div className="host-sub">{hostSub}</div>
            </div>
          </div>
          <div className="host-right">
            <button type="button" className="btn btn-sm" onClick={onOpenSelfHostedRemote}>
              配置中转
            </button>
            <span className="host-toggle-label">允许被远程控制</span>
            <button
              type="button"
              className={`switch${switchOn ? ' on' : ''}${isBusy ? ' busy' : ''}`}
              role="switch"
              aria-label="允许被远程控制"
              aria-checked={switchOn}
              disabled={isBusy || !r.supported}
              onClick={onToggleHostRemote}
            />
          </div>
        </div>

        {incomingCnt > 0 ? (
          <div className="controlled-banner">
            <div className="controlled-banner-left">
              <span className="controlled-tag">
                <span className="controlled-dot" />
                <span>被控中</span>
              </span>
              <span className="controlled-sep" />
              <span className="controlled-sub">
                本机当前正被远程控制 · {incomingCnt} 个活跃会话
                {r.sessionPeers?.length ? `（${r.sessionPeers.join('、')}）` : ''}
              </span>
            </div>
            <button className="btn btn-sm" type="button" onClick={kickSessions}>
              断开所有远控
            </button>
          </div>
        ) : null}

        {r.running ? (
          <div className="code-panel">
            <div className="code-cards">
              <div className="code-box">
                <div className="code-box-head">
                  <span>本机设备 ID</span>
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => onCopyText(r.deviceCode || '', '已复制设备 ID')}
                  >
                    复制
                  </button>
                </div>
                <div className="code-box-val selectable">{r.deviceCode || '---- ----'}</div>
                <div className="code-box-foot"><span>固定设备识别码</span></div>
              </div>

              <div className="code-box">
                <div className="code-box-head">
                  <span>临时验证码</span>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button type="button" className="link-btn" onClick={() => setShowTempCode((v) => !v)}>
                      {showTempCode ? '隐藏' : '显示'}
                    </button>
                    <button type="button" className="link-btn" onClick={rotateTempCode}>
                      刷新
                    </button>
                  </div>
                </div>
                <div className="code-box-val selectable">{showTempCode ? r.tempCode || '------' : '••••••'}</div>
                <div className="code-box-foot">
                  <span>
                    {(r.tempRotatePolicy || 'afteruse') === 'afteruse'
                      ? '用后自动重置新码'
                      : r.tempRotatePolicy === 'hourly'
                        ? '每小时自动重置新码'
                        : r.tempRotatePolicy === 'onstart'
                          ? '每次开启被控时重置'
                          : '手动刷新前持续有效'}
                  </span>
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => {
                      if (!r.tempCode) {
                        onToast('请先开启本机远程被控', true);
                        return;
                      }
                      onCopyText(
                        `灵域 · CloudRealm 远程协助\n设备 ID：${r.deviceCode || ''}\n临时验证码：${r.tempCode}`,
                        '已复制设备 ID 与临时验证码',
                      );
                    }}
                  >
                    一键复制
                  </button>
                </div>
              </div>

              <div className="code-box">
                <div className="code-box-head">
                  <span>永久安全密码</span>
                  <button
                    type="button"
                    className={`switch${r.permEnabled ? ' on' : ''}`}
                    style={{ transform: 'scale(0.84)' }}
                    role="switch"
                    aria-checked={!!r.permEnabled}
                    aria-label="永久安全密码"
                    onClick={togglePermPass}
                  />
                </div>
                <div className="code-box-val" style={{ fontSize: 17, letterSpacing: 0 }}>
                  {r.permEnabled ? '已启用（••••••）' : r.hasPermPassword ? '已暂停' : '未设置'}
                </div>
                <div className="code-box-foot">
                  <span>无人值守远程专用</span>
                  <button type="button" className="link-btn" onClick={onOpenPermPassModal}>
                    设置 / 修改
                  </button>
                </div>
              </div>
            </div>

            <div className="code-policy-row">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <span>临时码刷新</span>
                <div className="seg-tabs">
                  {([
                    ['afteruse', '用后重置'],
                    ['hourly', '每小时'],
                    ['onstart', '每次开启'],
                    ['manual', '手动'],
                  ] as const).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={`seg-btn${(r.tempRotatePolicy || 'afteruse') === val ? ' active' : ''}`}
                      onClick={() => updateRotatePolicy(val)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              {!s.profiles?.localOnly ? (
                <div
                  style={{ display: 'flex', alignItems: 'center', gap: 8 }}
                  data-tip="允许通过同一账号验证的设备直接连接，无需输入临时验证码。"
                >
                  <span>同账号设备免密直连</span>
                  <button
                    type="button"
                    role="switch"
                    aria-label="同账号设备免密直连"
                    aria-checked={!!r.sameAccountNoCode}
                    className={`switch${r.sameAccountNoCode ? ' on' : ''}`}
                    style={{ transform: 'scale(0.88)' }}
                    onClick={toggleSameAcctNoCode}
                  />
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        {r.running && r.needsPerm ? (
          <div className="mac-perm-banner">
            <div className="mac-perm-banner-body">
              <div className="mac-perm-banner-head">
                <span className="mac-perm-banner-title">需 macOS 系统授权</span>
                <div className="mac-perm-banner-chips">
                  {missingPerms.map((p) => (
                    <span key={p} className="mac-perm-chip">
                      {p}
                    </span>
                  ))}
                </div>
              </div>
              <div className="mac-perm-banner-desc">
                点击右侧按钮打开系统设置并拖入「灵域」即可启用远控（当前为自签名构建，macOS 在跨版本更新后可能会重置授权）
              </div>
            </div>
            <button className="btn btn-sm btn-primary mac-perm-banner-btn" type="button" onClick={onOpenMacPermModal}>
              一键去授权
            </button>
          </div>
        ) : null}
      </div>

      <div className="sec-head">
        <div className="sec-title">
          <span>可远控设备</span>
          <span className="sec-count">
            {!m.running
              ? '无需组网'
              : !peers.length
                ? '0 台桌面设备'
                : `组网内 ${onlinePeers.length} 台在线 · 共 ${peers.length} 台`}
          </span>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          {m.running ? (
            <button type="button" className="btn btn-sm btn-primary" onClick={onOpenConnectModal}>
              连接码
            </button>
          ) : null}
          <button type="button" className="btn btn-sm" onClick={onRefresh}>
            刷新
          </button>
        </div>
      </div>

      {!m.running ? (
        <div className="empty-card">
          <div className="empty-icon">
            <svg viewBox="0 0 24 24" width={24} height={24} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="2" y="3" width="20" height="14" rx="2" />
              <line x1="8" y1="21" x2="16" y2="21" />
              <line x1="12" y1="17" x2="12" y2="21" />
            </svg>
          </div>
          <div className="empty-title">用设备 ID 连接另一台电脑</div>
          <div className="empty-sub">
            请对方使用同一中转并开启「允许被远程控制」，然后输入对方的设备 ID 和验证码。开启组网后，还可以在这里查看专网设备。
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
            <button type="button" className="btn btn-primary" onClick={onOpenConnectModal}>
              输入连接码
            </button>
            {isMeshAllowed(s.profiles) && !manualSetup ? (
              <button type="button" className="btn" disabled={!!m.connecting} onClick={() => onSetMeshMode('builtin')}>
                {m.awaitingApproval ? '组网待审批' : m.connecting ? '组网连接中…' : '开启异地组网'}
              </button>
            ) : (
              <button type="button" className="btn" onClick={() => onSelectTab('mesh')}>
                配置组网
              </button>
            )}
          </div>
        </div>
      ) : !peers.length ? (
        <div className="empty-card">
          <div className="empty-icon">
            <svg viewBox="0 0 24 24" width={24} height={24} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="2" y="3" width="20" height="14" rx="2" />
              <line x1="8" y1="21" x2="16" y2="21" />
              <line x1="12" y1="17" x2="12" y2="21" />
            </svg>
          </div>
          <div className="empty-title">{allPeers.length > 0 ? '暂无可远程控制的桌面设备' : '暂无其他可远控设备'}</div>
          <div className="empty-sub">
            {allPeers.length > 0
              ? `当前专网内有 ${allPeers.length} 台服务器/路由节点，可在「异地组网」页面查看与复制内网 IP。`
              : '让另一台电脑加入同一专网，或点击「连接码」输入对方的设备 ID 和验证码。'}
          </div>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => (allPeers.length > 0 ? onSelectTab('mesh') : onRefresh())}
          >
            {allPeers.length > 0 ? '前往异地组网' : '刷新设备列表'}
          </button>
        </div>
      ) : (
        <div className="device-grid">
          {sortedPeers.map((p) => {
            const canControl = !!(p.online && p.deviceId);
            const key = p.deviceId || p.ip;
            const busy = !!connectingPeers[key];
            const activeSess = findRemoteSession(p.deviceId, p.ip);
            const metaParts = [friendlyOS(p.os)];
            if (p.online) {
              const lk = friendlyLink(p.linkType);
              if (lk) metaParts.push(lk);
            } else {
              metaParts.push('离线');
            }
            if (activeSess) metaParts.push('远程连接中');
            return (
              <div key={key} className={`device-card ${p.online ? (canControl ? 'ready' : '') : 'offline'}`}>
                <div className="device-top">
                  <div className="device-avatar">
                    <OsIcon os={p.os} />
                  </div>
                  <div className="device-info">
                    <div className="device-name">{p.name || p.ip}</div>
                    <div className="device-meta">
                      <span className={`dot-sm${p.online ? ' on' : ''}`} />
                      <span>{metaParts.join(' · ')}</span>
                    </div>
                  </div>
                </div>
                <div className="device-foot">
                  <span className="device-ip">{p.ip || ''}</span>
                  {activeSess ? (
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button type="button" className="btn btn-sm btn-primary" onClick={() => onResumeRemote(activeSess.id)}>
                        显示远控窗口
                      </button>
                      <button type="button" className="btn btn-sm" onClick={() => onCloseRemoteTab(activeSess.id)}>
                        断开
                      </button>
                    </div>
                  ) : !p.online ? (
                    <span className="pill pill-gray">离线</span>
                  ) : canControl ? (
                    <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => onConnectPeer(p)}>
                      {busy ? '正在连接…' : '进入桌面'}
                    </button>
                  ) : (
                    <button type="button" className="btn btn-sm" onClick={onOpenConnectModal} data-tip="未获取到该设备的 ID，请输入对方提供的设备 ID 和验证码">
                      输入连接码
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
