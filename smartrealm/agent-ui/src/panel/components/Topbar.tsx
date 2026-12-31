import type { PanelTab } from '../../shared/types';
import { ExitGuardAlert, StatusAlerts, type StatusAlertsProps } from './StatusAlerts';

const TAB_TITLES: Record<PanelTab, string> = {
  overview: '总览',
  nodes: '代理节点',
  security: '出口保护与分流',
  remote: '远程控制',
  mesh: '异地组网',
  logs: '运行日志',
  settings: '系统设置',
};

interface TopbarProps extends StatusAlertsProps {
  activeTab: PanelTab;
  onProbeExitGuard: () => void;
}

/**
 * 页头：大标题 + 提醒。总览没有页头，提醒画在主视觉里，只留一条可拖动窗口的空边。
 */
export function Topbar({ activeTab, onProbeExitGuard, ...alerts }: TopbarProps) {
  if (activeTab === 'overview') return <div className="main-drag" data-drag="1" />;
  return (
    <>
      <header className="topbar" data-drag="1">
        <h1 key={activeTab} className="topbar-title">{TAB_TITLES[activeTab]}</h1>
        <div className="topbar-right" data-nodrag="1">
          <StatusAlerts {...alerts} />
          {!alerts.state?.online && (activeTab === 'nodes' || activeTab === 'security') && (alerts.state?.profiles?.activeKind === 'custom' || alerts.state?.profiles?.servicesAllowed) ? (
            <span className="pill pill-gray">
              <span className="pill-dot" />
              代理未开启
            </span>
          ) : null}
        </div>
      </header>
      <ExitGuardAlert state={alerts.state} onProbe={onProbeExitGuard} />
    </>
  );
}
