import { StrictMode } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { DesktopLogin } from './desktop-login'

const id = 'A'.repeat(26)
function start(...responses: object[]) {
  vi.useFakeTimers()
  const actions: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, opts: RequestInit) => {
    expect(url).toBe('/api/login/desktop')
    expect(opts.credentials).toBe('same-origin')
    const body = JSON.parse(String(opts.body))
    expect(body.id).toBe(id)
    actions.push(body.action)
    return Response.json(responses.shift() ?? { state: 'expired' })
  }))
  render(<StrictMode><DesktopLogin id={id} /></StrictMode>)
  return actions
}
function advance(ms = 1) {
  return act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('换号前不显示核对码也不自动发起确认；用户选择后可取消', async () => {
  const actions = start(
    { state: 'switch', current: 'bob', username: 'alice', ttl: 110 },
    { state: 'pending', username: 'alice', number: '123456' },
    { state: 'denied' },
  )
  await advance(2000)
  expect(actions).toEqual(['status'])
  expect(screen.getByText('bob')).toBeTruthy()
  expect(screen.getByText('alice')).toBeTruthy()
  fireEvent.click(screen.getByText('切换账号并继续'))
  await advance()
  expect(screen.getByLabelText('核对码 123456')).toBeTruthy()
  fireEvent.click(screen.getByText('取消授权'))
  await advance(5000)
  expect(actions).toEqual(['status', 'switch', 'cancel'])
  expect(screen.getByText('返回原账号')).toBeTruthy()
})

it('拒绝或过期的请求不再轮询，也不会把一次性编号当作登录凭证', async () => {
  const actions = start({ state: 'pending', username: 'alice', number: '654321' }, { state: 'expired' })
  await advance()
  expect(screen.getByText('等待灵域客户端确认')).toBeTruthy()
  await advance(5000)
  expect(screen.getByText('授权已过期')).toBeTruthy()
  expect(screen.getByText('使用其他方式登录')).toBeTruthy()
  expect(actions).toEqual(['status', 'status'])
})

it('未选择是否换号时也按授权时限结束', async () => {
  const actions = start({ state: 'switch', current: 'bob', username: 'alice', ttl: 5 })
  await advance(6000)
  expect(actions).toEqual(['status'])
  expect(screen.getByText('授权已过期')).toBeTruthy()
  expect(screen.queryByText('切换账号并继续')).toBeNull()
})

it('关闭等待页撤回客户端弹窗；普通渲染或卸载不触发取消', async () => {
  const actions = start({ state: 'pending', username: 'alice', number: '123456' })
  await advance()
  expect(actions).toEqual(['status'])
  window.dispatchEvent(new Event('pagehide'))
  expect(actions).toEqual(['status', 'cancel'])
  expect(vi.mocked(fetch).mock.calls[1][1]?.keepalive).toBe(true)
})

it('完成人机验证后才进入等待页，核对码不进入请求参数', async () => {
  const renderWidget = vi.fn((_container: HTMLElement, _options: { callback: (token: string) => void }) => 'fixture')
  const remove = vi.fn()
  vi.stubGlobal('turnstile', { render: renderWidget, remove })
  const actions = start(
    { state: 'captcha', siteKey: 'fixture', ttl: 100 },
    { state: 'pending', username: 'alice', number: '123456' },
  )
  await advance(2000)
  expect(actions).toEqual(['status'])
  expect(screen.getByText('请完成人机验证')).toBeTruthy()
  act(() => renderWidget.mock.lastCall![1].callback('fixture-verification'))
  await advance()
  expect(screen.getByLabelText('核对码 123456')).toBeTruthy()
  expect(JSON.parse(String(vi.mocked(fetch).mock.calls[1][1]?.body)))
    .toEqual({ action: 'status', id, turnstileToken: 'fixture-verification' })
  expect(remove).toHaveBeenCalledWith('fixture')
})
