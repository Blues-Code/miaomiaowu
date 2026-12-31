import { useEffect, useRef, useState } from 'react';
import { apiPost } from '../../shared/api';
import type { RemoteSecurity } from '../../shared/types';
import '../styles/remote-security.css';

type Permissions = RemoteSecurity['perms'];
type Pending = NonNullable<RemoteSecurity['pending']>;
interface Props {
  security: RemoteSecurity;
  onRefresh: () => void;
  onToast: (message: string, error?: boolean) => void;
}
const endpoint = '/api/remote-security';
const viewOnly: Permissions = { input: false, clipboard: false, files: false, system: false, audio: false };
const permissions = [
  ['input', '键鼠操作'], ['clipboard', '剪贴板'], ['files', '文件传输'], ['system', '主机设置'], ['audio', '系统声音'],
] as const;
const modes = [
  ['assist', '临时协助', '每次连接都要在本机确认。'],
  ['trusted', '可信设备', '仅允许签名设备。首次连接在本机确认，可选择信任时长。'],
  ['unattended', '无人值守', '只接受已信任的签名设备，还需验证永久安全密码。结束后自动锁屏。'],
] as const;

function PermissionChoices({ value, change }: { value: Permissions; change: (next: Permissions) => void }) {
  return (
    <>
      <div className="rs-options">
        {permissions.map(([key, label]) => (
          <label key={key}>
            <input type="checkbox" checked={value[key]} onChange={e => change({ ...value, [key]: e.target.checked })} />
            {label}
          </label>
        ))}
      </div>
      {value.input && <p className="rs-warning">键鼠操作等同于使用本机桌面账号，包括打开终端、读写文件和关机。</p>}
    </>
  );
}

type PolicyProps = Props & { busy: boolean; localOnly: boolean };

function PolicyEditor({ security: s, busy, localOnly, onToast, onRefresh }: PolicyProps) {
  const [mode, setMode] = useState(s.mode);
  const [perms, setPerms] = useState(s.perms);
  const [privacy, setPrivacy] = useState(s.privacy);
  const [lock, setLock] = useState(s.lock);
  const [saving, setSaving] = useState(false);
  const unattended = mode === 'unattended';
  const needsSetup = unattended && (!s.hasPassword || !s.trusted?.some(t => !t.expires || t.expires > Date.now()));
  const changed = mode !== s.mode || lock !== s.lock || privacy !== s.privacy ||
    permissions.some(([key]) => perms[key] !== s.perms[key]);
  async function save() {
    setSaving(true);
    try {
      await apiPost(endpoint, { action: 'policy', mode, perms, privacy, lock: unattended || lock });
      onToast('已保存被控设置');
      onRefresh();
    } catch (e) {
      onToast(e instanceof Error ? e.message : '保存失败', true);
    } finally {
      setSaving(false);
    }
  }
  return (
    <fieldset className="rs-editor" disabled={saving || busy}>
      <div className="rs-row">
        <div className="seg-tabs">
          {modes.map(([key, label]) => (
            <button type="button" key={key} className={'seg-btn' + (key === mode ? ' active' : '')}
              disabled={localOnly && key !== 'assist'} aria-pressed={key === mode} onClick={() => setMode(key)}>{label}</button>
          ))}
        </div>
        <button className="btn btn-sm btn-primary" disabled={!changed || needsSetup} onClick={save}>保存设置</button>
      </div>
      {s.active > 0 && <p className="rs-warning">保存设置或撤销信任会断开全部被控会话。</p>}
      <p className="rs-note">{localOnly && '本地模式仅支持临时协助。'}{modes.find(([key]) => key === mode)?.[2]}</p>
      {needsSetup && <p className="rs-warning">请先在「可信设备」模式信任至少一台设备，并启用永久安全密码。</p>}
      {mode !== 'assist' && (
        <>
          <b>可信设备权限上限</b>
          <p className="rs-note">未勾选时只能看屏幕。自动连接时，仅保留首次授权且此处勾选的权限。</p>
          <PermissionChoices value={perms} change={setPerms} />
        </>
      )}
      <div className="rs-options">
        <label><input type="checkbox" disabled={!s.privacySupported} checked={privacy}
          onChange={e => setPrivacy(e.target.checked)} />本机隐私黑屏{!s.privacySupported && '（系统不支持）'}</label>
        <label><input type="checkbox" disabled={unattended} checked={lock || unattended}
          onChange={e => setLock(e.target.checked)} />断开后锁屏</label>
      </div>
    </fieldset>
  );
}

export function RemotePolicy(props: PolicyProps & { running: boolean }) {
  const { security: s, onRefresh, onToast, running } = props;
  async function revoke(id: string) {
    try {
      await apiPost(endpoint, { action: 'revoke', id });
      onToast('已撤销设备信任');
      onRefresh();
    } catch (e) {
      onToast(e instanceof Error ? e.message : '撤销失败', true);
    }
  }
  return (
    <div className="rs-panel">
      {running && s.mode !== 'off' && (
        <PolicyEditor key={JSON.stringify([s.mode, s.perms, s.privacy, s.lock])} {...props} />
      )}
      <details>
        <summary>已信任设备 · {s.trusted?.length || 0}</summary>
        {!s.trusted?.length && <p className="rs-note">尚未信任任何设备。</p>}
        {s.trusted?.map(t => (
          <div className="rs-row rs-record" key={t.id}>
            <div><b>{t.label}</b> · {t.expires ? new Date(t.expires).toLocaleString() + ' 到期' : '始终信任'}
              <div className="rs-note">首次授权：{permissions.filter(([k]) => t.perms[k]).map(([, label]) => label).join('、') || '仅查看'}</div>
              <div className="rs-note selectable">{t.id}</div>
            </div>
            <button className="btn btn-sm btn-danger-soft" onClick={() => revoke(t.id)}>撤销信任</button>
          </div>
        ))}
      </details>
      <details>
        <summary>本机被控记录</summary>
        {!s.history?.length && <p className="rs-note">暂无记录。</p>}
        {s.history?.map((h, i) => (
          <div key={i} className="rs-record selectable">
            <b>{h.event}</b> · {new Date(h.at).toLocaleString()} {h.peer}
            {h.detail && <div className="rs-note">{h.detail}</div>}
          </div>
        ))}
      </details>
    </div>
  );
}

export function Approval({ request, onRefresh, panic }: { request: Pending; onRefresh: () => void; panic: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [duration, setDuration] = useState('once');
  const [perms, setPerms] = useState(viewOnly);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    el.showModal();
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => { window.clearInterval(timer); el.close(); };
  }, []);
  async function decide(allow: boolean) {
    if (busy || request.expires <= Date.now()) return;
    setBusy(true);
    try {
      const id = request.id;
      await apiPost(endpoint, allow
        ? { action: 'approve', id, duration: request.canTrust ? duration : 'once', perms }
        : { action: 'deny', id });
      onRefresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作失败');
      setBusy(false);
    }
  }
  const seconds = Math.max(0, Math.ceil((request.expires - now) / 1000));
  if (!seconds) return null;
  return (
    <dialog ref={dialog} className="rs-dialog" aria-labelledby="rs-title"
      onCancel={e => { e.preventDefault(); void decide(false); }}>
      <div className="rs-editor">
        <h2 id="rs-title">允许对方查看本机屏幕？</h2>
        <p className="rs-record"><b>{request.peer}</b><br />{request.method}</p>
        <p>仅在认识对方且确认发起过协助时允许。默认仅可查看屏幕。</p>
        <PermissionChoices value={perms} change={setPerms} />
        {request.canTrust && (
          <div className="rs-options">
            {([['once', '仅本次'], ['day', '信任 24 小时'], ['always', '始终信任']] as const).map(([key, label]) => (
              <label key={key}><input type="radio" name="trust" checked={key === duration}
                onChange={() => setDuration(key)} />{label}</label>
            ))}
          </div>
        )}
        {duration !== 'once' && <p className="rs-warning">信任期内，该设备可跳过本机确认。可在远控页撤销。</p>}
        {error && <p className="rs-warning" role="alert">{error}</p>}
        <div className="rs-row">
          <button type="button" className="btn btn-danger-soft" onClick={panic}>紧急禁止被控</button>
          <button type="button" className="btn" disabled={busy} onClick={() => decide(false)}>拒绝</button>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => decide(true)}>
            允许 · {seconds} 秒后失效
          </button>
        </div>
      </div>
    </dialog>
  );
}

export function RemoteGuard({ security: s, onRefresh, onToast, peers }: Props & { peers?: string[] }) {
  async function disconnect(panic: boolean) {
    try {
      if (panic) await apiPost(endpoint, { action: 'panic' });
      else await apiPost('/api/action', { action: 'kickRemoteSessions' });
      onToast(panic ? '已紧急禁止被控' : '已请求断开全部被控会话');
      onRefresh();
    } catch (e) {
      onToast(e instanceof Error ? e.message : '断开失败', true);
    }
  }
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.ctrlKey && e.shiftKey && e.key === 'F12' && !e.repeat) {
        e.preventDefault();
        void disconnect(true);
      }
    }
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onRefresh, onToast]);
  return (
    <>
      {s.active > 0 && (
        <div className="controlled-banner rs-banner" role="alert">
          <span className="controlled-tag"><span className="controlled-dot" />本机正在被控 · {s.active} 个会话</span>
          <span className="rs-shortcut">紧急禁止：Ctrl + Shift + F12（{s.globalShortcut ? '系统全局' : '仅主窗口在前台时'}）</span>
          <span className="controlled-sub">{peers?.join('、')}</span>
          <button className="btn btn-sm" onClick={() => disconnect(false)}>断开全部</button>
          <button className="btn btn-sm btn-danger-soft" onClick={() => disconnect(true)}>紧急禁止被控</button>
        </div>
      )}
      {s.pending && s.pending.expires > Date.now() && <Approval key={s.pending.id} request={s.pending} onRefresh={onRefresh} panic={() => disconnect(true)} />}
    </>
  );
}
