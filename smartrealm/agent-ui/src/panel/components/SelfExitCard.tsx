import { useState } from 'react';
import { apiPost } from '../../shared/api';

interface SelfExitCardProps {
  /** 当前的固定出口 IP，还没记下时为空。 */
  expected?: string;
  /** 最近一次实测到的出口 IP。 */
  current?: string;
  /** 由服务器统一指定时只能看，不能在这台电脑上改。 */
  fromServer?: boolean;
  onChanged: () => Promise<void>;
  onToast: (msg: string, isErr?: boolean) => void;
}

/**
 * 自建服务器订阅的“固定出口”。
 *
 * 出口和这里的 IP 不一致时客户端会立即断开。家宽正常换了 IP 后，用户要在这里确认新的出口，否则会一直断开。
 */
export function SelfExitCard({ expected, current, fromServer, onChanged, onToast }: SelfExitCardProps) {
  const [editing, setEditing] = useState(false);
  const [ip, setIp] = useState('');
  const [busy, setBusy] = useState(false);
  const changed = !!expected && !!current && current !== expected;

  /** next 为空时由客户端重新检测，把当前出口设为固定出口。 */
  const save = async (next: string) => {
    setBusy(true);
    try {
      await apiPost<{ ok: boolean }>('/api/self-exit', { ip: next });
      onToast('已更新固定出口');
      setEditing(false);
      await onChanged();
    } catch (e) {
      onToast(e instanceof Error ? e.message : '保存失败', true);
    } finally {
      setBusy(false);
    }
  };

  const text = !expected
    ? '首次连通后自动记下出口 IP，之后出口一变立即断开'
    : changed
      ? `固定出口是 ${expected}，现在变成了 ${current}`
      : `出口 ${expected}${fromServer ? '，由自建服务器指定' : ''}，出口一变立即断开`;

  return (
    <div className="card lx-strip">
      <div className="lx-strip-main">
        <span className={`pill ${changed ? 'pill-red' : expected ? 'pill-green' : 'pill-amber'}`}>{changed ? '出口已变化' : '固定出口'}</span>
        {editing ? (
          <input
            type="text"
            className="field-input mono"
            aria-label="固定出口 IP"
            placeholder="家宽的公网 IPv4"
            value={ip}
            onChange={(e) => setIp(e.target.value)}
            disabled={busy}
          />
        ) : (
          <span className="lx-strip-text">{text}</span>
        )}
      </div>
      {fromServer ? null : (
        <div className="lx-strip-actions">
          {editing ? (
            <>
              <button type="button" className="btn btn-sm btn-primary" onClick={() => void save(ip.trim())} disabled={busy || !ip.trim()}>
                保存
              </button>
              <button type="button" className="btn btn-sm" onClick={() => setEditing(false)} disabled={busy}>
                取消
              </button>
            </>
          ) : (
            <>
              {changed ? (
                <button type="button" className="btn btn-sm btn-primary" onClick={() => void save('')} disabled={busy}>
                  {busy ? '正在检测…' : '改用当前出口'}
                </button>
              ) : null}
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setIp(expected || '');
                  setEditing(true);
                }}
                disabled={busy}
              >
                手动填写
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
