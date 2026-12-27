import type { AgentState, PanelTab } from '../../shared/types';

export const TAB_TITLES: Record<PanelTab, string> = {
  overview: '总览',
  nodes: '代理节点',
  security: '安全加固',
  remote: '远程控制',
  mesh: '异地组网',
  logs: '运行日志',
  settings: '系统设置',
};

interface TopbarProps {
  state: AgentState | null;
  activeTab: PanelTab;
  stageOpen: boolean;
  localRemoteSessionCount: number;
  onSelectTab: (tab: PanelTab) => void;
  onResumeRemote: () => void;
  onProbeExitGuard: () => void;
}

export function Topbar({
  state,
  activeTab,
  stageOpen,
  localRemoteSessionCount,
  onSelectTab,
  onResumeRemote,
  onProbeExitGuard,
}: TopbarProps) {
  const s = state || {};
  const m = s.mesh || {};
  const c = s.core || {};
  const online = !!s.online;
  const activeIncoming = s.remote?.activeSessions || 0;
  const liveDeskCnt = s.remoteSessions?.length || localRemoteSessionCount;

  return (
    <>
      <header className="topbar" data-drag="1">
        <div className="topbar-title">{TAB_TITLES[activeTab] || '灵域 · CloudRealm'}</div>
        <div className="topbar-right" data-nodrag="1">
          {activeIncoming > 0 ? (
            <button
              type="button"
              className="pill pill-controlled"
              onClick={() => onSelectTab('remote')}
              data-tip="本机正被远程控制，点击查看或立即断开"
            >
              <span className="pill-dot" />
              <span>正在被远程控制{activeIncoming > 1 ? ` (${activeIncoming})` : ''}</span>
            </button>
          ) : null}

          {liveDeskCnt > 0 && !stageOpen ? (
            <button
              type="button"
              className="pill pill-sessions"
              onClick={onResumeRemote}
              data-tip="有后台保持连接的远程桌面，点击立即切回画面"
            >
              <span className="pill-dot" />
              <span>{liveDeskCnt} 台远程中 · 显示远控窗口</span>
            </button>
          ) : null}

          <span className={`pill ${online ? 'pill-green' : 'pill-gray'}`}>
            <span className="pill-dot" />
            <span>{online ? '代理已连接' : '代理待机'}</span>
          </span>

          {m.running && m.selfIP ? (
            <button
              type="button"
              className="pill pill-green pill-click"
              onClick={() => onSelectTab('mesh')}
              data-tip="查看异地组网"
            >
              <span className="pill-dot" />
              <span>组网 {m.selfIP}</span>
            </button>
          ) : null}
        </div>
      </header>

      {c.exitGuardBlocked ? (
        <div className="exit-guard-banner" role="alert">
          <div className="exit-guard-left">
            <span className="exit-guard-dot" />
            <span>
              {c.exitGuardReason || `固定出口 ${c.expectedExit || ''} 异常，外网已强制拒网防止泄漏`}
            </span>
          </div>
          <button type="button" className="btn btn-sm" onClick={onProbeExitGuard}>
            立即重测恢复
          </button>
        </div>
      ) : null}
    </>
  );
}
