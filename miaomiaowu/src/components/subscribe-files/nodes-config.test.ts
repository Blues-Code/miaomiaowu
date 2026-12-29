import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProxyGroupCategory } from '@/lib/sublink/types'
import type { ProxyProviderConfig } from './model'
import {
  type EditableGroup,
  applyProxyGroups,
  usedProviders,
  validateRulesNodes,
} from './nodes-config'

const node = (id: number, name: string, extra = {}) => ({
  id,
  node_name: name,
  protocol: 'ss',
  clash_config: JSON.stringify({ udp: true, type: 'ss', name, port: '443' }),
  ...extra,
})
const group = (name: string, proxies: string[], extra = {}): EditableGroup => ({
  name,
  type: 'select',
  proxies,
  ...extra,
})
const provider = (id: number, name: string, process_mode: string, extra = {}) =>
  ({ id, name, process_mode, ...extra }) as ProxyProviderConfig

function apply(
  config: Record<string, unknown>,
  input: Partial<Parameters<typeof applyProxyGroups>[1]>
) {
  const parsed: any = { 'proxy-groups': [], ...structuredClone(config) }
  applyProxyGroups(parsed, {
    proxyGroups: [],
    nodes: [],
    nodeOrder: undefined,
    configs: [],
    mmwNodes: {},
    categories: [],
    ...input,
  })
  return parsed
}
const names = (list: { name: string }[]) => list.map((item) => item.name)

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

describe('写入节点', () => {
  const nodes = [node(1, 'A'), node(2, 'B'), node(3, 'C')]

  it('只写用到的节点,按节点管理的顺序排,没用到的去掉', () => {
    const got = apply(
      {
        proxies: [
          { name: 'C', type: 'ss' },
          { name: '旧', type: 'ss' },
        ],
      },
      {
        proxyGroups: [group('选择', ['A', 'B', 'DIRECT'])],
        nodes,
        nodeOrder: [2, 1],
      }
    )
    expect(names(got.proxies)).toEqual(['B', 'A'])
  })

  it('端口转成数字,name 和 type 在最前', () => {
    const [proxy] = apply(
      {},
      { proxyGroups: [group('选择', ['A'])], nodes }
    ).proxies
    expect(proxy.port).toBe(443)
    expect(Object.keys(proxy).slice(0, 2)).toEqual(['name', 'type'])
  })

  it('一个节点都没用时保留原来的节点', () => {
    const got = apply(
      { proxies: [{ name: '旧', type: 'ss' }] },
      { proxyGroups: [group('选择', ['DIRECT'])], nodes }
    )
    expect(names(got.proxies)).toEqual(['旧'])
  })
})

describe('链式代理', () => {
  it('节点指定了前置节点', () => {
    const got = apply(
      {},
      {
        proxyGroups: [group('选择', ['A', 'B'])],
        nodes: [node(1, 'A'), node(2, 'B', { chain_proxy_node_id: 1 })],
      }
    )
    expect(got.proxies.map((p: any) => p['dialer-proxy'])).toEqual([
      undefined,
      'A',
    ])
  })

  it('代理组指定了中转组;已经是链式的节点不改', () => {
    const got = apply(
      { 'proxy-groups': [{ name: '落地' }] },
      {
        proxyGroups: [
          group('落地', ['A', 'B'], { dialerProxyGroup: '中转' }),
          group('中转', ['C']),
        ],
        nodes: [
          node(1, 'A'),
          node(2, 'B', { protocol: 'ss⇋vmess' }),
          node(3, 'C'),
        ],
      }
    )
    expect(got.proxies.map((p: any) => p['dialer-proxy'])).toEqual([
      '中转',
      undefined,
      undefined,
    ])
    expect(got['proxy-groups'][0]['dialer-proxy-group']).toBe('中转')
    expect(got['proxy-groups'][0]).not.toHaveProperty('dialerProxyGroup')
  })
})

describe('预置代理组的规则', () => {
  const rules = (key: string) => [
    {
      key,
      type: 'http',
      format: 'mrs',
      behavior: 'domain',
      url: 'u',
      path: 'p',
      interval: 1,
    },
  ]
  const categories = [
    {
      name: 'g',
      group_label: '谷歌',
      rule_name: 'Google',
      site_rules: rules('google'),
      ip_rules: rules('google-ip'),
    },
  ] as unknown as ProxyGroupCategory[]
  const proxyGroups = [group('谷歌', ['DIRECT'])]

  it('插在 MATCH 之前,重复保存不会重复添加', () => {
    const first = apply(
      { rules: ['DOMAIN,a.example,DIRECT', 'MATCH,DIRECT'] },
      { proxyGroups, categories }
    )
    expect(first.rules).toEqual([
      'DOMAIN,a.example,DIRECT',
      'RULE-SET,google,谷歌',
      'RULE-SET,google-ip,谷歌,no-resolve',
      'MATCH,DIRECT',
    ])
    expect(Object.keys(first['rule-providers'])).toEqual([
      'google',
      'google-ip',
    ])
    expect(apply(first, { proxyGroups, categories }).rules).toEqual(first.rules)
  })

  it('不覆盖已有的同名规则集', () => {
    const got = apply(
      { 'rule-providers': { google: { url: '自己的' } } },
      { proxyGroups, categories }
    )
    expect(got['rule-providers'].google).toEqual({ url: '自己的' })
  })
})

describe('代理集合', () => {
  const client = provider(1, '甲', 'client', { health_check_enabled: true })
  const server = provider(2, '乙-hk', 'mmw')
  const configs = [client, server]

  it('客户端模式从 use 里找,服务端模式也从 proxies 里找', () => {
    expect(usedProviders([group('选择', ['乙-hk', '甲'])], configs)).toEqual(
      new Set(['乙-hk'])
    )
    expect(
      usedProviders([group('选择', [], { use: ['甲'] })], configs)
    ).toEqual(new Set(['甲']))
  })

  it('客户端模式写成 proxy-providers,地址里不带访问凭证', () => {
    const got = apply(
      {},
      { proxyGroups: [group('选择', [], { use: ['甲'] })], configs }
    )
    expect(got['proxy-providers']).toEqual({
      甲: {
        type: 'http',
        path: './proxy_providers/甲.yaml',
        url: '/api/proxy-provider/1',
        interval: 3600,
        'health-check': {
          enable: true,
          url: 'http://www.gstatic.com/generate_204',
          interval: 300,
        },
      },
    })
  })

  it('服务端模式把节点写进配置,并建一个同名代理组', () => {
    const got = apply(
      { proxies: [], 'proxy-groups': [{ name: '选择' }] },
      {
        proxyGroups: [group('选择', ['DIRECT'], { use: ['乙-hk'] })],
        configs,
        mmwNodes: {
          '乙-hk': { prefix: '〖乙〗', nodes: [{ name: '01', type: 'ss' }] },
        },
      }
    )
    expect(got['proxy-groups']).toMatchObject([
      { name: '选择', proxies: ['DIRECT', '乙-hk'] },
      { name: '乙-hk', type: 'url-test', proxies: ['〖乙〗01'] },
    ])
    expect(got['proxy-groups'][0]).not.toHaveProperty('use')
    expect(names(got.proxies)).toEqual(['〖乙〗01'])
    expect(got).not.toHaveProperty('proxy-providers')
  })

  it('服务端集合不再使用时,清掉它的代理组和节点', () => {
    const got = apply(
      {
        proxies: [{ name: '〖乙〗01' }, { name: '自己的' }],
        'proxy-groups': [{ name: '乙-hk' }],
      },
      { proxyGroups: [group('选择', ['DIRECT']), group('乙-hk', [])], configs }
    )
    expect(names(got['proxy-groups'])).toEqual(['选择'])
    expect(names(got.proxies)).toEqual(['自己的'])
  })
})

it('找出规则里引用、配置里却没有的代理组', () => {
  const got = validateRulesNodes({
    proxies: [{ name: 'A' }],
    'proxy-groups': [{ name: '选择' }],
    rules: [
      'DOMAIN,a.example,选择',
      'DOMAIN,b.example,A',
      'DOMAIN,c.example,DIRECT',
      'DOMAIN,d.example,没有',
      'MATCH,没有',
    ],
  })
  expect(got.missingNodes).toEqual(['没有'])
})
