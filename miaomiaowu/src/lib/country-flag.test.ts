import { expect, it } from 'vitest'
import {
  COUNTRY_TO_GROUP_MAP,
  FLAG_OPTIONS,
  REGION_GROUP_MAP,
  countryCodeToFlag,
  extractRegionFromNodeName,
  flagToCountryCode,
  hasRegionEmoji,
  stripFlagEmoji,
} from './country-flag'

it('国家代码和国旗互相转换', () => {
  expect(countryCodeToFlag('hk')).toBe('🇭🇰')
  expect(countryCodeToFlag('')).toBe('')
  for (const { code } of FLAG_OPTIONS)
    expect(flagToCountryCode(countryCodeToFlag(code))).toBe(code)
  expect(flagToCountryCode('🚀')).toBeNull()
})

it('只识别和去掉名称开头的国旗', () => {
  expect(extractRegionFromNodeName('🇯🇵 东京 01')).toEqual({
    emoji: '🇯🇵',
    countryCode: 'JP',
  })
  expect(extractRegionFromNodeName('东京 🇯🇵')).toBeNull()
  expect(stripFlagEmoji('🇯🇵 东京 01')).toBe('东京 01')
  expect(stripFlagEmoji('东京 🇯🇵')).toBe('东京 🇯🇵')
  expect(hasRegionEmoji('东京 🇯🇵')).toBe(true)
})

it('地区分组的两张对照表一致', () => {
  for (const [group, codes] of Object.entries(REGION_GROUP_MAP))
    for (const code of codes) expect(COUNTRY_TO_GROUP_MAP[code]).toBe(group)
})
