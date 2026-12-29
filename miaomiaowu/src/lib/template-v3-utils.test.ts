import { load } from 'js-yaml'
import { describe, expect, it } from 'vitest'
import {
  createBlankTemplate,
  extractProxyGroups,
  generateRegionProxyGroups,
  keywordsToRegex,
  regexToKeywords,
  updateProxyGroups,
} from './template-v3-utils'

const groupsOf = (yaml: string) =>
  (load(yaml) as { 'proxy-groups': Record<string, unknown>[] })['proxy-groups']
/** 在编辑器里打开、不改动、再保存。 */
const resave = (yaml: string) =>
  updateProxyGroups(yaml, extractProxyGroups(yaml))

describe('关键词和正则', () => {
  it('中英文逗号都能分隔', () => {
    expect(keywordsToRegex('香港, HK， 港,')).toBe('香港|HK|港')
    expect(regexToKeywords('香港|HK')).toBe('香港, HK')
  })

  it('次数范围里的逗号不是分隔符', () => {
    const regex = '\\bHK[A-Z]{2,}\\b|港{1,3}'
    expect(keywordsToRegex(regexToKeywords(regex))).toBe(regex)
  })
})

describe('打开模板再保存', () => {
  it('代理组的设置不变', () => {
    const yaml = `
proxy-groups:
  - name: 选择
    type: select
    include-region-proxy-groups: true
    proxies: [__REGION_PROXY_GROUPS__, 自动, DIRECT, REJECT, 自己的节点]
  - name: 自动
    type: url-test
    include-all-proxies: true
    filter: 香港|HK
    exclude-filter: 过期
    exclude-type: ss|vmess
    proxies: [__PROXY_NODES__]
    url: https://a.example/204
    interval: 60
    tolerance: 20
    dialer-proxy-group: 选择
    hidden: true
rules: [MATCH,选择]
`
    expect(load(resave(yaml))).toEqual(load(yaml))
  })

  it('自动生成的地区分组,正则保持可用且反复保存不变', () => {
    const regions = generateRegionProxyGroups()
    const saved = updateProxyGroups(createBlankTemplate(), regions)
    expect(resave(saved)).toBe(saved)
    groupsOf(saved).forEach((group, i) => {
      expect(group.filter).toBe(regions[i].filterKeywords)
      expect(() => new RegExp(String(group.filter), 'u')).not.toThrow()
    })
  })
})
