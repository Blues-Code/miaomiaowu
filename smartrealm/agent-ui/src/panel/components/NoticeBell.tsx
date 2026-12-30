import { useEffect, useRef, useState } from 'react';
import type { AgentState, NoticeItem } from '../../shared/types';

interface NoticeBellProps {
  state: AgentState | null;
  onReadNotice: (id: number) => void;
}

function fmtNoticeAgo(unixSec: number): string {
  if (!unixSec) return '';
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - unixSec);
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  return `${Math.floor(diff / 86400)} 天前`;
}

const NOTICE_TAGS: Record<string, { text: string; cls: string }> = {
  security: { text: '安全', cls: 'pill-amber' },
  update: { text: '更新', cls: 'pill-green' },
  device: { text: '设备', cls: 'pill-gray' },
};

function noticeTag(n: NoticeItem) {
  return NOTICE_TAGS[n.category || ''] || { text: '公告', cls: 'pill-gray' };
}

/** 点弹层外面或按 Esc 时关闭。侧栏里的铃铛和账号菜单共用。 */
export function useDismiss(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) closeRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeRef.current();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return ref;
}

/** 公告与通知。放在侧栏底部，所有页面都看得到。 */
export function NoticeBell({ state, onReadNotice }: NoticeBellProps) {
  const [open, setOpen] = useState(false);
  const notices = state?.notices || [];
  const unread = state?.unreadNoticeCount || 0;
  /** 列表里就是全文，看完收起就算已读；开着的时候仍标出哪些是新的。 */
  const close = () => {
    setOpen(false);
    if (unread > 0) onReadNotice(0);
  };
  const ref = useDismiss(open, close);

  return (
    <div className="rail-pop-wrap" ref={ref}>
      <button
        type="button"
        className="rail-bell"
        aria-expanded={open}
        aria-label={unread > 0 ? `公告与通知，${unread} 条未读` : '公告与通知'}
        data-tip={open ? '' : unread > 0 ? `有 ${unread} 条未读公告与通知` : '公告与通知'}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <svg viewBox="0 0 24 24" width={19} height={19} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
          <path d="M18 8.5a6 6 0 0 0-12 0c0 6.5-2.5 8-2.5 8h17s-2.5-1.5-2.5-8" />
          <path d="M13.6 20a1.9 1.9 0 0 1-3.2 0" />
        </svg>
        {unread > 0 && !open ? <span className="rail-count">{unread > 9 ? '9+' : unread}</span> : null}
      </button>

      {open ? (
        <div className="rail-pop notice-popover">
          <div className="notice-pop-head">
            <span>公告与通知</span>
            {unread > 0 ? (
              <button type="button" className="link-btn" onClick={() => onReadNotice(0)}>
                全部已读
              </button>
            ) : null}
          </div>
          <div className="notice-pop-list">
            {notices.length === 0 ? (
              <div className="notice-pop-empty">暂无平台公告或安全提醒</div>
            ) : (
              notices.map((n) => {
                const tag = noticeTag(n);
                return (
                  <button
                    key={n.id}
                    type="button"
                    className={`notice-pop-item${n.read ? '' : ' unread'}`}
                    onClick={() => {
                      if (!n.read) onReadNotice(n.id);
                    }}
                  >
                    <div className="notice-pop-row">
                      <span className={`pill pill-xs ${tag.cls}`}>{tag.text}</span>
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
  );
}
