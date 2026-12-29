export type SubscribeFile = {
  id: number
  name: string
  description: string
  type: 'create' | 'import' | 'upload'
  filename: string
  auto_sync_custom_rules: boolean
  selected_custom_rule_ids: number[]
  selected_override_script_ids: number[]
  template_filename: string
  selected_tags: string[]
  selected_node_ids?: number[]
  custom_short_code?: string
  raw_output: boolean
  traffic_limit?: number | null
  stats_server_ids: string
  expire_at?: string | null
  created_at: string
  updated_at: string
  latest_version?: number
}

export const TYPE_COLORS = {
  create: 'bg-blue-500/10 text-blue-700 dark:text-blue-400',
  import: 'bg-green-500/10 text-green-700 dark:text-green-400',
  upload: 'bg-purple-500/10 text-purple-700 dark:text-purple-400',
}

export const TYPE_LABELS = {
  create: '创建',
  import: '导入',
  upload: '上传',
}

// PUT /api/admin/subscribe-files/:id 的请求体。
// 与编辑表单 state（metadataForm）形状不同：日期已转成 ISO 字符串、流量上限已转成数字。
// 字段与后端 internal/handler/subscribe_files.go 的 subscribeFileRequest 对应；
// 后端按字段是否出现做部分更新，因此除 name/description 外都是可选的——
// 列表里的快捷操作（续期、改流量、改统计服务器、改短链等）只携带自己关心的字段。
export type SubscribeFileUpdatePayload = {
  name: string
  description: string
  filename?: string
  template_filename?: string | null
  selected_tags?: string[]
  selected_node_ids?: number[]
  auto_sync_custom_rules?: boolean
  selected_custom_rule_ids?: number[]
  selected_override_script_ids?: number[]
  custom_short_code?: string
  expire_at?: string | null
  raw_output?: boolean
  traffic_limit?: number | null
  stats_server_ids?: string
}

export type ExternalSubscription = {
  id: number
  name: string
  url: string
  user_agent: string
  node_count: number
  last_sync_at: string | null
  upload: number
  download: number
  total: number
  expire: string | null
  traffic_mode: 'download' | 'upload' | 'both' | 'none'
  auto_update: boolean
  update_interval_minutes: number
  skip_cert_verify?: boolean
  name_prefix?: string
  created_at: string
  updated_at: string
}

export type ProxyProviderConfig = {
  id: number
  external_subscription_id: number
  name: string
  type: string
  interval: number
  proxy: string
  size_limit: number
  header: string
  health_check_enabled: boolean
  health_check_url: string
  health_check_interval: number
  health_check_timeout: number
  health_check_lazy: boolean
  health_check_expected_status: number
  filter: string
  exclude_filter: string
  exclude_type: string
  override: string
  process_mode: 'client' | 'mmw'
  created_at: string
  updated_at: string
}

// 代理协议类型列表
export const PROXY_TYPES = [
  'vmess',
  'vless',
  'trojan',
  'ss',
  'ssr',
  'socks5',
  'http',
  'hysteria',
  'hysteria2',
  'tuic',
  'wireguard',
  'anytls',
]

// 地域分裂配置（用于 Pro 批量创建）
// countryCode 用于 GeoIP 匹配（仅 MMW 模式生效）
export const REGION_CONFIGS = [
  {
    name: '香港节点',
    emoji: '🇭🇰',
    filter: '🇭🇰|港|HK|hk|Hong Kong|HongKong|hongkong',
    countryCode: 'HK',
  },
  {
    name: '美国节点',
    emoji: '🇺🇸',
    filter:
      '🇺🇸|美|波特兰|达拉斯|俄勒冈|凤凰城|费利蒙|硅谷|拉斯维加斯|洛杉矶|圣何塞|圣克拉拉|西雅图|芝加哥|US|United States|UnitedStates',
    countryCode: 'US',
  },
  {
    name: '日本节点',
    emoji: '🇯🇵',
    filter: '🇯🇵|日本|川日|东京|大阪|泉日|埼玉|沪日|深日|JP|Japan',
    countryCode: 'JP',
  },
  {
    name: '新加坡节点',
    emoji: '🇸🇬',
    filter: '🇸🇬|新加坡|坡|狮城|SG|Singapore',
    countryCode: 'SG',
  },
  {
    name: '台湾节点',
    emoji: '🇹🇼',
    filter: '🇹🇼|台|新北|彰化|TW|Taiwan',
    countryCode: 'TW',
  },
  {
    name: '韩国节点',
    emoji: '🇰🇷',
    filter: '🇰🇷|韩|KR|Korea|KOR|首尔',
    countryCode: 'KR',
  },
  {
    name: '加拿大节点',
    emoji: '🇨🇦',
    filter: '🇨🇦|加拿大|CA|Canada',
    countryCode: 'CA',
  },
  {
    name: '英国节点',
    emoji: '🇬🇧',
    filter: '🇬🇧|英|UK|伦敦|英格兰|GB|United Kingdom',
    countryCode: 'GB',
  },
  {
    name: '法国节点',
    emoji: '🇫🇷',
    filter: '🇫🇷|法|FR|France|巴黎',
    countryCode: 'FR',
  },
  {
    name: '德国节点',
    emoji: '🇩🇪',
    filter: '🇩🇪|德|DE|Germany|法兰克福',
    countryCode: 'DE',
  },
  {
    name: '荷兰节点',
    emoji: '🇳🇱',
    filter: '🇳🇱|荷|NL|Netherlands|阿姆斯特丹',
    countryCode: 'NL',
  },
  {
    name: '土耳其节点',
    emoji: '🇹🇷',
    filter: '🇹🇷|土耳其|TR|Turkey|伊斯坦布尔',
    countryCode: 'TR',
  },
  {
    name: '其他地区',
    emoji: '🌍',
    filter: '',
    excludeFilter:
      '🇭🇰|🇺🇸|🇯🇵|🇸🇬|🇹🇼|🇰🇷|🇨🇦|🇬🇧|🇫🇷|🇩🇪|🇳🇱|🇹🇷|港|HK|hk|Hong Kong|HongKong|hongkong|美|波特兰|达拉斯|俄勒冈|凤凰城|费利蒙|硅谷|拉斯维加斯|洛杉矶|圣何塞|圣克拉拉|西雅图|芝加哥|US|United States|UnitedStates|日本|川日|东京|大阪|泉日|埼玉|沪日|深日|JP|Japan|新加坡|坡|狮城|SG|Singapore|台|新北|彰化|TW|Taiwan|韩|KR|Korea|KOR|首尔|加拿大|CA|Canada|英|UK|伦敦|英格兰|GB|United Kingdom|法|FR|France|巴黎|德|DE|Germany|法兰克福|荷|NL|Netherlands|阿姆斯特丹|土耳其|TR|Turkey|伊斯坦布尔',
    countryCode: '',
  },
]

// 协议分裂配置（用于 Pro 批量创建）
export const PROTOCOL_CONFIGS = [
  {
    name: 'anytls',
    excludeType:
      'wireguard|vmess|vless|trojan|ss|socks5|http|ssr|hysteria|tuic|hysteria2',
  },
  {
    name: 'wireguard',
    excludeType:
      'anytls|vmess|vless|trojan|ss|socks5|http|ssr|hysteria|tuic|hysteria2',
  },
  {
    name: 'vmess',
    excludeType:
      'anytls|wireguard|vless|trojan|ss|socks5|http|ssr|hysteria|tuic|hysteria2',
  },
  {
    name: 'vless',
    excludeType:
      'anytls|wireguard|vmess|trojan|ss|socks5|http|ssr|hysteria|tuic|hysteria2',
  },
  {
    name: 'trojan',
    excludeType:
      'anytls|wireguard|vmess|vless|ss|socks5|http|ssr|hysteria|tuic|hysteria2',
  },
  {
    name: 'ss',
    excludeType:
      'anytls|wireguard|vmess|vless|trojan|socks5|http|ssr|hysteria|tuic|hysteria2',
  },
  {
    name: 'socks5',
    excludeType:
      'anytls|wireguard|vmess|vless|trojan|ss|http|ssr|hysteria|tuic|hysteria2',
  },
  {
    name: 'http',
    excludeType:
      'anytls|wireguard|vmess|vless|trojan|ss|socks5|ssr|hysteria|tuic|hysteria2',
  },
  {
    name: 'ssr',
    excludeType:
      'anytls|wireguard|vmess|vless|trojan|ss|socks5|http|hysteria|tuic|hysteria2',
  },
  {
    name: 'hysteria',
    excludeType:
      'anytls|wireguard|vmess|vless|trojan|ss|socks5|http|ssr|tuic|hysteria2',
  },
  {
    name: 'tuic',
    excludeType:
      'anytls|wireguard|vmess|vless|trojan|ss|socks5|http|ssr|hysteria|hysteria2',
  },
  {
    name: 'hysteria2',
    excludeType:
      'anytls|wireguard|vmess|vless|trojan|ss|socks5|http|ssr|hysteria|tuic',
  },
]

// IP 版本选项
export const IP_VERSION_OPTIONS = [
  { value: '', label: '默认' },
  { value: 'dual', label: 'dual (双栈)' },
  { value: 'ipv4', label: 'ipv4' },
  { value: 'ipv6', label: 'ipv6' },
  { value: 'ipv4-prefer', label: 'ipv4-prefer' },
  { value: 'ipv6-prefer', label: 'ipv6-prefer' },
]

// Override 表单类型
export type OverrideForm = {
  tfo: boolean
  mptcp: boolean
  udp: boolean
  udp_over_tcp: boolean
  skip_cert_verify: boolean
  dialer_proxy: string
  interface_name: string
  routing_mark: string
  ip_version: '' | 'dual' | 'ipv4' | 'ipv6' | 'ipv4-prefer' | 'ipv6-prefer'
  additional_prefix: string
  additional_suffix: string
}

// 默认 Override 表单值
export const defaultOverrideForm: OverrideForm = {
  tfo: false,
  mptcp: false,
  udp: true,
  udp_over_tcp: false,
  skip_cert_verify: false,
  dialer_proxy: '',
  interface_name: '',
  routing_mark: '',
  ip_version: '',
  additional_prefix: '',
  additional_suffix: '',
}

// Override 表单转 JSON (保存时)
export function overrideFormToJSON(form: OverrideForm): string {
  const obj: Record<string, any> = {}

  // 只添加非默认值的字段
  if (form.tfo) obj['tfo'] = true
  if (form.mptcp) obj['mptcp'] = true
  if (!form.udp) obj['udp'] = false // 默认 true，只有 false 时添加
  if (form.udp_over_tcp) obj['udp-over-tcp'] = true
  if (form.skip_cert_verify) obj['skip-cert-verify'] = true
  if (form.dialer_proxy) obj['dialer-proxy'] = form.dialer_proxy
  if (form.interface_name) obj['interface-name'] = form.interface_name
  if (form.routing_mark) obj['routing-mark'] = parseInt(form.routing_mark)
  if (form.ip_version) obj['ip-version'] = form.ip_version
  if (form.additional_prefix) obj['additional-prefix'] = form.additional_prefix
  if (form.additional_suffix) obj['additional-suffix'] = form.additional_suffix

  return Object.keys(obj).length > 0 ? JSON.stringify(obj) : ''
}

// JSON 转 Override 表单 (编辑时)
export function jsonToOverrideForm(json: string): OverrideForm {
  if (!json) return { ...defaultOverrideForm }

  try {
    const obj = JSON.parse(json)
    return {
      tfo: obj['tfo'] ?? false,
      mptcp: obj['mptcp'] ?? false,
      udp: obj['udp'] ?? true,
      udp_over_tcp: obj['udp-over-tcp'] ?? false,
      skip_cert_verify: obj['skip-cert-verify'] ?? false,
      dialer_proxy: obj['dialer-proxy'] ?? '',
      interface_name: obj['interface-name'] ?? '',
      routing_mark: obj['routing-mark']?.toString() ?? '',
      ip_version: obj['ip-version'] ?? '',
      additional_prefix: obj['additional-prefix'] ?? '',
      additional_suffix: obj['additional-suffix'] ?? '',
    }
  } catch {
    return { ...defaultOverrideForm }
  }
}

// 格式化流量为GB（用于外部订阅显示）
export function formatTrafficGB(bytes: number): string {
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}
