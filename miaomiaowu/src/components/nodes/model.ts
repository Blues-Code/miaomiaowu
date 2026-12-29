import { load as parseYAML } from 'js-yaml'
import { toast } from 'sonner'
import { type ProxyNode, type ClashProxy } from '@/lib/proxy-types'

export const CLASH_DRAFT_KEY_PREFIX = 'mmw_clash_config_draft_'

export type ParsedNode = {
  id: number
  raw_url: string
  node_name: string
  protocol: string
  parsed_config: string
  clash_config: string
  enabled: boolean
  tag: string
  tags: string[]
  original_server: string
  probe_server: string
  chain_proxy_node_id?: number | null
  relay_group_name?: string
  relay_group_node_ids?: number[]
  created_at: string
  updated_at: string
}

export type TempNode = {
  id: string
  rawUrl: string
  name: string
  parsed: ProxyNode | null
  clash: ClashProxy | null
  enabled: boolean
  originalServer?: string // 保存原始服务器地址，用于回退
  tag?: string
  isSaved?: boolean
  dbId?: number
  dbNode?: ParsedNode
}

// 列表展示用的节点：已保存节点与临时节点合并后的统一形状。
// isSaved/dbId 在合并时一定会赋值（临时节点 dbId 为 0），因此这里收紧为必填。
export type DisplayNode = TempNode & {
  isSaved: boolean
  dbId: number
}

export const PROTOCOL_COLORS: Record<string, string> = {
  vmess: 'bg-blue-500/10 text-blue-700 dark:text-blue-400',
  vless: 'bg-purple-500/10 text-purple-700 dark:text-purple-400',
  trojan: 'bg-red-500/10 text-red-700 dark:text-red-400',
  ss: 'bg-green-500/10 text-green-700 dark:text-green-400',
  socks5: 'bg-yellow-500/10 text-yellow-700 dark:text-yellow-400',
  hysteria: 'bg-pink-500/10 text-pink-700 dark:text-pink-400',
  hysteria2: 'bg-indigo-500/10 text-indigo-700 dark:text-indigo-400',
  tuic: 'bg-cyan-500/10 text-cyan-700 dark:text-cyan-400',
  anytls: 'bg-teal-500/10 text-teal-700 dark:text-teal-400',
  wireguard: 'bg-orange-500/10 text-orange-700 dark:text-orange-400',
  snell: 'bg-lime-500/10 text-lime-700 dark:text-lime-400',
}

export const PROTOCOLS = [
  'vmess',
  'vless',
  'trojan',
  'ss',
  'socks5',
  'hysteria',
  'hysteria2',
  'tuic',
  'anytls',
  'wireguard',
  'snell',
]

// 检查是否是IP地址（IPv4或IPv6）
export function isIpAddress(hostname: string): boolean {
  if (!hostname) return false

  // 去除IPv6地址的方括号（如 [2a03:4000:6:d221::1]）
  const cleanHostname = hostname.replace(/^\[|\]$/g, '')

  // IPv4正则
  const ipv4Regex = /^(\d{1,3}\.){3}\d{1,3}$/
  // IPv6正则（简化版，匹配标准IPv6格式）
  const ipv6Regex = /^([0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}$/

  return ipv4Regex.test(cleanHostname) || ipv6Regex.test(cleanHostname)
}

// 重新排序代理配置对象，确保 name, type, server, port 在最前面
export function reorderProxyConfig(config: ClashProxy): ClashProxy {
  if (!config || typeof config !== 'object') return config

  const ordered: any = {}
  const priorityKeys = ['name', 'type', 'server', 'port']

  // 先添加优先字段
  for (const key of priorityKeys) {
    if (key in config) {
      ordered[key] = config[key]
    }
  }

  // 再添加其他字段
  for (const [key, value] of Object.entries(config)) {
    if (!priorityKeys.includes(key)) {
      ordered[key] = value
    }
  }

  return ordered as ClashProxy
}

// 节点管理状态缓存key
export const STORAGE_KEY_PROTOCOL = 'mmw_nodes_selectedProtocol'

export const STORAGE_KEY_TAG = 'mmw_nodes_tagFilter'

export const STORAGE_KEY_SELECTED_IDS = 'mmw_nodes_selectedIds'

export const STORAGE_KEY_RENDER_MODE = 'mmw_nodes_renderMode'

export const STORAGE_KEY_PAGE_SIZE = 'mmw_nodes_pageSize'

export const NODE_PAGE_SIZE_OPTIONS = [20, 50, 100, 200] as const

export function getStoredNodePageSize(): number {
  try {
    const raw = Number(localStorage.getItem(STORAGE_KEY_PAGE_SIZE))
    if (
      NODE_PAGE_SIZE_OPTIONS.includes(
        raw as (typeof NODE_PAGE_SIZE_OPTIONS)[number]
      )
    ) {
      return raw
    }
  } catch {
    // ignore
  }
  return 50
}

// 从 localStorage 获取保存的筛选状态
export function getStoredFilterState() {
  try {
    return {
      protocol: localStorage.getItem(STORAGE_KEY_PROTOCOL) || 'all',
      tag: localStorage.getItem(STORAGE_KEY_TAG) || 'all',
    }
  } catch {
    return { protocol: 'all', tag: 'all' }
  }
}

// 从 localStorage 获取保存的选中节点 ID
export function getStoredSelectedIds(): Set<number> {
  try {
    const stored = localStorage.getItem(STORAGE_KEY_SELECTED_IDS)
    if (stored) {
      const ids = JSON.parse(stored) as number[]
      return new Set(ids)
    }
  } catch {
    // 缓存损坏或无痕模式禁用 localStorage 时,退回空选择
  }
  return new Set()
}

// 从 localStorage 获取保存的渲染模式，返回 null 表示没有缓存
export type RenderMode = 'virtual' | 'expanded'

export function getStoredRenderMode(): RenderMode | null {
  try {
    const stored = localStorage.getItem(STORAGE_KEY_RENDER_MODE)
    if (stored === 'virtual' || stored === 'expanded') {
      return stored
    }
  } catch {
    // 读取失败视为没有缓存
  }
  return null
}

// 未手动改过前缀时，用订阅名生成默认展示名前缀；用户清空后保持为空。
export function resolveNodeNamePrefix(
  touched: boolean,
  current: string,
  subscriptionName: string | undefined
): string {
  if (touched) return current || ''
  const name = (subscriptionName || '').trim()
  return name ? `〖${name}〗` : ''
}

export function applyNodeNamePrefix(prefix: string, name: string): string {
  if (!prefix || !String(prefix).trim()) return name
  if (typeof name === 'string' && name.startsWith(prefix)) return name
  return `${prefix}${name}`
}

// 改写序列化后的节点配置里的 name；解析失败时原样返回，避免把坏数据进一步写坏
export const updateConfigName = (config: string, name: string): string => {
  if (!config) return config
  try {
    const parsed = JSON.parse(config)
    if (parsed && typeof parsed === 'object') {
      parsed.name = name
    }
    return JSON.stringify(parsed)
  } catch {
    return config
  }
}

// 复制一份节点对象并替换 name，不修改原对象；null/非对象原样返回。
// 泛型保持入参类型（ProxyNode / ClashProxy / null），调用方无需再断言。
export const cloneProxyWithName = <T>(proxy: T, name: string): T => {
  if (!proxy || typeof proxy !== 'object') {
    return proxy
  }
  return {
    ...proxy,
    name,
  }
}

// 规范化 YAML 缩进：移除所有行的公共前导空格，并修复首行缩进不一致的问题
function normalizeIndentation(input: string): string {
  const lines = input.split('\n')

  // 找出所有非空行的最小缩进
  let minIndent = Infinity
  for (const line of lines) {
    if (line.trim() === '') continue // 跳过空行
    const match = line.match(/^(\s*)/)
    if (match) {
      minIndent = Math.min(minIndent, match[1].length)
    }
  }

  // 如果没有找到有效缩进，直接返回原内容
  if (minIndent === Infinity) {
    return input
  }

  // 移除每行的公共前导空格
  let normalized =
    minIndent > 0
      ? lines
          .map((line) => {
            if (line.trim() === '') return ''
            return line.slice(minIndent)
          })
          .join('\n')
      : input

  // 修复首行缩进不一致的问题：
  // 比如 "- name: xxx\n    type: vless" 第一行没缩进但后续行有4空格
  // 正确格式应该是 "- name: xxx\n  type: vless"（后续行2空格）
  const normalizedLines = normalized.split('\n')
  const firstLine = normalizedLines[0]?.trim() || ''

  // 检测是否以 "- " 开头（YAML 列表项）
  if (/^-\s+\w+:/.test(firstLine)) {
    // 找到第一个属性行（不以 - 开头的行，如 "    type: vless"）
    for (let i = 1; i < normalizedLines.length; i++) {
      const line = normalizedLines[i]
      if (line.trim() === '') continue
      // 检查是否是属性行（不以 - 开头，有 key: 格式）
      const attrMatch = line.match(/^(\s+)(\w+[-\w]*):/)
      if (attrMatch) {
        const actualIndent = attrMatch[1].length
        const expectedIndent = 2 // YAML 列表项属性的标准缩进
        if (actualIndent > expectedIndent) {
          // 缩进过多，需要减少
          const excess = actualIndent - expectedIndent
          normalized = normalizedLines
            .map((l, idx) => {
              if (idx === 0 || l.trim() === '') return l.trim() === '' ? '' : l
              // 减少多余的缩进
              const currentIndent = l.match(/^(\s*)/)?.[1].length || 0
              if (currentIndent >= excess) {
                return l.slice(excess)
              }
              return l
            })
            .join('\n')
        }
        break
      }
    }
  }

  return normalized
}

// 解析 YAML 格式的 proxies 配置
export function parseYAMLProxies(input: string): ClashProxy[] | null {
  // 首先规范化缩进，处理从 Clash 配置文件复制的带额外缩进的内容
  const normalized = normalizeIndentation(input)
  const trimmed = normalized.trim()

  // 检测是否是 YAML 格式
  const isYAMLFormat =
    trimmed.includes('proxies:') ||
    /^-\s+name:/m.test(trimmed) ||
    /^\s*-\s+name:/m.test(trimmed) ||
    /^\s*\{["']?name["']?:/m.test(trimmed) ||
    /^-\s*\{["']?name["']?:/m.test(trimmed)

  if (!isYAMLFormat) return null

  try {
    let yamlContent = trimmed

    // {name: xxx} 或 {"name": xxx}
    const isPureInlineFormat =
      /^\s*\{["']?name["']?:/.test(trimmed) && !trimmed.startsWith('proxies:')

    // - name: xxx 或 - {"name": xxx}
    const isListFormat = /^-\s/.test(trimmed) && !trimmed.includes('proxies:')

    if (isPureInlineFormat) {
      // 处理json内联格式
      const lines = trimmed
        .split('\n')
        .map((line) => {
          const l = line.trim()
          if (l && l.startsWith('{')) {
            return '  - ' + l
          }
          return ''
        })
        .filter(Boolean)
      yamlContent = 'proxies:\n' + lines.join('\n')
    } else if (isListFormat) {
      // - name: xxx
      yamlContent =
        'proxies:\n' +
        trimmed
          .split('\n')
          .map((l) => '  ' + l)
          .join('\n')
    }

    const parsed = parseYAML(yamlContent) as
      | { proxies?: ClashProxy[] }
      | ClashProxy[]

    let proxies: ClashProxy[] = []
    if (Array.isArray(parsed)) {
      proxies = parsed
    } else if (parsed && Array.isArray(parsed.proxies)) {
      proxies = parsed.proxies
    }

    if (proxies.length === 0 || !proxies[0]?.name) {
      return null
    }

    return proxies
  } catch (e) {
    const errorMsg = e instanceof Error ? e.message : String(e)
    toast.error(`YAML 解析失败: ${errorMsg}`)
    return null
  }
}
