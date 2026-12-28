import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { createFileRoute, redirect } from '@tanstack/react-router'
import {
  Activity,
  AlertTriangle,
  AppWindow,
  CheckCircle2,
  Copy,
  Cpu,
  Flame,
  Globe,
  Layers,
  Laptop,
  Lock,
  RefreshCw,
  Search,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Users,
  Zap,
} from 'lucide-react'
import {
  Area,
  AreaChart,
  CartesianGrid,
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
  guardCoveragePct: number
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
  claudeHits: number
  claudeIntercepted: number
  upload: number
  download: number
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
  level: 'warn' | 'critical' | string
  title: string
  detail: string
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
    tracks: Record<string, TrackStats>
  }
  byUser: UserRow[]
  byDevice: DeviceRow[]
  topDomains: DomainItem[]
  topHeavyDomains?: HeavyDomainItem[]
  aiEcosystem?: AIEcosystemItem[]
  topApps: AppItem[]
  checkupHistory: CheckupSnap[]
  recentEvents: SecurityEvent[]
  dailyTrend: DailyTrendItem[]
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

function SecurityIntelligencePage() {
  const { auth } = useAuthStore()
  const [dateMode, setDateMode] = useState<'1' | '7' | '30' | 'custom'>('7')
  const [startDate, setStartDate] = useState('')
  const [endDate, setEndDate] = useState('')
  const [selectedOwner, setSelectedOwner] = useState('')
  const [selectedDevice, setSelectedDevice] = useState('')

  const [trendMetric, setTrendMetric] = useState<'bytes' | 'hits'>('bytes')
  const [heavyMode, setHeavyMode] = useState<'guard' | 'fast'>('guard')
  const [explorerTab, setExplorerTab] = useState<'domains' | 'apps' | 'events' | 'users'>('domains')
  const [domainSearch, setDomainSearch] = useState('')
  const [domainTrack, setDomainTrack] = useState<'all' | 'guard_all' | 'fast' | 'direct' | 'claude' | 'tp'>('all')
  const [domainSort, setDomainSort] = useState<'bytes' | 'hits'>('bytes')
  const [hoveredTrack, setHoveredTrack] = useState<string>('')
  const [expandedDev, setExpandedDev] = useState<string>('')

  const { data: profile } = useQuery({
    queryKey: ['profile'],
    queryFn: profileQueryFn,
    enabled: Boolean(auth.accessToken),
    staleTime: 60_000,
  })
  const isAdmin = Boolean(profile?.is_admin)

  const queryPayload = useMemo(() => {
    const req: Record<string, unknown> = {
      action: 'securityAnalytics',
      sortBy: domainSort,
    }
    if (dateMode === 'custom' && startDate && endDate) {
      req.startDate = startDate
      req.endDate = endDate
    } else {
      req.days = dateMode === 'custom' ? 7 : Number(dateMode)
    }
    if (isAdmin && selectedOwner) req.owner = selectedOwner
    if (selectedDevice) req.deviceId = selectedDevice
    return req
  }, [dateMode, startDate, endDate, isAdmin, selectedOwner, selectedDevice, domainSort])

  const { data, isLoading, isFetching, refetch } = useQuery<SecurityAnalyticsResp>({
    queryKey: ['sr-security-analytics', queryPayload],
    queryFn: async () => {
      const resp = await api.post('/api/smartrealm/overview', queryPayload, { timeout: 15000 })
      return resp.data as SecurityAnalyticsResp
    },
    enabled: Boolean(auth.accessToken),
    refetchInterval: 60_000,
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
  const fastBytes = fastTk.upload + fastTk.download
  const directBytes = directTk.upload + directTk.download
  const rejectBytes = rejectTk.upload + rejectTk.download
  const overseasBytes = guardBytes + fastBytes
  const offloadPct = overseasBytes > 0 ? Math.round((fastBytes / overseasBytes) * 100) : 0

  // Latest checkup across active scope for IPPure hero gauge
  const latestChk = data?.checkupHistory?.[0] || data?.byDevice?.find((d) => d.latestCheckup)?.latestCheckup || null
  const fraudScore = latestChk?.fraudScore ?? 0
  const fraudColor =
    fraudScore <= 15 ? '#10b981' : fraudScore <= 25 ? '#14b8a6' : fraudScore <= 50 ? '#0ea5e9' : fraudScore <= 75 ? '#f59e0b' : '#ef4444'

  // AI ecosystem totals
  const aiList = data?.aiEcosystem || []
  const aiTotalHits = aiList.reduce((acc, x) => acc + x.hits, 0)
  const aiGuardHits = aiList.reduce((acc, x) => acc + x.guardHits, 0)
  const aiGuardPct = aiTotalHits > 0 ? Math.round((aiGuardHits / aiTotalHits) * 1000) / 10 : 100

  // Heavy bandwidth leaderboard (Guard Vampires vs Fast Offload Heroes)
  const heavyItems = useMemo(() => {
    const raw = data?.topHeavyDomains || []
    return raw
      .filter((x) =>
        heavyMode === 'guard'
          ? x.track === 'guard_ssfp' || x.track === 'guard'
          : x.track === 'fast',
      )
      .slice(0, 10)
  }, [data?.topHeavyDomains, heavyMode])
  const maxHeavyBytes = heavyItems[0]?.bytes || 1

  // Chart data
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

  // Filtered domain explorer
  const filteredDomains = useMemo(() => {
    const q = domainSearch.trim().toLowerCase()
    return (data?.topDomains || []).filter((d) => {
      if (domainTrack === 'guard_all' && d.track !== 'guard_ssfp' && d.track !== 'guard') return false
      if (domainTrack === 'fast' && d.track !== 'fast') return false
      if (domainTrack === 'direct' && d.track !== 'direct') return false
      if (domainTrack === 'claude' && !d.claudeProtected) return false
      if (domainTrack === 'tp' && !d.claudeThirdParty) return false
      if (q) {
        const procs = (d.processes || []).join(' ').toLowerCase()
        if (!d.host.toLowerCase().includes(q) && !procs.includes(q) && !d.lastRule.toLowerCase().includes(q)) {
          return false
        }
      }
      return true
    })
  }, [data?.topDomains, domainSearch, domainTrack])

  // Proportional SVG stream widths (between 2.5 and 14)
  const totalBytesAll = Math.max(1, guardBytes + fastBytes + directBytes + rejectBytes)
  const sw = (b: number) => Math.max(2.5, Math.min(14, 2.5 + (b / totalBytesAll) * 14))

  const jumpToDomainFilter = (tk: typeof domainTrack, search = '') => {
    setExplorerTab('domains')
    setDomainTrack(tk)
    if (search) setDomainSearch(search)
    document.getElementById('secExplorer')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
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
                {' · '}
                <b>
                  {selectedDevice
                    ? data?.byDevice?.find((d) => d.deviceId === selectedDevice)?.deviceLabel || selectedDevice.slice(0, 8)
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
                  onClick={() => setDateMode(val)}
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
                  value={startDate}
                  onChange={(e) => setStartDate(e.target.value)}
                />
                <span className='text-xs text-muted-foreground'>至</span>
                <input
                  type='date'
                  className={s.dateInput}
                  value={endDate}
                  onChange={(e) => setEndDate(e.target.value)}
                />
              </>
            )}

            {isAdmin && (data?.byUser?.length || 0) > 0 && (
              <select
                className={s.selectPill}
                value={selectedOwner}
                onChange={(e) => {
                  setSelectedOwner(e.target.value)
                  setSelectedDevice('')
                }}
              >
                <option value=''>全部成员 ({data?.byUser?.length})</option>
                {(data?.byUser || []).map((u) => (
                  <option key={u.owner} value={u.owner}>
                    @{u.owner} ({u.deviceCount} 台)
                  </option>
                ))}
              </select>
            )}

            {(data?.byDevice?.length || 0) > 0 && (
              <select
                className={s.selectPill}
                value={selectedDevice}
                onChange={(e) => setSelectedDevice(e.target.value)}
              >
                <option value=''>全部设备 ({data?.byDevice?.length})</option>
                {(data?.byDevice || []).map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.deviceLabel} (@{d.owner})
                  </option>
                ))}
              </select>
            )}

            <Button
              type='button'
              variant='outline'
              size='sm'
              className='h-[33px] rounded-[10px]'
              onClick={() => void refetch()}
              disabled={isFetching}
            >
              <RefreshCw className={`size-3.5 ${isFetching ? 'animate-spin' : ''}`} />
              刷新
            </Button>
          </div>
        </div>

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
                    onClick={() => jumpToDomainFilter('claude')}
                  >
                    定位偏离域名
                  </Button>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* ==================== 2. Animated Dual-Track Flow + 4 KPI Orbs ==================== */}
      <div className={s.cockpitRow}>
        {/* Animated SVG Flow Canvas */}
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
            <svg className={s.flowSvg} viewBox='0 0 760 236' preserveAspectRatio='xMidYMid meet'>
              <defs>
                <linearGradient id='gGuard' x1='0' y1='0' x2='1' y2='0'>
                  <stop offset='0%' stopColor='#10b981' stopOpacity='0.85' />
                  <stop offset='100%' stopColor='#14b8a6' stopOpacity='0.95' />
                </linearGradient>
                <linearGradient id='gFast' x1='0' y1='0' x2='1' y2='0'>
                  <stop offset='0%' stopColor='#0ea5e9' stopOpacity='0.85' />
                  <stop offset='100%' stopColor='#38bdf8' stopOpacity='0.95' />
                </linearGradient>
                <linearGradient id='gDirect' x1='0' y1='0' x2='1' y2='0'>
                  <stop offset='0%' stopColor='#8b5cf6' stopOpacity='0.65' />
                  <stop offset='100%' stopColor='#94a3b8' stopOpacity='0.75' />
                </linearGradient>
                <linearGradient id='gReject' x1='0' y1='0' x2='1' y2='0'>
                  <stop offset='0%' stopColor='#ef4444' stopOpacity='0.75' />
                  <stop offset='100%' stopColor='#f97316' stopOpacity='0.85' />
                </linearGradient>
              </defs>

              {/* Input trunk: Devices -> Smart Split Core */}
              <path
                d='M 152 118 C 210 118, 224 118, 276 118'
                className={s.flowStream}
                stroke='url(#gFast)'
                strokeOpacity='0.28'
                strokeWidth='10'
              />
              <path
                d='M 152 118 C 210 118, 224 118, 276 118'
                className={s.flowParticleFast}
                stroke='#38bdf8'
                strokeWidth='3'
              />

              {/* Stream 1: Guard SSFP (Top) */}
              <path
                d='M 426 108 C 488 108, 492 38, 560 38'
                className={s.flowStream}
                stroke='url(#gGuard)'
                strokeOpacity={hoveredTrack && hoveredTrack !== 'guard' ? 0.16 : 0.34}
                strokeWidth={sw(guardBytes)}
              />
              <path
                d='M 426 108 C 488 108, 492 38, 560 38'
                className={s.flowParticle}
                stroke='#10b981'
                strokeOpacity={hoveredTrack && hoveredTrack !== 'guard' ? 0.25 : 1}
                strokeWidth='2.8'
              />

              {/* Stream 2: Fast Single-Hop */}
              <path
                d='M 426 116 C 488 116, 498 92, 560 92'
                className={s.flowStream}
                stroke='url(#gFast)'
                strokeOpacity={hoveredTrack && hoveredTrack !== 'fast' ? 0.16 : 0.34}
                strokeWidth={sw(fastBytes)}
              />
              <path
                d='M 426 116 C 488 116, 498 92, 560 92'
                className={s.flowParticleFast}
                stroke='#0ea5e9'
                strokeOpacity={hoveredTrack && hoveredTrack !== 'fast' ? 0.25 : 1}
                strokeWidth='2.8'
              />

              {/* Stream 3: Domestic Direct */}
              <path
                d='M 426 124 C 488 124, 498 148, 560 148'
                className={s.flowStream}
                stroke='url(#gDirect)'
                strokeOpacity={hoveredTrack && hoveredTrack !== 'direct' ? 0.16 : 0.32}
                strokeWidth={sw(directBytes)}
              />
              <path
                d='M 426 124 C 488 124, 498 148, 560 148'
                className={s.flowParticleSlow}
                stroke='#8b5cf6'
                strokeOpacity={hoveredTrack && hoveredTrack !== 'direct' ? 0.25 : 0.9}
                strokeWidth='2.4'
              />

              {/* Stream 4: Reject / Block */}
              <path
                d='M 426 130 C 488 130, 492 200, 560 200'
                className={s.flowStream}
                stroke='url(#gReject)'
                strokeOpacity={rejectTk.hits > 0 ? 0.38 : 0.14}
                strokeWidth={rejectTk.hits > 0 ? 4.5 : 2}
              />

              {/* Left Node: Fleet Devices */}
              <g>
                <rect
                  x='12'
                  y='76'
                  width='140'
                  height='84'
                  rx='14'
                  fill='var(--card)'
                  stroke='var(--border)'
                  strokeWidth='1.2'
                />
                <text x='82' y='105' textAnchor='middle' fill='var(--muted-foreground)' fontSize='11' fontWeight='600'>
                  在线遥测终端
                </text>
                <text x='82' y='128' textAnchor='middle' fill='var(--foreground)' fontSize='17' fontWeight='800'>
                  {summary?.deviceCount || 0} 台设备
                </text>
                <text x='82' y='146' textAnchor='middle' fill='#0ea5e9' fontSize='11' fontWeight='700'>
                  {fmtNum(summary?.totalHits)} 次请求
                </text>
              </g>

              {/* Center Node: Smart Split Core */}
              <g>
                <rect
                  x='276'
                  y='74'
                  width='150'
                  height='88'
                  rx='16'
                  fill='var(--card)'
                  stroke='#0ea5e9'
                  strokeOpacity='0.55'
                  strokeWidth='1.6'
                />
                <text x='351' y='103' textAnchor='middle' fill='#0ea5e9' fontSize='11' fontWeight='700'>
                  CLOUDREALM CORE
                </text>
                <text x='351' y='125' textAnchor='middle' fill='var(--foreground)' fontSize='15' fontWeight='800'>
                  双轨智能分流
                </text>
                <text x='351' y='145' textAnchor='middle' fill='var(--muted-foreground)' fontSize='10.5' fontWeight='600'>
                  SSFP 抗指纹 · 进程锁
                </text>
              </g>

              {/* Right Nodes */}
              {[
                {
                  y: 16,
                  color: '#10b981',
                  title: '固定家宽 · 抗指纹',
                  val: `${fmtBytes(guardBytes)} · ${fmtNum(guardHits)}次`,
                  key: 'guard',
                },
                {
                  y: 70,
                  color: '#0ea5e9',
                  title: '极速单跳 SR-FAST',
                  val: `${fmtBytes(fastBytes)} · ${fmtNum(fastTk.hits)}次`,
                  key: 'fast',
                },
                {
                  y: 126,
                  color: '#8b5cf6',
                  title: '国内直连 DIRECT',
                  val: `${fmtBytes(directBytes)} · ${fmtNum(directTk.hits)}次`,
                  key: 'direct',
                },
                {
                  y: 178,
                  color: '#ef4444',
                  title: '安全阻断 REJECT',
                  val: `${fmtNum(rejectTk.hits)}次拦截`,
                  key: 'reject',
                },
              ].map((nd) => (
                <g
                  key={nd.key}
                  style={{ cursor: 'pointer' }}
                  onMouseEnter={() => setHoveredTrack(nd.key)}
                  onMouseLeave={() => setHoveredTrack('')}
                  onClick={() =>
                    jumpToDomainFilter(
                      nd.key === 'guard'
                        ? 'guard_all'
                        : nd.key === 'fast'
                          ? 'fast'
                          : nd.key === 'direct'
                            ? 'direct'
                            : 'all',
                    )
                  }
                >
                  <rect
                    x='560'
                    y={nd.y}
                    width='188'
                    height='44'
                    rx='11'
                    fill='var(--card)'
                    stroke={nd.color}
                    strokeOpacity={hoveredTrack === nd.key ? 0.9 : 0.35}
                    strokeWidth={hoveredTrack === nd.key ? 1.8 : 1.1}
                  />
                  <circle cx='576' cy={nd.y + 15} r='4' fill={nd.color} />
                  <text x='586' y={nd.y + 19} fill='var(--foreground)' fontSize='11.5' fontWeight='700'>
                    {nd.title}
                  </text>
                  <text x='574' y={nd.y + 35} fill='var(--muted-foreground)' fontSize='10.5' fontWeight='600'>
                    {nd.val}
                  </text>
                </g>
              ))}
            </svg>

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
                  {guardSsfp.uniqueHosts + guardStd.uniqueHosts} 域名 · {fmtNum(guardHits)} 次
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
              pct={latestChk ? Math.max(8, 100 - fraudScore) : 0}
              color={fraudColor}
              label={latestChk ? `${fraudScore}` : '—'}
              unit='/100分'
            />
            <div className={s.kpiInfo}>
              <span className={s.kpiLabel}>出口 IPPure 纯净度</span>
              <span className={s.kpiValue}>
                {latestChk ? `${latestChk.grade || '已检测'}` : '待体检'}
              </span>
              <span className={s.kpiSub}>
                {latestChk
                  ? `${latestChk.exitIP} · ${latestChk.isResidential ? '原生住宅' : '非住宅'} · DNSBL ${latestChk.dnsblListed}/${latestChk.dnsblTotal}`
                  : '在桌面端运行一次出口体检即自动归档'}
              </span>
            </div>
          </div>

          <div className={s.kpiOrbCard} data-glow='emerald'>
            <RadialRing pct={aiGuardPct} color='#10b981' label={`${Math.round(aiGuardPct)}%`} unit='家宽率' />
            <div className={s.kpiInfo}>
              <span className={s.kpiLabel}>AI 全生态家宽锁死率</span>
              <span className={s.kpiValue}>{fmtNum(aiTotalHits)} 次</span>
              <span className={s.kpiSub}>
                覆盖 Claude / ChatGPT / Gemini / Cursor / Copilot，家宽命中 {fmtNum(aiGuardHits)} 次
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
                逐平台核验主流 AI 服务的原生住宅出口锁死率、流量规模与第三方隐蔽请求（点击卡片直达对应域名明细）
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
            const perfect = !idle && ai.guardCoveragePct >= 99.5 && ai.intercepted === 0
            const searchKey =
              ai.id === 'claude'
                ? 'anthropic'
                : ai.id === 'openai'
                  ? 'chatgpt'
                  : ai.id === 'gemini'
                    ? 'google'
                    : ai.id === 'cursor'
                      ? 'cursor'
                      : ai.id === 'copilot'
                        ? 'copilot'
                        : ''
            return (
              <button
                key={ai.id}
                type='button'
                className={s.aiCard}
                data-idle={idle}
                onClick={() =>
                  ai.id === 'claude'
                    ? jumpToDomainFilter('claude')
                    : jumpToDomainFilter('all', searchKey)
                }
              >
                <div className={s.aiHead}>
                  <span className={s.aiName}>
                    <Cpu className='size-3.5 text-emerald-500' />
                    {ai.name}
                  </span>
                  <span
                    className={s.aiBadge}
                    data-tone={idle ? 'idle' : perfect ? 'ok' : 'warn'}
                  >
                    {idle
                      ? '暂无请求'
                      : perfect
                        ? '100% 家宽锁死'
                        : `家宽 ${ai.guardCoveragePct}%`}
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

      {/* ==================== 4. Trend Chart + Bandwidth Vampire Radar ==================== */}
      <div className={s.twoCol}>
        {/* Recharts Stacked Area Chart */}
        <section className={s.glassCard}>
          <div className={s.cardHead}>
            <div className={s.cardTitleWrap}>
              <span className={s.cardIcon}>
                <Activity className='size-4' />
              </span>
              <div>
                <div className={s.cardTitle}>双轨流量与请求趋势</div>
                <div className={s.cardSub}>按日对比固定家宽、极速单跳与国内直连变化</div>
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
                  <Area
                    type='monotone'
                    dataKey='guard'
                    stackId='1'
                    stroke='#10b981'
                    strokeWidth={2}
                    fill='url(#areaGuard)'
                  />
                  <Area
                    type='monotone'
                    dataKey='fast'
                    stackId='1'
                    stroke='#0ea5e9'
                    strokeWidth={2}
                    fill='url(#areaFast)'
                  />
                  <Area
                    type='monotone'
                    dataKey='direct'
                    stackId='1'
                    stroke='#8b5cf6'
                    strokeWidth={1.8}
                    fill='url(#areaDirect)'
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          )}
        </section>

        {/* Guard Bandwidth Vampire & Fast Offload Radar */}
        <section className={s.glassCard}>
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
                    ? '精准定位占用固定家宽带宽的域名与进程，便于甄别是否需放行至极速单跳'
                    : '以下大流量海外域名已由极速单跳承载，零占用固定住宅带宽'}
                </div>
              </div>
            </div>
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
                        {it.claudeThirdParty ? <span className={s.tpTag}>第三方</span> : null}
                      </span>
                      <div className='flex items-center gap-2 shrink-0'>
                        <span
                          className={s.heavyBytes}
                          style={{ color: heavyMode === 'guard' ? '#10b981' : '#0ea5e9' }}
                        >
                          {fmtBytes(it.bytes)}
                        </span>
                        <button
                          type='button'
                          className='text-muted-foreground hover:text-foreground cursor-pointer'
                          title='复制域名'
                          onClick={() => {
                            void navigator.clipboard.writeText(it.host)
                            toast.success(`已复制 ${it.host}`)
                          }}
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

      {/* ==================== 5. Multi-Device Checkup & Purity Matrix ==================== */}
      <section className={s.glassCard}>
        <div className={s.cardHead}>
          <div className={s.cardTitleWrap}>
            <span className={s.cardIcon} data-tone='violet'>
              <ShieldCheck className='size-4' />
            </span>
            <div>
              <div className={s.cardTitle}>全车队出口体检矩阵与 IP 纯净度档案</div>
              <div className={s.cardSub}>
                横向对比每台设备的固定出口、IPPure 风险分、DNSBL 黑名单、六重防泄漏及 10 大 AI/流媒体实测解锁延迟
              </div>
            </div>
          </div>
          <span className='text-xs font-semibold text-muted-foreground'>
            已归档 {data?.checkupHistory?.length || 0} 份体检快照
          </span>
        </div>

        {(data?.checkupHistory?.length || 0) === 0 ? (
          <div className={s.emptyState}>
            暂无云端体检快照——在灵域桌面端「安全加固 → 出口体检」点一次「全面体检」，结果将自动持久化并上报至此。
          </div>
        ) : (
          <div className={s.fleetGrid}>
            {Array.from(
              new Map((data?.checkupHistory || []).map((c) => [c.deviceId, c])).values(),
            ).map((chk) => {
              const scoreClr =
                chk.fraudScore <= 15
                  ? '#10b981'
                  : chk.fraudScore <= 25
                    ? '#14b8a6'
                    : chk.fraudScore <= 50
                      ? '#0ea5e9'
                      : chk.fraudScore <= 75
                        ? '#f59e0b'
                        : '#ef4444'
              const isExp = expandedDev === chk.deviceId
              const leaks = chk.report?.leaks || []
              const svcs = chk.report?.services || []
              return (
                <div key={chk.deviceId} className={s.fleetCard}>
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
                      pct={Math.max(8, 100 - chk.fraudScore)}
                      color={scoreClr}
                      label={`${chk.fraudScore}`}
                      unit='/100'
                    />
                  </div>

                  <div className='flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/40 px-3 py-2 text-xs'>
                    <span className='font-mono font-bold text-foreground'>{chk.exitIP || '—'}</span>
                    <span className='text-muted-foreground'>
                      {chk.grade} · {chk.isResidential ? '原生住宅' : '非住宅'} · DNSBL {chk.dnsblListed}/{chk.dnsblTotal}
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
                        onClick={() => setExpandedDev(isExp ? '' : chk.deviceId)}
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
              域名明细 ({filteredDomains.length})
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
                  onChange={(e) => setDomainSearch(e.target.value)}
                  placeholder='搜索域名、进程或规则…'
                  className='h-8 pl-8 text-xs'
                />
              </div>
              <div className={s.segGroup}>
                <button
                  type='button'
                  className={s.segBtn}
                  data-active={domainSort === 'bytes'}
                  onClick={() => setDomainSort('bytes')}
                >
                  按流量
                </button>
                <button
                  type='button'
                  className={s.segBtn}
                  data-active={domainSort === 'hits'}
                  onClick={() => setDomainSort('hits')}
                >
                  按次数
                </button>
              </div>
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
                ] as const
              ).map(([k, lbl]) => (
                <button
                  key={k}
                  type='button'
                  className={s.chipBtn}
                  data-active={domainTrack === k}
                  onClick={() => setDomainTrack(k)}
                >
                  {lbl}
                </button>
              ))}
            </div>

            {isLoading ? (
              <div className={s.emptyState}>正在加载实时安全遥测数据…</div>
            ) : filteredDomains.length === 0 ? (
              <div className={s.emptyState}>没有匹配的域名记录</div>
            ) : (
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
            )}
          </>
        )}

        {explorerTab === 'apps' && (
          <div className={s.tableWrap}>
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
    </div>
  )
}
