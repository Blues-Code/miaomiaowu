import { AxiosError, type InternalAxiosRequestConfig } from 'axios'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  Outlet,
  type RouteComponent,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Toaster } from 'sonner'
import { vi } from 'vitest'
import { useAuthStore } from '@/stores/auth-store'
import { api } from '@/lib/api'
import { GlobalConfirmDialog } from '@/lib/confirm-dialog'

export type Call = { method: string; url: string; body?: unknown }
export type Replies = Record<string, unknown>

// 时间固定,到期天数等显示才不会随运行日期变化
const NOW = new Date('2026-12-15T04:00:00Z')
const TIMERS = [
  'Date',
  'setTimeout',
  'clearTimeout',
  'setInterval',
  'clearInterval',
  'requestAnimationFrame',
  'cancelAnimationFrame',
] as const

/** 让 api 不发请求:按「方法 地址」从 replies 取结果,取不到时写操作返回空对象、读操作返回 404。 */
export function fakeApi(replies: Replies): Call[] {
  const calls: Call[] = []
  api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
    const method = (config.method ?? 'get').toUpperCase()
    const query = new URLSearchParams(config.params ?? {}).toString()
    const url = (config.url ?? '') + (query ? `?${query}` : '')
    const body =
      typeof config.data === 'string' ? JSON.parse(config.data) : config.data
    calls.push(body === undefined ? { method, url } : { method, url, body })
    const found =
      replies[`${method} ${url}`] ?? replies[`${method} ${url.split('?')[0]}`]
    const data =
      typeof found === 'function' ? found(body) : structuredClone(found)
    if (data instanceof Error || (data === undefined && method === 'GET')) {
      const message = data instanceof Error ? data.message : '不存在'
      throw new AxiosError(message, 'ERR', config, null, {
        status: data instanceof Error ? 400 : 404,
        statusText: '',
        headers: {},
        config,
        data: { error: message },
      })
    }
    return {
      data: data ?? {},
      status: 200,
      statusText: 'OK',
      headers: {},
      config,
    }
  }
  return calls
}

function fakeViewport(width: number) {
  vi.stubGlobal('innerWidth', width)
  vi.stubGlobal('matchMedia', (query: string) => {
    const min = /min-width:\s*(\d+)/.exec(query)
    const max = /max-width:\s*(\d+)/.exec(query)
    return {
      matches:
        Boolean(min || max) &&
        (!min || width >= Number(min[1])) &&
        (!max || width <= Number(max[1])),
      media: query,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }
  })
}

/** 以已登录状态打开一个页面。path 要和页面里 useSearch 的 from 一致。 */
export async function openPage(
  page: { options: { component?: unknown; validateSearch?: unknown } },
  path: string,
  { width = 1440, search = '' } = {}
) {
  vi.useFakeTimers({ now: NOW, toFake: [...TIMERS] })
  fakeViewport(width)
  useAuthStore.getState().auth.setSignedIn()
  const root = createRootRoute({ component: Outlet })
  const routes = [path, '/nodes/', '/']
    .filter((p, i, all) => all.indexOf(p) === i)
    .map((p) =>
      createRoute({
        getParentRoute: () => root,
        path: p,
        component:
          p === path ? (page.options.component as RouteComponent) : () => null,
        validateSearch:
          p === path ? (page.options.validateSearch as never) : undefined,
      })
    )
  const router = createRouter({
    routeTree: root.addChildren(routes),
    history: createMemoryHistory({ initialEntries: [path + search] }),
  })
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  const view = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
      <GlobalConfirmDialog />
      <Toaster />
    </QueryClientProvider>
  )
  await settle()
  return { ...view, router, client }
}

/** 把模拟时钟拨快一点,等请求返回、延时操作和界面更新都完成。 */
async function settle(ms = 400) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

type Target = HTMLElement | string | RegExp

function control(name: string | RegExp): HTMLElement {
  const found = ['button', 'tab', 'menuitem', 'switch'].flatMap((role) =>
    screen.queryAllByRole(role, { name })
  )
  if (found.length !== 1)
    throw new Error(`名为「${name}」的控件有 ${found.length} 个`)
  return found[0]
}

/** 点击控件;给出文字时按按钮、标签页、菜单项的名称找。 */
export async function click(target: Target) {
  const el = target instanceof HTMLElement ? target : control(target)
  const user = userEvent.setup({ pointerEventsCheck: 0, delay: null })
  await act(() => user.click(el))
  await settle()
}

/** 填写输入框;给出文字时按标签或占位文字找。 */
export async function fill(target: Target, value: string) {
  const el =
    target instanceof HTMLElement
      ? target
      : (screen.queryByLabelText(target) ?? screen.getByPlaceholderText(target))
  fireEvent.change(el, { target: { value } })
  await settle()
}

/** 只留会改数据的请求。 */
export const writes = (calls: Call[]) => calls.filter((c) => c.method !== 'GET')
