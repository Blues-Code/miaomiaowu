import { RoutingPolicy } from '@/components/routing-policy'
import { EditSubscription } from '@/components/edit-subscription'
import { SR_CN_ENTRY_ORIGIN } from '@/lib/smartrealm-config'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute, Link, redirect } from '@tanstack/react-router'
import { QRCodeCanvas } from 'qrcode.react'
import { Base64 } from 'js-base64'
import {
  Copy,
  Check,
  QrCode,
  ShieldCheck,
  ShieldAlert,
  ArrowUpRight,
  ArrowDownLeft,
  KeyRound,
  ScrollText,
  RefreshCw,
  Laptop,
  Monitor,
  Smartphone,
  Terminal,
  Eye,
  EyeOff,
  Sparkles,
  ExternalLink,
  Plus,
  Link2,
  Network,
  ChevronDown,
  ChevronUp,
  Download,
} from 'lucide-react'
import {
  AddPhoneDialog,
  describeMobileDevice,
  MobileDetailGrid,
  needsModelReport,
  mobileDeviceURL,
  type MobileDeviceRecord,
  type MobileDeviceScope,
  useMobileDeviceActions,
  useMobileDevices,
} from '@/components/mobile-devices-panel'
import { toast } from 'sonner'
import { personalUsage } from '@/components/personal-usage'
import { profileQueryFn } from '@/lib/profile'
import { api } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'
import { useNowSec } from '@/hooks/use-now-sec'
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
import singboxIcon from '@/assets/icons/sing-box_color.png'
import v2rayIcon from '@/assets/icons/v2ray_color.png'
import uriIcon from '@/assets/icons/uri-color.svg'

export const Route = createFileRoute('/subscription/')({
  beforeLoad: () => {
    if (!useAuthStore.getState().auth.signedIn) {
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

type DesktopOsId = 'macos' | 'windows' | 'linux'
type QrSchemeId =
  | 'raw'
  | 'v2rayn'
  | 'v2rayng'
  | 'v2box'
  | 'shadowrocket'
  | 'clash'
  | 'surge'
  | 'loon'

interface DesktopTool {
  id: string
  name: string
  short: string
  format: string
  icon: string
  scheme: QrSchemeId
  fixedExit?: boolean
  downloadUrl?: string
  desc: string
  steps: [string, string, string]
}

interface MobileTool {
  id: string
  name: string
  short: string
  osTag: '通用' | 'Android' | 'iOS'
  format: string
  icon: string
  scheme: QrSchemeId
  fixedExit?: boolean
  hint: string
}

const DESKTOP_PLATFORMS: Array<{
  id: DesktopOsId
  label: string
  tools: DesktopTool[]
}> = [
  {
    id: 'macos',
    label: 'macOS',
    tools: [
      {
        id: 'mac-v2rayn',
        name: 'v2rayN（Mihomo 内核）',
        short: 'v2rayN',
        format: 'clash',
        icon: clashIcon,
        scheme: 'v2rayn',
        fixedExit: true,
        downloadUrl: 'https://github.com/2dust/v2rayN/releases',
        desc: '传统第三方客户端（兼容模式）',
        steps: [
          '点击下方「复制专属链接」获取完整 Mihomo YAML（?t=clash）',
          '打开 v2rayN → 顶部「订阅分组」→ 添加订阅并粘贴，点击更新',
          '确保内核使用 Mihomo，开启系统代理或 TUN 即可稳定走固定出口',
        ],
      },
      {
        id: 'mac-clash',
        name: 'Clash Verge / FlClash',
        short: 'Clash Verge',
        format: 'clash',
        icon: clashIcon,
        scheme: 'clash',
        fixedExit: true,
        downloadUrl: 'https://github.com/clash-verge-rev/clash-verge-rev/releases',
        desc: '原生 Mihomo 内核 · 支持一键拉起免手动粘贴',
        steps: [
          '确认已安装 Clash Verge Rev / Mihomo Party / FlClash',
          '直接点击下方「一键拉起」，浏览器会自动唤起客户端导入',
          '勾选 SmartRealm 配置并开启自动更新即可',
        ],
      },
      {
        id: 'mac-surge',
        name: 'Surge Mac',
        short: 'Surge Mac',
        format: 'surgemac',
        icon: surgeMacIcon,
        scheme: 'surge',
        downloadUrl: 'https://nssurge.com/',
        desc: 'macOS 经典专业网络工具 · 专属 Surge 配置格式',
        steps: [
          '点击下方「一键拉起」或复制 Surge 专属订阅链接',
          '在 Surge Mac 选择「从 URL 下载配置」完成导入',
          '切换至新配置文件并启用系统代理',
        ],
      },
      {
        id: 'mac-stash',
        name: 'Stash / 万能自适应',
        short: 'Stash',
        format: 'stash',
        icon: stashIcon,
        scheme: 'clash',
        fixedExit: true,
        downloadUrl: 'https://stash.ws/',
        desc: 'Apple 生态原生兼容 Mihomo 两跳链式规则',
        steps: [
          '点击下方「一键拉起」或复制 Stash 订阅地址',
          '在 Stash 中确认导入并启用规则模式',
          '检查 SmartRealm 策略组已自动选出最低延迟中转',
        ],
      },
    ],
  },
  {
    id: 'windows',
    label: 'Windows',
    tools: [
      {
        id: 'win-v2rayn',
        name: 'v2rayN（Mihomo 内核）',
        short: 'v2rayN',
        format: 'clash',
        icon: clashIcon,
        scheme: 'v2rayn',
        fixedExit: true,
        downloadUrl: 'https://github.com/2dust/v2rayN/releases',
        desc: '传统第三方客户端（兼容模式）',
        steps: [
          '点击下方「复制专属链接」获取完整 Mihomo 配置（?t=clash）',
          '打开 v2rayN → 订阅分组设置 → 添加 → 粘贴 URL 并更新订阅',
          '选中 SmartRealm 配置以 Mihomo 内核启动，享 200ms 稳态择优',
        ],
      },
      {
        id: 'win-clash',
        name: 'Clash Verge / FlClash',
        short: 'Clash / FlClash',
        format: 'clash',
        icon: clashIcon,
        scheme: 'clash',
        fixedExit: true,
        downloadUrl: 'https://github.com/clash-verge-rev/clash-verge-rev/releases',
        desc: '图形化界面清爽 · 支持本机一键拉起导入',
        steps: [
          '安装并打开 Clash Verge Rev 或 FlClash',
          '点击下方「一键拉起」直接导入 SmartRealm 订阅',
          '打开 TUN 模式或系统代理即可生效',
        ],
      },
      {
        id: 'win-singbox',
        name: 'sing-box',
        short: 'sing-box',
        format: 'sing-box',
        icon: singboxIcon,
        scheme: 'raw',
        downloadUrl: 'https://sing-box.sagernet.org/clients/',
        desc: '标准 sing-box JSON 订阅格式输出',
        steps: [
          '点击下方「复制专属链接」获取 sing-box 地址（?t=sing-box）',
          '在客户端新建远程 Profile 并粘贴链接',
          '拉取配置后启动服务即可',
        ],
      },
      {
        id: 'win-auto',
        name: '万能自适应（UA 识别）',
        short: '万能自适应',
        format: 'auto',
        icon: autoIcon,
        scheme: 'raw',
        fixedExit: true,
        desc: '服务端按客户端 User-Agent 自动输出对应格式',
        steps: [
          '复制下方万能自适应链接（?t=auto）',
          '粘贴到任意主流代理客户端即可自动匹配格式',
          '注：桌面端 v2rayN 建议优先选左侧「v2rayN (Mihomo)」',
        ],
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
        short: 'OpenClash',
        format: 'clash',
        icon: clashIcon,
        scheme: 'raw',
        fixedExit: true,
        desc: 'OpenWrt OpenClash / Nikki / ShellCrash / Linux 网关',
        steps: [
          '点击下方「复制专属链接」获取完整 YAML（?t=clash）',
          '在 OpenClash / Nikki「配置订阅」新增并粘贴该链接',
          '更新配置并启用 Fake-IP，局域网设备透明享固定出口',
        ],
      },
      {
        id: 'lin-singbox',
        name: 'sing-box',
        short: 'sing-box',
        format: 'sing-box',
        icon: singboxIcon,
        scheme: 'raw',
        desc: 'Linux / OpenWrt 原生 sing-box 服务配置',
        steps: [
          '点击下方「复制专属链接」（?t=sing-box）',
          '使用 curl 或路由面板定时拉取为 config.json',
          '重启 sing-box 服务生效',
        ],
      },
      {
        id: 'lin-auto',
        name: 'Auto（UA 自动识别）',
        short: 'Auto',
        format: 'auto',
        icon: autoIcon,
        scheme: 'raw',
        fixedExit: true,
        desc: '根据客户端 User-Agent 自动输出匹配格式',
        steps: [
          '复制下方通用自适应链接（?t=auto）',
          '任意支持 UA 识别的客户端粘贴即可拉取',
          '若需严格保留固定出口，建议指定 OpenClash 格式',
        ],
      },
      {
        id: 'lin-uri',
        name: '明文 URI 节点列表',
        short: 'URI',
        format: 'uri',
        icon: uriIcon,
        scheme: 'raw',
        desc: '明文逐行 URI 链接，便于脚本解析与排错',
        steps: [
          '复制下方明文 URI 链接（?t=uri）',
          '通过脚本或终端 curl 直接查看所有节点 URI',
          '适合二次加工与连通性调试',
        ],
      },
    ],
  },
]

const MOBILE_TOOLS: MobileTool[] = [
  {
    id: 'mob-auto',
    name: '万能自适应',
    short: '万能自适应',
    osTag: '通用',
    format: 'auto',
    icon: autoIcon,
    scheme: 'raw',
    fixedExit: true,
    hint: '推荐：v2rayNG / FlClash / Stash 均可直接扫码导入；用手机相机扫还能自动登记机型。',
  },
  {
    id: 'mob-v2rayng',
    name: 'v2rayNG',
    short: 'v2rayNG',
    osTag: 'Android',
    format: 'v2rayng',
    icon: v2rayIcon,
    scheme: 'raw',
    fixedExit: true,
    hint: '打开 v2rayNG 右上角「+ → 扫描二维码」直扫即用，内置完整 Xray 两跳固定出口与自动切线。',
  },
  {
    id: 'mob-flclash',
    name: 'FlClash / CMFA',
    short: 'FlClash',
    osTag: 'Android',
    format: 'clash',
    icon: clashIcon,
    scheme: 'clash',
    fixedExit: true,
    hint: 'Android 首选 Mihomo 客户端：App 内扫码或用手机浏览器点「一键拉起」即可导入。',
  },
  {
    id: 'mob-stash',
    name: 'Stash',
    short: 'Stash',
    osTag: 'iOS',
    format: 'stash',
    icon: stashIcon,
    scheme: 'clash',
    fixedExit: true,
    hint: 'iOS 固定出口首选：用 iPhone 相机扫码或手机端直接点「一键拉起」，完整支持两跳链式代理。',
  },
  {
    id: 'mob-v2box',
    name: 'V2Box',
    short: 'V2Box',
    osTag: 'iOS',
    format: 'v2ray',
    icon: v2rayIcon,
    scheme: 'v2box',
    hint: 'iOS / 鸿蒙 / Android 通用：复制下方手机专属链接粘贴到 V2Box 订阅导入，或用系统相机扫码拉起。',
  },
  {
    id: 'mob-shadowrocket',
    name: 'Shadowrocket',
    short: '小火箭',
    osTag: 'iOS',
    format: 'clash-to-shadowrocket',
    icon: shadowrocketIcon,
    scheme: 'shadowrocket',
    hint: '打开小火箭首页左上角「扫一扫」对准左侧二维码秒导，路由切为「配置」模式即可。',
  },
  {
    id: 'mob-surge',
    name: 'Surge iOS',
    short: 'Surge',
    osTag: 'iOS',
    format: 'surge',
    icon: surgeIcon,
    scheme: 'surge',
    hint: '用 iPhone 相机扫码或手机端点击「一键拉起」自动从 URL 安装配置。',
  },
  {
    id: 'mob-loon',
    name: 'Loon / QuanX',
    short: 'Loon',
    osTag: 'iOS',
    format: 'loon',
    icon: loonIcon,
    scheme: 'loon',
    hint: '用 iPhone 相机扫码拉起 Loon，或切换「纯网址码」手动添加节点订阅。',
  },
  {
    id: 'mob-surfboard',
    name: 'Surfboard',
    short: 'Surfboard',
    osTag: 'Android',
    format: 'surfboard',
    icon: surfboardIcon,
    scheme: 'raw',
    hint: '在 Surfboard「配置 → + → 从 URL 导入」粘贴专属链接或直接扫码。',
  },
  {
    id: 'mob-singbox',
    name: 'sing-box',
    short: 'sing-box',
    osTag: 'Android',
    format: 'sing-box',
    icon: singboxIcon,
    scheme: 'raw',
    hint: '在 sing-box (SFA) 新建 Remote Profile 粘贴专属链接或扫码导入。',
  },
]

function detectDesktopOs(): DesktopOsId {
  if (typeof navigator === 'undefined') return 'macos'
  const ua = navigator.userAgent.toLowerCase()
  if (ua.includes('windows')) return 'windows'
  if (ua.includes('linux') && !ua.includes('android')) return 'linux'
  return 'macos'
}

function buildAppLaunchLink(
  scheme: QrSchemeId,
  url: string,
  remark: string
): string | null {
  const encUrl = encodeURIComponent(url)
  const encName = encodeURIComponent(remark || 'SmartRealm')
  if (scheme === 'clash')
    return `clash://install-config?url=${encUrl}&name=${encName}`
  if (scheme === 'shadowrocket')
    return `shadowrocket://add/sub://${Base64.encode(url)}?remark=${encName}`
  if (scheme === 'v2rayng')
    return `v2rayng://install-sub?url=${encUrl}#${encName}`
  if (scheme === 'v2box')
    return `v2box://install-sub?url=${encUrl}&name=${encName}`
  if (scheme === 'surge') return `surge:///install-config?url=${encUrl}`
  if (scheme === 'loon') return `loon://import?sub=${encUrl}&name=${encName}`
  return null
}

const PALETTE = ['#2563eb', '#0d9488', '#d97706', '#7c3aed', '#e11d48']

function maskUrl(raw: string) {
  try {
    const u = new URL(raw)
    const token = u.searchParams.get('token')
    if (token && token.length > 8) {
      u.searchParams.set('token', `${token.slice(0, 4)}…${token.slice(-4)}`)
    }
    const clean = `${u.host}${u.pathname}${u.search}`
    return clean.length > 52
      ? `${clean.slice(0, 32)}…${clean.slice(-16)}`
      : clean
  } catch {
    return raw.length > 52 ? `${raw.slice(0, 32)}…${raw.slice(-16)}` : raw
  }
}

function parsePolicy(note?: string | null) {
  if (!note) return []
  return note
    .split(/[·｜|]/)
    .map((x) => x.trim())
    .filter(Boolean)
}

function SubscriptionPage() {
  const { auth } = useAuthStore()
  const { data: profile } = useQuery({
    queryKey: ['profile'],
    queryFn: profileQueryFn,
  })
  const [selectedFileId, setSelectedFileId] = useState<number | null>(null)
  const [desktopOs, setDesktopOs] = useState<DesktopOsId>(() =>
    detectDesktopOs()
  )
  const [selectedDesktopToolByOs, setSelectedDesktopToolByOs] = useState<
    Record<string, string>
  >({})
  const [selectedMobileToolId, setSelectedMobileToolId] =
    useState<string>('mob-auto')
  const [qrMode, setQrMode] = useState<'deeplink' | 'raw'>('deeplink')
  const [revealDesktopUrl, setRevealDesktopUrl] = useState(false)
  const [desktopAgentLabel, setDesktopAgentLabel] = useState('')
  const [desktopAgentCreating, setDesktopAgentCreating] = useState(false)
  const [desktopAgentPair, setDesktopAgentPair] = useState<{
    token: string
    fid: number
    label: string
  } | null>(null)

  type LocalDetectedApp = {
    id: string
    name: string
    toolGroup: string
    format: string
    path: string
    running: boolean
    importMethod: string
    importHint: string
  }
  const [localApps, setLocalApps] = useState<LocalDetectedApp[]>([])
  const [localAgentDetected, setLocalAgentDetected] = useState(false)
  const [localBuiltinRunning, setLocalBuiltinRunning] = useState(false)
  const [probingLocalApps, setProbingLocalApps] = useState(false)
  const [importingAppId, setImportingAppId] = useState<string | null>(null)
  const [desktopModeTab, setDesktopModeTab] = useState<'allinone' | 'thirdparty'>('allinone')
  const [showNewPcInstaller, setShowNewPcInstaller] = useState(false)

  const probeLocalApps = async () => {
    setProbingLocalApps(true)
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 1800)
    try {
      const res = await fetch('http://127.0.0.1:28931/apps', {
        signal: ctrl.signal,
        cache: 'no-store',
      })
      if (res.ok) {
        const data = await res.json()
        setLocalAgentDetected(true)
        setLocalBuiltinRunning(!!data?.builtinRunning)
        setLocalApps(Array.isArray(data?.apps) ? data.apps : [])
      }
    } catch {
      // Agent not installed or older than v0.9.2
    } finally {
      clearTimeout(timer)
      setProbingLocalApps(false)
    }
  }

  useEffect(() => {
    void probeLocalApps()
  }, [])
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [rotateConfirmOpen, setRotateConfirmOpen] = useState(false)
  const [selectedMobileId, setSelectedMobileId] = useState<string>('')
  const [showMobileDetails, setShowMobileDetails] = useState(false)
  const [showMeshGuide, setShowMeshGuide] = useState(false)
  const [addPhoneOpen, setAddPhoneOpen] = useState(false)
  const [pairFailedFid, setPairFailedFid] = useState<number | null>(null)
  const nowSec = useNowSec(5_000)
  const mobileScope: MobileDeviceScope = profile?.is_admin ? 'admin' : 'user'
  const mobileActions = useMobileDeviceActions(mobileScope)

  const { data: subscribeFilesData } = useQuery({
    refetchInterval: 60_000,
    queryKey: ['user-subscriptions', profile?.username],
    queryFn: async () => {
      const response = await api.get('/api/subscriptions')
      return response.data as {
        subscriptions: SubscribeFile[]
        user_short_code: string
      }
    },
    enabled: Boolean(auth.signedIn && profile?.username),
    staleTime: 60 * 1000,
  })

  const subscribeFiles = useMemo(() => {
    const files = subscribeFilesData?.subscriptions ?? []
    const used = (file: SubscribeFile) =>
      Number(personalUsage(file.description)?.total ?? -1)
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
    enabled: auth.signedIn,
    staleTime: 5 * 60 * 1000,
  })
  const userToken = tokenData?.token ?? ''

  const queryClient = useQueryClient()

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

  const { data: mobileDevicesData } = useMobileDevices(
    Boolean(auth.signedIn && profile),
    mobileScope
  )
  const rawMobileDevices = mobileDevicesData ?? []
  const allMobileDevices = rawMobileDevices.filter(
    (d) => d.status !== 'pending'
  )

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
    enabled: Boolean(auth.signedIn && profile?.is_admin),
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
    SR_CN_ENTRY_ORIGIN ||
    api.defaults.baseURL ||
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

  const activeFile =
    subscribeFiles.find((f) => f.id === selectedFileId) ??
    subscribeFiles[0] ??
    null
  const activeFileIdx = activeFile
    ? Math.max(
        0,
        subscribeFiles.findIndex((f) => f.id === activeFile.id)
      )
    : 0
  const activeAccent = PALETTE[activeFileIdx % PALETTE.length]
  const activeShortName = activeFile
    ? activeFile.name.replace(/^SmartRealm\s*[·｜|_-]\s*/i, '')
    : ''
  const activeUsage = activeFile ? personalUsage(activeFile.description) : null

  // Desktop platform & tool
  const desktopPlat =
    DESKTOP_PLATFORMS.find((p) => p.id === desktopOs) ?? DESKTOP_PLATFORMS[0]
  const desktopTool =
    desktopPlat.tools.find(
      (t) => t.id === selectedDesktopToolByOs[desktopPlat.id]
    ) ?? desktopPlat.tools[0]

  // Mobile tool & bound phones (always visible alongside desktop!)
  const mobileTool =
    MOBILE_TOOLS.find((t) => t.id === selectedMobileToolId) ?? MOBILE_TOOLS[0]

  const activeFileRawMobiles = activeFile
    ? rawMobileDevices.filter((m) => m.fid === activeFile.id)
    : []
  const boundMobiles = activeFileRawMobiles.filter(
    (m) => m.token && m.status === 'active'
  )
  const activeMobileDev =
    boundMobiles.find((m) => m.id === selectedMobileId) ?? null

  const pairDevice: MobileDeviceRecord | null = !activeMobileDev
    ? activeFileRawMobiles.find(
        (m) =>
          m.status === 'pending' &&
          m.token &&
          !m.revoked &&
          m.expiresAt - nowSec > 30
      ) ?? null
    : null

  const needPair = Boolean(
    activeFile &&
      !activeMobileDev &&
      !pairDevice &&
      mobileDevicesData !== undefined &&
      pairFailedFid !== activeFile.id
  )
  const activeFileId = activeFile?.id
  const pairRequestRef = useRef<number | null>(null)
  useEffect(() => {
    if (!needPair || activeFileId === undefined) return
    if (pairRequestRef.current === activeFileId) return
    pairRequestRef.current = activeFileId
    void mobileActions
      .createPair(activeFileId)
      .then((created) => {
        if (!created) setPairFailedFid(activeFileId)
        else setPairFailedFid(null)
      })
      .finally(() => {
        pairRequestRef.current = null
      })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needPair, activeFileId])

  // Notify when a pending QR code is claimed by a phone
  const shownPairIdRef = useRef<string | null>(null)
  useEffect(() => {
    const prevId = shownPairIdRef.current
    shownPairIdRef.current = pairDevice?.id ?? null
    if (!prevId || prevId === pairDevice?.id) return
    const claimed = (mobileDevicesData ?? []).find(
      (m) => m.id === prevId && m.status === 'active'
    )
    if (claimed) {
      toast.success(
        `已登记：${claimed.label || '新手机'}，二维码已自动切换为下一台手机的新码`
      )
    }
  }, [pairDevice?.id, mobileDevicesData])

  const remark = activeFile?.name
    ? `#${encodeURIComponent(activeFile.name)}`
    : ''

  // Desktop URL & launch link
  const desktopBaseURL = activeFile
    ? activeFile.raw_output
      ? buildSubscriptionURL(
          activeFile.filename,
          activeFile.file_short_code,
          activeFile.custom_short_code,
          undefined
        )
      : buildSubscriptionURL(
          activeFile.filename,
          activeFile.file_short_code,
          activeFile.custom_short_code,
          desktopTool.format
        )
    : ''
  const desktopURL = desktopBaseURL ? `${desktopBaseURL}${remark}` : ''
  const desktopLaunchURL =
    activeFile && !activeFile.raw_output
      ? buildAppLaunchLink(desktopTool.scheme, desktopBaseURL, activeFile.name)
      : null

  // Mobile URL, QR value & launch link — STRICTLY device-bound (/api/mobile/sub/<token>), never fall back to naked short links!
  const pairBaseURL = pairDevice?.token ? mobileDeviceURL(pairDevice.token) : ''
  const activeMobileBaseURL = activeMobileDev?.token
    ? mobileDeviceURL(activeMobileDev.token)
    : pairBaseURL

  const mobileCopyURL = activeMobileBaseURL
    ? `${activeMobileBaseURL}${remark}`
    : ''
  const mobileLaunchURL =
    activeFile && !activeFile.raw_output && activeMobileBaseURL
      ? buildAppLaunchLink(
          mobileTool.scheme,
          activeMobileBaseURL,
          activeFile.name
        )
      : null

  const mobileQrValue = activeMobileDev
    ? mobileCopyURL
    : qrMode === 'deeplink' && mobileLaunchURL
      ? mobileLaunchURL
      : mobileCopyURL

  const handleDirectImport = async (app: {
    id: string
    name: string
    format: string
  }) => {
    if (!activeFile) return
    const targetSubURL = activeFile.raw_output
      ? buildSubscriptionURL(
          activeFile.filename,
          activeFile.file_short_code,
          activeFile.custom_short_code,
          undefined
        )
      : buildSubscriptionURL(
          activeFile.filename,
          activeFile.file_short_code,
          activeFile.custom_short_code,
          app.format || 'clash'
        )
    if (!targetSubURL) {
      toast.error('当前订阅链接尚未就绪')
      return
    }
    setImportingAppId(app.id)
    try {
      const res = await fetch('http://127.0.0.1:28931/import-app', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          appId: app.id,
          subUrl: targetSubURL,
          name: activeFile.name || 'SmartRealm',
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || !data?.ok) {
        toast.error(data?.error || `导入到 ${app.name} 失败`)
      } else {
        toast.success(data.message || `已直接导入到 ${app.name}`)
      }
    } catch {
      toast.error('未连接到本机 SmartRealm Agent（需 v0.9.2+）')
    } finally {
      setImportingAppId(null)
    }
  }

  const handleCopy = async (urlText: string, label: string) => {
    if (!urlText) return
    try {
      await navigator.clipboard.writeText(urlText)
      setCopiedKey(urlText)
      window.setTimeout(
        () => setCopiedKey((cur) => (cur === urlText ? null : cur)),
        1800
      )
      toast.success(`已复制 ${label} 专属订阅链接`)
    } catch {
      setRevealDesktopUrl(true)
      toast.error('剪贴板受限，已为您展开完整链接请手动复制')
    }
  }

  return (
    <main className={s.page}>
      {/* Top Frosted Command Bar */}
      <div className={s.deck}>
        <div className={s.deckLeft}>
          <span className={s.beacon} />
          <h1>订阅与跨端接入中心</h1>
          {subscribeFiles.length > 0 && (
            <span className={s.countPill}>{subscribeFiles.length} 个凭证</span>
          )}
        </div>

        <div className={s.deckRight}>
          {profile && (
            <RoutingPolicy
              key={profile.username}
              username={profile.username}
              admin={profile.is_admin}
            />
          )}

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
                        固定出口{' '}
                        <strong>
                          {ipMatch
                            ? ipMatch[1]
                            : part.replace('固定出口', '').trim()}
                        </strong>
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
                点选下方成员凭证即可切换对应电脑与手机签发台，切勿把管理员凭证链接发给他人。
              </TooltipContent>
            </Tooltip>
          )}
        </div>
      </div>

      {subscribeFiles.length === 0 ? (
        <Card className='w-full border-dashed shadow-none'>
          <CardHeader>
            <CardTitle>暂无可用订阅</CardTitle>
            <CardDescription>
              管理员尚未为您分配订阅链接，请联系管理员进行分配。
            </CardDescription>
          </CardHeader>
        </Card>
      ) : (
        <>
          {/* Zone 1: Compact Member Credential Selector Rail */}
          {subscribeFiles.length > 1 && (
            <section className={s.credRail} aria-label='切换订阅凭证'>
              {subscribeFiles.map((file, idx) => {
                const usage = personalUsage(file.description)
                const accent = PALETTE[idx % PALETTE.length]
                const shortName = file.name.replace(
                  /^SmartRealm\s*[·｜|_-]\s*/i,
                  ''
                )
                const monogram = shortName.slice(0, 1).toUpperCase() || 'S'
                const isSelected = activeFile?.id === file.id
                const sharePct =
                  usage && totalAll > 0
                    ? (Number(usage.total) / totalAll) * 100
                    : 0
                const sum = usage ? Number(usage.up) + Number(usage.down) : 0
                const filePhoneCount = allMobileDevices.filter(
                  (m) => m.fid === file.id && m.status !== 'pending'
                ).length

                return (
                  <div
                    key={file.id}
                    role='button'
                    tabIndex={0}
                    className={s.credTile}
                    data-active={isSelected ? 'true' : 'false'}
                    onClick={() => {
                      setSelectedFileId(file.id)
                      setSelectedMobileId('')
                      setRevealDesktopUrl(false)
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        setSelectedFileId(file.id)
                        setSelectedMobileId('')
                        setRevealDesktopUrl(false)
                      }
                    }}
                  >
                    <div className={s.credTileTop}>
                      <div
                        className={s.credAvatar}
                        style={{
                          background: `linear-gradient(135deg, ${accent}, color-mix(in srgb, ${accent} 70%, #0f172a))`,
                        }}
                      >
                        {monogram}
                      </div>
                      <div className={s.credInfo}>
                        <div className={s.credNameRow}>
                          <strong>{shortName}</strong>
                          {file.latest_version ? (
                            <span className={s.metaPill}>
                              v{file.latest_version}
                            </span>
                          ) : null}
                        </div>
                        <div className={s.credSubMeta}>
                          <span>
                            {file.expire_at
                              ? '到期 ' +
                                dateFormatter.format(new Date(file.expire_at))
                              : '永久有效'}
                          </span>
                          {filePhoneCount > 0 && (
                            <span>· {filePhoneCount} 手机</span>
                          )}
                        </div>
                      </div>
                      {profile?.is_admin && (
                        <div onClick={(e) => e.stopPropagation()}>
                          <EditSubscription file={file} compact />
                        </div>
                      )}
                    </div>
                    <div className={s.credFoot}>
                      <div className={s.credUsageRow}>
                        <b>{usage ? `${usage.total} GiB` : '0.00 GiB'}</b>
                        <span>
                          {!usage || sharePct <= 0
                            ? '—'
                            : sharePct < 0.1
                              ? '<0.1%'
                              : `${sharePct.toFixed(1)}%`}
                        </span>
                      </div>
                      <div className={s.credMiniBar} aria-hidden>
                        {sum > 0 && (
                          <>
                            <div
                              style={{
                                width: `${(100 * Number(usage!.up)) / sum}%`,
                                background: '#3b82f6',
                              }}
                            />
                            <div
                              style={{
                                flex: 1,
                                background: '#14b8a6',
                              }}
                            />
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                )
              })}
            </section>
          )}

          {/* Active Credential Unified Summary */}
          {activeFile && (
            <>
              <section className={s.activeSummary}>
                <div className={s.activeSummaryLeft}>
                  <div
                    className={s.credAvatar}
                    style={{
                      background: `linear-gradient(135deg, ${activeAccent}, color-mix(in srgb, ${activeAccent} 70%, #0f172a))`,
                    }}
                  >
                    {activeShortName.slice(0, 1).toUpperCase() || 'S'}
                  </div>
                  <div className={s.activeSummaryTitle}>
                    <h2>
                      {activeFile.name}
                      <span className={s.mobileCountBadge}>
                        <Smartphone size={11} />
                        已绑定 {boundMobiles.length} 台手机
                      </span>
                    </h2>
                    <p>
                      左侧一键复制或拉起电脑/路由客户端，右侧扫码即绑定新手机并集中管理名下手机
                    </p>
                  </div>
                </div>

                <div className={s.activeUsageChips}>
                  {activeUsage && (
                    <>
                      <span>
                        累计 <strong>{activeUsage.total} GiB</strong>
                      </span>
                      <span className='inline-flex items-center gap-0.5'>
                        <ArrowUpRight className='size-3 text-blue-500' />
                        {activeUsage.up}G
                      </span>
                      <span className='inline-flex items-center gap-0.5'>
                        <ArrowDownLeft className='size-3 text-teal-500' />
                        {activeUsage.down}G
                      </span>
                    </>
                  )}
                  {profile?.is_admin && subscribeFiles.length === 1 && (
                    <EditSubscription file={activeFile} />
                  )}
                </div>
              </section>

              {/* Zone 2: Unified Dual-Track Studio (Desktop/Router + Mobile QR/Fleet side-by-side) */}
              <section
                className={s.dualStudio}
                aria-label='电脑与手机统一接入工作台'
              >
                {/* === LEFT TRACK: Desktop & Router === */}
                <div className={s.trackCard}>
                  <div className={s.trackHead}>
                    <div className={s.trackTitleWrap}>
                      <span className={s.trackIcon} data-kind='desktop'>
                        <Laptop size={17} />
                      </span>
                      <div className={s.trackTitleText}>
                        <h3>电脑与路由接入</h3>
                        <p>一步安装全合一客户端（内置代理 · 组网 · 远程协助），无需单独装 v2rayN</p>
                      </div>
                    </div>

                    {!activeFile.raw_output && (
                      <div
                        className={s.osSwitch}
                        role='tablist'
                        aria-label='选择电脑操作系统'
                      >
                        {DESKTOP_PLATFORMS.map((p) => {
                          const Icon =
                            p.id === 'macos'
                              ? Laptop
                              : p.id === 'windows'
                                ? Monitor
                                : Terminal
                          return (
                            <button
                              key={p.id}
                              type='button'
                              role='tab'
                              aria-selected={desktopPlat.id === p.id}
                              className={s.osBtn}
                              data-active={
                                desktopPlat.id === p.id ? 'true' : 'false'
                              }
                              onClick={() => setDesktopOs(p.id)}
                            >
                              <Icon size={13} />
                              {p.label}
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </div>

                  {/* Clean 2-Tab Mode Switcher: All-in-One Client vs Third-Party Apps */}
                  {!activeFile.raw_output && (
                    <div
                      className='grid grid-cols-2 gap-1.5 rounded-xl border border-border/70 bg-muted/40 p-1'
                      role='tablist'
                      aria-label='选择电脑接入方式'
                    >
                      <button
                        type='button'
                        role='tab'
                        aria-selected={desktopModeTab === 'allinone'}
                        onClick={() => setDesktopModeTab('allinone')}
                        className={`flex h-9 cursor-pointer items-center justify-center gap-1.5 rounded-lg text-xs font-semibold transition-all ${
                          desktopModeTab === 'allinone'
                            ? 'bg-background text-foreground shadow-xs ring-1 ring-border/70'
                            : 'text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        <Sparkles className='size-3.5 text-primary' />
                        <span>全合一客户端</span>
                        <span className='rounded-full bg-primary/12 px-1.5 py-0.5 text-[10px] font-semibold text-primary'>
                          推荐
                        </span>
                      </button>
                      <button
                        type='button'
                        role='tab'
                        aria-selected={desktopModeTab === 'thirdparty'}
                        onClick={() => setDesktopModeTab('thirdparty')}
                        className={`flex h-9 cursor-pointer items-center justify-center gap-1.5 rounded-lg text-xs font-semibold transition-all ${
                          desktopModeTab === 'thirdparty'
                            ? 'bg-background text-foreground shadow-xs ring-1 ring-border/70'
                            : 'text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        <Laptop className='size-3.5' />
                        <span>第三方应用 / 手动导入</span>
                        {localApps.length > 0 && (
                          <span className='rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300'>
                            已检测 {localApps.length}
                          </span>
                        )}
                      </button>
                    </div>
                  )}

                  {/* === TAB 1: All-in-One SmartRealm Client === */}
                  {!activeFile.raw_output && desktopModeTab === 'allinone' && (
                    <div className='space-y-3'>
                      {/* When local SmartRealm Agent is already installed on THIS computer */}
                      {localAgentDetected && (
                        <div className='rounded-xl border border-emerald-500/30 bg-emerald-500/6 p-3.5 space-y-2.5'>
                          <div className='flex items-center justify-between gap-2 flex-wrap'>
                            <div className='flex items-center gap-2'>
                              <span className='inline-block size-2 rounded-full bg-emerald-500 shadow-[0_0_0_3px_rgba(16,185,129,0.2)]' />
                              <strong className='text-xs text-foreground'>本机已安装 灵域 · CloudRealm 全合一客户端</strong>
                              <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${localBuiltinRunning ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'bg-muted text-muted-foreground'}`}>
                                {localBuiltinRunning ? '内置内核运行中' : '内置内核就绪'}
                              </span>
                            </div>
                            <button
                              type='button'
                              className='inline-flex items-center gap-1 rounded-md border border-border bg-background/80 px-2 py-0.5 text-[11px] text-muted-foreground hover:text-foreground cursor-pointer'
                              disabled={probingLocalApps}
                              onClick={() => void probeLocalApps()}
                            >
                              <RefreshCw className={`size-3 ${probingLocalApps ? 'animate-spin' : ''}`} />
                              <span>刷新状态</span>
                            </button>
                          </div>
                          <p className='text-[11.5px] leading-relaxed text-muted-foreground'>
                            可直接把当前订阅一键同步到本机内置内核（免 v2rayN）；异地组网与远程协助在菜单栏 / 托盘 <strong>S 图标</strong> 中一键开关。
                          </p>
                          <div className='flex flex-wrap items-center gap-2'>
                            <button
                              type='button'
                              className={s.primaryBtn}
                              style={{ width: 'auto', padding: '0 14px', height: 34, fontSize: 12 }}
                              disabled={importingAppId === 'builtin'}
                              onClick={() =>
                                void handleDirectImport({
                                  id: 'builtin',
                                  name: '灵域 内置内核',
                                  format: 'clash',
                                })
                              }
                            >
                              <Sparkles size={13.5} />
                              <span>
                                {importingAppId === 'builtin'
                                  ? '正在同步生效…'
                                  : localBuiltinRunning
                                    ? '一键同步最新订阅'
                                    : '一键导入并启动内置代理'}
                              </span>
                            </button>
                            <button
                              type='button'
                              className={s.secondaryBtn}
                              style={{ height: 34, fontSize: 12 }}
                              onClick={() => setShowNewPcInstaller((v) => !v)}
                            >
                              <Plus size={13.5} />
                              <span>{showNewPcInstaller ? '收起新电脑安装' : '给其他新电脑安装'}</span>
                            </button>
                          </div>
                        </div>
                      )}

                      {/* New PC 1-Step Installer (always open if agent not detected locally, toggleable otherwise) */}
                      {(!localAgentDetected || showNewPcInstaller) && (
                        <div className={s.vaultPanel}>
                          <div className={s.vaultMeta}>
                            <span className='inline-flex items-center gap-2'>
                              <span className='inline-flex items-center rounded-full bg-primary px-2 py-0.5 text-[10px] font-semibold text-primary-foreground'>
                                桌面应用 · 下载即用
                              </span>
                              <strong>灵域 · CloudRealm 客户端（{desktopPlat.label}）</strong>
                            </span>
                            <span className='inline-flex items-center gap-1.5 text-[10.5px] text-muted-foreground'>
                              <span>内置代理</span>·<span>异地组网</span>·<span>远程桌面</span>
                            </span>
                          </div>
                          <p className='text-[11.5px] leading-relaxed text-muted-foreground'>
                            真正的独立桌面应用，<strong>无需再装 v2rayN、Tailscale 或额外探针</strong>，也不用敲任何终端命令。下载打开后用你的后台账号登录，就会自动联网和组网。
                          </p>
                          {/* Step 1: Real App Download Buttons */}
                          {(() => {
                            const origin = SR_CN_ENTRY_ORIGIN || (typeof window !== 'undefined' ? window.location.origin : '')
                            const appDls =
                              desktopPlat.id === 'macos'
                                ? [
                                    { label: '下载 CloudRealm.dmg (M 芯片)', file: 'CloudRealm-macOS-arm64.dmg', primary: true },
                                    { label: 'Intel Mac (.dmg)', file: 'CloudRealm-macOS-amd64.dmg', primary: false },
                                  ]
                                : desktopPlat.id === 'windows'
                                  ? [
                                      { label: '下载 灵域 安装包 (支持自定义路径)', file: 'CloudRealm-Windows-x64-Setup.exe', primary: true },
                                      { label: '绿色便携版 (.exe)', file: 'CloudRealm-Windows-x64.exe', primary: false },
                                    ]
                                  : [
                                      { label: '下载 Linux x64 (无界面 CLI)', file: '../smartrealm-agent-linux-amd64', primary: true },
                                      { label: 'Linux ARM64', file: '../smartrealm-agent-linux-arm64', primary: false },
                                    ]
                            return (
                              <div className='flex flex-wrap items-center gap-2'>
                                {appDls.map((d) => {
                                  const href = d.file.startsWith('../')
                                    ? `${origin}/agent/${d.file.slice(3)}`
                                    : `${origin}/agent/core/${d.file}`
                                  return (
                                    <a
                                      key={d.file}
                                      href={href}
                                      download={d.file.replace('../', '')}
                                      className={d.primary ? s.primaryBtn : s.secondaryBtn}
                                      style={d.primary ? { width: 'auto', padding: '0 14px', height: 36, fontSize: 12.5 } : { height: 36, fontSize: 12 }}
                                    >
                                      <Download size={14} />
                                      <span>{d.label}</span>
                                    </a>
                                  )
                                })}
                              </div>
                            )
                          })()}
                          <div className={s.stepsList}>
                            <div className={s.stepItem}>
                              <span className={s.stepNum}>1</span>
                              <span>
                                {desktopPlat.id === 'macos'
                                  ? '下载上方安装包，把「灵域」拖进「应用程序」并双击打开（首次若提示未验证开发者，右键点一次「打开」）'
                                  : desktopPlat.id === 'windows'
                                    ? '下载上方安装包并运行（支持自定义安装路径；首次 SmartScreen 点一次「更多信息 → 仍要运行」）'
                                    : '下载对应架构无界面二进制或使用下方终端一键安装命令'}
                              </span>
                            </div>
                            <div className={s.stepItem}>
                              <span className={s.stepNum}>2</span>
                              <span>
                                {desktopPlat.id === 'linux'
                                  ? '点击下方「获取 10 分钟激活码」，用生成的一行命令接入'
                                  : '在应用里输入你的后台账号和密码登录。替别人的电脑接入、不方便填密码时，可以改用下方的激活码'}
                              </span>
                            </div>
                            <div className={s.stepItem}>
                              <span className={s.stepNum}>3</span>
                              <span>自动配置内置代理、异地组网与远程桌面，常驻菜单栏云环图标一键管理</span>
                            </div>
                          </div>
                          <div className='flex flex-wrap items-center gap-2'>
                            <input
                              type='text'
                              value={desktopAgentLabel}
                              onChange={(e) => setDesktopAgentLabel(e.target.value)}
                              placeholder={`设备备注（可选，如：${desktopPlat.id === 'windows' ? '办公室 Windows' : 'MacBook Pro'}）`}
                              className='h-9 flex-1 min-w-[180px] rounded-lg border border-border bg-background/80 px-3 text-xs text-foreground outline-none focus:border-primary'
                            />
                            <button
                              type='button'
                              className={s.secondaryBtn}
                              style={{ height: 36, padding: '0 14px', fontSize: 12 }}
                              disabled={desktopAgentCreating}
                              onClick={async () => {
                                if (!activeFile) return
                                setDesktopAgentCreating(true)
                                try {
                                  const res = await api.post('/api/smartrealm/overview', {
                                    action: 'device_pair',
                                    fid: String(activeFile.id),
                                    label: desktopAgentLabel.trim(),
                                  })
                                  if (!res.data?.ok || !res.data?.data?.token) {
                                    toast.error(res.data?.detail || '生成激活码失败')
                                  } else {
                                    setDesktopAgentPair({
                                      token: res.data.data.token,
                                      fid: activeFile.id,
                                      label: desktopAgentLabel.trim(),
                                    })
                                    toast.success('已生成 10 分钟激活码，粘贴进灵域桌面客户端即可')
                                  }
                                } catch (e: any) {
                                  toast.error(e?.response?.data?.detail || e?.message || '生成激活码失败')
                                } finally {
                                  setDesktopAgentCreating(false)
                                }
                              }}
                            >
                              <Sparkles size={14} />
                              <span>{desktopAgentCreating ? '生成中...' : '获取 10 分钟激活码'}</span>
                            </button>
                          </div>
                          {desktopAgentPair && desktopAgentPair.fid === activeFile.id && (() => {
                            const origin = SR_CN_ENTRY_ORIGIN || (typeof window !== 'undefined' ? window.location.origin : '')
                            const cmd =
                              desktopPlat.id === 'windows'
                                ? `[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; $env:SR_SERVER="${origin}"; $env:SR_TOKEN="${desktopAgentPair.token}";${desktopAgentPair.label ? ` $env:SR_NAME="${desktopAgentPair.label}";` : ''} irm ${origin}/agent/install.ps1 | iex`
                                : `curl -fsSL ${origin}/agent/install.sh | bash -s -- --server ${origin} --token ${desktopAgentPair.token}${desktopAgentPair.label ? ` --name "${desktopAgentPair.label}"` : ''}`
                            return (
                              <div className='space-y-2'>
                                <div className='flex items-center justify-between gap-2 rounded-lg border border-primary/35 bg-primary/5 px-3 py-2.5'>
                                  <div className='min-w-0'>
                                    <div className='text-[10.5px] font-medium text-muted-foreground'>
                                      一次性激活码（10 分钟内有效 · 直接粘贴到灵域 · CloudRealm 桌面客户端）
                                    </div>
                                    <code className='mt-0.5 block font-mono text-sm font-bold tracking-wide text-primary select-all'>
                                      {desktopAgentPair.token}
                                    </code>
                                  </div>
                                  <button
                                    type='button'
                                    className={s.primaryBtn}
                                    style={{ width: 'auto', height: 32, padding: '0 12px', fontSize: 12 }}
                                    onClick={() => void handleCopy(desktopAgentPair.token, '激活码')}
                                  >
                                    {copiedKey === desktopAgentPair.token ? <Check size={13} /> : <Copy size={13} />}
                                    <span>{copiedKey === desktopAgentPair.token ? '已复制' : '复制激活码'}</span>
                                  </button>
                                </div>
                                {desktopPlat.id === 'linux' && (
                                  <details className='rounded-lg border border-border/60 bg-background/60 px-2.5 py-1.5 text-[11px]'>
                                    <summary className='cursor-pointer select-none text-muted-foreground hover:text-foreground'>
                                      Linux 服务器 / 软路由：终端一行命令无界面接入
                                    </summary>
                                    <div className='mt-2 flex items-center gap-2'>
                                      <code className='flex-1 break-all font-mono text-[10.5px] text-foreground select-all'>
                                        {cmd}
                                      </code>
                                      <button
                                        type='button'
                                        className={s.secondaryBtn}
                                        style={{ height: 28, fontSize: 11 }}
                                        onClick={() => void handleCopy(cmd, 'Linux 终端安装命令')}
                                      >
                                        {copiedKey === cmd ? '已复制' : '复制'}
                                      </button>
                                    </div>
                                  </details>
                                )}
                              </div>
                            )
                          })()}
                        </div>
                      )}

                      {/* Direct App Download Strip when already installed locally (for sharing to other devices) */}
                      {localAgentDetected && !showNewPcInstaller && (() => {
                        const origin = SR_CN_ENTRY_ORIGIN || (typeof window !== 'undefined' ? window.location.origin : '')
                        const downloads =
                          desktopPlat.id === 'macos'
                            ? [
                                { label: 'CloudRealm.dmg (M 芯片)', href: `${origin}/agent/core/CloudRealm-macOS-arm64.dmg` },
                                { label: 'CloudRealm.dmg (Intel)', href: `${origin}/agent/core/CloudRealm-macOS-amd64.dmg` },
                              ]
                            : desktopPlat.id === 'windows'
                              ? [
                                  { label: '灵域 安装包 (支持自定义路径)', href: `${origin}/agent/core/CloudRealm-Windows-x64-Setup.exe` },
                                  { label: '绿色便携版 (.exe)', href: `${origin}/agent/core/CloudRealm-Windows-x64.exe` },
                                ]
                              : [
                                  { label: 'Linux x64 (CLI)', href: `${origin}/agent/smartrealm-agent-linux-amd64` },
                                  { label: 'Linux ARM64 (CLI)', href: `${origin}/agent/smartrealm-agent-linux-arm64` },
                                ]
                        return (
                          <div className='rounded-xl border border-border/70 bg-muted/20 p-3 space-y-2'>
                            <div className='flex items-center justify-between gap-2 flex-wrap'>
                              <span className='inline-flex items-center gap-1.5 text-xs font-semibold text-foreground'>
                                <Download className='size-3.5 text-primary' />
                                下载 灵域 · CloudRealm 桌面应用（{desktopPlat.label} · 国内免梯直连）
                              </span>
                            </div>
                            <div className='flex flex-wrap items-center gap-2'>
                              {downloads.map((d) => (
                                <a
                                  key={d.href}
                                  href={d.href}
                                  download
                                  className='inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:border-primary/60 hover:text-primary'
                                >
                                  <Download className='size-3.5 text-primary' />
                                  <span>{d.label}</span>
                                </a>
                              ))}
                            </div>
                          </div>
                        )
                      })()}

                      {/* Subtle single-line footer actions instead of raw shell blocks */}
                      <div className='flex items-center justify-between gap-2 px-1 text-[11px] text-muted-foreground'>
                        <span>内置 Ed25519 离线验签升级，应用内一键检测、由你决定是否更新</span>
                        {(() => {
                          const unCmd =
                            desktopPlat.id === 'windows'
                              ? 'Start-Process "$env:ProgramFiles\\CloudRealm\\app\\SmartRealm.exe" uninstall-program -Wait -EA 0; Get-Process smartrealm-agent -EA 0 | Stop-Process -Force; Remove-Item -Recurse -Force "$env:LOCALAPPDATA\\SmartRealm","$env:USERPROFILE\\.smartrealm-agent" -EA 0'
                              : desktopPlat.id === 'linux'
                                ? 'systemctl --user disable --now smartrealm-agent.service 2>/dev/null; pkill -f smartrealm-agent 2>/dev/null; rm -f ~/.config/systemd/user/smartrealm-agent.service ~/.local/bin/smartrealm-agent; rm -rf ~/.smartrealm-agent'
                                : 'launchctl unload -w ~/Library/LaunchAgents/ai.smartrealm.agent.plist 2>/dev/null; rm -f ~/Library/LaunchAgents/ai.smartrealm.agent.plist ~/.local/bin/smartrealm-agent; rm -rf ~/.smartrealm-agent'
                          return (
                            <button
                              type='button'
                              className='cursor-pointer text-muted-foreground underline-offset-2 hover:text-rose-500 hover:underline'
                              onClick={() => void handleCopy(unCmd, `${desktopPlat.label} 卸载命令`)}
                            >
                              复制卸载命令
                            </button>
                          )
                        })()}
                      </div>
                    </div>
                  )}

                  {/* === TAB 2: Detected Local Third-Party Apps + Manual Import === */}
                  {(activeFile.raw_output || desktopModeTab === 'thirdparty') && (
                    <div className='space-y-3'>
                      {!activeFile.raw_output && localAgentDetected && (
                        <div className='rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-3 space-y-2'>
                          <div className='flex items-center justify-between gap-2 flex-wrap'>
                            <span className='inline-flex items-center gap-1.5 text-xs font-semibold text-foreground'>
                              <span className='inline-block size-2 rounded-full bg-emerald-500' />
                              {localApps.length > 0
                                ? `已检测到本机安装的 ${localApps.length} 个第三方应用`
                                : '未检测到本机第三方代理应用'}
                            </span>
                            <button
                              type='button'
                              className='inline-flex items-center gap-1 rounded-md border border-border bg-background/80 px-2 py-0.5 text-[11px] text-muted-foreground hover:text-foreground cursor-pointer'
                              disabled={probingLocalApps}
                              onClick={() => void probeLocalApps()}
                            >
                              <RefreshCw className={`size-3 ${probingLocalApps ? 'animate-spin' : ''}`} />
                              <span>重新检测</span>
                            </button>
                          </div>
                          {localApps.length > 0 && (
                            <div className='flex flex-col gap-1.5'>
                              {localApps.map((app) => (
                                <div
                                  key={app.id}
                                  className='flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-background/85 px-2.5 py-2'
                                >
                                  <div className='min-w-0 flex flex-wrap items-center gap-1.5'>
                                    <span className='text-xs font-semibold text-foreground'>{app.name}</span>
                                    <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${app.running ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'bg-primary/10 text-primary'}`}>
                                      {app.running ? '运行中' : '已安装'}
                                    </span>
                                    <span className='text-[10.5px] text-muted-foreground'>{app.importHint}</span>
                                  </div>
                                  <button
                                    type='button'
                                    className={s.primaryBtn}
                                    style={{ width: 'auto', height: 28, padding: '0 12px', fontSize: 11.5 }}
                                    disabled={importingAppId === app.id}
                                    onClick={() => void handleDirectImport(app)}
                                  >
                                    {importingAppId === app.id ? '导入中…' : '直接导入'}
                                  </button>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}

                      {!activeFile.raw_output && (
                        <div className={s.toolGrid}>
                          {desktopPlat.tools.map((tool) => {
                            const isToolActive = tool.id === desktopTool.id
                            const matchedInstalled = localApps.find((a) => a.toolGroup === tool.scheme)
                            return (
                              <button
                                key={tool.id}
                                type='button'
                                className={s.toolCard}
                                data-active={isToolActive ? 'true' : 'false'}
                                onClick={() =>
                                  setSelectedDesktopToolByOs((prev) => ({
                                    ...prev,
                                    [desktopPlat.id]: tool.id,
                                  }))
                                }
                              >
                                <img src={tool.icon} alt={tool.name} />
                                <div className={s.toolCardBody}>
                                  <div className={s.toolCardHead}>
                                    <strong>{tool.name}</strong>
                                    <div className='inline-flex items-center gap-1'>
                                      {matchedInstalled && (
                                        <span className='rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300'>
                                          {matchedInstalled.running ? '运行中' : '已安装'}
                                        </span>
                                      )}
                                      <span
                                        className={s.toolTag}
                                        data-tone={tool.fixedExit ? 'fixed' : 'single'}
                                      >
                                        {tool.fixedExit ? '双跳固定' : '标准'}
                                      </span>
                                    </div>
                                  </div>
                                  <p className={s.toolDesc}>{tool.desc}</p>
                                </div>
                              </button>
                            )
                          })}
                        </div>
                      )}

                      {/* Desktop Vault & Primary Actions */}
                      <div className={s.vaultPanel}>
                        <div className={s.vaultMeta}>
                          <span>
                            当前签发：
                            <strong>
                              {activeFile.raw_output
                                ? '原始订阅直出'
                                : `${desktopPlat.label} · ${desktopTool.short}`}
                            </strong>
                          </span>
                          {!activeFile.raw_output && (
                            <span className={s.formatBadge}>
                              ?t={desktopTool.format}
                            </span>
                          )}
                        </div>

                        <div className={s.vaultBox}>
                          <Link2 className='size-3.5 shrink-0 text-muted-foreground' />
                          <code
                            title={
                              revealDesktopUrl
                                ? desktopURL
                                : '已脱敏展示，点右侧眼睛可查看完整链接'
                            }
                          >
                            {revealDesktopUrl ? desktopURL : maskUrl(desktopURL)}
                          </code>
                          <button
                            type='button'
                            className={s.vaultIconBtn}
                            title={revealDesktopUrl ? '隐藏完整链接' : '查看完整链接'}
                            onClick={() => setRevealDesktopUrl((v) => !v)}
                          >
                            {revealDesktopUrl ? <EyeOff size={13.5} /> : <Eye size={13.5} />}
                          </button>
                          <button
                            type='button'
                            className={s.vaultIconBtn}
                            data-copied={copiedKey === desktopURL ? 'true' : undefined}
                            title='复制完整链接'
                            onClick={() =>
                              void handleCopy(
                                desktopURL,
                                `${activeShortName} (${desktopTool.short})`
                              )
                            }
                          >
                            {copiedKey === desktopURL ? <Check size={13.5} /> : <Copy size={13.5} />}
                          </button>
                        </div>

                        {(() => {
                          const matchedApp = !activeFile.raw_output
                            ? localApps.find((a) => a.toolGroup === desktopTool.scheme)
                            : undefined
                          return (
                            <div className={matchedApp || desktopLaunchURL ? s.actionRow : s.actionRowSingle}>
                              {matchedApp ? (
                                <>
                                  <button
                                    type='button'
                                    className={s.primaryBtn}
                                    disabled={importingAppId === matchedApp.id}
                                    onClick={() => void handleDirectImport(matchedApp)}
                                  >
                                    <Sparkles size={15} />
                                    <span>
                                      {importingAppId === matchedApp.id
                                        ? `正在导入到 ${matchedApp.name}…`
                                        : `直接导入到 ${matchedApp.name}`}
                                    </span>
                                  </button>
                                  <button
                                    type='button'
                                    className={s.secondaryBtn}
                                    onClick={() =>
                                      void handleCopy(
                                        desktopURL,
                                        `${activeShortName} (${desktopTool.short})`
                                      )
                                    }
                                  >
                                    {copiedKey === desktopURL ? <Check size={14} /> : <Copy size={14} />}
                                    <span>{copiedKey === desktopURL ? '已复制' : '复制链接'}</span>
                                  </button>
                                </>
                              ) : (
                                <>
                                  <button
                                    type='button'
                                    className={s.primaryBtn}
                                    data-copied={copiedKey === desktopURL ? 'true' : undefined}
                                    onClick={() =>
                                      void handleCopy(
                                        desktopURL,
                                        `${activeShortName} (${desktopTool.short})`
                                      )
                                    }
                                  >
                                    {copiedKey === desktopURL ? <Check size={15} /> : <Copy size={15} />}
                                    <span>
                                      {copiedKey === desktopURL
                                        ? '已复制电脑订阅链接'
                                        : activeFile.raw_output
                                          ? '复制原始订阅链接'
                                          : `复制 ${desktopTool.short} 专属链接`}
                                    </span>
                                  </button>
                                  {desktopLaunchURL && (
                                    <a href={desktopLaunchURL} className={s.secondaryBtn}>
                                      <ExternalLink size={14} />
                                      <span>一键拉起</span>
                                    </a>
                                  )}
                                  {desktopTool.downloadUrl && (
                                    <a
                                      href={desktopTool.downloadUrl}
                                      target='_blank'
                                      rel='noreferrer'
                                      className={s.secondaryBtn}
                                    >
                                      <Download size={14} />
                                      <span>下载 {desktopTool.short}</span>
                                    </a>
                                  )}
                                </>
                              )}
                            </div>
                          )
                        })()}
                      </div>

                      {/* Compact 3-Step Onboarding Strip */}
                      {!activeFile.raw_output && (
                        <div className={s.stepsStrip}>
                          <div className={s.stepsHead}>
                            <span className='inline-flex items-center gap-1.5'>
                              <Sparkles className='size-3.5 text-primary' />
                              {desktopPlat.label} · {desktopTool.short} 手动接入步骤
                            </span>
                          </div>
                          <div className={s.stepsList}>
                            {desktopTool.steps.map((stepText, idx) => (
                              <div key={idx} className={s.stepItem}>
                                <span className={s.stepNum}>{idx + 1}</span>
                                <span>{stepText}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* === RIGHT TRACK: Mobile QR Onboarding & Bound Phones === */}
                <div className={`${s.trackCard} ${s.trackCardMobile}`}>
                  <div className={s.trackHead}>
                    <div className={s.trackTitleWrap}>
                      <span className={s.trackIcon} data-kind='mobile'>
                        <Smartphone size={17} />
                      </span>
                      <div className={s.trackTitleText}>
                        <h3>手机扫码与设备管理</h3>
                        <p>每台手机一码独立登记，可按单台查看机型与吊销</p>
                      </div>
                    </div>
                    <Link to='/' className={s.phonesHeadLink}>
                      {profile?.is_admin ? '监控中心管理 →' : '前往监控中心 →'}
                    </Link>
                  </div>

                  {/* Unified Mobile Client Selector Pills */}
                  {!activeFile.raw_output && (
                    <div
                      className={s.mobileToolPills}
                      role='tablist'
                      aria-label='选择手机客户端'
                    >
                      {MOBILE_TOOLS.map((mt) => (
                        <button
                          key={mt.id}
                          type='button'
                          role='tab'
                          aria-selected={mt.id === mobileTool.id}
                          className={s.mobileToolChip}
                          data-active={
                            mt.id === mobileTool.id ? 'true' : 'false'
                          }
                          onClick={() => {
                            setSelectedMobileToolId(mt.id)
                            setQrMode('deeplink')
                          }}
                        >
                          <img src={mt.icon} alt={mt.short} />
                          <span>{mt.short}</span>
                        </button>
                      ))}
                    </div>
                  )}

                  {/* Hero Live QR Stage */}
                  <div className={s.qrHero}>
                    <div className={s.qrFrame}>
                      <div className={s.qrWhiteBox}>
                        {mobileQrValue ? (
                          <QRCodeCanvas
                            value={mobileQrValue}
                            size={168}
                            level='M'
                            includeMargin={false}
                          />
                        ) : (
                          <div
                            style={{
                              width: 168,
                              height: 168,
                              display: 'flex',
                              flexDirection: 'column',
                              alignItems: 'center',
                              justifyContent: 'center',
                              gap: 8,
                              color: '#64748b',
                              fontSize: 12,
                              textAlign: 'center',
                              padding: 12,
                            }}
                          >
                            <span>
                              {pairFailedFid === activeFile.id
                                ? '专属码生成失败（可能已达设备上限）'
                                : '正在签发手机专属码…'}
                            </span>
                            {pairFailedFid === activeFile.id && (
                              <button
                                type='button'
                                className={s.miniCopyBtn}
                                onClick={() => setPairFailedFid(null)}
                              >
                                <RefreshCw size={12} />
                                <span>重试</span>
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                      {!activeMobileDev &&
                        mobileLaunchURL &&
                        !activeFile.raw_output && (
                          <div
                            className={s.qrModeSwitch}
                            role='group'
                            aria-label='二维码格式'
                          >
                            <button
                              type='button'
                              data-active={
                                qrMode === 'deeplink' ? 'true' : 'false'
                              }
                              onClick={() => setQrMode('deeplink')}
                            >
                              App 直连码
                            </button>
                            <button
                              type='button'
                              data-active={qrMode === 'raw' ? 'true' : 'false'}
                              onClick={() => setQrMode('raw')}
                            >
                              纯网址码
                            </button>
                          </div>
                        )}
                    </div>

                    <div className={s.qrInfoCol}>
                      <span
                        className={s.qrStatusBadge}
                        data-kind={activeMobileDev ? 'bound' : 'pair'}
                      >
                        <QrCode size={12} />
                        {activeMobileDev
                          ? `已登记 · ${activeMobileDev.label || '手机设备'}`
                          : pairBaseURL
                            ? '新手机专属码 · 24h 内扫码/转发导入自动绑定'
                            : pairFailedFid === activeFile.id
                              ? '专属码未就绪'
                              : '正在签发新手机专属码…'}
                      </span>

                      <p className={s.qrHintText}>
                        {activeMobileDev
                          ? '这是这台手机的专属链接。如需补全或刷新机型信息，用手机相机再扫一次即可，无需重新导入。'
                          : activeFile.raw_output
                            ? '手机扫描二维码或直接复制专属链接导入。'
                            : `${mobileTool.hint}（专属链接可直接发微信粘贴导入，严格模式自动放行）`}
                      </p>

                      <div className={s.qrMiniActions}>
                        <button
                          type='button'
                          className={s.miniCopyBtn}
                          disabled={!mobileCopyURL}
                          data-copied={
                            mobileCopyURL && copiedKey === mobileCopyURL
                              ? 'true'
                              : undefined
                          }
                          onClick={() => {
                            if (!mobileCopyURL) return
                            void handleCopy(
                              mobileCopyURL,
                              activeMobileDev
                                ? activeMobileDev.label || '手机专属'
                                : `${activeShortName} 新手机专属`
                            )
                          }}
                        >
                          {mobileCopyURL && copiedKey === mobileCopyURL ? (
                            <Check size={13} />
                          ) : (
                            <Copy size={13} />
                          )}
                          <span>
                            {!mobileCopyURL
                              ? '生成专属链接中…'
                              : copiedKey === mobileCopyURL
                                ? '已复制手机专属链接'
                                : '复制手机专属链接'}
                          </span>
                        </button>

                        {mobileLaunchURL && (
                          <a href={mobileLaunchURL} className={s.miniCopyBtn}>
                            <ExternalLink size={13} />
                            <span>手机一键拉起</span>
                          </a>
                        )}

                        <button
                          type='button'
                          className={s.miniCopyBtn}
                          onClick={() => setAddPhoneOpen(true)}
                        >
                          <Plus size={13} />
                          <span>命名并生成永久专属链</span>
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Integrated Bound Phones Manager */}
                  <div className={s.phonesSection}>
                    <div className={s.phonesHead}>
                      <span>
                        已接入手机（{boundMobiles.length} 台）· 点击切换专属码
                      </span>
                    </div>

                    <div className={s.phoneChipsRow}>
                      <button
                        type='button'
                        className={s.phoneChip}
                        data-active={!activeMobileDev ? 'true' : 'false'}
                        onClick={() => setSelectedMobileId('')}
                      >
                        <Plus size={12} />
                        新手机扫码
                      </button>

                      {boundMobiles.map((m) => {
                        const missingModel = needsModelReport(m)
                        return (
                          <button
                            key={m.id}
                            type='button'
                            className={s.phoneChip}
                            data-active={
                              activeMobileDev?.id === m.id ? 'true' : 'false'
                            }
                            onClick={() => setSelectedMobileId(m.id)}
                            title={
                              missingModel
                                ? '尚未上报机型，点击后用相机扫上方二维码可补全'
                                : describeMobileDevice(m)
                            }
                          >
                            <span
                              className={
                                missingModel
                                  ? s.phoneChipWarnDot
                                  : s.phoneChipDot
                              }
                            />
                            <span>{m.label || '已登记手机'}</span>
                          </button>
                        )
                      })}
                    </div>

                    {activeMobileDev && (
                      <div className={s.phoneDetailBox}>
                        <div className={s.phoneDetailTop}>
                          <span className='text-muted-foreground'>
                            {describeMobileDevice(activeMobileDev) ||
                              '等待手机上报详细信息'}
                            {needsModelReport(activeMobileDev) && (
                              <span className='text-amber-600 dark:text-amber-400'>
                                {' '}
                                · 未上报机型，用手机相机扫上方码可补全
                              </span>
                            )}
                          </span>
                          <div className={s.phoneDetailActions}>
                            <button
                              type='button'
                              className={s.textBtn}
                              onClick={() => setShowMobileDetails((v) => !v)}
                            >
                              {showMobileDetails ? '收起详情' : '查看详情'}
                            </button>
                            <button
                              type='button'
                              className={s.textBtnDanger}
                              onClick={async () => {
                                if (
                                  await mobileActions.revoke(activeMobileDev)
                                ) {
                                  setSelectedMobileId('')
                                }
                              }}
                            >
                              吊销此手机
                            </button>
                          </div>
                        </div>

                      {showMobileDetails && (
                        <MobileDetailGrid device={activeMobileDev} />
                      )}
                    </div>
                  )}
                </div>

                <AddPhoneDialog
                  open={addPhoneOpen}
                  onOpenChange={setAddPhoneOpen}
                  subs={subscribeFiles.map((f) => ({ id: f.id, name: f.name }))}
                  devices={rawMobileDevices}
                  defaultFid={activeFile.id}
                  defaultMode='manual'
                  scope={mobileScope}
                />
              </div>
            </section>
            </>
          )}
        </>
      )}

      {/* Zone 2.5: All-in-One Mesh & Remote Assist Capability Bar */}
      <section className={s.meshCard} aria-label='异地组网与远程协助内置能力'>
        <div className={s.meshHead}>
          <div className={s.meshTitleGroup}>
            <span className={s.meshIcon}>
              <Network size={16} />
            </span>
            <div>
              <div className={s.meshTitleRow}>
                <h2>异地组网 & 远程协助 · 全合一已内置</h2>
                <span className={s.meshBadge}>免装 Tailscale · 开箱即用</span>
              </div>
              <p>
                安装上方 灵域 · CloudRealm 全合一客户端后，点击顶部菜单栏 <strong>灵域图标 → 异地组网</strong> 即可一键加入国内私密专网并开启远程桌面协助；同时兼容外部 Tailscale 专网分流，直连互访不走代理流量。
              </p>
            </div>
          </div>
          <div className={s.meshActions}>
            <Link to='/mesh' className={s.auditLinkBtn}>
              <Network size={13} />
              打开组网管理
            </Link>
            <Button
              variant='outline'
              size='sm'
              onClick={() => setShowMeshGuide((v) => !v)}
            >
              {showMeshGuide ? (
                <>
                  收起高级说明
                  <ChevronUp className='size-3.5' />
                </>
              ) : (
                <>
                  手动装 Tailscale（服务器/手机端）
                  <ChevronDown className='size-3.5' />
                </>
              )}
            </Button>
          </div>
        </div>

        <div className={s.meshPills}>
          <span className={s.meshPill}>
            <span className={s.meshDot} />
            内置 <code>tsnet</code> 专网 · <code>100.64.0.0/10</code>
          </span>
          <span className={s.meshPill}>
            <span className={s.meshDot} />
            浏览器直连远程桌面 · <code>TailRemote</code>
          </span>
          <span className={s.meshPill}>
            <span className={s.meshDot} />
            P2P 直连 · 不走代理流量
          </span>
        </div>

        {showMeshGuide && (
          <div className={s.meshGuide}>
            <div className={s.meshStep}>
              <span className={s.meshStepNum}>1</span>
              <div>
                <strong>电脑端（推荐内置免装）</strong>
                <p>
                  已装 灵域 · CloudRealm 客户端的 macOS / Windows 电脑，直接点菜单栏灵域图标 →「异地组网」→「开启异地组网」即可，无需下载 Tailscale 客户端。
                </p>
              </div>
            </div>
            <div className={s.meshStep}>
              <span className={s.meshStepNum}>2</span>
              <div>
                <strong>Linux 服务器 / 手机端 / 系统级虚拟网卡</strong>
                <p>
                  如需在无桌面服务器、手机或第三方终端里直接 <code>ssh 100.64.x.x</code>，可前往「打开组网管理 → 接入新设备 → 高级模式」下载官方 Tailscale 客户端并执行入网命令。
                </p>
              </div>
            </div>
            <div className={s.meshStep}>
              <span className={s.meshStepNum}>3</span>
              <div>
                <strong>一键浏览器远程协助</strong>
                <p>
                  在托盘「组网」或「监控中心」设备卡片开启远程协助后，控制端无需安装任何 App，同专网浏览器直接点开链接即可低延迟远程桌面控制。
                </p>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Zone 3: Compact Security & Audit Bar */}
      <section className={s.auditCard} aria-label='凭证安全与访问审计'>
        <div className={s.auditHead}>
          <div className={s.auditTitleGroup}>
            <span className={s.auditIcon}>
              <KeyRound size={15} />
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
              <span>
                当前活动封禁 IP：<strong>{auditEvents.bans.length}</strong>
              </span>
              <span>
                近期安全事件：<strong>{auditEvents.events.length}</strong> 条
              </span>
            </div>
            {auditEvents.events.length > 0 ? (
              <div className={s.auditList}>
                {auditEvents.events.slice(0, 5).map((ev) => (
                  <div key={ev.id} className={s.auditRow}>
                    <span className={s.auditKind}>{ev.kind}</span>
                    <span className={s.auditIp}>{ev.ip}</span>
                    <span className={s.auditPath}>
                      {ev.path || ev.detail || '—'}
                    </span>
                    <time className={s.auditTime}>
                      {dateFormatter.format(new Date(ev.at))}
                    </time>
                  </div>
                ))}
              </div>
            ) : (
              <p className={s.auditClean}>
                近期无异常拉取或安全拦截记录，所有订阅凭证运行安全。
              </p>
            )}
          </div>
        )}
      </section>

      <AlertDialog open={rotateConfirmOpen} onOpenChange={setRotateConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认轮换重置订阅凭证？</AlertDialogTitle>
            <AlertDialogDescription>
              轮换后将立即生成新的订阅
              Token，所有已分发或泄露的旧链接将立刻失效，你需要在各客户端重新粘贴新链接。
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
    </main>
  )
}
