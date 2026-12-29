import axios, { AxiosError } from 'axios'
import { requestReauth } from '@/lib/reauth-prompt'
import { useAuthStore } from '@/stores/auth-store'

export const REAUTH_HEADER = 'X-Reauth-Ticket'
const rawConfiguredBaseURL = (import.meta.env.VITE_API_BASE_URL ?? '').trim()
const configuredBaseURL =
  import.meta.env.PROD && rawConfiguredBaseURL === 'http://localhost:8080'
    ? ''
    : rawConfiguredBaseURL

export const api = axios.create({
  baseURL: configuredBaseURL || undefined,
  withCredentials: false,
})

// 面板与接口同源(开发模式由 vite 代理 /api),换端口或经 SSH 隧道访问时也一样
if (!api.defaults.baseURL && typeof window !== 'undefined' && window.location) {
  api.defaults.baseURL = window.location.origin
}

api.interceptors.response.use(
  (response) => response,
  async (error) => {
    if (error instanceof AxiosError) {
      // 服务端要求再次确认身份:弹框验证后带上一次性凭证重发一次
      if (
        error.response?.headers?.['x-reauth-required'] &&
        error.config &&
        !error.config.headers.has(REAUTH_HEADER)
      ) {
        const ticket = await requestReauth()
        if (ticket) {
          error.config.headers.set(REAUTH_HEADER, ticket)
          return api.request(error.config)
        }
      }
      if (error.response?.status === 401) {
        useAuthStore.getState().auth.reset()
        if (typeof window !== 'undefined' && window.location.pathname !== '/login') {
          window.location.href = '/login'
        }
      }
      // 静默模式返回 404 时跳转到 404 页面
      if (error.response?.status === 404 && error.response?.headers?.['x-silent-mode'] === 'true') {
        if (typeof window !== 'undefined' && window.location.pathname !== '/404') {
          window.location.href = '/404'
        }
      }
    }
    return Promise.reject(error)
  }
)

/** 退出登录:让服务端作废会话并清掉浏览器里的 Cookie。失败时会话仍然有效,交给调用方提示。 */
export async function signOut() {
  await api.post('/api/logout')
  useAuthStore.getState().auth.reset()
}
