import { useCallback, useEffect, useRef, useState } from 'react'
import { announceAccountSwitch, useAuthStore } from '@/stores/auth-store'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { TurnstileWidget } from './turnstile-widget'

type Request = { action: 'status' | 'switch' | 'cancel'; turnstileToken?: string }
type View =
  | { state: 'checking' | 'denied' | 'expired' }
  | { state: 'pending'; username: string; number: string }
  | { state: 'switch'; username: string; current: string }
  | { state: 'captcha'; siteKey: string }
  | { state: 'error'; message: string }

const headings = {
  checking: '正在核对登录状态…',
  pending: '等待灵域客户端确认',
  switch: '切换控制台账号？',
  captcha: '请完成人机验证',
  denied: '已取消授权',
  expired: '授权已过期',
  error: '未能完成授权',
}

function requestLogin(id: string, request: Request, signal?: AbortSignal) {
  // 凭证只在本站 HttpOnly Cookie 内。地址栏里的请求编号没有授权能力。
  return fetch('/api/login/desktop', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    keepalive: request.action === 'cancel',
    body: JSON.stringify({ id, ...request }),
    signal,
  })
}

function enterConsole(path: string | null) {
  useAuthStore.getState().auth.setSignedIn()
  // 整页替换，避免换号后显示前一个账号的查询缓存。目标只能是站内控制台页面。
  window.location.replace(path && /^\/(subscription|routing|mesh|checkup)?$/.test(path) ? path : '/')
}

export function DesktopLogin({ id }: { id: string }) {
  const [view, setView] = useState<View>({ state: 'checking' })
  const [command, setCommand] = useState<Request>({ action: 'status' })
  const [previous, setPrevious] = useState('')
  const entering = useRef(false)
  const verify = useCallback((token: string) => {
    if (token) setCommand({ action: 'status', turnstileToken: token })
  }, [])

  // 关闭等待页时一起撤回桌面提示。不要在 React 的组件清理阶段取消：
  // 切换账号、提交人机验证以及 StrictMode 都会重新执行 effect。
  useEffect(() => {
    if (!['switch', 'captcha', 'pending'].includes(view.state)) return
    const onLeave = () => {
      if (!entering.current) void requestLogin(id, { action: 'cancel' }).catch(() => {})
    }
    window.addEventListener('pagehide', onLeave)
    return () => window.removeEventListener('pagehide', onLeave)
  }, [id, view.state])

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let timer: number
    let failures = 0
    const check = async (request: Request) => {
      try {
        const response = await requestLogin(id, request, signal)
        const data = await response.json()
        if (signal.aborted) return
        if (!response.ok) {
          setView({ state: 'error', message: data.error || '请从灵域客户端重新打开 Web 控制台。' })
          return
        }
        if (data.state === 'signedIn') {
          entering.current = true
          if (data.switched) announceAccountSwitch()
          enterConsole(data.path)
          return
        }
        if (data.state === 'switch') setPrevious(data.current)
        if (data.state === 'switch' || data.state === 'captcha') {
          timer = window.setTimeout(() => setView({ state: 'expired' }), data.ttl * 1000)
        }
        if (data.state === 'pending') {
          failures = 0
          timer = window.setTimeout(() => void check({ action: 'status' }), 1000)
        }
        setView(['switch', 'captcha', 'pending', 'denied'].includes(data.state) ? data : { state: 'expired' })
      } catch {
        if (signal.aborted) return
        if (request.action === 'status' && !request.turnstileToken && ++failures < 3) {
          timer = window.setTimeout(() => void check(request), 1500)
          return
        }
        setView({ state: 'error', message: '暂时无法连接控制台，请检查网络后再试。' })
      }
    }
    timer = window.setTimeout(() => void check(command), 0)
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [id, command])

  const cancel = () => setCommand({ action: 'cancel' })
  const stopped = ['denied', 'expired', 'error'].includes(view.state)
  return (
    <main className='login-pixel-bg flex min-h-svh items-center justify-center px-4 py-12'>
      <Card className='w-full max-w-[400px] rounded-2xl border-border/80 bg-card/95 py-0 shadow-xl shadow-slate-900/5 backdrop-blur-sm dark:shadow-black/30'>
        <CardContent className='flex flex-col items-center gap-5 px-7 py-7 text-center'>
          <img src={`${import.meta.env.BASE_URL}assets/smartrealm.svg`} className='size-12 rounded-2xl' alt='灵域' />
          <div className='space-y-2'>
            <h1 aria-live='polite' className='text-xl font-semibold tracking-tight'>{headings[view.state]}</h1>
            <p className='break-all text-sm text-muted-foreground'>{window.location.host}</p>
          </div>
          {view.state === 'pending' && (
            <>
              <div className='w-full space-y-2 rounded-xl bg-muted/70 px-4 py-4'>
                <p className='break-all text-sm'>{view.username}</p>
                <p className='flex justify-center gap-4 font-mono text-3xl font-semibold tracking-widest' aria-label={`核对码 ${view.number}`}>
                  <span>{view.number.slice(0, 3)}</span><span>{view.number.slice(3)}</span>
                </p>
              </div>
              <p className='text-sm leading-6 text-muted-foreground'>核对两边的数字，在灵域中点「确认登录」。<br />确认后，本页会自动进入控制台。</p>
            </>
          )}
          {view.state === 'switch' && (
            <>
              <p className='break-all text-sm leading-6 text-muted-foreground'>
                当前账号为 <strong className='text-foreground'>{view.current}</strong>。确认后，此浏览器中的控制台标签页都会刷新并切换到 <strong className='text-foreground'>{view.username}</strong>。
              </p>
              <Button className='w-full' onClick={() => setCommand({ action: 'switch' })}>切换账号并继续</Button>
            </>
          )}
          {view.state === 'captcha' && <TurnstileWidget siteKey={view.siteKey} onToken={verify} />}
          {stopped && (
            <>
              <p className='text-sm text-muted-foreground'>
                {view.state === 'error' ? view.message : '如需重新授权，请在灵域中再次打开 Web 控制台。'}
              </p>
              <Button className='w-full' onClick={() => previous ? enterConsole('/') : window.location.replace('/login')}>
                {previous ? '返回原账号' : '使用其他方式登录'}
              </Button>
            </>
          )}
          {!stopped && view.state !== 'checking' && (
            <Button variant='ghost' size='sm' onClick={cancel}>{view.state === 'switch' ? '暂不切换' : '取消授权'}</Button>
          )}
        </CardContent>
      </Card>
    </main>
  )
}
