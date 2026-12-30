import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import {
  Bell,
  BellRing,
  CheckCheck,
  Megaphone,
  Send,
  ShieldAlert,
  Smartphone,
  Trash2,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import { useAuthStore } from '@/stores/auth-store'
import { api } from '@/lib/api'
import { notificationTarget } from '@/lib/notification-target'
import { profileQueryFn } from '@/lib/profile'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'

export interface InAppNotification {
  id: number
  username?: string
  category: 'announcement' | 'security' | 'device' | 'update' | 'system' | string
  level: 'info' | 'warn' | 'critical' | string
  title: string
  body: string
  action_url?: string
  created_by: string
  created_at: number
  read: boolean
}

function fmtRelativeTime(unixSec: number): string {
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - unixSec)
  if (diff < 60) return '刚刚'
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`
  return `${Math.floor(diff / 86400)} 天前`
}

function categoryMeta(cat: string) {
  switch (cat) {
    case 'security':
      return { label: '安全', cls: 'bg-amber-500/15 text-amber-600 dark:text-amber-400', Icon: ShieldAlert }
    case 'device':
      return { label: '设备', cls: 'bg-sky-500/15 text-sky-600 dark:text-sky-400', Icon: Smartphone }
    case 'update':
      return { label: '更新', cls: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400', Icon: BellRing }
    default:
      return { label: '公告', cls: 'bg-primary/15 text-primary', Icon: Megaphone }
  }
}

export function NotificationBell() {
  const { auth } = useAuthStore()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<'all' | 'unread' | 'announcement' | 'security'>('all')
  const [composeOpen, setComposeOpen] = useState(false)
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [level, setLevel] = useState<'info' | 'warn'>('info')
  const [browserPerm, setBrowserPerm] = useState<NotificationPermission | 'unsupported'>(() =>
    typeof window !== 'undefined' && 'Notification' in window
      ? window.Notification.permission
      : 'unsupported'
  )
  const lastAlertedIdRef = useRef<number>(0)

  const { data: profile } = useQuery({
    queryKey: ['profile'],
    queryFn: profileQueryFn,
    enabled: auth.signedIn,
    staleTime: 5 * 60 * 1000,
  })

  const { data } = useQuery({
    queryKey: ['in-app-notifications'],
    queryFn: async () => {
      const res = await api.get<{
        unread_count: number
        items: InAppNotification[]
      }>('/api/notifications?limit=40')
      return res.data
    },
    enabled: auth.signedIn,
    refetchInterval: 30_000,
    staleTime: 10_000,
  })

  const items = data?.items ?? []
  const unreadCount = data?.unread_count ?? 0

  // Trigger optional browser native notification when a brand-new unread notice arrives
  useEffect(() => {
    if (!items.length) return
    const newest = items[0]
    if (!newest) return
    if (lastAlertedIdRef.current === 0) {
      lastAlertedIdRef.current = newest.id
      return
    }
    if (newest.id > lastAlertedIdRef.current && !newest.read) {
      lastAlertedIdRef.current = newest.id
      if (
        typeof window !== 'undefined' &&
        'Notification' in window &&
        window.Notification.permission === 'granted'
      ) {
        try {
          new window.Notification(`灵域 · ${newest.title}`, {
            body: newest.body || '点击查看详情',
          })
        } catch {
          // ignore
        }
      }
    }
  }, [items])

  const markReadMutation = useMutation({
    mutationFn: async (payload: { id?: number; all?: boolean }) => {
      await api.post('/api/notifications/read', payload)
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['in-app-notifications'] })
    },
  })

  const broadcastMutation = useMutation({
    mutationFn: async () => {
      await api.post('/api/admin/notifications/broadcast', {
        title: title.trim(),
        body: body.trim(),
        category: 'announcement',
        level,
        username: '',
      })
    },
    onSuccess: () => {
      toast.success('公告已发布，Web 站内与在线桌面客户端将自动收到提醒')
      setTitle('')
      setBody('')
      setComposeOpen(false)
      void queryClient.invalidateQueries({ queryKey: ['in-app-notifications'] })
    },
    onError: (e: any) => {
      toast.error(e?.response?.data?.error || '发布公告失败')
    },
  })

  const deleteMutation = useMutation({
    mutationFn: async (id: number) => {
      await api.delete(`/api/admin/notifications?id=${id}`)
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['in-app-notifications'] })
    },
  })

  const filtered = items.filter((n) => {
    if (tab === 'unread') return !n.read
    if (tab === 'announcement') return n.category === 'announcement'
    if (tab === 'security') return n.category === 'security'
    return true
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
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type='button'
          title={unreadCount > 0 ? `有 ${unreadCount} 条未读通知` : '站内通知与公告'}
          aria-label='打开站内通知与公告'
          className='relative inline-flex h-8.5 w-8.5 items-center justify-center rounded-lg border border-border bg-card/85 text-muted-foreground shadow-2xs transition-colors hover:border-primary/40 hover:text-foreground cursor-pointer'
        >
          <Bell className='size-4' />
          {unreadCount > 0 && (
            <span className='absolute -top-1 -right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-red-500 px-1 text-[10px] font-bold leading-none text-white shadow-xs'>
              {unreadCount > 99 ? '99+' : unreadCount}
            </span>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent align='end' className='w-[360px] max-w-[92vw] p-0 overflow-hidden rounded-xl'>
        <div className='flex items-center justify-between border-b px-3.5 py-2.5'>
          <div className='flex items-center gap-2'>
            <span className='text-sm font-semibold'>通知与公告</span>
            {unreadCount > 0 && (
              <span className='rounded-full bg-red-500/12 px-1.5 py-0.5 text-[10.5px] font-semibold text-red-600 dark:text-red-400'>
                {unreadCount} 未读
              </span>
            )}
          </div>
          <div className='flex items-center gap-1'>
            {profile?.is_admin && (
              <Button
                variant='ghost'
                size='sm'
                className='h-7 px-2 text-xs'
                onClick={() => setComposeOpen((v) => !v)}
              >
                {composeOpen ? <X className='size-3.5 mr-1' /> : <Megaphone className='size-3.5 mr-1' />}
                {composeOpen ? '收起' : '发公告'}
              </Button>
            )}
            {unreadCount > 0 && (
              <Button
                variant='ghost'
                size='sm'
                className='h-7 px-2 text-xs text-muted-foreground'
                disabled={markReadMutation.isPending}
                onClick={() => markReadMutation.mutate({ all: true })}
              >
                <CheckCheck className='size-3.5 mr-1' />
                全部已读
              </Button>
            )}
          </div>
        </div>

        {composeOpen && profile?.is_admin && (
          <div className='border-b bg-muted/30 p-3 space-y-2'>
            <Input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder='公告标题（如：今晚节点维护说明）'
              className='h-8 text-xs'
              maxLength={80}
            />
            <textarea
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder='公告详情（将同步展示在 Web 站内与在线桌面客户端）…'
              rows={2}
              maxLength={500}
              className='w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-xs outline-none focus:ring-1 focus:ring-ring'
            />
            <div className='flex items-center justify-between'>
              <div className='flex items-center gap-1.5 text-xs'>
                <button
                  type='button'
                  onClick={() => setLevel('info')}
                  className={`rounded-md px-2 py-0.5 border text-[11px] cursor-pointer ${
                    level === 'info' ? 'border-primary bg-primary/10 text-primary font-medium' : 'border-border text-muted-foreground'
                  }`}
                >
                  普通公告
                </button>
                <button
                  type='button'
                  onClick={() => setLevel('warn')}
                  className={`rounded-md px-2 py-0.5 border text-[11px] cursor-pointer ${
                    level === 'warn' ? 'border-amber-500 bg-amber-500/12 text-amber-600 font-medium' : 'border-border text-muted-foreground'
                  }`}
                >
                  重要提醒
                </button>
              </div>
              <Button
                size='sm'
                className='h-7 px-2.5 text-xs'
                disabled={!title.trim() || broadcastMutation.isPending}
                onClick={() => broadcastMutation.mutate()}
              >
                <Send className='size-3 mr-1' />
                {broadcastMutation.isPending ? '发送中…' : '发布全员'}
              </Button>
            </div>
          </div>
        )}

        <div className='flex items-center justify-between border-b px-3 py-1.5 bg-muted/20'>
          <div className='flex items-center gap-1'>
            {(
              [
                ['all', '全部'],
                ['unread', '未读'],
                ['announcement', '公告'],
                ['security', '安全'],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type='button'
                onClick={() => setTab(k)}
                className={`rounded-md px-2 py-0.5 text-[11.5px] transition-colors cursor-pointer ${
                  tab === k
                    ? 'bg-background font-semibold text-foreground shadow-2xs border border-border/70'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          {browserPerm === 'default' && (
            <button
              type='button'
              onClick={() => void requestBrowserNotify()}
              className='text-[11px] text-primary hover:underline cursor-pointer'
            >
              开启桌面提醒
            </button>
          )}
        </div>

        <div className='max-h-[360px] overflow-y-auto divide-y'>
          {filtered.length === 0 ? (
            <div className='py-10 text-center text-xs text-muted-foreground'>
              暂无{tab === 'unread' ? '未读' : ''}通知记录
            </div>
          ) : (
            filtered.map((n) => {
              const meta = categoryMeta(n.category)
              const Icon = meta.Icon
              const target = notificationTarget(n, Boolean(profile?.is_admin))
              return (
                <div
                  key={n.id}
                  onClick={() => {
                    if (!n.read) markReadMutation.mutate({ id: n.id })
                    if (target) {
                      setOpen(false)
                      target.prepare?.()
                      void navigate({ to: target.to as never })
                    }
                  }}
                  className={`group px-3.5 py-2.5 transition-colors cursor-pointer hover:bg-muted/40 ${
                    !n.read ? 'bg-primary/[0.03]' : ''
                  }`}
                >
                  <div className='flex items-start justify-between gap-2'>
                    <div className='flex items-center gap-1.5 min-w-0'>
                      {!n.read && (
                        <span className='size-1.5 shrink-0 rounded-full bg-red-500' />
                      )}
                      <span
                        className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold shrink-0 ${meta.cls}`}
                      >
                        <Icon className='size-2.5' />
                        {meta.label}
                      </span>
                      <span className='truncate text-xs font-semibold text-foreground'>
                        {n.title}
                      </span>
                    </div>
                    <div className='flex items-center gap-1 shrink-0'>
                      <span className='text-[10.5px] text-muted-foreground whitespace-nowrap'>
                        {fmtRelativeTime(n.created_at)}
                      </span>
                      {profile?.is_admin && (
                        <button
                          type='button'
                          title='删除此通知'
                          onClick={(e) => {
                            e.stopPropagation()
                            deleteMutation.mutate(n.id)
                          }}
                          className='opacity-0 group-hover:opacity-100 p-0.5 text-muted-foreground hover:text-destructive transition-opacity cursor-pointer'
                        >
                          <Trash2 className='size-3' />
                        </button>
                      )}
                    </div>
                  </div>
                  {n.body && (
                    <p className='mt-1 text-[11.5px] leading-relaxed text-muted-foreground whitespace-pre-line break-words'>
                      {n.body}
                    </p>
                  )}
                  {target && (
                    <span className='mt-1 inline-block text-[11.5px] font-medium text-primary group-hover:underline'>
                      {target.label} →
                    </span>
                  )}
                </div>
              )
            })
          )}
        </div>

        <div className='border-t bg-muted/20 px-3 py-2 flex items-center justify-between'>
          <span className='text-[11px] text-muted-foreground'>
            {items.length >= 40 ? '弹窗仅展示最新 40 条' : `共 ${items.length} 条`}
          </span>
          <button
            type='button'
            onClick={() => {
              setOpen(false)
              void navigate({ to: '/notifications' as never })
            }}
            className='text-xs font-semibold text-primary hover:underline cursor-pointer'
          >
            查看全部通知与告警 →
          </button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
