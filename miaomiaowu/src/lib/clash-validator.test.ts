import { describe, expect, it } from 'vitest'
import { validateClashConfig } from './clash-validator'

const A = { name: 'A', type: 'ss' }
const check = (proxies: unknown[], groups: unknown[]) =>
  validateClashConfig({ proxies, 'proxy-groups': groups })
const errors = (result: ReturnType<typeof check>) =>
  result.issues.filter((i) => i.level === 'error').map((i) => i.message)

describe('保存前检查配置', () => {
  it('正常配置不改动', () => {
    const got = check(
      [A],
      [{ name: '选择', type: 'select', proxies: ['A', 'DIRECT'] }]
    )
    expect(got).toEqual({ valid: true, issues: [], fixedConfig: undefined })
  })

  it('自动修复:重复节点、重复引用、常见拼写错误、name 不在最前', () => {
    const input = [A, { type: 'ss', name: 'B' }, A]
    const got = check(input, [
      { name: '选择', type: 'select', proxies: ['A', 'A', 'DIRCT', 'B'] },
    ])
    expect(got.valid).toBe(true)
    expect(got.fixedConfig.proxies).toEqual([A, { name: 'B', type: 'ss' }])
    expect(Object.keys(got.fixedConfig.proxies[1])[0]).toBe('name')
    expect(got.fixedConfig['proxy-groups'][0].proxies).toEqual([
      'A',
      'DIRECT',
      'B',
    ])
    expect(input).toHaveLength(3)
  })

  it.each([
    [
      '引用了不存在的节点',
      [{ name: '选择', proxies: ['没有'] }],
      '不存在的节点',
    ],
    ['空代理组', [{ name: '选择', proxies: [] }], '都为空'],
    [
      '重名',
      [
        { name: '选择', proxies: ['A'] },
        { name: '选择', proxies: ['A'] },
      ],
      '名称重复',
    ],
    ['没有名字', [{ proxies: ['A'] }], '缺少name'],
    ['引用自己', [{ name: '选择', proxies: ['选择'] }], '不存在的节点'],
    [
      '互相引用',
      [
        { name: '甲', proxies: ['乙'] },
        { name: '乙', proxies: ['甲'] },
      ],
      '甲 → 乙 → 甲',
    ],
  ])('拦下会让客户端启动失败的配置:%s', (_, groups, message) => {
    const got = check([A], groups)
    expect(got.valid).toBe(false)
    expect(errors(got).join()).toContain(message)
  })

  it('只用代理集合或筛选条件的代理组不算空', () => {
    expect(
      check(
        [A],
        [
          { name: '甲', use: ['集合'] },
          { name: '乙', filter: '港' },
          { name: '丙', 'include-all': true },
        ]
      ).valid
    ).toBe(true)
  })
})
