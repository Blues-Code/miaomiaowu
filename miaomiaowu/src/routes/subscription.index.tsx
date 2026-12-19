// @ts-nocheck
import { RoutingPolicy } from '@/components/routing-policy'
import { EditSubscription } from '@/components/edit-subscription'
import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute, Link, redirect } from '@tanstack/react-router'
import { QRCodeCanvas } from 'qrcode.react'
import { Base64 } from 'js-base64'
import {
  Copy,
  Check,
  Download,
  QrCode,
  ChevronDown,
  ShieldCheck,
  ShieldAlert,
  ArrowUpRight,
  ArrowDownLeft,
  SlidersHorizontal,
  KeyRound,
  ScrollText,
  RefreshCw,
  Laptop,
  Monitor,
  Smartphone,
  Terminal,
} from 'lucide-react'
import { toast } from 'sonner'
import { personalUsage } from '@/components/personal-usage'
import { profileQueryFn } from '@/lib/profile'
import { api } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'
import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import s from './subscription.module.css'

import clashIcon from '@/assets/icons/clash_color.png'
import stashIcon from '@/assets/icons/stash_color.png'
import shadowrocketIcon from '@/assets/icons/shadowrocket_color.png'
import surfboardIcon from '@/assets/icons/surfboard_color.png'
import surgeIcon from '@/assets/icons/surge_color.png'
import surgeMacIcon from '@/assets/icons/surgeformac_icon_color.png'
import loonIcon from '@/assets/icons/loon_color.png'
import meowxIcon from '@/assets/icons/meowx_color.png'
import quanxIcon from '@/assets/icons/quanx_color.png'
import egernIcon from '@/assets/icons/egern_color.png'
import singboxIcon from '@/assets/icons/sing-box_color.png'
import v2rayIcon from '@/assets/icons/v2ray_color.png'
import uriIcon from '@/assets/icons/uri-color.svg'

export const Route = createFileRoute('/subscription/')({
  beforeLoad: () => {
    const token = useAuthStore.getState().auth.accessToken
    if (!token) {
      throw redirect({ to: '/' })
    }
  },
  component: SubscriptionPage,
})

type SubscribeFile = {
  id: number
  name: string
  description: string
  type: string
  filename: string
  file_short_code?: string
  custom_short_code?: string
  raw_output?: boolean
  expire_at?: string | null
  created_at: string
  updated_at: string
  latest_version?: number
}

const autoIcon =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%232563eb' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z'/%3E%3C/svg%3E"

const CLIENT_TYPES = [
  { type: 'clash', name: 'Mihomo / v2rayN', short: 'Mihomo / v2rayN', icon: clashIcon },
  { type: 'clash-to-shadowrocket', name: 'Shadowrocket', short: '小火箭', icon: shadowrocketIcon },
  { type: 'surge', name: 'Surge', short: 'Surge', icon: surgeIcon },
  { type: 'sing-box', name: 'sing-box', short: 'sing-box', icon: singboxIcon },
  { type: 'v2ray', name: 'v2rayNG / V2Ray', short: 'v2rayNG', icon: v2rayIcon },
  { type: 'auto', name: 'Auto（自动识别）', short: 'Auto', icon: autoIcon },
  { type: 'meowx', name: 'MeowX', short: 'MeowX', icon: meowxIcon },
  { type: 'stash', name: 'Stash', short: 'Stash', icon: stashIcon },
  { type: 'surfboard', name: 'Surfboard', short: 'Surfboard', icon: surfboardIcon },
  { type: 'surgemac', name: 'Surge Mac', short: 'Surge Mac', icon: surgeMacIcon },
  { type: 'clash-to-surge', name: 'Clash→Surge', short: 'C→Surge', icon: surgeIcon },
  { type: 'loon', name: 'Loon', short: 'Loon', icon: loonIcon },
  { type: 'clash-to-loon', name: 'Clash→Loon', short: 'C→Loon', icon: loonIcon },
  { type: 'clash-to-loon-kelee', name: 'Clash→Loon(kelee)', short: 'Kelee', icon: loonIcon },
  { type: 'qx', name: 'QuantumultX', short: 'QuanX', icon: quanxIcon },
  { type: 'egern', name: 'Egern', short: 'Egern', icon: egernIcon },
  { type: 'uri', name: 'URI', short: 'URI', icon: uriIcon },
] as const

type DevicePlatformId = 'macos' | 'windows' | 'android' | 'ios' | 'linux'
type QrSchemeId = 'raw' | 'v2rayn' | 'v2rayng' | 'shadowrocket' | 'clash' | 'surge' | 'loon'

interface DeviceVpnTool {
  id: string
  name: string
  short: string
  format: string
  icon: string
  scheme: QrSchemeId
  recommended?: boolean
  fixedExit?: boolean
  tip: string
}

const DEVICE_PLATFORMS: Array<{
  id: DevicePlatformId
  label: string
  tools: DeviceVpnTool[]
}> = [
  {
    id: 'macos',
    label: 'macOS',
    tools: [
      {
        id: 'mac-v2rayn',
        name: 'v2rayN (Mihomo 内核)',
        short: 'v2rayN',
        format: 'clash',
        icon: clashIcon,
        scheme: 'v2rayn',
        recommended: true,
        fixedExit: true,
        tip: '复制链接 → v2rayN「订阅分组设置」粘贴，内核选 Mihomo（完整保留两跳固定出口与 200ms 智能择优）。',
      },
      {
        id: 'mac-clash',
        name: 'Clash Verge / Mihomo',
        short: 'Clash Verge',
        format: 'clash',
        icon: clashIcon,
        scheme: 'clash',
        fixedExit: true,
        tip: '支持点「一键拉起」直接导入 Clash Verge / Mihomo Party / FlClash。',
      },
      {
        id: 'mac-surge',
        name: 'Surge Mac',
        short: 'Surge Mac',
        format: 'surgemac',
        icon: surgeMacIcon,
        scheme: 'surge',
        tip: '支持一键拉起导入 Surge for Mac 配置。',
      },
      {
        id: 'mac-stash',
        name: 'Stash',
        short: 'Stash',
        format: 'stash',
        icon: stashIcon,
        scheme: 'clash',
        fixedExit: true,
        tip: '原生支持 Mihomo 链式配置与一键拉起导入。',
      },
      {
        id: 'mac-singbox',
        name: 'sing-box',
        short: 'sing-box',
        format: 'sing-box',
        icon: singboxIcon,
        scheme: 'raw',
        tip: '复制 sing-box JSON 订阅链接导入客户端。',
      },
    ],
  },
  {
    id: 'windows',
    label: 'Windows',
    tools: [
      {
        id: 'win-v2rayn',
        name: 'v2rayN (Mihomo 内核)',
        short: 'v2rayN',
        format: 'clash',
        icon: clashIcon,
        scheme: 'v2rayn',
        recommended: true,
        fixedExit: true,
        tip: '复制链接 → v2rayN「订阅分组」粘贴并启用 Mihomo 内核（完整保留固定出口）。',
      },
      {
        id: 'win-clash',
        name: 'Clash Verge / FlClash',
        short: 'Clash / FlClash',
        format: 'clash',
        icon: clashIcon,
        scheme: 'clash',
        fixedExit: true,
        tip: '支持一键拉起或粘贴链接导入，完整保留两跳固定出口。',
      },
      {
        id: 'win-singbox',
        name: 'sing-box',
        short: 'sing-box',
        format: 'sing-box',
        icon: singboxIcon,
        scheme: 'raw',
        tip: '复制 sing-box 配置订阅地址导入。',
      },
    ],
  },
  {
    id: 'android',
    label: 'Android',
    tools: [
      {
        id: 'and-flclash',
        name: 'FlClash / Clash Meta',
        short: 'FlClash / CMFA',
        format: 'clash',
        icon: clashIcon,
        scheme: 'clash',
        recommended: true,
        fixedExit: true,
        tip: 'Android 首选：支持 App 内扫码或一键拉起，完整保留 SmartRealm 两跳固定出口与自动择优。',
      },
      {
        id: 'and-v2rayng',
        name: 'v2rayNG',
        short: 'v2rayNG',
        format: 'v2ray',
        icon: v2rayIcon,
        scheme: 'v2rayng',
        tip: 'v2rayNG 主界面扫一扫仅认单节点！请点「本机拉起」或在 v2rayNG「左上角 ≡ → 订阅分组设置 → +」粘贴链接（注：纯节点格式不含两跳固定出口）。',
      },
      {
        id: 'and-surfboard',
        name: 'Surfboard',
        short: 'Surfboard',
        format: 'surfboard',
        icon: surfboardIcon,
        scheme: 'raw',
        tip: '复制 Surfboard 订阅链接粘贴导入。',
      },
      {
        id: 'and-singbox',
        name: 'sing-box (SFA)',
        short: 'sing-box',
        format: 'sing-box',
        icon: singboxIcon,
        scheme: 'raw',
        tip: '复制 sing-box 配置链接导入 SFA。',
      },
    ],
  },
  {
    id: 'ios',
    label: 'iOS',
    tools: [
      {
        id: 'ios-stash',
        name: 'Stash（固定出口推荐）',
        short: 'Stash',
        format: 'stash',
        icon: stashIcon,
        scheme: 'clash',
        recommended: true,
        fixedExit: true,
        tip: 'iOS 端原生兼容 Clash/Mihomo 链式代理，扫码或点「一键拉起」即可保留固定出口。',
      },
      {
        id: 'ios-shadowrocket',
        name: 'Shadowrocket（小火箭）',
        short: '小火箭',
        format: 'clash-to-shadowrocket',
        icon: shadowrocketIcon,
        scheme: 'shadowrocket',
        recommended: true,
        tip: '支持小火箭 App 直接扫码或手机浏览器一键拉起导入。',
      },
      {
        id: 'ios-surge',
        name: 'Surge',
        short: 'Surge',
        format: 'surge',
        icon: surgeIcon,
        scheme: 'surge',
        tip: '支持扫码或一键拉起导入 Surge iOS。',
      },
      {
        id: 'ios-loon',
        name: 'Loon',
        short: 'Loon',
        format: 'loon',
        icon: loonIcon,
        scheme: 'loon',
        tip: '支持扫码或一键拉起导入 Loon。',
      },
      {
        id: 'ios-qx',
        name: 'QuantumultX',
        short: 'QuanX',
        format: 'qx',
        icon: quanxIcon,
        scheme: 'raw',
        tip: '复制 QuantumultX 专属订阅链接粘贴导入。',
      },
      {
        id: 'ios-egern',
        name: 'Egern',
        short: 'Egern',
        format: 'egern',
        icon: egernIcon,
        scheme: 'raw',
        tip: '复制 Egern 配置订阅链接导入。',
      },
    ],
  },
  {
    id: 'linux',
    label: 'Linux / 路由',
    tools: [
      {
        id: 'lin-mihomo',
        name: 'Mihomo / OpenClash',
        short: 'Mihomo / 软路由',
        format: 'clash',
        icon: clashIcon,
        scheme: 'raw',
        recommended: true,
        fixedExit: true,
        tip: '复制标准 Mihomo YAML 订阅链接，适用于 OpenClash / Nikki / ShellCrash / Linux Mihomo。',
      },
      {
        id: 'lin-singbox',
        name: 'sing-box',
        short: 'sing-box',
        format: 'sing-box',
        icon: singboxIcon,
        scheme: 'raw',
        tip: '复制 sing-box JSON 订阅链接。',
      },
      {
        id: 'lin-auto',
        name: 'Auto（自动识别 UA）',
        short: 'Auto',
        format: 'auto',
        icon: autoIcon,
        scheme: 'raw',
        tip: '根据客户端 User-Agent 自动匹配输出格式。',
      },
      {
        id: 'lin-uri',
        name: '通用 URI 节点列表',
        short: 'URI',
        format: 'uri',
        icon: uriIcon,
        scheme: 'raw',
        tip: '明文节点 URI 列表，适合通用脚本或调试。',
      },
    ],
  },
]

function detectDefaultPlatform(): DevicePlatformId {
  if (typeof navigator === 'undefined') return 'macos'
  const ua = (navigator.userAgent || '').toLowerCase()
  if (/iphone|ipad|ipod/.test(ua)) return 'ios'
  if (ua.includes('android')) return 'android'
  if (ua.includes('windows')) return 'windows'
  if (ua.includes('mac os') || ua.includes('macintosh')) return 'macos'
  return 'linux'
}

function buildAppLaunchLink(scheme: QrSchemeId, url: string, remark: string): string | null {
  const encUrl = encodeURIComponent(url)
  const encName = encodeURIComponent(remark || 'SmartRealm')
  if (scheme === 'clash') return `clash://install-config?url=${encUrl}&name=${encName}`
  if (scheme === 'shadowrocket') return `shadowrocket://add/sub://${Base64.encode(url)}?remark=${encName}`
  if (scheme === 'v2rayng') return `v2rayng://install-sub?url=${encUrl}#${encName}`
  if (scheme === 'surge') return `surge:///install-config?url=${encUrl}`
  if (scheme === 'loon') return `loon://import?sub=${encUrl}&name=${encName}`
  return null
}

const PALETTE = ['#2563eb', '#0d9488', '#d97706', '#7c3aed', '#e11d48']

function maskUrl(raw: string) {
  try {
    const u = new URL(raw)
    const path =
      u.pathname.length > 10
        ? u.pathname.slice(0, 6) + '••••' + u.pathname.slice(-3)
        : u.pathname
    const token = u.searchParams.get('token')
    const t = u.searchParams.get('t')
    const params: string[] = []
    if (t) params.push(`t=${t}`)
    if (token) params.push('token=••••')
    return `${u.host}${path}${params.length ? '?' + params.join('&') : ''}`
  } catch {
    return raw.slice(0, 32) + '…'
  }
}

function parsePolicy(note?: string | null) {
  if (!note) return []
  return note
    .split('·')
    .map((x) => x.trim())
    .filter(Boolean)
}

function SubscriptionPage() {
  const { auth } = useAuthStore()
  const { data: profile } = useQuery({ queryKey: ['profile'], queryFn: profileQueryFn })
  const [qrModal, setQrModal] = useState<{
    url: string
    name: string
    clientName: string
    clientIcon: string
  } | null>(null)
  const [qrScheme, setQrScheme] = useState<QrSchemeId>('clash')
  const [selectedPlatform, setSelectedPlatform] = useState<DevicePlatformId>(
    () => detectDefaultPlatform()
  )
  const [selectedToolByFile, setSelectedToolByFile] = useState<
    Record<string, string>
  >({})
  const [copiedId, setCopiedId] = useState<string | null>(null)

  const { data: subscribeFilesData } = useQuery({
    refetchInterval: 60_000,
    queryKey: ['user-subscriptions', profile?.username],
    queryFn: async () => {
      const response = await api.get('/api/subscriptions')
      return response.data as { subscriptions: SubscribeFile[]; user_short_code: string }
    },
    enabled: Boolean(auth.accessToken && profile?.username),
    staleTime: 60 * 1000,
  })

  const subscribeFiles = useMemo(() => {
    const files = subscribeFilesData?.subscriptions ?? []
    const used = (file: SubscribeFile) => Number(personalUsage(file.description)?.total ?? -1)
    return [...files].sort((a, b) => used(b) - used(a))
  }, [subscribeFilesData])

  const usageList = subscribeFiles.map((f) => personalUsage(f.description))
  const totalAll = usageList.reduce((acc, u) => acc + Number(u?.total ?? 0), 0)
  const shared =
    usageList[0] && usageList.every((d) => d?.note === usageList[0]?.note)
      ? usageList[0].note
      : null
  const policyParts = parsePolicy(shared)
  const userShortCode = subscribeFilesData?.user_short_code ?? ''

  const { data: tokenData } = useQuery({
    queryKey: ['user-token'],
    queryFn: async () => {
      const response = await api.get('/api/user/token')
      return response.data as { token: string }
    },
    enabled: Boolean(auth.accessToken) && subscribeFilesData !== undefined && !userShortCode,
    staleTime: 5 * 60 * 1000,
  })

  const userToken = tokenData?.token ?? ''
  const queryClient = useQueryClient()
  const [rotateConfirmOpen, setRotateConfirmOpen] = useState(false)

  const rotateTokenMutation = useMutation({
    mutationFn: async () => {
      const response = await api.post('/api/user/token')
      return response.data as { token: string }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['user-token'] })
      queryClient.invalidateQueries({ queryKey: ['user-subscriptions'] })
      setRotateConfirmOpen(false)
      toast.success('订阅凭证已轮换重置，旧链接已失效，请重新复制导入客户端')
    },
    onError: (err: any) => {
      toast.error(err?.response?.data?.error || '轮换凭证失败，请稍后重试')
    },
  })

  const { data: auditEvents } = useQuery({
    queryKey: ['sub-security-audit'],
    queryFn: async () => {
      const [evRes, banRes] = await Promise.all([
        api.get('/api/admin/security/events?limit=20'),
        api.get('/api/admin/security/bans'),
      ])
      return {
        events: (evRes.data?.events ?? []) as Array<{
          id: number
          at: string
          kind: string
          ip: string
          path?: string
          detail?: string
        }>,
        bans: (banRes.data?.bans ?? []) as Array<{ ip: string }>,
      }
    },
    enabled: Boolean(auth.accessToken && profile?.is_admin),
    staleTime: 60 * 1000,
  })

  const dateFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }),
    []
  )

  const baseURL =
    api.defaults.baseURL ??
    (typeof window !== 'undefined'
      ? `${window.location.protocol}//${window.location.host}`
      : 'http://localhost:8080')

  const buildSubscriptionURL = (
    filename: string,
    fileShortCode: string | undefined,
    customShortCode: string | undefined,
    clientType?: string
  ) => {
    const fileCode = customShortCode || fileShortCode
    if (fileCode && userShortCode) {
      const compositeCode = fileCode + userShortCode
      const url = new URL(`/${compositeCode}`, baseURL)
      if (clientType) {
        url.searchParams.set('t', clientType)
      }
      return url.toString()
    }

    const url = new URL('/api/clash/subscribe', baseURL)
    url.searchParams.set('filename', filename)
    if (clientType) {
      url.searchParams.set('t', clientType)
    }
    if (userToken) {
      url.searchParams.set('token', userToken)
    }
    return url.toString()
  }

  const handleCopy = async (
    key: string,
    urlText: string,
    clientName: string,
    clientType?: string,
    fallbackMeta?: { name: string; icon: string }
  ) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(urlText)
        setCopiedId(key)
        window.setTimeout(() => setCopiedId((cur) => (cur === key ? null : cur)), 1800)
        toast.success(`${clientName} 订阅链接已复制`)
        if (clientType === 'clash-to-shadowrocket') {
          toast.info('请在 Shadowrocket 配置界面点击右上角 + 号，选择添加订阅链接', {
            duration: 5000,
          })
        }
        return
      } catch (_) {
        // fall through to modal
      }
    }

    setQrModal({
      url: urlText,
      name: fallbackMeta?.name ?? '订阅链接',
      clientName,
      clientIcon: fallbackMeta?.icon ?? clashIcon,
    })
    toast.error('请在弹窗中手动复制链接')
  }

  return (
    <main className={s.page}>
      <div className={s.deck}>
        <div className={s.deckLeft}>
          <span className={s.beacon} />
          <h1>订阅链接</h1>
          {subscribeFiles.length > 0 && (
            <span className={s.countPill}>{subscribeFiles.length} 个凭证</span>
          )}
        </div>
        {profile && <RoutingPolicy key={profile.username} username={profile.username} admin={profile.is_admin} />}

        {policyParts.length > 0 && (
          <div className={s.policyStrip}>
            {policyParts.map((part, idx) => {
              const isExit = part.includes('固定出口')
              const ipMatch = part.match(/(\d+\.\d+\.\d+\.\d+)/)
              return (
                <span key={idx} className={s.policyPill}>
                  {isExit ? (
                    <>
                      <ShieldCheck size={13} />
                      固定出口 <strong>{ipMatch ? ipMatch[1] : part.replace('固定出口', '').trim()}</strong>
                    </>
                  ) : (
                    part
                  )}
                </span>
              )
            })}
          </div>
        )}

        {profile?.is_admin && subscribeFiles.length > 1 && (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className={s.adminPill}>
                <ShieldAlert size={13} />
                管理员视图 · 勿外发管理员链接
              </span>
            </TooltipTrigger>
            <TooltipContent>
              当前展示全部成员的订阅凭证，请使用对应成员的专属短链分发，切勿外发管理员账号链接。
            </TooltipContent>
          </Tooltip>
        )}
      </div>

      <section className={s.grid}>
        {subscribeFiles.length === 0 ? (
          <Card className='md:col-span-2 border-dashed shadow-none w-full'>
            <CardHeader>
              <CardTitle>暂无可用订阅</CardTitle>
              <CardDescription>
                管理员尚未为您分配订阅链接，请联系管理员进行分配。
              </CardDescription>
            </CardHeader>
          </Card>
        ) : null}

        {subscribeFiles.map((file, idx) => {
          const usage = personalUsage(file.description)
          const accent = PALETTE[idx % PALETTE.length]
          const shortName = file.name.replace(/^SmartRealm\s*[·｜|_-]\s*/i, '')
          const hasBrandPrefix = shortName !== file.name
          const monogram = shortName.slice(0, 1).toUpperCase() || 'S'

          const platformDef =
            DEVICE_PLATFORMS.find((p) => p.id === selectedPlatform) ??
            DEVICE_PLATFORMS[0]
          const toolKey = `${file.id}:${platformDef.id}`
          const activeTool =
            platformDef.tools.find((t) => t.id === selectedToolByFile[toolKey]) ??
            platformDef.tools[0]
          const activeType = activeTool.format
          const activeClient = {
            type: activeTool.format,
            name: activeTool.name,
            short: activeTool.short,
            icon: activeTool.icon,
          }

          const activeURL = file.raw_output
            ? buildSubscriptionURL(
                file.filename,
                file.file_short_code,
                file.custom_short_code,
                undefined
              )
            : buildSubscriptionURL(
                file.filename,
                file.file_short_code,
                file.custom_short_code,
                activeType
              )
          const launchURL = file.raw_output
            ? null
            : buildAppLaunchLink(activeTool.scheme, activeURL, shortName)

          const sum = usage ? Number(usage.up) + Number(usage.down) : 0
          const sharePct =
            usage && totalAll > 0 ? (Number(usage.total) / totalAll) * 100 : null
          const isExpired = file.expire_at
            ? new Date(file.expire_at) < new Date()
            : false
          const isCopied = copiedId === `card-${file.id}`

          return (
            <article key={file.id} className={s.card}>
              <div
                className={s.accentRail}
                style={{
                  background: `linear-gradient(90deg, ${accent}, color-mix(in srgb, ${accent} 32%, transparent))`,
                }}
              />
              <div className={s.cardInner}>
                <header className={s.cardHead}>
                  <div
                    className={s.monogram}
                    style={{
                      background: `linear-gradient(135deg, ${accent}, color-mix(in srgb, ${accent} 72%, #0f172a))`,
                    }}
                  >
                    {monogram}
                  </div>
                  <div className={s.titleCol}>
                    <div className={s.titleRow}>
                      {hasBrandPrefix && <span className={s.eyebrow}>SR</span>}
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <h2>{shortName}</h2>
                        </TooltipTrigger>
                        <TooltipContent>{file.name}</TooltipContent>
                      </Tooltip>
                    </div>
                    <div className={s.metaRow}>
                      <span>
                        {usage
                          ? usage.timestamp.replace(/\s*UTC\+8/i, '')
                          : file.updated_at
                            ? dateFormatter.format(new Date(file.updated_at))
                            : '—'}
                      </span>
                      {file.expire_at ? (
                        <span
                          className={s.metaPill}
                          data-tone={isExpired ? 'danger' : undefined}
                        >
                          {isExpired
                            ? '已过期'
                            : '到期 ' + dateFormatter.format(new Date(file.expire_at))}
                        </span>
                      ) : (
                        <span className={s.metaPill}>永久有效</span>
                      )}
                      {file.latest_version ? (
                        <span className={s.metaPill}>v{file.latest_version}</span>
                      ) : null}
                    </div>
                  </div>
                  <div className={s.headTools}>
                    {profile?.is_admin && <EditSubscription file={file} />}
                  </div>
                </header>

                {usage ? (
                  <div className={s.usageBox} title={'3X-UI · ' + usage.timestamp}>
                    <div className={s.usageTop}>
                      <div className={s.usageTotal}>
                        <strong>{usage.total}</strong>
                        <span>GiB 累计</span>
                      </div>
                      {sharePct !== null && subscribeFiles.length > 1 && (
                        <span className={s.shareTag}>
                          占比 {sharePct < 0.1 && sharePct > 0 ? '<0.1%' : sharePct.toFixed(1) + '%'}
                        </span>
                      )}
                    </div>
                    <div className={s.barTrack} aria-hidden>
                      {sum > 0 && (
                        <>
                          <div
                            className={s.barUp}
                            style={{ width: (100 * Number(usage.up)) / sum + '%' }}
                          />
                          <div className={s.barDown} />
                        </>
                      )}
                    </div>
                    <div className={s.usageSplit}>
                      <span>
                        <ArrowUpRight size={13} className={s.upIcon} />
                        上传 {usage.up} GiB
                      </span>
                      <span>
                        <ArrowDownLeft size={13} className={s.downIcon} />
                        下载 {usage.down} GiB
                      </span>
                    </div>
                  </div>
                ) : (
                  <div className={s.usageBox}>
                    <p className='text-xs leading-relaxed text-muted-foreground'>
                      {file.description || '独立订阅凭证'}
                    </p>
                  </div>
                )}

                <div className={s.formatSection}>
                  {!file.raw_output && (
                    <div className='space-y-2'>
                      {/* 1. Device Platform Tabs */}
                      <div
                        className='flex flex-wrap items-center gap-1 rounded-lg bg-muted/60 p-1'
                        role='tablist'
                        aria-label='选择使用设备'
                      >
                        {DEVICE_PLATFORMS.map((plat) => {
                          const isPlatActive = plat.id === platformDef.id
                          const PlatIcon =
                            plat.id === 'macos'
                              ? Laptop
                              : plat.id === 'windows'
                                ? Monitor
                                : plat.id === 'linux'
                                  ? Terminal
                                  : Smartphone
                          return (
                            <button
                              key={plat.id}
                              type='button'
                              role='tab'
                              aria-selected={isPlatActive}
                              onClick={() => setSelectedPlatform(plat.id)}
                              className={`inline-flex flex-1 cursor-pointer items-center justify-center gap-1 rounded-md px-2 py-1 text-[11.5px] font-medium whitespace-nowrap transition-all ${
                                isPlatActive
                                  ? 'bg-background text-foreground shadow-xs'
                                  : 'text-muted-foreground hover:text-foreground'
                              }`}
                            >
                              <PlatIcon className='size-3 shrink-0' />
                              <span>{plat.label}</span>
                            </button>
                          )
                        })}
                      </div>

                      {/* 2. VPN Tools for Selected Device */}
                      <div
                        className={s.formatStrip}
                        role='group'
                        aria-label={`${platformDef.label} 客户端列表`}
                      >
                        {platformDef.tools.map((tool) => (
                          <button
                            key={tool.id}
                            type='button'
                            className={s.formatChip}
                            aria-pressed={activeTool.id === tool.id}
                            onClick={() =>
                              setSelectedToolByFile((prev) => ({
                                ...prev,
                                [toolKey]: tool.id,
                              }))
                            }
                          >
                            <img src={tool.icon} alt={tool.short} />
                            <span>{tool.short}</span>
                            {tool.fixedExit && (
                              <span className='rounded bg-emerald-500/15 px-1 py-0.2 text-[9.5px] font-semibold text-emerald-700 dark:text-emerald-300'>
                                固定出口
                              </span>
                            )}
                          </button>
                        ))}
                      </div>

                      {/* 3. Contextual 1-Line Import Guide */}
                      <p className='rounded-lg border border-border/70 bg-muted/35 px-2.5 py-1.5 text-[11px] leading-relaxed text-muted-foreground'>
                        <strong className='text-foreground'>
                          {platformDef.label} · {activeTool.short}：
                        </strong>
                        {activeTool.tip}
                      </p>
                    </div>
                  )}

                  <div className={s.vaultBar}>
                    <img src={activeClient.icon} alt={activeClient.short} />
                    <span className={s.vaultUrl} title='已脱敏展示 · 点击右侧复制完整链接'>
                      {maskUrl(activeURL)}
                    </span>
                    <button
                      type='button'
                      className={s.vaultIconBtn}
                      data-copied={isCopied ? 'true' : undefined}
                      title='复制完整链接'
                      aria-label='复制完整链接'
                      onClick={() =>
                        handleCopy(
                          `card-${file.id}`,
                          activeURL,
                          file.raw_output ? '订阅' : activeClient.name,
                          activeType,
                          { name: shortName, icon: activeClient.icon }
                        )
                      }
                    >
                      {isCopied ? <Check size={14} /> : <Copy size={14} />}
                    </button>
                    <button
                      type='button'
                      className={s.vaultIconBtn}
                      title='显示扫码二维码'
                      aria-label='显示扫码二维码'
                      onClick={() => {
                        setQrScheme(file.raw_output ? 'raw' : activeTool.scheme)
                        setQrModal({
                          url: activeURL,
                          name: shortName,
                          clientName: file.raw_output ? '原始订阅' : activeClient.name,
                          clientIcon: activeClient.icon,
                        })
                      }}
                    >
                      <QrCode size={14} />
                    </button>
                  </div>

                  <div className={s.actions}>
                    <button
                      type='button'
                      className={s.primaryBtn}
                      data-copied={isCopied ? 'true' : undefined}
                      onClick={() =>
                        handleCopy(
                          `card-${file.id}`,
                          activeURL,
                          file.raw_output ? '订阅' : activeClient.name,
                          activeType,
                          { name: shortName, icon: activeClient.icon }
                        )
                      }
                    >
                      {isCopied ? <Check size={15} /> : <Copy size={15} />}
                      <span>
                        {isCopied
                          ? '已复制链接'
                          : file.raw_output
                            ? '复制订阅链接'
                            : `复制 ${activeClient.short}`}
                      </span>
                    </button>
                    {!file.raw_output && launchURL ? (
                      <a href={launchURL} className={s.secondaryBtn}>
                        <Download size={15} />
                        <span>拉起 {activeTool.short}</span>
                      </a>
                    ) : !file.raw_output ? (
                      <button
                        type='button'
                        className={s.secondaryBtn}
                        onClick={() => {
                          setQrScheme(activeTool.scheme)
                          setQrModal({
                            url: activeURL,
                            name: shortName,
                            clientName: activeClient.name,
                            clientIcon: activeClient.icon,
                          })
                        }}
                      >
                        <QrCode size={15} />
                        <span>查看二维码</span>
                      </button>
                    ) : null}
                  </div>
                </div>
              </div>
            </article>
          )
        })}
      </section>

      {/* Security, Token Rotation & Access Audit */}
      <section className={s.auditCard} aria-label='凭证安全与访问审计'>
        <div className={s.auditHead}>
          <div className={s.auditTitleGroup}>
            <span className={s.auditIcon}>
              <KeyRound size={16} />
            </span>
            <div>
              <h2>凭证安全与防泄漏</h2>
              <p>
                怀疑订阅链接已外泄？可立即轮换个人订阅凭证使旧链接全部失效，防止流量被盗刷。
              </p>
            </div>
          </div>
          <div className={s.auditActions}>
            {profile?.is_admin && (
              <Link to='/logs' className={s.auditLinkBtn}>
                <ScrollText size={14} />
                完整审计日志
              </Link>
            )}
            <Button
              variant='outline'
              size='sm'
              onClick={() => setRotateConfirmOpen(true)}
              disabled={rotateTokenMutation.isPending}
            >
              <RefreshCw
                className={`size-3.5 ${rotateTokenMutation.isPending ? 'animate-spin' : ''}`}
              />
              轮换重置订阅凭证
            </Button>
          </div>
        </div>

        {profile?.is_admin && auditEvents && (
          <div className={s.auditBody}>
            <div className={s.auditSummaryRow}>
              <span className={s.auditStat}>
                当前活动封禁 IP：<strong>{auditEvents.bans.length}</strong>
              </span>
              <span className={s.auditStat}>
                近期安全事件：<strong>{auditEvents.events.length}</strong> 条
              </span>
            </div>
            {auditEvents.events.length > 0 ? (
              <div className={s.auditList}>
                {auditEvents.events.slice(0, 5).map((ev) => (
                  <div key={ev.id} className={s.auditRow}>
                    <span className={s.auditKind}>{ev.kind}</span>
                    <span className={s.auditIp}>{ev.ip}</span>
                    <span className={s.auditPath}>{ev.path || ev.detail || '—'}</span>
                    <time className={s.auditTime}>
                      {dateFormatter.format(new Date(ev.at))}
                    </time>
                  </div>
                ))}
              </div>
            ) : (
              <p className={s.auditClean}>近期无异常拉取或安全拦截记录，所有订阅凭证运行安全。</p>
            )}
          </div>
        )}
      </section>

      <AlertDialog open={rotateConfirmOpen} onOpenChange={setRotateConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认轮换重置订阅凭证？</AlertDialogTitle>
            <AlertDialogDescription>
              轮换后将立即生成新的订阅 Token，所有已分发或泄露的旧链接将立刻失效，你需要在各客户端重新粘贴新链接。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => rotateTokenMutation.mutate()}
              className='bg-destructive text-destructive-foreground hover:bg-destructive/90'
            >
              确认轮换
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog
        open={Boolean(qrModal)}
        onOpenChange={(open) => {
          if (!open) setQrModal(null)
        }}
      >
        <DialogContent className='sm:max-w-sm rounded-2xl'>
          <DialogHeader>
            <DialogTitle className='flex items-center justify-between gap-2 pr-6'>
              <span>{qrModal?.name} · 扫码导入</span>
            </DialogTitle>
            <DialogDescription>
              使用手机客户端扫描二维码，或直接复制下方专属链接。
            </DialogDescription>
          </DialogHeader>
          {qrModal ? (
            (() => {
              const rewriteFormatUrl = (rawUrl: string, targetT?: string) => {
                if (!targetT) return rawUrl
                try {
                  const u = new URL(rawUrl)
                  u.searchParams.set('t', targetT)
                  return u.toString()
                } catch {
                  return rawUrl
                }
              }
              const targetFormat =
                qrScheme === 'v2rayng'
                  ? 'v2ray'
                  : qrScheme === 'v2rayn' || qrScheme === 'clash'
                    ? 'clash'
                    : qrScheme === 'shadowrocket'
                      ? 'clash-to-shadowrocket'
                      : qrScheme === 'surge'
                        ? 'surge'
                        : qrScheme === 'loon'
                          ? 'loon'
                          : undefined
              const targetUrl = rewriteFormatUrl(qrModal.url, targetFormat)
              const encodedUrl = encodeURIComponent(targetUrl)
              const remark = encodeURIComponent(qrModal.name || 'SmartRealm')
              const qrPayload =
                qrScheme === 'shadowrocket'
                  ? `shadowrocket://add/sub://${Base64.encode(targetUrl)}?remark=${remark}`
                  : qrScheme === 'clash'
                    ? `clash://install-config?url=${encodedUrl}&name=${remark}`
                    : qrScheme === 'v2rayng'
                      ? `v2rayng://install-sub?url=${encodedUrl}#${remark}`
                      : qrScheme === 'surge'
                        ? `surge:///install-config?url=${encodedUrl}`
                        : qrScheme === 'loon'
                          ? `loon://import?sub=${encodedUrl}&name=${remark}`
                          : targetUrl
              const schemeOpts = [
                { id: 'v2rayn', label: 'v2rayN', title: 'v2rayN（桌面端 · Mihomo 内核）', icon: clashIcon },
                { id: 'v2rayng', label: 'v2rayNG', title: 'v2rayNG（Android · 订阅分组导入）', icon: v2rayIcon },
                { id: 'clash', label: 'Clash/Stash', title: 'Clash Meta / FlClash / Stash', icon: clashIcon },
                { id: 'shadowrocket', label: '小火箭', title: 'Shadowrocket（iOS）', icon: shadowrocketIcon },
                { id: 'surge', label: 'Surge', title: 'Surge（iOS / Mac）', icon: surgeIcon },
                { id: 'loon', label: 'Loon', title: 'Loon（iOS）', icon: loonIcon },
                { id: 'raw', label: '纯链接', title: qrModal.clientName, icon: qrModal.clientIcon },
              ] as const
              const activeOpt =
                schemeOpts.find((o) => o.id === qrScheme) ?? schemeOpts[0]
              const schemeTip =
                qrScheme === 'v2rayn'
                  ? 'v2rayN 无扫码/深链导入：点下方「复制链接」→ v2rayN「订阅分组设置」粘贴，内核选 Mihomo 即可完整保留固定出口。'
                  : qrScheme === 'v2rayng'
                    ? '注意：v2rayNG 主界面「+ → 扫描二维码」只支持单个节点码，扫订阅码会直接报错！正确导入方式：① 手机浏览器打开本页点「本机拉起」，或 ② 点「复制链接」→ v2rayNG 左上角 ≡ → 订阅分组设置 → + 粘贴。Android 如需完整两跳固定出口推荐 FlClash / Clash Meta 扫「Clash/Stash」。'
                    : null
              return (
                <div className={s.qrCard}>
                  <div className={s.qrHeaderBadge}>
                    <img src={activeOpt.icon} alt={activeOpt.title} />
                    <span>{activeOpt.title}</span>
                  </div>
                  <div className='flex flex-wrap justify-center gap-1'>
                    {schemeOpts.map((opt) => (
                      <button
                        key={opt.id}
                        type='button'
                        onClick={() => setQrScheme(opt.id)}
                        className={`cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                          qrScheme === opt.id
                            ? 'bg-primary text-primary-foreground'
                            : 'bg-muted text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                  <div className={s.qrFrame}>
                    <QRCodeCanvas value={qrPayload} size={216} level='M' includeMargin />
                  </div>
                  {schemeTip && (
                    <p className='w-full rounded-lg border border-amber-500/25 bg-amber-500/8 px-3 py-2 text-[11px] leading-relaxed text-amber-800 dark:text-amber-300'>
                      {schemeTip}
                    </p>
                  )}
                  <div className={s.qrUrlBox}>{maskUrl(targetUrl)}</div>
                  <div className='flex w-full gap-2'>
                    {qrScheme !== 'raw' && qrScheme !== 'v2rayn' && (
                      <Button
                        variant='outline'
                        className='flex-1 rounded-lg text-xs'
                        asChild
                      >
                        <a href={qrPayload}>
                          <ArrowUpRight className='mr-1 size-3.5' /> 本机拉起
                        </a>
                      </Button>
                    )}
                    <Button
                      className='flex-1 rounded-lg text-xs'
                      onClick={() =>
                        handleCopy('qr-modal', targetUrl, qrModal.clientName)
                      }
                    >
                      {copiedId === 'qr-modal' ? (
                        <>
                          <Check className='mr-1.5 size-3.5' /> 已复制
                        </>
                      ) : (
                        <>
                          <Copy className='mr-1.5 size-3.5' /> 复制链接
                        </>
                      )}
                    </Button>
                  </div>
                </div>
              )
            })()
          ) : null}
        </DialogContent>
      </Dialog>
    </main>
  )
}
