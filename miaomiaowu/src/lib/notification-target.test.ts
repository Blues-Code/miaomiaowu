import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AUDIT_EVENT, AUDIT_FLAG, notificationTarget } from './notification-target'

const blocked = { category: 'security', action_url: '/subscribe-files' }

beforeEach(() => {
  window.sessionStorage.clear()
  window.history.replaceState(null, '', '/nodes')
})

describe('通知点开后的去处', () => {
  it('订阅拦截打开访问审计,不进成员授权页', () => {
    const target = notificationTarget(blocked, true)!
    expect(target).toMatchObject({ to: '/', label: '查看拦截记录' })
    target.prepare!()
    expect(window.sessionStorage.getItem(AUDIT_FLAG)).toBe('1')
    expect(window.sessionStorage.getItem('sr:open-tab')).toBe('1')
  })

  it('已经在监控中心时用事件切换,不留下页签标记', () => {
    window.history.replaceState(null, '', '/')
    const onAudit = vi.fn()
    const onTab = vi.fn()
    window.addEventListener(AUDIT_EVENT, onAudit)
    window.addEventListener('sr:switch-tab', onTab)
    notificationTarget(blocked, true)!.prepare!()
    window.removeEventListener(AUDIT_EVENT, onAudit)
    window.removeEventListener('sr:switch-tab', onTab)
    expect(onAudit).toHaveBeenCalledOnce()
    expect((onTab.mock.calls[0][0] as CustomEvent).detail).toBe(1)
    expect(window.sessionStorage.getItem('sr:open-tab')).toBeNull()
  })

  it('普通成员看不到审计,点击不跳转', () => {
    expect(notificationTarget(blocked, false)).toBeNull()
  })

  it('其他通知按原地址打开,没有地址或站外地址不跳转', () => {
    const at = (action_url?: string) =>
      notificationTarget({ category: 'security', action_url }, false)
    expect(at('/settings')).toEqual({ label: '查看详情', to: '/settings' })
    expect(at()).toBeNull()
    expect(at('https://example.com')).toBeNull()
    expect(at('//example.com')).toBeNull()
  })
})
