import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { apiPost, ApiError } from './api';
import './enroll.css';

/** 界面当前显示的一步。login/code/pick 由客户端后端决定；token 是「使用激活码」的备用入口。 */
type Step = 'login' | 'code' | 'pick' | 'token';

interface Subscription {
  id: string;
  name: string;
}

/** 主窗口和小窗各有自己的样式，只传类名进来，流程和文案共用一份。 */
export interface EnrollFormClasses {
  form: string;
  field: string;
  label: string;
  input: string;
  submit: string;
  link: string;
  error: string;
}

interface Props {
  classes: EnrollFormClasses;
  onEnrolled: () => void;
  /** 首次打开时提供“不登录，直接使用”；已经在本地模式里主动登录时不传。 */
  onUseLocal?: () => void;
}

const STEP_TEXT: Record<Step, { submit: string; busy: string; back: string }> = {
  login: { submit: '登录并开始使用', busy: '正在登录…', back: '使用激活码' },
  code: { submit: '验证并继续', busy: '正在验证…', back: '换个账号' },
  pick: { submit: '使用这个订阅', busy: '正在接入…', back: '换个账号' },
  token: { submit: '激活并开始使用', busy: '正在激活…', back: '用账号密码登录' },
};

/** 首次使用：默认用后台账号密码登录，激活码留作备用（管理员替别人接入电脑时用）。 */
export function LoginEnrollForm({ classes: c, onEnrolled, onUseLocal }: Props) {
  const [step, setStep] = useState<Step>('login');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [token, setToken] = useState('');
  const [label, setLabel] = useState('');
  /** 自建服务器地址；null 表示用默认服务器。 */
  const [server, setServer] = useState<string | null>(null);
  const [subs, setSubs] = useState<Subscription[]>([]);
  const [fid, setFid] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

  // 换到下一步时，光标直接落在要填的地方。首次打开不抢焦点。
  const shownStep = useRef<Step>(step);
  useEffect(() => {
    if (shownStep.current === step) return;
    shownStep.current = step;
    formRef.current?.querySelector('input')?.focus();
  }, [step]);

  /** 按后端返回的步骤切换界面。 */
  function goTo(data: Record<string, unknown>) {
    const list = Array.isArray(data.subscriptions) ? (data.subscriptions as Subscription[]) : [];
    if (list.length) {
      setSubs(list);
      setFid((cur) => (list.some((x) => x.id === cur) ? cur : list[0].id));
    }
    if (data.step === 'login' || data.step === 'code' || data.step === 'pick') setStep(data.step);
  }

  const ownServer = (server || '').trim();

  /** 各步要提交的内容；返回文字表示还没填好。 */
  const requests: Record<Step, () => { path: string; body: Record<string, unknown> } | string> = {
    login: () =>
      username.trim() && password
        ? { path: '/api/login-enroll', body: { step, username: username.trim(), password, label: label.trim(), server: ownServer } }
        : '请输入账号和密码',
    code: () =>
      code.trim()
        ? { path: '/api/login-enroll', body: { step, code: code.trim(), label: label.trim() } }
        : '请输入两步验证码',
    pick: () => ({ path: '/api/login-enroll', body: { step, fid, label: label.trim() } }),
    token: () =>
      token.trim() ? { path: '/api/enroll', body: { token: token.trim(), label: label.trim(), server: ownServer } } : '请输入激活码',
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (server !== null && !ownServer && (step === 'login' || step === 'token')) {
      setErr('请填写你的服务器地址');
      return;
    }
    const req = requests[step]();
    if (typeof req === 'string') {
      setErr(req);
      return;
    }
    setErr('');
    setBusy(true);
    try {
      const data = await apiPost(req.path, req.body);
      // 密码和验证码用过就清掉，不留在页面里
      setPassword('');
      setCode('');
      if (step === 'token' || data.step === 'done') onEnrolled();
      else goTo(data);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : '没有成功，请重试');
      setCode('');
      if (ex instanceof ApiError) goTo(ex.data);
    } finally {
      setBusy(false);
    }
  }

  /** 不登录：只在本机使用，之后自己导入订阅。成功后客户端会重新打开。 */
  async function useLocal() {
    setErr('');
    setBusy(true);
    try {
      await apiPost('/api/use-local', {});
      onUseLocal?.();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : '没有成功，请重试');
      setBusy(false);
    }
  }

  /** 左下角的次要操作：登录和激活码互换；走到一半则放弃这次登录。 */
  function goBack() {
    setErr('');
    setCode('');
    setPassword('');
    if (step === 'code' || step === 'pick') void apiPost('/api/login-enroll', { step: 'cancel' }).catch(() => undefined);
    setStep(step === 'login' ? 'token' : 'login');
  }

  const field = (id: string, text: string, input: ReactNode) => (
    <div className={c.field}>
      <label className={c.label} htmlFor={id}>{text}</label>
      {input}
    </div>
  );
  const labelField = field(
    'enrollLabel',
    '设备备注（可选）',
    <input className={c.input} id="enrollLabel" maxLength={32} placeholder="例如 公司 MacBook" value={label} onChange={(e) => setLabel(e.target.value)} />,
  );

  const serverField = (
    <>
      {server === null
        ? null
        : field(
            'enrollServer',
            '服务器地址',
            <input className={c.input} id="enrollServer" autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder="sub.example.com" value={server} onChange={(e) => setServer(e.target.value)} />,
          )}
      <button className="enroll-server" type="button" disabled={busy} onClick={() => setServer(server === null ? '' : null)}>
        {server === null ? '使用自建服务器' : '改用默认服务器'}
      </button>
    </>
  );

  const bodies: Record<Step, ReactNode> = {
    login: (
      <>
        {field('enrollUser', '账号', (
          <input className={c.input} id="enrollUser" autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder="网页后台的账号" value={username} onChange={(e) => setUsername(e.target.value)} />
        ))}
        {field('enrollPass', '密码', (
          <input className={c.input} id="enrollPass" type="password" autoComplete="current-password" placeholder="网页后台的密码" value={password} onChange={(e) => setPassword(e.target.value)} />
        ))}
        {labelField}
        {serverField}
      </>
    ),
    code: field('enrollCode', '两步验证码', (
      <input className={c.input} id="enrollCode" inputMode="numeric" autoComplete="one-time-code" maxLength={8} placeholder="验证器应用里的 6 位数字" value={code} onChange={(e) => setCode(e.target.value)} />
    )),
    pick: (
      <div className="enroll-subs" role="radiogroup" aria-label="选择这台电脑使用的订阅">
        <div className={c.label}>这台电脑用哪个订阅？</div>
        <div className="enroll-subs-list">
          {subs.map((x) => (
            <label key={x.id} className={`enroll-sub ${x.id === fid ? 'on' : ''}`}>
              <input type="radio" name="enrollSub" checked={x.id === fid} onChange={() => setFid(x.id)} />
              <span title={x.name}>{x.name}</span>
            </label>
          ))}
        </div>
      </div>
    ),
    token: (
      <>
        {field('enrollToken', '激活码', (
          <input className={c.input} id="enrollToken" autoComplete="off" spellCheck={false} placeholder="SR-…" value={token} onChange={(e) => setToken(e.target.value)} />
        ))}
        {labelField}
        {serverField}
      </>
    ),
  };

  const text = STEP_TEXT[step];
  return (
    <form ref={formRef} className={c.form} onSubmit={submit} noValidate>
      {bodies[step]}
      {err ? <div className={c.error} role="alert">{err}</div> : null}
      <button className={c.submit} type="submit" disabled={busy}>{busy ? text.busy : text.submit}</button>
      <button className={c.link} type="button" disabled={busy} onClick={goBack}>{text.back}</button>
      {onUseLocal && (step === 'login' || step === 'token') ? (
        <button className="enroll-local" type="button" disabled={busy} onClick={() => void useLocal()}>
          <b>不登录，直接使用</b>
          <span>导入自己的订阅，不连接灵域服务器</span>
        </button>
      ) : null}
    </form>
  );
}
