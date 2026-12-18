import { useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ArrowUpToLine,
  CheckSquare,
  Copy,
  Download,
  Globe2,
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
import { WireGuardEditor } from './wireguard-editor'
import s from './routing-workbench.module.css'

type Scope = 'personal' | 'global'
type SetData = Record<Scope, { revision: number; rules: Rule[] }>
type ActionFilter = 'all' | Rule['action'] | 'disabled' | 'shadow'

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
  const [draft, setDraft] = useState<Rule[] | null>(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [confirmGlobal, setConfirmGlobal] = useState(false)
  const [query, setQuery] = useState('')
  const [actionFilter, setActionFilter] = useState<ActionFilter>('all')
  const [kindFilter, setKindFilter] = useState<string>('all')
  const [selected, setSelected] = useState<Set<number>>(new Set())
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

  const discard = () => !dirty || window.confirm('放弃当前未保存的路由修改？')

  function change(list: Rule[] | null) {
    setDraft(list)
    setError('')
    setConfirmGlobal(false)
    setSelected(new Set())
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
    if (atTop) {
      change([item, ...rules])
    } else {
      change([...rules, item])
    }
    setActionFilter('all')
    setKindFilter('all')
    setQuery('')
  }

  const annotated = useMemo(() => {
    return rules.map((rule, index) => ({
      rule,
      index,
      shadow: findShadowReason(rule, index, scope, rules, globalRules),
    }))
  }, [rules, scope, globalRules])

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
      if (item.shadow) shadows++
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
    return annotated.filter(({ rule, index, shadow }) => {
      if (actionFilter === 'disabled' && rule.enabled) return false
      if (actionFilter === 'shadow' && !shadow) return false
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

  function exportJson() {
    const blob = new Blob([JSON.stringify(rules, null, 2)], {
      type: 'application/json',
    })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `smartrealm-routing-${scope}-${username}.json`
    a.click()
    URL.revokeObjectURL(url)
    toast.success(`已导出 ${rules.length} 条${scope === 'personal' ? '个人' : '全局'}规则 JSON`)
  }

  async function save() {
    if (!data || !dirty || saving || !editable) return
    if (scope === 'global' && !confirmGlobal) {
      setConfirmGlobal(true)
      return
    }
    setSaving(true)
    try {
      const { data: current } = await api.put<SetData>(endpoint, {
        scope,
        revision: data[scope].revision,
        rules,
      })
      change(null)
      await refetch()
      toast.success(
        `已保存 ${current[scope].rules.filter((r) => r.enabled).length} 条启用规则，请在客户端更新原订阅生效`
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
                SmartRealm Mihomo 分流引擎 · 全局优先于个人 · 按序首次命中 · 未匹配走自动择优固定出口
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
                  <span>{k === 'personal' ? `个人规则 (${username})` : '全局规则'}</span>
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
                    if (list.length + rules.length > 256)
                      throw Error('合并后超过 256 条，请先精简')
                    change([...rules, ...list])
                    toast.success(`已追加 ${list.length} 条草稿，核对顺序后保存`)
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
            onClick={exportJson}
          >
            <Download size={14} />
            导出 JSON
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
          onClick={() => setActionFilter('all')}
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
          onClick={() =>
            setActionFilter((v) => (v === 'SmartRealm' ? 'all' : 'SmartRealm'))
          }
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
          onClick={() =>
            setActionFilter((v) => (v === 'DIRECT' ? 'all' : 'DIRECT'))
          }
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
          data-tone={stats.shadows > 0 ? 'warn' : 'reject'}
          data-active={
            actionFilter === (stats.shadows > 0 ? 'shadow' : 'REJECT')
              ? 'true'
              : 'false'
          }
          onClick={() =>
            setActionFilter((v) => {
              const target: ActionFilter =
                stats.shadows > 0 ? 'shadow' : 'REJECT'
              return v === target ? 'all' : target
            })
          }
        >
          <span className={s.kpiLabel}>
            <i className={stats.shadows > 0 ? s.dotWarn : s.dotReject} />
            拦截 / 冲突检测
          </span>
          <strong className={s.kpiValue}>
            {stats.reject}
            {stats.shadows > 0 && (
              <em className={s.kpiWarnBadge}>{stats.shadows} 冲突</em>
            )}
          </strong>
          <span className={s.kpiSub}>
            {stats.shadows > 0
              ? '点击立即定位被遮蔽的冗余规则'
              : '零冲突 · 全部规则按序有效'}
          </span>
        </button>
      </section>

      {/* Main Workbench Card */}
      <section className={s.workbench}>
        {/* Toolbar: Search + Action Pills + Kind Select */}
        <div className={s.toolbar}>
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
                  ? ([['shadow', `冲突 ${stats.shadows}`]] as const)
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
            <SelectTrigger className={s.kindSelect} size='sm' aria-label='按类型筛选'>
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
        </div>

        {/* Quick Preset Strip */}
        {editable && (
          <div className={s.presetStrip}>
            <span className={s.presetLabel}>
              <Sparkles size={13} />
              常用快捷规则
            </span>
            {QUICK_PRESETS.map((p) => (
              <button
                key={p.label}
                type='button'
                className={s.presetBtn}
                disabled={saving || isFetching || rules.length >= 256}
                onClick={() => {
                  addRule({ ...p.rule }, false)
                  toast.success(`已添加「${p.label}」到规则列表末尾`)
                }}
              >
                <Plus size={12} />
                {p.label}
              </button>
            ))}
            <span className={s.presetHint}>
              {scope === 'personal'
                ? '仅作用于当前账号订阅'
                : '管理员全局规则 · 对全站用户生效'}
            </span>
          </div>
        )}

        {/* Bulk Selection Bar */}
        {editable && selected.size > 0 && (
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

        {/* Table Header */}
        <div className={s.listHead}>
          <div className={s.colCheck}>
            {editable && (
              <button
                type='button'
                className={s.checkAllBtn}
                onClick={toggleSelectAllVisible}
                title={allVisibleSelected ? '取消全选当前列表' : '全选当前列表'}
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

        {/* Rule Rows */}
        {isError ? (
          <div className={s.stateBox}>
            <p>读取路由策略失败，请检查网络连接。</p>
            <Button variant='outline' size='sm' onClick={() => refetch()}>
              重新加载
            </Button>
          </div>
        ) : !data ? (
          <div className={s.stateBox}>正在加载路由策略…</div>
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
        ) : (
          <div className={s.ruleList}>
            {visibleItems.map(({ rule: r, index: i, shadow }) => (
              <div
                key={i}
                className={s.ruleRow}
                data-action={r.action}
                data-enabled={r.enabled ? 'true' : 'false'}
                data-selected={selected.has(i) ? 'true' : 'false'}
                data-shadow={shadow ? 'true' : 'false'}
              >
                <div className={s.ruleMain}>
                  {/* Index + Checkbox + Solid Switch */}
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
                    <span className={s.rowIndex}>
                      {String(i + 1).padStart(2, '0')}
                    </span>
                    <Switch
                      className={s.solidSwitch}
                      aria-label={`启用第 ${i + 1} 条`}
                      checked={r.enabled}
                      disabled={!editable || saving || isFetching}
                      onCheckedChange={(enabled) => patch(i, { enabled })}
                    />
                  </div>

                  {/* Match Kind */}
                  {editable ? (
                    <Select
                      value={r.kind}
                      disabled={saving || isFetching}
                      onValueChange={(kind) =>
                        patch(
                          i,
                          kind === 'UDP-PORT'
                            ? { kind: 'UDP-PORT', value: '443', action: 'REJECT' }
                            : { kind: kind as Rule['kind'], value: r.kind === 'UDP-PORT' ? '' : r.value }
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

                  {/* Match Target Value */}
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

                  {/* Color-coded Outbound Action */}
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

                  {/* Row Actions */}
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

                {shadow && (
                  <div className={s.shadowBanner}>
                    <AlertTriangle size={14} />
                    <span>{shadow}，当前顺序下此条不会生效。</span>
                    {editable && (
                      <div className={s.shadowActions}>
                        <button type='button' onClick={() => move(i, 0)}>
                          移到最前
                        </button>
                        <button
                          type='button'
                          onClick={() =>
                            change(rules.filter((_, n) => n !== i))
                          }
                        >
                          删除冗余
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}

        {/* Default Fallback Flow Footer inside Workbench */}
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
            测速与出口校验域名始终走代理 · 规则随订阅下发，请勿填写机密信息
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

      {/* Sticky Solid Save Dock */}
      {editable && (
        <div className={s.saveDock} data-dirty={dirty ? 'true' : 'false'}>
          <div className={s.saveDockInfo}>
            <i className={dirty ? s.dockDotDirty : s.dockDotClean} />
            {dirty ? (
              <span>
                有未保存修改 · 当前共 <strong>{stats.enabled}</strong> /{' '}
                {stats.total} 条规则启用
                {stats.shadows > 0 ? `（含 ${stats.shadows} 条冲突提醒）` : ''}
              </span>
            ) : (
              <span>
                已与服务器同步 · 版本 r{data?.[scope].revision ?? 0} · 共{' '}
                <strong>{stats.enabled}</strong> 条规则生效中
              </span>
            )}
          </div>
          <div className={s.saveDockBtns}>
            {dirty && (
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
              disabled={!dirty || saving || isFetching}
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
