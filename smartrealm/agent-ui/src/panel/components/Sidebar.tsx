import { buildSparkPoints, fmtBytes, fmtRate } from '../../shared/format';
import type { AgentState, LogEntryItem, PanelTab } from '../../shared/types';
import { BrandLogoSvg } from './Icons';

interface SidebarProps {
  state: AgentState | null;
  activeTab: PanelTab;
  speedHistory: number[];
  logEvents: LogEntryItem[];
  localRemoteSessionCount: number;
  checkingUpdate: boolean;
  onSelectTab: (tab: PanelTab) => void;
  onBrandVerClick: () => void;
  onCopyExitIP: () => void;
  onCopyMeshIP: () => void;
  onOpenWebConsole: () => void;
  onQuit: () => void;
}

export function Sidebar({
  state,
  activeTab,
  speedHistory,
  logEvents,
  localRemoteSessionCount,
  checkingUpdate,
  onSelectTab,
  onBrandVerClick,
  onCopyExitIP,
  onCopyMeshIP,
  onOpenWebConsole,
  onQuit,
}: SidebarProps) {
  const s = state || {};
  const m = s.mesh || {};
  const c = s.core || {};
  const prof = s.profiles;
  const isCustomProfile = prof?.activeKind === 'custom';
  const servicesAllowed = prof ? prof.servicesAllowed !== false : true;
  const remoteAllowed = prof ? (typeof prof.remoteAllowed === 'boolean' ? prof.remoteAllowed : servicesAllowed) : true;
  const meshAllowed = prof ? (typeof prof.meshAllowed === 'boolean' ? prof.meshAllowed : servicesAllowed) : true;
  const upg = s.upgrade || {};
  const online = !!s.online;
  const routes = s.routes || [];
  const tasks = s.tasks || [];
  const verStr = s.version ? `v${s.version}` : '—';

  const activeIncoming = s.remote?.activeSessions || 0;
  const liveDeskCount = s.remoteSessions?.length || localRemoteSessionCount;

  let remBadgeText = '未开';
  let remBadgeCls = 'nav-badge';
  if (!remoteAllowed) {
    remBadgeText = '仅灵域';
  } else if (activeIncoming > 0) {
    remBadgeText = '受控中';
    remBadgeCls = 'nav-badge warn';
  } else if (liveDeskCount > 0) {
    remBadgeText = '远控中';
    remBadgeCls = 'nav-badge ok';
  } else if (s.remote?.running) {
    remBadgeText = prof?.remoteUsingCustom ? '自建' : '就绪';
    remBadgeCls = 'nav-badge ok';
  } else if (prof?.remoteUsingCustom) {
    remBadgeText = '自建';
  }

  let meshBadgeText = '未开';
  let meshBadgeCls = 'nav-badge';
  if (!meshAllowed) {
    meshBadgeText = '仅灵域';
  } else if (m.running) {
    meshBadgeText = `${m.onlineCount || 0}/${m.totalCount || 0}`;
    meshBadgeCls = 'nav-badge ok';
  } else if (m.connecting) {
    meshBadgeText = '连接中';
  } else if (prof?.meshUsingCustom) {
    meshBadgeText = '自建';
  }

  let secBadgeText = '待机';
  let secBadgeCls = 'nav-badge';
  if (!servicesAllowed) {
    secBadgeText = '仅灵域';
  } else if (c.exitGuardBlocked) {
    secBadgeText = '熔断';
    secBadgeCls = 'nav-badge warn';
  } else if (c.ssfpEnabled && c.coreRunning) {
    secBadgeText = 'SSFP';
    secBadgeCls = 'nav-badge ok';
  } else if (c.coreRunning) {
    secBadgeText = '标准';
  }

  const runningTasks = tasks.filter((t) => t.status === 'running').length;
  const recentErrs = logEvents.filter((e) => e.level === 'err').length;

  const upTot = s.trafficUp || 0;
  const dnTot = s.trafficDown || 0;
  const totalBytes = upTot + dnTot;
  const upPct = totalBytes > 0 ? Math.max(8, Math.min(92, Math.round((upTot / totalBytes) * 100))) : 50;

  let verTip = `当前 ${verStr} · 点击检查新版本`;
  let verCls = 'brand-ver brand-ver-btn';
  if (upg.active) {
    verTip = upg.message || '正在下载客户端更新…';
    verCls += ' has-update';
  } else if (upg.readyToInstall && upg.targetVersion) {
    verTip = `${upg.targetVersion} 已下载并验签完成，点击确认安装并重启`;
    verCls += ' has-update';
  } else if (checkingUpdate) {
    verTip = '正在检查是否有新版本…';
  } else if (s.updateAvailable && s.latestVersion) {
    verTip = `发现新版本 ${s.latestVersion}，点击查看并决定是否升级`;
    verCls += ' has-update';
  }

  return (
    <aside className="sidebar">
      <div className="sidebar-drag" data-drag="1" />
      <div className="brand" data-drag="1">
        <div className="brand-logo">
          <BrandLogoSvg size={20} />
        </div>
        <div className="brand-meta">
          <div className="brand-title-row">
            <span className="brand-title">
              灵域 <span className="brand-sub-en">CloudRealm</span>
            </span>
            {m.account ? (
              <button
                type="button"
                className="brand-acct"
                onClick={() => onSelectTab('settings')}
                data-tip="当前绑定账号，点击管理账号与设置"
              >
                @{m.account}
              </button>
            ) : null}
          </div>
          <div className="brand-sub">
            <span className={`online-dot${online ? ' on' : ''}`} />
            <button type="button" className={verCls} onClick={onBrandVerClick} data-tip={verTip}>
              {upg.active ? (
                <>
                  <span className="spin-dot" style={{ width: 8, height: 8, borderWidth: 1.6 }} />
                  <span>{upg.percent || 0}%</span>
                </>
              ) : upg.readyToInstall && upg.targetVersion ? (
                <>
                  <span className="brand-ver-dot" style={{ background: 'var(--green)' }} />
                  <span>待安装</span>
                </>
              ) : checkingUpdate ? (
                <>
                  <span className="spin-dot" style={{ width: 8, height: 8, borderWidth: 1.6 }} />
                  <span>检查中</span>
                </>
              ) : s.updateAvailable && s.latestVersion ? (
                <>
                  <span>{verStr}</span>
                  <span className="brand-ver-dot" />
                  <span>新</span>
                </>
              ) : (
                verStr
              )}
            </button>
          </div>
        </div>
      </div>

      <nav className="nav">
        <button
          type="button"
          className={`nav-item${activeTab === 'overview' ? ' active' : ''}`}
          onClick={() => onSelectTab('overview')}
        >
          <span className="nav-left">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 2L2 7l10 5 10-5-10-5z" />
              <path d="M2 17l10 5 10-5" />
              <path d="M2 12l10 5 10-5" />
            </svg>
            <span>总览</span>
          </span>
          <span style={{ display: 'flex', gap: 5 }}>
            {c.update?.available && !c.update.auto && !c.update.scheduled ? (
              <span className="nav-badge ok" data-tip={`内核有新版 ${c.update.available}，由你决定什么时候更新`}>
                内核新版
              </span>
            ) : null}
            <span className={`nav-badge${online ? ' ok' : ''}`}>{online ? '在线' : '待机'}</span>
          </span>
        </button>

        <button
          type="button"
          className={`nav-item${activeTab === 'nodes' ? ' active' : ''}`}
          onClick={() => onSelectTab('nodes')}
        >
          <span className="nav-left">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="10" />
              <line x1="2" y1="12" x2="22" y2="12" />
              <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
            </svg>
            <span>代理节点</span>
          </span>
          <span className="nav-badge">{routes.length}</span>
        </button>

        <button
          type="button"
          className={`nav-item${activeTab === 'security' ? ' active' : ''}`}
          onClick={() => onSelectTab('security')}
        >
          <span className="nav-left">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
              <polyline points="9 12 11 14 15 10" />
            </svg>
            <span>安全加固</span>
          </span>
          <span className={secBadgeCls}>{secBadgeText}</span>
        </button>

        <div className="nav-divider" aria-hidden="true" />

        <button
          type="button"
          className={`nav-item${activeTab === 'remote' ? ' active' : ''}`}
          onClick={() => onSelectTab('remote')}
        >
          <span className="nav-left">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="2" y="3" width="20" height="14" rx="2" />
              <line x1="8" y1="21" x2="16" y2="21" />
              <line x1="12" y1="17" x2="12" y2="21" />
            </svg>
            <span>远程控制</span>
          </span>
          <span className={remBadgeCls}>{remBadgeText}</span>
        </button>

        <button
          type="button"
          className={`nav-item${activeTab === 'mesh' ? ' active' : ''}`}
          onClick={() => onSelectTab('mesh')}
        >
          <span className="nav-left">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="6" cy="6" r="3" />
              <circle cx="18" cy="6" r="3" />
              <circle cx="12" cy="18" r="3" />
              <line x1="8.7" y1="7.4" x2="15.3" y2="7.4" />
              <line x1="7.4" y1="8.7" x2="10.6" y2="15.3" />
              <line x1="16.6" y1="8.7" x2="13.4" y2="15.3" />
            </svg>
            <span>异地组网</span>
          </span>
          <span className={meshBadgeCls}>{meshBadgeText}</span>
        </button>

        <div className="nav-divider" aria-hidden="true" />

        <button
          type="button"
          className={`nav-item${activeTab === 'logs' ? ' active' : ''}`}
          onClick={() => onSelectTab('logs')}
        >
          <span className="nav-left">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />
            </svg>
            <span>运行日志</span>
          </span>
          {runningTasks > 0 ? (
            <span className="nav-badge ok">执行中</span>
          ) : recentErrs > 0 ? (
            <span className="nav-badge warn">{recentErrs}</span>
          ) : null}
        </button>

        <button
          type="button"
          className={`nav-item${activeTab === 'settings' ? ' active' : ''}`}
          onClick={() => onSelectTab('settings')}
        >
          <span className="nav-left">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
            <span>系统设置</span>
          </span>
        </button>
      </nav>

      <div className="side-dock">
        <div className="side-card">
          <div className="side-card-head">
            <span>实时速率</span>
            <span>{s.delayMs && s.delayMs > 0 ? `${s.delayMs} ms` : online ? '在线' : '待机'}</span>
          </div>
          <div className="side-spark-row">
            <div className="side-rates">
              <span className="c-dn">↓ {fmtRate(s.downSpeed)}</span>
              <span className="c-up">↑ {fmtRate(s.upSpeed)}</span>
            </div>
            <svg className="side-spark" viewBox="0 0 110 32" preserveAspectRatio="none">
              <polyline
                fill="none"
                stroke="var(--accent)"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                points={buildSparkPoints(speedHistory, 110, 32)}
              />
            </svg>
          </div>
        </div>

        <div className="side-card">
          <div className="side-card-head">
            <span>本机累计流量</span>
            <span>代理口径</span>
          </div>
          <div className="side-traffic-val">{fmtBytes(totalBytes)}</div>
          <div className="ratio-bar">
            <div className="ratio-up" style={{ width: `${upPct}%` }} />
            <div className="ratio-dn" style={{ width: `${100 - upPct}%` }} />
          </div>
          <div className="side-traffic-sub">
            <span>↑ {fmtBytes(upTot)}</span>
            <span>↓ {fmtBytes(dnTot)}</span>
          </div>
        </div>

        <div className="side-card">
          <div className="side-meta-list">
            <div className="side-meta-row">
              <span className="side-meta-k">{isCustomProfile ? '当前订阅' : '固定出口'}</span>
              {isCustomProfile ? (
                <span
                  className="side-meta-v"
                  style={{ cursor: 'pointer', color: 'var(--amber)' }}
                  data-tip="外部自定义订阅 · 非灵域管控（点击管理订阅源）"
                  onClick={() => onSelectTab('nodes')}
                >
                  外部 · 非管控
                </span>
              ) : (
                <span
                  className="side-meta-v"
                  style={{ cursor: 'pointer' }}
                  data-tip="点击复制固定出口 IP"
                  onClick={onCopyExitIP}
                >
                  {s.exitIP || '—'}
                </span>
              )}
            </div>
            <div className="side-meta-row">
              <span className="side-meta-k">实测吞吐</span>
              <span className="side-meta-v">{s.downMbps && s.downMbps > 0 ? `${s.downMbps.toFixed(1)} Mbps` : '—'}</span>
            </div>
            <div className="side-meta-row">
              <span className="side-meta-k">设备互联</span>
              <span
                className="side-meta-v"
                style={{ cursor: meshAllowed ? 'pointer' : 'default' }}
                data-tip={meshAllowed ? '点击复制本机互联 IP' : '非灵域订阅下官方组网已停用（可配置自建 Headscale 解锁）'}
                onClick={() => { if (meshAllowed) onCopyMeshIP(); }}
              >
                {!meshAllowed ? '已停用' : m.running && m.selfIP ? m.selfIP : m.connecting ? '连接中…' : '未开启'}
              </span>
            </div>
          </div>
        </div>

        <div className="side-btns">
          <button type="button" className="side-foot-btn" onClick={onOpenWebConsole}>
            Web 控制台 ↗
          </button>
          <button type="button" className="side-foot-quit" onClick={onQuit} data-tip="退出灵域">
            退出
          </button>
        </div>
      </div>
    </aside>
  );
}
