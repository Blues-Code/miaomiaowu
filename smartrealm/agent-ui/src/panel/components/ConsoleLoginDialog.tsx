import { useEffect, useRef, useState } from 'react';
import { apiPost } from '../../shared/api';
import type { ConsolePrompt } from '../../shared/types';
import './consoleLogin.css';

export function ConsoleLoginDialog({
  prompt,
  onComplete,
}: {
  prompt: ConsolePrompt;
  onComplete: (approved: boolean) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [finished, setFinished] = useState(false);
  const [now, setNow] = useState(Date.now);
  const seconds = Math.max(0, Math.ceil((prompt.expiresAt - now) / 1000));
  const visible = !finished && seconds > 0;

  useEffect(() => {
    const el = dialog.current;
    // 窗口恢复显示时，最后一帧状态中的请求可能已经过期。
    if (!visible || !el) return;
    el.showModal();
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      window.clearInterval(tick);
      el.close();
    };
  }, [visible]);

  async function decide(form?: HTMLFormElement) {
    if (busy || finished) return;
    setBusy(true);
    setError('');
    const fields = form ? new FormData(form) : null;
    try {
      await apiPost('/api/console-login', {
        id: prompt.id,
        action: form ? 'approve' : 'deny',
        password: fields?.get('password') ?? undefined,
        code: fields?.get('code') ?? undefined,
      });
      setFinished(true);
      onComplete(!!form);
    } catch (e) {
      setError(e instanceof Error ? e.message : '无法确认，请重试');
    } finally {
      setBusy(false);
    }
  }

  if (!visible) return null;
  return (
    <dialog
      ref={dialog}
      className="modal console-login"
      aria-labelledby="console-login-title"
      onCancel={(e) => { e.preventDefault(); void decide(); }}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <form onSubmit={(e) => { e.preventDefault(); void decide(e.currentTarget); }}>
        <div className="modal-head">
          <div>
            <h2 className="modal-title" id="console-login-title">确认登录 Web 控制台？</h2>
            <p className="modal-sub">请核对网页上的数字，只确认本人发起的登录。</p>
          </div>
          <span className="console-remaining">{seconds} 秒</span>
        </div>
        <div className="console-number" aria-label={'核对码 ' + prompt.number}>
          <span>{prompt.number.slice(0, 3)}</span><span>{prompt.number.slice(3)}</span>
        </div>
        <dl className="console-details">
          <dt>账号</dt><dd>{prompt.username}</dd>
          <dt>浏览器</dt><dd>{prompt.browser}</dd>
          <dt>服务器</dt><dd>{prompt.site}</dd>
        </dl>
        {prompt.needsPassword && (
          <label>
            <span className="field-label">账号密码</span>
            <input required name="password" className="field-input" type="password" autoComplete="current-password" placeholder="验证这台电脑的登录权限" />
            <span className="modal-sub">验证后，这台电脑下次授权不再需要密码。</span>
          </label>
        )}
        {prompt.needsCode && (
          <label>
            <span className="field-label">两步验证码</span>
            <input required name="code" className="field-input mono" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} placeholder="输入验证器的动态码，不是上方核对码" />
          </label>
        )}
        {error && <div className="console-error" role="alert">{error}</div>}
        <div className="modal-foot">
          <button type="button" className="btn" disabled={busy} onClick={() => void decide()}>取消</button>
          <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? '正在处理…' : '确认登录'}</button>
        </div>
      </form>
    </dialog>
  );
}
