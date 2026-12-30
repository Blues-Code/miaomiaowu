import { describe, expect, it } from 'vitest'
import {
  getRuleTarget,
  missingTargetChecker,
  replaceMissingTargets,
} from '@/lib/rule-target'

describe('getRuleTarget', () => {
  it.each([
    ['DOMAIN,a.example,选择', '选择'],
    ['MATCH,选择', '选择'],
    ['IP-CIDR,1.1.1.0/24,选择,no-resolve', '选择'],
    ['IP-CIDR, 1.1.1.0/24, 选择, no-resolve', '选择'],
    ['IP-CIDR,1.1.1.0/24,选择,src', '选择'],
    ['IP-CIDR,1.1.1.0/24,选择,src,no-resolve', '选择'],
    ['MATCH,选择,no-resolve', '选择'],
    // 名字恰好和选项相同的代理组
    ['DOMAIN,a.example,src', 'src'],
    ['MATCH,src', 'src'],
    // 匹配内容里带逗号
    ['AND,((NETWORK,UDP),(DST-PORT,443)),REJECT', 'REJECT'],
    ['AND,((IP-CIDR,1.1.1.1/32,no-resolve),(DST-PORT,443)),选择', '选择'],
    ['DOMAIN-REGEX,^a{1,3}$,选择', '选择'],
  ])('%s → %s', (rule, target) => {
    expect(getRuleTarget(rule)).toBe(target)
  })

  it('认不出的内容返回 null', () => {
    for (const rule of ['', 'MATCH', null, undefined, 1, {}])
      expect(getRuleTarget(rule)).toBeNull()
  })

  it('支持对象格式', () => {
    expect(getRuleTarget({ target: '选择' })).toBe('选择')
    expect(getRuleTarget({ ruleset: '选择' })).toBe('选择')
  })
})

const config = {
  proxies: [{ name: '节点' }],
  'proxy-groups': [{ name: '选择' }],
  rules: [
    'IP-CIDR,1.1.1.0/24,没有,no-resolve',
    'IP-CIDR,2.2.2.0/24,选择,no-resolve',
    'IP-CIDR,3.3.3.0/24,节点,src',
    'DOMAIN,a.example,没有',
    'MATCH,没有',
    { type: 'DOMAIN', group: '没有' },
    'RULE-SET,只有两段',
    null,
  ],
}

it('替换后保留 no-resolve,正常的规则一字不动', () => {
  expect(replaceMissingTargets(config, 'DIRECT')).toEqual([
    'IP-CIDR,1.1.1.0/24,DIRECT,no-resolve',
    'IP-CIDR,2.2.2.0/24,选择,no-resolve',
    'IP-CIDR,3.3.3.0/24,节点,src',
    'DOMAIN,a.example,DIRECT',
    'MATCH,DIRECT',
    { type: 'DOMAIN', group: 'DIRECT' },
    'RULE-SET,DIRECT',
    null,
  ])
})

it('替换后不再有缺失的规则', () => {
  const rules = replaceMissingTargets(config, '选择')
  expect(rules.filter(missingTargetChecker({ ...config, rules }))).toEqual([])
})

it('没有规则、代理组和节点时不报错', () => {
  expect(replaceMissingTargets({}, 'DIRECT')).toEqual([])
})
