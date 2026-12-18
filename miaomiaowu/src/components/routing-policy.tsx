import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  ArrowDown,
  ArrowUp,
  ArrowRight,
  Globe2,
  Route,
  Plus,
  ShieldCheck,
  Trash2,
  UserRound,
  LockKeyhole,
} from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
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

type Scope = 'personal' | 'global'
type SetData = Record<Scope, { revision: number; rules: Rule[] }>
const endpoint = '/api/user/routing'
function Picker({
  value,
  options,
  onChange,
  label,
}: {
  value: string
  options: Record<string, string>
  onChange: (v: string) => void
  label: string
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger
        aria-label={label}
        className='bg-background/70 w-full min-w-0'
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {Object.entries(options).map(([v, l]) => (
          <SelectItem key={v} value={v}>
            {l}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

export function RoutingPolicy({
  username,
  admin,
}: {
  username: string
  admin: boolean
}) {
  const [open, setOpen] = useState(false)
  const [scope, setScope] = useState<Scope>('personal')
  const [draft, setDraft] = useState<Rule[] | null>(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const { data, isError, refetch, isFetching } = useQuery({
    queryKey: ['routing', username],
    queryFn: async () => (await api.get<SetData>(endpoint)).data,
    enabled: open,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
    gcTime: 0,
  })
  const editable = scope === 'personal' || admin
  const rules = draft ?? data?.[scope].rules ?? []
  const dirty = draft !== null
  const discard = () => !dirty || window.confirm('放弃未保存的路由修改？')
  function change(list: Rule[] | null) {
    setDraft(list)
    setError('')
    setConfirm(false)
  }
  function patch(i: number, fields: Partial<Rule>) {
    change(rules.map((r, n) => (i === n ? { ...r, ...fields } : r)))
  }
  function move(i: number, to: number) {
    const next = rules.slice()
    next.splice(to, 0, ...next.splice(i, 1))
    change(next)
  }
  async function save() {
    if (!data || !dirty || saving || !editable) return
    if (scope === 'global' && !confirm) {
      setConfirm(true)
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
        '已保存 ' +
          current[scope].rules.filter((r) => r.enabled).length +
          ' 条启用规则，请在客户端更新原订阅'
      )
    } catch (e) {
      setConfirm(false)
      setError(
        (e as { response?: { data?: { error?: string } } }).response?.data
          ?.error || '保存失败，请重试'
      )
    } finally {
      setSaving(false)
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!saving && (next || discard())) {
          change(null)
          setScope('personal')
          setOpen(next)
        }
      }}
    >
      <DialogTrigger asChild>
        <Button variant='outline'>
          <Route />
          路由策略
        </Button>
      </DialogTrigger>
      <DialogContent
        className='max-h-[92dvh] gap-0 overflow-y-auto rounded-2xl p-0 sm:max-w-[920px]'
        onInteractOutside={(e) => {
          if (dirty) e.preventDefault()
        }}
      >
        <DialogHeader className='p-6 pb-4 text-left'>
          <DialogTitle className='flex items-center gap-2 text-xl'>
            <Route className='text-primary' />
            路由策略
          </DialogTitle>
          <DialogDescription>
            仅用于 SmartRealm 的 Mihomo 订阅。保存后，更新原订阅即可生效。
          </DialogDescription>
        </DialogHeader>
        <div className='flex flex-wrap gap-2 border-b px-5'>
          {(['personal', 'global'] as const).map((k) => (
            <button
              key={k}
              disabled={saving}
              aria-pressed={scope === k}
              className={cn(
                'flex items-center gap-2 border-b-2 px-3 py-3 text-sm font-medium',
                scope === k
                  ? 'border-primary text-primary'
                  : 'text-muted-foreground border-transparent'
              )}
              onClick={() => {
                if (k !== scope && discard()) {
                  change(null)
                  setScope(k)
                }
              }}
            >
              {k === 'personal' ? (
                <UserRound size={16} />
              ) : (
                <Globe2 size={16} />
              )}
              {k === 'personal' ? '个人规则' : '全局规则'}
              <span className='tabular-nums'>
                {(scope === k ? rules : data?.[k].rules)?.length ?? 0}
              </span>
              {k === 'global' && !admin && <LockKeyhole size={14} />}
            </button>
          ))}
        </div>
        {scope === 'personal' && (
          <div className='flex flex-wrap gap-2 border-b px-5 py-3'>
            <Button
              variant='outline'
              size='sm'
              disabled={saving || !data || isFetching}
              onClick={(e) =>
                e.currentTarget.parentElement?.querySelector('input')?.click()
              }
            >
              导入 v2rayN 路由
            </Button>
            <input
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
                  toast.success(
                    '已追加 ' + list.length + ' 条草稿，检查顺序后保存'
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
            <span className='text-muted-foreground basis-full text-xs'>
              选择路由 JSON 追加到个人草稿。只解析规则，保存前不上传。
            </span>
          </div>
        )}
        {isError ? (
          <div className='p-6'>
            读取失败{' '}
            <Button variant='outline' onClick={() => refetch()}>
              重新加载
            </Button>
          </div>
        ) : !data ? (
          <div className='p-6'>读取中…</div>
        ) : (
          <>
            <div className='space-y-4 p-5'>
              <div className='flex flex-wrap items-center justify-between gap-3'>
                <div>
                  <p className='text-sm font-medium'>
                    {scope === 'personal'
                      ? '仅适用于 ' + username
                      : admin
                        ? '适用于所有 SmartRealm 用户'
                        : '管理员发布 · 只读'}
                  </p>
                  <p className='text-muted-foreground mt-1 text-sm'>
                    全局优先于个人，按顺序首次匹配。直连不经过固定出口。
                  </p>
                </div>
                {editable && (
                  <Button
                    variant='outline'
                    size='sm'
                    disabled={saving || isFetching || rules.length >= 256}
                    onClick={() =>
                      change([
                        ...rules,
                        {
                          kind: 'DOMAIN',
                          value: '',
                          enabled: true,
                          action: 'DIRECT',
                        },
                      ])
                    }
                  >
                    <Plus />
                    添加规则
                  </Button>
                )}
              </div>
              <fieldset
                disabled={saving || !editable || isFetching}
                className='max-h-[44dvh] min-w-0 space-y-2 overflow-y-auto'
              >
                {rules.length === 0 && (
                  <div className='text-muted-foreground rounded-xl border border-dashed py-9 text-center text-sm'>
                    {scope === 'personal'
                      ? '暂无个人规则，使用全局规则和默认出口。'
                      : '暂无全局规则。'}
                  </div>
                )}
                {rules.map((r, i) => {
                  const before = [
                    ...(scope === 'personal' ? data.global.rules : []),
                    ...rules.slice(0, i),
                  ]
                  const value = r.value.trim().toLowerCase()
                  const shadow =
                    r.enabled &&
                    value &&
                    before.some((a) => {
                      const v = a.value.trim().toLowerCase()
                      return (
                        a.enabled &&
                        v &&
                        ((a.kind === r.kind && v === value) ||
                          (a.kind === 'DOMAIN-SUFFIX' &&
                            (r.kind === 'DOMAIN' ||
                              r.kind === 'DOMAIN-SUFFIX') &&
                            (value === v || value.endsWith('.' + v))))
                      )
                    })
                  return (
                    <div
                      key={i}
                      className='bg-muted/25 rounded-xl border px-3 py-2'
                    >
                      <div className='grid grid-cols-[1fr_1fr] items-center gap-2 sm:grid-cols-[64px_128px_minmax(100px,1fr)_115px_auto]'>
                        <div className='flex items-center gap-2'>
                          <span className='text-muted-foreground text-xs tabular-nums'>
                            {String(i + 1).padStart(2, '0')}
                          </span>
                          <Switch
                            aria-label={'启用第' + (i + 1) + '条'}
                            checked={r.enabled}
                            disabled={!editable || saving || isFetching}
                            onCheckedChange={(enabled) => patch(i, { enabled })}
                          />
                        </div>
                        {editable ? (
                          <Picker
                            label='匹配类型'
                            options={kinds}
                            value={r.kind}
                            onChange={(kind) =>
                              patch(
                                i,
                                kind === 'UDP-PORT'
                                  ? { kind, value: '443', action: 'REJECT' }
                                  : { kind: kind as Rule['kind'], value: '' }
                              )
                            }
                          />
                        ) : (
                          <span className='text-sm'>{kinds[r.kind]}</span>
                        )}
                        <Input
                          aria-label='匹配内容'
                          readOnly={r.kind === 'UDP-PORT'}
                          className='bg-background/80 col-span-2 min-w-0 font-mono text-sm sm:col-span-1'
                          value={r.value}
                          placeholder={
                            r.kind === 'GEOSITE'
                              ? 'cn / google / private'
                              : r.kind === 'GEOIP'
                                ? 'CN'
                                : r.kind === 'PROCESS-PATH'
                                  ? '/Applications/…'
                                  : r.kind === 'IP-CIDR'
                                    ? '192.0.2.0/24'
                                    : r.kind === 'DOMAIN'
                                      ? 'office.example.com'
                                      : 'example.com'
                          }
                          onChange={(e) => patch(i, { value: e.target.value })}
                        />
                        {editable ? (
                          <Picker
                            label='出站方式'
                            options={
                              r.kind === 'UDP-PORT'
                                ? { REJECT: '拦截' }
                                : actions
                            }
                            value={r.action}
                            onChange={(action) =>
                              patch(i, { action: action as Rule['action'] })
                            }
                          />
                        ) : (
                          <span className='text-sm'>{actions[r.action]}</span>
                        )}
                        {editable && (
                          <div className='flex justify-end'>
                            <Button
                              variant='ghost'
                              size='icon'
                              aria-label='上移'
                              disabled={!i}
                              onClick={() => move(i, i - 1)}
                            >
                              <ArrowUp />
                            </Button>
                            <Button
                              variant='ghost'
                              size='icon'
                              aria-label='下移'
                              disabled={i === rules.length - 1}
                              onClick={() => move(i, i + 1)}
                            >
                              <ArrowDown />
                            </Button>
                            <Button
                              variant='ghost'
                              size='icon'
                              aria-label='删除'
                              className='text-destructive'
                              onClick={() =>
                                change(rules.filter((_, n) => n !== i))
                              }
                            >
                              <Trash2 />
                            </Button>
                          </div>
                        )}
                      </div>
                      {shadow && (
                        <p className='mt-2 text-sm text-amber-700 dark:text-amber-300'>
                          上方或全局规则已先匹配此目标。
                        </p>
                      )}
                    </div>
                  )
                })}
              </fieldset>
              <div className='bg-primary/10 flex flex-wrap items-center gap-2 rounded-xl px-4 py-3 text-sm'>
                <ShieldCheck size={17} className='text-primary' />
                未匹配流量
                <ArrowRight size={14} />
                自动择优
                <ArrowRight size={14} />
                <strong>SmartRealm 固定出口</strong>
              </div>
              <p className='text-muted-foreground text-xs'>
                测速与出口校验域名始终走代理。规则会存入服务器并随订阅下发，请勿填写机密信息。
              </p>
              {error && (
                <div role='alert' className='text-destructive text-sm'>
                  {error}{' '}
                  <button
                    className='underline'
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
              {confirm && (
                <p role='alert' className='text-amber-700 dark:text-amber-300'>
                  发布后，所有用户下次更新订阅都会收到新的全局规则。
                </p>
              )}
            </div>
            <div className='bg-background sticky bottom-0 flex items-center justify-end gap-2 border-t p-4'>
              {dirty && (
                <Button
                  variant='ghost'
                  disabled={saving}
                  onClick={() => change(null)}
                >
                  撤销修改
                </Button>
              )}
              <Button
                variant='outline'
                disabled={saving}
                onClick={() => {
                  if (discard()) {
                    change(null)
                    setOpen(false)
                  }
                }}
              >
                关闭
              </Button>
              {editable && (
                <Button
                  disabled={!dirty || saving || isFetching}
                  onClick={save}
                >
                  {saving
                    ? '保存中…'
                    : confirm
                      ? '确认发布'
                      : scope === 'global'
                        ? '发布全局规则'
                        : '保存个人规则'}
                </Button>
              )}
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
