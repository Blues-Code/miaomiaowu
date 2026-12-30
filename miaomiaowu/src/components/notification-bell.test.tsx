import { NotificationBell } from '@/components/notification-bell'
import { Operations } from '@/components/operations'
import { type Call, click, fakeApi, openPage } from '@/test/page'
import { screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const now = Date.parse('2026-12-15T04:00:00Z') / 1000
const notice = {
  id: 7,
  category: 'security',
  level: 'warn',
  title: '订阅拦截：未授权裸链拉取',
  body: '来源 IP: 192.0.2.8',
  action_url: '/subscribe-files',
  created_by: 'system',
  created_at: now - 60,
  read: false,
}
const visit = { fid: 1, name: '示例成员', username: 'demo', client: 'v2ray' }
const live = {
  time: now,
  network: null,
  clients: {},
  host: {
    uptime: 1,
    cores: 1,
    load: 0,
    memory: [1, 2],
    disk: [1, 2],
    cpu: 0,
    tx: 0,
    rx: 0,
    services: {},
    connections: 0,
  },
}

let calls: Call[]
/** 铃铛和监控中心放在同一页，对应用户停在监控中心时点通知。 */
async function open(isAdmin: boolean) {
  calls = fakeApi({
    'GET /api/user/profile': { username: 'demo', is_admin: isAdmin },
    'GET /api/notifications': { unread_count: 1, items: [notice] },
    'GET /api/admin/subscription-visits': [
      { ...visit, id: 1, ip: '192.0.2.8', visited: now - 60, status: 'blocked_strict' },
      { ...visit, id: 2, ip: '192.0.2.9', visited: now - 90, status: 'ok' },
    ],
  })
  const page = () => (
    <>
      <NotificationBell />
      <Operations
        live={(isAdmin ? live : { ...live, host: undefined }) as never}
        rows={[{ id: 1, name: '示例成员', total: 0 }]}
        username='demo'
      >
        首页内容
      </Operations>
    </>
  )
  await openPage({ options: { component: page } }, '/')
  await click('打开站内通知与公告')
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  window.sessionStorage.clear()
})

describe('点击订阅拦截通知', () => {
  it('管理员直接看到被拦截的那次拉取,正常拉取不显示', async () => {
    await open(true)
    expect(screen.queryByText('订阅访问审计与设备')).toBeNull()
    await click(screen.getByText(notice.title))
    expect(screen.getByText('订阅访问审计与设备')).toBeTruthy()
    expect(screen.getByText('192.0.2.8', { selector: 'td' })).toBeTruthy()
    expect(screen.queryByText('192.0.2.9')).toBeNull()
    expect(calls).toContainEqual({
      method: 'POST',
      url: '/api/notifications/read',
      body: { id: 7 },
    })
    // 标记用完即清，下次进入监控中心不会自动展开
    expect(window.sessionStorage.length).toBe(0)
  })

  it('普通成员点击只标记已读,留在原页', async () => {
    await open(false)
    expect(screen.queryByText(/查看拦截记录/)).toBeNull()
    await click(screen.getByText(notice.title))
    expect(screen.getByText('首页内容')).toBeTruthy()
    expect(calls.some((c) => c.url === '/api/notifications/read')).toBe(true)
  })
})
