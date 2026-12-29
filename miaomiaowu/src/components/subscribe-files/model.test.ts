import { expect, it } from 'vitest'
import {
  PROTOCOL_CONFIGS,
  PROXY_TYPES,
  REGION_CONFIGS,
  defaultOverrideForm,
  jsonToOverrideForm,
  overrideFormToJSON,
} from './model'

it('代理集合的覆盖设置:只保存改过的项,再打开时还原', () => {
  expect(overrideFormToJSON(defaultOverrideForm)).toBe('')
  const form = {
    ...defaultOverrideForm,
    udp: false,
    skip_cert_verify: true,
    routing_mark: '255',
    ip_version: 'ipv4-prefer' as const,
    additional_prefix: '甲-',
  }
  const json = overrideFormToJSON(form)
  expect(JSON.parse(json)).toEqual({
    udp: false,
    'skip-cert-verify': true,
    'routing-mark': 255,
    'ip-version': 'ipv4-prefer',
    'additional-prefix': '甲-',
  })
  expect(jsonToOverrideForm(json)).toEqual(form)
})

it('覆盖设置为空或损坏时用默认值', () => {
  expect(jsonToOverrideForm('')).toEqual(defaultOverrideForm)
  expect(jsonToOverrideForm('{坏')).toEqual(defaultOverrideForm)
})

it('按协议拆分:每一项正好排除其他所有协议', () => {
  expect(PROTOCOL_CONFIGS.map((c) => c.name).sort()).toEqual(
    [...PROXY_TYPES].sort()
  )
  for (const { name, excludeType } of PROTOCOL_CONFIGS)
    expect(excludeType.split('|').sort(), name).toEqual(
      PROXY_TYPES.filter((type) => type !== name).sort()
    )
})

it('按地区拆分:“其他地区”排除前面每个地区的国旗和关键词', () => {
  const other = REGION_CONFIGS[REGION_CONFIGS.length - 1]
  const excluded = new Set(other.excludeFilter?.split('|'))
  for (const region of REGION_CONFIGS.slice(0, -1))
    for (const word of region.filter.split('|'))
      expect(excluded, `${region.name}:${word}`).toContain(word)
})
