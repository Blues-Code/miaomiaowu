import { files, replies } from '@/test/fixtures'
import { type Call, click, fakeApi, fill, openPage, writes } from '@/test/page'
import { screen } from '@testing-library/react'
import { load } from 'js-yaml'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Route } from './subscribe-files.index'

let calls: Call[]
async function open(options = {}, extra = {}) {
  calls = fakeApi({ ...replies, ...extra })
  await openPage(Route, '/subscribe-files/', options)
}
const menuOf = (index: number) => screen.getAllByTitle('成员高级操作')[index]
const dialogText = () =>
  document.querySelector('[role=dialog],[role=alertdialog]')?.textContent ?? ''

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('四个标签页', () => {
  it.each([
    ['手机', 390],
    ['电脑', 1440],
  ])('%s上都能打开并显示内容', async (_, width) => {
    await open({ width })
    for (const { name } of files)
      expect(screen.getAllByText(name).length).toBeGreaterThan(0)
    await click(/^分组模板/)
    expect(screen.getByText('常用')).toBeTruthy()
    await click(/^外部机场源/)
    expect(screen.getAllByText('机场甲').length).toBeGreaterThan(0)
    await click(/^代理集合/)
    expect(screen.getAllByText('甲-客户端').length).toBeGreaterThan(0)
    expect(writes(calls)).toEqual([])
  })
})

describe('成员', () => {
  it('改名:其他设置原样带上', async () => {
    await open()
    await click(menuOf(1))
    await click('改名与设置')
    await fill('订阅名称 *', '小陈新')
    await click('保存')
    expect(writes(calls)).toMatchObject([
      {
        method: 'PUT',
        url: '/api/admin/subscribe-files/2',
        body: {
          name: '小陈新',
          filename: 'file2.yaml',
          template_filename: 't1.yaml',
          selected_tags: ['机场甲'],
          traffic_limit: 100,
          stats_server_ids: '1',
          expire_at: '2027-03-01T15:59:59.999Z', // 当天结束
        },
      },
    ])
  })

  it('删除要先确认', async () => {
    await open()
    await click(menuOf(0))
    await click('删除成员')
    expect(dialogText()).toContain('小张')
    await click('取消')
    expect(writes(calls)).toEqual([])
    await click(menuOf(0))
    await click('删除成员')
    await click('确认删除')
    expect(writes(calls)).toEqual([
      { method: 'DELETE', url: '/api/admin/subscribe-files/1' },
    ])
  })

  it('新建成员:没填名字不能提交', async () => {
    await open()
    await click('新建成员')
    await click('立即生成成员订阅')
    expect(writes(calls)).toEqual([])
    await fill('成员名称 *', '小王')
    await click('立即生成成员订阅')
    const [call] = writes(calls)
    expect(call.url).toBe('/api/admin/subscribe-files/create-from-config')
    expect(JSON.stringify(call.body)).toContain('小王')
  })
})

describe('编辑订阅里的节点', () => {
  const config = (rule: string) => ({
    'GET /api/admin/subscribe-files/file1.yaml/content': {
      content: `
proxies:
  - {name: 日本 02, type: ss, server: old.example, port: 1}
proxy-groups:
  - {name: 选择, type: select, proxies: [日本 02, 美国 03, DIRECT]}
rules:
  - DOMAIN,a.example,${rule}
  - MATCH,选择
`,
    },
  })
  async function editNodes(rule: string) {
    await open({}, config(rule))
    await click(menuOf(0))
    await click(/底层 YAML/)
    await click('编辑节点')
    await click('应用并保存')
  }
  const saved = () => {
    const [call] = writes(calls)
    expect(call.url).toBe('/api/admin/subscribe-files/file1.yaml/content')
    return load((call.body as { content: string }).content) as Record<
      string,
      any
    >
  }

  it('保存时换成节点管理里的最新配置,规则不变', async () => {
    await editNodes('DIRECT')
    const got = saved()
    expect(got.proxies.map((p: any) => [p.name, p.server])).toEqual([
      ['日本 02', 's2.example.com'],
      ['美国 03', '192.0.2.3'],
    ])
    expect(got.rules).toEqual(['DOMAIN,a.example,DIRECT', 'MATCH,选择'])
  })

  it('规则引用了不存在的代理组时,先问用什么代替', async () => {
    await editNodes('没有了')
    expect(writes(calls)).toEqual([])
    expect(dialogText()).toContain('没有了')
    await click(/替换/)
    expect(saved().rules).toEqual(['DOMAIN,a.example,DIRECT', 'MATCH,选择'])
  })

  it('以 no-resolve 结尾的规则同样检查,替换后仍保留 no-resolve', async () => {
    await editNodes('DIRECT\n  - IP-CIDR,192.0.2.0/24,没有了,no-resolve')
    expect(writes(calls)).toEqual([])
    expect(dialogText()).toContain('没有了')
    await click(/替换/)
    expect(saved().rules).toEqual([
      'DOMAIN,a.example,DIRECT',
      'IP-CIDR,192.0.2.0/24,DIRECT,no-resolve',
      'MATCH,选择',
    ])
  })
})

describe('外部机场', () => {
  it('没验证密保前不显示完整地址', async () => {
    await open()
    await click(/^外部机场源/)
    expect(document.body.textContent).toContain('/***')
  })

  it('删除要先确认', async () => {
    await open()
    await click(/^外部机场源/)
    await click('删除')
    expect(dialogText()).toContain('机场甲')
    expect(writes(calls)).toEqual([])
    await click('删除')
    expect(writes(calls)).toEqual([
      { method: 'DELETE', url: '/api/user/external-subscriptions?id=1' },
    ])
  })
})

describe('代理集合', () => {
  it('批量删除选中的', async () => {
    await open()
    await click(/^代理集合/)
    await click(screen.getAllByLabelText('选择 甲-服务端')[0])
    await click('批量删除')
    await click('确认删除')
    expect(writes(calls)).toEqual([
      { method: 'DELETE', url: '/api/user/proxy-provider-configs?id=2' },
    ])
  })
})
