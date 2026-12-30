import { useEffect, useState } from 'react';
import { apiGet } from '../../shared/api';
import type { CoreEngineStatus } from '../../shared/types';
import { coreUpdateName } from '../pages/coreUpdate';

interface CoreUpdateModalProps {
  open: boolean;
  core: CoreEngineStatus;
  onClose: () => void;
  onAction: (action: string, tip?: string, extra?: Record<string, unknown>) => void;
}

/** 更换内核会断开所有连接，所以由用户在这里选时间；默认推荐不断网的那一种。 */
export function CoreUpdateModal({ open, core, onClose, onAction }: CoreUpdateModalProps) {
  const [connections, setConnections] = useState<number | null>(null);
  const [confirming, setConfirming] = useState(false);
  const u = core.update || {};
  const name = coreUpdateName(core);
  const running = !!core.coreRunning;
  const visible = open && !!name && !u.busy;

  useEffect(() => {
    if (!visible) return;
    setConfirming(false);
    setConnections(null);
    let stale = false;
    apiGet<{ connections?: unknown[] | null }>('/api/connections')
      .then((r) => {
        if (!stale) setConnections(r.connections?.length ?? 0);
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [visible]);

  if (!visible) return null;

  function run(action: string, tip: string, extra?: Record<string, unknown>) {
    onAction(action, tip, extra);
    onClose();
  }

  return (
    <div className="modal-backdrop open" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={`更新${name}`} style={{ maxWidth: 440 }}>
        <div className="modal-head">
          <div className="modal-head-left">
            <div>
              <div className="modal-title">{confirming ? '现在就换，网络会中断' : `更新${name}`}</div>
              <div className="modal-sub">
                {u.version ? `当前 ${u.version} · ` : ''}已下载并核对签名，更换后要重启内核才生效
              </div>
            </div>
          </div>
          <button className="modal-close" type="button" onClick={onClose} aria-label="关闭">&times;</button>
        </div>

        {confirming ? (
          <div style={{ fontSize: 13, lineHeight: 1.7, color: 'var(--text-2)', padding: '2px 2px 6px' }}>
            {connections ? `现在有 ${connections} 个连接正在使用，会全部断开。` : '正在使用的连接会全部断开。'}
            下载、通话、会议、远程控制和游戏都会受影响，通常 1 秒左右恢复。
            <br />
            如果新版起不来，会自动换回现在的版本，恢复时间会长一些，一般几秒，最长约半分钟。
          </div>
        ) : (
          <div style={{ fontSize: 13, lineHeight: 1.7, color: 'var(--text-2)', padding: '2px 2px 6px' }}>
            {u.blocked ? (
              <span style={{ color: 'var(--red)' }}>{u.blocked}</span>
            ) : u.auto || u.scheduled ? (
              '已安排好：下次开机，或退出后重新打开灵域时自动换上。在那之前网络不受任何影响。'
            ) : (
              '推荐“下次启动时更新”：等下次开机，或退出后重新打开灵域时再换，现在的网络不受任何影响。'
            )}
          </div>
        )}

        <div className="modal-foot">
          {confirming ? (
            <>
              <button className="btn" type="button" onClick={() => setConfirming(false)}>返回</button>
              <button className="btn btn-danger-soft" type="button" onClick={() => run('applyCoreUpdate', '正在更换内核，网络马上恢复…')}>
                断开并更新
              </button>
            </>
          ) : (
            <>
              {running && !u.blocked ? (
                <button className="btn" type="button" onClick={() => setConfirming(true)}>现在更新（会断网）</button>
              ) : null}
              {u.blocked || u.auto ? (
                <button className="btn btn-primary" type="button" onClick={onClose}>知道了</button>
              ) : u.scheduled ? (
                <button className="btn" type="button" onClick={() => run('scheduleCoreUpdate', '已取消安排，不会更换内核', { enabled: false })}>
                  取消安排
                </button>
              ) : (
                <button
                  className="btn btn-primary"
                  type="button"
                  onClick={() => run('scheduleCoreUpdate', '已安排，下次启动时更新', { enabled: true })}
                >
                  下次启动时更新
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
