import { RoutingPolicy } from '@/components/routing-policy'
import { EditSubscription } from '@/components/edit-subscription'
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
} from 'lucide-react'
import {
  describeMobileDevice,
  MobileDetailGrid,
  needsModelReport,
  mobileDeviceURL,
  type MobileDeviceRecord,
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

type DevicePlatformId = 'auto' | 'macos' | 'windows' | 'android' | 'ios' | 'linux'
type QrSchemeId =
  | 'raw'
  | 'v2rayn'
  | 'v2rayng'
  | 'shadowrocket'
  | 'clash'
  | 'surge'
  | 'loon'

interface DeviceVpnTool {
  id: string
  name: string
  short: string
  format: string
  icon: string
  scheme: QrSchemeId
  fixedExit?: boolean
  noInAppSubQR?: boolean
  desc: string
  qrHint: string
  qrWarn?: boolean
  steps: [string, string, string]
}

const DEVICE_PLATFORMS: Array<{
  id: DevicePlatformId
  label: string
  tools: DeviceVpnTool[]
}> = [
  {
    id: 'auto',
    label: '通用自动',
    tools: [
      {
        id: 'uni-auto',
        name: '万能自适应订阅（按客户端自动识别）',
        short: '万能自适应',
        format: 'auto',
        icon: autoIcon,
        scheme: 'raw',
        fixedExit: true,
        desc: '一条链接走天下 · 拉取时服务端自动识别 UA（FlClash/Clash/v2rayNG/小火箭/Surge/Stash/Loon/sing-box）',
        qrHint:
          '纯 https:// 通用码（?t=auto）：可直接用 v2rayNG / FlClash / Stash 扫码导入。手机上推荐扫「新手机（扫码）」模式下的专属码，每台手机地址不同，不会因 v2rayNG 去重而弹「失败」。',
        steps: [
          '支持直接扫码或复制链接：FlClash/Clash/Stash 下发 Mihomo 两跳 YAML；v2rayNG 自动下发完整 Xray 两跳 JSON',
          '手机直接扫右侧二维码即可：每台手机一个专属码，扫完自动换新；用相机扫还能登记机型（可单台吊销）',
          '唯一例外：桌面端 v2rayN 带 v2ray UA，若需跑 Mihomo 两跳固定出口请选右侧「固定出口直出」',
        ],
      },
      {
        id: 'uni-mihomo',
        name: '固定出口直出（Mihomo / v2rayN 专用）',
        short: 'Mihomo 固定出口',
        format: 'clash',
        icon: clashIcon,
        scheme: 'clash',
        fixedExit: true,
        desc: '强制输出完整两跳固定出口 YAML · 桌面端 v2rayN（Mihomo 内核）推荐用这条',
        qrHint:
          '强制下发 Mihomo 完整链式配置（?t=clash），确保 v2rayN 等客户端不被误判为单跳 V2Ray。',
        steps: [
          '点击右侧「复制专属链接」获取强制 Mihomo YAML（?t=clash）',
          '适合桌面端 v2rayN（Mihomo 内核）、Clash Verge、FlClash、OpenClash',
          '完整保留两跳固定落地 IP、Fake-IP 防污染 DNS 与 200ms 稳态择优',
        ],
      },
    ],
  },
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
        noInAppSubQR: true,
        desc: '主力推荐 · 配合本机 Agent 实现自动择优与远程监控',
        qrHint: '桌面端 v2rayN 不支持扫码拉起，请直接点下方「复制专属链接」粘贴导入。',
        steps: [
          '点击右侧「复制专属链接」获取完整 Mihomo YAML 订阅（?t=clash）',
          '打开 v2rayN → 顶部「订阅分组」→ 添加订阅并粘贴链接，点击更新订阅',
          '内核确保使用 Mihomo，开启系统代理或 TUN 即可自动走固定出口',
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
        desc: '原生 Mihomo 内核 · 支持一键拉起免手动粘贴',
        qrHint: '桌面端可直接点下方「本机一键拉起」自动写入配置文件。',
        steps: [
          '确认已安装 Clash Verge Rev / Mihomo Party / FlClash',
          '直接点击右侧「本机一键拉起」，浏览器会自动唤起客户端导入',
          '勾选 SmartRealm 配置文件，开启自动更新即可',
        ],
      },
      {
        id: 'mac-surge',
        name: 'Surge Mac',
        short: 'Surge Mac',
        format: 'surgemac',
        icon: surgeMacIcon,
        scheme: 'surge',
        desc: 'macOS 经典网络工具 · 专属 Surge 配置格式',
        qrHint: '点下方「本机一键拉起」或复制链接在 Surge 中从 URL 下载配置。',
        steps: [
          '点击右侧「本机一键拉起」或复制 Surge 专属链接',
          '在 Surge Mac 选择「从 URL 下载配置」完成导入',
          '切换至新配置文件并启用系统代理',
        ],
      },
      {
        id: 'mac-stash',
        name: 'Stash / sing-box',
        short: 'Stash',
        format: 'stash',
        icon: stashIcon,
        scheme: 'clash',
        fixedExit: true,
        desc: 'Apple 生态原生兼容 Clash 链式规则',
        qrHint: '支持一键拉起或扫码同步至 Stash 配置库。',
        steps: [
          '点「本机一键拉起」或复制 Stash 订阅地址',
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
        noInAppSubQR: true,
        desc: 'Windows 主力推荐 · 完整保留两跳固定出口与智能择优',
        qrHint: 'Windows v2rayN 请直接点击下方「复制专属链接」粘贴到订阅分组。',
        steps: [
          '点击右侧「复制专属链接」获取完整 Mihomo 配置（?t=clash）',
          '打开 v2rayN → 订阅分组设置 → 添加 → 粘贴 URL 并更新当前订阅',
          '选中 SmartRealm 配置以 Mihomo 内核启动，即可享受 200ms 稳态择优',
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
        desc: '图形化界面清爽 · 支持本机一键拉起导入',
        qrHint: '点击「本机一键拉起」或复制链接粘贴至「订阅」栏。',
        steps: [
          '安装并打开 Clash Verge Rev 或 FlClash',
          '点击右侧「本机一键拉起」直接导入 SmartRealm 订阅',
          '打开 TUN 模式或系统代理即生效',
        ],
      },
      {
        id: 'win-singbox',
        name: 'sing-box',
        short: 'sing-box',
        format: 'sing-box',
        icon: singboxIcon,
        scheme: 'raw',
        desc: '标准 sing-box JSON 订阅输出',
        qrHint: '复制下方 JSON 订阅链接至 sing-box 客户端导入。',
        steps: [
          '点击右侧「复制专属链接」获取 sing-box 格式地址',
          '在客户端新建远程 Profile 并粘贴链接',
          '拉取配置后启动服务即可',
        ],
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
        fixedExit: true,
        desc: 'Android 首选 · 扫码直接导入，完整保留两跳固定出口',
        qrHint: '打开 FlClash / Clash Meta 扫码导入，或用手机浏览器点「一键拉起」。',
        steps: [
          '在 Android 安装 FlClash 或 Clash Meta for Android',
          '打开 App 的「配置 → + → 扫码/从 URL 导入」对准右侧二维码',
          '启用配置即可在手机上完整跑 SmartRealm 固定出口与 200ms 择优',
        ],
      },
      {
        id: 'and-v2rayng',
        name: 'v2rayNG',
        short: 'v2rayNG',
        format: 'v2rayng',
        icon: v2rayIcon,
        scheme: 'raw',
        fixedExit: true,
        desc: '原生 Xray 全量配置 · 支持 App 内直接扫码 · 自动两跳固定出口 + leastPing 切线',
        qrHint:
          '直接打开 v2rayNG「右上角 + → 扫描二维码」扫右侧二维码即可自动命名并拉取。默认是这台手机的专属码，地址每台不同，不会因去重弹「失败」。',
        steps: [
          '右侧二维码默认是新手机专属码，扫完自动换新，多台手机依次扫即可',
          '打开 v2rayNG 右上角「+」→「扫描二维码」直接扫右侧二维码',
          '自动新增「SmartRealm」分组并拉取 1 张 Xray 全量配置卡（内置 35 条两跳链 + 自动切线），点连接即可',
        ],
      },
      {
        id: 'and-surfboard',
        name: 'Surfboard',
        short: 'Surfboard',
        format: 'surfboard',
        icon: surfboardIcon,
        scheme: 'raw',
        desc: 'Android 经典轻量规则客户端',
        qrHint: '在 Surfboard「配置 → + → 从 URL 导入」粘贴下方链接或扫纯网址码。',
        steps: [
          '复制右侧 Surfboard 专属订阅链接',
          '在 Surfboard 配置页点击「+」选择「从 URL 导入」',
          '勾选配置后返回首页一键连接',
        ],
      },
      {
        id: 'and-singbox',
        name: 'sing-box (SFA)',
        short: 'sing-box',
        format: 'sing-box',
        icon: singboxIcon,
        scheme: 'raw',
        desc: '官方 sing-box for Android 客户端',
        qrHint: '在 SFA 中新建 Remote Profile 粘贴链接或扫纯网址二维码。',
        steps: [
          '复制右侧 sing-box 订阅链接（?t=sing-box）',
          '在 sing-box (SFA) 新建 Remote 类型 Profile 并粘贴',
          '创建完成并选中后开启连接',
        ],
      },
    ],
  },
  {
    id: 'ios',
    label: 'iOS',
    tools: [
      {
        id: 'ios-stash',
        name: 'Stash',
        short: 'Stash',
        format: 'stash',
        icon: stashIcon,
        scheme: 'clash',
        fixedExit: true,
        desc: 'iOS 固定出口首选 · 原生支持 Mihomo 两跳链式代理',
        qrHint: '使用 iPhone 相机或 Stash 扫描此码，一步直达完整固定出口配置。',
        steps: [
          '用 iPhone 系统相机对准右侧二维码（或在手机浏览器点「一键拉起」）',
          '弹窗确认跳转 Stash 自动下载并载入 SmartRealm 配置',
          '打开开关，自动按 200ms 容差稳定优选最佳中转',
        ],
      },
      {
        id: 'ios-shadowrocket',
        name: 'Shadowrocket（小火箭）',
        short: '小火箭',
        format: 'clash-to-shadowrocket',
        icon: shadowrocketIcon,
        scheme: 'shadowrocket',
        desc: 'iOS 最普及客户端 · App 内扫码秒级导入',
        qrHint: '打开 Shadowrocket 点击左上角扫码图标，对准右侧二维码秒导。',
        steps: [
          '打开小火箭首页，点击左上角「扫一扫」图标',
          '对准右侧二维码，自动识别并添加 SmartRealm 订阅',
          '开启全局路由为「配置」模式即可按分流策略运行',
        ],
      },
      {
        id: 'ios-surge',
        name: 'Surge iOS',
        short: 'Surge',
        format: 'surge',
        icon: surgeIcon,
        scheme: 'surge',
        desc: 'iOS 专业网络调试与代理工具',
        qrHint: 'iPhone 相机扫码或手机端直接点击「一键拉起」导入 Surge。',
        steps: [
          '用 iPhone 相机扫码或点「一键拉起 Surge」',
          '在 Surge 中确认从 URL 安装配置',
          '启动后即可使用完整规则分流',
        ],
      },
      {
        id: 'ios-loon',
        name: 'Loon / QuanX / Egern',
        short: 'Loon',
        format: 'loon',
        icon: loonIcon,
        scheme: 'loon',
        desc: 'iOS 轻量规则客户端 · 支持扫码直连',
        qrHint: 'iPhone 相机扫码拉起 Loon，或切下方纯链接手动导入。',
        steps: [
          '扫码拉起 Loon 或复制右侧专属订阅链接',
          '在 Loon「配置 → 节点订阅」确认保存并更新',
          '选择规则分流模式开启连接',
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
        short: 'Mihomo / 软路由',
        format: 'clash',
        icon: clashIcon,
        scheme: 'raw',
        fixedExit: true,
        desc: '适用于 OpenWrt OpenClash / Nikki / ShellCrash / Linux 网关',
        qrHint: '复制标准 Mihomo YAML 订阅链接写入路由器或 Linux 配置文件。',
        steps: [
          '点击右侧「复制专属链接」获取完整 YAML（?t=clash）',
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
        desc: '适用于 Linux / OpenWrt sing-box 服务',
        qrHint: '复制 JSON 配置订阅地址用于 curl 或定时同步。',
        steps: [
          '点击右侧「复制专属链接」（?t=sing-box）',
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
        desc: '根据客户端 User-Agent 自动输出匹配格式',
        qrHint: '万能自适应订阅链接，不同工具拉取自动匹配格式。',
        steps: [
          '复制右侧通用自适应链接（?t=auto）',
          '任意支持 UA 识别的客户端粘贴即可拉取',
          '若需严格保留固定出口，建议指定 Mihomo 格式',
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
        qrHint: '直接复制或 curl 拉取明文节点列表。',
        steps: [
          '复制右侧明文 URI 链接（?t=uri）',
          '通过脚本或终端 curl 直接查看所有节点 URI',
          '适合二次加工与连通性调试',
        ],
      },
    ],
  },
]

function detectDefaultPlatform(): DevicePlatformId {
  return 'auto'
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
  const [selectedPlatform, setSelectedPlatform] = useState<DevicePlatformId>(
    () => detectDefaultPlatform()
  )
  const [selectedToolByPlat, setSelectedToolByPlat] = useState<
    Record<string, string>
  >({})
  const [qrMode, setQrMode] = useState<'deeplink' | 'raw'>('deeplink')
  const [revealUrl, setRevealUrl] = useState(false)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [rotateConfirmOpen, setRotateConfirmOpen] = useState(false)
  // 手机订阅:默认("新手机"模式)二维码是一个待扫码的手机专属链接,文字链接仍是通用链接;
  // 选中某台已登记手机时,二维码和文字链接都切换为该手机的专属链接
  const [selectedMobileId, setSelectedMobileId] = useState<string>('')
  // 已登记手机的详情是否展开（切换手机时沿用，方便对比）
  const [showMobileDetails, setShowMobileDetails] = useState(false)
  const nowSec = useNowSec(5_000)
  // 订阅页对所有用户开放,走用户入口:只管理自己名下的手机
  const mobileActions = useMobileDeviceActions('user')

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
    enabled: Boolean(auth.accessToken && profile?.username),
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
    enabled: Boolean(auth.accessToken),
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

  // 自己名下的手机;有待扫码的配对时自动轮询,扫完立刻显示机型
  const { data: mobileDevicesData } = useMobileDevices(
    Boolean(auth.accessToken),
    'user'
  )
  const allMobileDevices = mobileDevicesData ?? []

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

  const platformDef =
    DEVICE_PLATFORMS.find((p) => p.id === selectedPlatform) ??
    DEVICE_PLATFORMS[0]
  const activeTool =
    platformDef.tools.find(
      (t) => t.id === selectedToolByPlat[platformDef.id]
    ) ?? platformDef.tools[0]

  // 当前订阅下的手机(数量很少,直接过滤,不需要手动 memo)
  const activeFileMobiles = activeFile
    ? allMobileDevices.filter((m) => m.fid === activeFile.id)
    : []

  const isMobileBindingTab =
    platformDef.id === 'android' ||
    platformDef.id === 'ios' ||
    platformDef.id === 'auto'

  // 只有带 token 且已登记的设备才可选;UA 自动发现的记录没有专属链接,待扫码记录由"新手机"模式承载
  const activeMobileDev = isMobileBindingTab
    ? activeFileMobiles.find(
        (m) => m.id === selectedMobileId && m.token && m.status === 'active'
      ) ?? null
    : null

  // "新手机"模式下二维码用的待扫码配对。为什么默认就给每台手机一个新码:
  // v2rayNG 内置扫码器按完整地址去重,同一通用链接扫第二次会直接弹「失败」;
  // 每台手机一个不同地址,既不会撞重复,又能顺带登记设备。服务端会复用有效期内的待扫码记录,
  // 反复打开/刷新页面不会堆积;扫完被认领后这里拿不到待扫码记录,下面的 effect 自动换新码。
  const pairDevice: MobileDeviceRecord | null =
    isMobileBindingTab && !activeMobileDev
      ? activeFileMobiles.find(
          (m) =>
            m.status === 'pending' &&
            m.token &&
            !m.revoked &&
            m.expiresAt - nowSec > 30
        ) ?? null
      : null
  const needPair = Boolean(
    isMobileBindingTab &&
      activeFile &&
      !activeMobileDev &&
      !pairDevice &&
      mobileDevicesData !== undefined
  )
  const activeFileId = activeFile?.id
  const pairRequestRef = useRef<number | null>(null)
  useEffect(() => {
    if (!needPair || activeFileId === undefined) return
    if (pairRequestRef.current === activeFileId) return // 同一订阅的请求还在路上
    pairRequestRef.current = activeFileId
    void mobileActions.createPair(activeFileId).finally(() => {
      pairRequestRef.current = null
    })
    // mobileActions 每次渲染都是新对象,只在"需要新码"或订阅切换时触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needPair, activeFileId])

  // 认领提示:刚才展示的码被扫走(变成 active)时告诉用户登记结果,二维码随即换成下一个新码
  const shownPairIdRef = useRef<string | null>(null)
  useEffect(() => {
    const prevId = shownPairIdRef.current
    shownPairIdRef.current = pairDevice?.id ?? null
    if (!prevId || prevId === pairDevice?.id) return
    const claimed = (mobileDevicesData ?? []).find(
      (m) => m.id === prevId && m.status === 'active'
    )
    if (claimed) {
      toast.success(`已登记：${claimed.label || '新手机'}，二维码已换成下一台手机的新码`)
    }
  }, [pairDevice?.id, mobileDevicesData])

  // 手机专属链接不带 t 参数:服务端按拉取客户端的 UA 自动选格式,浏览器打开则是登记页
  const baseSubURL = activeMobileDev?.token
    ? mobileDeviceURL(activeMobileDev.token)
    : activeFile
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
          activeTool.format
        )
    : ''

  // Append #remark fragment for clipboard/direct URL imports (fixes v2rayNG defaulting group tab to "import sub")
  const activeURL =
    baseSubURL && activeFile?.name
      ? `${baseSubURL}#${encodeURIComponent(activeFile.name)}`
      : baseSubURL

  const launchURL =
    activeFile && !activeFile.raw_output
      ? buildAppLaunchLink(activeTool.scheme, baseSubURL, activeFile.name)
      : null

  // 二维码内容:
  // - 选中已登记手机:固定用该手机专属链接的纯网址码(相机扫可更新机型);
  // - "新手机"模式:用待扫码配对链接,仍按当前客户端支持深链/纯网址两种码;
  // - 其他情况(电脑标签页、配对还没生成好):沿用通用链接。
  const pairURL = pairDevice?.token ? mobileDeviceURL(pairDevice.token) : ''
  const remark = activeFile?.name ? `#${encodeURIComponent(activeFile.name)}` : ''
  const pairLaunchURL =
    pairURL && activeFile && !activeFile.raw_output
      ? buildAppLaunchLink(activeTool.scheme, pairURL, activeFile.name)
      : null
  const qrValue = activeMobileDev
    ? activeURL
    : pairURL
      ? qrMode === 'deeplink' && pairLaunchURL
        ? pairLaunchURL
        : `${pairURL}${remark}`
      : qrMode === 'deeplink' && launchURL
        ? launchURL
        : activeURL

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
      setRevealUrl(true)
      toast.error('剪贴板受限，已为您展开完整链接请手动复制')
    }
  }

  return (
    <main className={s.page}>
      {/* Top Frosted Command Bar */}
      <div className={s.deck}>
        <div className={s.deckLeft}>
          <span className={s.beacon} />
          <h1>跨端接入工作台</h1>
          {subscribeFiles.length > 0 && (
            <span className={s.countPill}>{subscribeFiles.length} 个凭证</span>
          )}
        </div>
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
              点选下方成员凭证即可切换对应签发台，切勿把管理员凭证链接发给他人。
            </TooltipContent>
          </Tooltip>
        )}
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
          {/* Zone 1: Compact Credential Selector Rail (Eliminates 4x Repeated Cards!) */}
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
                return (
                  <div
                    key={file.id}
                    role='button'
                    tabIndex={0}
                    className={s.credTile}
                    data-active={isSelected ? 'true' : 'false'}
                    onClick={() => {
                      setSelectedFileId(file.id)
                      setRevealUrl(false)
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        setSelectedFileId(file.id)
                        setRevealUrl(false)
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
                        </div>
                      </div>
                      {profile?.is_admin && (
                        <div onClick={(e) => e.stopPropagation()}>
                          <EditSubscription file={file} />
                        </div>
                      )}
                    </div>
                    {usage && (
                      <>
                        <div className={s.credUsageRow}>
                          <b>{usage.total} GiB</b>
                          <span>
                            {sharePct > 0 && sharePct < 0.1
                              ? '<0.1%'
                              : `${sharePct.toFixed(1)}%`}
                          </span>
                        </div>
                        <div className={s.credMiniBar} aria-hidden>
                          {sum > 0 && (
                            <>
                              <div
                                style={{
                                  width: `${(100 * Number(usage.up)) / sum}%`,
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
                      </>
                    )}
                  </div>
                )
              })}
            </section>
          )}

          {/* Zone 2: Split-Studio Onboarding Workbench (Left: Device x Tool, Right: Live Permanent QR & Vault) */}
          {activeFile && (
            <section className={s.studio} aria-label='跨端接入签发工作台'>
              {/* LEFT PANE */}
              <div className={s.studioLeft}>
                <div className={s.studioBanner}>
                  <div className={s.studioBannerLeft}>
                    <div
                      className={s.credAvatar}
                      style={{
                        background: `linear-gradient(135deg, ${activeAccent}, color-mix(in srgb, ${activeAccent} 70%, #0f172a))`,
                      }}
                    >
                      {activeShortName.slice(0, 1).toUpperCase() || 'S'}
                    </div>
                    <div>
                      <h2>{activeFile.name}</h2>
                      <p>
                        选择你的终端设备与 VPN 客户端，右侧将实时签发对应格式的二维码与专属链接
                      </p>
                    </div>
                  </div>

                  {activeUsage && (
                    <div className={s.studioUsageInline}>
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
                      {profile?.is_admin && subscribeFiles.length === 1 && (
                        <EditSubscription file={activeFile} />
                      )}
                    </div>
                  )}
                </div>

                {!activeFile.raw_output && (
                  <>
                    {/* Step 1: Device Platform Selector */}
                    <div className={s.toolSectionLabel}>
                      <span>1. 选择接入模式或终端设备</span>
                      <span>默认推荐「通用自动」一条链接自适应，也可按设备查看专属拉起</span>
                    </div>
                    <div
                      className={s.platGrid}
                      role='tablist'
                      aria-label='选择终端设备'
                    >
                      {DEVICE_PLATFORMS.map((plat) => {
                        const isPlatActive = plat.id === platformDef.id
                        const PlatIcon =
                          plat.id === 'auto'
                            ? Sparkles
                            : plat.id === 'macos'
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
                            className={s.platTile}
                            data-active={isPlatActive ? 'true' : 'false'}
                            onClick={() => {
                              setSelectedPlatform(plat.id)
                              setQrMode('deeplink')
                            }}
                          >
                            <PlatIcon size={18} />
                            <span>{plat.label}</span>
                            <small>{plat.tools.length} 款工具</small>
                          </button>
                        )
                      })}
                    </div>

                    {/* Step 2: VPN Tool Cards for Selected Device */}
                    <div className={s.toolSectionLabel}>
                      <span>2. 选择 {platformDef.label} 客户端</span>
                      <span>带「固定出口」标记支持完整两跳链式代理</span>
                    </div>
                    <div className={s.toolGrid}>
                      {platformDef.tools.map((tool) => {
                        const isToolActive = tool.id === activeTool.id
                        return (
                          <button
                            key={tool.id}
                            type='button'
                            className={s.toolCard}
                            data-active={isToolActive ? 'true' : 'false'}
                            onClick={() => {
                              setSelectedToolByPlat((prev) => ({
                                ...prev,
                                [platformDef.id]: tool.id,
                              }))
                              setQrMode('deeplink')
                            }}
                          >
                            <img src={tool.icon} alt={tool.name} />
                            <div className={s.toolCardBody}>
                              <div className={s.toolCardHead}>
                                <strong>{tool.name}</strong>
                                <span
                                  className={s.toolCardTag}
                                  data-tone={
                                    tool.fixedExit ? 'fixed' : 'single'
                                  }
                                >
                                  {tool.fixedExit ? '双跳固定出口' : '标准订阅'}
                                </span>
                              </div>
                              <p className={s.toolCardDesc}>{tool.desc}</p>
                            </div>
                          </button>
                        )
                      })}
                    </div>

                    {/* Step 3: 3-Step Guided Onboarding */}
                    <div className={s.stepsCard}>
                      <div className={s.stepsCardHead}>
                        <span className='inline-flex items-center gap-1.5'>
                          <Sparkles className='size-3.5 text-primary' />
                          {platformDef.label} · {activeTool.short} 三步接入指引
                        </span>
                        <span className='font-mono text-[11px] font-normal text-muted-foreground'>
                          格式 ?t={activeTool.format}
                        </span>
                      </div>
                      <div className={s.stepsList}>
                        {activeTool.steps.map((stepText, idx) => (
                          <div key={idx} className={s.stepRow}>
                            <span className={s.stepNum}>0{idx + 1}</span>
                            <span>{stepText}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  </>
                )}
              </div>

              {/* RIGHT PANE: Permanent Live QR + Credential Vault */}
              <div className={s.studioRight}>
                <div className={s.issueHead}>
                  <div className={s.issueIdentity}>
                    <img
                      src={activeFile.raw_output ? clashIcon : activeTool.icon}
                      alt={activeTool.short}
                    />
                    <div>
                      <strong>
                        {activeShortName} ·{' '}
                        {activeFile.raw_output
                          ? '原始订阅'
                          : `${platformDef.label} / ${activeTool.short}`}
                      </strong>
                      <span>
                        {activeFile.raw_output
                          ? '原始配置直出'
                          : activeTool.fixedExit
                            ? '已启用 SmartRealm 两跳固定出口 + 200ms 智能择优'
                            : `输出格式：${activeTool.format}`}
                      </span>
                    </div>
                  </div>
                  {launchURL && !activeTool.noInAppSubQR && (
                    <div
                      className={s.qrModeSwitch}
                      role='group'
                      aria-label='二维码内容模式'
                    >
                      <button
                        type='button'
                        data-active={qrMode === 'deeplink' ? 'true' : 'false'}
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

                {/* 手机订阅条:每台手机独立链接,扫码登记机型,可单台吊销;普通用户也可自助管理自己的手机 */}
                {isMobileBindingTab && (
                  <div className='rounded-xl border border-border bg-muted/30 p-2.5'>
                    <div className='flex flex-wrap items-center justify-between gap-2'>
                      <span className='inline-flex items-center gap-1.5 text-[11.5px] font-medium text-foreground'>
                        <Smartphone className='size-3.5 text-primary' />
                        手机订阅
                        <span className='font-normal text-muted-foreground'>
                          · 每台手机独立链接，扫码自动登记机型
                        </span>
                      </span>
                      {/* 监控中心的全量手机面板仅管理员可见 */}
                      {profile?.is_admin && (
                        <Link
                          to='/'
                          className='text-[11px] text-primary hover:underline'
                        >
                          监控中心管理 →
                        </Link>
                      )}
                    </div>
                    <div className='mt-2 flex flex-wrap items-center gap-1.5'>
                      <button
                        type='button'
                        onClick={() => setSelectedMobileId('')}
                        className={`cursor-pointer rounded-md border px-2 py-1 text-[11px] transition-colors ${
                          !activeMobileDev
                            ? 'border-primary bg-primary/10 font-medium text-primary'
                            : 'border-border bg-background text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        新手机（扫码）
                      </button>
                      {activeFileMobiles
                        .filter((m) => m.token && m.status === 'active')
                        .map((m) => (
                          <button
                            key={m.id}
                            type='button'
                            onClick={() => setSelectedMobileId(m.id)}
                            className={`inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-1 text-[11px] transition-colors ${
                              activeMobileDev?.id === m.id
                                ? 'border-primary bg-primary/10 font-medium text-primary'
                                : 'border-border bg-background text-muted-foreground hover:text-foreground'
                            }`}
                          >
                            <span
                              className='size-1.5 rounded-full bg-emerald-500'
                            />
                            {m.label || '待扫码'}
                          </button>
                        ))}
                    </div>
                    {activeMobileDev && (
                      <div className='mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2 text-[11px]'>
                        <span className='text-muted-foreground'>
                          {/* 客户端拉订阅不带机型，缺机型时明确告诉用户怎么补，而不是笼统的“等待上报” */}
                          {`已登记 · ${describeMobileDevice(activeMobileDev) || '等待手机上报详细信息'}`}
                          {needsModelReport(activeMobileDev) && (
                            <span className='text-amber-600'> · 未上报机型，用手机相机扫右侧码可补全</span>
                          )}
                        </span>
                        <span className='flex items-center gap-3'>
                          <button
                            type='button'
                            onClick={() => setShowMobileDetails((v) => !v)}
                            className='cursor-pointer text-primary hover:underline'
                          >
                            {showMobileDetails ? '收起详情' : '详情'}
                          </button>
                          <button
                            type='button'
                            onClick={async () => {
                              if (await mobileActions.revoke(activeMobileDev)) {
                                setSelectedMobileId('')
                              }
                            }}
                            className='cursor-pointer text-destructive hover:underline'
                          >
                            吊销这台手机
                          </button>
                        </span>
                        {showMobileDetails && (
                          <div className='w-full'>
                            <MobileDetailGrid device={activeMobileDev} />
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {/* Live Always-Visible QR Stage (or Honest Direct-Import Panel for clients whose in-app scanner rejects sub URLs) */}
                {!activeFile.raw_output && activeTool.noInAppSubQR && !activeMobileDev ? (
                  <div className={s.qrStage}>
                    <div className='flex size-11 items-center justify-center rounded-2xl bg-amber-500/12 text-amber-600 dark:text-amber-400'>
                      <ShieldAlert className='size-5' />
                    </div>
                    <strong className='text-center text-sm font-semibold text-foreground'>
                      {activeTool.short} 不支持 App 内扫码导入订阅
                    </strong>
                    <p
                      className={s.qrStageHint}
                      data-warn='true'
                    >
                      {activeTool.qrHint}
                    </p>
                  </div>
                ) : (
                  <div className={s.qrStage}>
                    <div className={s.qrWhiteBox}>
                      <QRCodeCanvas
                        value={qrValue || baseURL}
                        size={196}
                        level='M'
                        includeMargin={false}
                      />
                    </div>
                    <p
                      className={s.qrStageHint}
                      data-warn={
                        activeTool.qrWarn && !activeMobileDev && !pairURL ? 'true' : undefined
                      }
                    >
                      {/* 手机模式下二维码是该手机专属链接,提示扫码方式与能采集到的信息,通用客户端说明不再适用 */}
                      {activeMobileDev
                        ? '这是该手机的专属链接。想补全或更新机型信息，用手机相机再扫一次即可，客户端无需重新导入。'
                        : pairURL
                        ? '这是一台新手机的专属码：v2rayNG / 小火箭等客户端扫码直接导入，用相机或微信扫还能登记机型。每台手机扫一个码，扫完自动换新；电脑请复制下方通用链接。'
                        : activeFile.raw_output
                        ? '手机扫描二维码或直接复制下方订阅地址导入。'
                        : qrMode === 'raw' && launchURL
                          ? '当前为纯 HTTPS 订阅链接二维码（适合仅支持扫描网址的扫码工具）。'
                          : activeTool.qrHint}
                    </p>
                  </div>
                )}

                {/* Credential Vault & Actions */}
                <div className='space-y-2.5'>
                  <div className={s.vaultBox}>
                    <QrCode className='size-3.5 shrink-0 text-muted-foreground' />
                    <code title={revealUrl ? activeURL : '已脱敏展示，点击右侧眼睛图标可临时查看'}>
                      {revealUrl ? activeURL : maskUrl(activeURL)}
                    </code>
                    <button
                      type='button'
                      className={s.vaultIconBtn}
                      title={revealUrl ? '隐藏完整链接' : '查看完整链接'}
                      onClick={() => setRevealUrl((v) => !v)}
                    >
                      {revealUrl ? <EyeOff size={13.5} /> : <Eye size={13.5} />}
                    </button>
                    <button
                      type='button'
                      className={s.vaultIconBtn}
                      data-copied={copiedKey === activeURL ? 'true' : undefined}
                      title='复制完整链接'
                      onClick={() =>
                        void handleCopy(
                          activeURL,
                          `${activeShortName} (${activeTool.short})`
                        )
                      }
                    >
                      {copiedKey === activeURL ? (
                        <Check size={13.5} />
                      ) : (
                        <Copy size={13.5} />
                      )}
                    </button>
                  </div>

                  <div
                    className={
                      launchURL ? s.issueActions : s.issueActionsSingle
                    }
                  >
                    <button
                      type='button'
                      className={s.primaryBtn}
                      data-copied={copiedKey === activeURL ? 'true' : undefined}
                      onClick={() =>
                        void handleCopy(
                          activeURL,
                          `${activeShortName} (${activeTool.short})`
                        )
                      }
                    >
                      {copiedKey === activeURL ? (
                        <Check size={15} />
                      ) : (
                        <Copy size={15} />
                      )}
                      <span>
                        {copiedKey === activeURL
                          ? '已复制专属链接'
                          : `复制 ${activeTool.short} 专属链接`}
                      </span>
                    </button>
                    {launchURL && (
                      <a href={launchURL} className={s.secondaryBtn}>
                        <ExternalLink size={14} />
                        <span>一键拉起</span>
                      </a>
                    )}
                  </div>
                </div>
              </div>
            </section>
          )}
        </>
      )}

      {/* Zone 3: Security, Token Rotation & Access Audit */}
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
