import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { apiPost, ApiError } from './api';
import './enroll.css';
import './welcome.css';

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

type Mode = 'default' | 'self';

interface Props {
  logo: ReactNode;
  defaultLoginAvailable: boolean;
  initialMode?: Mode;
  onClose?: () => void;
  classes: EnrollFormClasses;
  onEnrolled: () => void;
  /** 仅首次启动时提供，已在本地使用时改为关闭表单。 */
  onUseLocal?: () => void;
}

const STEP_TEXT: Record<Step, { submit: string; busy: string; back: string }> = {
  login: { submit: '登录并开始使用', busy: '正在登录…', back: '使用激活码' },
  code: { submit: '验证并继续', busy: '正在验证…', back: '换个账号' },
  pick: { submit: '使用这个订阅', busy: '正在接入…', back: '换个账号' },
  token: { submit: '激活并开始使用', busy: '正在激活…', back: '用账号密码登录' },
};

/** 两个窗口共用同一组入口；没有内置站点时，不提供默认登录或切换到默认站点的操作。 */
export function LoginEnrollForm({ classes: c, logo, defaultLoginAvailable, initialMode, onEnrolled, onUseLocal, onClose }: Props) {
  const [selected, setSelected] = useState(initialMode);
  const mode = selected === 'default' && !defaultLoginAvailable ? 'self' : selected;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  async function useLocal() {
    setBusy(true);
    setErr('');
    try {
      await apiPost('/api/use-local', {});
      onUseLocal?.();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : '没有成功，请重试');
      setBusy(false);
    }
  }

  function choose(next: Mode) {
    setErr('');
    setSelected(next);
  }

  const self = mode === 'self';
  const title = !mode ? '欢迎使用灵域' : self ? '连接自建服务器' : '登录灵域账号';
  const subtitle = !mode
    ? '先在本机使用，也可以稍后在设置中连接服务器。'
    : self ? '使用自建后台的账号或激活码。' : '使用灵域网页后台的账号或激活码。';

  return (
    <>
      <div className="enroll-head">
        {logo}
        <div>
          <div id="enrollTitle" className="enroll-title">{title}</div>
          <div className="enroll-sub-title">{subtitle}</div>
        </div>
      </div>
      {mode ? (
        <ServerLogin
          key={mode}
          mode={mode}
          classes={c}
          onEnrolled={onEnrolled}
          onBack={onClose ?? (() => setSelected(undefined))}
        />
      ) : (
        <div className={`${c.form} welcome-options`}>
          {onUseLocal && (
            <button className="welcome-option primary" type="button" disabled={busy} onClick={useLocal}>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <rect x="2" y="4" width="20" height="14" rx="2" />
                <path d="M12 18v3m-4 0h8" />
              </svg>
              <span>
                <b>{busy ? '正在打开主窗口…' : '直接使用'}</b>
                <small>无需登录，在本机导入自己的订阅</small>
              </span>
            </button>
          )}
          {err && <div className={c.error} role="alert">{err}</div>}
          <button className="welcome-option" type="button" disabled={busy} onClick={() => choose('self')}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <rect x="3" y="3" width="18" height="7" rx="2" />
              <rect x="3" y="14" width="18" height="7" rx="2" />
              <path d="M7 6.5h1m-1 11h1" />
            </svg>
            <span>
              <b>连接自建服务器</b>
              <small>填写自建后台地址，登录或激活设备</small>
            </span>
          </button>
          {defaultLoginAvailable && (
            <button className={c.link} type="button" disabled={busy} onClick={() => choose('default')}>
              登录灵域账号
            </button>
          )}
        </div>
      )}
    </>
  );
}

/** 按登录目标重新挂载，避免跨服务器复用账号、密码、激活码和订阅选择。 */
function ServerLogin({ classes: c, mode, onEnrolled, onBack }: Pick<Props, 'classes' | 'onEnrolled'> & {
  mode: Mode;
  onBack: () => void;
}) {
  const [step, setStep] = useState<Step>('login');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [token, setToken] = useState('');
  const [label, setLabel] = useState('');
  const [server, setServer] = useState('');
  const [subs, setSubs] = useState<Subscription[]>([]);
  const [fid, setFid] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  // 两个窗口共用同一个登录后端。旧表单不能接着提交另一个窗口的验证码或订阅选择。
  const flow = useRef('');
  const formRef = useRef<HTMLFormElement>(null);

  // 自建登录先填服务器；两步验证和选订阅时将焦点移到当前步骤。
  useEffect(() => {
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

  const self = mode === 'self';
  const ownServer = self ? server.trim() : '';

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
    if (self && !ownServer && (step === 'login' || step === 'token')) {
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
      if (step === 'login') flow.current = crypto.getRandomValues(new Uint32Array(4)).join('-');
      const data = await apiPost(req.path, step === 'token' ? req.body : { ...req.body, flow: flow.current });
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

  function switchMethod() {
    setErr('');
    setCode('');
    setPassword('');
    setToken('');
    if (step === 'code' || step === 'pick') void apiPost('/api/login-enroll', { step: 'cancel', flow: flow.current }).catch(() => undefined);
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

  const serverField = self && field(
    'enrollServer',
    '服务器地址',
    <input
      className={c.input} id="enrollServer" autoCapitalize="none" autoCorrect="off" spellCheck={false}
      placeholder="sub.example.com" value={server} disabled={busy}
      onChange={(e) => {
        setServer(e.target.value);
        setUsername('');
        setPassword('');
        setToken('');
        setErr('');
      }}
    />,
  );

  const bodies: Record<Step, ReactNode> = {
    login: (
      <>
        {field('enrollUser', '账号', (
          <input className={c.input} id="enrollUser" autoComplete={self ? 'off' : 'username'} autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder="网页后台的账号" value={username} onChange={(e) => setUsername(e.target.value)} />
        ))}
        {field('enrollPass', '密码', (
          <input className={c.input} id="enrollPass" type="password" autoComplete={self ? 'off' : 'current-password'} placeholder="网页后台的密码" value={password} onChange={(e) => setPassword(e.target.value)} />
        ))}
        {labelField}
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
      </>
    ),
  };

  const text = STEP_TEXT[step];
  return (
    <form ref={formRef} className={c.form} onSubmit={submit} noValidate>
      {(step === 'login' || step === 'token') && serverField}
      {bodies[step]}
      {err ? <div className={c.error} role="alert">{err}</div> : null}
      <button className={c.submit} type="submit" disabled={busy}>{busy ? text.busy : text.submit}</button>
      <div className="welcome-links">
        {(step === 'login' || step === 'token') && (
          <button className={c.link} type="button" disabled={busy} onClick={onBack}>返回</button>
        )}
        <button className={c.link} type="button" disabled={busy} onClick={switchMethod}>{text.back}</button>
      </div>
    </form>
  );
}
