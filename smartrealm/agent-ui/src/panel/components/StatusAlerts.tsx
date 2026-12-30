import type { AgentState, PanelTab } from '../../shared/types';

export interface StatusAlertsProps {
  state: AgentState | null;
  stageOpen: boolean;
  localRemoteSessionCount: number;
  onSelectTab: (tab: PanelTab) => void;
  onOpenLogsTasks: () => void;
  onResumeRemote: () => void;
}

/** 一眨眼就完成的操作不占提醒位置。 */
const INSTANT_ACTIONS = new Set([
  'toggleSysProxy',
  'toggleTun',
  'toggleAllowLan',
  'setTheme',
  'setAutoStart',
  'setAutoUpgrade',
  'setDesktopNotify',
  'setSSFPMode',
  'connections',
  'connectRemote',
]);

/** 需要用户知道的状态：正在被控、远程窗口在后台、外部订阅、未分配订阅、执行中的任务。 */
export function activeAlerts({ state, stageOpen, localRemoteSessionCount, onSelectTab, onOpenLogsTasks, onResumeRemote }: StatusAlertsProps) {
  const s = state || {};
  const prof = s.profiles;
  const servicesAllowed = prof ? prof.servicesAllowed !== false : true;
  const incoming = s.remote?.activeSessions || 0;
  const live = s.remoteSessions?.length || localRemoteSessionCount;
  const task = (s.tasks || []).find((t) => t.status === 'running' && !INSTANT_ACTIONS.has(t.action || ''));

  return [
    {
      key: 'waiting',
      show: !!s.core?.waiting,
      cls: 'pill-amber',
      spin: true,
      text: '正在启动代理，请稍等',
      tip: s.core?.waiting || '',
      run: () => onSelectTab('overview'),
    },
    {
      key: 'controlled',
      show: incoming > 0,
      cls: 'pill-controlled',
      text: `正在被远程控制${incoming > 1 ? ` (${incoming})` : ''}`,
      tip: '本机正被远程控制，点击查看或立即断开',
      run: () => onSelectTab('remote'),
    },
    {
      key: 'sessions',
      show: live > 0 && !stageOpen,
      cls: 'pill-sessions',
      text: `${live} 台远程中 · 显示窗口`,
      tip: '有后台保持连接的远程桌面，点击切回画面',
      run: onResumeRemote,
    },
    {
      key: 'custom',
      show: prof?.activeKind === 'custom',
      cls: 'pill-amber',
      text: '外部订阅 · 非灵域管理',
      tip: '正在使用外部订阅：规则原样运行，组网、远程和安全加固已停用。点击切换或管理订阅',
      run: () => onSelectTab('nodes'),
    },
    {
      key: 'unassigned',
      show: prof?.activeKind !== 'custom' && !servicesAllowed,
      cls: 'pill-amber',
      text: '还没有分配灵域订阅',
      tip: '后台会自动重试拉取，也可以先导入外部订阅',
      run: () => onSelectTab('nodes'),
    },
    {
      key: 'task',
      show: !!task,
      cls: 'pill-gray',
      spin: true,
      text: `${task?.label || task?.action || ''}中`,
      tip: `正在执行：${task?.label || task?.action || ''}${task?.detail ? ` · ${task.detail}` : ''}（点击查看日志）`,
      run: onOpenLogsTasks,
    },
  ].filter((a) => a.show);
}

/** 总览放在主视觉左上角，其他页面放在标题右侧，内容完全一样。 */
export function StatusAlerts(props: StatusAlertsProps) {
  return (
    <>
      {activeAlerts(props).map((a) => (
        <button key={a.key} type="button" className={`pill pill-click pill-alert ${a.cls}`} data-tip={a.tip} onClick={a.run}>
          {a.spin ? <span className="spin-dot spin-xs" /> : <span className="pill-dot" />}
          <span>{a.text}</span>
        </button>
      ))}
    </>
  );
}

/** 熔断提醒：整条实心红底，不会和任何一条线路的颜色混淆。总览和其他页面共用。 */
export function ExitGuardAlert({ state, onProbe }: { state: AgentState | null; onProbe: () => void }) {
  const c = state?.core || {};
  if (!c.exitGuardBlocked) return null;
  const reason = c.exitGuardReason || `固定出口 ${c.expectedExit || ''} 异常，走家宽的网站已暂停访问，防止泄漏`;
  return (
    <div className="exit-guard-banner" role="alert">
      <svg viewBox="0 0 24 24" width={20} height={20} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 3.5 2.8 19.5h18.4z" />
        <path d="M12 10v4.5M12 17.2v.1" />
      </svg>
      <b>出口已熔断</b>
      <span className="exit-guard-text" data-tip={reason}>{reason}</span>
      <button type="button" className="exit-guard-btn" onClick={onProbe}>
        立即重测恢复
      </button>
    </div>
  );
}
