import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute, redirect } from '@tanstack/react-router'
import { toast } from 'sonner'
import { DataTable, type DataTableColumn } from '@/components/data-table'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Checkbox } from '@/components/ui/checkbox'
import { Badge } from '@/components/ui/badge'
import { api } from '@/lib/api'
import { handleServerError } from '@/lib/handle-server-error'
import { profileQueryFn } from '@/lib/profile'
import { useAuthStore } from '@/stores/auth-store'
import { Pencil, RefreshCw, ShieldAlert, ShieldCheck } from 'lucide-react'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useNowSec } from '@/hooks/use-now-sec'

// @ts-ignore - retained simple route definition
export const Route = createFileRoute('/users')({
  beforeLoad: () => {
    const token = useAuthStore.getState().auth.accessToken
    if (!token) {
      throw redirect({ to: '/' })
    }
  },
  component: UsersPage,
})

type UserRow = {
  username: string
  email: string
  nickname: string
  role: string
  is_active: boolean
  remark: string
  custom_user_short_code?: string
  // 订阅获取开关:on / off;限时打开时 subscription_fetch_until 为到期时刻(unix 秒)
  subscription_fetch?: string
  subscription_fetch_until?: number
  // 订阅安全与设备授权策略
  sub_auth_mode?: 'monitored' | 'strict' | string
  max_devices?: number
  max_ips_24h?: number
  auto_block_excess?: boolean
  naked_allow_until?: number
  authorized_desktop_count?: number
  authorized_mobile_count?: number
  unique_ip_count_24h?: number
  blocked_pulls_24h?: number
  risk_level?: 'ok' | 'warn' | 'high' | string
  risk_reasons?: string[]
  two_factor_enabled?: boolean
  passkey_count?: number
}

type SubscriptionPolicyPayload = {
  username: string
  sub_auth_mode?: 'monitored' | 'strict'
  max_devices?: number
  max_ips_24h?: number
  auto_block_excess?: boolean
  naked_open_seconds?: number
}

// /api/subscriptions 返回的订阅文件条目；这里只声明用户分配弹窗实际用到的字段
type SubscriptionOption = {
  id: number
  name: string
  description?: string
}

type SubscriptionFetchPayload = {
  username: string
  enabled: boolean
  duration_seconds?: number
}

type ResetState = {
  username: string
  password: string
}

type CreateState = {
  username: string
  email: string
  nickname: string
  password: string
  remark: string
  subscriptionIds: number[]
}

type SubscriptionManageState = {
  username: string
  selectedIds: number[]
  initialized: boolean
}

// 限时打开可选时长,后端限制 60 秒 ~ 7 天
const SUBSCRIPTION_FETCH_DURATIONS = [
  { label: '10 分钟', seconds: 600 },
  { label: '1 小时', seconds: 3600 },
  { label: '1 天', seconds: 86400 },
  { label: '7 天', seconds: 7 * 86400 },
]

const formatFetchUntil = (until: number) =>
  new Date(until * 1000).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })

function SubscriptionSecurityControl({
  user,
  pending,
  resettingToken,
  onSavePolicy,
  onResetToken,
}: {
  user: UserRow
  pending: boolean
  resettingToken: boolean
  onSavePolicy: (payload: SubscriptionPolicyPayload) => void
  onResetToken: (username: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState<'monitored' | 'strict'>(
    user.sub_auth_mode === 'strict' ? 'strict' : 'monitored'
  )
  const [maxDevices, setMaxDevices] = useState(String(user.max_devices ?? 5))
  const [maxIPs, setMaxIPs] = useState(String(user.max_ips_24h ?? 3))
  const [autoBlock, setAutoBlock] = useState(Boolean(user.auto_block_excess))
  const [confirmReset, setConfirmReset] = useState(false)
  const nowSec = useNowSec()

  useEffect(() => {
    if (!open) return
    setMode(user.sub_auth_mode === 'strict' ? 'strict' : 'monitored')
    setMaxDevices(String(user.max_devices ?? 5))
    setMaxIPs(String(user.max_ips_24h ?? 3))
    setAutoBlock(Boolean(user.auto_block_excess))
    setConfirmReset(false)
  }, [open, user.sub_auth_mode, user.max_devices, user.max_ips_24h, user.auto_block_excess])

  const isStrict = user.sub_auth_mode === 'strict'
  const deskCnt = user.authorized_desktop_count ?? 0
  const mobCnt = user.authorized_mobile_count ?? 0
  const totalDev = deskCnt + mobCnt
  const devQuota = user.max_devices ?? 5
  const ips24h = user.unique_ip_count_24h ?? 0
  const blocked24h = user.blocked_pulls_24h ?? 0
  const risk = user.risk_level ?? 'ok'
  const nakedUntil = user.naked_allow_until ?? 0
  const nakedTempOpen = isStrict && nakedUntil > nowSec

  const saveDraft = () => {
    const md = Math.max(0, Math.min(100, parseInt(maxDevices, 10) || 0))
    const mi = Math.max(0, Math.min(100, parseInt(maxIPs, 10) || 0))
    onSavePolicy({
      username: user.username,
      sub_auth_mode: mode,
      max_devices: md,
      max_ips_24h: mi,
      auto_block_excess: autoBlock,
    })
    setOpen(false)
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type='button'
          className='inline-flex flex-col items-start gap-1 rounded-lg border border-transparent px-2 py-1 text-left transition hover:border-border hover:bg-muted/60'
        >
          <div className='flex items-center gap-1.5'>
            <span
              className={
                isStrict
                  ? 'inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300'
                  : 'inline-flex items-center gap-1 rounded-full bg-sky-500/12 px-2 py-0.5 text-[11px] font-medium text-sky-700 dark:text-sky-300'
              }
            >
              <ShieldCheck className='h-3 w-3' />
              {isStrict ? '严格授权' : '监控模式'}
            </span>
            {risk !== 'ok' && (
              <span
                className={
                  risk === 'high'
                    ? 'inline-flex items-center gap-0.5 rounded-full bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-rose-700 dark:text-rose-300'
                    : 'inline-flex items-center gap-0.5 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300'
                }
              >
                <ShieldAlert className='h-3 w-3' />
                {risk === 'high' ? '疑似共享' : '有拦截'}
              </span>
            )}
          </div>
          <div className='text-[11px] text-muted-foreground tabular-nums'>
            设备 {totalDev}/{devQuota > 0 ? devQuota : '∞'} · 24h {ips24h} IP
            {blocked24h > 0 ? ` · 拦截 ${blocked24h}` : ''}
          </div>
        </button>
      </PopoverTrigger>
      <PopoverContent className='w-80 space-y-3 p-3.5' align='start'>
        <div className='flex items-center justify-between'>
          <div className='text-sm font-semibold'>订阅防共享策略 · {user.username}</div>
          <span className='text-xs text-muted-foreground'>
            桌面 {deskCnt} · 手机 {mobCnt}
          </span>
        </div>

        {(user.risk_reasons?.length ?? 0) > 0 && (
          <div className='rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-xs text-rose-700 dark:text-rose-300'>
            {user.risk_reasons!.join('；')}
          </div>
        )}

        <div className='space-y-1.5'>
          <Label className='text-xs'>订阅鉴权模式</Label>
          <div className='grid grid-cols-2 gap-1.5'>
            <button
              type='button'
              className={
                'rounded-md border px-2.5 py-1.5 text-left text-xs transition ' +
                (mode === 'strict'
                  ? 'border-emerald-500 bg-emerald-500/10 font-medium text-emerald-700 dark:text-emerald-300'
                  : 'border-border text-muted-foreground hover:bg-muted/50')
              }
              onClick={() => setMode('strict')}
            >
              <div>严格设备授权</div>
              <div className='text-[10px] opacity-80'>仅限灵域客户端与已登记手机</div>
            </button>
            <button
              type='button'
              className={
                'rounded-md border px-2.5 py-1.5 text-left text-xs transition ' +
                (mode === 'monitored'
                  ? 'border-sky-500 bg-sky-500/10 font-medium text-sky-700 dark:text-sky-300'
                  : 'border-border text-muted-foreground hover:bg-muted/50')
              }
              onClick={() => setMode('monitored')}
            >
              <div>兼容监控模式</div>
              <div className='text-[10px] opacity-80'>允许裸链，按 24h IP 监控预警</div>
            </button>
          </div>
        </div>

        <div className='grid grid-cols-2 gap-2.5'>
          <div className='space-y-1'>
            <Label className='text-xs'>最大授权设备数</Label>
            <Input
              type='number'
              min={0}
              max={100}
              value={maxDevices}
              onChange={(e) => setMaxDevices(e.target.value)}
              className='h-8 text-xs'
            />
            <div className='text-[10px] text-muted-foreground'>0 = 不限（推荐 3~5）</div>
          </div>
          <div className='space-y-1'>
            <Label className='text-xs'>24h 独立 IP 阈值</Label>
            <Input
              type='number'
              min={0}
              max={100}
              value={maxIPs}
              onChange={(e) => setMaxIPs(e.target.value)}
              className='h-8 text-xs'
            />
            <div className='text-[10px] text-muted-foreground'>超限触发疑似共享告警</div>
          </div>
        </div>

        {mode === 'monitored' && (
          <div className='flex items-center justify-between rounded-lg border px-2.5 py-2'>
            <div>
              <div className='text-xs font-medium'>24h IP 超限自动拦截</div>
              <div className='text-[10px] text-muted-foreground'>
                超出阈值的新公网 IP 直接返回 403
              </div>
            </div>
            <Switch checked={autoBlock} onCheckedChange={setAutoBlock} />
          </div>
        )}

        {isStrict && (
          <div className='flex items-center justify-between rounded-lg border bg-muted/40 px-2.5 py-2'>
            <div className='text-[11px]'>
              {nakedTempOpen ? (
                <span className='font-medium text-amber-600 dark:text-amber-400'>
                  裸链临时放行至 {formatFetchUntil(nakedUntil)}
                </span>
              ) : (
                <span className='text-muted-foreground'>需导入第三方客户端？</span>
              )}
            </div>
            {nakedTempOpen ? (
              <Button
                size='sm'
                variant='outline'
                className='h-6 px-2 text-[11px]'
                disabled={pending}
                onClick={() =>
                  onSavePolicy({ username: user.username, naked_open_seconds: 0 })
                }
              >
                立即关闭
              </Button>
            ) : (
              <Button
                size='sm'
                variant='outline'
                className='h-6 px-2 text-[11px]'
                disabled={pending}
                onClick={() =>
                  onSavePolicy({ username: user.username, naked_open_seconds: 600 })
                }
              >
                临时放行 10 分钟
              </Button>
            )}
          </div>
        )}

        <div className='flex items-center justify-between border-t pt-2.5'>
          {confirmReset ? (
            <div className='flex items-center gap-1.5'>
              <Button
                size='sm'
                variant='destructive'
                className='h-7 px-2 text-xs'
                disabled={resettingToken}
                onClick={() => {
                  onResetToken(user.username)
                  setConfirmReset(false)
                }}
              >
                确认作废旧裸链
              </Button>
              <Button
                size='sm'
                variant='ghost'
                className='h-7 px-2 text-xs'
                onClick={() => setConfirmReset(false)}
              >
                取消
              </Button>
            </div>
          ) : (
            <Button
              size='sm'
              variant='ghost'
              className='h-7 px-2 text-xs text-rose-600 hover:text-rose-700'
              disabled={resettingToken}
              onClick={() => setConfirmReset(true)}
            >
              <RefreshCw className='mr-1 h-3 w-3' />
              重置裸链 Token
            </Button>
          )}
          <Button size='sm' className='h-7 px-3 text-xs' disabled={pending} onClick={saveDraft}>
            保存策略
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}

// 订阅获取开关:关掉后该用户的所有订阅链接一律 403;限时打开到期自动回到关闭。
function SubscriptionFetchControl({
  user,
  pending,
  onChange,
}: {
  user: UserRow
  pending: boolean
  onChange: (payload: SubscriptionFetchPayload) => void
}) {
  const [open, setOpen] = useState(false)
  const enabled = user.subscription_fetch !== 'off'
  const until = user.subscription_fetch_until ?? 0
  return (
    <div className='flex items-center gap-2'>
      <Switch
        checked={enabled}
        disabled={pending}
        onCheckedChange={(checked) => onChange({ username: user.username, enabled: checked })}
      />
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button variant='ghost' size='sm' className='h-7 px-2 text-xs' disabled={pending}>
            {enabled && until > 0 ? (
              <span className='text-muted-foreground'>{formatFetchUntil(until)} 自动关</span>
            ) : (
              '限时打开'
            )}
          </Button>
        </PopoverTrigger>
        <PopoverContent className='w-40 p-2' align='start'>
          <div className='space-y-1'>
            <Label className='text-xs'>限时打开，到期自动关闭</Label>
            {SUBSCRIPTION_FETCH_DURATIONS.map((item) => (
              <Button
                key={item.seconds}
                size='sm'
                variant='outline'
                className='h-7 w-full text-xs'
                disabled={pending}
                onClick={() => {
                  onChange({ username: user.username, enabled: true, duration_seconds: item.seconds })
                  setOpen(false)
                }}
              >
                {item.label}
              </Button>
            ))}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  )
}

const generatePassword = (length = 12) => {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'
  return Array.from({ length }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('')
}

function UsersPage() {
  const { auth } = useAuthStore()
  const queryClient = useQueryClient()
  const [resetState, setResetState] = useState<ResetState | null>(null)
  const [reset2FAUsername, setReset2FAUsername] = useState<string | null>(null)
  const [deleteUsername, setDeleteUsername] = useState<string | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [createState, setCreateState] = useState<CreateState>({
    username: '',
    email: '',
    nickname: '',
    password: generatePassword(),
    remark: '',
    subscriptionIds: [],
  })
  const [subscriptionManageState, setSubscriptionManageState] = useState<SubscriptionManageState | null>(null)
  const [remarkEditState, setRemarkEditState] = useState<{ username: string; remark: string } | null>(null)
  const [customCodeEditUser, setCustomCodeEditUser] = useState<string | null>(null)
  const [customCodeInput, setCustomCodeInput] = useState('')

  const { data: profile, isLoading: profileLoading, isError: profileError } = useQuery({
    queryKey: ['profile'],
    queryFn: profileQueryFn,
    enabled: Boolean(auth.accessToken),
    staleTime: 5 * 60 * 1000,
  })

  const isAdmin = Boolean(profile?.is_admin)

  const usersQuery = useQuery({
    queryKey: ['admin-users'],
    queryFn: async () => {
      const response = await api.get('/api/admin/users')
      return response.data as { users: UserRow[] }
    },
    enabled: Boolean(isAdmin && auth.accessToken),
    staleTime: 30 * 1000,
  })

  const subscriptionsQuery = useQuery({
    queryKey: ['admin-all-subscriptions'],
    queryFn: async () => {
      const response = await api.get('/api/subscriptions')
      return (response.data?.subscriptions ?? []) as SubscriptionOption[]
    },
    enabled: Boolean(isAdmin && auth.accessToken),
    staleTime: 60 * 1000,
  })

  const userSubscriptionsQuery = useQuery({
    queryKey: ['user-subscriptions', subscriptionManageState?.username],
    queryFn: async () => {
      if (!subscriptionManageState?.username) return { subscription_ids: [] }
      const response = await api.get(`/api/admin/users/${subscriptionManageState.username}/subscriptions`)
      return response.data as { subscription_ids: number[] }
    },
    enabled: Boolean(subscriptionManageState?.username && isAdmin && auth.accessToken),
    staleTime: 30 * 1000,
  })

  const statusMutation = useMutation({
    mutationFn: async (payload: { username: string; is_active: boolean }) => {
      await api.post('/api/admin/users/status', payload)
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin-users'] })
      toast.success('用户状态已更新')
    },
    onError: handleServerError,
  })

  const resetMutation = useMutation({
    mutationFn: async (payload: ResetState) => {
      const response = await api.post('/api/admin/users/reset-password', {
        username: payload.username,
        new_password: payload.password,
      })
      return response.data as { username: string; password: string }
    },
    onSuccess: (data) => {
      toast.success('密码已重置')
      queryClient.invalidateQueries({ queryKey: ['admin-users'] })
      setResetState(null)

      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(data.password).catch(() => null)
      }
    },
    onError: (error) => {
      handleServerError(error)
    },
  })

  const deleteMutation = useMutation({
    mutationFn: async (username: string) => {
      await api.post('/api/admin/users/delete', { username })
    },
    onSuccess: () => {
      toast.success('用户已删除')
      queryClient.invalidateQueries({ queryKey: ['admin-users'] })
      setDeleteUsername(null)
    },
    onError: (error) => {
      handleServerError(error)
    },
  })

  const reset2FAMutation = useMutation({
    mutationFn: async (username: string) => {
      await api.post('/api/admin/users/reset-2fa', { username })
    },
    onSuccess: () => {
      toast.success('已重置该用户的 2FA 绑定，下次登录将重新引导绑定')
      queryClient.invalidateQueries({ queryKey: ['admin-users'] })
      setReset2FAUsername(null)
    },
    onError: (error) => {
      handleServerError(error)
    },
  })

  const createMutation = useMutation({
    mutationFn: async (payload: CreateState) => {
      // 创建用户
      const response = await api.post('/api/admin/users/create', {
        username: payload.username,
        email: payload.email,
        nickname: payload.nickname,
        password: payload.password,
        remark: payload.remark,
      })
      const userData = response.data as { username: string; email: string; nickname: string; role: string; password: string }

      // 如果选择了订阅，分配给用户
      if (payload.subscriptionIds.length > 0) {
        await api.put(`/api/admin/users/${userData.username}/subscriptions`, {
          subscription_ids: payload.subscriptionIds,
        })
      }

      return userData
    },
    onSuccess: (data) => {
      toast.success('用户已创建，初始密码已复制')
      queryClient.invalidateQueries({ queryKey: ['admin-users'] })
      setCreateOpen(false)
      setCreateState({ username: '', email: '', nickname: '', password: generatePassword(), remark: '', subscriptionIds: [] })

      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(data.password).catch(() => null)
      }
    },
    onError: (error) => {
      handleServerError(error)
    },
  })

  const updateSubscriptionsMutation = useMutation({
    mutationFn: async (payload: { username: string; subscription_ids: number[] }) => {
      await api.put(`/api/admin/users/${payload.username}/subscriptions`, {
        subscription_ids: payload.subscription_ids,
      })
    },
    onSuccess: (_, variables) => {
      toast.success('订阅已更新')
      queryClient.invalidateQueries({ queryKey: ['user-subscriptions', variables.username] })
      setSubscriptionManageState(null)
    },
    onError: handleServerError,
  })

  const remarkMutation = useMutation({
    mutationFn: async (payload: { username: string; remark: string }) => {
      await api.post('/api/admin/users/remark', payload)
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin-users'] })
      toast.success('备注已更新')
      setRemarkEditState(null)
    },
    onError: handleServerError,
  })

  const customCodeMutation = useMutation({
    mutationFn: async (payload: { username: string; custom_short_code: string }) => {
      await api.post('/api/admin/users/custom-short-code', payload)
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin-users'] })
      queryClient.invalidateQueries({ queryKey: ['user-subscriptions'] })
      toast.success('自定义连接已更新')
      setCustomCodeEditUser(null)
      setCustomCodeInput('')
    },
    onError: handleServerError,
  })

  const subscriptionFetchMutation = useMutation({
    mutationFn: async (payload: SubscriptionFetchPayload) => {
      await api.post('/api/admin/users/subscription-fetch', payload)
    },
    onSuccess: (_, payload) => {
      queryClient.invalidateQueries({ queryKey: ['admin-users'] })
      toast.success(payload.enabled ? '订阅获取已打开' : '订阅获取已关闭，该用户的订阅链接将被拒绝')
    },
    onError: handleServerError,
  })

  const subscriptionPolicyMutation = useMutation({
    mutationFn: async (payload: SubscriptionPolicyPayload) => {
      const res = await api.post('/api/admin/users/subscription-policy', payload)
      return res.data
    },
    onSuccess: (_, payload) => {
      queryClient.invalidateQueries({ queryKey: ['admin-users'] })
      if (payload.naked_open_seconds && payload.naked_open_seconds > 0) {
        toast.success('已临时放行该用户裸订阅链接 10 分钟（到期自动恢复严格拦截）')
      } else if (payload.naked_open_seconds === 0) {
        toast.success('已立即关闭临时放行窗口')
      } else {
        toast.success('订阅防共享与设备配额策略已保存')
      }
    },
    onError: handleServerError,
  })

  const resetUserTokenMutation = useMutation({
    mutationFn: async (username: string) => {
      const res = await api.post('/api/admin/users/reset-token', { username })
      return res.data as { message?: string }
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['admin-users'] })
      toast.success(data?.message || '已重置用户明文订阅链接 Token')
    },
    onError: handleServerError,
  })

  const toggleSubscriptionSelection = (id: number, nextState?: boolean) => {
    setSubscriptionManageState((prev) => {
      if (!prev) return prev
      const alreadySelected = prev.selectedIds.includes(id)
      const shouldSelect = typeof nextState === 'boolean' ? nextState : !alreadySelected
      if (shouldSelect === alreadySelected) {
        if (!prev.initialized) {
          return { ...prev, initialized: true }
        }
        return prev
      }
      const selectedIds = shouldSelect
        ? [...prev.selectedIds, id]
        : prev.selectedIds.filter((existingId) => existingId !== id)
      return { ...prev, selectedIds, initialized: true }
    })
  }

  const users = useMemo(() => usersQuery.data?.users ?? [], [usersQuery.data])

  useEffect(() => {
    if (!subscriptionManageState || subscriptionManageState.initialized) return
    if (!userSubscriptionsQuery.isSuccess) return
    const serverIds = userSubscriptionsQuery.data?.subscription_ids ?? []
    setSubscriptionManageState((prev) => {
      if (!prev || prev.initialized || prev.username !== subscriptionManageState.username) {
        return prev
      }
      return { ...prev, selectedIds: serverIds, initialized: true }
    })
  }, [subscriptionManageState, userSubscriptionsQuery.isSuccess, userSubscriptionsQuery.data])

  if (profileLoading) {
    return (
      <div className='min-h-svh bg-background'>
        <main className='mx-auto w-full max-w-5xl px-4 py-8 sm:px-6 pt-24'>
          <Card className='shadow-none border-dashed'>
            <CardHeader>
              <CardTitle>加载中…</CardTitle>
              <CardDescription>正在获取管理员信息，请稍候。</CardDescription>
            </CardHeader>
            <CardContent>
              <div className='space-y-3'>
                <div className='h-10 w-full rounded-md bg-muted animate-pulse' />
                <div className='h-10 w-full rounded-md bg-muted animate-pulse' />
                <div className='h-10 w-full rounded-md bg-muted animate-pulse' />
              </div>
            </CardContent>
          </Card>
        </main>
      </div>
    )
  }

  if (!isAdmin || profileError) {
    return (
      <div className='min-h-svh bg-background'>
        <main className='mx-auto flex w-full max-w-3xl flex-col items-center justify-center gap-4 px-4 py-20 text-center sm:px-6 pt-24'>
          <Card className='w-full shadow-none border-dashed'>
            <CardHeader>
              <CardTitle>权限不足</CardTitle>
              <CardDescription>只有管理员可以访问用户管理页面。</CardDescription>
            </CardHeader>
          </Card>
        </main>
      </div>
    )
  }

  return (
    <div className='min-h-svh bg-background'>
      <main className='mx-auto w-full max-w-7xl px-4 py-8 sm:px-6 pt-24'>
        <section className='space-y-3'>
          <h1 className='text-3xl font-semibold tracking-tight'>用户管理</h1>
          <p className='text-muted-foreground'>查看系统用户，调整启用状态并重置密码。</p>
        </section>

        <Card className='mt-8'>
          <CardHeader>
            <div className='flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between'>
              <div>
                <CardTitle>账号列表</CardTitle>
                <CardDescription>仅管理员可更改用户状态或重置密码。</CardDescription>
              </div>
              <Button
                size='sm'
                onClick={() => {
                  setCreateState({ username: '', email: '', nickname: '', password: generatePassword(), remark: '', subscriptionIds: [] })
                  setCreateOpen(true)
                }}
              >
                新增用户
              </Button>
            </div>
          </CardHeader>
          <CardContent>
            <DataTable
              data={users}
              getRowKey={(user) => user.username}
              emptyText='当前没有可显示的用户'

              columns={[
                {
                  header: '用户名',
                  cell: (user) => user.username,
                  cellClassName: 'font-medium',
                },
                {
                  header: '昵称',
                  cell: (user) => user.nickname || '—',
                },
                {
                  header: '邮箱',
                  cell: (user) => (
                    <span className='block max-w-[165px] truncate' title={user.email || undefined}>
                      {user.email || '—'}
                    </span>
                  ),
                  cellClassName: 'text-muted-foreground',
                },
                {
                  header: '备注',
                  cell: (user) => (
                    <div className='flex items-center gap-1.5'>
                      <span className='truncate max-w-[88px]' title={user.remark}>{user.remark || '—'}</span>
                      <Button
                        variant='ghost'
                        size='icon'
                        className='h-6 w-6 shrink-0'
                        onClick={() => setRemarkEditState({ username: user.username, remark: user.remark || '' })}
                      >
                        <Pencil className='h-3 w-3' />
                      </Button>
                    </div>
                  ),
                },
                {
                  header: '自定义连接',
                  cell: (user) => {
                    const code = user.custom_user_short_code || ''
                    return (
                      <Popover
                        open={customCodeEditUser === user.username}
                        onOpenChange={(open) => {
                          if (open) {
                            setCustomCodeEditUser(user.username)
                            setCustomCodeInput(code)
                          } else {
                            setCustomCodeEditUser(null)
                          }
                        }}
                      >
                        <PopoverTrigger asChild>
                          <Button variant='ghost' size='sm' className='h-7 px-1.5 font-mono text-xs'>
                            {code ? (
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <span>{code.length > 6 ? code.slice(0, 6) + '…' : code}</span>
                                </TooltipTrigger>
                                {code.length > 6 && <TooltipContent>{code}</TooltipContent>}
                              </Tooltip>
                            ) : (
                              <span className='text-muted-foreground'>设置</span>
                            )}
                          </Button>
                        </PopoverTrigger>
                        <PopoverContent className='w-64 p-3' align='start'>
                          <div className='space-y-2'>
                            <Label className='text-xs'>自定义用户连接</Label>
                            <Input
                              value={customCodeInput}
                              onChange={(e) => setCustomCodeInput(e.target.value.replace(/[^a-zA-Z0-9]/g, ''))}
                              placeholder='仅字母数字，留空清除'
                              className='h-8 text-xs font-mono'
                            />
                            <div className='flex gap-2'>
                              <Button
                                size='sm'
                                className='h-7 flex-1 text-xs'
                                disabled={customCodeMutation.isPending}
                                onClick={() => customCodeMutation.mutate({ username: user.username, custom_short_code: customCodeInput })}
                              >
                                保存
                              </Button>
                              {code && (
                                <Button
                                  size='sm'
                                  variant='outline'
                                  className='h-7 text-xs'
                                  disabled={customCodeMutation.isPending}
                                  onClick={() => customCodeMutation.mutate({ username: user.username, custom_short_code: '' })}
                                >
                                  清除
                                </Button>
                              )}
                            </div>
                          </div>
                        </PopoverContent>
                      </Popover>
                    )
                  },
                },
                {
                  header: '角色',
                  cell: (user) => {
                    const isAdminRow = user.role === 'admin'
                    return (
                      <span
                        className={
                          isAdminRow
                            ? 'inline-flex items-center rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary'
                            : 'inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground'
                        }
                      >
                        {isAdminRow ? '管理员' : '普通用户'}
                      </span>
                    )
                  },
                  headerClassName: 'text-center',
                  cellClassName: 'text-center',
                },
                {
                  header: '状态',
                  cell: (user) => {
                    const isSelf = user.username === profile?.username
                    const isAdminRow = user.role === 'admin'
                    return (
                      <Switch
                        checked={user.is_active}
                        disabled={statusMutation.isPending || isSelf || isAdminRow}
                        onCheckedChange={(checked) =>
                          statusMutation.mutate({
                            username: user.username,
                            is_active: checked,
                          })
                        }
                      />
                    )
                  },
                  headerClassName: 'text-center',
                  cellClassName: 'text-center',
                },
                {
                  header: '2FA',
                  cell: (user) => {
                    const hasTotp = Boolean(user.two_factor_enabled)
                    const pkCount = user.passkey_count ?? 0
                    const bound = hasTotp || pkCount > 0
                    const label =
                      hasTotp && pkCount > 0
                        ? `TOTP + ${pkCount} Passkey`
                        : hasTotp
                          ? '已绑 TOTP'
                          : pkCount > 0
                            ? `${pkCount} Passkey`
                            : '待绑定'
                    return (
                      <span
                        className={
                          bound
                            ? 'inline-flex items-center rounded-full bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-300'
                            : 'inline-flex items-center rounded-full bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300'
                        }
                      >
                        {label}
                      </span>
                    )
                  },
                  headerClassName: 'text-center',
                  cellClassName: 'text-center',
                },
                {
                  header: '订阅获取',
                  cell: (user) => (
                    <SubscriptionFetchControl
                      user={user}
                      pending={subscriptionFetchMutation.isPending}
                      onChange={(payload) => subscriptionFetchMutation.mutate(payload)}
                    />
                  ),
                },
                {
                  header: '设备与防共享',
                  cell: (user) => (
                    <SubscriptionSecurityControl
                      user={user}
                      pending={subscriptionPolicyMutation.isPending}
                      resettingToken={resetUserTokenMutation.isPending}
                      onSavePolicy={(payload) => subscriptionPolicyMutation.mutate(payload)}
                      onResetToken={(username) => resetUserTokenMutation.mutate(username)}
                    />
                  ),
                },
                {
                  header: '操作',
                  cell: (user) => {
                    const isAdminRow = user.role === 'admin'
                    return isAdminRow ? (
                      <span className='text-sm text-muted-foreground'>—</span>
                    ) : (
                      <div className='flex items-center justify-end gap-1.5'>
                        <Button
                          size='sm'
                          variant='outline'
                          className='h-7 px-2 text-xs'
                          disabled={resetMutation.isPending}
                          onClick={() =>
                            setResetState({
                              username: user.username,
                              password: generatePassword(),
                            })
                          }
                        >
                          重置密码
                        </Button>
                        {(user.two_factor_enabled || (user.passkey_count ?? 0) > 0) && (
                          <Button
                            size='sm'
                            variant='outline'
                            className='h-7 px-2 text-xs'
                            disabled={reset2FAMutation.isPending}
                            onClick={() => setReset2FAUsername(user.username)}
                          >
                            重置 2FA
                          </Button>
                        )}
                        <Button
                          size='sm'
                          variant='outline'
                          className='h-7 px-2 text-xs'
                          onClick={() =>
                            setSubscriptionManageState({
                              username: user.username,
                              selectedIds: [],
                              initialized: false,
                            })
                          }
                        >
                          管理订阅
                        </Button>
                        <Button
                          size='sm'
                          variant='destructive'
                          className='h-7 px-2 text-xs'
                          disabled={deleteMutation.isPending}
                          onClick={() => setDeleteUsername(user.username)}
                        >
                          删除
                        </Button>
                      </div>
                    )
                  },
                  headerClassName: 'text-right',
                  cellClassName: 'text-right',
                  width: '360px'
                }
              ] as DataTableColumn<UserRow>[]}

              mobileCard={{
                header: (user) => {
                  const isAdminRow = user.role === 'admin'
                  return (
                    <div>
                      <div className='flex items-center justify-between mb-1'>
                        <div className='font-medium text-sm'>{user.username}</div>
                        <Badge variant={isAdminRow ? 'default' : 'secondary'} className='text-xs'>
                          {isAdminRow ? '管理员' : '普通用户'}
                        </Badge>
                      </div>
                      {user.nickname && (
                        <div className='text-xs text-muted-foreground line-clamp-1'>{user.nickname}</div>
                      )}
                    </div>
                  )
                },
                fields: [
                  {
                    label: '邮箱',
                    value: (user) => <span className='break-all'>{user.email || '—'}</span>
                  },
                  {
                    label: '备注',
                    value: (user) => (
                      <div className='flex items-center gap-2'>
                        <span className='truncate'>{user.remark || '—'}</span>
                        <Button
                          variant='ghost'
                          size='icon'
                          className='h-6 w-6 shrink-0'
                          onClick={() => setRemarkEditState({ username: user.username, remark: user.remark || '' })}
                        >
                          <Pencil className='h-3 w-3' />
                        </Button>
                      </div>
                    )
                  },
                  {
                    label: '状态',
                    value: (user) => {
                      const isSelf = user.username === profile?.username
                      const isAdminRow = user.role === 'admin'
                      return (
                        <div className='flex items-center gap-2'>
                          <Switch
                            checked={user.is_active}
                            disabled={statusMutation.isPending || isSelf || isAdminRow}
                            onCheckedChange={(checked) =>
                              statusMutation.mutate({
                                username: user.username,
                                is_active: checked,
                              })
                            }
                          />
                          <span>{user.is_active ? '启用' : '禁用'}</span>
                        </div>
                      )
                    }
                  },
                  {
                    label: '订阅获取',
                    value: (user) => (
                      <SubscriptionFetchControl
                        user={user}
                        pending={subscriptionFetchMutation.isPending}
                        onChange={(payload) => subscriptionFetchMutation.mutate(payload)}
                      />
                    )
                  },
                  {
                    label: '设备与防共享',
                    value: (user) => (
                      <SubscriptionSecurityControl
                        user={user}
                        pending={subscriptionPolicyMutation.isPending}
                        resettingToken={resetUserTokenMutation.isPending}
                        onSavePolicy={(payload) => subscriptionPolicyMutation.mutate(payload)}
                        onResetToken={(username) => resetUserTokenMutation.mutate(username)}
                      />
                    )
                  }
                ],
                actions: (user) => {
                  const isAdminRow = user.role === 'admin'
                  return isAdminRow ? null : (
                    <>
                      <Button
                        variant='outline'
                        size='sm'
                        className='flex-1'
                        disabled={resetMutation.isPending}
                        onClick={() =>
                          setResetState({
                            username: user.username,
                            password: generatePassword(),
                          })
                        }
                      >
                        重置密码
                      </Button>
                      <Button
                        variant='outline'
                        size='sm'
                        className='flex-1'
                        onClick={() =>
                          setSubscriptionManageState({
                            username: user.username,
                            selectedIds: [],
                            initialized: false,
                          })
                        }
                      >
                        管理订阅
                      </Button>
                      <Button
                        variant='destructive'
                        size='sm'
                        className='flex-1'
                        disabled={deleteMutation.isPending}
                        onClick={() => setDeleteUsername(user.username)}
                      >
                        删除
                      </Button>
                    </>
                  )
                }
              }}
            />
          </CardContent>
        </Card>
      </main>

      <Dialog open={Boolean(reset2FAUsername)} onOpenChange={(open) => !open && setReset2FAUsername(null)}>
        <DialogContent className='sm:max-w-md'>
          <DialogHeader>
            <DialogTitle>重置用户双因素认证 (2FA)</DialogTitle>
          </DialogHeader>
          <p className='text-sm text-muted-foreground'>
            确认清空 <strong>{reset2FAUsername}</strong> 的验证器 (TOTP) 与 Passkey 绑定，并立即下线其当前会话吗？该用户下次登录时将被要求重新绑定 2FA。
          </p>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant='outline'>取消</Button>
            </DialogClose>
            <Button
              variant='destructive'
              disabled={reset2FAMutation.isPending}
              onClick={() => reset2FAUsername && reset2FAMutation.mutate(reset2FAUsername)}
            >
              {reset2FAMutation.isPending ? '重置中...' : '确认重置 2FA'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={createOpen} onOpenChange={(open) => setCreateOpen(open)}>
        <DialogContent className='sm:max-w-lg max-h-[90vh] overflow-y-auto'>
          <DialogHeader>
            <DialogTitle>新增用户</DialogTitle>
          </DialogHeader>
          <div className='space-y-4'>
            <div className='space-y-2'>
              <Label htmlFor='create-username'>用户名</Label>
              <Input
                id='create-username'
                value={createState.username}
                autoComplete='off'
                onChange={(event) =>
                  setCreateState((prev) => {
                    const value = event.target.value
                    const shouldSyncNickname = prev.nickname === '' || prev.nickname === prev.username
                    return {
                      ...prev,
                      username: value,
                      nickname: shouldSyncNickname ? value : prev.nickname,
                    }
                  })
                }
              />
            </div>
            <div className='space-y-2'>
              <Label htmlFor='create-email'>邮箱</Label>
              <Input
                id='create-email'
                type='email'
                value={createState.email}
                autoComplete='off'
                onChange={(event) =>
                  setCreateState((prev) => ({ ...prev, email: event.target.value }))
                }
              />
            </div>
            <div className='space-y-2'>
              <Label htmlFor='create-nickname'>昵称</Label>
              <Input
                id='create-nickname'
                value={createState.nickname}
                autoComplete='off'
                onChange={(event) =>
                  setCreateState((prev) => ({ ...prev, nickname: event.target.value }))
                }
              />
            </div>
            <div className='space-y-2'>
              <Label htmlFor='create-password'>初始密码</Label>
              <Input
                id='create-password'
                type='text'
                value={createState.password}
                onChange={(event) =>
                  setCreateState((prev) => ({ ...prev, password: event.target.value }))
                }
              />
              <p className='text-xs text-muted-foreground'>默认生成随机密码，可在创建前自行调整。</p>
            </div>
            <div className='space-y-2'>
              <Label htmlFor='create-remark'>备注（可选）</Label>
              <Input
                id='create-remark'
                value={createState.remark}
                placeholder='输入备注信息'
                autoComplete='off'
                onChange={(event) =>
                  setCreateState((prev) => ({ ...prev, remark: event.target.value }))
                }
              />
            </div>
            <div className='space-y-3'>
              <Label>分配订阅（可选）</Label>
              {subscriptionsQuery.isLoading ? (
                <div className='text-sm text-muted-foreground'>加载订阅列表...</div>
              ) : subscriptionsQuery.data && subscriptionsQuery.data.length > 0 ? (
                <div className='space-y-2 max-h-60 overflow-y-auto border rounded-md p-3'>
                  {subscriptionsQuery.data.map((sub) => (
                    <div key={sub.id} className='flex items-start space-x-3 py-2'>
                      <Checkbox
                        id={`create-sub-${sub.id}`}
                        checked={createState.subscriptionIds.includes(sub.id)}
                        onCheckedChange={(checked) => {
                          setCreateState((prev) => {
                            const newIds = checked
                              ? [...prev.subscriptionIds, sub.id]
                              : prev.subscriptionIds.filter((id) => id !== sub.id)
                            return { ...prev, subscriptionIds: newIds }
                          })
                        }}
                      />
                      <div className='grid gap-1.5 leading-none flex-1'>
                        <label
                          htmlFor={`create-sub-${sub.id}`}
                          className='text-sm font-medium leading-none cursor-pointer'
                        >
                          {sub.name}
                        </label>
                        {sub.description && (
                          <p className='text-sm text-muted-foreground'>{sub.description}</p>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className='text-sm text-muted-foreground'>暂无可用订阅</div>
              )}
            </div>
          </div>
          <DialogFooter className='gap-2'>
            <DialogClose asChild>
              <Button type='button' variant='outline' disabled={createMutation.isPending}>
                取消
              </Button>
            </DialogClose>
            <Button
              type='button'
              disabled={!createState.username || createMutation.isPending}
              onClick={() => createMutation.mutate(createState)}
            >
              {createMutation.isPending ? '创建中…' : '确认创建'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(resetState)} onOpenChange={(open) => (open ? null : setResetState(null))}>
        <DialogContent className='sm:max-w-md'>
          <DialogHeader>
            <DialogTitle>重置密码</DialogTitle>
          </DialogHeader>
          <div className='space-y-4'>
            <div className='space-y-2'>
              <Label>用户名</Label>
              <Input value={resetState?.username ?? ''} readOnly disabled />
            </div>
            <div className='space-y-2'>
              <Label htmlFor='new-password'>新密码</Label>
              <Input
                id='new-password'
                type='text'
                value={resetState?.password ?? ''}
                onChange={(event) =>
                  setResetState((prev) =>
                    prev
                      ? {
                          ...prev,
                          password: event.target.value,
                        }
                      : prev
                  )
                }
              />
              <p className='text-xs text-muted-foreground'>默认生成随机密码，可自行修改后确认。</p>
            </div>
          </div>
          <DialogFooter className='gap-2'>
            <DialogClose asChild>
              <Button type='button' variant='outline' disabled={resetMutation.isPending}>
                取消
              </Button>
            </DialogClose>
            <Button
              type='button'
              disabled={!resetState?.password || resetMutation.isPending}
              onClick={() => resetState && resetMutation.mutate(resetState)}
            >
              {resetMutation.isPending ? '重置中…' : '确认重置'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(subscriptionManageState)}
        onOpenChange={(open) => {
          if (!open) {
            setSubscriptionManageState(null)
          } else if (subscriptionManageState && userSubscriptionsQuery.data) {
            setSubscriptionManageState((prev) => {
              if (!prev) return prev
              return {
                ...prev,
                selectedIds: userSubscriptionsQuery.data?.subscription_ids ?? [],
                initialized: true,
              }
            })
          }
        }}
      >
        <DialogContent className='sm:max-w-lg'>
          <DialogHeader>
            <DialogTitle>管理订阅</DialogTitle>
          </DialogHeader>
          <div className='space-y-4'>
            <div className='space-y-2'>
              <Label>用户名</Label>
              <Input value={subscriptionManageState?.username ?? ''} readOnly disabled />
            </div>
            <div className='space-y-3'>
              <Label>可用订阅</Label>
              {subscriptionsQuery.isLoading ? (
                <div className='text-sm text-muted-foreground'>加载订阅列表...</div>
              ) : subscriptionsQuery.data && subscriptionsQuery.data.length > 0 ? (
                <div className='space-y-2 max-h-80 overflow-y-auto border rounded-md p-3'>
                  {subscriptionsQuery.data.map((sub) => {
                    const isChecked = subscriptionManageState?.selectedIds.includes(sub.id) ?? false
                    return (
                      <div
                        key={sub.id}
                        role='checkbox'
                        tabIndex={0}
                        aria-checked={isChecked}
                        aria-labelledby={`sub-${sub.id}-label`}
                        className='flex cursor-pointer items-start space-x-3 rounded-md px-3 py-2 transition hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background'
                        onClick={() => toggleSubscriptionSelection(sub.id)}
                        onKeyDown={(event) => {
                          if (event.target !== event.currentTarget) {
                            return
                          }
                          if (event.key === ' ' || event.key === 'Enter') {
                            event.preventDefault()
                            toggleSubscriptionSelection(sub.id)
                          }
                        }}
                      >
                        <div onClick={(event) => event.stopPropagation()} className='pt-0.5'>
                          <Checkbox
                            id={`sub-${sub.id}`}
                            checked={isChecked}
                            onCheckedChange={(checked) => toggleSubscriptionSelection(sub.id, checked === true)}
                          />
                        </div>
                        <div className='grid gap-1.5 leading-none flex-1'>
                          <label
                            id={`sub-${sub.id}-label`}
                            className='text-sm font-medium leading-none cursor-pointer'
                          >
                            {sub.name}
                          </label>
                          {sub.description && (
                            <p className='text-sm text-muted-foreground'>{sub.description}</p>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              ) : (
                <div className='text-sm text-muted-foreground'>暂无可用订阅</div>
              )}
            </div>
          </div>
          <DialogFooter className='gap-2'>
            <DialogClose asChild>
              <Button type='button' variant='outline' disabled={updateSubscriptionsMutation.isPending}>
                取消
              </Button>
            </DialogClose>
            <Button
              type='button'
              disabled={!subscriptionManageState || updateSubscriptionsMutation.isPending}
              onClick={() => {
                if (subscriptionManageState) {
                  updateSubscriptionsMutation.mutate({
                    username: subscriptionManageState.username,
                    subscription_ids: subscriptionManageState.selectedIds,
                  })
                }
              }}
            >
              {updateSubscriptionsMutation.isPending ? '保存中…' : '确认保存'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(deleteUsername)} onOpenChange={(open) => !open && setDeleteUsername(null)}>
        <DialogContent className='sm:max-w-md'>
          <DialogHeader>
            <DialogTitle>确认删除用户</DialogTitle>
          </DialogHeader>
          <div className='space-y-4'>
            <p className='text-sm text-muted-foreground'>
              确定要删除用户 <strong>{deleteUsername}</strong> 吗？此操作将删除该用户的所有数据，包括：
            </p>
            <ul className='list-disc list-inside text-sm text-muted-foreground space-y-1'>
              <li>用户账号信息</li>
              <li>订阅绑定关系</li>
              <li>保存的节点</li>
              <li>外部订阅</li>
              <li>用户设置</li>
            </ul>
            <p className='text-sm text-destructive font-medium'>此操作不可撤销！</p>
          </div>
          <DialogFooter className='gap-2'>
            <DialogClose asChild>
              <Button type='button' variant='outline' disabled={deleteMutation.isPending}>
                取消
              </Button>
            </DialogClose>
            <Button
              type='button'
              variant='destructive'
              disabled={deleteMutation.isPending}
              onClick={() => deleteUsername && deleteMutation.mutate(deleteUsername)}
            >
              {deleteMutation.isPending ? '删除中…' : '确认删除'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(remarkEditState)} onOpenChange={(open) => !open && setRemarkEditState(null)}>
        <DialogContent className='sm:max-w-md'>
          <DialogHeader>
            <DialogTitle>编辑备注</DialogTitle>
          </DialogHeader>
          <div className='space-y-4'>
            <div className='space-y-2'>
              <Label>用户名</Label>
              <Input value={remarkEditState?.username ?? ''} readOnly disabled />
            </div>
            <div className='space-y-2'>
              <Label htmlFor='edit-remark'>备注</Label>
              <Input
                id='edit-remark'
                value={remarkEditState?.remark ?? ''}
                placeholder='输入备注信息'
                onChange={(event) =>
                  setRemarkEditState((prev) =>
                    prev ? { ...prev, remark: event.target.value } : prev
                  )
                }
              />
            </div>
          </div>
          <DialogFooter className='gap-2'>
            <DialogClose asChild>
              <Button type='button' variant='outline' disabled={remarkMutation.isPending}>
                取消
              </Button>
            </DialogClose>
            <Button
              type='button'
              disabled={remarkMutation.isPending}
              onClick={() => remarkEditState && remarkMutation.mutate(remarkEditState)}
            >
              {remarkMutation.isPending ? '保存中…' : '确认保存'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
