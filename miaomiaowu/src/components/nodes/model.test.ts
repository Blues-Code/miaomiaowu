import { toast } from 'sonner'
import { describe, expect, it, vi } from 'vitest'
import {
  STORAGE_KEY_PAGE_SIZE,
  STORAGE_KEY_SELECTED_IDS,
  applyNodeNamePrefix,
  cloneProxyWithName,
  getStoredNodePageSize,
  getStoredSelectedIds,
  isIpAddress,
  parseYAMLProxies,
  reorderProxyConfig,
  resolveNodeNamePrefix,
  updateConfigName,
} from './model'

describe('导入节点:解析粘贴的 YAML', () => {
  const want = [{ name: '香港', type: 'ss', server: 'a.example', port: 1 }]

  it.each([
    [
      '整段 proxies',
      'proxies:\n  - name: 香港\n    type: ss\n    server: a.example\n    port: 1',
    ],
    ['只有列表项', '- name: 香港\n  type: ss\n  server: a.example\n  port: 1'],
    [
      '从配置文件里复制,整体多缩进',
      '    - name: 香港\n      type: ss\n      server: a.example\n      port: 1',
    ],
    [
      '复制时首行丢了缩进',
      '- name: 香港\n      type: ss\n      server: a.example\n      port: 1',
    ],
    ['单行写法', '- {name: 香港, type: ss, server: a.example, port: 1}'],
    ['JSON 写法', '{"name":"香港","type":"ss","server":"a.example","port":1}'],
  ])('%s', (_, input) => {
    expect(parseYAMLProxies(input)).toEqual(want)
  })

  it('一次粘贴多行 JSON', () => {
    const got = parseYAMLProxies(
      '{"name":"a","type":"ss"}\n{"name":"b","type":"ss"}'
    )
    expect(got?.map((p) => p.name)).toEqual(['a', 'b'])
  })

  it('不是 YAML 的内容交给别的解析方式', () => {
    expect(parseYAMLProxies('ss://YWVzOnA@a.example:1#x')).toBeNull()
    expect(parseYAMLProxies('proxies: []')).toBeNull()
  })

  it('写错时提示,不抛错', () => {
    const error = vi.spyOn(toast, 'error').mockReturnValue(1)
    expect(parseYAMLProxies('proxies:\n  - {name: 香港')).toBeNull()
    expect(error).toHaveBeenCalledWith(expect.stringContaining('YAML 解析失败'))
  })
})

describe('节点名称', () => {
  it('没改过前缀时用订阅名,用户清空后保持为空', () => {
    expect(resolveNodeNamePrefix(false, '', ' 机场甲 ')).toBe('〖机场甲〗')
    expect(resolveNodeNamePrefix(false, '', undefined)).toBe('')
    expect(resolveNodeNamePrefix(true, '', '机场甲')).toBe('')
    expect(resolveNodeNamePrefix(true, '甲-', '机场甲')).toBe('甲-')
  })

  it('重复导入不会叠加前缀', () => {
    const once = applyNodeNamePrefix('甲-', '香港')
    expect(once).toBe('甲-香港')
    expect(applyNodeNamePrefix('甲-', once)).toBe(once)
    expect(applyNodeNamePrefix('  ', '香港')).toBe('香港')
  })

  it('改名只动 name,坏数据原样返回', () => {
    expect(updateConfigName('{"name":"a","port":1}', 'b')).toBe(
      '{"name":"b","port":1}'
    )
    expect(updateConfigName('{坏', 'b')).toBe('{坏')
    expect(updateConfigName('', 'b')).toBe('')
  })

  it('复制节点不改原对象', () => {
    const source = { name: 'a', port: 1 }
    expect(cloneProxyWithName(source, 'b')).toEqual({ name: 'b', port: 1 })
    expect(source.name).toBe('a')
    expect(cloneProxyWithName(null, 'b')).toBeNull()
  })
})

it('配置里 name、type、server、port 排在最前', () => {
  const got = reorderProxyConfig({
    udp: true,
    port: 1,
    name: 'a',
    server: 's',
    type: 'ss',
  })
  expect(Object.keys(got)).toEqual(['name', 'type', 'server', 'port', 'udp'])
})

it.each([
  ['192.0.2.1', true],
  ['2001:db8::1', true],
  ['[2001:db8::1]', true],
  ['a.example', false],
  ['', false],
])('是不是 IP:%s', (host, want) => {
  expect(isIpAddress(host)).toBe(want)
})

it('本地保存的筛选状态损坏时用默认值', () => {
  localStorage.setItem(STORAGE_KEY_PAGE_SIZE, '7')
  localStorage.setItem(STORAGE_KEY_SELECTED_IDS, '{坏')
  expect(getStoredNodePageSize()).toBe(50)
  expect(getStoredSelectedIds()).toEqual(new Set())
  localStorage.setItem(STORAGE_KEY_PAGE_SIZE, '100')
  localStorage.setItem(STORAGE_KEY_SELECTED_IDS, '[1,2]')
  expect(getStoredNodePageSize()).toBe(100)
  expect(getStoredSelectedIds()).toEqual(new Set([1, 2]))
})
