import {
  AxiosError,
  AxiosHeaders,
  type InternalAxiosRequestConfig,
} from 'axios'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useAuthStore } from '@/stores/auth-store'
import { REAUTH_HEADER, api, signOut } from './api'
import { registerReauthPrompt } from './reauth-prompt'

let requests: InternalAxiosRequestConfig[]
function serve(
  reply: (config: InternalAxiosRequestConfig) => {
    status: number
    headers?: Record<string, string>
  }
) {
  requests = []
  api.defaults.adapter = async (config) => {
    requests.push({ ...config, headers: new AxiosHeaders(config.headers) })
    const { status, headers = {} } = reply(config)
    const response = { status, headers, data: {}, statusText: '', config }
    if (status >= 400)
      throw new AxiosError('失败', 'ERR', config, null, response)
    return response
  }
}
const signedIn = () => useAuthStore.getState().auth.signedIn

beforeEach(() => {
  useAuthStore.getState().auth.setSignedIn()
  window.history.replaceState(null, '', '/login') // 避免 jsdom 真的跳转
})
afterEach(() => registerReauthPrompt(null))

const needsTicket = (config: InternalAxiosRequestConfig) =>
  config.headers.has(REAUTH_HEADER)
    ? { status: 200 }
    : { status: 403, headers: { 'x-reauth-required': '1' } }

it('高危操作:确认身份后带上凭证重发原请求', async () => {
  serve(needsTicket)
  registerReauthPrompt((done) => done('ticket'))
  await api.post('/api/x', { a: 1 })
  expect(requests).toHaveLength(2)
  expect(requests[1].headers.get(REAUTH_HEADER)).toBe('ticket')
  expect(requests[1].data).toBe('{"a":1}')
})

it('取消确认时操作失败,不重发', async () => {
  serve(needsTicket)
  registerReauthPrompt((done) => done(null))
  await expect(api.post('/api/x')).rejects.toThrow()
  expect(requests).toHaveLength(1)
})

it('凭证被拒时不会反复弹框', async () => {
  serve(() => ({ status: 403, headers: { 'x-reauth-required': '1' } }))
  const prompt = vi.fn((done: (ticket: string) => void) => done('旧的'))
  registerReauthPrompt(prompt)
  await expect(api.post('/api/x')).rejects.toThrow()
  expect(prompt).toHaveBeenCalledTimes(1)
})

it('会话失效时变回未登录;普通错误不影响登录', async () => {
  serve(() => ({ status: 500 }))
  await expect(api.get('/api/x')).rejects.toThrow()
  expect(signedIn()).toBe(true)
  serve(() => ({ status: 401 }))
  await expect(api.get('/api/x')).rejects.toThrow()
  expect(signedIn()).toBe(false)
})

it('退出登录失败时仍算登录', async () => {
  serve(() => ({ status: 500 }))
  await expect(signOut()).rejects.toThrow()
  expect(signedIn()).toBe(true)
  serve(() => ({ status: 200 }))
  await signOut()
  expect(signedIn()).toBe(false)
})
