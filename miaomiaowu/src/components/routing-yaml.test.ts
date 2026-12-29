import { describe, expect, it } from 'vitest'
import { type Rule, fromV4 } from './routing-import'
import { dedupeRules, parseYamlToRules, rulesToYaml } from './routing-yaml'

const rule = (
  kind: Rule['kind'],
  value: string,
  action: Rule['action'] = 'DIRECT',
  enabled = true
): Rule => ({ kind, value, action, enabled })

describe('路由规则和 YAML 互相转换', () => {
  it('转成 YAML 再读回来不变', () => {
    const rules = [
      rule('DOMAIN', 'a.example'),
      rule('DOMAIN-SUFFIX', 'b.example', 'SmartRealm', false),
      rule('IP-CIDR', '2001:db8::/32'),
      rule('PROCESS-PATH', '/Applications/A B.app', 'REJECT'),
      rule('GEOIP', 'CN'),
      rule('UDP-PORT', '443', 'REJECT'),
    ]
    const yaml = rulesToYaml(rules, 'global', '')
    expect(yaml).toContain('- IP-CIDR6,2001:db8::/32,DIRECT')
    expect(parseYamlToRules(yaml)).toEqual({
      rules,
      errors: [],
      removedExact: 0,
      removedShadow: 0,
    })
  })

  it('兼容手写的大小写、引号、no-resolve 和自带的 MATCH', () => {
    const { rules, errors } = parseYamlToRules(
      `rules:\r\n  - 'domain,A.Example,proxy'\r\n  - IP-CIDR,192.0.2.0/24,direct,no-resolve\r\n  - MATCH,DIRECT`
    )
    expect(errors).toEqual([])
    expect(rules).toEqual([
      rule('DOMAIN', 'a.example', 'SmartRealm'),
      rule('IP-CIDR', '192.0.2.0/24'),
    ])
  })

  it('写错的行报出行号,其余照常读', () => {
    const { rules, errors } = parseYamlToRules(
      [
        'DOMAIN,a.example,DIRECT',
        'DOMAIN,b.example',
        'SRC-IP,192.0.2.1,DIRECT',
        'DOMAIN,c.example,香港',
      ].join('\n')
    )
    expect(rules).toEqual([rule('DOMAIN', 'a.example')])
    expect(errors.map((e) => e.line)).toEqual([2, 3, 4])
  })

  it('最多 256 条', () => {
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => `DOMAIN,${i}.example,DIRECT`).join(
        '\n'
      )
    expect(parseYamlToRules(many(256)).errors).toHaveLength(0)
    expect(parseYamlToRules(many(257)).errors).toHaveLength(1)
  })
})

describe('去掉重复规则', () => {
  it('完全相同的只留第一条', () => {
    const { rules, removedExact } = dedupeRules([
      rule('DOMAIN', 'a.example'),
      rule('DOMAIN', 'A.example', 'REJECT'),
    ])
    expect(rules).toEqual([rule('DOMAIN', 'a.example')])
    expect(removedExact).toBe(1)
  })

  it('动作相同的子域名是多余的;动作不同、已停用、只是名字相似的都要留', () => {
    const { rules } = dedupeRules([
      rule('DOMAIN-SUFFIX', 'a.example'),
      rule('DOMAIN', 'x.a.example'),
      rule('DOMAIN', 'y.a.example', 'REJECT'),
      rule('DOMAIN', 'z.a.example', 'DIRECT', false),
      rule('DOMAIN', 'nota.example'),
    ])
    expect(rules.map((r) => r.value)).toEqual([
      'a.example',
      'y.a.example',
      'z.a.example',
      'nota.example',
    ])
  })
})

describe('导入 v2rayN 规则', () => {
  const load = (...items: unknown[]) => fromV4(JSON.stringify(items))

  it('支持的写法', () => {
    expect(
      load(
        {
          OutboundTag: 'proxy',
          Domain: ['domain:a.example', 'full:b.example', 'geosite:google'],
        },
        {
          OutboundTag: 'direct',
          Ip: ['192.0.2.0/24', 'geoip:cn'],
          Enabled: false,
        },
        { OutboundTag: 'block', Port: '443', Network: 'udp' }
      )
    ).toEqual([
      rule('DOMAIN-SUFFIX', 'a.example', 'SmartRealm'),
      rule('DOMAIN', 'b.example', 'SmartRealm'),
      rule('GEOSITE', 'google', 'SmartRealm'),
      rule('IP-CIDR', '192.0.2.0/24', 'DIRECT', false),
      rule('GEOIP', 'cn', 'DIRECT', false),
      rule('UDP-PORT', '443', 'REJECT'),
    ])
  })

  it.each([
    ['正则域名', { outboundTag: 'direct', domain: ['regexp:.*'] }],
    ['别的出站', { outboundTag: 'us-1', domain: ['full:a.example'] }],
    [
      '两种条件写在一起',
      { outboundTag: 'direct', domain: ['full:a.example'], ip: ['192.0.2.1'] },
    ],
    ['其他端口', { outboundTag: 'block', port: '80', network: 'udp' }],
    [
      '不认识的条件',
      { outboundTag: 'direct', domain: ['full:a.example'], inboundTag: ['x'] },
    ],
    [
      '带逗号的值',
      { outboundTag: 'direct', domain: ['full:a.example,REJECT'] },
    ],
  ])('不支持就整份拒绝:%s', (_, item) => {
    const good = { outboundTag: 'direct', domain: ['full:ok.example'] }
    expect(() => load(good, item)).toThrow('第 2 组')
  })

  it('不接受完整配置', () => {
    expect(() => fromV4('{"outbounds":[]}')).toThrow('规则数组')
  })
})
