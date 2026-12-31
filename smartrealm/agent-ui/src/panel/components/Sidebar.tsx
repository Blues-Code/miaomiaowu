import { useState, type ReactNode } from 'react';
import { fmtBytes, fmtRate } from '../../shared/format';
import type { AgentState, PanelTab } from '../../shared/types';
import { isTailscale, isMeshAllowed, isRemoteAllowed, isProtectionAllowed, remoteStatus, needsMeshSetup } from '../../shared/serviceStatus';
import { BrandLogoSvg } from './Icons';
import { NoticeBell, useDismiss } from './NoticeBell';

interface SidebarProps {
  state: AgentState | null;
  activeTab: PanelTab;
  /** 还没看过的异常数。 */
  newErrors: number;
  localRemoteSessionCount: number;
  checkingUpdate: boolean;
  onSelectTab: (tab: PanelTab) => void;
  onBrandVerClick: () => void;
  onCopyExitIP: () => void;
  onCopyMeshIP: () => void;
  onReadNotice: (id: number) => void;
  onOpenWebConsole: () => void;
  onQuit: () => void;
}

/** 图标统一 24 格、1.9 线宽。 */
const NAV: Array<{ tab: PanelTab; label: string; name: string; icon: ReactNode }> = [
  { tab: 'overview', label: '总览', name: '总览', icon: <><path d="M4 12a8 8 0 0 1 16 0M12 12l4-3" /><circle cx="12" cy="12" r="1.4" /><path d="M5 17h14" /></> },
  { tab: 'nodes', label: '节点', name: '代理节点', icon: <><circle cx="12" cy="12" r="8.5" /><path d="M3.5 12h17M12 3.5c3.3 3 3.3 14 0 17M12 3.5c-3.3 3-3.3 14 0 17" /></> },
  { tab: 'security', label: '安全', name: '安全加固', icon: <path d="M12 20.5s7-3.5 7-9V6l-7-2.5L5 6v5.5c0 5.5 7 9 7 9z" /> },
  { tab: 'remote', label: '远程', name: '远程控制', icon: <><rect x="3.5" y="5" width="17" height="11.5" rx="2.5" /><path d="M9 20h6" /></> },
  { tab: 'mesh', label: '组网', name: '异地组网', icon: <><circle cx="6" cy="7" r="2.5" /><circle cx="18" cy="7" r="2.5" /><circle cx="12" cy="17.5" r="2.5" /><path d="M8.5 7h7M7.4 9.2l3.3 6.2M16.6 9.2l-3.3 6.2" /></> },
  { tab: 'logs', label: '日志', name: '运行日志', icon: <path d="M3.5 12h4l2.5 7 4-14 2.5 7h4" /> },
  { tab: 'settings', label: '设置', name: '系统设置', icon: <><path d="M4 8h9M18 8h2M4 16h2M11 16h9" /><circle cx="15.5" cy="8" r="2.3" /><circle cx="8.5" cy="16" r="2.3" /></> },
];

/** 导航上的角标：bad 要尽快处理，info 有事可看。其余状态只写在悬停提示里，不占地方。 */
interface NavMark {
  tip: string;
  mark?: 'bad' | 'info';
  count?: number;
}

function navMarks(s: AgentState, newErrors: number, localSessions: number): Partial<Record<PanelTab, NavMark>> {
  const c = s.core || {};
  const m = s.mesh || {};
  const prof = s.profiles;
  const remoteOK = isRemoteAllowed(prof);
  const meshOK = isMeshAllowed(prof);
  const incoming = s.remoteSecurity?.active ?? s.remote?.activeSessions ?? 0;
  const live = s.remoteSessions?.length || localSessions;
  const running = (s.tasks || []).some((t) => t.status === 'running');
  const coreNew = !!c.update?.available && !c.update.auto && !c.update.scheduled;

  // 每一栏从上到下取第一个成立的。
  const first = (list: Array<[boolean, NavMark]>): NavMark => list.find(([when]) => when)![1];
  return {
    overview: first([
      [!!c.conflicts?.hasConflict, { tip: '有其他代理软件冲突', mark: 'bad' }],
      [!!c.lastError, { tip: '代理内核出错', mark: 'bad' }],
      [!!s.updateAvailable, { tip: `客户端有新版 ${s.latestVersion || ''}`, mark: 'info' }],
      [coreNew, { tip: `内核有新版 ${c.update?.available || ''}，由你决定什么时候更新`, mark: 'info' }],
      [true, { tip: s.online ? '代理已开启' : '代理未开启' }],
    ]),
    nodes: { tip: `${(s.routes || []).length} 个节点` },
    security: first([
      [!isProtectionAllowed(prof), { tip: prof?.activeKind === 'custom' ? '设置固定出口和分流规则' : '配置出口保护' }],
      [!!c.exitGuardBlocked, { tip: '固定出口已熔断', mark: 'bad' }],
      [!!(c.ssfpEnabled && c.coreRunning), { tip: '抗指纹已开启' }],
      [!!c.coreRunning, { tip: '标准通道' }],
      [true, { tip: '代理未开启' }],
    ]),
    remote: first([
      [!remoteOK, { tip: '配置远程中转' }],
      [incoming > 0, { tip: '正在被远程控制', mark: 'bad' }],
      [live > 0, { tip: `${live} 台远程中`, mark: 'info' }],
      [!!s.remote?.running, { tip: remoteStatus(s.remote, s.remoteSecurity?.active) }],
      [true, { tip: '本机被控未开启' }],
    ]),
    mesh: first([
      [!meshOK || needsMeshSetup(s), { tip: '配置 Tailscale 或 Headscale' }],
      [!!m.running, { tip: `${m.onlineCount || 0}/${m.totalCount || 0} 台在线${prof?.meshUsingCustom ? (isTailscale(prof.customMeshControlUrl) ? '，Tailscale' : '，Headscale') : ''}` }],
      [!!m.awaitingApproval, { tip: '等待管理员批准' }],
      [!!m.connecting, { tip: '连接中' }],
      [true, { tip: '未开启' }],
    ]),
    logs: first([
      [newErrors > 0, { tip: `${newErrors} 条新异常`, mark: 'bad', count: newErrors }],
      [running, { tip: '有指令正在执行', mark: 'info' }],
      [true, { tip: '没有新的异常' }],
    ]),
  };
}

interface VersionView {
  text: string;
  tip: string;
  hot?: boolean;
  spin?: boolean;
}

/** 版本号按钮的几种状态，从上到下取第一个成立的。 */
function versionView(s: AgentState, checking: boolean): VersionView {
  const u = s.upgrade || {};
  const ver = s.version ? `v${s.version}` : '—';
  const views: Array<[boolean, VersionView]> = [
    [!!u.active, { text: `${u.percent || 0}%`, tip: u.message || '正在下载客户端更新…', hot: true, spin: true }],
    [!!(u.readyToInstall && u.targetVersion), { text: '待安装', tip: `${u.targetVersion} 已下载并校验完成，点击确认安装`, hot: true }],
    [s.updateSourceConfigured === false, { text: ver, tip: `当前 ${ver} · 点击查看更新日志` }],
    [checking, { text: '检查中', tip: '正在检查是否有新版本…', spin: true }],
    [!!(s.updateAvailable && s.latestVersion), { text: '有新版', tip: `当前 ${ver}，可更新到 ${s.latestVersion}，点击查看`, hot: true }],
    [true, { text: ver, tip: `当前 ${ver} · 点击检查新版本` }],
  ];
  return views.find(([when]) => when)![1];
}

export function Sidebar({
  state,
  activeTab,
  newErrors,
  localRemoteSessionCount,
  checkingUpdate,
  onSelectTab,
  onBrandVerClick,
  onCopyExitIP,
  onCopyMeshIP,
  onReadNotice,
  onOpenWebConsole,
  onQuit,
}: SidebarProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useDismiss(menuOpen, () => setMenuOpen(false));
  const s = state || {};
  const m = s.mesh || {};
  const marks = navMarks(s, newErrors, localRemoteSessionCount);
  const ver = versionView(s, checkingUpdate);
  const showProfile = !isProtectionAllowed(s.profiles);

  /** 菜单里的每一项点完就收起。 */
  const pick = (run: () => void) => () => {
    setMenuOpen(false);
    run();
  };

  return (
    <aside className="rail">
      <div className="rail-drag" data-drag="1" />
      <nav className="rail-nav" aria-label="主导航">
        {NAV.map((n) => {
          const mk = marks[n.tab];
          return (
            <button
              key={n.tab}
              type="button"
              className={`rail-item${activeTab === n.tab ? ' active' : ''}`}
              aria-current={activeTab === n.tab ? 'page' : undefined}
              data-tip={mk ? `${n.name} · ${mk.tip}` : n.name}
              onClick={() => onSelectTab(n.tab)}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                {n.icon}
              </svg>
              <span>{n.label}</span>
              {mk?.mark ? (
                <span className={`rail-mark ${mk.mark}${mk.count ? ' num' : ''}`}>{mk.count ? (mk.count > 99 ? '99+' : mk.count) : ''}</span>
              ) : null}
            </button>
          );
        })}
      </nav>
      <div className="rail-space" data-drag="1" />

      <NoticeBell state={state} onReadNotice={onReadNotice} />

      <div className="rail-pop-wrap" ref={menuRef}>
        <button
          type="button"
          className="rail-me"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label="账号菜单"
          data-tip={menuOpen ? '' : m.account ? `@${m.account}` : '账号与更多'}
          onClick={() => setMenuOpen((v) => !v)}
        >
          {m.account ? m.account.slice(0, 1).toUpperCase() : <BrandLogoSvg size={20} />}
        </button>
        {menuOpen ? (
          <div className="rail-pop rail-menu" role="menu">
            <div className="rail-menu-head">
              <b>{s.profiles?.localOnly ? '本地模式' : s.profiles?.selfHosted ? '自建服务器' : m.account ? `@${m.account}` : '灵域 · CloudRealm'}</b>
              <span>
                ↓ {fmtRate(s.downSpeed)}　↑ {fmtRate(s.upSpeed)}
              </span>
              <span>本机累计 {fmtBytes((s.trafficUp || 0) + (s.trafficDown || 0))}</span>
            </div>
            <button type="button" role="menuitem" onClick={pick(showProfile ? () => onSelectTab('nodes') : onCopyExitIP)}>
              <span>{showProfile ? '当前订阅' : '固定出口'}</span>
              <em>{showProfile ? (s.profiles?.activeKind === 'custom' ? s.profiles.activeName : '未选择') : s.exitIP || '—'}</em>
            </button>
            <button type="button" role="menuitem" disabled={!m.selfIP} onClick={pick(onCopyMeshIP)}>
              <span>组网 IP</span>
              <em>{m.running && m.selfIP ? m.selfIP : m.awaitingApproval ? '待审批' : m.connecting ? '连接中' : '未开启'}</em>
            </button>
            <i className="rail-menu-line" />
            <button type="button" role="menuitem" onClick={pick(() => onSelectTab('settings'))}>
              账号与设置
            </button>
            {s.webConsoleAvailable ? (
              <button type="button" role="menuitem" onClick={pick(onOpenWebConsole)}>
                <span>Web 控制台</span>
                <em>↗</em>
              </button>
            ) : null}
            <button type="button" role="menuitem" className="danger" onClick={pick(onQuit)}>
              退出灵域
            </button>
          </div>
        ) : null}
      </div>
      <button type="button" className={`rail-ver${ver.hot ? ' hot' : ''}`} onClick={onBrandVerClick} data-tip={ver.tip}>
        {ver.spin ? <span className="spin-dot spin-xs" /> : null}
        {ver.text}
      </button>
    </aside>
  );
}
