import { useEffect, useRef, useState } from 'react';
import type { AgentState, NoticeItem, PanelTab } from '../../shared/types';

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
  onOpenLogsTasks: () => void;
  onResumeRemote: () => void;
  onProbeExitGuard: () => void;
  onReadNotice: (id: number) => void;
}

const INSTANT_SWITCH_ACTIONS = new Set([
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

function fmtNoticeAgo(unixSec: number): string {
  if (!unixSec) return '';
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - unixSec);
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  return `${Math.floor(diff / 86400)} 天前`;
}

function noticeTag(n: NoticeItem): { text: string; cls: string } {
  if (n.category === 'security') return { text: '安全', cls: 'pill-amber' };
  if (n.category === 'update') return { text: '更新', cls: 'pill-green' };
  if (n.category === 'device') return { text: '设备', cls: 'pill-blue' };
  return { text: '公告', cls: 'pill-blue' };
}

export function Topbar({
  state,
  activeTab,
  stageOpen,
  localRemoteSessionCount,
  onSelectTab,
  onOpenLogsTasks,
  onResumeRemote,
  onProbeExitGuard,
  onReadNotice,
}: TopbarProps) {
  const s = state || {};
  const m = s.mesh || {};
  const c = s.core || {};
  const prof = s.profiles;
  const isCustomProfile = prof?.activeKind === 'custom';
  const servicesAllowed = prof ? prof.servicesAllowed !== false : true;
  const meshAllowed = prof ? (typeof prof.meshAllowed === 'boolean' ? prof.meshAllowed : servicesAllowed) : true;
  const online = !!s.online;
  const activeIncoming = s.remote?.activeSessions || 0;
  const liveDeskCnt = s.remoteSessions?.length || localRemoteSessionCount;
  const notices = s.notices || [];
  const unreadCnt = s.unreadNoticeCount || 0;
  const runningLongTask = (s.tasks || []).find(
    (t) => t.status === 'running' && !INSTANT_SWITCH_ACTIONS.has(t.action || ''),
  );

  const [bellOpen, setBellOpen] = useState(false);
  const bellRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!bellOpen) return;
    const onDocDown = (e: MouseEvent) => {
      if (bellRef.current && !bellRef.current.contains(e.target as Node)) {
        setBellOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocDown);
    return () => document.removeEventListener('mousedown', onDocDown);
  }, [bellOpen]);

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

          {isCustomProfile ? (
            <button
              type="button"
              className="pill pill-amber pill-click"
              onClick={() => onSelectTab('nodes')}
              data-tip="当前运行外部自定义订阅：纯本地代理，零规则改写，组网/远程/安全加固已自动停用（点击切换或管理订阅）"
            >
              <span className="pill-dot" />
              <span>外部订阅 · 非管控</span>
            </button>
          ) : !servicesAllowed ? (
            <button
              type="button"
              className="pill pill-gray pill-click"
              onClick={() => onSelectTab('nodes')}
              data-tip="当前账号暂未分配灵域订阅，后台自动重试拉取中（也可导入外部订阅）"
            >
              <span className="pill-dot" />
              <span>待分配灵域订阅</span>
            </button>
          ) : null}

          {runningLongTask ? (
            <button
              type="button"
              className="pill pill-blue pill-click"
              onClick={onOpenLogsTasks}
              data-tip={`正在执行：${runningLongTask.label || runningLongTask.action}${runningLongTask.detail ? ` · ${runningLongTask.detail}` : ''}（点击查看日志）`}
            >
              <span className="spin-dot" style={{ width: 9, height: 9, borderWidth: 1.6 }} />
              <span>{runningLongTask.label || runningLongTask.action}中</span>
            </button>
          ) : null}

          <span className={`pill ${online ? 'pill-green' : 'pill-gray'}`}>
            <span className="pill-dot" />
            <span>{online ? '代理已连接' : '代理待机'}</span>
          </span>

          {meshAllowed && m.running && m.selfIP ? (
            <button
              type="button"
              className="pill pill-green pill-click"
              onClick={() => onSelectTab('mesh')}
              data-tip={prof?.meshUsingCustom ? '查看自建 Headscale 异地组网' : '查看异地组网'}
            >
              <span className="pill-dot" />
              <span>{prof?.meshUsingCustom ? '自建组网' : '组网'} {m.selfIP}</span>
            </button>
          ) : null}

          <div className="topbar-bell-wrap" ref={bellRef}>
            <button
              type="button"
              className={`topbar-bell${unreadCnt > 0 ? ' has-unread' : ''}`}
              onClick={() => setBellOpen((v) => !v)}
              data-tip={unreadCnt > 0 ? `有 ${unreadCnt} 条未读公告与通知` : '平台公告与通知'}
              aria-label="平台公告与通知"
            >
              <svg viewBox="0 0 24 24" width={15} height={15} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
                <path d="M13.73 21a2 2 0 0 1-3.46 0" />
              </svg>
              {unreadCnt > 0 ? <span className="topbar-bell-badge">{unreadCnt > 9 ? '9+' : unreadCnt}</span> : null}
            </button>

            {bellOpen ? (
              <div className="notice-popover">
                <div className="notice-pop-head">
                  <span>公告与通知</span>
                  {unreadCnt > 0 ? (
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() => onReadNotice(0)}
                    >
                      全部已读
                    </button>
                  ) : null}
                </div>
                <div className="notice-pop-list">
                  {notices.length === 0 ? (
                    <div className="notice-pop-empty">暂无平台公告或安全提醒</div>
                  ) : (
                    notices.map((n) => {
                      const tg = noticeTag(n);
                      return (
                        <button
                          key={n.id}
                          type="button"
                          className={`notice-pop-item${!n.read ? ' unread' : ''}`}
                          onClick={() => {
                            if (!n.read) onReadNotice(n.id);
                          }}
                        >
                          <div className="notice-pop-row">
                            <span className={`pill ${tg.cls}`} style={{ fontSize: 10, padding: '1px 6px' }}>
                              {tg.text}
                            </span>
                            <span className="notice-pop-title">{n.title}</span>
                            <span className="notice-pop-time">{fmtNoticeAgo(n.createdAt)}</span>
                          </div>
                          {n.body ? <div className="notice-pop-body">{n.body}</div> : null}
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            ) : null}
          </div>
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
