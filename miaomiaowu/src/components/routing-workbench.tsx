import { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  AlertTriangle,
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
  Download,
  Globe2,
  Layers,
  ListOrdered,
  LockKeyhole,
  Plus,
  RotateCcw,
  Route,
  Save,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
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
  parseYamlToRules,
  rulesToYaml,
  sortRulesByKind,
} from './routing-yaml'
import { WireGuardEditor } from './wireguard-editor'
import s from './routing-workbench.module.css'

type Scope = 'personal' | 'global'
type SetData = Record<Scope, { revision: number; rules: Rule[] }>
type ActionFilter = 'all' | Rule['action'] | 'disabled' | 'shadow'
type ViewMode = 'grouped' | 'order' | 'yaml'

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
  const [scope, setScope] = useState<Scope>('personal')
  const [viewMode, setViewMode] = useState<ViewMode>('grouped')
  const [draft, setDraft] = useState<Rule[] | null>(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [confirmGlobal, setConfirmGlobal] = useState(false)
  const [query, setQuery] = useState('')
  const [actionFilter, setActionFilter] = useState<ActionFilter>('all')
  const [kindFilter, setKindFilter] = useState<string>('all')
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [yamlText, setYamlText] = useState('')
  const [yamlDirty, setYamlDirty] = useState(false)
  const [copiedYaml, setCopiedYaml] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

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

  // Keep YAML text synced whenever rules/scope change (unless user is mid-typing in YAML editor)
  useEffect(() => {
    if (!yamlDirty) {
      setYamlText(rulesToYaml(rules, scope, username))
    }
  }, [rules, scope, username, yamlDirty])

  const yamlParsed = useMemo(() => {
    if (viewMode !== 'yaml') return null
    return parseYamlToRules(yamlText)
  }, [viewMode, yamlText])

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
  }

  function duplicate(index: number) {
    if (rules.length >= 256) {
      toast.error('最多支持 256 条规则')
      return
    }
    const next = rules.slice()
    next.splice(index + 1, 0, { ...rules[index] })
    change(next)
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
        return
      }
    }
    // Expand the target group so user immediately sees the new row
    setCollapsed((prev) => {
      if (!prev.has(item.kind)) return prev
      const next = new Set(prev)
      next.delete(item.kind)
      return next
    })
    if (atTop) {
      change([item, ...rules])
    } else {
      change([...rules, item])
    }
    setActionFilter('all')
    setKindFilter('all')
    setQuery('')
    if (viewMode === 'yaml') setViewMode('grouped')
  }

  function handleDedupeNow() {
    const res = dedupeRules(rules)
    const removed = res.removedExact + res.removedShadow
    if (removed === 0) {
      toast.success('当前规则已无重复或同动作冗余项')
      return
    }
    change(res.rules)
    toast.success(
      `已自动去重 ${removed} 条（重复 ${res.removedExact} 条${res.removedShadow ? `，同动作冗余 ${res.removedShadow} 条` : ''}）`
    )
  }

  function handleSortByKind() {
    const sorted = sortRulesByKind(rules)
    const { rules: clean, removedExact, removedShadow } = dedupeRules(sorted)
    change(clean)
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
    const content = viewMode === 'yaml' ? yamlText : rulesToYaml(rules, scope, username)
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
    const content = viewMode === 'yaml' ? yamlText : rulesToYaml(rules, scope, username)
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

  const groupedSections = useMemo(() => {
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
    // If user edited YAML directly and clicked Save without clicking Apply first, parse & auto-dedupe cleanly!
    if (yamlDirty) {
      const parsed = parseYamlToRules(yamlText)
      if (parsed.errors.length > 0) {
        toast.error(`YAML 存在 ${parsed.errors.length} 处语法错误，请修正后再保存`)
        return
      }
      payloadRules = parsed.rules
    }
    if (!dirty && !yamlDirty) return
    if (scope === 'global' && !confirmGlobal) {
      setConfirmGlobal(true)
      return
    }
    // Always auto-dedupe before persisting to server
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

  const renderRuleRow = ({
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
              <h1>路由策略工作台</h1>
              <p>
                SmartRealm Mihomo 分流引擎 · 支持按类型分组、YAML 双向编辑与自动去重 · 未匹配走自动择优固定出口
              </p>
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
          {editable && (
            <Button
              size='sm'
              disabled={saving || isFetching || rules.length >= 256}
              onClick={() => addRule(undefined, true)}
            >
              <Plus size={15} />
              新增规则
            </Button>
          )}
        </div>
      </header>

      {/* KPI Strip */}
      <section className={s.kpiGrid}>
        <button
          type='button'
          className={s.kpiCard}
          data-active={actionFilter === 'all' ? 'true' : 'false'}
          onClick={() => {
            setActionFilter('all')
            if (viewMode === 'yaml') setViewMode('grouped')
          }}
        >
          <span className={s.kpiLabel}>全部规则</span>
          <strong className={s.kpiValue}>
            {stats.total} <small>/ 256</small>
          </strong>
          <span className={s.kpiSub}>
            已启用 {stats.enabled} · 已停用 {stats.disabled}
          </span>
        </button>

        <button
          type='button'
          className={s.kpiCard}
          data-tone='proxy'
          data-active={actionFilter === 'SmartRealm' ? 'true' : 'false'}
          onClick={() => {
            setActionFilter((v) => (v === 'SmartRealm' ? 'all' : 'SmartRealm'))
            if (viewMode === 'yaml') setViewMode('grouped')
          }}
        >
          <span className={s.kpiLabel}>
            <i className={s.dotProxy} />
            固定出口 (SmartRealm)
          </span>
          <strong className={s.kpiValue}>{stats.smartrealm}</strong>
          <span className={s.kpiSub}>经自动择优线路走固定出口 IP</span>
        </button>

        <button
          type='button'
          className={s.kpiCard}
          data-tone='direct'
          data-active={actionFilter === 'DIRECT' ? 'true' : 'false'}
          onClick={() => {
            setActionFilter((v) => (v === 'DIRECT' ? 'all' : 'DIRECT'))
            if (viewMode === 'yaml') setViewMode('grouped')
          }}
        >
          <span className={s.kpiLabel}>
            <i className={s.dotDirect} />
            直连放行 (DIRECT)
          </span>
          <strong className={s.kpiValue}>{stats.direct}</strong>
          <span className={s.kpiSub}>本地直连，不经过代理与固定出口</span>
        </button>

        <button
          type='button'
          className={s.kpiCard}
          data-tone={
            stats.shadows > 0 || dupStats.total > 0 ? 'warn' : 'reject'
          }
          data-active={
            actionFilter ===
            (stats.shadows > 0 || dupStats.total > 0 ? 'shadow' : 'REJECT')
              ? 'true'
              : 'false'
          }
          onClick={() => {
            const target: ActionFilter =
              stats.shadows > 0 || dupStats.total > 0 ? 'shadow' : 'REJECT'
            setActionFilter((v) => (v === target ? 'all' : target))
            if (viewMode === 'yaml') setViewMode('grouped')
          }}
        >
          <span className={s.kpiLabel}>
            <i
              className={
                stats.shadows > 0 || dupStats.total > 0
                  ? s.dotWarn
                  : s.dotReject
              }
            />
            拦截 / 去重检测
          </span>
          <strong className={s.kpiValue}>
            {stats.reject}
            {(stats.shadows > 0 || dupStats.total > 0) && (
              <em className={s.kpiWarnBadge}>
                {Math.max(stats.shadows, dupStats.total)} 待清理
              </em>
            )}
          </strong>
          <span className={s.kpiSub}>
            {dupStats.total > 0
              ? `发现 ${dupStats.total} 条重复/冗余 · 保存自动去重`
              : stats.shadows > 0
                ? '存在优先级遮蔽冲突，点击定位'
                : '零重复零冲突 · 全部规则有效'}
          </span>
        </button>
      </section>

      {/* Main Workbench Card */}
      <section className={s.workbench}>
        {/* Mode Switcher + Search + Filters */}
        <div className={s.toolbar}>
          {/* 3-Way View Mode Switcher */}
          <div className={s.viewSwitch} role='tablist' aria-label='视图模式'>
            <button
              type='button'
              role='tab'
              aria-selected={viewMode === 'grouped'}
              data-active={viewMode === 'grouped' ? 'true' : 'false'}
              onClick={() => setViewMode('grouped')}
            >
              <Layers size={14} />
              按类型分组
            </button>
            <button
              type='button'
              role='tab'
              aria-selected={viewMode === 'order'}
              data-active={viewMode === 'order' ? 'true' : 'false'}
              onClick={() => setViewMode('order')}
            >
              <ListOrdered size={14} />
              顺序视图
            </button>
            <button
              type='button'
              role='tab'
              aria-selected={viewMode === 'yaml'}
              data-active={viewMode === 'yaml' ? 'true' : 'false'}
              onClick={() => setViewMode('yaml')}
            >
              <Code2 size={14} />
              YAML 编辑
            </button>
          </div>

          {viewMode !== 'yaml' ? (
            <>
              <div className={s.searchBox}>
                <Search size={15} className={s.searchIcon} />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder='搜索域名、IP、进程路径或序号（如 #05、google、DBeaver）…'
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

              <div className={s.filterPills}>
                {(
                  [
                    ['all', `全部 ${stats.total}`],
                    ['SmartRealm', `固定出口 ${stats.smartrealm}`],
                    ['DIRECT', `直连 ${stats.direct}`],
                    ['REJECT', `拦截 ${stats.reject}`],
                    ...(stats.disabled > 0
                      ? ([['disabled', `已停用 ${stats.disabled}`]] as const)
                      : []),
                    ...(stats.shadows > 0
                      ? ([['shadow', `冲突/重复 ${stats.shadows}`]] as const)
                      : []),
                  ] as Array<[ActionFilter, string]>
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type='button'
                    className={s.filterPill}
                    data-tone={k}
                    data-active={actionFilter === k ? 'true' : 'false'}
                    onClick={() => setActionFilter(k)}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <Select value={kindFilter} onValueChange={setKindFilter}>
                <SelectTrigger
                  className={s.kindSelect}
                  size='sm'
                  aria-label='按类型筛选'
                >
                  <SelectValue placeholder='全部类型' />
                </SelectTrigger>
                <SelectContent align='end'>
                  <SelectItem value='all'>全部匹配类型</SelectItem>
                  {Object.entries(kinds).map(([k, v]) => (
                    <SelectItem key={k} value={k}>
                      {v}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </>
          ) : (
            <div className={s.yamlTopActions}>
              <span className={s.yamlLiveStat}>
                已解析 <strong>{yamlParsed?.rules.length ?? rules.length}</strong>{' '}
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

        {/* Quick Preset & Dedupe Strip (Visual modes only) */}
        {viewMode !== 'yaml' && editable && (
          <div className={s.presetStrip}>
            <span className={s.presetLabel}>
              <Sparkles size={13} />
              快捷规则
            </span>
            {QUICK_PRESETS.map((p) => (
              <button
                key={p.label}
                type='button'
                className={s.presetBtn}
                disabled={saving || isFetching || rules.length >= 256}
                onClick={() => addRule({ ...p.rule }, false)}
              >
                <Plus size={12} />
                {p.label}
              </button>
            ))}

            <div className={s.presetRight}>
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
                title='将同一匹配类型的规则按顺序归拢排列并自动去重'
              >
                <Layers size={12} />
                按类型归拢顺序
              </button>
            </div>
          </div>
        )}

        {/* Bulk Selection Bar */}
        {viewMode !== 'yaml' && editable && selected.size > 0 && (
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

        {/* Body Content: YAML Editor OR Grouped View OR Order View */}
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
        ) : visibleItems.length === 0 ? (
          <div className={s.stateBox}>
            <p>
              {isFiltered
                ? '没有符合当前筛选条件的规则'
                : scope === 'personal'
                  ? '暂无个人规则，当前流量均走全局规则与默认固定出口。'
                  : '暂无全局规则。'}
            </p>
            {isFiltered ? (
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
            ) : (
              editable && (
                <Button size='sm' onClick={() => addRule(undefined, false)}>
                  <Plus size={14} />
                  添加第一条规则
                </Button>
              )
            )}
          </div>
        ) : viewMode === 'grouped' ? (
          <div className={s.groupContainer}>
            {groupedSections.map((sec) => {
              const isCollapsed = collapsed.has(sec.kind)
              return (
                <div key={sec.kind} className={s.groupCard}>
                  <div className={s.groupHeader}>
                    <button
                      type='button'
                      className={s.groupToggle}
                      onClick={() => toggleGroupCollapse(sec.kind)}
                      aria-expanded={!isCollapsed}
                    >
                      {isCollapsed ? (
                        <ChevronRight size={15} />
                      ) : (
                        <ChevronDown size={15} />
                      )}
                      <strong>{sec.label}</strong>
                      <code className={s.groupCode}>{sec.kind}</code>
                      <span className={s.groupCount}>{sec.items.length} 条</span>
                    </button>
                    <div className={s.groupMeta}>
                      {sec.proxyCount > 0 && (
                        <span className={s.miniPillProxy}>
                          固定出口 {sec.proxyCount}
                        </span>
                      )}
                      {sec.directCount > 0 && (
                        <span className={s.miniPillDirect}>
                          直连 {sec.directCount}
                        </span>
                      )}
                      {sec.rejectCount > 0 && (
                        <span className={s.miniPillReject}>
                          拦截 {sec.rejectCount}
                        </span>
                      )}
                      {editable && (
                        <button
                          type='button'
                          className={s.groupAddBtn}
                          disabled={saving || isFetching || rules.length >= 256}
                          onClick={() =>
                            addRule(
                              sec.kind === 'UDP-PORT'
                                ? {
                                    kind: 'UDP-PORT',
                                    value: '443',
                                    action: 'REJECT',
                                    enabled: true,
                                  }
                                : {
                                    kind: sec.kind,
                                    value: '',
                                    action: 'DIRECT',
                                    enabled: true,
                                  },
                              false
                            )
                          }
                        >
                          <Plus size={12} />
                          本组新增
                        </button>
                      )}
                    </div>
                  </div>
                  {!isCollapsed && (
                    <div className={s.ruleList}>
                      {sec.items.map(renderRuleRow)}
                    </div>
                  )}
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
            <div className={s.ruleList}>{visibleItems.map(renderRuleRow)}</div>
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
            分组视图不影响真实匹配优先级（行首 #序号 为实际命中顺序）· 保存自动去重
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
            <i className={dirty || yamlDirty ? s.dockDotDirty : s.dockDotClean} />
            {dirty || yamlDirty ? (
              <span>
                有未保存修改 · 当前共 <strong>{stats.enabled}</strong> /{' '}
                {stats.total} 条规则启用
                {dupStats.total > 0 ? ` · 保存时自动去重 ${dupStats.total} 条` : ''}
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
                onClick={() => change(null)}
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
