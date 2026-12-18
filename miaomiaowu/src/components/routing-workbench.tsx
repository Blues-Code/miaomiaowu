import { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  Activity,
  AlertTriangle,
  AppWindow,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ArrowUpToLine,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  CornerDownLeft,
  Download,
  Globe,
  Globe2,
  Layers,
  ListOrdered,
  LockKeyhole,
  Network,
  Pause,
  Play,
  Plug,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  Route,
  Save,
  Search,
  Settings2,
  ShieldBan,
  ShieldCheck,
  Sparkles,
  Trash2,
  Unplug,
  Upload,
  UserRound,
  Wand2,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { kinds, actions, fromV4, type Rule } from './routing-import'
import {
  KIND_ORDER,
  canonicalRuleKey,
  countDuplicateStats,
  dedupeRules,
  detectSingleSmartRule,
  parseSmartBatchInput,
  parseYamlToRules,
  rulesToYaml,
  sortRulesByKind,
} from './routing-yaml'
import { WireGuardEditor } from './wireguard-editor'
import {
  MIHOMO_PRESETS,
  buildRuleHitMap,
  connectionToRule,
  formatBytesCompact,
  formatSpeedCompact,
  useLocalMihomo,
  type LiveConnection,
  type OutboundBucket,
} from './mihomo-live'
import s from './routing-workbench.module.css'

type Scope = 'personal' | 'global'
type SetData = Record<Scope, { revision: number; rules: Rule[] }>
type ActionFilter = 'all' | Rule['action'] | 'disabled' | 'shadow'
type ViewMode = 'canvas' | 'order' | 'yaml' | 'live'

const endpoint = '/api/user/routing'

const QUICK_PRESETS: Array<{ label: string; rule: Rule }> = [
  {
    label: '拦截 QUIC (UDP 443)',
    rule: { kind: 'UDP-PORT', value: '443', action: 'REJECT', enabled: true },
  },
  {
    label: '国内域名直连',
    rule: { kind: 'GEOSITE', value: 'cn', action: 'DIRECT', enabled: true },
  },
  {
    label: '国内 IP 直连',
    rule: { kind: 'GEOIP', value: 'CN', action: 'DIRECT', enabled: true },
  },
  {
    label: '局域网直连',
    rule: {
      kind: 'IP-CIDR',
      value: '192.168.0.0/16',
      action: 'DIRECT',
      enabled: true,
    },
  },
  {
    label: 'Google 走固定出口',
    rule: {
      kind: 'GEOSITE',
      value: 'google',
      action: 'SmartRealm',
      enabled: true,
    },
  },
]

function placeholderFor(kind: Rule['kind']) {
  switch (kind) {
    case 'GEOSITE':
      return 'cn / google / private / openai'
    case 'GEOIP':
      return 'CN / US'
    case 'PROCESS-PATH':
      return '/Applications/App.app/Contents/MacOS/App'
    case 'IP-CIDR':
      return '192.0.2.0/24 或 10.0.0.1/32'
    case 'DOMAIN':
      return 'office.example.com'
    case 'UDP-PORT':
      return '443'
    default:
      return 'example.com'
  }
}

function kindIcon(kind: Rule['kind']) {
  switch (kind) {
    case 'PROCESS-PATH':
      return <AppWindow size={14} />
    case 'IP-CIDR':
      return <Network size={14} />
    case 'UDP-PORT':
      return <ShieldBan size={14} />
    case 'GEOIP':
    case 'GEOSITE':
      return <Globe2 size={14} />
    default:
      return <Globe size={14} />
  }
}

function prettyTokenLabel(r: Rule): string {
  if (!r.value.trim()) return '(未填写目标)'
  if (r.kind === 'UDP-PORT') return 'UDP 443 · QUIC'
  if (r.kind === 'PROCESS-PATH') {
    const appMatch = /\/([^/]+)\.app\//i.exec(r.value)
    if (appMatch) return appMatch[1]
    const segs = r.value.split(/[/\\]/).filter(Boolean)
    return segs[segs.length - 1] || r.value
  }
  return r.value
}

function nextActionCycle(cur: Rule['action']): Rule['action'] {
  if (cur === 'DIRECT') return 'SmartRealm'
  if (cur === 'SmartRealm') return 'REJECT'
  return 'DIRECT'
}

function findShadowReason(
  r: Rule,
  index: number,
  scope: Scope,
  rules: Rule[],
  globalRules: Rule[]
): string | null {
  const value = r.value.trim().toLowerCase()
  if (!r.enabled || !value) return null

  const matches = (a: Rule) => {
    const v = a.value.trim().toLowerCase()
    return (
      a.enabled &&
      Boolean(v) &&
      ((a.kind === r.kind && v === value) ||
        (a.kind === 'DOMAIN-SUFFIX' &&
          (r.kind === 'DOMAIN' || r.kind === 'DOMAIN-SUFFIX') &&
          (value === v || value.endsWith('.' + v))))
    )
  }

  if (scope === 'personal') {
    const gIdx = globalRules.findIndex(matches)
    if (gIdx >= 0) {
      return `已被全局规则 #${String(gIdx + 1).padStart(2, '0')}（${actions[globalRules[gIdx].action]}）优先命中`
    }
  }
  const pIdx = rules.slice(0, index).findIndex(matches)
  if (pIdx >= 0) {
    return `已被上方第 #${String(pIdx + 1).padStart(2, '0')} 条（${actions[rules[pIdx].action]}）优先命中`
  }
  return null
}

export function RoutingWorkbench({
  username,
  admin,
}: {
  username: string
  admin: boolean
}) {
  const [scope, setScope] = useState<Scope>(() => {
    if (typeof window !== 'undefined') {
      const p = new URLSearchParams(window.location.search).get('scope')
      if (p === 'global') return 'global'
    }
    return 'personal'
  })
  const [fromSub] = useState<string>(() => {
    if (typeof window !== 'undefined') {
      return new URLSearchParams(window.location.search).get('from') || ''
    }
    return ''
  })
  const [viewMode, setViewMode] = useState<ViewMode>('canvas')
  const [draft, setDraft] = useState<Rule[] | null>(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [confirmGlobal, setConfirmGlobal] = useState(false)
  const [query, setQuery] = useState('')
  const [actionFilter, setActionFilter] = useState<ActionFilter>('all')
  const [kindFilter, setKindFilter] = useState<string>('all')
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [editingIdx, setEditingIdx] = useState<number | null>(null)
  const [omniText, setOmniText] = useState('')
  const [omniAction, setOmniAction] = useState<Rule['action']>('DIRECT')
  const [yamlText, setYamlText] = useState('')
  const [yamlDirty, setYamlDirty] = useState(false)
  const [copiedYaml, setCopiedYaml] = useState(false)
  const [radarCfgOpen, setRadarCfgOpen] = useState(false)
  const [liveBucketFilter, setLiveBucketFilter] = useState<'all' | OutboundBucket>('all')
  const [liveSort, setLiveSort] = useState<'traffic' | 'recent'>('traffic')
  const [liveSearch, setLiveSearch] = useState('')
  const fileInputRef = useRef<HTMLInputElement>(null)

  const mihomo = useLocalMihomo()

  const { data: overviewRate } = useQuery({
    queryKey: ['routing-server-rate', username, scope],
    queryFn: async () => {
      const [ovRes, filesRes] = await Promise.all([
        api.get<{
          clients?: Record<string, { rate?: [number, number] }>
        }>('/api/smartrealm/overview', { timeout: 6000 }),
        api
          .get<{ files?: Array<{ id: number; name: string }> }>(
            '/api/user/subscriptions',
            { timeout: 6000 }
          )
          .catch(() => ({ data: { files: [] } })),
      ])
      const clients = ovRes.data?.clients ?? {}
      const files = filesRes.data?.files ?? []
      if (scope === 'global' && admin) {
        let up = 0
        let down = 0
        for (const c of Object.values(clients)) {
          up += c.rate?.[0] ?? 0
          down += c.rate?.[1] ?? 0
        }
        return { up, down }
      }
      const match = files.find(
        (f) => f.name?.toLowerCase() === username.toLowerCase()
      )
      const target =
        (match && clients[String(match.id)]) ||
        Object.values(clients)[0]
      return {
        up: target?.rate?.[0] ?? 0,
        down: target?.rate?.[1] ?? 0,
      }
    },
    refetchInterval: 15_000,
    retry: false,
    staleTime: 10_000,
  })

  const { data, isError, refetch, isFetching } = useQuery({
    queryKey: ['routing', username],
    queryFn: async () => (await api.get<SetData>(endpoint)).data,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  })

  const editable = scope === 'personal' || admin
  const rules = draft ?? data?.[scope].rules ?? []
  const globalRules = data?.global.rules ?? []
  const dirty = draft !== null
  const isFiltered =
    query.trim() !== '' || actionFilter !== 'all' || kindFilter !== 'all'

  useEffect(() => {
    if (!yamlDirty) {
      setYamlText(rulesToYaml(rules, scope, username))
    }
  }, [rules, scope, username, yamlDirty])

  useEffect(() => {
    if (editingIdx !== null && editingIdx >= rules.length) {
      setEditingIdx(null)
    }
  }, [editingIdx, rules.length])

  const yamlParsed = useMemo(() => {
    if (viewMode !== 'yaml') return null
    return parseYamlToRules(yamlText)
  }, [viewMode, yamlText])

  const ruleHitMap = useMemo(
    () => (mihomo.connected ? buildRuleHitMap(mihomo.connections, rules) : new Map()),
    [mihomo.connected, mihomo.connections, rules]
  )

  const filteredLiveConns = useMemo(() => {
    const q = liveSearch.trim().toLowerCase()
    const list = mihomo.connections.filter((c) => {
      if (liveBucketFilter !== 'all' && c.outbound !== liveBucketFilter) {
        return false
      }
      if (!q) return true
      return (
        c.host.toLowerCase().includes(q) ||
        c.ip.toLowerCase().includes(q) ||
        c.processName.toLowerCase().includes(q) ||
        c.rule.toLowerCase().includes(q) ||
        c.rulePayload.toLowerCase().includes(q) ||
        c.exitNode.toLowerCase().includes(q)
      )
    })
    return list.sort((a, b) => {
      if (liveSort === 'recent') return b.startMs - a.startMs
      const speedDiff = b.upSpeed + b.downSpeed - (a.upSpeed + a.downSpeed)
      if (Math.abs(speedDiff) > 128) return speedDiff
      return b.upload + b.download - (a.upload + a.download)
    })
  }, [mihomo.connections, liveBucketFilter, liveSearch, liveSort])

  const addLiveConnectionRule = (
    conn: LiveConnection,
    action: Rule['action'],
    mode: 'target' | 'process' = 'target'
  ) => {
    if (!editable) {
      toast.error('当前作用域仅管理员可编辑')
      return
    }
    const nextRule = connectionToRule(conn, action, mode)
    if (!nextRule) {
      toast.error(
        mode === 'process'
          ? '该连接未上报完整进程路径'
          : '无法从该连接提取有效域名或 IPv4'
      )
      return
    }
    const merged = dedupeRules([nextRule, ...rules])
    if (merged.rules.length > 256) {
      toast.error('规则数量已达 256 条上限，请先精简')
      return
    }
    change(merged.rules)
    const label =
      mode === 'process'
        ? `进程 ${conn.processName || nextRule.value}`
        : `${nextRule.value}`
    toast.success(
      `已将「${label}」设为 ${actions[action]}（已自动去重，点底部保存生效）`
    )
  }

  const proxyFlowActive = mihomo.connected
    ? mihomo.buckets.SmartRealm.count > 0 ||
      mihomo.buckets.SmartRealm.upSpeed + mihomo.buckets.SmartRealm.downSpeed > 64
    : (overviewRate?.up ?? 0) + (overviewRate?.down ?? 0) > 64
  const directFlowActive =
    mihomo.connected &&
    (mihomo.buckets.DIRECT.count > 0 ||
      mihomo.buckets.DIRECT.upSpeed + mihomo.buckets.DIRECT.downSpeed > 64)
  const rejectFlowActive = mihomo.connected && mihomo.buckets.REJECT.count > 0

  const omniPreview = useMemo(() => {
    const t = omniText.trim()
    if (!t) return null
    const batch = parseSmartBatchInput(t, omniAction)
    if (batch.length > 1) {
      return { count: batch.length, kindLabel: `批量识别 ${batch.length} 条` }
    }
    const single = detectSingleSmartRule(t, omniAction)
    if (!single) return null
    return { count: 1, kindLabel: kinds[single.kind] }
  }, [omniText, omniAction])

  const discard = () =>
    (!dirty && !yamlDirty) || window.confirm('放弃当前未保存的路由修改？')

  function change(list: Rule[] | null) {
    setDraft(list)
    setError('')
    setConfirmGlobal(false)
    setSelected(new Set())
    setYamlDirty(false)
  }

  function patch(index: number, fields: Partial<Rule>) {
    change(rules.map((r, n) => (index === n ? { ...r, ...fields } : r)))
  }

  function move(from: number, to: number) {
    if (to < 0 || to >= rules.length || from === to) return
    const next = rules.slice()
    next.splice(to, 0, ...next.splice(from, 1))
    change(next)
    if (editingIdx === from) setEditingIdx(to)
  }

  function duplicate(index: number) {
    if (rules.length >= 256) {
      toast.error('最多支持 256 条规则')
      return
    }
    const next = rules.slice()
    next.splice(index + 1, 0, { ...rules[index] })
    change(next)
    setEditingIdx(index + 1)
    toast.success(`已复制第 #${String(index + 1).padStart(2, '0')} 条规则`)
  }

  function addRule(rule?: Rule, atTop = false) {
    if (rules.length >= 256) {
      toast.error('最多支持 256 条规则，请先精简')
      return
    }
    const item: Rule = rule ?? {
      kind: 'DOMAIN',
      value: '',
      enabled: true,
      action: 'DIRECT',
    }
    if (item.value.trim()) {
      const key = canonicalRuleKey(item)
      const existsIdx = rules.findIndex(
        (x) => x.value.trim() && canonicalRuleKey(x) === key
      )
      if (existsIdx >= 0) {
        toast.info(
          `该规则已存在于第 #${String(existsIdx + 1).padStart(2, '0')} 条，已自动防重`
        )
        setEditingIdx(existsIdx)
        return
      }
    }
    setCollapsed((prev) => {
      if (!prev.has(item.kind)) return prev
      const next = new Set(prev)
      next.delete(item.kind)
      return next
    })
    const nextList = atTop ? [item, ...rules] : [...rules, item]
    change(nextList)
    setEditingIdx(atTop ? 0 : nextList.length - 1)
    setActionFilter('all')
    setKindFilter('all')
    setQuery('')
    if (viewMode === 'yaml') setViewMode('canvas')
  }

  function handleOmniSubmit(e?: React.FormEvent) {
    e?.preventDefault()
    if (!editable || !omniText.trim()) return
    const incoming = parseSmartBatchInput(omniText, omniAction)
    if (!incoming.length) {
      toast.error('未识别到有效规则，请输入域名、IP/CIDR、应用路径或 geosite:cn')
      return
    }
    const merged = dedupeRules([...rules, ...incoming])
    if (merged.rules.length > 256) {
      toast.error('合并后超过 256 条上限，请先精简')
      return
    }
    const added = merged.rules.length - rules.length
    const rem = merged.removedExact + merged.removedShadow
    if (added === 0) {
      toast.info('输入的规则已全部存在，已自动去重')
      setOmniText('')
      return
    }
    change(merged.rules)
    setOmniText('')
    if (added === 1) {
      setEditingIdx(merged.rules.length - 1)
    }
    toast.success(
      `已智能加入 ${added} 条规则${rem ? `（自动去重 ${rem} 条）` : ''}`
    )
  }

  function handleDedupeNow() {
    const res = dedupeRules(rules)
    const removed = res.removedExact + res.removedShadow
    if (removed === 0) {
      toast.success('当前规则已无重复或同动作冗余项')
      return
    }
    change(res.rules)
    setEditingIdx(null)
    toast.success(
      `已自动去重 ${removed} 条（重复 ${res.removedExact} 条${res.removedShadow ? `，同动作冗余 ${res.removedShadow} 条` : ''}）`
    )
  }

  function handleSortByKind() {
    const sorted = sortRulesByKind(rules)
    const { rules: clean, removedExact, removedShadow } = dedupeRules(sorted)
    change(clean)
    setEditingIdx(null)
    const rem = removedExact + removedShadow
    toast.success(
      `已按匹配类型归拢排序${rem ? `并自动去重 ${rem} 条` : ''}（请核对优先级后保存）`
    )
  }

  function handleApplyYaml() {
    if (!editable) return
    const res = parseYamlToRules(yamlText)
    if (res.errors.length > 0) {
      toast.error(`YAML 存在 ${res.errors.length} 处语法错误，请修正后再应用`)
      return
    }
    change(res.rules)
    setYamlText(rulesToYaml(res.rules, scope, username))
    const removed = res.removedExact + res.removedShadow
    toast.success(
      `已应用 ${res.rules.length} 条规则到草稿${removed ? `（自动去重 ${removed} 条）` : ''}`
    )
  }

  async function handleCopyYaml() {
    const content =
      viewMode === 'yaml' ? yamlText : rulesToYaml(rules, scope, username)
    try {
      await navigator.clipboard.writeText(content)
      setCopiedYaml(true)
      toast.success('已复制完整 Mihomo rules YAML')
      setTimeout(() => setCopiedYaml(false), 1800)
    } catch {
      toast.error('复制失败')
    }
  }

  function exportYamlFile() {
    const content =
      viewMode === 'yaml' ? yamlText : rulesToYaml(rules, scope, username)
    const blob = new Blob([content], { type: 'text/yaml;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `smartrealm-routing-${scope}-${username}.yaml`
    a.click()
    URL.revokeObjectURL(url)
    toast.success(`已导出 ${rules.length} 条规则 YAML 文件`)
  }

  const annotated = useMemo(() => {
    const seenKeys = new Map<string, number>()
    return rules.map((rule, index) => {
      const key = rule.value.trim() ? canonicalRuleKey(rule) : ''
      const dupOf = key && seenKeys.has(key) ? seenKeys.get(key)! : null
      if (key && !seenKeys.has(key)) seenKeys.set(key, index)
      const shadow = findShadowReason(rule, index, scope, rules, globalRules)
      return {
        rule,
        index,
        dupOf,
        shadow,
      }
    })
  }, [rules, scope, globalRules])

  const dupStats = useMemo(() => countDuplicateStats(rules), [rules])

  const stats = useMemo(() => {
    let enabled = 0
    let smartrealm = 0
    let direct = 0
    let reject = 0
    let shadows = 0
    for (const item of annotated) {
      if (item.rule.enabled) enabled++
      if (item.rule.action === 'SmartRealm') smartrealm++
      else if (item.rule.action === 'DIRECT') direct++
      else if (item.rule.action === 'REJECT') reject++
      if (item.shadow || item.dupOf !== null) shadows++
    }
    return {
      total: rules.length,
      enabled,
      disabled: rules.length - enabled,
      smartrealm,
      direct,
      reject,
      shadows,
    }
  }, [annotated, rules.length])

  const visibleItems = useMemo(() => {
    const q = query.trim().toLowerCase()
    return annotated.filter(({ rule, index, shadow, dupOf }) => {
      if (actionFilter === 'disabled' && rule.enabled) return false
      if (actionFilter === 'shadow' && !shadow && dupOf === null) return false
      if (
        actionFilter !== 'all' &&
        actionFilter !== 'disabled' &&
        actionFilter !== 'shadow' &&
        rule.action !== actionFilter
      ) {
        return false
      }
      if (kindFilter !== 'all' && rule.kind !== kindFilter) return false
      if (!q) return true
      const num = String(index + 1).padStart(2, '0')
      return (
        rule.value.toLowerCase().includes(q) ||
        kinds[rule.kind].toLowerCase().includes(q) ||
        actions[rule.action].toLowerCase().includes(q) ||
        ('#' + num).includes(q) ||
        num === q
      )
    })
  }, [annotated, query, actionFilter, kindFilter])

  const swimlanes = useMemo(() => {
    const buckets = new Map<Rule['kind'], typeof visibleItems>()
    for (const item of visibleItems) {
      const list = buckets.get(item.rule.kind) ?? []
      list.push(item)
      buckets.set(item.rule.kind, list)
    }
    return KIND_ORDER.filter((k) => buckets.has(k)).map((k) => {
      const items = buckets.get(k)!
      return {
        kind: k,
        label: kinds[k],
        items,
        proxyCount: items.filter((x) => x.rule.action === 'SmartRealm').length,
        directCount: items.filter((x) => x.rule.action === 'DIRECT').length,
        rejectCount: items.filter((x) => x.rule.action === 'REJECT').length,
      }
    })
  }, [visibleItems])

  function toggleGroupCollapse(kind: string) {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(kind)) next.delete(kind)
      else next.add(kind)
      return next
    })
  }

  function toggleSelect(index: number) {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })
  }

  function toggleSelectAllVisible() {
    const visibleIndices = visibleItems.map((x) => x.index)
    const allChecked =
      visibleIndices.length > 0 && visibleIndices.every((i) => selected.has(i))
    if (allChecked) {
      setSelected(new Set())
    } else {
      setSelected(new Set(visibleIndices))
    }
  }

  function bulkUpdate(fn: (r: Rule) => Rule | null) {
    const next: Rule[] = []
    rules.forEach((r, idx) => {
      if (!selected.has(idx)) {
        next.push(r)
        return
      }
      const res = fn(r)
      if (res !== null) next.push(res)
    })
    change(next)
  }

  async function save() {
    if (!data || saving || !editable) return
    let payloadRules = rules
    if (yamlDirty) {
      const parsed = parseYamlToRules(yamlText)
      if (parsed.errors.length > 0) {
        toast.error(
          `YAML 存在 ${parsed.errors.length} 处语法错误，请修正后再保存`
        )
        return
      }
      payloadRules = parsed.rules
    }
    if (!dirty && !yamlDirty) return
    if (scope === 'global' && !confirmGlobal) {
      setConfirmGlobal(true)
      return
    }
    const { rules: cleanRules, removedExact, removedShadow } =
      dedupeRules(payloadRules)
    const autoRemoved = removedExact + removedShadow

    setSaving(true)
    try {
      const { data: current } = await api.put<SetData>(endpoint, {
        scope,
        revision: data[scope].revision,
        rules: cleanRules,
      })
      change(null)
      setEditingIdx(null)
      await refetch()
      toast.success(
        `已保存 ${current[scope].rules.filter((r) => r.enabled).length} 条启用规则${autoRemoved ? `（自动去重 ${autoRemoved} 条）` : ''}，请在客户端更新原订阅生效`
      )
    } catch (e) {
      setConfirmGlobal(false)
      setError(
        (e as { response?: { data?: { error?: string } } }).response?.data
          ?.error || '保存失败，请检查规则格式后重试'
      )
    } finally {
      setSaving(false)
    }
  }

  const allVisibleSelected =
    visibleItems.length > 0 && visibleItems.every((x) => selected.has(x.index))

  // Proportional SVG flow stroke widths
  const safeTotal = Math.max(stats.total, 1)
  const wProxy = Math.max(2.2, Math.min(7, 2 + (stats.smartrealm / safeTotal) * 6))
  const wDirect = Math.max(2.2, Math.min(7, 2 + (stats.direct / safeTotal) * 6))
  const wReject = Math.max(2, Math.min(6, 1.8 + (stats.reject / safeTotal) * 5))

  const renderOrderRow = ({
    rule: r,
    index: i,
    shadow,
    dupOf,
  }: (typeof annotated)[number]) => (
    <div
      key={i}
      className={s.ruleRow}
      data-action={r.action}
      data-enabled={r.enabled ? 'true' : 'false'}
      data-selected={selected.has(i) ? 'true' : 'false'}
      data-shadow={shadow || dupOf !== null ? 'true' : 'false'}
    >
      <div className={s.ruleMain}>
        <div className={s.rowLead}>
          {editable && (
            <input
              type='checkbox'
              className={s.rowCheck}
              checked={selected.has(i)}
              onChange={() => toggleSelect(i)}
              aria-label={`选择第 ${i + 1} 条规则`}
            />
          )}
          <span className={s.rowIndex} title={`全局匹配优先级第 ${i + 1} 位`}>
            #{String(i + 1).padStart(2, '0')}
          </span>
          <Switch
            className={s.solidSwitch}
            aria-label={`启用第 ${i + 1} 条`}
            checked={r.enabled}
            disabled={!editable || saving || isFetching}
            onCheckedChange={(enabled) => patch(i, { enabled })}
          />
        </div>

        {editable ? (
          <Select
            value={r.kind}
            disabled={saving || isFetching}
            onValueChange={(kind) =>
              patch(
                i,
                kind === 'UDP-PORT'
                  ? { kind: 'UDP-PORT', value: '443', action: 'REJECT' }
                  : {
                      kind: kind as Rule['kind'],
                      value: r.kind === 'UDP-PORT' ? '' : r.value,
                    }
              )
            }
          >
            <SelectTrigger
              className={s.cellSelect}
              size='sm'
              aria-label='匹配类型'
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(kinds).map(([v, l]) => (
                <SelectItem key={v} value={v}>
                  {l}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <span className={s.readonlyChip}>{kinds[r.kind]}</span>
        )}

        <Input
          aria-label='匹配内容'
          title={r.value}
          readOnly={!editable || r.kind === 'UDP-PORT'}
          disabled={saving || isFetching}
          className={s.valueInput}
          value={r.value}
          placeholder={placeholderFor(r.kind)}
          onChange={(e) => patch(i, { value: e.target.value })}
        />

        {editable ? (
          <Select
            value={r.action}
            disabled={saving || isFetching}
            onValueChange={(action) =>
              patch(i, { action: action as Rule['action'] })
            }
          >
            <SelectTrigger
              className={s.actionSelect}
              data-action={r.action}
              size='sm'
              aria-label='出站方式'
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent align='end'>
              {Object.entries(
                r.kind === 'UDP-PORT' ? { REJECT: '拦截' } : actions
              ).map(([v, l]) => (
                <SelectItem key={v} value={v}>
                  {l}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <span className={s.actionBadge} data-action={r.action}>
            {actions[r.action]}
          </span>
        )}

        {editable ? (
          <div className={s.rowOps}>
            <button
              type='button'
              className={s.iconBtn}
              title='置顶（最高优先级）'
              aria-label='置顶'
              disabled={i === 0 || saving}
              onClick={() => move(i, 0)}
            >
              <ArrowUpToLine size={14} />
            </button>
            <button
              type='button'
              className={s.iconBtn}
              title='上移一位'
              aria-label='上移'
              disabled={i === 0 || saving}
              onClick={() => move(i, i - 1)}
            >
              <ArrowUp size={14} />
            </button>
            <button
              type='button'
              className={s.iconBtn}
              title='下移一位'
              aria-label='下移'
              disabled={i === rules.length - 1 || saving}
              onClick={() => move(i, i + 1)}
            >
              <ArrowDown size={14} />
            </button>
            <button
              type='button'
              className={s.iconBtn}
              title='复制此条规则'
              aria-label='复制'
              disabled={rules.length >= 256 || saving}
              onClick={() => duplicate(i)}
            >
              <Copy size={13.5} />
            </button>
            <button
              type='button'
              className={`${s.iconBtn} ${s.iconBtnDanger}`}
              title='删除此条规则'
              aria-label='删除'
              disabled={saving}
              onClick={() => change(rules.filter((_, n) => n !== i))}
            >
              <Trash2 size={14} />
            </button>
          </div>
        ) : (
          <span className={s.readonlyHint}>只读</span>
        )}
      </div>

      {(dupOf !== null || shadow) && (
        <div className={s.shadowBanner}>
          <AlertTriangle size={14} />
          <span>
            {dupOf !== null
              ? `与第 #${String(dupOf + 1).padStart(2, '0')} 条完全重复（保存时将自动去重）。`
              : `${shadow}，当前顺序下此条不会生效。`}
          </span>
          {editable && (
            <div className={s.shadowActions}>
              {dupOf === null && (
                <button type='button' onClick={() => move(i, 0)}>
                  移到最前
                </button>
              )}
              <button
                type='button'
                onClick={() => change(rules.filter((_, n) => n !== i))}
              >
                立即移除
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )

  return (
    <div className={s.page}>
      {/* Top Hero Deck */}
      <header className={s.deck}>
        <div className={s.deckMain}>
          <div className={s.deckTitleRow}>
            <span className={s.deckIcon}>
              <Route size={19} />
            </span>
            <div>
              <h1>路由策略画布</h1>
              <p>
                告别繁琐表单 · 点击胶囊色点瞬切流向 · 支持批量粘贴智能识别、YAML 源码直编与全链路自动去重
              </p>
              {scope === 'global' && fromSub && (
                <p style={{ color: 'var(--primary)', marginTop: 4, fontWeight: 500 }}>
                  正从「{fromSub}」拓扑下钻查看全站全局规则 · 成员个人规则按各自账号严格隔离，此处新增的全局规则将对全部订阅生效
                </p>
              )}
            </div>
          </div>

          <div className={s.scopeSegment} role='tablist' aria-label='规则作用域'>
            {(['personal', 'global'] as const).map((k) => {
              const count = (scope === k ? rules : data?.[k].rules)?.length ?? 0
              return (
                <button
                  key={k}
                  type='button'
                  role='tab'
                  aria-selected={scope === k}
                  disabled={saving}
                  className={s.scopeBtn}
                  data-active={scope === k ? 'true' : 'false'}
                  onClick={() => {
                    if (k !== scope && discard()) {
                      change(null)
                      setEditingIdx(null)
                      setScope(k)
                      setActionFilter('all')
                      setKindFilter('all')
                      setQuery('')
                    }
                  }}
                >
                  {k === 'personal' ? (
                    <UserRound size={15} />
                  ) : (
                    <Globe2 size={15} />
                  )}
                  <span>
                    {k === 'personal' ? `个人规则 (${username})` : '全局规则'}
                  </span>
                  <em>{count}</em>
                  {k === 'global' && !admin && <LockKeyhole size={13} />}
                </button>
              )
            })}
          </div>
        </div>

        <div className={s.deckActions}>
          {scope === 'personal' && (
            <>
              <Button
                variant='outline'
                size='sm'
                disabled={saving || !data || isFetching}
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload size={14} />
                导入 v2rayN
              </Button>
              <input
                ref={fileInputRef}
                type='file'
                hidden
                aria-label='导入路由文件'
                accept='.json'
                onChange={async (e) => {
                  const f = e.target.files?.[0]
                  e.target.value = ''
                  if (!f) return
                  try {
                    if (f.size > 131072) throw Error('文件不能超过 128 KiB')
                    const list = fromV4(await f.text())
                    const merged = dedupeRules([...rules, ...list])
                    if (merged.rules.length > 256)
                      throw Error('去重合并后仍超过 256 条，请先精简')
                    const added = merged.rules.length - rules.length
                    const rem = merged.removedExact + merged.removedShadow
                    change(merged.rules)
                    toast.success(
                      `已导入 ${added} 条新规则${rem ? `（自动去重 ${rem} 条）` : ''}，核对后保存`
                    )
                  } catch (err) {
                    toast.error(
                      err instanceof SyntaxError
                        ? '请选择正确的 JSON 文件'
                        : String(err)
                    )
                  }
                }}
              />
              <WireGuardEditor />
            </>
          )}
          <Button
            variant='outline'
            size='sm'
            disabled={!rules.length}
            onClick={exportYamlFile}
          >
            <Download size={14} />
            导出 YAML
          </Button>
        </div>
      </header>

      {/* Visual SVG Traffic Flow Pipeline (Replaces Traditional 4 KPI Cards!) */}
      <section className={s.flowPipelineWrap} aria-label='流量分流管线'>
        <div className={s.flowPipeline}>
        <button
          type='button'
          className={s.flowSource}
          data-active={actionFilter === 'all' ? 'true' : 'false'}
          onClick={() => {
            setActionFilter('all')
            if (viewMode === 'yaml') setViewMode('canvas')
          }}
        >
          <span
            className={s.flowPulse}
            data-live={mihomo.connected || proxyFlowActive ? 'true' : 'false'}
          />
          <div className={s.flowSourceMeta}>
            <small>入站分流引擎</small>
            <strong>
              {stats.total} <span>/ 256 条策略</span>
            </strong>
            <em>
              {stats.enabled} 生效 · 版本 r{data?.[scope].revision ?? 0}
              {dupStats.total > 0 ? ` · ${dupStats.total} 重复` : ' · 零冲突'}
            </em>
            {mihomo.connected ? (
              <div className={s.flowLiveTag} data-tone='live'>
                <span>{mihomo.connections.length} 实时连接</span>
                <span>
                  ↑ {formatSpeedCompact(mihomo.totals.upSpeed)} · ↓{' '}
                  {formatSpeedCompact(mihomo.totals.downSpeed)}
                </span>
              </div>
            ) : (overviewRate?.up ?? 0) + (overviewRate?.down ?? 0) > 64 ? (
              <div className={s.flowLiveTag} data-tone='server'>
                <span>出口实时</span>
                <span>
                  ↑ {formatSpeedCompact(overviewRate?.up ?? 0)} · ↓{' '}
                  {formatSpeedCompact(overviewRate?.down ?? 0)}
                </span>
              </div>
            ) : null}
          </div>
        </button>

        {/* Smooth SVG Bezier Flow Curves */}
        <svg
          className={s.flowSvg}
          viewBox='0 0 220 156'
          preserveAspectRatio='none'
          aria-hidden='true'
        >
          {/* Proxy Blue Curve */}
          <path
            d='M 0 78 C 85 78, 120 26, 220 26'
            fill='none'
            stroke='#2563eb'
            strokeWidth={wProxy}
            strokeOpacity={
              actionFilter === 'all' || actionFilter === 'SmartRealm' ? 0.78 : 0.16
            }
            className={s.flowCurve}
          />
          {proxyFlowActive && (
            <path
              d='M 0 78 C 85 78, 120 26, 220 26'
              fill='none'
              stroke='#60a5fa'
              strokeWidth={Math.max(2, wProxy)}
              className={s.flowStream}
            />
          )}
          {/* Direct Emerald Curve */}
          <path
            d='M 0 78 C 85 78, 120 78, 220 78'
            fill='none'
            stroke='#10b981'
            strokeWidth={wDirect}
            strokeOpacity={
              actionFilter === 'all' || actionFilter === 'DIRECT' ? 0.85 : 0.16
            }
            className={s.flowCurve}
          />
          {directFlowActive && (
            <path
              d='M 0 78 C 85 78, 120 78, 220 78'
              fill='none'
              stroke='#34d399'
              strokeWidth={Math.max(2, wDirect)}
              className={s.flowStream}
            />
          )}
          {/* Reject Rose Curve */}
          <path
            d='M 0 78 C 85 78, 120 130, 220 130'
            fill='none'
            stroke='#ef4444'
            strokeWidth={wReject}
            strokeOpacity={
              actionFilter === 'all' || actionFilter === 'REJECT' ? 0.78 : 0.16
            }
            className={s.flowCurve}
          />
          {rejectFlowActive && (
            <path
              d='M 0 78 C 85 78, 120 130, 220 130'
              fill='none'
              stroke='#f87171'
              strokeWidth={Math.max(2, wReject)}
              className={s.flowStream}
            />
          )}
        </svg>

        {/* 3 Interactive Destination Sinks */}
        <div className={s.flowSinks}>
          <button
            type='button'
            className={s.sinkNode}
            data-tone='proxy'
            data-active={actionFilter === 'SmartRealm' ? 'true' : 'false'}
            onClick={() => {
              if (viewMode === 'live') {
                setLiveBucketFilter((v) =>
                  v === 'SmartRealm' ? 'all' : 'SmartRealm'
                )
                return
              }
              setActionFilter((v) =>
                v === 'SmartRealm' ? 'all' : 'SmartRealm'
              )
              if (viewMode === 'yaml') setViewMode('canvas')
            }}
          >
            <i className={s.sinkDotProxy} />
            <div className={s.sinkText}>
              <strong>SmartRealm 固定出口</strong>
              <span>自动择优线路 + 兜底所有未匹配流量</span>
            </div>
            <div className={s.sinkRight}>
              {mihomo.connected ? (
                <span className={s.sinkLivePill} data-tone='proxy'>
                  {mihomo.buckets.SmartRealm.count} 连接 · ↓{' '}
                  {formatSpeedCompact(mihomo.buckets.SmartRealm.downSpeed)}
                </span>
              ) : overviewRate && (overviewRate.up > 64 || overviewRate.down > 64) ? (
                <span className={s.sinkLivePill} data-tone='proxy'>
                  ↑ {formatSpeedCompact(overviewRate.up)} · ↓{' '}
                  {formatSpeedCompact(overviewRate.down)}
                </span>
              ) : null}
              <b className={s.sinkCount}>{stats.smartrealm}</b>
            </div>
          </button>

          <button
            type='button'
            className={s.sinkNode}
            data-tone='direct'
            data-active={actionFilter === 'DIRECT' ? 'true' : 'false'}
            onClick={() => {
              if (viewMode === 'live') {
                setLiveBucketFilter((v) => (v === 'DIRECT' ? 'all' : 'DIRECT'))
                return
              }
              setActionFilter((v) => (v === 'DIRECT' ? 'all' : 'DIRECT'))
              if (viewMode === 'yaml') setViewMode('canvas')
            }}
          >
            <i className={s.sinkDotDirect} />
            <div className={s.sinkText}>
              <strong>本地直连 · DIRECT</strong>
              <span>国内 / 内网 / 指定客户端应用直接放行</span>
            </div>
            <div className={s.sinkRight}>
              {mihomo.connected && (
                <span className={s.sinkLivePill} data-tone='direct'>
                  {mihomo.buckets.DIRECT.count} 连接 · ↓{' '}
                  {formatSpeedCompact(mihomo.buckets.DIRECT.downSpeed)}
                </span>
              )}
              <b className={s.sinkCount}>{stats.direct}</b>
            </div>
          </button>

          <button
            type='button'
            className={s.sinkNode}
            data-tone={
              stats.shadows > 0 || dupStats.total > 0 ? 'warn' : 'reject'
            }
            data-active={
              actionFilter === 'REJECT' || actionFilter === 'shadow'
                ? 'true'
                : 'false'
            }
            onClick={() => {
              if (viewMode === 'live') {
                setLiveBucketFilter((v) => (v === 'REJECT' ? 'all' : 'REJECT'))
                return
              }
              const target: ActionFilter =
                stats.shadows > 0 || dupStats.total > 0 ? 'shadow' : 'REJECT'
              setActionFilter((v) => (v === target ? 'all' : target))
              if (viewMode === 'yaml') setViewMode('canvas')
            }}
          >
            <i
              className={
                stats.shadows > 0 || dupStats.total > 0
                  ? s.sinkDotWarn
                  : s.sinkDotReject
              }
            />
            <div className={s.sinkText}>
              <strong>阻断拦截 · REJECT</strong>
              <span>
                {dupStats.total > 0
                  ? `检测到 ${dupStats.total} 条重复/冗余，点此聚焦`
                  : 'QUIC / UDP 443 与指定阻断目标'}
              </span>
            </div>
            <div className={s.sinkRight}>
              {mihomo.connected && (
                <span className={s.sinkLivePill} data-tone='reject'>
                  {mihomo.buckets.REJECT.count} 拦截
                </span>
              )}
              <b className={s.sinkCount}>{stats.reject}</b>
            </div>
          </button>
        </div>
        </div>

        {/* Compact Local Mihomo Telemetry Strip (Zero Server Upload) */}
        <div className={s.radarStrip} data-connected={mihomo.connected ? 'true' : 'false'}>
          <div className={s.radarStripMain}>
            <span
              className={s.radarDot}
              data-state={
                mihomo.connected
                  ? mihomo.paused
                    ? 'paused'
                    : 'live'
                  : 'idle'
              }
            />
            <Radio size={14} className={s.radarIcon} />
            <strong>
              {mihomo.connected
                ? `本机 Mihomo 实时直连中 · ${mihomo.connections.length} 条活跃连接`
                : '本机实时请求雷达'}
            </strong>
            <span className={s.radarPrivacyNote}>
              {mihomo.connected
                ? `命中 ${ruleHitMap.size} 条画布规则 · 域名仅在浏览器 ↔ 本机 127.0.0.1 流转，零上传服务器`
                : '直连本机 Mihomo 控制口，在画布点亮规则实时命中并一键将请求转为规则（隐私零上传）'}
            </span>
          </div>

          <div className={s.radarStripActions}>
            {mihomo.connected ? (
              <>
                {viewMode !== 'live' && (
                  <button
                    type='button'
                    className={s.radarPrimaryBtn}
                    onClick={() => setViewMode('live')}
                  >
                    <Activity size={13} />
                    查看实时请求 ({mihomo.connections.length})
                  </button>
                )}
                <button
                  type='button'
                  className={s.radarGhostBtn}
                  onClick={() => mihomo.setPaused((v) => !v)}
                >
                  {mihomo.paused ? <Play size={12.5} /> : <Pause size={12.5} />}
                  {mihomo.paused ? '继续' : '暂停'}
                </button>
                <button
                  type='button'
                  className={s.radarGhostBtn}
                  onClick={() => setRadarCfgOpen((v) => !v)}
                >
                  <Settings2 size={12.5} />
                  端口
                </button>
                <button
                  type='button'
                  className={s.radarGhostBtn}
                  onClick={mihomo.disconnect}
                >
                  <Unplug size={12.5} />
                  断开
                </button>
              </>
            ) : (
              <button
                type='button'
                className={s.radarPrimaryBtn}
                disabled={mihomo.connecting}
                onClick={() => {
                  void mihomo.connect(undefined, true).then((ok) => {
                    if (ok) {
                      setRadarCfgOpen(false)
                      setViewMode('live')
                      toast.success('已自动识别并直连本机 Mihomo 实时请求雷达')
                    } else {
                      setRadarCfgOpen(true)
                    }
                  })
                }}
              >
                <Plug size={13} />
                {mihomo.connecting ? '连接中…' : '连接本机 Mihomo'}
              </button>
            )}
          </div>
        </div>

        {/* Inline Local Mihomo Connector Form */}
        {radarCfgOpen && (
          <form
            className={s.radarConfigDrawer}
            onSubmit={(e) => {
              e.preventDefault()
              void mihomo.connect().then((ok) => {
                if (ok) {
                  setRadarCfgOpen(false)
                  setViewMode('live')
                  toast.success('已直连本机 Mihomo 实时请求雷达')
                }
              })
            }}
          >
            <div className={s.radarPresetRow}>
              <span>常用本机端口：</span>
              {MIHOMO_PRESETS.map((p) => (
                <button
                  key={p.url}
                  type='button'
                  className={s.radarPresetChip}
                  data-active={mihomo.config.url === p.url ? 'true' : 'false'}
                  onClick={() =>
                    mihomo.setConfig((c) => ({ ...c, url: p.url }))
                  }
                >
                  {p.label}
                </button>
              ))}
            </div>
            <div className={s.radarFormRow}>
              <input
                value={mihomo.config.url}
                onChange={(e) =>
                  mihomo.setConfig((c) => ({ ...c, url: e.target.value }))
                }
                placeholder='http://127.0.0.1:10814'
                aria-label='本机 Mihomo 控制地址'
              />
              <input
                type='password'
                value={mihomo.config.secret}
                onChange={(e) =>
                  mihomo.setConfig((c) => ({ ...c, secret: e.target.value }))
                }
                placeholder='Secret（若未设置可留空，仅存本机浏览器）'
                aria-label='本机 Mihomo Secret'
                autoComplete='off'
              />
              <Button type='submit' size='sm' disabled={mihomo.connecting}>
                {mihomo.connecting ? '连接中…' : '立即连接'}
              </Button>
              <Button
                type='button'
                variant='outline'
                size='sm'
                onClick={() => setRadarCfgOpen(false)}
              >
                收起
              </Button>
            </div>
            {mihomo.error && (
              <p className={s.radarError} role='alert'>
                <AlertTriangle size={13} />
                {mihomo.error}
              </p>
            )}
          </form>
        )}
      </section>

      {/* Main Workbench Canvas */}
      <section className={s.workbench}>
        {/* Top Toolbar: 3-Way View Switcher + Search / YAML Actions */}
        <div className={s.toolbar}>
          <div className={s.viewSwitch} role='tablist' aria-label='视图模式'>
            <button
              type='button'
              role='tab'
              aria-selected={viewMode === 'canvas'}
              data-active={viewMode === 'canvas' ? 'true' : 'false'}
              onClick={() => setViewMode('canvas')}
            >
              <Layers size={14} />
              流式画布
            </button>
            <button
              type='button'
              role='tab'
              aria-selected={viewMode === 'order'}
              data-active={viewMode === 'order' ? 'true' : 'false'}
              onClick={() => setViewMode('order')}
            >
              <ListOrdered size={14} />
              执行时序
            </button>
            <button
              type='button'
              role='tab'
              aria-selected={viewMode === 'yaml'}
              data-active={viewMode === 'yaml' ? 'true' : 'false'}
              onClick={() => setViewMode('yaml')}
            >
              <Code2 size={14} />
              YAML 源码
            </button>
            <button
              type='button'
              role='tab'
              aria-selected={viewMode === 'live'}
              data-active={viewMode === 'live' ? 'true' : 'false'}
              onClick={() => setViewMode('live')}
            >
              <Activity size={14} />
              实时请求
              {mihomo.connected && (
                <em className={s.viewLiveCount}>{mihomo.connections.length}</em>
              )}
            </button>
          </div>

          {viewMode === 'live' ? (
            <div className={s.liveToolbar}>
              <div className={s.searchBox}>
                <Search size={15} className={s.searchIcon} />
                <input
                  value={liveSearch}
                  onChange={(e) => setLiveSearch(e.target.value)}
                  placeholder='筛选实时请求：域名、IP、进程名（Cursor/DBeaver）、命中规则…'
                  aria-label='筛选实时请求'
                />
                {liveSearch && (
                  <button
                    type='button'
                    className={s.clearBtn}
                    onClick={() => setLiveSearch('')}
                    aria-label='清空筛选'
                  >
                    <X size={14} />
                  </button>
                )}
              </div>
              <div className={s.liveFilterPills}>
                {(
                  [
                    ['all', `全部 ${mihomo.connections.length}`],
                    ['SmartRealm', `固定出口 ${mihomo.buckets.SmartRealm.count}`],
                    ['DIRECT', `直连 ${mihomo.buckets.DIRECT.count}`],
                    ['REJECT', `拦截 ${mihomo.buckets.REJECT.count}`],
                  ] as const
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type='button'
                    className={s.utilityPill}
                    data-highlight={liveBucketFilter === k ? 'true' : 'false'}
                    onClick={() => setLiveBucketFilter(k)}
                  >
                    {label}
                  </button>
                ))}
                <button
                  type='button'
                  className={s.utilityPill}
                  onClick={() =>
                    setLiveSort((v) => (v === 'traffic' ? 'recent' : 'traffic'))
                  }
                >
                  {liveSort === 'traffic' ? '按流量 ↓' : '按最新 ↓'}
                </button>
                {mihomo.connected && (
                  <button
                    type='button'
                    className={s.utilityPill}
                    onClick={() => void mihomo.refreshNow()}
                    title='立即刷新一次连接快照'
                  >
                    <RefreshCw size={12} />
                    刷新
                  </button>
                )}
              </div>
            </div>
          ) : viewMode !== 'yaml' ? (
            <>
              <div className={s.searchBox}>
                <Search size={15} className={s.searchIcon} />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder='快速定位规则（如 google、DBeaver、10.0、#05）…'
                  aria-label='搜索路由规则'
                />
                {query && (
                  <button
                    type='button'
                    className={s.clearBtn}
                    onClick={() => setQuery('')}
                    aria-label='清空搜索'
                  >
                    <X size={14} />
                  </button>
                )}
              </div>

              <div className={s.toolbarUtilities}>
                {isFiltered && (
                  <button
                    type='button'
                    className={s.utilityPill}
                    onClick={() => {
                      setQuery('')
                      setActionFilter('all')
                      setKindFilter('all')
                    }}
                  >
                    <X size={12} />
                    清空筛选 ({visibleItems.length}/{stats.total})
                  </button>
                )}
                {editable && (
                  <>
                    <button
                      type='button'
                      className={s.utilityPill}
                      data-highlight={dupStats.total > 0 ? 'true' : 'false'}
                      disabled={saving || !rules.length}
                      onClick={handleDedupeNow}
                      title='自动清除完全重复及同动作被遮蔽的冗余规则'
                    >
                      <Wand2 size={12} />
                      一键去重{dupStats.total > 0 ? ` (${dupStats.total})` : ''}
                    </button>
                    <button
                      type='button'
                      className={s.utilityPill}
                      disabled={saving || rules.length < 2}
                      onClick={handleSortByKind}
                      title='将同类型规则归拢排列并自动去重'
                    >
                      <Layers size={12} />
                      按类型归拢
                    </button>
                  </>
                )}
              </div>
            </>
          ) : (
            <div className={s.yamlTopActions}>
              <span className={s.yamlLiveStat}>
                已解析{' '}
                <strong>{yamlParsed?.rules.length ?? rules.length}</strong>{' '}
                条规则
                {(yamlParsed?.removedExact ?? 0) +
                  (yamlParsed?.removedShadow ?? 0) >
                  0 && (
                  <em className={s.yamlDedupeTag}>
                    将自动去重{' '}
                    {(yamlParsed?.removedExact ?? 0) +
                      (yamlParsed?.removedShadow ?? 0)}{' '}
                    条
                  </em>
                )}
                {yamlParsed && yamlParsed.errors.length > 0 && (
                  <em className={s.yamlErrTag}>
                    {yamlParsed.errors.length} 处语法错误
                  </em>
                )}
              </span>
              <div className={s.yamlBtns}>
                <Button variant='outline' size='sm' onClick={handleCopyYaml}>
                  {copiedYaml ? <Check size={14} /> : <Copy size={14} />}
                  {copiedYaml ? '已复制 YAML' : '复制 YAML'}
                </Button>
                {editable && (
                  <>
                    <Button
                      variant='outline'
                      size='sm'
                      onClick={() => {
                        const res = parseYamlToRules(yamlText)
                        if (res.errors.length > 0) {
                          toast.error('请先修正 YAML 语法错误')
                          return
                        }
                        const sorted = sortRulesByKind(res.rules)
                        setYamlText(rulesToYaml(sorted, scope, username))
                        setYamlDirty(true)
                        toast.success('已按匹配类型整理并自动去重')
                      }}
                    >
                      <Layers size={14} />
                      按类型整理
                    </Button>
                    {yamlDirty && (
                      <Button
                        variant='outline'
                        size='sm'
                        onClick={() => {
                          setYamlDirty(false)
                          setYamlText(rulesToYaml(rules, scope, username))
                        }}
                      >
                        <RotateCcw size={14} />
                        重置
                      </Button>
                    )}
                    <Button
                      size='sm'
                      disabled={
                        !yamlDirty ||
                        (yamlParsed ? yamlParsed.errors.length > 0 : false)
                      }
                      onClick={handleApplyYaml}
                    >
                      <Wand2 size={14} />
                      应用并去重
                    </Button>
                  </>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Smart Omnibar (Canvas & Order modes, editable only) */}
        {viewMode !== 'yaml' && viewMode !== 'live' && editable && (
          <form className={s.omnibar} onSubmit={handleOmniSubmit}>
            <div className={s.omniInputWrap}>
              <span className={s.omniKindTag} data-active={omniPreview ? 'true' : 'false'}>
                <Sparkles size={12} />
                {omniPreview ? omniPreview.kindLabel : '智能识别'}
              </span>
              <input
                value={omniText}
                onChange={(e) => setOmniText(e.target.value)}
                placeholder='直接输入或批量粘贴：openai.com、10.0.0.0/8、/Applications/...、geosite:cn、quic，回车自动识别类型并去重加入…'
                aria-label='智能规则录入条'
              />
            </div>

            <div className={s.omniDestPicker} role='group' aria-label='默认去向'>
              {(
                [
                  ['SmartRealm', '固定出口'],
                  ['DIRECT', '直连'],
                  ['REJECT', '拦截'],
                ] as Array<[Rule['action'], string]>
              ).map(([act, label]) => (
                <button
                  key={act}
                  type='button'
                  data-action={act}
                  data-active={omniAction === act ? 'true' : 'false'}
                  onClick={() => setOmniAction(act)}
                >
                  <i />
                  {label}
                </button>
              ))}
            </div>

            <button
              type='submit'
              className={s.omniSubmit}
              disabled={!omniText.trim() || saving}
            >
              <CornerDownLeft size={13} />
              加入画布
            </button>
          </form>
        )}

        {/* Quick Preset Chips */}
        {viewMode !== 'yaml' && viewMode !== 'live' && editable && (
          <div className={s.presetStrip}>
            <span className={s.presetLabel}>一键常用：</span>
            {QUICK_PRESETS.map((p) => (
              <button
                key={p.label}
                type='button'
                className={s.presetBtn}
                disabled={saving || isFetching || rules.length >= 256}
                onClick={() => addRule({ ...p.rule }, false)}
              >
                <Plus size={11} />
                {p.label}
              </button>
            ))}
            <span className={s.canvasHint}>
              {viewMode === 'canvas'
                ? '提示：点胶囊色点瞬切流向 · 点胶囊文字展开单条编辑'
                : '提示：按行序自上而下首次命中'}
            </span>
          </div>
        )}

        {/* Bulk Selection Bar (Order mode) */}
        {viewMode === 'order' && editable && selected.size > 0 && (
          <div className={s.bulkBar}>
            <strong>已选中 {selected.size} 条规则</strong>
            <div className={s.bulkActions}>
              <button
                type='button'
                onClick={() => bulkUpdate((r) => ({ ...r, enabled: true }))}
              >
                批量启用
              </button>
              <button
                type='button'
                onClick={() => bulkUpdate((r) => ({ ...r, enabled: false }))}
              >
                批量停用
              </button>
              <button
                type='button'
                onClick={() =>
                  bulkUpdate((r) =>
                    r.kind === 'UDP-PORT' ? r : { ...r, action: 'DIRECT' }
                  )
                }
              >
                设为直连
              </button>
              <button
                type='button'
                onClick={() =>
                  bulkUpdate((r) =>
                    r.kind === 'UDP-PORT' ? r : { ...r, action: 'SmartRealm' }
                  )
                }
              >
                设为固定出口
              </button>
              <button
                type='button'
                className={s.bulkDanger}
                onClick={() => bulkUpdate(() => null)}
              >
                批量删除
              </button>
              <button
                type='button'
                className={s.bulkGhost}
                onClick={() => setSelected(new Set())}
              >
                取消选择
              </button>
            </div>
          </div>
        )}

        {/* MAIN STAGE: Canvas Swimlanes OR Linear Order OR YAML Editor */}
        {isError ? (
          <div className={s.stateBox}>
            <p>读取路由策略失败，请检查网络连接。</p>
            <Button variant='outline' size='sm' onClick={() => refetch()}>
              重新加载
            </Button>
          </div>
        ) : !data ? (
          <div className={s.stateBox}>正在加载路由策略…</div>
        ) : viewMode === 'yaml' ? (
          <div className={s.yamlWorkbench}>
            <div className={s.yamlHelpRow}>
              <span>
                直接编辑标准 Mihomo <code>rules:</code> YAML（与最终下发订阅完全一致）；以{' '}
                <code># - </code> 注释可临时停用，保存或应用时自动去重。
              </span>
              {!editable && <span className={s.readonlyHint}>只读预览</span>}
            </div>
            <textarea
              className={s.yamlTextarea}
              value={yamlText}
              readOnly={!editable}
              spellCheck={false}
              aria-label='路由规则 YAML 编辑器'
              onChange={(e) => {
                setYamlText(e.target.value)
                setYamlDirty(true)
              }}
            />
            {yamlParsed && yamlParsed.errors.length > 0 && (
              <div className={s.yamlErrorPanel} role='alert'>
                <strong>
                  <AlertTriangle size={14} />
                  检测到 {yamlParsed.errors.length} 处 YAML 规则格式错误：
                </strong>
                <ul>
                  {yamlParsed.errors.slice(0, 8).map((err, idx) => (
                    <li key={idx}>
                      <code>第 {err.line} 行</code> {err.reason}
                      {err.text ? ` — ${err.text}` : ''}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        ) : viewMode === 'live' ? (
          <div className={s.liveStage}>
            {!mihomo.connected ? (
              <div className={s.liveEmptyCard}>
                <div className={s.liveEmptyHead}>
                  <Radio size={20} />
                  <div>
                    <strong>直连本机 Mihomo，查看每一条实时请求的真实去向</strong>
                    <p>
                      浏览器直接访问本机 <code>127.0.0.1</code> 控制口（仅本机闭环，绝不上传域名到服务器）。连上后可实时看到每条连接命中的规则、来源进程，并一键转为画布策略。
                    </p>
                  </div>
                </div>
                <div className={s.radarPresetRow}>
                  <span>选择本机客户端端口：</span>
                  {MIHOMO_PRESETS.map((p) => (
                    <button
                      key={p.url}
                      type='button'
                      className={s.radarPresetChip}
                      data-active={mihomo.config.url === p.url ? 'true' : 'false'}
                      onClick={() =>
                        mihomo.setConfig((c) => ({ ...c, url: p.url }))
                      }
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
                <form
                  className={s.radarFormRow}
                  onSubmit={(e) => {
                    e.preventDefault()
                    void mihomo.connect().then((ok) => {
                      if (ok) toast.success('已连接本机 Mihomo 实时请求雷达')
                    })
                  }}
                >
                  <input
                    value={mihomo.config.url}
                    onChange={(e) =>
                      mihomo.setConfig((c) => ({ ...c, url: e.target.value }))
                    }
                    placeholder='http://127.0.0.1:9090'
                    aria-label='本机 Mihomo 控制地址'
                  />
                  <input
                    type='password'
                    value={mihomo.config.secret}
                    onChange={(e) =>
                      mihomo.setConfig((c) => ({ ...c, secret: e.target.value }))
                    }
                    placeholder='Secret（无密码可留空）'
                    aria-label='本机 Mihomo Secret'
                    autoComplete='off'
                  />
                  <Button type='submit' size='sm' disabled={mihomo.connecting}>
                    <Plug size={14} />
                    {mihomo.connecting ? '连接中…' : '连接并开启实时雷达'}
                  </Button>
                </form>
                {mihomo.error && (
                  <p className={s.radarError} role='alert'>
                    <AlertTriangle size={13} />
                    {mihomo.error}
                  </p>
                )}
              </div>
            ) : filteredLiveConns.length === 0 ? (
              <div className={s.stateBox}>
                <p>当前没有匹配的实时活跃连接。</p>
                {(liveSearch || liveBucketFilter !== 'all') && (
                  <Button
                    variant='outline'
                    size='sm'
                    onClick={() => {
                      setLiveSearch('')
                      setLiveBucketFilter('all')
                    }}
                  >
                    清空筛选
                  </Button>
                )}
              </div>
            ) : (
              <div className={s.liveTableWrap}>
                <div className={s.liveHeadRow}>
                  <span>实际出站</span>
                  <span>目标域名 / IP 与进程</span>
                  <span>当前命中规则</span>
                  <span>实时流量</span>
                  <span>一键加入画布</span>
                </div>
                <div className={s.liveRows}>
                  {filteredLiveConns.slice(0, 120).map((conn) => {
                    const targetLabel = conn.host || conn.ip || '未知目标'
                    const activeSpeed = conn.upSpeed + conn.downSpeed
                    return (
                      <div key={conn.id} className={s.liveRow}>
                        <div className={s.liveOutboundCol}>
                          <span
                            className={s.liveOutBadge}
                            data-action={conn.outbound}
                          >
                            <i />
                            {actions[conn.outbound]}
                          </span>
                          {conn.outbound === 'SmartRealm' && conn.exitNode && (
                            <small title={conn.chains.join(' → ')}>
                              {conn.exitNode}
                            </small>
                          )}
                        </div>

                        <div className={s.liveTargetCol}>
                          <div className={s.liveHostLine}>
                            <strong title={targetLabel}>
                              {targetLabel}
                              {conn.port ? `:${conn.port}` : ''}
                            </strong>
                            <code className={s.liveProto}>{conn.network}</code>
                          </div>
                          <div className={s.liveSubLine}>
                            {conn.processName && (
                              <button
                                type='button'
                                className={s.liveProcBtn}
                                title={
                                  conn.processPath
                                    ? `点击将进程「${conn.processPath}」设为直连规则`
                                    : conn.processName
                                }
                                disabled={!editable || !conn.processPath}
                                onClick={() =>
                                  addLiveConnectionRule(conn, 'DIRECT', 'process')
                                }
                              >
                                <AppWindow size={11} />
                                {conn.processName}
                                {editable && conn.processPath && <em>+直连</em>}
                              </button>
                            )}
                            {conn.host && conn.ip && (
                              <span className={s.liveIpDim}>{conn.ip}</span>
                            )}
                          </div>
                        </div>

                        <div className={s.liveRuleCol}>
                          <code>{conn.rule}</code>
                          {conn.rulePayload && (
                            <span title={conn.rulePayload}>{conn.rulePayload}</span>
                          )}
                        </div>

                        <div className={s.liveTrafficCol}>
                          <strong>
                            ↓ {formatBytesCompact(conn.download)} · ↑{' '}
                            {formatBytesCompact(conn.upload)}
                          </strong>
                          {activeSpeed >= 64 ? (
                            <span className={s.liveSpeedActive}>
                              {formatSpeedCompact(activeSpeed)}
                            </span>
                          ) : (
                            <span className={s.liveSpeedIdle}>保持连接</span>
                          )}
                        </div>

                        <div className={s.liveQuickCol}>
                          <button
                            type='button'
                            className={s.liveActBtn}
                            data-action='SmartRealm'
                            disabled={!editable || conn.outbound === 'SmartRealm'}
                            title='加入画布并走 SmartRealm 固定出口'
                            onClick={() =>
                              addLiveConnectionRule(conn, 'SmartRealm', 'target')
                            }
                          >
                            走出口
                          </button>
                          <button
                            type='button'
                            className={s.liveActBtn}
                            data-action='DIRECT'
                            disabled={!editable || conn.outbound === 'DIRECT'}
                            title='加入画布并本地直连'
                            onClick={() =>
                              addLiveConnectionRule(conn, 'DIRECT', 'target')
                            }
                          >
                            直连
                          </button>
                          <button
                            type='button'
                            className={s.liveActBtn}
                            data-action='REJECT'
                            disabled={!editable || conn.outbound === 'REJECT'}
                            title='加入画布并阻断拦截'
                            onClick={() =>
                              addLiveConnectionRule(conn, 'REJECT', 'target')
                            }
                          >
                            拦截
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}
          </div>
        ) : visibleItems.length === 0 ? (
          <div className={s.stateBox}>
            <p>
              {isFiltered
                ? '没有符合当前筛选条件的规则'
                : scope === 'personal'
                  ? '暂无个人规则，在上方输入任意域名或网段即可一键生成。'
                  : '暂无全局规则。'}
            </p>
            {isFiltered && (
              <Button
                variant='outline'
                size='sm'
                onClick={() => {
                  setQuery('')
                  setActionFilter('all')
                  setKindFilter('all')
                }}
              >
                清空筛选条件
              </Button>
            )}
          </div>
        ) : viewMode === 'canvas' ? (
          <div className={s.canvasStage}>
            {swimlanes.map((lane) => {
              const isCollapsed = collapsed.has(lane.kind)
              const editingInLane =
                editingIdx !== null
                  ? lane.items.find((x) => x.index === editingIdx)
                  : undefined
              const laneTotal = Math.max(lane.items.length, 1)
              return (
                <div key={lane.kind} className={s.swimlane}>
                  {/* Left Type Rail */}
                  <div className={s.laneRail}>
                    <button
                      type='button'
                      className={s.laneRailBtn}
                      onClick={() => toggleGroupCollapse(lane.kind)}
                      aria-expanded={!isCollapsed}
                    >
                      <span className={s.laneChevron}>
                        {isCollapsed ? (
                          <ChevronRight size={14} />
                        ) : (
                          <ChevronDown size={14} />
                        )}
                      </span>
                      <span className={s.laneIcon}>{kindIcon(lane.kind)}</span>
                      <div className={s.laneTitles}>
                        <strong>{lane.label}</strong>
                        <code>{lane.kind}</code>
                      </div>
                      <em className={s.laneTotal}>{lane.items.length}</em>
                    </button>

                    {/* Proportional 3-color action split bar */}
                    <div
                      className={s.laneRatioBar}
                      title={`固定出口 ${lane.proxyCount} · 直连 ${lane.directCount} · 拦截 ${lane.rejectCount}`}
                    >
                      {lane.proxyCount > 0 && (
                        <span
                          className={s.ratioProxy}
                          style={{
                            width: `${(lane.proxyCount / laneTotal) * 100}%`,
                          }}
                        />
                      )}
                      {lane.directCount > 0 && (
                        <span
                          className={s.ratioDirect}
                          style={{
                            width: `${(lane.directCount / laneTotal) * 100}%`,
                          }}
                        />
                      )}
                      {lane.rejectCount > 0 && (
                        <span
                          className={s.ratioReject}
                          style={{
                            width: `${(lane.rejectCount / laneTotal) * 100}%`,
                          }}
                        />
                      )}
                    </div>

                    <div className={s.laneFootMeta}>
                      {lane.proxyCount > 0 && (
                        <span className={s.miniCountProxy}>
                          出 {lane.proxyCount}
                        </span>
                      )}
                      {lane.directCount > 0 && (
                        <span className={s.miniCountDirect}>
                          直 {lane.directCount}
                        </span>
                      )}
                      {lane.rejectCount > 0 && (
                        <span className={s.miniCountReject}>
                          拦 {lane.rejectCount}
                        </span>
                      )}
                      {editable && (
                        <button
                          type='button'
                          className={s.lanePlusBtn}
                          title={`添加一条 ${lane.label}`}
                          disabled={saving || rules.length >= 256}
                          onClick={() =>
                            addRule(
                              lane.kind === 'UDP-PORT'
                                ? {
                                    kind: 'UDP-PORT',
                                    value: '443',
                                    action: 'REJECT',
                                    enabled: true,
                                  }
                                : {
                                    kind: lane.kind,
                                    value: '',
                                    action: omniAction,
                                    enabled: true,
                                  },
                              false
                            )
                          }
                        >
                          <Plus size={12} />
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Right Fluid Token Cloud + On-Demand Inline Inspector */}
                  <div className={s.laneBody}>
                    {isCollapsed ? (
                      <div className={s.laneCollapsedHint}>
                        已折叠 {lane.items.length} 条 {lane.label} 规则（点击左侧展开）
                      </div>
                    ) : (
                      <>
                        <div className={s.tokenCloud}>
                          {lane.items.map(({ rule: r, index: idx, shadow, dupOf }) => {
                            const isInspecting = editingIdx === idx
                            const hasIssue = Boolean(shadow || dupOf !== null)
                            const hit = ruleHitMap.get(canonicalRuleKey(r))
                            return (
                              <div
                                key={idx}
                                className={s.tokenPill}
                                data-action={r.action}
                                data-enabled={r.enabled ? 'true' : 'false'}
                                data-inspecting={isInspecting ? 'true' : 'false'}
                                data-issue={hasIssue ? 'true' : 'false'}
                                data-hit={hit ? 'true' : 'false'}
                                title={`#${String(idx + 1).padStart(2, '0')} [${kinds[r.kind]}] ${r.value || '(空)'} → ${actions[r.action]}${hit ? ` · 当前实时命中 ${hit.hits} 条连接 (${formatBytesCompact(hit.bytes)}${hit.hosts.length ? `: ${hit.hosts.join(', ')}` : ''})` : ''}${shadow ? ` ⚠ ${shadow}` : ''}`}
                              >
                                <button
                                  type='button'
                                  className={s.tokenDotBtn}
                                  disabled={!editable || r.kind === 'UDP-PORT'}
                                  title={
                                    editable && r.kind !== 'UDP-PORT'
                                      ? `当前：${actions[r.action]}（点击瞬切流向）`
                                      : actions[r.action]
                                  }
                                  aria-label={`切换第 ${idx + 1} 条出站策略`}
                                  onClick={() => {
                                    if (!editable || r.kind === 'UDP-PORT') return
                                    const nextAct = nextActionCycle(r.action)
                                    patch(idx, { action: nextAct })
                                  }}
                                >
                                  <i />
                                </button>

                                <button
                                  type='button'
                                  className={s.tokenLabelBtn}
                                  onClick={() =>
                                    setEditingIdx((cur) =>
                                      cur === idx ? null : idx
                                    )
                                  }
                                >
                                  <span className={s.tokenNum}>
                                    #{String(idx + 1).padStart(2, '0')}
                                  </span>
                                  <span className={s.tokenVal}>
                                    {prettyTokenLabel(r)}
                                  </span>
                                  {hit && (
                                    <span className={s.tokenHitBadge}>
                                      <i />
                                      {hit.hits}
                                    </span>
                                  )}
                                  {hasIssue && (
                                    <AlertTriangle
                                      size={12}
                                      className={s.tokenWarnIcon}
                                    />
                                  )}
                                </button>

                                {editable && (
                                  <button
                                    type='button'
                                    className={s.tokenDelBtn}
                                    title='移除此条'
                                    aria-label={`删除第 ${idx + 1} 条`}
                                    onClick={() => {
                                      if (editingIdx === idx) setEditingIdx(null)
                                      change(rules.filter((_, n) => n !== idx))
                                    }}
                                  >
                                    <X size={11.5} />
                                  </button>
                                )}
                              </div>
                            )
                          })}
                        </div>

                        {/* On-Demand Micro-Inspector for the SINGLE clicked Token */}
                        {editingInLane && (
                          <div className={s.microInspector}>
                            <div className={s.inspectorHead}>
                              <span>
                                正在检视规则{' '}
                                <strong>
                                  #{String(editingInLane.index + 1).padStart(2, '0')}
                                </strong>
                                {editingInLane.rule.kind === 'PROCESS-PATH' &&
                                  ' · 完整进程路径'}
                              </span>
                              <button
                                type='button'
                                className={s.inspectorClose}
                                onClick={() => setEditingIdx(null)}
                              >
                                完成 <X size={13} />
                              </button>
                            </div>
                            {renderOrderRow(editingInLane)}
                          </div>
                        )}
                      </>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        ) : (
          <>
            <div className={s.listHead}>
              <div className={s.colCheck}>
                {editable && (
                  <button
                    type='button'
                    className={s.checkAllBtn}
                    onClick={toggleSelectAllVisible}
                    title={
                      allVisibleSelected ? '取消全选当前列表' : '全选当前列表'
                    }
                    aria-label='全选当前列表'
                  >
                    <CheckSquare
                      size={15}
                      className={allVisibleSelected ? s.checkActive : ''}
                    />
                  </button>
                )}
                <span>序 / 启停</span>
              </div>
              <span>匹配类型</span>
              <span>匹配目标（域名 / IP / 进程路径 / 规则库）</span>
              <span>出站策略</span>
              <span className={s.colOpsHead}>排序与操作</span>
            </div>
            <div className={s.ruleList}>{visibleItems.map(renderOrderRow)}</div>
          </>
        )}

        {/* Default Fallback Flow Footer */}
        <div className={s.fallbackStrip}>
          <div className={s.fallbackFlow}>
            <ShieldCheck size={16} />
            <span>兜底策略：未匹配流量</span>
            <ArrowRight size={13} />
            <span>SmartRealm 自动择优</span>
            <ArrowRight size={13} />
            <strong>固定出口 IP</strong>
          </div>
          <span className={s.fallbackNote}>
            每个胶囊的 #序号 即为真实匹配优先级 · 保存与导入全程自动去重
          </span>
        </div>
      </section>

      {/* Error / Global Confirm Banner */}
      {error && (
        <div role='alert' className={s.alertBanner} data-tone='danger'>
          <AlertTriangle size={15} />
          <span>{error}</span>
          <button
            type='button'
            onClick={() => {
              if (discard()) {
                change(null)
                refetch()
              }
            }}
          >
            重新加载
          </button>
        </div>
      )}

      {confirmGlobal && (
        <div role='alert' className={s.alertBanner} data-tone='warn'>
          <AlertTriangle size={15} />
          <span>
            发布全局规则后，所有 SmartRealm 用户下次更新订阅都会生效。请再次点击「确认发布」完成保存。
          </span>
        </div>
      )}

      {/* Floating Solid Save Dock */}
      {editable && (
        <div
          className={s.saveDock}
          data-dirty={dirty || yamlDirty ? 'true' : 'false'}
        >
          <div className={s.saveDockInfo}>
            <i
              className={dirty || yamlDirty ? s.dockDotDirty : s.dockDotClean}
            />
            {dirty || yamlDirty ? (
              <span>
                有未保存修改 · 当前共 <strong>{stats.enabled}</strong> /{' '}
                {stats.total} 条规则启用
                {dupStats.total > 0
                  ? ` · 保存时自动去重 ${dupStats.total} 条`
                  : ''}
              </span>
            ) : (
              <span>
                已与服务器同步 · 版本 r{data?.[scope].revision ?? 0} · 共{' '}
                <strong>{stats.enabled}</strong> 条规则生效中 · 自动去重已开启
              </span>
            )}
          </div>
          <div className={s.saveDockBtns}>
            {(dirty || yamlDirty) && (
              <Button
                variant='outline'
                size='sm'
                disabled={saving}
                onClick={() => {
                  change(null)
                  setEditingIdx(null)
                }}
              >
                <RotateCcw size={14} />
                撤销修改
              </Button>
            )}
            <Button
              size='sm'
              disabled={(!dirty && !yamlDirty) || saving || isFetching}
              onClick={save}
            >
              <Save size={14} />
              {saving
                ? '保存中…'
                : confirmGlobal
                  ? '确认发布全局规则'
                  : scope === 'global'
                    ? '发布全局规则'
                    : '保存个人规则'}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
