import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute, redirect, useNavigate } from '@tanstack/react-router'
import {
  ArrowRight,
  Bell,
  BellRing,
  Check,
  CheckCheck,
  Megaphone,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  Smartphone,
  Trash2,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { type InAppNotification } from '@/components/notification-bell'
import { api } from '@/lib/api'
import { notificationTarget } from '@/lib/notification-target'
import { profileQueryFn } from '@/lib/profile'

export const Route = createFileRoute('/notifications')({
  beforeLoad: async ({ context }) => {
    try {
      await context.queryClient.fetchQuery({
        queryKey: ['profile'],
        queryFn: profileQueryFn,
      })
    } catch {
      throw redirect({ to: '/login' })
    }
  },
  component: NotificationsCenterPage,
})

type FilterTab = 'all' | 'unread' | 'security' | 'device' | 'update' | 'announcement'

const PAGE_SIZE = 20

function fmtAbsoluteTime(unixSec: number): string {
  if (!unixSec) return '—'
  const d = new Date(unixSec * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function fmtRelativeTime(unixSec: number): string {
  if (!unixSec) return ''
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - unixSec)
  if (diff < 60) return '刚刚'
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`
  return `${Math.floor(diff / 86400)} 天前`
}

function categoryMeta(cat: string) {
  switch (cat) {
    case 'security':
      return {
        label: '安全告警',
        shortLabel: '安全',
        cls: 'bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/25',
        Icon: ShieldAlert,
      }
    case 'device':
      return {
        label: '设备提醒',
        shortLabel: '设备',
        cls: 'bg-sky-500/15 text-sky-600 dark:text-sky-400 border-sky-500/25',
        Icon: Smartphone,
      }
    case 'update':
      return {
        label: '版本更新',
        shortLabel: '更新',
        cls: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/25',
        Icon: BellRing,
      }
    default:
      return {
        label: '平台公告',
        shortLabel: '公告',
        cls: 'bg-primary/15 text-primary border-primary/25',
        Icon: Megaphone,
      }
  }
}

function NotificationsCenterPage() {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [tab, setTab] = useState<FilterTab>('all')
  const [keyword, setKeyword] = useState('')
  const [page, setPage] = useState(1)
  const [composeOpen, setComposeOpen] = useState(false)
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [targetUser, setTargetUser] = useState('')
  const [level, setLevel] = useState<'info' | 'warn'>('info')
  const [browserPerm, setBrowserPerm] = useState<NotificationPermission | 'unsupported'>(() =>
    typeof window !== 'undefined' && 'Notification' in window
      ? window.Notification.permission
      : 'unsupported'
  )

  const { data: profile } = useQuery({
    queryKey: ['profile'],
    queryFn: profileQueryFn,
    staleTime: 5 * 60 * 1000,
  })
  const isAdmin = Boolean(profile?.is_admin)

  const { data, isLoading, isFetching, refetch } = useQuery({
    queryKey: ['in-app-notifications', 'center'],
    queryFn: async () => {
      const res = await api.get<{
        unread_count: number
        items: InAppNotification[]
      }>('/api/notifications?limit=300')
      return res.data
    },
    refetchInterval: 30_000,
    staleTime: 10_000,
  })

  const items = data?.items ?? []
  const unreadCount = data?.unread_count ?? 0

  const stats = useMemo(() => {
    let security = 0
    let device = 0
    let announcement = 0
    let update = 0
    for (const n of items) {
      if (n.category === 'security') security++
      else if (n.category === 'device') device++
      else if (n.category === 'update') update++
      else announcement++
    }
    return { total: items.length, unread: unreadCount, security, device, update, announcement }
  }, [items, unreadCount])

  const filtered = useMemo(() => {
    const q = keyword.trim().toLowerCase()
    return items.filter((n) => {
      if (tab === 'unread' && n.read) return false
      if (tab === 'security' && n.category !== 'security') return false
      if (tab === 'device' && n.category !== 'device') return false
      if (tab === 'update' && n.category !== 'update') return false
      if (tab === 'announcement' && (n.category === 'security' || n.category === 'device' || n.category === 'update')) {
        return false
      }
      if (!q) return true
      const hay = `${n.title} ${n.body} ${n.username ?? ''} ${n.created_by ?? ''}`.toLowerCase()
      return hay.includes(q)
    })
  }, [items, tab, keyword])

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const safePage = Math.min(page, totalPages)
  const pageItems = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE)

  const markReadMutation = useMutation({
    mutationFn: async (payload: { id?: number; all?: boolean }) => {
      const res = await api.post('/api/notifications/read', payload)
      return res.data
    },
    onSuccess: (_res, vars) => {
      void queryClient.invalidateQueries({ queryKey: ['in-app-notifications'] })
      if (vars.all) toast.success('已将全部通知标记为已读')
    },
  })

  const deleteMutation = useMutation({
    mutationFn: async (id: number) => {
      await api.delete(`/api/admin/notifications?id=${id}`)
    },
    onSuccess: () => {
      toast.success('已删除该条通知')
      void queryClient.invalidateQueries({ queryKey: ['in-app-notifications'] })
    },
    onError: (err: unknown) => {
      const msg = err instanceof Error ? err.message : '删除失败'
      toast.error(msg)
    },
  })

  const broadcastMutation = useMutation({
    mutationFn: async () => {
      const res = await api.post('/api/admin/notifications/broadcast', {
        username: targetUser.trim(),
        category: 'announcement',
        level,
        title: title.trim(),
        body: body.trim(),
      })
      return res.data
    },
    onSuccess: () => {
      toast.success(targetUser.trim() ? `已向 ${targetUser.trim()} 发送通知` : '全员公告已发布，Web 与桌面端同步推送')
      setTitle('')
      setBody('')
      setTargetUser('')
      setComposeOpen(false)
      void queryClient.invalidateQueries({ queryKey: ['in-app-notifications'] })
    },
    onError: (err: unknown) => {
      const msg = err instanceof Error ? err.message : '发布失败'
      toast.error(msg)
    },
  })

  const requestBrowserNotify = async () => {
    if (typeof window === 'undefined' || !('Notification' in window)) return
    const perm = await window.Notification.requestPermission()
    setBrowserPerm(perm)
    if (perm === 'granted') {
      toast.success('已开启浏览器系统桌面提醒')
    } else {
      toast.error('浏览器未授予通知权限，可在地址栏权限设置中开启')
    }
  }

  return (
    <div className='min-h-svh bg-background'>
      <main className='mx-auto max-w-6xl px-4 pb-12 pt-24 space-y-5'>
        <div className='flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between'>
          <div>
            <div className='flex items-center gap-2.5'>
              <h1 className='text-2xl sm:text-3xl font-semibold tracking-tight'>通知与告警中心</h1>
              {unreadCount > 0 && (
                <Badge variant='destructive' className='text-xs'>
                  {unreadCount} 未读
                </Badge>
              )}
            </div>
            <p className='mt-1.5 text-sm text-muted-foreground'>
              统一查看平台公告、订阅安全拦截、设备提醒与版本更新记录（默认展示最近 300 条）。
            </p>
          </div>
          <div className='flex flex-wrap items-center gap-2'>
            {browserPerm === 'default' && (
              <Button variant='outline' size='sm' onClick={() => void requestBrowserNotify()}>
                <Bell className='size-3.5 mr-1.5' />
                开启桌面提醒
              </Button>
            )}
            <Button
              variant='outline'
              size='sm'
              disabled={isFetching}
              onClick={() => void refetch()}
            >
              <RefreshCw className={`size-3.5 mr-1.5 ${isFetching ? 'animate-spin' : ''}`} />
              刷新
            </Button>
            <Button
              variant='outline'
              size='sm'
              disabled={unreadCount === 0 || markReadMutation.isPending}
              onClick={() => markReadMutation.mutate({ all: true })}
            >
              <CheckCheck className='size-3.5 mr-1.5' />
              全部已读
            </Button>
            {isAdmin && (
              <Button size='sm' onClick={() => setComposeOpen((v) => !v)}>
                {composeOpen ? <X className='size-3.5 mr-1.5' /> : <Megaphone className='size-3.5 mr-1.5' />}
                {composeOpen ? '收起发布栏' : '发布公告'}
              </Button>
            )}
          </div>
        </div>

        {/* Summary KPI Cards */}
        <div className='grid grid-cols-2 lg:grid-cols-4 gap-3'>
          {(
            [
              { key: 'all', label: '全部通知', value: stats.total, accent: 'text-foreground' },
              { key: 'unread', label: '待读消息', value: stats.unread, accent: stats.unread > 0 ? 'text-red-600 dark:text-red-400' : 'text-foreground' },
              { key: 'security', label: '安全告警', value: stats.security, accent: stats.security > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-foreground' },
              { key: 'announcement', label: '平台公告', value: stats.announcement, accent: 'text-primary' },
            ] as const
          ).map((kpi) => {
            const active = tab === kpi.key
            return (
              <button
                key={kpi.key}
                type='button'
                onClick={() => {
                  setTab(kpi.key)
                  setPage(1)
                }}
                className={`text-left rounded-xl border px-4 py-3 transition-colors cursor-pointer ${
                  active
                    ? 'border-primary/50 bg-primary/[0.06] shadow-xs'
                    : 'border-border bg-card hover:bg-muted/40'
                }`}
              >
                <div className='text-xs font-medium text-muted-foreground'>{kpi.label}</div>
                <div className={`mt-1 text-2xl font-bold tabular-nums ${kpi.accent}`}>{kpi.value}</div>
              </button>
            )
          })}
        </div>

        {/* Admin Compose Panel */}
        {composeOpen && isAdmin && (
          <Card>
            <CardContent className='pt-5 space-y-3'>
              <div className='grid grid-cols-1 sm:grid-cols-3 gap-3'>
                <Input
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder='公告标题（如：今晚节点维护说明）'
                  maxLength={80}
                  className='sm:col-span-2'
                />
                <Input
                  value={targetUser}
                  onChange={(e) => setTargetUser(e.target.value)}
                  placeholder='指定用户名（留空发给全员）'
                />
              </div>
              <textarea
                value={body}
                onChange={(e) => setBody(e.target.value)}
                placeholder='公告详情（将同步展示在 Web 站内与在线桌面客户端）…'
                rows={3}
                maxLength={1000}
                className='w-full rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring'
              />
              <div className='flex flex-wrap items-center justify-between gap-2'>
                <div className='flex items-center gap-2'>
                  <button
                    type='button'
                    onClick={() => setLevel('info')}
                    className={`rounded-md px-2.5 py-1 border text-xs cursor-pointer transition-colors ${
                      level === 'info'
                        ? 'border-primary bg-primary/10 text-primary font-medium'
                        : 'border-border text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    普通公告
                  </button>
                  <button
                    type='button'
                    onClick={() => setLevel('warn')}
                    className={`rounded-md px-2.5 py-1 border text-xs cursor-pointer transition-colors ${
                      level === 'warn'
                        ? 'border-amber-500 bg-amber-500/15 text-amber-600 dark:text-amber-400 font-medium'
                        : 'border-border text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    重要提醒
                  </button>
                </div>
                <Button
                  size='sm'
                  disabled={!title.trim() || broadcastMutation.isPending}
                  onClick={() => broadcastMutation.mutate()}
                >
                  <Send className='size-3.5 mr-1.5' />
                  {broadcastMutation.isPending ? '发送中…' : targetUser.trim() ? '发送给该用户' : '发布全员公告'}
                </Button>
              </div>
            </CardContent>
          </Card>
        )}

        {/* Filter & Search Bar */}
        <Card>
          <CardContent className='p-3 sm:p-4 flex flex-col gap-3 md:flex-row md:items-center md:justify-between'>
            <div className='flex flex-wrap items-center gap-1.5'>
              {(
                [
                  ['all', `全部 (${stats.total})`],
                  ['unread', `未读 (${stats.unread})`],
                  ['security', `安全 (${stats.security})`],
                  ['device', `设备 (${stats.device})`],
                  ['update', `更新 (${stats.update})`],
                  ['announcement', `公告 (${stats.announcement})`],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type='button'
                  onClick={() => {
                    setTab(k)
                    setPage(1)
                  }}
                  className={`rounded-lg px-2.5 py-1 text-xs transition-colors cursor-pointer ${
                    tab === k
                      ? 'bg-primary text-primary-foreground font-semibold'
                      : 'bg-muted/50 text-muted-foreground hover:bg-muted hover:text-foreground'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className='relative w-full md:w-72'>
              <Search className='pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground' />
              <Input
                value={keyword}
                onChange={(e) => {
                  setKeyword(e.target.value)
                  setPage(1)
                }}
                placeholder='搜索标题、内容、IP 或订阅名…'
                className='h-8 pl-8 text-xs'
              />
            </div>
          </CardContent>
        </Card>

        {/* Notifications List */}
        <Card className='overflow-hidden'>
          {isLoading ? (
            <div className='py-16 text-center text-sm text-muted-foreground'>正在加载通知记录…</div>
          ) : pageItems.length === 0 ? (
            <div className='py-16 text-center space-y-1.5'>
              <div className='text-sm font-medium text-foreground'>没有符合条件的通知记录</div>
              <div className='text-xs text-muted-foreground'>
                {keyword.trim() ? '可以尝试更换搜索关键词或切换分类标签。' : '当前分类下暂无消息。'}
              </div>
            </div>
          ) : (
            <div className='divide-y'>
              {pageItems.map((n) => {
                const meta = categoryMeta(n.category)
                const Icon = meta.Icon
                const target = notificationTarget(n, isAdmin)
                const isImportant = n.level === 'warn' || n.level === 'critical'
                return (
                  <div
                    key={n.id}
                    className={`group flex flex-col gap-2.5 px-4 py-3.5 sm:px-5 transition-colors hover:bg-muted/35 ${
                      !n.read ? 'bg-primary/[0.03]' : ''
                    }`}
                  >
                    <div className='flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between'>
                      <div className='flex items-center gap-2 min-w-0 flex-wrap'>
                        {!n.read && (
                          <span className='size-2 shrink-0 rounded-full bg-red-500' title='未读' />
                        )}
                        <span
                          className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-semibold shrink-0 ${meta.cls}`}
                        >
                          <Icon className='size-3' />
                          {meta.label}
                        </span>
                        {isImportant && (
                          <span className='rounded-md bg-red-500/12 px-1.5 py-0.5 text-[10.5px] font-semibold text-red-600 dark:text-red-400 shrink-0'>
                            重要
                          </span>
                        )}
                        <span className='text-sm font-semibold text-foreground break-words'>
                          {n.title}
                        </span>
                      </div>
                      <div className='flex items-center gap-2 shrink-0 text-[11.5px] text-muted-foreground tabular-nums'>
                        <span title={fmtAbsoluteTime(n.created_at)}>
                          {fmtAbsoluteTime(n.created_at)}（{fmtRelativeTime(n.created_at)}）
                        </span>
                      </div>
                    </div>

                    {n.body && (
                      <p className='text-[13px] leading-relaxed text-muted-foreground whitespace-pre-line break-words sm:pl-4'>
                        {n.body}
                      </p>
                    )}

                    <div className='flex flex-wrap items-center justify-between gap-2 sm:pl-4 pt-0.5'>
                      <div className='flex items-center gap-2 text-[11px] text-muted-foreground'>
                        {n.username ? (
                          <span>定向用户：{n.username}</span>
                        ) : (
                          <span>范围：全员公告</span>
                        )}
                        {n.created_by && n.created_by !== 'system' && (
                          <span>· 发布人：{n.created_by}</span>
                        )}
                      </div>
                      <div className='flex items-center gap-1.5'>
                        {!n.read && (
                          <Button
                            variant='ghost'
                            size='sm'
                            className='h-7 px-2 text-xs'
                            disabled={markReadMutation.isPending}
                            onClick={() => markReadMutation.mutate({ id: n.id })}
                          >
                            <Check className='size-3 mr-1' />
                            标记已读
                          </Button>
                        )}
                        {target && (
                          <Button
                            variant='outline'
                            size='sm'
                            className='h-7 px-2.5 text-xs'
                            onClick={() => {
                              if (!n.read) markReadMutation.mutate({ id: n.id })
                              target.prepare?.()
                              void navigate({ to: target.to as never })
                            }}
                          >
                            {target.label}
                            <ArrowRight className='size-3 ml-1' />
                          </Button>
                        )}
                        {isAdmin && (
                          <Button
                            variant='ghost'
                            size='sm'
                            className='h-7 px-2 text-xs text-muted-foreground hover:text-destructive'
                            disabled={deleteMutation.isPending}
                            onClick={() => deleteMutation.mutate(n.id)}
                          >
                            <Trash2 className='size-3 mr-1' />
                            删除
                          </Button>
                        )}
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </Card>

        {/* Pagination */}
        {totalPages > 1 && (
          <div className='flex items-center justify-between text-xs text-muted-foreground'>
            <span>
              共 {filtered.length} 条记录 · 第 {safePage} / {totalPages} 页
            </span>
            <div className='flex items-center gap-2'>
              <Button
                variant='outline'
                size='sm'
                className='h-7 px-3 text-xs'
                disabled={safePage <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                上一页
              </Button>
              <Button
                variant='outline'
                size='sm'
                className='h-7 px-3 text-xs'
                disabled={safePage >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              >
                下一页
              </Button>
            </div>
          </div>
        )}
      </main>
    </div>
  )
}
