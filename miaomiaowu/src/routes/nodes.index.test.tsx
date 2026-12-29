import { node, nodes, replies } from '@/test/fixtures'
import { type Call, click, fakeApi, fill, openPage, writes } from '@/test/page'
import { screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Route } from './nodes.index'

let calls: Call[]
async function open(options = {}, extra = {}) {
  calls = fakeApi({ ...replies, ...extra })
  await openPage(Route, '/nodes/', options)
}
const names = nodes.map((n) => n.node_name)
/** 列表里显示的节点;国旗单独占一个元素,所以按整行文字找。 */
const shown = () =>
  names.filter((name) => document.body.textContent?.includes(name.slice(-5)))
/** 表格里某个节点的那一行。 */
const row = (name: string) =>
  within(
    screen
      .getAllByText(name)
      .map((el) => el.closest('tr'))
      .find(Boolean)!
  )

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('节点列表', () => {
  it.each([
    ['手机', 390],
    ['平板', 800],
    ['电脑', 1440],
  ])('%s上两种显示方式都列出全部节点', async (_, width) => {
    for (const mode of ['expanded', 'virtual']) {
      localStorage.setItem('mmw_nodes_renderMode', mode)
      await open({ width })
      expect(shown(), mode).toEqual(names)
    }
  })

  it('按协议筛选,下次打开仍然有效', async () => {
    await open()
    await click('TROJAN (1)')
    expect(shown()).toEqual(['🇭🇰 香港 01'])
    document.body.innerHTML = ''
    await open()
    expect(shown()).toEqual(['🇭🇰 香港 01'])
  })

  it('按标签筛选', async () => {
    await open()
    await click('备用 (1)')
    expect(shown()).toEqual(['日本 02'])
  })

  it('读不到节点时页面仍能打开', async () => {
    await open({}, { 'GET /api/admin/nodes': new Error('坏了') })
    expect(screen.getByText('节点管理')).toBeTruthy()
    expect(shown()).toEqual([])
  })
})

describe('修改节点', () => {
  it('改名:名称和两份配置里的 name 一起改', async () => {
    await open()
    const pencil = document.querySelector('tr .lucide-pencil')
    const before = nodes.find((n) =>
      pencil?.closest('tr')?.textContent?.includes(n.node_name)
    )!
    await click(pencil!.closest('button')!)
    const input = screen.getByDisplayValue(before.node_name)
    await fill(input, '新名字')
    await click(
      input.closest('td')!.querySelector('.lucide-check')!.closest('button')!
    )
    const [call] = writes(calls)
    expect(call).toMatchObject({
      method: 'PUT',
      url: `/api/admin/nodes/${before.id}`,
      body: { node_name: '新名字' },
    })
    const body = call.body as Record<string, string>
    expect(JSON.parse(body.clash_config)).toEqual({
      ...JSON.parse(before.clash_config),
      name: '新名字',
    })
    expect(JSON.parse(body.parsed_config).name).toBe('新名字')
  })

  it('删除一个节点,要先确认', async () => {
    await open()
    await click(row('美国 03').getByRole('button', { name: '删除' }))
    expect(writes(calls)).toEqual([])
    await click(
      within(screen.getByRole('alertdialog')).getByRole('button', {
        name: /删除/,
      })
    )
    expect(writes(calls)).toEqual([
      { method: 'DELETE', url: '/api/admin/nodes/3' },
    ])
  })

  it('批量删除只删选中的,取消则不删', async () => {
    localStorage.setItem('mmw_nodes_selectedIds', '[2,4]')
    await open(
      {},
      {
        'POST /api/admin/nodes/batch-delete': { deleted: 2, total: 2 },
      }
    )
    await click('批量删除 (2)')
    await click('取消')
    expect(writes(calls)).toEqual([])
    await click('批量删除 (2)')
    await click('确认删除')
    expect(writes(calls)).toEqual([
      {
        method: 'POST',
        url: '/api/admin/nodes/batch-delete',
        body: { node_ids: [2, 4] },
      },
    ])
    expect(screen.queryByText(/批量删除/)).toBeNull()
  })
})

describe('导入节点', () => {
  it('手动粘贴:先解析成预览,点保存才写入', async () => {
    await open(
      {},
      {
        'POST /api/admin/nodes/batch': { nodes: [node(9, '新节点', 'ss')] },
      }
    )
    await click(screen.getByText('导入节点'))
    await fill(
      /^vmess:/,
      '- {name: 新节点, type: ss, server: a.example, port: 1}'
    )
    await click('解析节点')
    expect(screen.getAllByText('新节点').length).toBeGreaterThan(0)
    expect(writes(calls)).toEqual([])

    await click('保存节点')
    const [save, order] = writes(calls)
    expect(save.url).toBe('/api/admin/nodes/batch')
    const [sent] = (save.body as { nodes: Record<string, unknown>[] }).nodes
    expect(sent).toMatchObject({
      node_name: '新节点',
      protocol: 'ss',
      enabled: true,
      tags: ['手动输入'],
    })
    expect(JSON.parse(String(sent.clash_config))).toEqual({
      name: '新节点',
      type: 'ss',
      server: 'a.example',
      port: 1,
    })
    // 新节点排到最前
    expect(order).toMatchObject({
      url: '/api/user/config',
      body: { node_order: [9, 2, 1, 3, 4, 5] },
    })
  })

  it('从订阅导入:节点加上订阅名前缀,并记住这个订阅', async () => {
    await open(
      { search: '?action=import-subscription' },
      {
        'POST /api/admin/nodes/fetch-subscription': {
          proxies: [{ name: '东京', type: 'ss', server: 'b.example', port: 2 }],
          count: 1,
          suggested_tag: '机场乙',
        },
      }
    )
    await fill(/^https:\/\/example.com/, 'https://sub.example/x')
    await click('导入节点')
    expect(screen.getAllByText('〖机场乙〗东京').length).toBeGreaterThan(0)
    expect(writes(calls)).toMatchObject([
      {
        url: '/api/admin/nodes/fetch-subscription',
        body: { url: 'https://sub.example/x' },
      },
      {
        url: '/api/user/external-subscriptions',
        body: {
          name: '机场乙',
          url: 'https://sub.example/x',
          name_prefix: '〖机场乙〗',
        },
      },
    ])
  })
})
