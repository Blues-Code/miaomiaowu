import { useMemo, useState } from 'react'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { createFileRoute, Link, redirect } from '@tanstack/react-router'
import {
  Activity,
  AlertTriangle,
  AppWindow,
  ArrowUpRight,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Copy,
  Cpu,
  Download,
  Flame,
  Globe,
  History,
  Layers,
  Laptop,
  Lock,
  Maximize2,
  Radar,
  RefreshCw,
  RotateCcw,
  Search,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trophy,
  Users,
  Zap,
} from 'lucide-react'
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { profileQueryFn } from '@/lib/profile'
import { useAuthStore } from '@/stores/auth-store'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { SecurityCommandScreen } from '@/components/security-command-screen'
import s from './security.module.css'

export const Route = createFileRoute('/security')({
  beforeLoad: () => {
    const token = useAuthStore.getState().auth.accessToken
    if (!token) {
      throw redirect({ to: '/' })
    }
  },
  component: SecurityIntelligencePage,
})

interface TrackStats {
  hits: number
  upload: number
  download: number
  uniqueHosts: number
}

interface DomainItem {
  host: string
  track: string
  hitCount: number
  upload: number
  download: number
  firstSeen: number
  lastSeen: number
  claudeProtected: boolean
  claudeThirdParty: boolean
  claudeIntercepted: number
  lastRule: string
  descendantOf: string
  processes?: string[]
  deviceCount: number
}

interface HeavyDomainItem {
  host: string
  track: string
  hitCount: number
  upload: number
  download: number
  bytes: number
  claudeProtected: boolean
  claudeThirdParty: boolean
  claudeIntercepted: number
  lastRule: string
  processes?: string[]
  autoCategory?: string
  manualVerdict?: string
  verdictBy?: string
}

interface AIEcosystemItem {
  id: string
  name: string
  hits: number
  guardHits: number
  fastHits: number
  directHits: number
  intercepted: number
  upload: number
  download: number
  bytes: number
  hostCount: number
  thirdPartyCount: number
  guardCoveragePct: number | null
}

interface AppItem {
  processKey: string
  processName: string
  processPath: string
  policy: string
  claudeProtected: boolean
  guardHits: number
  fastHits: number
  directHits: number
  rejectHits: number
  claudeIntercepted: number
  upload: number
  download: number
  domainCount: number
  lastSeen: number
  deviceCount: number
}

interface CheckupSnap {
  id: number
  ts: number
  day: string
  owner: string
  fid: string
  deviceId: string
  deviceLabel: string
  os: string
  agentVersion: string
  splitMode: string
  ssfpEnabled: boolean
  exitIP: string
  expectedExit: string
  exitMatch: boolean
  ippureOK: boolean
  fraudScore: number
  grade: string
  isResidential: boolean
  isBroadcast: boolean
  asn: number
  org: string
  countryCode: string
  city: string
  ippureMs: number
  dnsblListed: number
  dnsblTotal: number
  leaksOK: number
  leaksTotal: number
  ipv6Blocked: boolean
  killSwitchOK: boolean
  domesticDirectOK: boolean
  servicesOK: number
  servicesTotal: number
  aiOK: number
  aiTotal: number
  report?: {
    leaks?: Array<{ id: string; label: string; ok: boolean; status?: string; detail: string }>
    services?: Array<{
      id: string
      name: string
      group: string
      track: string
      status: string
      latencyMs: number
      note: string
    }>
  }
}

interface DeviceRow {
  owner: string
  fid: string
  deviceId: string
  deviceLabel: string
  totalHits: number
  guardHits: number
  fastHits: number
  directHits: number
  rejectHits: number
  claudeHits: number
  claudeIntercepted: number
  uniqueHosts: number
  upload: number
  download: number
  lastSeen: number
  latestCheckup?: CheckupSnap | null
}

interface UserRow {
  owner: string
  subCount: number
  deviceCount: number
  totalHits: number
  guardHits: number
  fastHits: number
  guardBytes?: number
  fastBytes?: number
  directBytes?: number
  offloadPct?: number
  guardSharePct?: number
  latestFraudScore?: number | null
  latestGrade?: string
  unhealthyDevices?: number
  claudeHits: number
  claudeIntercepted: number
  upload: number
  download: number
}

interface SecurityDomainsResp {
  ok: boolean
  total: number
  page: number
  pageSize: number
  items: DomainItem[]
}

interface FilterOptions {
  owners: Array<{ owner: string; deviceCount: number }>
  subscriptions: Array<{ owner: string; fid: string; deviceCount: number }>
  devices: Array<{ owner: string; fid: string; deviceId: string; deviceLabel: string }>
}

interface SecurityEvent {
  time: number
  day: string
  owner: string
  fid: string
  deviceId: string
  deviceLabel: string
  kind: string
  level: string
  title: string
  detail: string
}

interface DailyTrendItem {
  day: string
  guardHits: number
  fastHits: number
  directHits: number
  rejectHits: number
  guardBytes?: number
  fastBytes?: number
  directBytes?: number
  rejectBytes?: number
  claudeHits: number
  claudeIntercepted: number
  upload: number
  download: number
}

interface AnalyticsAlert {
  id: string
  level: 'warn' | 'critical' | 'info' | string
  host?: string
  title: string
  detail: string
}

interface DomainVerdictItem {
  scopeOwner: string
  host: string
  verdict: 'ai_guard' | 'risk_guard' | 'fast_ok' | 'ignored' | string
  note: string
  updatedBy: string
  updatedAt: number
}

interface DeviationDetailItem {
  owner: string
  fid: string
  deviceId: string
  deviceLabel: string
  host: string
  track: string
  descendantOf: string
  sourceKind: 'claude_direct' | 'descendant' | 'guard_app' | string
  category: 'risk_telemetry' | 'ai_core' | 'dev_infra' | 'other' | string
  autoHealed: boolean
  manualVerdict?: string
  verdictBy?: string
  processes: string[]
  intercepted: number
  hits: number
  bytes: number
  lastSeen: number
  lastRule: string
  claudeProtected: boolean
  claudeThirdParty: boolean
}

interface DeviationBreakdown {
  total: number
  highRisk: number
  devInfraNoise: number
  manualResolved?: number
  autoHealedHosts: number
  uniqueHosts: number
}

interface HeatmapCell {
  day: string
  hour: number
  hits: number
  bytes: number
  intercepted: number
  events: number
  intensity: number
}

interface HeatmapMatrix {
  days: string[]
  cells: HeatmapCell[]
  maxIntensity: number
  peakHour: number
  peakDay: string
}

interface SankeySource {
  id: string
  label: string
  sub: string
  guardBytes: number
  fastBytes: number
  directBytes: number
  intercepted: number
  hits: number
}

interface SankeyTrack {
  id: string
  label: string
  bytes: number
  hits: number
}

interface SankeyFlow {
  mode: 'members' | 'apps' | string
  sources: SankeySource[]
  tracks: SankeyTrack[]
}

interface SecurityAnalyticsResp {
  ok: boolean
  summary: {
    totalHits: number
    totalUpload: number
    totalDownload: number
    claudeHits: number
    claudeThirdPartyHits: number
    claudeIntercepted: number
    deviceCount: number
    checkupCount: number
    guardUniqueHosts?: number
    allUniqueHosts?: number
    tracks: Record<string, TrackStats>
  }
  filterOptions?: FilterOptions
  byUser: UserRow[]
  byDevice: DeviceRow[]
  topDomains: DomainItem[]
  topHeavyDomains?: HeavyDomainItem[]
  heavyGuardDomains?: HeavyDomainItem[]
  heavyFastDomains?: HeavyDomainItem[]
  aiEcosystem?: AIEcosystemItem[]
  topApps: AppItem[]
  checkupHistory: CheckupSnap[]
  recentEvents: SecurityEvent[]
  dailyTrend: DailyTrendItem[]
  deviationDetails?: DeviationDetailItem[]
  deviationBreakdown?: DeviationBreakdown
  domainVerdicts?: DomainVerdictItem[]
  heatmapMatrix?: HeatmapMatrix
  sankeyFlow?: SankeyFlow
  alerts?: AnalyticsAlert[]
}

function fmtBytes(n?: number): string {
  const v = Number(n || 0)
  if (v <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let idx = 0
  let cur = v
  while (cur >= 1024 && idx < units.length - 1) {
    cur /= 1024
    idx++
  }
  return `${cur >= 100 ? cur.toFixed(0) : cur >= 10 ? cur.toFixed(1) : cur.toFixed(2)} ${units[idx]}`
}

function fmtNum(n?: number): string {
  return Number(n || 0).toLocaleString('zh-CN')
}

function fmtTime(ts?: number): string {
  if (!ts) return '—'
  const d = new Date(ts * 1000)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${mi}`
}

function localDayISO(offsetDays = 0): string {
  const d = new Date(Date.now() + offsetDays * 86400_000)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function fraudScoreColor(score: number, ok: boolean): string {
  if (!ok || score < 0) return '#94a3b8'
  if (score <= 15) return '#10b981'
  if (score <= 25) return '#14b8a6'
  if (score <= 50) return '#0ea5e9'
  if (score <= 75) return '#f59e0b'
  return '#ef4444'
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // fall through to execCommand fallback
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

function trackLabel(t: string): string {
  switch (t) {
    case 'guard_ssfp':
      return '家宽 · 抗指纹'
    case 'guard':
      return '固定家宽'
    case 'fast':
      return '极速单跳'
    case 'direct':
      return '国内直连'
    case 'reject':
      return '已拦截'
    default:
      return t || '未知'
  }
}

function RadialRing({
  pct,
  color,
  label,
  unit,
}: {
  pct: number
  color: string
  label: string
  unit?: string
}) {
  const clamped = Math.max(0, Math.min(100, pct))
  const r = 25
  const c = 2 * Math.PI * r
  const offset = c - (clamped / 100) * c
  return (
    <div className={s.ringWrap}>
      <svg className={s.ringSvg} viewBox='0 0 62 62'>
        <circle className={s.ringTrack} cx='31' cy='31' r={r} />
        <circle
          className={s.ringFill}
          cx='31'
          cy='31'
          r={r}
          stroke={color}
          strokeDasharray={c}
          strokeDashoffset={offset}
        />
      </svg>
      <div className={s.ringCenter} style={{ color }}>
        <span>{label}</span>
        {unit ? <span className={s.ringUnit}>{unit}</span> : null}
      </div>
    </div>
  )
}

type DomainFilterKey = 'all' | 'guard_all' | 'fast' | 'direct' | 'claude' | 'tp' | 'intercepted'

const AI_LABELS: Record<string, string> = {
  claude: 'Claude / Anthropic',
  openai: 'ChatGPT / OpenAI',
  gemini: 'Google Gemini / AI',
  cursor: 'Cursor AI',
  copilot: 'GitHub Copilot',
  other_ai: '其他 AI 平台',
}

function SecurityIntelligencePage() {
  const { auth } = useAuthStore()
  const [dateMode, setDateMode] = useState<'1' | '7' | '30' | 'custom'>('7')
  const [startDate, setStartDate] = useState(() => localDayISO(-6))
  const [endDate, setEndDate] = useState(() => localDayISO(0))
  const [selectedOwner, setSelectedOwner] = useState('')
  const [selectedFid, setSelectedFid] = useState('')
  const [selectedDevice, setSelectedDevice] = useState('')

  const [trendMetric, setTrendMetric] = useState<'bytes' | 'hits'>('bytes')
  const [heavyMode, setHeavyMode] = useState<'guard' | 'fast'>('guard')
  const [explorerTab, setExplorerTab] = useState<'domains' | 'apps' | 'events' | 'users'>('domains')
  const [domainSearch, setDomainSearch] = useState('')
  const [domainTrack, setDomainTrack] = useState<DomainFilterKey>('all')
  const [selectedAiGroup, setSelectedAiGroup] = useState<string>('')
  const [domainSort, setDomainSort] = useState<'bytes' | 'hits'>('bytes')
  const [domainPage, setDomainPage] = useState(1)
  const [exportingCsv, setExportingCsv] = useState(false)
  const [memberSort, setMemberSort] = useState<'guardBytes' | 'offloadPct' | 'totalHits' | 'intercepted'>('guardBytes')
  const [devCatFilter, setDevCatFilter] = useState<'all' | 'high_risk' | 'dev_infra' | 'healed'>('all')
  const [hoveredSankeySource, setHoveredSankeySource] = useState<string>('')
  const [hoveredHeatCell, setHoveredHeatCell] = useState<HeatmapCell | null>(null)
  const [dispatchingKey, setDispatchingKey] = useState<string>('')
  const [dispatchedMap, setDispatchedMap] = useState<Record<string, 'guard' | 'exempt'>>({})
  const [tvMode, setTvMode] = useState(false)
  const [hoveredTrack, setHoveredTrack] = useState<string>('')
  const [expandedDev, setExpandedDev] = useState<string>('')
  const [selectedSnapByDev, setSelectedSnapByDev] = useState<Record<string, number>>({})

  const enterTvMode = () => {
    setTvMode(true)
    try {
      void document.documentElement.requestFullscreen?.()
    } catch {
      // fullscreen optional
    }
  }

  const exitTvMode = () => {
    setTvMode(false)
    try {
      if (document.fullscreenElement) {
        void document.exitFullscreen?.()
      }
    } catch {
      // ignore
    }
  }

  const { data: profile } = useQuery({
    queryKey: ['profile'],
    queryFn: profileQueryFn,
    enabled: Boolean(auth.accessToken),
    staleTime: 60_000,
  })
  const isAdmin = Boolean(profile?.is_admin)

  const baseScopePayload = useMemo(() => {
    const req: Record<string, unknown> = {}
    if (dateMode === 'custom') {
      const sDay = startDate || localDayISO(-6)
      const eDay = endDate || localDayISO(0)
      req.startDate = sDay <= eDay ? sDay : eDay
      req.endDate = sDay <= eDay ? eDay : sDay
    } else {
      req.days = Number(dateMode)
    }
    if (isAdmin && selectedOwner) req.owner = selectedOwner
    if (selectedFid) req.fid = selectedFid
    if (selectedDevice) req.deviceId = selectedDevice
    return req
  }, [dateMode, startDate, endDate, isAdmin, selectedOwner, selectedFid, selectedDevice])

  // Top-level overview query: decoupled from bottom domain table search/filter/pagination!
  const queryPayload = useMemo(
    () => ({ action: 'securityAnalytics', ...baseScopePayload }),
    [baseScopePayload],
  )

  const domainQueryPayload = useMemo(() => {
    const req: Record<string, unknown> = {
      action: 'securityDomains',
      ...baseScopePayload,
      sortBy: domainSort,
      page: domainPage,
      pageSize: 30,
    }
    if (domainTrack === 'guard_all' || domainTrack === 'fast' || domainTrack === 'direct') {
      req.track = domainTrack
    } else if (domainTrack === 'claude') {
      req.claudeOnly = true
    } else if (domainTrack === 'tp') {
      req.thirdPartyOnly = true
    } else if (domainTrack === 'intercepted') {
      req.interceptedOnly = true
    }
    if (selectedAiGroup) req.aiGroup = selectedAiGroup
    if (domainSearch.trim()) req.search = domainSearch.trim()
    return req
  }, [baseScopePayload, domainSort, domainPage, domainTrack, selectedAiGroup, domainSearch])

  const { data, isFetching, isError, error, refetch } = useQuery<SecurityAnalyticsResp>({
    queryKey: ['sr-security-analytics', queryPayload],
    queryFn: async () => {
      const resp = await api.post('/api/smartrealm/overview', queryPayload, { timeout: 15000 })
      return resp.data as SecurityAnalyticsResp
    },
    enabled: Boolean(auth.accessToken),
    refetchInterval: tvMode ? 30_000 : 60_000,
  })

  const {
    data: domainsResp,
    isLoading: domainsLoading,
    isFetching: domainsFetching,
    refetch: refetchDomains,
  } = useQuery<SecurityDomainsResp>({
    queryKey: ['sr-security-domains', domainQueryPayload],
    queryFn: async () => {
      const resp = await api.post('/api/smartrealm/overview', domainQueryPayload, { timeout: 12000 })
      return resp.data as SecurityDomainsResp
    },
    enabled: Boolean(auth.accessToken),
    placeholderData: keepPreviousData,
  })

  const summary = data?.summary
  const tracks = summary?.tracks || {}
  const guardSsfp = tracks.guard_ssfp || { hits: 0, upload: 0, download: 0, uniqueHosts: 0 }
  const guardStd = tracks.guard || { hits: 0, upload: 0, download: 0, uniqueHosts: 0 }
  const fastTk = tracks.fast || { hits: 0, upload: 0, download: 0, uniqueHosts: 0 }
  const directTk = tracks.direct || { hits: 0, upload: 0, download: 0, uniqueHosts: 0 }
  const rejectTk = tracks.reject || { hits: 0, upload: 0, download: 0, uniqueHosts: 0 }

  const guardHits = guardSsfp.hits + guardStd.hits
  const guardBytes = guardSsfp.upload + guardSsfp.download + guardStd.upload + guardStd.download
  const guardUniqueHosts =
    summary?.guardUniqueHosts ?? Math.max(guardSsfp.uniqueHosts, guardStd.uniqueHosts)
  const fastBytes = fastTk.upload + fastTk.download
  const directBytes = directTk.upload + directTk.download
  const rejectBytes = rejectTk.upload + rejectTk.download
  const overseasBytes = guardBytes + fastBytes
  const offloadPct = overseasBytes > 0 ? Math.round((fastBytes / overseasBytes) * 100) : 0

  // Unfiltered dropdown options from backend so selecting one user/sub/device never locks out switching
  const ownerOpts = useMemo(
    () => (data?.filterOptions?.owners || []).filter((x) => Boolean(x.owner)),
    [data?.filterOptions?.owners],
  )
  const subOpts = useMemo(() => {
    const all = (data?.filterOptions?.subscriptions || []).filter((x) => Boolean(x.fid))
    return selectedOwner ? all.filter((x) => x.owner === selectedOwner) : all
  }, [data?.filterOptions?.subscriptions, selectedOwner])
  const deviceOpts = useMemo(() => {
    const all = (data?.filterOptions?.devices || []).filter((x) => Boolean(x.deviceId))
    return all.filter(
      (x) => (!selectedOwner || x.owner === selectedOwner) && (!selectedFid || x.fid === selectedFid),
    )
  }, [data?.filterOptions?.devices, selectedOwner, selectedFid])

  const hasScopeFilter = Boolean(selectedOwner || selectedFid || selectedDevice)

  // Latest checkup across active scope (checkupHistory is sorted ts DESC -> index 0 is newest)
  const latestChk = data?.checkupHistory?.[0] || data?.byDevice?.find((d) => d.latestCheckup)?.latestCheckup || null
  const latestValidIPPure = Boolean(latestChk && latestChk.ippureOK && latestChk.fraudScore >= 0)
  const fraudScore = latestValidIPPure ? latestChk!.fraudScore : -1
  const fraudColor = fraudScoreColor(fraudScore, latestValidIPPure)

  // Group checkup history per device preserving newest-first order (ts DESC)
  const deviceCheckupGroups = useMemo(() => {
    const map = new Map<string, CheckupSnap[]>()
    for (const c of data?.checkupHistory || []) {
      const list = map.get(c.deviceId)
      if (list) list.push(c)
      else map.set(c.deviceId, [c])
    }
    return Array.from(map.values())
  }, [data?.checkupHistory])

  // Chronological IPPure score timeline (oldest -> newest)
  const purityTimeline = useMemo(() => {
    return [...(data?.checkupHistory || [])]
      .filter((c) => c.ippureOK && c.fraudScore >= 0)
      .reverse()
      .map((c) => ({
        label: fmtTime(c.ts),
        score: c.fraudScore,
        device: c.deviceLabel,
        ip: c.exitIP,
        grade: c.grade,
      }))
  }, [data?.checkupHistory])

  // AI ecosystem totals
  const aiList = data?.aiEcosystem || []
  const aiTotalHits = aiList.reduce((acc, x) => acc + x.hits, 0)
  const aiGuardHits = aiList.reduce((acc, x) => acc + x.guardHits, 0)
  const aiGuardPct = aiTotalHits > 0 ? Math.round((aiGuardHits / aiTotalHits) * 1000) / 10 : null

  // Heavy bandwidth leaderboard (per-track queries from backend so direct traffic never starves guard/fast)
  const heavyItems = useMemo(() => {
    if (heavyMode === 'guard') {
      return (data?.heavyGuardDomains || []).slice(0, 10)
    }
    return (data?.heavyFastDomains || []).slice(0, 10)
  }, [data?.heavyGuardDomains, data?.heavyFastDomains, heavyMode])
  const maxHeavyBytes = heavyItems[0]?.bytes || 1

  // Trend chart data
  const chartData = useMemo(() => {
    const rows = data?.dailyTrend || []
    return rows.map((r) => ({
      day: r.day.slice(5),
      fullDay: r.day,
      guard: trendMetric === 'bytes' ? Math.round(((r.guardBytes || 0) / 1048576) * 10) / 10 : r.guardHits,
      fast: trendMetric === 'bytes' ? Math.round(((r.fastBytes || 0) / 1048576) * 10) / 10 : r.fastHits,
      direct: trendMetric === 'bytes' ? Math.round(((r.directBytes || 0) / 1048576) * 10) / 10 : r.directHits,
    }))
  }, [data?.dailyTrend, trendMetric])

  const singleDayBars = useMemo(() => {
    if (chartData.length !== 1) return []
    const row = chartData[0]
    return [
      { name: '固定家宽', value: row.guard, color: '#10b981' },
      { name: '极速单跳', value: row.fast, color: '#0ea5e9' },
      { name: '国内直连', value: row.direct, color: '#8b5cf6' },
    ]
  }, [chartData])

  // Paginated server-side domains from lightweight securityDomains endpoint
  const filteredDomains = domainsResp?.items || []
  const domainsTotal = domainsResp?.total ?? 0
  const domainsTotalPages = Math.max(1, Math.ceil(domainsTotal / 30))

  // Sortable Admin Member Comparison Leaderboard
  const sortedMembers = useMemo(() => {
    const list = [...(data?.byUser || [])]
    list.sort((a, b) => {
      if (memberSort === 'offloadPct') return (b.offloadPct || 0) - (a.offloadPct || 0)
      if (memberSort === 'totalHits') return b.totalHits - a.totalHits
      if (memberSort === 'intercepted') return b.claudeIntercepted - a.claudeIntercepted
      return (b.guardBytes || 0) - (a.guardBytes || 0)
    })
    return list
  }, [data?.byUser, memberSort])

  const totalBytesAll = Math.max(1, guardBytes + fastBytes + directBytes + rejectBytes)
  const sw = (b: number) => Math.max(2.5, Math.min(14, 2.5 + (b / totalBytesAll) * 14))

  const jumpToDomainFilter = (tk: DomainFilterKey, aiGroup = '') => {
    setExplorerTab('domains')
    setDomainTrack(tk)
    setSelectedAiGroup(aiGroup)
    setDomainSearch('')
    setDomainPage(1)
    document.getElementById('secExplorer')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  const handleExportCsv = async () => {
    if (exportingCsv) return
    setExportingCsv(true)
    try {
      const resp = await api.post(
        '/api/smartrealm/overview',
        { ...domainQueryPayload, export: true, page: 1, pageSize: 2000 },
        { timeout: 20000 },
      )
      const rows: DomainItem[] = (resp.data as SecurityDomainsResp)?.items || []
      if (rows.length === 0) {
        toast.info('当前筛选条件下没有可导出的域名记录')
        return
      }
      const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`
      const header = ['域名', '命中轨道', '请求数', '上传(B)', '下载(B)', '总流量(B)', '触发进程', '命中规则', 'Claude强锁', '第三方遥测', '偏离拦截', '最近活跃']
      const lines = [
        header.map(esc).join(','),
        ...rows.map((r) =>
          [
            r.host,
            trackLabel(r.track),
            r.hitCount,
            r.upload,
            r.download,
            r.upload + r.download,
            (r.processes || []).join('; '),
            r.lastRule,
            r.claudeProtected ? '是' : '否',
            r.claudeThirdParty ? '是' : '否',
            r.claudeIntercepted,
            fmtTime(r.lastSeen),
          ]
            .map(esc)
            .join(','),
        ),
      ]
      const blob = new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8;' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `smartrealm-domains-${localDayISO(0)}.csv`
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(url)
      toast.success(`已导出 ${rows.length} 条域名分析 CSV`)
    } catch (e) {
      toast.error(`导出失败：${e instanceof Error ? e.message : '网络异常'}`)
    } finally {
      setExportingCsv(false)
    }
  }

  const handleSetVerdict = async (
    host: string,
    verdict: 'ai_guard' | 'risk_guard' | 'fast_ok' | 'ignored' | 'auto',
    silent = false,
  ) => {
    const k = `verdict:${host}:${verdict}`
    if (!silent && dispatchingKey) return
    if (!silent) setDispatchingKey(k)
    try {
      await api.post('/api/smartrealm/overview', { action: 'setDomainVerdict', host, verdict }, { timeout: 10000 })
      if (!silent) {
        const msgMap: Record<string, string> = {
          ai_guard: `已人工标定为「AI / 固定家宽」：${host}`,
          risk_guard: `已人工标定为「高危风控 / 必走家宽」：${host}`,
          fast_ok: `已人工标定为「普通外网 / 放行极速」：${host}`,
          ignored: `已人工确认并忽略告警：${host}`,
          auto: `已恢复「系统自动判断」：${host}`,
        }
        toast.success(msgMap[verdict] || `已更新裁决：${host}`)
      }
      void refetch()
    } catch (e) {
      if (!silent) {
        toast.error(`保存人工裁决失败：${e instanceof Error ? e.message : '网络异常'}`)
      }
    } finally {
      if (!silent) setDispatchingKey('')
    }
  }

  const handleRemoteDisposition = async (item: DeviationDetailItem, action: 'addGuardDomain' | 'addExemptDomain') => {
    const k = `${item.deviceId}:${item.host}:${action}`
    if (dispatchingKey) return
    setDispatchingKey(k)
    try {
      await api.post(
        '/api/smartrealm/overview',
        { action, device: item.deviceId.slice(0, 8), target: item.host },
        { timeout: 12000 },
      )
      await handleSetVerdict(item.host, action === 'addGuardDomain' ? 'risk_guard' : 'fast_ok', true)
      setDispatchedMap((prev) => ({
        ...prev,
        [`${item.deviceId}:${item.host}`]: action === 'addGuardDomain' ? 'guard' : 'exempt',
      }))
      toast.success(
        action === 'addGuardDomain'
          ? `已下发 ${item.deviceLabel} 锁入家宽并同步人工标定：${item.host}`
          : `已下发 ${item.deviceLabel} 放行极速并同步人工标定：${item.host}`,
      )
      window.setTimeout(() => void refetch(), 2000)
    } catch (e: unknown) {
      const status = (e as { response?: { status?: number } })?.response?.status
      if (status === 409) {
        toast.warning(`${item.deviceLabel} 当前离线，请等设备在线后重试`)
      } else {
        toast.error(`远程下发失败：${e instanceof Error ? e.message : '请检查设备版本是否 >= v2.6.30'}`)
      }
    } finally {
      setDispatchingKey('')
    }
  }

  const verdictLabel = (v?: string): string => {
    switch (v) {
      case 'ai_guard':
        return '人工 · AI/家宽'
      case 'risk_guard':
        return '人工 · 必走家宽'
      case 'fast_ok':
        return '人工 · 放行极速'
      case 'ignored':
        return '人工 · 已忽略'
      default:
        return ''
    }
  }

  const handleCopyHost = async (host: string) => {
    const ok = await copyToClipboard(host)
    if (ok) toast.success(`已复制 ${host}`)
    else toast.error('复制失败，请手动选中复制')
  }

  const deviationBreakdown = data?.deviationBreakdown || {
    total: summary?.claudeIntercepted || 0,
    highRisk: summary?.claudeIntercepted || 0,
    devInfraNoise: 0,
    autoHealedHosts: 0,
    uniqueHosts: 0,
  }

  const filteredDeviations = useMemo(() => {
    const list = data?.deviationDetails || []
    if (devCatFilter === 'high_risk') {
      return list.filter((d) => !(d.category === 'dev_infra' && d.sourceKind === 'descendant'))
    }
    if (devCatFilter === 'dev_infra') {
      return list.filter((d) => d.category === 'dev_infra')
    }
    if (devCatFilter === 'healed') {
      return list.filter((d) => d.autoHealed)
    }
    return list
  }, [data?.deviationDetails, devCatFilter])

  const tickerEntries = useMemo(() => {
    const items: Array<{ color: string; title: string; meta: string }> = []
    if (latestValidIPPure && latestChk) {
      items.push({
        color: fraudColor,
        title: `住宅出口 ${latestChk.exitIP}`,
        meta: `IPPure ${fraudScore}/100 · ${latestChk.grade || '纯净'} · DNSBL ${latestChk.dnsblListed}/${latestChk.dnsblTotal}`,
      })
    }
    items.push({
      color: '#38bdf8',
      title: `极速单跳已卸载 ${offloadPct}% 海外流量`,
      meta: `${fmtBytes(fastBytes)} 零占用固定家宽`,
    })
    if (data?.heatmapMatrix && data.heatmapMatrix.maxIntensity > 0) {
      items.push({
        color: '#a78bfa',
        title: `高峰活跃时段 ${String(data.heatmapMatrix.peakHour).padStart(2, '0')}:00`,
        meta: `${data.heatmapMatrix.peakDay} · 强度 ${fmtNum(data.heatmapMatrix.maxIntensity)}`,
      })
    }
    for (const ev of (data?.recentEvents || []).slice(0, 6)) {
      items.push({
        color: ev.level === 'warn' || ev.level === 'error' ? '#f59e0b' : '#10b981',
        title: ev.title,
        meta: `${ev.deviceLabel} · ${fmtTime(ev.time)}`,
      })
    }
    return items
  }, [latestValidIPPure, latestChk, fraudColor, fraudScore, offloadPct, fastBytes, data?.heatmapMatrix, data?.recentEvents])

  const sankeySources = useMemo(() => {
    const srcs = data?.sankeyFlow?.sources || []
    if (srcs.length > 0) return srcs.slice(0, 5)
    return [
      {
        id: 'fleet',
        label: `${summary?.deviceCount || 0} 台在线终端`,
        sub: `${fmtNum(summary?.totalHits)} 次采样`,
        guardBytes,
        fastBytes,
        directBytes,
        intercepted: summary?.claudeIntercepted || 0,
        hits: summary?.totalHits || 0,
      },
    ]
  }, [data?.sankeyFlow?.sources, summary?.deviceCount, summary?.totalHits, summary?.claudeIntercepted, guardBytes, fastBytes, directBytes])

  const renderEnergySankey = (darkSurface: boolean) => {
    const cardFill = darkSurface ? '#0d1629' : 'var(--card)'
    const fgFill = darkSurface ? '#f8fafc' : 'var(--foreground)'
    const mutedFill = darkSurface ? '#94a3b8' : 'var(--muted-foreground)'
    const accentStroke = darkSurface ? '#38bdf8' : 'var(--primary)'
    const tealFill = darkSurface ? '#34d399' : 'var(--sr-teal, #0d9488)'
    const borderStroke = darkSurface ? 'rgba(56,189,248,0.28)' : 'var(--border)'
    const srcCount = Math.max(1, sankeySources.length)
    const srcGap = 256 / (srcCount + 1)
    const exits = [
      { key: 'guard_ssfp', y: 24, color: '#10b981', title: '家宽 · 抗指纹', val: `${fmtBytes(guardSsfp.upload + guardSsfp.download)} · ${fmtNum(guardSsfp.hits)}次`, bytes: guardSsfp.upload + guardSsfp.download, filter: 'guard_all' as DomainFilterKey },
      { key: 'guard', y: 74, color: '#14b8a6', title: '固定家宽标准', val: `${fmtBytes(guardStd.upload + guardStd.download)} · ${fmtNum(guardStd.hits)}次`, bytes: guardStd.upload + guardStd.download, filter: 'guard_all' as DomainFilterKey },
      { key: 'fast', y: 124, color: '#0ea5e9', title: '极速单跳 SR-FAST', val: `${fmtBytes(fastBytes)} · ${fmtNum(fastTk.hits)}次`, bytes: fastBytes, filter: 'fast' as DomainFilterKey },
      { key: 'direct', y: 174, color: '#8b5cf6', title: '国内直连 DIRECT', val: `${fmtBytes(directBytes)} · ${fmtNum(directTk.hits)}次`, bytes: directBytes, filter: 'direct' as DomainFilterKey },
      { key: 'intercepted', y: 224, color: '#f59e0b', title: '网络锁偏离拦截', val: `高危 ${deviationBreakdown.highRisk} · 总 ${deviationBreakdown.total}`, bytes: deviationBreakdown.total > 0 ? totalBytesAll * 0.08 : 0, filter: 'intercepted' as DomainFilterKey },
    ]
    const maxSrcBytes = Math.max(1, ...sankeySources.map((x) => x.guardBytes + x.fastBytes + x.directBytes))
    return (
      <svg className={s.flowSvg} viewBox='0 0 780 272' preserveAspectRatio='xMidYMid meet'>
        <defs>
          <linearGradient id='sgGuard' x1='0' y1='0' x2='1' y2='0'>
            <stop offset='0%' stopColor='#10b981' stopOpacity='0.88' />
            <stop offset='100%' stopColor='#34d399' stopOpacity='0.96' />
          </linearGradient>
          <linearGradient id='sgFast' x1='0' y1='0' x2='1' y2='0'>
            <stop offset='0%' stopColor='#0ea5e9' stopOpacity='0.88' />
            <stop offset='100%' stopColor='#38bdf8' stopOpacity='0.96' />
          </linearGradient>
          <linearGradient id='sgDirect' x1='0' y1='0' x2='1' y2='0'>
            <stop offset='0%' stopColor='#8b5cf6' stopOpacity='0.72' />
            <stop offset='100%' stopColor='#a78bfa' stopOpacity='0.88' />
          </linearGradient>
          <linearGradient id='sgWarn' x1='0' y1='0' x2='1' y2='0'>
            <stop offset='0%' stopColor='#f59e0b' stopOpacity='0.82' />
            <stop offset='100%' stopColor='#ef4444' stopOpacity='0.92' />
          </linearGradient>
        </defs>

        {/* Left Sources -> Center Reactor Energy Beams */}
        {sankeySources.map((src, i) => {
          const sy = Math.round(srcGap * (i + 1)) + 8
          const sb = src.guardBytes + src.fastBytes + src.directBytes
          const w = Math.max(2.2, Math.min(11, 2.2 + (sb / maxSrcBytes) * 9.5))
          const active = !hoveredSankeySource || hoveredSankeySource === src.id
          const dPath = `M 188 ${sy} C 246 ${sy}, 256 136, 304 136`
          return (
            <g key={`in-${src.id}`}>
              <path
                d={dPath}
                className={s.flowStream}
                stroke={src.guardBytes >= src.fastBytes ? 'url(#sgGuard)' : 'url(#sgFast)'}
                strokeOpacity={active ? 0.36 : 0.10}
                strokeWidth={w}
              />
              <path
                d={dPath}
                className={i % 2 === 0 ? s.flowParticleFast : s.flowParticle}
                stroke={src.guardBytes >= src.fastBytes ? '#34d399' : '#38bdf8'}
                strokeOpacity={active ? 0.95 : 0.16}
                strokeWidth='2.2'
              />
            </g>
          )
        })}

        {/* Center Reactor -> 5 Exit Tracks */}
        {exits.map((ex, idx) => {
          const ey = ex.y + 19
          const active = !hoveredTrack || hoveredTrack === ex.key
          const dPath = `M 456 ${116 + idx * 10} C 512 ${116 + idx * 10}, 524 ${ey}, 580 ${ey}`
          const grad =
            ex.key === 'guard_ssfp' || ex.key === 'guard'
              ? 'url(#sgGuard)'
              : ex.key === 'fast'
                ? 'url(#sgFast)'
                : ex.key === 'direct'
                  ? 'url(#sgDirect)'
                  : 'url(#sgWarn)'
          return (
            <g key={`out-${ex.key}`}>
              <path
                d={dPath}
                className={s.flowStream}
                stroke={grad}
                strokeOpacity={ex.bytes > 0 || ex.key === 'intercepted' ? (active ? 0.38 : 0.10) : 0.10}
                strokeWidth={ex.bytes > 0 ? sw(ex.bytes) : 2}
              />
              {(ex.bytes > 0 || (ex.key === 'intercepted' && deviationBreakdown.total > 0)) && (
                <path
                  d={dPath}
                  className={ex.key === 'fast' ? s.flowParticleFast : ex.key === 'direct' ? s.flowParticleSlow : s.flowParticle}
                  stroke={ex.color}
                  strokeOpacity={active ? 1 : 0.18}
                  strokeWidth='2.5'
                />
              )}
            </g>
          )
        })}

        {/* Left Source Cards */}
        {sankeySources.map((src, i) => {
          const sy = Math.round(srcGap * (i + 1)) + 8
          const isHot = hoveredSankeySource === src.id
          return (
            <g
              key={src.id}
              style={{ cursor: 'pointer' }}
              onMouseEnter={() => setHoveredSankeySource(src.id)}
              onMouseLeave={() => setHoveredSankeySource('')}
              onClick={() => {
                if (src.id.startsWith('user:')) {
                  const u = src.id.slice(5)
                  setSelectedOwner(selectedOwner === u ? '' : u)
                } else {
                  setExplorerTab('apps')
                  document.getElementById('secExplorer')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                }
              }}
            >
              <rect
                x='10'
                y={sy - 19}
                width='178'
                height='38'
                rx='10'
                fill={cardFill}
                stroke={isHot ? '#38bdf8' : borderStroke}
                strokeWidth={isHot ? 1.6 : 1.1}
              />
              <circle cx='24' cy={sy - 5} r='3.5' fill={src.intercepted > 0 ? '#f59e0b' : '#34d399'} />
              <text x='33' y={sy - 1} fill={fgFill} fontSize='11' fontWeight='700'>
                {src.label.length > 16 ? src.label.slice(0, 15) + '…' : src.label}
              </text>
              <text x='22' y={sy + 13} fill={mutedFill} fontSize='9.8' fontWeight='600'>
                {fmtBytes(src.guardBytes + src.fastBytes + src.directBytes)} · {src.sub}
              </text>
            </g>
          )
        })}

        {/* Center CloudRealm Dual-Track Reactor */}
        <g>
          <circle
            cx='380'
            cy='136'
            r='68'
            fill='none'
            stroke={accentStroke}
            strokeOpacity='0.22'
            strokeWidth='1.2'
            strokeDasharray='6 6'
            className={s.radarSpinSlow}
          />
          <circle
            cx='380'
            cy='136'
            r='56'
            fill='none'
            stroke={tealFill}
            strokeOpacity='0.28'
            strokeWidth='1.2'
            strokeDasharray='3 8'
            className={s.radarSpinRev}
          />
          <rect x='304' y='88' width='152' height='96' rx='18' fill={cardFill} stroke={accentStroke} strokeOpacity='0.58' strokeWidth='1.6' />
          <text x='380' y='113' textAnchor='middle' fill={accentStroke} fontSize='10.5' fontWeight='800' letterSpacing='0.06em'>
            CLOUDREALM CORE
          </text>
          <text x='380' y='135' textAnchor='middle' fill={fgFill} fontSize='14.5' fontWeight='800'>
            双轨自愈分流
          </text>
          <text x='380' y='154' textAnchor='middle' fill={tealFill} fontSize='10.5' fontWeight='700'>
            SSFP 抗指纹 · 网络锁
          </text>
          <text x='380' y='171' textAnchor='middle' fill={mutedFill} fontSize='9.8' fontWeight='600'>
            {summary?.deviceCount || 0} 设备 · {fmtNum(summary?.totalHits)} 次
          </text>
        </g>

        {/* Right Exit Track Cards */}
        {exits.map((ex) => (
          <g
            key={ex.key}
            style={{ cursor: 'pointer' }}
            onMouseEnter={() => setHoveredTrack(ex.key)}
            onMouseLeave={() => setHoveredTrack('')}
            onClick={() => {
              if (ex.key === 'intercepted') {
                document.getElementById('deviationPanel')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
              } else {
                jumpToDomainFilter(ex.filter)
              }
            }}
          >
            <rect
              x='580'
              y={ex.y}
              width='190'
              height='38'
              rx='10'
              fill={cardFill}
              stroke={ex.color}
              strokeOpacity={hoveredTrack === ex.key ? 0.95 : 0.42}
              strokeWidth={hoveredTrack === ex.key ? 1.8 : 1.1}
            />
            <circle cx='595' cy={ex.y + 13} r='3.8' fill={ex.color} />
            <text x='605' y={ex.y + 17} fill={fgFill} fontSize='11' fontWeight='700'>
              {ex.title}
            </text>
            <text x='593' y={ex.y + 31} fill={mutedFill} fontSize='9.8' fontWeight='600'>
              {ex.val}
            </text>
          </g>
        ))}
      </svg>
    )
  }

  const heatColor = (cell: HeatmapCell, maxInt: number) => {
    if (cell.intensity <= 0) {
      return 'color-mix(in oklab, var(--muted) 72%, transparent)'
    }
    const ratio = Math.min(1, Math.log1p(cell.intensity) / Math.max(1, Math.log1p(maxInt)))
    if (ratio < 0.25) return 'color-mix(in oklab, var(--primary) 24%, transparent)'
    if (ratio < 0.50) return 'color-mix(in oklab, var(--primary) 48%, transparent)'
    if (ratio < 0.78) return 'color-mix(in oklab, var(--sr-teal, #0d9488) 68%, transparent)'
    return 'var(--sr-teal, #0d9488)'
  }

  return (
    <div className={s.page}>
      {/* ==================== 1. Command Hero Stage ==================== */}
      <section className={s.heroStage}>
        <div className={s.heroGrid} />
        <div className={s.heroTop}>
          <div className={s.heroBrand}>
            <span className={s.liveBadge}>
              <span className={s.pulseDot} />
              实时安全遥测 · 多租户隔离
            </span>
            <h1 className={s.heroTitle}>安全洞察与双轨流量大盘</h1>
            <div className={s.heroSub}>
              <span>
                统计范围：
                <b>
                  {selectedOwner ? `@${selectedOwner}` : isAdmin ? '全部成员' : `@${profile?.username || '当前账号'}`}
                </b>
                {selectedFid ? (
                  <>
                    {' · '}
                    <b>订阅 #{selectedFid}</b>
                  </>
                ) : null}
                {' · '}
                <b>
                  {selectedDevice
                    ? deviceOpts.find((d) => d.deviceId === selectedDevice)?.deviceLabel || selectedDevice.slice(0, 8)
                    : `全部设备 (${summary?.deviceCount || 0})`}
                </b>
              </span>
              <span>·</span>
              <span>
                累计采样 <b>{fmtNum(summary?.totalHits)}</b> 次请求 ·{' '}
                <b>{fmtBytes((summary?.totalUpload || 0) + (summary?.totalDownload || 0))}</b>
              </span>
            </div>
          </div>

          <div className={s.filterBar}>
            <div className={s.segGroup}>
              {(
                [
                  ['1', '今日'],
                  ['7', '近 7 天'],
                  ['30', '近 30 天'],
                  ['custom', '自定义'],
                ] as const
              ).map(([val, label]) => (
                <button
                  key={val}
                  type='button'
                  className={s.segBtn}
                  data-active={dateMode === val}
                  onClick={() => {
                    if (val === 'custom' && (!startDate || !endDate)) {
                      setStartDate(localDayISO(-6))
                      setEndDate(localDayISO(0))
                    }
                    setDateMode(val)
                  }}
                >
                  {label}
                </button>
              ))}
            </div>

            {dateMode === 'custom' && (
              <>
                <input
                  type='date'
                  className={s.dateInput}
                  max={endDate || undefined}
                  value={startDate}
                  onChange={(e) => setStartDate(e.target.value)}
                />
                <span className='text-xs text-muted-foreground'>至</span>
                <input
                  type='date'
                  className={s.dateInput}
                  min={startDate || undefined}
                  value={endDate}
                  onChange={(e) => setEndDate(e.target.value)}
                />
              </>
            )}

            {isAdmin && (ownerOpts.length > 0 || selectedOwner) && (
              <Select
                value={selectedOwner || '__all__'}
                onValueChange={(val) => {
                  setSelectedOwner(val === '__all__' ? '' : val)
                  setSelectedFid('')
                  setSelectedDevice('')
                }}
              >
                <SelectTrigger
                  size='sm'
                  aria-label='按成员筛选'
                  className='h-[33px] w-auto min-w-[130px] rounded-[10px] border-border bg-card/90 px-3 text-xs font-semibold text-foreground shadow-xs hover:border-primary/60'
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent
                  align='start'
                  className='z-[120] rounded-[11px] border-border/80 bg-popover/95 shadow-lg backdrop-blur-md'
                >
                  <SelectItem value='__all__' className='text-xs font-medium'>
                    全部成员 ({ownerOpts.length})
                  </SelectItem>
                  {ownerOpts.map((u) => (
                    <SelectItem key={u.owner} value={u.owner} className='text-xs font-medium'>
                      @{u.owner} ({u.deviceCount} 台)
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}

            {(subOpts.length > 1 || selectedFid) && (
              <Select
                value={selectedFid || '__all__'}
                onValueChange={(val) => {
                  setSelectedFid(val === '__all__' ? '' : val)
                  setSelectedDevice('')
                }}
              >
                <SelectTrigger
                  size='sm'
                  aria-label='按订阅筛选'
                  className='h-[33px] w-auto min-w-[134px] rounded-[10px] border-border bg-card/90 px-3 text-xs font-semibold text-foreground shadow-xs hover:border-primary/60'
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent
                  align='start'
                  className='z-[120] rounded-[11px] border-border/80 bg-popover/95 shadow-lg backdrop-blur-md'
                >
                  <SelectItem value='__all__' className='text-xs font-medium'>
                    全部订阅 ({subOpts.length})
                  </SelectItem>
                  {subOpts.map((sub) => (
                    <SelectItem key={`${sub.owner}-${sub.fid}`} value={sub.fid} className='text-xs font-medium'>
                      订阅 #{sub.fid} (@{sub.owner})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}

            {(deviceOpts.length > 0 || selectedDevice) && (
              <Select
                value={selectedDevice || '__all__'}
                onValueChange={(val) => setSelectedDevice(val === '__all__' ? '' : val)}
              >
                <SelectTrigger
                  size='sm'
                  aria-label='按设备筛选'
                  className='h-[33px] w-auto min-w-[140px] rounded-[10px] border-border bg-card/90 px-3 text-xs font-semibold text-foreground shadow-xs hover:border-primary/60'
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent
                  align='start'
                  className='z-[120] rounded-[11px] border-border/80 bg-popover/95 shadow-lg backdrop-blur-md'
                >
                  <SelectItem value='__all__' className='text-xs font-medium'>
                    全部设备 ({deviceOpts.length})
                  </SelectItem>
                  {deviceOpts.map((d) => (
                    <SelectItem key={d.deviceId} value={d.deviceId} className='text-xs font-medium'>
                      {d.deviceLabel} (@{d.owner})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}

            {hasScopeFilter && (
              <Button
                type='button'
                variant='ghost'
                size='sm'
                className='h-[33px] rounded-[10px] text-xs'
                onClick={() => {
                  setSelectedOwner('')
                  setSelectedFid('')
                  setSelectedDevice('')
                }}
              >
                <RotateCcw className='size-3.5' />
                重置筛选
              </Button>
            )}

            <Button
              type='button'
              variant='outline'
              size='sm'
              className='h-[33px] rounded-[10px]'
              onClick={() => {
                void refetch()
                void refetchDomains()
              }}
              disabled={isFetching || domainsFetching}
            >
              <RefreshCw className={`size-3.5 ${isFetching || domainsFetching ? 'animate-spin' : ''}`} />
              刷新
            </Button>

            <Button
              type='button'
              variant='outline'
              size='sm'
              className={`h-[33px] rounded-[10px] ${s.tvBtn}`}
              onClick={enterTvMode}
              title='进入全屏实时指挥大屏（跟随当前站点主题，按 Esc 退出）'
            >
              <Maximize2 className='size-3.5' />
              大屏模式
            </Button>
          </div>
        </div>

        {/* Live Telemetry Marquee Ticker */}
        {tickerEntries.length > 0 && (
          <div className={s.tickerBar}>
            <span className={s.tickerTag}>
              <Radar className='size-3' />
              LIVE TELEMETRY
            </span>
            <div className={s.tickerViewport}>
              <div className={s.tickerTrack}>
                {[...tickerEntries, ...tickerEntries].map((tk, idx) => (
                  <span key={`${tk.title}-${idx}`} className={s.tickerItem}>
                    <span className={s.tickerDot} style={{ background: tk.color }} />
                    <b>{tk.title}</b>
                    <span>{tk.meta}</span>
                  </span>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* Proactive Anomaly Alerts */}
        {(data?.alerts?.length || 0) > 0 && (
          <div className={s.alertStack}>
            {(data?.alerts || []).map((al) => (
              <div key={al.id} className={s.alertRow} data-level={al.level}>
                <div className={s.alertMain}>
                  <ShieldAlert
                    className={`size-4 shrink-0 ${al.level === 'critical' ? 'text-red-500' : 'text-amber-500'}`}
                  />
                  <span className={s.alertTitle}>{al.title}</span>
                  <span className={s.alertDetail}>{al.detail}</span>
                </div>
                {al.id === 'claude-intercept' && (
                  <Button
                    type='button'
                    size='sm'
                    variant='outline'
                    className='h-7 text-xs'
                    onClick={() => document.getElementById('deviationPanel')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
                  >
                    偏离下钻与处置
                  </Button>
                )}
                {al.id === 'guard-vampire' && (
                  <div className='flex flex-wrap items-center gap-1.5'>
                    {al.host && (
                      <>
                        <Button
                          type='button'
                          size='sm'
                          variant='outline'
                          className='h-7 text-xs'
                          disabled={Boolean(dispatchingKey)}
                          onClick={() => void handleSetVerdict(al.host!, 'ai_guard')}
                        >
                          人工标为 AI/家宽
                        </Button>
                        <Button
                          type='button'
                          size='sm'
                          variant='ghost'
                          className='h-7 text-xs'
                          disabled={Boolean(dispatchingKey)}
                          onClick={() => void handleSetVerdict(al.host!, 'ignored')}
                        >
                          忽略提醒
                        </Button>
                      </>
                    )}
                    <Button
                      type='button'
                      size='sm'
                      variant='outline'
                      className='h-7 text-xs'
                      onClick={() => {
                        setHeavyMode('guard')
                        document.getElementById('heavyRadar')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                      }}
                    >
                      查看大流量榜
                    </Button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {isError && (
        <div className={s.errBanner}>
          <span className='flex items-center gap-2 font-semibold'>
            <AlertTriangle className='size-4 text-red-500' />
            拉取安全遥测数据失败：{error instanceof Error ? error.message : '请检查网络或重新登录'}
          </span>
          <Button type='button' size='sm' variant='outline' onClick={() => void refetch()}>
            重试
          </Button>
        </div>
      )}

      {/* ==================== 2. Animated Dual-Track Flow + 4 KPI Orbs ==================== */}
      <div className={s.cockpitRow}>
        <section className={s.glassCard}>
          <div className={s.cardHead}>
            <div className={s.cardTitleWrap}>
              <span className={s.cardIcon}>
                <Layers className='size-4' />
              </span>
              <div>
                <div className={s.cardTitle}>双轨流量分流透视</div>
                <div className={s.cardSub}>
                  AI 与风控业务锁死原生住宅出口，普通海外大流量自动卸载至极速单跳（点击任意轨道下钻）
                </div>
              </div>
            </div>
            <span className='rounded-full bg-sky-500/12 px-2.5 py-1 text-xs font-bold text-sky-500'>
              极速省流 {offloadPct}%
            </span>
          </div>

          <div className={s.flowStage}>
            {renderEnergySankey(false)}

            <div className={s.flowLegend}>
              <button
                type='button'
                className={s.flowPill}
                onMouseEnter={() => setHoveredTrack('guard')}
                onMouseLeave={() => setHoveredTrack('')}
                onClick={() => jumpToDomainFilter('guard_all')}
              >
                <span className={s.flowPillTop}>
                  <span className={s.flowDot} style={{ background: '#10b981' }} />
                  固定家宽专道
                </span>
                <span className={s.flowVal}>{fmtBytes(guardBytes)}</span>
                <span className={s.flowMeta}>
                  {guardUniqueHosts} 域名 · {fmtNum(guardHits)} 次
                </span>
              </button>

              <button
                type='button'
                className={s.flowPill}
                onMouseEnter={() => setHoveredTrack('fast')}
                onMouseLeave={() => setHoveredTrack('')}
                onClick={() => jumpToDomainFilter('fast')}
              >
                <span className={s.flowPillTop}>
                  <span className={s.flowDot} style={{ background: '#0ea5e9' }} />
                  极速单跳卸载
                </span>
                <span className={s.flowVal}>{fmtBytes(fastBytes)}</span>
                <span className={s.flowMeta}>
                  {fastTk.uniqueHosts} 域名 · 省流 {offloadPct}%
                </span>
              </button>

              <button
                type='button'
                className={s.flowPill}
                onMouseEnter={() => setHoveredTrack('direct')}
                onMouseLeave={() => setHoveredTrack('')}
                onClick={() => jumpToDomainFilter('direct')}
              >
                <span className={s.flowPillTop}>
                  <span className={s.flowDot} style={{ background: '#8b5cf6' }} />
                  国内直连分流
                </span>
                <span className={s.flowVal}>{fmtBytes(directBytes)}</span>
                <span className={s.flowMeta}>
                  {directTk.uniqueHosts} 域名 · {fmtNum(directTk.hits)} 次
                </span>
              </button>

              <button
                type='button'
                className={s.flowPill}
                onClick={() => jumpToDomainFilter('claude')}
              >
                <span className={s.flowPillTop}>
                  <span className={s.flowDot} style={{ background: '#f59e0b' }} />
                  Claude 铁锁护航
                </span>
                <span className={s.flowVal}>{fmtNum(summary?.claudeHits)} 次</span>
                <span className={s.flowMeta}>
                  第三方 {fmtNum(summary?.claudeThirdPartyHits)} · 偏离 {fmtNum(summary?.claudeIntercepted)}
                </span>
              </button>
            </div>
          </div>
        </section>

        {/* 4 Precision KPI Orbs */}
        <div className={s.kpiGrid}>
          <div className={s.kpiOrbCard} data-glow='cyan'>
            <RadialRing pct={offloadPct} color='#0ea5e9' label={`${offloadPct}%`} unit='省流比' />
            <div className={s.kpiInfo}>
              <span className={s.kpiLabel}>极速单跳省流账单</span>
              <span className={s.kpiValue}>{fmtBytes(fastBytes)}</span>
              <span className={s.kpiSub}>
                占海外总流量 {offloadPct}%，帮昂贵家宽扛下大文件/视频与普通浏览
              </span>
            </div>
          </div>

          <div className={s.kpiOrbCard} data-glow='emerald'>
            <RadialRing
              pct={latestValidIPPure ? Math.max(8, 100 - fraudScore) : 0}
              color={fraudColor}
              label={latestValidIPPure ? `${fraudScore}` : '—'}
              unit={latestValidIPPure ? '/100分' : '待检测'}
            />
            <div className={s.kpiInfo}>
              <span className={s.kpiLabel}>出口 IPPure 纯净度</span>
              <span className={s.kpiValue}>
                {latestValidIPPure ? latestChk!.grade || '已检测' : latestChk ? '待重测' : '待体检'}
              </span>
              <span className={s.kpiSub}>
                {latestValidIPPure
                  ? `${latestChk!.exitIP} · ${latestChk!.isResidential ? '原生住宅' : '非住宅'} · DNSBL ${latestChk!.dnsblListed}/${latestChk!.dnsblTotal}`
                  : '在桌面端运行一次出口体检即自动归档'}
              </span>
            </div>
          </div>

          <div className={s.kpiOrbCard} data-glow='emerald'>
            <RadialRing
              pct={aiGuardPct ?? 0}
              color={aiGuardPct === null ? '#94a3b8' : '#10b981'}
              label={aiGuardPct === null ? '—' : `${Math.round(aiGuardPct)}%`}
              unit={aiGuardPct === null ? '无样本' : '家宽率'}
            />
            <div className={s.kpiInfo}>
              <span className={s.kpiLabel}>AI 全生态家宽锁死率</span>
              <span className={s.kpiValue}>{fmtNum(aiTotalHits)} 次</span>
              <span className={s.kpiSub}>
                {aiTotalHits > 0
                  ? `覆盖 Claude / ChatGPT / Gemini / Cursor / Copilot，家宽命中 ${fmtNum(aiGuardHits)} 次`
                  : '当前筛选范围内暂无 AI 域名请求'}
              </span>
            </div>
          </div>

          <div className={s.kpiOrbCard} data-glow={(summary?.claudeIntercepted || 0) > 0 ? 'amber' : 'violet'}>
            <RadialRing
              pct={
                (summary?.claudeHits || 0) > 0
                  ? Math.min(100, Math.round(((summary?.claudeIntercepted || 0) / Math.max(1, summary?.claudeHits || 1)) * 100))
                  : 0
              }
              color={(summary?.claudeIntercepted || 0) > 0 ? '#f59e0b' : '#8b5cf6'}
              label={`${summary?.claudeIntercepted || 0}`}
              unit='偏离拦截'
            />
            <div className={s.kpiInfo}>
              <span className={s.kpiLabel}>隐蔽第三方 & 偏离雷达</span>
              <span className={s.kpiValue}>{fmtNum(summary?.claudeThirdPartyHits)} 次</span>
              <span className={s.kpiSub}>
                自动识别 Claude 派生进程发出的第三方遥测/MCP 请求并记录偏离
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* ==================== 2a. Deviation Governance & Auto-Heal Drill-Down ==================== */}
      {(data?.deviationDetails?.length || 0) > 0 && (
        <section id='deviationPanel' className={s.glassCard}>
          <div className={s.cardHead}>
            <div className={s.cardTitleWrap}>
              <span className={s.cardIcon} data-tone={deviationBreakdown.highRisk > 0 ? 'amber' : 'emerald'}>
                <ShieldAlert className='size-4' />
              </span>
              <div>
                <div className={s.cardTitle}>偏离治理与网络锁闭环下钻</div>
                <div className={s.cardSub}>
                  自动区分「高危 AI / 遥测偏离」与「开发派生工具噪声」，支持远程一键锁入固定家宽或放行派生极速白名单
                </div>
              </div>
            </div>
            <div className={s.segGroup}>
              {(
                [
                  ['all', `全部 (${data?.deviationDetails?.length || 0})`],
                  ['high_risk', `高危/遥测 (${deviationBreakdown.highRisk})`],
                  ['dev_infra', `开发派生噪声 (${deviationBreakdown.devInfraNoise})`],
                  ['healed', `已自愈 (${deviationBreakdown.autoHealedHosts})`],
                ] as const
              ).map(([k, lbl]) => (
                <button
                  key={k}
                  type='button'
                  className={s.segBtn}
                  data-active={devCatFilter === k}
                  onClick={() => setDevCatFilter(k)}
                >
                  {lbl}
                </button>
              ))}
            </div>
          </div>

          <div className={s.devGovGrid}>
            <div className={s.devMetricBox} data-tone={deviationBreakdown.highRisk > 0 ? 'danger' : 'ok'}>
              <span className={s.devMetricLabel}>真实高危 / 遥测偏离</span>
              <span className={s.devMetricVal} style={{ color: deviationBreakdown.highRisk > 0 ? 'var(--sr-amber, #b45309)' : 'var(--sr-teal, #0d9488)' }}>
                {fmtNum(deviationBreakdown.highRisk)} 次
              </span>
            </div>
            <div className={s.devMetricBox}>
              <span className={s.devMetricLabel}>开发派生噪声（npm / GitHub / Docker）</span>
              <span className={s.devMetricVal} style={{ color: 'var(--primary)' }}>
                {fmtNum(deviationBreakdown.devInfraNoise)} 次
              </span>
            </div>
            <div className={s.devMetricBox} data-tone='ok'>
              <span className={s.devMetricLabel}>已自动热回拉家宽域名</span>
              <span className={s.devMetricVal} style={{ color: 'var(--sr-teal, #0d9488)' }}>
                {fmtNum(deviationBreakdown.autoHealedHosts)} 个
              </span>
            </div>
            <div className={s.devMetricBox}>
              <span className={s.devMetricLabel}>涉及偏离独立域名</span>
              <span className={s.devMetricVal}>{fmtNum(deviationBreakdown.uniqueHosts)} 个</span>
            </div>
          </div>

          <div className={s.devExplainBanner}>
            <b>自动判断 + 人工裁决双引擎：</b>系统自动按 AI 生态 / 高危遥测 / 开发派生归类，v2.6.30+ 自动切断并热回拉高危偏离至固定家宽；若出现误判或需覆写，可直接点每行的 <b>锁入家宽 / 放行极速 / 人工忽略</b> 持久化人工裁决，随时可 <b>恢复自动</b>。
          </div>

          {(data?.domainVerdicts?.length || 0) > 0 && (
            <div className='flex flex-wrap items-center gap-1.5 rounded-xl border border-border/80 bg-muted/35 px-3 py-2 text-xs'>
              <span className='font-bold text-foreground'>已生效人工裁决 ({data?.domainVerdicts?.length})：</span>
              {(data?.domainVerdicts || []).map((v) => (
                <span
                  key={`${v.scopeOwner}-${v.host}`}
                  className='inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-0.5 font-mono text-[11px]'
                >
                  <span className='font-semibold text-foreground'>{v.host}</span>
                  <span className='text-primary'>{verdictLabel(v.verdict)}</span>
                  <button
                    type='button'
                    className='ml-0.5 text-muted-foreground hover:text-destructive cursor-pointer'
                    title='撤销人工裁决，恢复系统自动判断'
                    onClick={() => void handleSetVerdict(v.host, 'auto')}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}

          <div className={s.tableWrap}>
            <table className={s.table}>
              <thead>
                <tr>
                  <th>偏离域名与归类</th>
                  <th>真实归因（父进程 → 子进程）</th>
                  <th>命中轨道 / 设备</th>
                  <th className='text-right'>拦截 / 流量</th>
                  <th className='text-right'>远程处置 (v2.6.30+)</th>
                </tr>
              </thead>
              <tbody>
                {filteredDeviations.slice(0, 20).map((it) => {
                  const catLabel =
                    it.category === 'risk_telemetry'
                      ? '高危风控遥测'
                      : it.category === 'ai_core'
                        ? '核心 AI 域名'
                        : it.category === 'dev_infra'
                          ? '开发派生 · 免误杀'
                          : '第三方派生'
                  const canExempt = it.category !== 'risk_telemetry' && it.category !== 'ai_core'
                  const guardBusy = dispatchingKey === `${it.deviceId}:${it.host}:addGuardDomain`
                  const exemptBusy = dispatchingKey === `${it.deviceId}:${it.host}:addExemptDomain`
                  const dispatchedState = dispatchedMap[`${it.deviceId}:${it.host}`]
                  return (
                    <tr key={`${it.deviceId}-${it.track}-${it.host}`}>
                      <td>
                        <div className='flex flex-wrap items-center gap-1.5'>
                          <span className='font-mono text-xs font-bold text-foreground'>{it.host}</span>
                          <span className={s.devCatTag} data-cat={it.category}>自动 · {catLabel}</span>
                          {it.manualVerdict && (
                            <span className={s.healedTag}>{verdictLabel(it.manualVerdict)}</span>
                          )}
                          {(it.autoHealed || dispatchedState === 'guard') && (
                            <span className={s.healedTag}>
                              {dispatchedState === 'guard' ? '已下发锁入家宽' : '已自动回拉家宽'}
                            </span>
                          )}
                          {dispatchedState === 'exempt' && (
                            <span className={s.devCatTag} data-cat='dev_infra'>已下发放行极速</span>
                          )}
                        </div>
                      </td>
                      <td>
                        <div className='flex flex-wrap items-center gap-1 text-xs'>
                          <span className='font-semibold text-foreground'>
                            {it.sourceKind === 'claude_direct'
                              ? 'Claude 主进程'
                              : it.descendantOf
                                ? `${it.descendantOf} 派生`
                                : '受锁应用'}
                          </span>
                          {it.processes.slice(0, 3).map((p) => (
                            <span key={p} className={s.procChip}>{p}</span>
                          ))}
                        </div>
                      </td>
                      <td className='text-xs text-muted-foreground'>
                        <span className={s.trackTag} data-track={it.track}>{trackLabel(it.track)}</span>
                        <span className='ml-1.5'>{it.deviceLabel} (@{it.owner})</span>
                      </td>
                      <td className='text-right font-mono text-xs'>
                        <span className='font-bold text-amber-600 dark:text-amber-400'>{fmtNum(it.intercepted)} 次</span>
                        <span className='ml-1.5 text-muted-foreground'>{fmtBytes(it.bytes)}</span>
                      </td>
                      <td className='text-right'>
                        <div className='inline-flex items-center justify-end gap-1.5'>
                          <button
                            type='button'
                            className={s.actionMiniBtn}
                            data-kind='guard'
                            disabled={Boolean(dispatchingKey)}
                            onClick={() => void handleRemoteDisposition(it, 'addGuardDomain')}
                          >
                            <Lock className='size-3' />
                            {guardBusy ? '下发中…' : '锁入家宽'}
                          </button>
                          {canExempt && (
                            <button
                              type='button'
                              className={s.actionMiniBtn}
                              data-kind='exempt'
                              disabled={Boolean(dispatchingKey)}
                              onClick={() => void handleRemoteDisposition(it, 'addExemptDomain')}
                            >
                              <Zap className='size-3' />
                              {exemptBusy ? '下发中…' : '放行极速'}
                            </button>
                          )}
                          {it.manualVerdict ? (
                            <button
                              type='button'
                              className={s.actionMiniBtn}
                              disabled={Boolean(dispatchingKey)}
                              title='撤销人工裁决，恢复系统自动判断'
                              onClick={() => void handleSetVerdict(it.host, 'auto')}
                            >
                              恢复自动
                            </button>
                          ) : (
                            <button
                              type='button'
                              className={s.actionMiniBtn}
                              disabled={Boolean(dispatchingKey)}
                              title='人工确认无风控风险，静默此域名偏离告警'
                              onClick={() => void handleSetVerdict(it.host, 'ignored')}
                            >
                              忽略
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* ==================== 2b. Admin Member Comparison Leaderboard ==================== */}
      {isAdmin && sortedMembers.length > 0 && (
        <section className={s.glassCard}>
          <div className={s.cardHead}>
            <div className={s.cardTitleWrap}>
              <span className={s.cardIcon} data-tone='amber'>
                <Trophy className='size-4' />
              </span>
              <div>
                <div className={s.cardTitle}>成员家宽消耗与风控对比榜</div>
                <div className={s.cardSub}>
                  横向透视每位成员的家宽占用、极速省流率、AI 护航与最新体检分（点击任意成员行即时切片全盘）
                </div>
              </div>
            </div>
            <div className={s.segGroup}>
              {(
                [
                  ['guardBytes', '按家宽流量'],
                  ['offloadPct', '按省流率'],
                  ['totalHits', '按总请求'],
                  ['intercepted', '按偏离拦截'],
                ] as const
              ).map(([k, lbl]) => (
                <button
                  key={k}
                  type='button'
                  className={s.segBtn}
                  data-active={memberSort === k}
                  onClick={() => setMemberSort(k)}
                >
                  {lbl}
                </button>
              ))}
            </div>
          </div>

          <div className={s.tableWrap}>
            <table className={s.table}>
              <thead>
                <tr>
                  <th style={{ width: 52 }}>排名</th>
                  <th>成员 / 终端</th>
                  <th style={{ minWidth: 200 }}>海外双轨流量占比（家宽 vs 极速）</th>
                  <th className='text-right'>家宽消耗</th>
                  <th className='text-right'>极速省流</th>
                  <th className='text-right'>AI 护航 / 偏离</th>
                  <th className='text-right'>最新体检分</th>
                </tr>
              </thead>
              <tbody>
                {sortedMembers.map((u, idx) => {
                  const gb = u.guardBytes || 0
                  const fb = u.fastBytes || 0
                  const ov = Math.max(1, gb + fb)
                  const gPct = (gb / ov) * 100
                  const fPct = (fb / ov) * 100
                  const hasScore = typeof u.latestFraudScore === 'number' && u.latestFraudScore >= 0
                  const scClr = fraudScoreColor(u.latestFraudScore ?? -1, hasScore)
                  return (
                    <tr
                      key={u.owner}
                      className={s.memberRowClick}
                      data-selected={selectedOwner === u.owner}
                      onClick={() => {
                        setSelectedOwner(selectedOwner === u.owner ? '' : u.owner)
                        setSelectedFid('')
                        setSelectedDevice('')
                        setDomainPage(1)
                      }}
                    >
                      <td>
                        <span className={s.rankBadge} data-rank={idx + 1}>
                          {idx + 1}
                        </span>
                      </td>
                      <td>
                        <div className='font-bold text-foreground'>@{u.owner}</div>
                        <div className='text-[11px] text-muted-foreground'>
                          {u.deviceCount} 台设备 · {u.subCount} 订阅 · {fmtNum(u.totalHits)} 次
                        </div>
                      </td>
                      <td>
                        <div className={s.barTrack}>
                          <div className={s.barSegGuard} style={{ width: `${gPct}%` }} />
                          <div className={s.barSegFast} style={{ width: `${fPct}%` }} />
                        </div>
                        <div className='mt-1 flex justify-between font-mono text-[10.5px] text-muted-foreground'>
                          <span>家宽 {u.guardSharePct ?? 0}%</span>
                          <span>极速 {u.offloadPct ?? 0}%</span>
                        </div>
                      </td>
                      <td className='text-right font-mono font-bold text-emerald-500'>
                        {fmtBytes(gb)}
                      </td>
                      <td className='text-right font-mono'>
                        <span className='font-semibold text-sky-500'>{fmtBytes(fb)}</span>
                        <span className='ml-1 text-[10.5px] text-muted-foreground'>
                          ({u.offloadPct ?? 0}%)
                        </span>
                      </td>
                      <td className='text-right font-mono text-xs'>
                        <span>Claude {fmtNum(u.claudeHits)}</span>
                        {u.claudeIntercepted > 0 && (
                          <span className={s.interceptTag}>偏离 {u.claudeIntercepted}</span>
                        )}
                      </td>
                      <td className='text-right font-mono'>
                        {hasScore ? (
                          <span
                            className='inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-bold'
                            style={{ background: `${scClr}20`, color: scClr }}
                          >
                            {u.latestFraudScore}/100 · {u.latestGrade || '正常'}
                          </span>
                        ) : (
                          <span className='text-xs text-muted-foreground'>待体检</span>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* ==================== 3. AI Ecosystem Shield Matrix ==================== */}
      <section className={s.glassCard}>
        <div className={s.cardHead}>
          <div className={s.cardTitleWrap}>
            <span className={s.cardIcon} data-tone='emerald'>
              <Sparkles className='size-4' />
            </span>
            <div>
              <div className={s.cardTitle}>AI 生态护航矩阵</div>
              <div className={s.cardSub}>
                精确域名后缀归类 6 大主流 AI 生态，实时核验原生住宅锁死率（点击卡片直达服务端精准过滤的域名明细）
              </div>
            </div>
          </div>
        </div>

        <div className={s.aiGrid}>
          {aiList.map((ai) => {
            const idle = ai.hits === 0
            const gPct = ai.hits > 0 ? (ai.guardHits / ai.hits) * 100 : 0
            const fPct = ai.hits > 0 ? (ai.fastHits / ai.hits) * 100 : 0
            const dPct = ai.hits > 0 ? (ai.directHits / ai.hits) * 100 : 0
            const cov = ai.guardCoveragePct ?? 0
            const perfect = !idle && cov >= 99.5 && ai.intercepted === 0
            return (
              <button
                key={ai.id}
                type='button'
                className={s.aiCard}
                data-idle={idle}
                onClick={() => jumpToDomainFilter('all', ai.id)}
              >
                <div className={s.aiHead}>
                  <span className={s.aiName}>
                    <Cpu className='size-3.5 text-emerald-500' />
                    {ai.name}
                  </span>
                  <span className={s.aiBadge} data-tone={idle ? 'idle' : perfect ? 'ok' : 'warn'}>
                    {idle ? '暂无请求' : perfect ? '100% 家宽锁死' : `家宽 ${cov}%`}
                  </span>
                </div>
                <div className={s.aiStats}>
                  <span className={s.aiHits}>{fmtNum(ai.hits)} 次</span>
                  <span className={s.aiBytes}>{fmtBytes(ai.bytes)}</span>
                </div>
                <div className={s.barTrack}>
                  <div className={s.barSegGuard} style={{ width: `${gPct}%` }} />
                  <div className={s.barSegFast} style={{ width: `${fPct}%` }} />
                  <div className={s.barSegDirect} style={{ width: `${dPct}%` }} />
                </div>
                <div className={s.aiFoot}>
                  <span>
                    {ai.hostCount} 个域名
                    {ai.thirdPartyCount > 0 ? ` · 含 ${ai.thirdPartyCount} 个第三方` : ''}
                  </span>
                  {ai.intercepted > 0 ? (
                    <span className='font-semibold text-amber-500'>偏离 {ai.intercepted} 次</span>
                  ) : (
                    <span>{idle ? '待激活' : '零偏离'}</span>
                  )}
                </div>
              </button>
            )
          })}
        </div>
      </section>

      {/* ==================== 4. Trend Chart + Heavy Bandwidth Radar ==================== */}
      <div className={s.twoCol}>
        <section className={s.glassCard}>
          <div className={s.cardHead}>
            <div className={s.cardTitleWrap}>
              <span className={s.cardIcon}>
                <Activity className='size-4' />
              </span>
              <div>
                <div className={s.cardTitle}>双轨流量与请求趋势</div>
                <div className={s.cardSub}>
                  {chartData.length <= 1
                    ? '单日三轨对比柱状图（多日范围自动切换堆叠面积趋势）'
                    : '按日对比固定家宽、极速单跳与国内直连变化'}
                </div>
              </div>
            </div>
            <div className={s.segGroup}>
              <button
                type='button'
                className={s.segBtn}
                data-active={trendMetric === 'bytes'}
                onClick={() => setTrendMetric('bytes')}
              >
                流量 (MB)
              </button>
              <button
                type='button'
                className={s.segBtn}
                data-active={trendMetric === 'hits'}
                onClick={() => setTrendMetric('hits')}
              >
                请求次数
              </button>
            </div>
          </div>

          {chartData.length === 0 ? (
            <div className={s.emptyState}>当前日期范围内暂无趋势样本</div>
          ) : chartData.length === 1 ? (
            <div className={s.chartBox}>
              <ResponsiveContainer width='100%' height='100%'>
                <BarChart data={singleDayBars} margin={{ top: 14, right: 16, left: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray='3 3' stroke='var(--border)' opacity={0.45} />
                  <XAxis dataKey='name' tick={{ fontSize: 12, fill: 'var(--muted-foreground)' }} />
                  <YAxis tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }} width={56} />
                  <Tooltip
                    contentStyle={{
                      background: 'var(--card)',
                      border: '1px solid var(--border)',
                      borderRadius: 12,
                      fontSize: 12,
                    }}
                    formatter={(value: unknown) => [
                      trendMetric === 'bytes' ? `${value} MB` : `${fmtNum(Number(value))} 次`,
                      chartData[0].fullDay,
                    ]}
                  />
                  <Bar dataKey='value' radius={[8, 8, 0, 0]} maxBarSize={68}>
                    {singleDayBars.map((entry) => (
                      <Cell key={entry.name} fill={entry.color} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
          ) : (
            <div className={s.chartBox}>
              <ResponsiveContainer width='100%' height='100%'>
                <AreaChart data={chartData} margin={{ top: 10, right: 12, left: 0, bottom: 0 }}>
                  <defs>
                    <linearGradient id='areaGuard' x1='0' y1='0' x2='0' y2='1'>
                      <stop offset='5%' stopColor='#10b981' stopOpacity={0.45} />
                      <stop offset='95%' stopColor='#10b981' stopOpacity={0.02} />
                    </linearGradient>
                    <linearGradient id='areaFast' x1='0' y1='0' x2='0' y2='1'>
                      <stop offset='5%' stopColor='#0ea5e9' stopOpacity={0.42} />
                      <stop offset='95%' stopColor='#0ea5e9' stopOpacity={0.02} />
                    </linearGradient>
                    <linearGradient id='areaDirect' x1='0' y1='0' x2='0' y2='1'>
                      <stop offset='5%' stopColor='#8b5cf6' stopOpacity={0.32} />
                      <stop offset='95%' stopColor='#8b5cf6' stopOpacity={0.02} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray='3 3' stroke='var(--border)' opacity={0.45} />
                  <XAxis dataKey='day' tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }} />
                  <YAxis tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }} width={52} />
                  <Tooltip
                    contentStyle={{
                      background: 'var(--card)',
                      border: '1px solid var(--border)',
                      borderRadius: 12,
                      fontSize: 12,
                    }}
                    formatter={(value: unknown, name: string) => [
                      trendMetric === 'bytes' ? `${value} MB` : `${fmtNum(Number(value))} 次`,
                      name === 'guard' ? '固定家宽' : name === 'fast' ? '极速单跳' : '国内直连',
                    ]}
                  />
                  <Area type='monotone' dataKey='guard' stackId='1' stroke='#10b981' strokeWidth={2} dot={{ r: 3 }} fill='url(#areaGuard)' />
                  <Area type='monotone' dataKey='fast' stackId='1' stroke='#0ea5e9' strokeWidth={2} dot={{ r: 3 }} fill='url(#areaFast)' />
                  <Area type='monotone' dataKey='direct' stackId='1' stroke='#8b5cf6' strokeWidth={1.8} dot={{ r: 2.5 }} fill='url(#areaDirect)' />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          )}
        </section>

        {/* Guard Bandwidth Vampire & Fast Offload Radar */}
        <section id='heavyRadar' className={s.glassCard}>
          <div className={s.cardHead}>
            <div className={s.cardTitleWrap}>
              <span className={s.cardIcon} data-tone={heavyMode === 'guard' ? 'amber' : 'emerald'}>
                {heavyMode === 'guard' ? <Flame className='size-4' /> : <Zap className='size-4' />}
              </span>
              <div>
                <div className={s.cardTitle}>
                  {heavyMode === 'guard' ? '家宽大流量 Top 雷达' : '极速省流大户榜'}
                </div>
                <div className={s.cardSub}>
                  {heavyMode === 'guard'
                    ? '独立统计家宽轨道大流量 Top 域名，精准识别高占用进程'
                    : '以下大流量海外域名已由极速单跳承载，零占用固定住宅带宽'}
                </div>
              </div>
            </div>
            <div className='flex items-center gap-2'>
              <div className={s.segGroup}>
                <button
                  type='button'
                  className={s.segBtn}
                  data-active={heavyMode === 'guard'}
                  onClick={() => setHeavyMode('guard')}
                >
                  家宽大户
                </button>
                <button
                  type='button'
                  className={s.segBtn}
                  data-active={heavyMode === 'fast'}
                  onClick={() => setHeavyMode('fast')}
                >
                  极速省流
                </button>
              </div>
              <Link
                to='/routing'
                className='inline-flex items-center gap-0.5 text-xs font-semibold text-sky-500 hover:underline'
                title='前往路由策略配置分流规则'
              >
                路由规则
                <ArrowUpRight className='size-3.5' />
              </Link>
            </div>
          </div>

          {heavyItems.length === 0 ? (
            <div className={s.emptyState}>当前轨道暂无大流量域名记录</div>
          ) : (
            <div className={s.heavyList}>
              {heavyItems.map((it) => {
                const wPct = Math.max(4, Math.round((it.bytes / maxHeavyBytes) * 100))
                return (
                  <div key={`${it.track}-${it.host}`} className={s.heavyRow}>
                    <div className={s.heavyTop}>
                      <span className={s.heavyHost} title={it.host}>
                        {it.host}
                        {it.manualVerdict ? (
                          <span className={s.healedTag}>{verdictLabel(it.manualVerdict)}</span>
                        ) : it.autoCategory === 'ai' ? (
                          <span className={s.healedTag}>自动 · AI</span>
                        ) : it.autoCategory === 'risk_telemetry' ? (
                          <span className={s.devCatTag} data-cat='risk_telemetry'>自动 · 遥测</span>
                        ) : (
                          <span className={s.devCatTag} data-cat='dev_infra'>自动 · 非 AI</span>
                        )}
                        {it.claudeThirdParty ? <span className={s.tpTag}>第三方</span> : null}
                      </span>
                      <div className='flex items-center gap-1.5 shrink-0'>
                        {it.manualVerdict ? (
                          <button
                            type='button'
                            className={s.actionMiniBtn}
                            disabled={Boolean(dispatchingKey)}
                            onClick={() => void handleSetVerdict(it.host, 'auto')}
                          >
                            恢复自动
                          </button>
                        ) : (
                          <>
                            {it.autoCategory !== 'ai' && (
                              <button
                                type='button'
                                className={s.actionMiniBtn}
                                data-kind='guard'
                                disabled={Boolean(dispatchingKey)}
                                title='人工标定为 AI / 核心家宽业务，不再报非 AI 大流量提醒'
                                onClick={() => void handleSetVerdict(it.host, 'ai_guard')}
                              >
                                标 AI
                              </button>
                            )}
                            <button
                              type='button'
                              className={s.actionMiniBtn}
                              data-kind='exempt'
                              disabled={Boolean(dispatchingKey)}
                              title='人工标定为普通外网 / 可放行极速单跳'
                              onClick={() => void handleSetVerdict(it.host, 'fast_ok')}
                            >
                              放极速
                            </button>
                            <button
                              type='button'
                              className={s.actionMiniBtn}
                              disabled={Boolean(dispatchingKey)}
                              title='人工确认忽略该域名大流量提醒'
                              onClick={() => void handleSetVerdict(it.host, 'ignored')}
                            >
                              忽略
                            </button>
                          </>
                        )}
                        <span
                          className={s.heavyBytes}
                          style={{ color: heavyMode === 'guard' ? 'var(--sr-teal, #0d9488)' : 'var(--primary)' }}
                        >
                          {fmtBytes(it.bytes)}
                        </span>
                        <button
                          type='button'
                          className='text-muted-foreground hover:text-foreground cursor-pointer'
                          title='复制域名'
                          onClick={() => void handleCopyHost(it.host)}
                        >
                          <Copy className='size-3.5' />
                        </button>
                      </div>
                    </div>
                    <div className={s.heavyBarOuter}>
                      <div
                        className={s.heavyBarInner}
                        style={{
                          width: `${wPct}%`,
                          background:
                            heavyMode === 'guard'
                              ? 'linear-gradient(90deg, #10b981, #f59e0b)'
                              : 'linear-gradient(90deg, #0ea5e9, #38bdf8)',
                        }}
                      />
                    </div>
                    <div className={s.heavyMeta}>
                      <div className={s.procChips}>
                        {(it.processes || []).slice(0, 3).map((p) => (
                          <span key={p} className={s.procChip}>
                            {p}
                          </span>
                        ))}
                        {it.lastRule ? <span>· {it.lastRule}</span> : null}
                      </div>
                      <span>
                        ↑{fmtBytes(it.upload)} · ↓{fmtBytes(it.download)} · {fmtNum(it.hitCount)}次
                      </span>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </section>
      </div>

      {/* ==================== 4b. 24h x 7d Tactical Activity & Risk Heatmap ==================== */}
      {data?.heatmapMatrix && data.heatmapMatrix.days.length > 0 && (
        <section className={s.glassCard}>
          <div className={s.cardHead}>
            <div className={s.cardTitleWrap}>
              <span className={s.cardIcon} data-tone='emerald'>
                <Radar className='size-4' />
              </span>
              <div>
                <div className={s.cardTitle}>24 小时 × 7 天态势热力矩阵</div>
                <div className={s.cardSub}>
                  按小时透视全车队流量密度与偏离告警热点（琥珀描边格子代表该时段触发过网络锁偏离拦截）
                </div>
              </div>
            </div>
            <span className='rounded-full bg-primary/10 px-2.5 py-1 font-mono text-xs font-bold text-primary'>
              峰值时段 {data.heatmapMatrix.peakDay.slice(5)} {String(data.heatmapMatrix.peakHour).padStart(2, '0')}:00
            </span>
          </div>

          <div className={s.heatmapWrap}>
            <div className={s.heatmapHourRow}>
              <span className={s.heatmapDayLbl}>日期\时</span>
              {Array.from({ length: 24 }, (_, h) => (
                <span key={h} className={s.heatmapHourLbl}>
                  {h % 2 === 0 ? String(h).padStart(2, '0') : ''}
                </span>
              ))}
            </div>
            {data.heatmapMatrix.days.map((dayStr) => {
              const rowCells = data.heatmapMatrix!.cells.filter((c) => c.day === dayStr)
              return (
                <div key={dayStr} className={s.heatmapHourRow}>
                  <span className={s.heatmapDayLbl}>{dayStr.slice(5)}</span>
                  {rowCells.map((cell) => (
                    <div
                      key={`${cell.day}-${cell.hour}`}
                      className={s.heatmapCell}
                      data-alert={cell.intercepted > 0}
                      style={{ background: heatColor(cell, data.heatmapMatrix!.maxIntensity) }}
                      onMouseEnter={() => setHoveredHeatCell(cell)}
                      onMouseLeave={() => setHoveredHeatCell(null)}
                      title={`${cell.day} ${String(cell.hour).padStart(2, '0')}:00 · 请求 ${fmtNum(cell.hits)} · 流量 ${fmtBytes(cell.bytes)} · 偏离 ${cell.intercepted}`}
                    />
                  ))}
                </div>
              )
            })}
          </div>

          <div className={s.heatmapFooter}>
            <span>
              {hoveredHeatCell ? (
                <>
                  <b className='text-foreground'>
                    {hoveredHeatCell.day} {String(hoveredHeatCell.hour).padStart(2, '0')}:00–{String(hoveredHeatCell.hour).padStart(2, '0')}:59
                  </b>
                  {' · '}请求 {fmtNum(hoveredHeatCell.hits)} 次 · 流量 {fmtBytes(hoveredHeatCell.bytes)} · 安全事件 {hoveredHeatCell.events} 条
                  {hoveredHeatCell.intercepted > 0 ? (
                    <span className='ml-1.5 font-bold text-amber-600 dark:text-amber-400'>· 偏离拦截 {hoveredHeatCell.intercepted} 次</span>
                  ) : null}
                </>
              ) : (
                '悬停任意时段方块查看该小时请求量、吞吐流量与网络锁拦截明细'
              )}
            </span>
            <div className={s.heatmapLegend}>
              <span>低</span>
              <span className={s.heatmapSwatch} style={{ background: 'color-mix(in oklab, var(--muted) 72%, transparent)' }} />
              <span className={s.heatmapSwatch} style={{ background: 'color-mix(in oklab, var(--primary) 24%, transparent)' }} />
              <span className={s.heatmapSwatch} style={{ background: 'color-mix(in oklab, var(--primary) 48%, transparent)' }} />
              <span className={s.heatmapSwatch} style={{ background: 'color-mix(in oklab, var(--sr-teal, #0d9488) 68%, transparent)' }} />
              <span className={s.heatmapSwatch} style={{ background: 'var(--sr-teal, #0d9488)' }} />
              <span>高</span>
            </div>
          </div>
        </section>
      )}

      {/* ==================== 5. Multi-Device Checkup Matrix + IPPure Purity Timeline ==================== */}
      <section className={s.glassCard}>
        <div className={s.cardHead}>
          <div className={s.cardTitleWrap}>
            <span className={s.cardIcon} data-tone='violet'>
              <ShieldCheck className='size-4' />
            </span>
            <div>
              <div className={s.cardTitle}>全车队出口体检矩阵与 IP 纯净度时间轴</div>
              <div className={s.cardSub}>
                追踪 IPPure 风险分历史走势（越低越纯净），支持每台设备回溯切换历史体检快照与 10 大服务延迟
              </div>
            </div>
          </div>
          <span className='inline-flex items-center gap-1 text-xs font-semibold text-muted-foreground'>
            <History className='size-3.5' />
            已归档 {data?.checkupHistory?.length || 0} 份体检快照
          </span>
        </div>

        {purityTimeline.length > 0 && (
          <div className={s.purityTrendBox}>
            <ResponsiveContainer width='100%' height='100%'>
              <LineChart data={purityTimeline} margin={{ top: 8, right: 16, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray='3 3' stroke='var(--border)' opacity={0.4} />
                <XAxis dataKey='label' tick={{ fontSize: 10.5, fill: 'var(--muted-foreground)' }} />
                <YAxis domain={[0, 100]} tick={{ fontSize: 10.5, fill: 'var(--muted-foreground)' }} width={36} />
                <Tooltip
                  contentStyle={{
                    background: 'var(--card)',
                    border: '1px solid var(--border)',
                    borderRadius: 10,
                    fontSize: 12,
                  }}
                  formatter={(val: unknown, _name: string, item: { payload?: { device?: string; ip?: string; grade?: string } }) => [
                    `${val}/100 (${item?.payload?.grade || ''}) · ${item?.payload?.device || ''} · ${item?.payload?.ip || ''}`,
                    'IPPure 风险分',
                  ]}
                />
                <Line
                  type='monotone'
                  dataKey='score'
                  stroke='#10b981'
                  strokeWidth={2.2}
                  dot={{ r: 4.5, fill: '#10b981', strokeWidth: 2, stroke: 'var(--card)' }}
                  activeDot={{ r: 6 }}
                />
              </LineChart>
            </ResponsiveContainer>
          </div>
        )}

        {deviceCheckupGroups.length === 0 ? (
          <div className={s.emptyState}>
            暂无云端体检快照——在灵域桌面端「安全加固 → 出口体检」点一次「全面体检」，结果将自动持久化并上报至此。
          </div>
        ) : (
          <div className={s.fleetGrid}>
            {deviceCheckupGroups.map((snaps) => {
              const devId = snaps[0].deviceId
              const chosenId = selectedSnapByDev[devId]
              const chk = snaps.find((x) => x.id === chosenId) || snaps[0]
              const validScore = chk.ippureOK && chk.fraudScore >= 0
              const scoreClr = fraudScoreColor(chk.fraudScore, validScore)
              const isExp = expandedDev === devId
              const leaks = chk.report?.leaks || []
              const svcs = chk.report?.services || []
              return (
                <div key={devId} className={s.fleetCard}>
                  <div className={s.fleetHead}>
                    <div className={s.fleetDev}>
                      <div className={s.fleetName}>
                        <Laptop className='size-4 text-sky-500' />
                        <span>{chk.deviceLabel}</span>
                        <span className='rounded-md bg-muted px-1.5 py-0.5 text-[10px] font-semibold text-muted-foreground'>
                          @{chk.owner}
                        </span>
                      </div>
                      <div className={s.fleetMeta}>
                        {chk.os} · {chk.agentVersion} · {chk.splitMode === 'smart' ? '双轨智能分流' : '全局家宽'} ·{' '}
                        {fmtTime(chk.ts)}
                      </div>
                    </div>
                    <RadialRing
                      pct={validScore ? Math.max(8, 100 - chk.fraudScore) : 0}
                      color={scoreClr}
                      label={validScore ? `${chk.fraudScore}` : '—'}
                      unit={validScore ? '/100' : '未知'}
                    />
                  </div>

                  {snaps.length > 1 && (
                    <div className={s.snapRow}>
                      <span className='text-[10.5px] font-semibold text-muted-foreground'>历史快照：</span>
                      {snaps.slice(0, 5).map((sp, idx) => (
                        <button
                          key={sp.id}
                          type='button'
                          className={s.snapBtn}
                          data-active={sp.id === chk.id}
                          onClick={() =>
                            setSelectedSnapByDev((prev) => ({ ...prev, [devId]: sp.id }))
                          }
                        >
                          {idx === 0 ? '最新 ' : ''}
                          {fmtTime(sp.ts)}
                        </button>
                      ))}
                    </div>
                  )}

                  <div className='flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/40 px-3 py-2 text-xs'>
                    <span className='font-mono font-bold text-foreground'>{chk.exitIP || '—'}</span>
                    <span className='text-muted-foreground'>
                      {validScore ? chk.grade : 'IPPure 待重测'} · {chk.isResidential ? '原生住宅' : '非住宅'} · DNSBL{' '}
                      {chk.dnsblListed}/{chk.dnsblTotal}
                    </span>
                  </div>

                  {leaks.length > 0 && (
                    <div className={s.leakChipRow}>
                      {leaks.map((lk) => {
                        const st = lk.ok ? 'ok' : lk.status === 'unknown' ? 'warn' : 'bad'
                        return (
                          <span key={lk.id} className={s.leakChip} data-state={st} title={lk.detail}>
                            {lk.ok ? (
                              <CheckCircle2 className='size-3' />
                            ) : (
                              <AlertTriangle className='size-3' />
                            )}
                            {lk.label}
                          </span>
                        )
                      })}
                    </div>
                  )}

                  <div className='flex items-center justify-between text-xs'>
                    <span className='text-muted-foreground'>
                      AI 解锁 <b className='text-foreground'>{chk.aiOK}/{chk.aiTotal}</b> · 全部服务{' '}
                      <b className='text-foreground'>{chk.servicesOK}/{chk.servicesTotal}</b>
                    </span>
                    {svcs.length > 0 && (
                      <button
                        type='button'
                        className='font-semibold text-sky-500 hover:underline cursor-pointer'
                        onClick={() => setExpandedDev(isExp ? '' : devId)}
                      >
                        {isExp ? '收起服务实测' : `展开 ${svcs.length} 项服务延迟`}
                      </button>
                    )}
                  </div>

                  {isExp && svcs.length > 0 && (
                    <div className={s.svcStrip}>
                      {svcs.map((sv) => (
                        <div key={sv.id} className={s.svcMini} title={sv.note}>
                          <span className='flex items-center gap-1.5 font-medium'>
                            <span
                              className='size-1.5 rounded-full'
                              style={{
                                background:
                                  sv.status === 'ok'
                                    ? '#10b981'
                                    : sv.status === 'blocked'
                                      ? '#ef4444'
                                      : '#f59e0b',
                              }}
                            />
                            {sv.name}
                          </span>
                          <span className='font-mono text-[10.5px] text-muted-foreground'>
                            {sv.track === 'guard' ? '家宽' : '极速'} · {sv.latencyMs > 0 ? `${sv.latencyMs}ms` : '—'}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* ==================== 6. Full Interactive Drill-Down Workbench ==================== */}
      <section id='secExplorer' className={s.glassCard}>
        <div className={s.explorerToolbar}>
          <div className={s.segGroup}>
            <button
              type='button'
              className={s.segBtn}
              data-active={explorerTab === 'domains'}
              onClick={() => setExplorerTab('domains')}
            >
              <Globe className='mr-1 inline size-3.5' />
              域名明细 ({fmtNum(domainsTotal)})
            </button>
            <button
              type='button'
              className={s.segBtn}
              data-active={explorerTab === 'apps'}
              onClick={() => setExplorerTab('apps')}
            >
              <AppWindow className='mr-1 inline size-3.5' />
              应用画像 ({data?.topApps?.length || 0})
            </button>
            <button
              type='button'
              className={s.segBtn}
              data-active={explorerTab === 'events'}
              onClick={() => setExplorerTab('events')}
            >
              <Shield className='mr-1 inline size-3.5' />
              安全审计 ({data?.recentEvents?.length || 0})
            </button>
            {isAdmin && (
              <button
                type='button'
                className={s.segBtn}
                data-active={explorerTab === 'users'}
                onClick={() => setExplorerTab('users')}
              >
                <Users className='mr-1 inline size-3.5' />
                成员分布 ({data?.byUser?.length || 0})
              </button>
            )}
          </div>

          {explorerTab === 'domains' && (
            <div className='flex flex-wrap items-center gap-2'>
              <div className='relative w-56'>
                <Search className='pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground' />
                <Input
                  value={domainSearch}
                  onChange={(e) => {
                    setDomainSearch(e.target.value)
                    setDomainPage(1)
                  }}
                  placeholder='搜索域名、进程或规则…'
                  className='h-8 pl-8 text-xs'
                />
              </div>
              <div className={s.segGroup}>
                <button
                  type='button'
                  className={s.segBtn}
                  data-active={domainSort === 'bytes'}
                  onClick={() => {
                    setDomainSort('bytes')
                    setDomainPage(1)
                  }}
                >
                  按流量
                </button>
                <button
                  type='button'
                  className={s.segBtn}
                  data-active={domainSort === 'hits'}
                  onClick={() => {
                    setDomainSort('hits')
                    setDomainPage(1)
                  }}
                >
                  按次数
                </button>
              </div>
              <Button
                type='button'
                variant='outline'
                size='sm'
                className='h-8 text-xs'
                disabled={exportingCsv || domainsTotal === 0}
                onClick={() => void handleExportCsv()}
              >
                <Download className='size-3.5' />
                {exportingCsv ? '导出中…' : '导出 CSV'}
              </Button>
            </div>
          )}
        </div>

        {explorerTab === 'domains' && (
          <>
            <div className={s.filterRow}>
              {(
                [
                  ['all', '全部轨道'],
                  ['guard_all', '仅固定家宽'],
                  ['fast', '仅极速单跳'],
                  ['direct', '仅国内直连'],
                  ['claude', 'Claude 强锁'],
                  ['tp', '隐蔽第三方域名'],
                  ['intercepted', '仅偏离拦截'],
                ] as const
              ).map(([k, lbl]) => (
                <button
                  key={k}
                  type='button'
                  className={s.chipBtn}
                  data-active={domainTrack === k}
                  onClick={() => {
                    setDomainTrack(k)
                    setDomainPage(1)
                    if (k !== 'all') setSelectedAiGroup('')
                  }}
                >
                  {lbl}
                </button>
              ))}
              {selectedAiGroup && (
                <button
                  type='button'
                  className={s.chipBtn}
                  data-active='true'
                  onClick={() => setSelectedAiGroup('')}
                >
                  AI 生态：{AI_LABELS[selectedAiGroup] || selectedAiGroup} ×
                </button>
              )}
            </div>

            {domainsLoading ? (
              <div className={s.emptyState}>正在加载实时安全遥测数据…</div>
            ) : filteredDomains.length === 0 ? (
              <div className={s.emptyState}>没有匹配的域名记录</div>
            ) : (
              <>
              <div className={s.tableWrap}>
                <table className={s.table}>
                  <thead>
                    <tr>
                      <th>域名与安全标记</th>
                      <th>命中轨道</th>
                      <th>触发应用 / 规则</th>
                      <th className='text-right'>请求数</th>
                      <th className='text-right'>流量（↑ / ↓）</th>
                      <th className='text-right'>最近活跃</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredDomains.map((d) => (
                      <tr key={`${d.track}-${d.host}`}>
                        <td>
                          <span className='font-mono font-semibold text-foreground'>{d.host}</span>
                          {d.claudeProtected && (
                            <span className={s.claudeTag}>
                              <Lock className='size-2.5' />
                              Claude 强锁
                            </span>
                          )}
                          {d.claudeThirdParty && <span className={s.tpTag}>第三方遥测</span>}
                          {d.claudeIntercepted > 0 && (
                            <span className={s.interceptTag}>偏离 {d.claudeIntercepted}次</span>
                          )}
                        </td>
                        <td>
                          <span className={s.trackTag} data-track={d.track}>
                            {trackLabel(d.track)}
                          </span>
                        </td>
                        <td>
                          <div className={s.procChips}>
                            {(d.processes || []).slice(0, 3).map((p) => (
                              <span key={p} className={s.procChip}>
                                {p}
                              </span>
                            ))}
                            {d.lastRule && (
                              <span className='text-[11px] text-muted-foreground'>{d.lastRule}</span>
                            )}
                          </div>
                        </td>
                        <td className='text-right font-mono font-bold'>{fmtNum(d.hitCount)}</td>
                        <td className='text-right font-mono text-[11.5px]'>
                          <span className='font-semibold text-foreground'>
                            {fmtBytes(d.upload + d.download)}
                          </span>
                          <span className='ml-1.5 text-muted-foreground'>
                            ↑{fmtBytes(d.upload)} / ↓{fmtBytes(d.download)}
                          </span>
                        </td>
                        <td className='text-right font-mono text-[11px] text-muted-foreground'>
                          {fmtTime(d.lastSeen)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className={s.pagerRow}>
                <span>
                  共 <b>{fmtNum(domainsTotal)}</b> 条域名记录 · 第 <b>{domainPage}</b> / {domainsTotalPages} 页
                  {domainsFetching ? '（刷新中…）' : ''}
                </span>
                <div className={s.pagerBtns}>
                  <Button
                    type='button'
                    variant='outline'
                    size='sm'
                    className='h-7 px-2.5 text-xs'
                    disabled={domainPage <= 1 || domainsFetching}
                    onClick={() => setDomainPage((p) => Math.max(1, p - 1))}
                  >
                    <ChevronLeft className='size-3.5' />
                    上一页
                  </Button>
                  <Button
                    type='button'
                    variant='outline'
                    size='sm'
                    className='h-7 px-2.5 text-xs'
                    disabled={domainPage >= domainsTotalPages || domainsFetching}
                    onClick={() => setDomainPage((p) => Math.min(domainsTotalPages, p + 1))}
                  >
                    下一页
                    <ChevronRight className='size-3.5' />
                  </Button>
                </div>
              </div>
              </>
            )}
          </>
        )}

        {explorerTab === 'apps' && (
          <div className={s.tableWrap}>
            {(data?.topApps?.length || 0) === 0 ? (
              <div className={s.emptyState}>当前范围内暂无应用画像记录</div>
            ) : (
              <table className={s.table}>
                <thead>
                  <tr>
                    <th>应用 / 进程</th>
                    <th>策略</th>
                    <th style={{ minWidth: 180 }}>四轨命中分布</th>
                    <th className='text-right'>域名数</th>
                    <th className='text-right'>总流量</th>
                    <th className='text-right'>最近活跃</th>
                  </tr>
                </thead>
                <tbody>
                  {(data?.topApps || []).map((a) => {
                    const tot = Math.max(1, a.guardHits + a.fastHits + a.directHits + a.rejectHits)
                    return (
                      <tr key={a.processKey}>
                        <td>
                          <div className='font-semibold text-foreground'>
                            {a.processName}
                            {a.claudeProtected && <span className={s.claudeTag}>Claude</span>}
                            {a.claudeIntercepted > 0 && (
                              <span className={s.interceptTag}>偏离 {a.claudeIntercepted}</span>
                            )}
                          </div>
                          {a.processPath && (
                            <div className='max-w-[320px] truncate font-mono text-[10.5px] text-muted-foreground'>
                              {a.processPath}
                            </div>
                          )}
                        </td>
                        <td>
                          <span className={s.trackTag} data-track={a.policy === 'guard' ? 'guard' : a.policy || 'direct'}>
                            {a.policy === 'guard'
                              ? '必走家宽'
                              : a.policy === 'fast'
                                ? '极速单跳'
                                : a.policy === 'direct'
                                  ? '直连'
                                  : '默认分流'}
                          </span>
                        </td>
                        <td>
                          <div className={s.barTrack}>
                            <div className={s.barSegGuard} style={{ width: `${(a.guardHits / tot) * 100}%` }} />
                            <div className={s.barSegFast} style={{ width: `${(a.fastHits / tot) * 100}%` }} />
                            <div className={s.barSegDirect} style={{ width: `${(a.directHits / tot) * 100}%` }} />
                            <div className={s.barSegReject} style={{ width: `${(a.rejectHits / tot) * 100}%` }} />
                          </div>
                          <div className='mt-1 font-mono text-[10.5px] text-muted-foreground'>
                            家宽 {a.guardHits} · 极速 {a.fastHits} · 直连 {a.directHits}
                          </div>
                        </td>
                        <td className='text-right font-mono'>{a.domainCount}</td>
                        <td className='text-right font-mono font-semibold'>
                          {fmtBytes(a.upload + a.download)}
                        </td>
                        <td className='text-right font-mono text-[11px] text-muted-foreground'>
                          {fmtTime(a.lastSeen)}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            )}
          </div>
        )}

        {explorerTab === 'events' && (
          <div className={s.timeline}>
            {(data?.recentEvents || []).length === 0 ? (
              <div className={s.emptyState}>当前范围内暂无安全审计事件</div>
            ) : (
              (data?.recentEvents || []).map((ev, idx) => (
                <div key={`${ev.time}-${idx}`} className={s.evItem}>
                  <span className={s.evDot} data-level={ev.level} />
                  <div className={s.evBody}>
                    <div className={s.evHead}>
                      <span className={s.evTitle}>
                        {ev.title}
                        <span className='ml-2 rounded bg-muted px-1.5 py-0.5 text-[10px] font-semibold text-muted-foreground'>
                          {ev.deviceLabel} · @{ev.owner}
                        </span>
                      </span>
                      <span className={s.evTime}>{fmtTime(ev.time)}</span>
                    </div>
                    {ev.detail && <div className={s.evDetail}>{ev.detail}</div>}
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {explorerTab === 'users' && isAdmin && (
          <div className={s.userCardsGrid}>
            {(data?.byUser || []).map((u) => {
              const tot = Math.max(1, u.totalHits)
              return (
                <button
                  key={u.owner}
                  type='button'
                  className={s.userCard}
                  data-active={selectedOwner === u.owner}
                  onClick={() => {
                    setSelectedOwner(selectedOwner === u.owner ? '' : u.owner)
                    setSelectedFid('')
                    setSelectedDevice('')
                  }}
                >
                  <div className='flex items-center justify-between'>
                    <span className='text-sm font-bold text-foreground'>@{u.owner}</span>
                    <span className='rounded-full bg-muted px-2 py-0.5 text-[11px] font-semibold text-muted-foreground'>
                      {u.deviceCount} 台设备 · {u.subCount} 订阅
                    </span>
                  </div>
                  <div className='flex items-baseline justify-between font-mono'>
                    <span className='text-base font-extrabold text-foreground'>
                      {fmtBytes(u.upload + u.download)}
                    </span>
                    <span className='text-xs text-muted-foreground'>{fmtNum(u.totalHits)} 次</span>
                  </div>
                  <div className={s.barTrack}>
                    <div className={s.barSegGuard} style={{ width: `${(u.guardHits / tot) * 100}%` }} />
                    <div className={s.barSegFast} style={{ width: `${(u.fastHits / tot) * 100}%` }} />
                  </div>
                  <div className='flex justify-between text-[11px] text-muted-foreground'>
                    <span>家宽 {fmtNum(u.guardHits)} · 极速 {fmtNum(u.fastHits)}</span>
                    {u.claudeIntercepted > 0 ? (
                      <span className='font-semibold text-amber-500'>偏离 {u.claudeIntercepted}</span>
                    ) : (
                      <span>Claude {fmtNum(u.claudeHits)}</span>
                    )}
                  </div>
                </button>
              )
            })}
          </div>
        )}
      </section>

      {/* ==================== 7. Full-Network Live NOC Command Screen (TV Mode) ==================== */}
      {tvMode && (
        <SecurityCommandScreen
          onClose={exitTvMode}
          isAdmin={isAdmin}
          username={profile?.username || ''}
          guardBytes={guardBytes}
          fastBytes={fastBytes}
          directBytes={directBytes}
          guardHits={guardHits}
          fastHits={fastTk.hits}
          directHits={directTk.hits}
          offloadPct={offloadPct}
          fraudScore={fraudScore}
          fraudColor={fraudColor}
          latestExitIP={latestChk?.exitIP || ''}
          latestGrade={latestChk?.grade || ''}
          latestDnsblText={
            latestValidIPPure && latestChk
              ? `DNSBL ${latestChk.dnsblListed}/${latestChk.dnsblTotal}`
              : '待核验'
          }
          aiGuardPct={aiGuardPct}
          aiTotalHits={aiTotalHits}
          deviationHighRisk={deviationBreakdown.highRisk}
          deviationTotal={deviationBreakdown.total}
          aiList={aiList}
          heavyGuardDomains={data?.heavyGuardDomains || []}
          heavyFastDomains={data?.heavyFastDomains || []}
          alerts={data?.alerts || []}
          recentEvents={data?.recentEvents || []}
        />
      )}
    </div>
  )
}
