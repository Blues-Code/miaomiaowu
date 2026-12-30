import { files, replies } from '@/test/fixtures'
import { type Call, click, fakeApi, fill, openPage, writes } from '@/test/page'
import { fireEvent, screen } from '@testing-library/react'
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

describe('编辑节点:代理组改名', () => {
  const file = (rules: string) => ({
    content: `
proxies:
  - {name: 日本 02, type: ss, server: old.example, port: 1}
proxy-groups:
  - {name: 选择, type: select, proxies: [自动, DIRECT]}
  - {name: 自动, type: url-test, proxies: [日本 02], dialer-proxy-group: 选择}
rules:
${rules}
`,
  })
  const url = (n: number) => `/api/admin/subscribe-files/file${n}.yaml/content`
  const body = (index: number): Record<string, any> => {
    const call = writes(calls)[index]
    const content = load((call.body as { content: string }).content)
    return { url: call.url, ...(content as Record<string, any>) }
  }
  async function openNodes(index: number) {
    await click(menuOf(index))
    await click(/底层 YAML/)
    await click('编辑节点')
  }
  async function rename(from: string, to: string) {
    await click(
      screen
        .getAllByTitle('点击编辑名称')
        .find((el) => el.textContent === from)!
    )
    const input = [...document.querySelectorAll('input')].find(
      (el) => el.value === from
    )!
    fireEvent.change(input, { target: { value: to } })
    fireEvent.keyDown(input, { key: 'Enter' })
  }
  const start = (rules: string) =>
    open(
      {},
      {
        [`GET ${url(1)}`]: file(rules),
        [`GET ${url(2)}`]: file('  - DOMAIN,b.example,自动\n  - MATCH,选择'),
      }
    )

  it('代理组和所有规则一起改,不弹缺失提示', async () => {
    await start(`  - DOMAIN,a.example,选择
  - IP-CIDR,192.0.2.0/24,选择,no-resolve
  - AND,((NETWORK,UDP),(DST-PORT,443)),选择
  - DOMAIN,b.example,自动
  - MATCH,选择`)
    await openNodes(0)
    await rename('选择', '临时')
    await rename('临时', '新名字')
    await click('应用并保存')
    const got = body(0)
    expect(got.rules).toEqual([
      'DOMAIN,a.example,新名字',
      'IP-CIDR,192.0.2.0/24,新名字,no-resolve',
      'AND,((NETWORK,UDP),(DST-PORT,443)),新名字',
      'DOMAIN,b.example,自动',
      'MATCH,新名字',
    ])
    expect(
      got['proxy-groups'].map((g: any) => [g.name, g['dialer-proxy-group']])
    ).toEqual([
      ['新名字', undefined],
      ['自动', '新名字'],
    ])
  })

  it('改名后没保存就关闭,再打开并恢复草稿时规则仍跟着改', async () => {
    await start('  - MATCH,选择')
    await openNodes(0)
    await rename('选择', '新名字')
    await click('Close')
    expect(writes(calls)).toEqual([])
    await openNodes(0)
    await click(/恢复/)
    await click('应用并保存')
    expect(body(0).rules).toEqual(['MATCH,新名字'])
    expect(body(0)['proxy-groups'][0].name).toBe('新名字')
  })

  it('保存一个成员后再保存另一个,内容不会串', async () => {
    await start('  - MATCH,DIRECT')
    await openNodes(0)
    await click('应用并保存')
    await openNodes(1)
    await click('应用并保存')
    expect(body(0)).toMatchObject({ url: url(1), rules: ['MATCH,DIRECT'] })
    expect(body(1)).toMatchObject({
      url: url(2),
      rules: ['DOMAIN,b.example,自动', 'MATCH,选择'],
    })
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
