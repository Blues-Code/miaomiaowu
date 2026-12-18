export const kinds = {
  DOMAIN: '精确域名',
  'DOMAIN-SUFFIX': '域名后缀',
  'IP-CIDR': 'IP / 网段',
  'PROCESS-PATH': '进程路径',
  GEOSITE: '域名库',
  GEOIP: '国家 IP 库',
  'UDP-PORT': '拦截 UDP 443',
}
export const actions = {
  DIRECT: '直连',
  SmartRealm: '固定出口',
  REJECT: '拦截',
}
export type Rule = {
  kind: keyof typeof kinds
  value: string
  action: keyof typeof actions
  enabled: boolean
}
const privateRanges = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '::1/128',
  'fc00::/7',
  'fe80::/10',
]
// Read only the rule array. Never accept a full profile or copy credentials.
export function fromV4(raw: string): Rule[] {
  const list = JSON.parse(raw.replace(/^\uFEFF/, ''))
  if (!Array.isArray(list) || !list.length || list.length > 256)
    throw Error('请选择 v2rayN 导出的路由规则数组')
  const result: Rule[] = []
  list.forEach((item, i) => {
    const bad = (): never => {
      throw Error('第 ' + (i + 1) + ' 组包含不支持的匹配条件或出站，未导入')
    }
    if (!item || typeof item !== 'object') bad()
    const r = Object.fromEntries(
      Object.entries(item).map(([k, v]) => [k.toLowerCase(), v])
    )
    const action =
      r.outboundtag === 'direct'
        ? 'DIRECT'
        : r.outboundtag === 'proxy'
          ? 'SmartRealm'
          : r.outboundtag === 'block'
            ? 'REJECT'
            : bad()
    if (
      Object.keys(r).some(
        (k) =>
          ![
            'outboundtag',
            'enabled',
            'remarks',
            'ruletype',
            'id',
            'domain',
            'ip',
            'port',
            'process',
            'network',
          ].includes(k) &&
          r[k] != null &&
          r[k] !== ''
      )
    )
      bad()
    const keys = ['domain', 'ip', 'port', 'process'].filter((k) =>
      Array.isArray(r[k]) ? r[k].length : r[k]
    )
    if (
      keys.length !== 1 ||
      (r.enabled != null && typeof r.enabled !== 'boolean')
    )
      bad()
    function add(kind: Rule['kind'], value: string) {
      if (!value || /[,\r\n]/.test(value) || result.length >= 256) bad()
      result.push({ kind, value, action, enabled: r.enabled !== false })
    }
    const k = keys[0]
    if (k === 'port') {
      if (
        String(r.port) !== '443' ||
        r.network !== 'udp' ||
        action !== 'REJECT'
      )
        bad()
      add('UDP-PORT', '443')
      return
    }
    const values = r[k]
    if (r.network || !Array.isArray(values)) return bad()
    for (const v of values) {
      if (typeof v !== 'string') bad()
      if (k === 'process') add('PROCESS-PATH', v)
      else if (k === 'domain') {
        const match = /^(domain|full|geosite):(.+)$/.exec(v)
        if (!match) return bad()
        add(
          match[1] === 'domain'
            ? 'DOMAIN-SUFFIX'
            : match[1] === 'full'
              ? 'DOMAIN'
              : 'GEOSITE',
          match[2]
        )
      } else if (v === 'geoip:private')
        privateRanges.forEach((x) => add('IP-CIDR', x))
      else if (v.startsWith('geoip:')) add('GEOIP', v.slice(6))
      else add('IP-CIDR', v)
    }
  })
  return result
}
