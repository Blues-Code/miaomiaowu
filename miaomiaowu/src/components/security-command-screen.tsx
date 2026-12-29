import { useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  Activity,
  Cpu,
  Globe,
  Laptop,
  Minimize2,
  Radar,
  Radio,
  ShieldAlert,
  Waypoints,
} from 'lucide-react'
import {
  Area,
  AreaChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { api } from '@/lib/api'
import { SR_TARGET_IP } from '@/lib/smartrealm-config'
import type { Status as OverviewStatus } from '@/components/monitor'
import type { LiveConnItem, LiveConnSnapshot } from '@/components/live-connections-drawer'
import { Button } from '@/components/ui/button'
import s from './security-command-screen.module.css'

export interface CommandScreenProps {
  onClose: () => void
  isAdmin: boolean
  username: string
  guardBytes: number
  fastBytes: number
  directBytes: number
  guardHits: number
  fastHits: number
  directHits: number
  offloadPct: number
  fraudScore: number
  fraudColor: string
  latestExitIP: string
  latestGrade: string
  latestDnsblText: string
  aiGuardPct: number | null
  aiTotalHits: number
  deviationHighRisk: number
  deviationTotal: number
  aiList: Array<{ id: string; name: string; hits: number; bytes: number; guardCoveragePct: number | null }>
  heavyGuardDomains: Array<{ host: string; bytes: number; hitCount: number; processes?: string[]; lastRule?: string }>
  heavyFastDomains: Array<{ host: string; bytes: number; hitCount: number; processes?: string[]; lastRule?: string }>
  alerts: Array<{ id: string; level: string; title: string }>
  recentEvents: Array<{ time: number; title: string; deviceLabel: string; level: string }>
}

interface FleetDeviceNode {
  id: string
  fid: string
  label: string
  region: string
  isp: string
  node: string
  delay: number
  online: boolean
  os: string
  version: string
  engineMode: string
  meshIp: string
  rateUp: number
  rateDown: number
  totalBytes: number
}

function fmtBytes(n?: number): string {
  const v = Number(n || 0)
  if (v <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let c = v
  while (c >= 1024 && i < units.length - 1) {
    c /= 1024
    i++
  }
  return `${c >= 100 ? c.toFixed(0) : c >= 10 ? c.toFixed(1) : c.toFixed(2)} ${units[i]}`
}

function fmtRate(bps?: number): string {
  const v = Math.max(0, Number(bps || 0))
  if (v < 1024) return `${Math.round(v)} B/s`
  if (v < 1048576) return `${(v / 1024).toFixed(1)} KB/s`
  return `${(v / 1048576).toFixed(2)} MB/s`
}

function fmtNum(n?: number): string {
  return Number(n || 0).toLocaleString('zh-CN')
}

function fmtClock(ts?: number): string {
  if (!ts) return '—'
  return new Date(ts * 1000).toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

function classifyConnTrack(c: LiveConnItem): 'guard' | 'fast' | 'direct' | 'reject' {
  const ch = (c.chains || []).join(' ').toUpperCase()
  if (ch.includes('REJECT') || ch.includes('DROP')) return 'reject'
  if (ch.includes('DIRECT')) return 'direct'
  if (ch.includes('SR-FAST') || ch.includes('HOP ·')) return 'fast'
  return 'guard'
}

function cleanRelayName(raw?: string): string {
  if (!raw) return '直连 / 待测'
  return raw
    .replace(/\s*→\s*SmartRealm$/i, '')
    .replace(/^Hop\s*·\s*/i, '')
    .trim()
}

export function SecurityCommandScreen(props: CommandScreenProps) {
  const [clockText, setClockText] = useState(() =>
    new Date().toLocaleTimeString('zh-CN', { hour12: false }),
  )
  const [selectedLiveDevId, setSelectedLiveDevId] = useState<string>('')
  const [streamMode, setStreamMode] = useState<'live' | 'cumulative'>('live')
  const [trackFilter, setTrackFilter] = useState<'all' | 'guard' | 'fast' | 'direct' | 'reject'>('all')
  const [hoverStageKey, setHoverStageKey] = useState<string>('')

  useEffect(() => {
    const tk = window.setInterval(() => {
      setClockText(new Date().toLocaleTimeString('zh-CN', { hour12: false }))
    }, 1000)
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') props.onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.clearInterval(tk)
      window.removeEventListener('keydown', onKey)
    }
  }, [props.onClose])

  // 1. Live 5-second full-fleet overview (ALL members, ALL devices, ALL relay nodes, VPS throughput & 180-pt wave!)
  const { data: overview } = useQuery<OverviewStatus>({
    queryKey: ['sr-noc-live-overview'],
    queryFn: async () => {
      const res = await api.get<OverviewStatus>('/api/smartrealm/overview', { timeout: 10000 })
      return res.data
    },
    refetchInterval: 5000,
    staleTime: 3000,
  })

  // Extract full fleet devices across all visible subscriptions
  const fleet = useMemo(() => {
    const clients = overview?.clients || {}
    const devices: FleetDeviceNode[] = []
    let fleetTotalBytes = 0
    let fleetRateUp = 0
    let fleetRateDown = 0
    let activeClients = 0

    for (const [fid, cli] of Object.entries(clients)) {
      const rUp = Number(cli.rate?.[0] || 0)
      const rDown = Number(cli.rate?.[1] || 0)
      fleetRateUp += rUp
      fleetRateDown += rDown
      let cliHistBytes = 0
      for (const h of cli.history || []) {
        cliHistBytes += Number(h?.[1] || 0) + Number(h?.[2] || 0)
      }
      fleetTotalBytes += cliHistBytes
      if (rUp + rDown > 0 || (cli.devices || []).some((d) => !d.offline)) {
        activeClients++
      }

      const devList = cli.devices || []
      const onlineInCli = Math.max(1, devList.filter((d) => !d.offline).length)
      for (const d of devList) {
        const online = !d.offline
        const acc = d.access
        devices.push({
          id: d.device,
          fid,
          label: d.alias || d.displayName || d.label || acc?.computer || d.hostname || d.device,
          region: (acc?.region || '').replace(/^中国\s*·\s*/, ''),
          isp: (acc?.isp || '').split('/')[0].trim(),
          node: cleanRelayName(d.node),
          delay: Number((d as unknown as { delay?: number }).delay || 0),
          online,
          os: d.os || '',
          version: d.agentVersion || acc?.agentVersion || '',
          engineMode: acc?.engineMode || '',
          meshIp: acc?.meshIp || '',
          rateUp: online ? Math.round(rUp / onlineInCli) : 0,
          rateDown: online ? Math.round(rDown / onlineInCli) : 0,
          totalBytes: Math.round(cliHistBytes / Math.max(1, devList.length)),
        })
      }
    }

    devices.sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1
      if (a.engineMode !== b.engineMode) return a.engineMode === 'builtin' ? -1 : 1
      return b.rateUp + b.rateDown - (a.rateUp + a.rateDown)
    })

    return {
      devices,
      onlineCount: devices.filter((d) => d.online).length,
      totalCount: devices.length,
      activeClients,
      totalClients: Object.keys(clients).length,
      fleetTotalBytes,
      fleetRateUp,
      fleetRateDown,
    }
  }, [overview])

  const activeLiveDevId = useMemo(() => {
    if (selectedLiveDevId && fleet.devices.some((d) => d.id === selectedLiveDevId && d.online)) {
      return selectedLiveDevId
    }
    return fleet.devices.find((d) => d.online)?.id || ''
  }, [selectedLiveDevId, fleet.devices])

  const activeLiveDev = fleet.devices.find((d) => d.id === activeLiveDevId) || null

  // 2. Live 6-second real-time Mihomo active connections from the chosen online device (ALL tracks: guard/fast/direct/reject!)
  const { data: liveConns, isFetching: connsFetching } = useQuery<LiveConnSnapshot | null>({
    queryKey: ['sr-noc-live-conns', activeLiveDevId],
    queryFn: async () => {
      if (!activeLiveDevId) return null
      try {
        const res = await api.post<LiveConnSnapshot>(
          '/api/smartrealm/overview',
          { action: 'connections', device: activeLiveDevId },
          { timeout: 10000 },
        )
        return res.data
      } catch {
        return null
      }
    },
    enabled: Boolean(activeLiveDevId),
    refetchInterval: 6000,
    staleTime: 3000,
  })

  // Breakdown of LIVE active connections by track (so fast & direct & guard ALL light up dynamically!)
  const liveTrackStats = useMemo(() => {
    const out = { guard: 0, fast: 0, direct: 0, reject: 0, total: 0 }
    for (const c of liveConns?.connections || []) {
      const t = classifyConnTrack(c)
      out[t]++
      out.total++
    }
    return out
  }, [liveConns])

  // Aggregate real-time first-hop relay nodes currently carrying fleet traffic
  const relayNodes = useMemo(() => {
    const map = new Map<string, { name: string; count: number; minDelay: number; bps: number; online: boolean }>()
    for (const d of fleet.devices) {
      const key = d.node || '待分配线路'
      const cur = map.get(key) || { name: key, count: 0, minDelay: d.delay || 0, bps: 0, online: false }
      cur.count++
      if (d.online) cur.online = true
      if (d.delay > 0 && (cur.minDelay === 0 || d.delay < cur.minDelay)) cur.minDelay = d.delay
      cur.bps += d.rateUp + d.rateDown
      map.set(key, cur)
    }
    const list = Array.from(map.values()).sort((a, b) => Number(b.online) - Number(a.online) || b.count - a.count)
    if (list.length === 0) {
      return [{ name: '智能第一跳集群', count: 1, minDelay: 0, bps: 0, online: true }]
    }
    return list.slice(0, 5)
  }, [fleet.devices])

  // Real-time VPS wave samples (last 45 points for crisp live scrolling wave)
  const waveData = useMemo(() => {
    const raw = overview?.samples || []
    return raw.slice(-45).map((pt) => ({
      t: fmtClock(pt[0]),
      txKB: Math.round((Number(pt[1] || 0) / 1024) * 10) / 10,
      rxKB: Math.round((Number(pt[2] || 0) / 1024) * 10) / 10,
    }))
  }, [overview?.samples])

  const hostTx = Number(overview?.host?.tx || 0)
  const hostRx = Number(overview?.host?.rx || 0)
  const hostConns = Number(overview?.host?.connections || 0)
  const hostCpu = Number(overview?.host?.cpu || 0)
  const liveTotalRateUp = Math.max(fleet.fleetRateUp, hostTx)
  const liveTotalRateDown = Math.max(fleet.fleetRateDown, hostRx)

  // Filtered live connections OR combined cumulative all-track leaderboard
  const displayLiveConns = useMemo(() => {
    const list = [...(liveConns?.connections || [])]
    const filtered = trackFilter === 'all' ? list : list.filter((c) => classifyConnTrack(c) === trackFilter)
    filtered.sort((a, b) => b.upload + b.download - (a.upload + a.download))
    return filtered.slice(0, 40)
  }, [liveConns, trackFilter])

  const cumulativeAllTracks = useMemo(() => {
    const combined = [
      ...props.heavyGuardDomains.map((d) => ({ ...d, track: 'guard' as const })),
      ...props.heavyFastDomains.map((d) => ({ ...d, track: 'fast' as const })),
    ]
    const filtered = trackFilter === 'all' ? combined : combined.filter((d) => d.track === trackFilter)
    filtered.sort((a, b) => b.bytes - a.bytes)
    return filtered.slice(0, 24)
  }, [props.heavyGuardDomains, props.heavyFastDomains, trackFilter])

  // Stage 1: Ingress devices (up to 5 visible in SVG)
  const topoDevices = fleet.devices.slice(0, 5)
  const topoExits = [
    {
      key: 'guard',
      y: 34,
      color: 'var(--sr-teal, #0d9488)',
      title: `固定家宽 · ${props.latestExitIP || SR_TARGET_IP}`,
      sub: `${fmtBytes(props.guardBytes)} · 实时 ${liveTrackStats.guard} 条 · IPPure ${props.fraudScore >= 0 ? props.fraudScore : '—'}`,
      active: props.guardBytes > 0 || liveTrackStats.guard > 0,
    },
    {
      key: 'fast',
      y: 122,
      color: 'var(--primary)',
      title: `极速单跳直出 SR-FAST`,
      sub: `${fmtBytes(props.fastBytes)} · 实时 ${liveTrackStats.fast} 条 · 省流 ${props.offloadPct}%`,
      active: props.fastBytes > 0 || liveTrackStats.fast > 0,
    },
    {
      key: 'direct',
      y: 210,
      color: 'var(--chart-4, #6d4fc2)',
      title: `国内 / 局域网直连 DIRECT`,
      sub: `${fmtBytes(props.directBytes)} · 实时 ${liveTrackStats.direct} 条 · 零绕路`,
      active: props.directBytes > 0 || liveTrackStats.direct > 0,
    },
    {
      key: 'reject',
      y: 298,
      color: 'var(--sr-amber, #d97706)',
      title: `网络锁拦截 & 自愈回拉`,
      sub: `高危 ${props.deviationHighRisk} · 累计 ${props.deviationTotal} · 实时阻断 ${liveTrackStats.reject}`,
      active: props.deviationTotal > 0 || liveTrackStats.reject > 0,
    },
  ]

  const topoDestinations = useMemo(() => {
    const claude = props.aiList.find((x) => x.id === 'claude')
    const openai = props.aiList.find((x) => x.id === 'openai')
    const gemini = props.aiList.find((x) => x.id === 'gemini')
    return [
      {
        key: 'dst-claude',
        fromExit: 'guard',
        y: 28,
        color: 'var(--sr-teal, #0d9488)',
        title: 'Claude / Anthropic',
        sub: `${fmtNum(claude?.hits)} 次 · ${fmtBytes(claude?.bytes)} · 家宽 ${claude?.guardCoveragePct ?? 100}%`,
      },
      {
        key: 'dst-openai',
        fromExit: 'guard',
        y: 100,
        color: '#0d9488',
        title: 'ChatGPT / OpenAI',
        sub: `${fmtNum(openai?.hits)} 次 · ${fmtBytes(openai?.bytes)} · 家宽 ${openai?.guardCoveragePct ?? 100}%`,
      },
      {
        key: 'dst-global',
        fromExit: 'fast',
        y: 172,
        color: 'var(--primary)',
        title: '海外极速 · Google / GitHub / CDN',
        sub: `极速承载 ${fmtBytes(props.fastBytes)} · Gemini ${fmtNum(gemini?.hits)} 次`,
      },
      {
        key: 'dst-cn',
        fromExit: 'direct',
        y: 244,
        color: 'var(--chart-4, #6d4fc2)',
        title: '国内直连 & Mesh 内网',
        sub: `直连 ${fmtBytes(props.directBytes)} · ${fmtNum(props.directHits)} 次`,
      },
      {
        key: 'dst-audit',
        fromExit: 'reject',
        y: 316,
        color: 'var(--sr-amber, #d97706)',
        title: '第三方遥测审计 & 自动回拉',
        sub: `已纳管风控遥测 · 高危偏离 ${props.deviationHighRisk} 次`,
      },
    ]
  }, [props.aiList, props.fastBytes, props.directBytes, props.directHits, props.deviationHighRisk])

  return (
    <div className={s.overlay} role='dialog' aria-label='灵域全网入到出实时指挥大屏'>
      <div className={s.gridBg} />

      {/* ==================== 1. Top NOC Command Header ==================== */}
      <header className={s.header}>
        <div className={s.titleGroup}>
          <span className={s.livePill}>
            <span className={s.pulseDot} />
            LIVE · 5s 全网实时驱动
          </span>
          <span className={s.title}>灵域 CLOUDREALM · 全网入→出实时流量与安全指挥大屏</span>
          <span className={s.subMeta}>
            在线 {fleet.onlineCount}/{fleet.totalCount} 台终端 · {fleet.activeClients}/{fleet.totalClients} 订阅活跃 ·{' '}
            {props.isAdmin ? '管理员全局视角' : `@${props.username}`}
          </span>
        </div>

        <div className={s.headerRight}>
          {fleet.devices.length > 0 && (
            <select
              className={s.deviceSelect}
              value={activeLiveDevId}
              onChange={(e) => setSelectedLiveDevId(e.target.value)}
              title='切换实时活跃连接抓取终端'
            >
              {fleet.devices.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.online ? '● ' : '○ '}
                  {d.label} ({d.version || '旧版'})
                </option>
              ))}
            </select>
          )}
          <span className={s.clock}>{clockText}</span>
          <Button
            type='button'
            variant='outline'
            size='sm'
            className='h-8 rounded-[9px]'
            onClick={props.onClose}
          >
            <Minimize2 className='size-3.5' />
            退出大屏 (Esc)
          </Button>
        </div>
      </header>

      {/* ==================== 2. 5-Card Live KPI Command Strip ==================== */}
      <section className={s.kpiStrip}>
        <div className={s.kpiCard}>
          <span className={s.kpiLabel}>
            <span>全网实时吞吐速率</span>
            <Activity className='size-3.5 text-primary' />
          </span>
          <span className={s.kpiValue} style={{ color: 'var(--primary)' }}>
            ↓ {fmtRate(liveTotalRateDown)}
          </span>
          <span className={s.kpiSub}>
            ↑ {fmtRate(liveTotalRateUp)} · 落地机活跃 {hostConns} TCP · CPU {hostCpu.toFixed(1)}%
          </span>
        </div>

        <div className={s.kpiCard}>
          <span className={s.kpiLabel}>
            <span>全车队终端与总流量</span>
            <Laptop className='size-3.5 text-emerald-600 dark:text-emerald-400' />
          </span>
          <span className={s.kpiValue}>
            {fleet.onlineCount} <span className='text-sm font-semibold text-muted-foreground'>/ {fleet.totalCount} 在线</span>
          </span>
          <span className={s.kpiSub}>
            全网历史累计 {fmtBytes(fleet.fleetTotalBytes)} · 域名采样 {fmtBytes(props.guardBytes + props.fastBytes + props.directBytes)}
          </span>
        </div>

        <div className={s.kpiCard}>
          <span className={s.kpiLabel}>
            <span>全网三轨分流占比</span>
            <Waypoints className='size-3.5 text-primary' />
          </span>
          <span className={s.kpiValue} style={{ color: 'var(--sr-teal, #0d9488)' }}>
            极速省流 {props.offloadPct}%
          </span>
          <span className={s.kpiSub}>
            家宽 {fmtBytes(props.guardBytes)} · 极速 {fmtBytes(props.fastBytes)} · 直连 {fmtBytes(props.directBytes)}
          </span>
        </div>

        <div className={s.kpiCard}>
          <span className={s.kpiLabel}>
            <span>固定住宅出口纯净度</span>
            <Globe className='size-3.5 text-emerald-600 dark:text-emerald-400' />
          </span>
          <span className={s.kpiValue} style={{ color: props.fraudColor }}>
            {props.fraudScore >= 0 ? `${props.fraudScore}/100` : '—'}
          </span>
          <span className={s.kpiSub}>
            {props.latestExitIP || SR_TARGET_IP} · {props.latestGrade || '原生住宅'} · {props.latestDnsblText}
          </span>
        </div>

        <div className={s.kpiCard}>
          <span className={s.kpiLabel}>
            <span>AI 护航 & 实时连接数</span>
            <Cpu className='size-3.5 text-amber-600 dark:text-amber-400' />
          </span>
          <span className={s.kpiValue} style={{ color: 'var(--sr-teal, #0d9488)' }}>
            {props.aiGuardPct === null ? '—' : `${props.aiGuardPct}%`}
          </span>
          <span className={s.kpiSub}>
            实时连接 {liveTrackStats.total} 条 (家宽 {liveTrackStats.guard} / 极速 {liveTrackStats.fast} / 直连 {liveTrackStats.direct})
          </span>
        </div>
      </section>

      {/* ==================== 3. Centerpiece Full-Width 5-Stage End-to-End Flow Canvas ==================== */}
      <section className={s.panel}>
        <div className={s.panelHead}>
          <span className={s.panelTitle}>
            <Radar className='size-4 text-primary' />
            全网入→出五级实时拓扑（终端入口 → 机场第一跳 → 双轨内核 → 四轨出口 → 目标服务生态）
          </span>
          <div className={s.stageLegend}>
            <span className={s.legendDot}>
              <span className={s.legendSwatch} style={{ background: 'var(--sr-teal, #0d9488)' }} />
              固定家宽 · 抗指纹
            </span>
            <span className={s.legendDot}>
              <span className={s.legendSwatch} style={{ background: 'var(--primary)' }} />
              极速单跳 SR-FAST
            </span>
            <span className={s.legendDot}>
              <span className={s.legendSwatch} style={{ background: 'var(--chart-4, #6d4fc2)' }} />
              国内直连 DIRECT
            </span>
            <span className={s.legendDot}>
              <span className={s.legendSwatch} style={{ background: 'var(--sr-amber, #d97706)' }} />
              网络锁拦截/自愈
            </span>
          </div>
        </div>

        <div className={s.topoStage}>
          <svg className={s.topoSvg} viewBox='0 0 1440 380' preserveAspectRatio='xMidYMid meet'>
            <defs>
              <linearGradient id='nocG' x1='0' y1='0' x2='1' y2='0'>
                <stop offset='0%' stopColor='#10b981' stopOpacity='0.85' />
                <stop offset='100%' stopColor='#34d399' stopOpacity='0.95' />
              </linearGradient>
              <linearGradient id='nocF' x1='0' y1='0' x2='1' y2='0'>
                <stop offset='0%' stopColor='#0284c7' stopOpacity='0.85' />
                <stop offset='100%' stopColor='#38bdf8' stopOpacity='0.95' />
              </linearGradient>
              <linearGradient id='nocD' x1='0' y1='0' x2='1' y2='0'>
                <stop offset='0%' stopColor='#7c3aed' stopOpacity='0.78' />
                <stop offset='100%' stopColor='#a78bfa' stopOpacity='0.92' />
              </linearGradient>
              <linearGradient id='nocW' x1='0' y1='0' x2='1' y2='0'>
                <stop offset='0%' stopColor='#f59e0b' stopOpacity='0.82' />
                <stop offset='100%' stopColor='#ef4444' stopOpacity='0.92' />
              </linearGradient>
            </defs>

            {/* Stage Column Headers */}
            {[
              { x: 112, t: '① 全网终端入口' },
              { x: 405, t: '② 第一跳中转节点' },
              { x: 720, t: '③ 双轨自愈调度核' },
              { x: 1020, t: '④ 全网四轨出口落地' },
              { x: 1318, t: '⑤ 目标服务终点' },
            ].map((hd) => (
              <text
                key={hd.t}
                x={hd.x}
                y='15'
                textAnchor='middle'
                fill='var(--muted-foreground)'
                fontSize='11'
                fontWeight='800'
                letterSpacing='0.06em'
              >
                {hd.t}
              </text>
            ))}

            {/* Beams: Stage 1 (Devices) -> Stage 2 (Relays) */}
            {topoDevices.map((dev, di) => {
              const dy = 52 + di * 68
              const rIdx = Math.max(0, relayNodes.findIndex((r) => r.name === dev.node))
              const ry = 56 + rIdx * Math.min(72, Math.floor(290 / Math.max(1, relayNodes.length)))
              const dPath = `M 218 ${dy} C 266 ${dy}, 268 ${ry}, 308 ${ry}`
              const hot = !hoverStageKey || hoverStageKey === dev.id || hoverStageKey === `relay:${dev.node}`
              return (
                <g key={`b1-${dev.id}`}>
                  <path
                    d={dPath}
                    className={s.streamBase}
                    stroke={dev.online ? 'url(#nocF)' : '#334155'}
                    strokeOpacity={dev.online ? (hot ? 0.42 : 0.12) : 0.22}
                    strokeWidth={dev.online ? 4.5 : 1.6}
                  />
                  {dev.online && (
                    <path
                      d={dPath}
                      className={dev.rateUp + dev.rateDown > 1024 ? s.particleFast : s.particleMid}
                      stroke='#38bdf8'
                      strokeOpacity={hot ? 0.95 : 0.18}
                      strokeWidth='2.3'
                    />
                  )}
                </g>
              )
            })}

            {/* Beams: Stage 2 (Relays) -> Stage 3 (Core Reactor) */}
            {relayNodes.map((rn, ri) => {
              const ry = 56 + ri * Math.min(72, Math.floor(290 / Math.max(1, relayNodes.length)))
              const dPath = `M 506 ${ry} C 562 ${ry}, 574 190, 628 190`
              const hot = !hoverStageKey || hoverStageKey === `relay:${rn.name}`
              return (
                <g key={`b2-${rn.name}`}>
                  <path
                    d={dPath}
                    className={s.streamBase}
                    stroke={rn.online ? 'url(#nocG)' : '#334155'}
                    strokeOpacity={rn.online ? (hot ? 0.46 : 0.14) : 0.2}
                    strokeWidth={rn.online ? Math.min(10, 3.5 + rn.count * 2) : 1.6}
                  />
                  {rn.online && (
                    <path
                      d={dPath}
                      className={s.particleFast}
                      stroke='#34d399'
                      strokeOpacity={hot ? 0.95 : 0.18}
                      strokeWidth='2.5'
                    />
                  )}
                </g>
              )
            })}

            {/* Beams: Stage 3 (Core) -> Stage 4 (4-Track Egress) */}
            {topoExits.map((ex, idx) => {
              const ey = ex.y + 27
              const sy = 158 + idx * 21
              const dPath = `M 812 ${sy} C 858 ${sy}, 868 ${ey}, 910 ${ey}`
              const grad =
                ex.key === 'guard'
                  ? 'url(#nocG)'
                  : ex.key === 'fast'
                    ? 'url(#nocF)'
                    : ex.key === 'direct'
                      ? 'url(#nocD)'
                      : 'url(#nocW)'
              const hot = !hoverStageKey || hoverStageKey === `exit:${ex.key}`
              return (
                <g key={`b3-${ex.key}`}>
                  <path
                    d={dPath}
                    className={s.streamBase}
                    stroke={grad}
                    strokeOpacity={ex.active ? (hot ? 0.46 : 0.14) : 0.12}
                    strokeWidth={ex.active ? (ex.key === 'reject' ? 3.5 : 7) : 2}
                  />
                  {ex.active && (
                    <path
                      d={dPath}
                      className={ex.key === 'fast' ? s.particleFast : ex.key === 'direct' ? s.particleSlow : s.particleMid}
                      stroke={ex.color}
                      strokeOpacity={hot ? 1 : 0.2}
                      strokeWidth='2.6'
                    />
                  )}
                </g>
              )
            })}

            {/* Beams: Stage 4 (Egress) -> Stage 5 (Destinations) */}
            {topoDestinations.map((dst) => {
              const ex = topoExits.find((x) => x.key === dst.fromExit) || topoExits[0]
              const sy = ex.y + 27
              const dy = dst.y + 25
              const dPath = `M 1134 ${sy} C 1172 ${sy}, 1174 ${dy}, 1206 ${dy}`
              const hot = !hoverStageKey || hoverStageKey === `exit:${ex.key}` || hoverStageKey === dst.key
              return (
                <g key={`b4-${dst.key}`}>
                  <path
                    d={dPath}
                    className={s.streamBase}
                    stroke={dst.color}
                    strokeOpacity={hot ? 0.38 : 0.1}
                    strokeWidth='3.8'
                  />
                  <path
                    d={dPath}
                    className={ex.key === 'fast' ? s.particleFast : s.particleMid}
                    stroke={dst.color}
                    strokeOpacity={hot ? 0.92 : 0.15}
                    strokeWidth='2'
                  />
                </g>
              )
            })}

            {/* Stage 1 Cards: Ingress Devices */}
            {topoDevices.map((dev, di) => {
              const cy = 52 + di * 68
              const selected = dev.id === activeLiveDevId
              return (
                <g
                  key={dev.id}
                  style={{ cursor: 'pointer' }}
                  onMouseEnter={() => setHoverStageKey(dev.id)}
                  onMouseLeave={() => setHoverStageKey('')}
                  onClick={() => setSelectedLiveDevId(dev.id)}
                >
                  <rect
                    x='10'
                    y={cy - 26}
                    width='208'
                    height='52'
                    rx='11'
                    fill='var(--sr-surface, var(--card))'
                    stroke={selected ? 'var(--primary)' : dev.online ? 'var(--sr-teal, #0d9488)' : 'var(--border)'}
                    strokeOpacity={selected ? 1 : dev.online ? 0.55 : 0.85}
                    strokeWidth={selected ? 1.8 : 1.1}
                  />
                  <circle cx='25' cy={cy - 9} r='4' fill={dev.online ? 'var(--sr-teal, #0d9488)' : 'var(--muted-foreground)'} />
                  <text x='35' y={cy - 5} fill='var(--foreground)' fontSize='12' fontWeight='700'>
                    {dev.label.length > 17 ? dev.label.slice(0, 16) + '…' : dev.label}
                  </text>
                  <text x='22' y={cy + 14} fill='var(--muted-foreground)' fontSize='10.2' fontWeight='600'>
                    {dev.online
                      ? `${dev.region || '在线'} · ↓${fmtRate(dev.rateDown)}`
                      : `离线 · 累计 ${fmtBytes(dev.totalBytes)}`}
                  </text>
                </g>
              )
            })}

            {/* Stage 2 Cards: First-Hop Relays */}
            {relayNodes.map((rn, ri) => {
              const cy = 56 + ri * Math.min(72, Math.floor(290 / Math.max(1, relayNodes.length)))
              return (
                <g
                  key={rn.name}
                  onMouseEnter={() => setHoverStageKey(`relay:${rn.name}`)}
                  onMouseLeave={() => setHoverStageKey('')}
                >
                  <rect
                    x='308'
                    y={cy - 25}
                    width='198'
                    height='50'
                    rx='11'
                    fill='var(--sr-surface, var(--card))'
                    stroke={rn.online ? 'var(--primary)' : 'var(--border)'}
                    strokeOpacity={rn.online ? 0.52 : 0.85}
                    strokeWidth='1.2'
                  />
                  <circle cx='322' cy={cy - 8} r='3.8' fill={rn.online ? 'var(--primary)' : 'var(--muted-foreground)'} />
                  <text x='332' y={cy - 4} fill='var(--foreground)' fontSize='11.5' fontWeight='700'>
                    {rn.name.length > 18 ? rn.name.slice(0, 17) + '…' : rn.name}
                  </text>
                  <text x='320' y={cy + 14} fill='var(--muted-foreground)' fontSize='10.2' fontWeight='600'>
                    承接 {rn.count} 台{rn.minDelay > 0 ? ` · ${rn.minDelay} ms` : ''}
                  </text>
                </g>
              )
            })}

            {/* Stage 3: Center CloudRealm Core Reactor */}
            <g>
              <circle
                cx='720'
                cy='190'
                r='104'
                fill='none'
                stroke='var(--primary)'
                strokeOpacity='0.24'
                strokeWidth='1.3'
                strokeDasharray='8 8'
                className={s.radarRingOuter}
              />
              <circle
                cx='720'
                cy='190'
                r='88'
                fill='none'
                stroke='var(--sr-teal, #0d9488)'
                strokeOpacity='0.30'
                strokeWidth='1.3'
                strokeDasharray='4 10'
                className={s.radarRingInner}
              />
              <rect
                x='628'
                y='122'
                width='184'
                height='136'
                rx='20'
                fill='var(--sr-surface, var(--card))'
                stroke='var(--primary)'
                strokeOpacity='0.65'
                strokeWidth='1.8'
              />
              <text x='720' y='150' textAnchor='middle' fill='var(--primary)' fontSize='11' fontWeight='800' letterSpacing='0.08em'>
                CLOUDREALM CORE
              </text>
              <text x='720' y='176' textAnchor='middle' fill='var(--foreground)' fontSize='16' fontWeight='800'>
                双轨自愈调度引擎
              </text>
              <text x='720' y='198' textAnchor='middle' fill='var(--sr-teal, #0d9488)' fontSize='11.5' fontWeight='700'>
                ↓ {fmtRate(liveTotalRateDown)} · ↑ {fmtRate(liveTotalRateUp)}
              </text>
              <text x='720' y='219' textAnchor='middle' fill='var(--foreground)' fontSize='10.5' fontWeight='600'>
                活跃 {hostConns} TCP · 实时抓流 {liveTrackStats.total} 条
              </text>
              <text x='720' y='240' textAnchor='middle' fill='var(--muted-foreground)' fontSize='10' fontWeight='600'>
                SSFP 抗指纹 · Fail-Closed · 网络锁
              </text>
            </g>

            {/* Stage 4 Cards: 4-Track Egress Layer */}
            {topoExits.map((ex) => (
              <g
                key={ex.key}
                style={{ cursor: 'pointer' }}
                onMouseEnter={() => setHoverStageKey(`exit:${ex.key}`)}
                onMouseLeave={() => setHoverStageKey('')}
                onClick={() => setTrackFilter(trackFilter === ex.key ? 'all' : (ex.key as 'guard' | 'fast' | 'direct' | 'reject'))}
              >
                <rect
                  x='910'
                  y={ex.y}
                  width='224'
                  height='54'
                  rx='11'
                  fill='var(--sr-surface, var(--card))'
                  stroke={ex.color}
                  strokeOpacity={trackFilter === ex.key ? 1 : 0.48}
                  strokeWidth={trackFilter === ex.key ? 1.8 : 1.2}
                />
                <circle cx='925' cy={ex.y + 18} r='4' fill={ex.color} />
                <text x='935' y={ex.y + 22} fill='var(--foreground)' fontSize='12' fontWeight='700'>
                  {ex.title}
                </text>
                <text x='923' y={ex.y + 41} fill='var(--muted-foreground)' fontSize='10.2' fontWeight='600'>
                  {ex.sub}
                </text>
              </g>
            ))}

            {/* Stage 5 Cards: Destinations */}
            {topoDestinations.map((dst) => (
              <g
                key={dst.key}
                onMouseEnter={() => setHoverStageKey(dst.key)}
                onMouseLeave={() => setHoverStageKey('')}
              >
                <rect
                  x='1206'
                  y={dst.y}
                  width='224'
                  height='50'
                  rx='11'
                  fill='var(--sr-surface, var(--card))'
                  stroke={dst.color}
                  strokeOpacity='0.44'
                  strokeWidth='1.1'
                />
                <circle cx='1220' cy={dst.y + 17} r='3.8' fill={dst.color} />
                <text x='1230' y={dst.y + 21} fill='var(--foreground)' fontSize='11.5' fontWeight='700'>
                  {dst.title}
                </text>
                <text x='1218' y={dst.y + 39} fill='var(--muted-foreground)' fontSize='10' fontWeight='600'>
                  {dst.sub}
                </text>
              </g>
            ))}
          </svg>
        </div>
      </section>

      {/* ==================== 4. Bottom 3-Column Live Operational Deck ==================== */}
      <section className={s.bottomGrid}>
        {/* Col 1: Live End-to-End Request Stream (ALL tracks: Guard + Fast + Direct + Reject!) */}
        <div className={s.panel}>
          <div className={s.panelHead}>
            <span className={s.panelTitle}>
              <Radio className={`size-4 text-emerald-400 ${connsFetching ? 'animate-pulse' : ''}`} />
              {streamMode === 'live'
                ? `实时活跃连接流 · ${activeLiveDev?.label || '在线终端'} (${displayLiveConns.length})`
                : `全网大流量域名榜 · 家宽 + 极速 (${cumulativeAllTracks.length})`}
            </span>
            <div className='flex flex-wrap items-center gap-1.5'>
              <div className={s.segRow}>
                <button
                  type='button'
                  className={s.segBtn}
                  data-active={streamMode === 'live'}
                  onClick={() => setStreamMode('live')}
                >
                  实时连接 (6s)
                </button>
                <button
                  type='button'
                  className={s.segBtn}
                  data-active={streamMode === 'cumulative'}
                  onClick={() => setStreamMode('cumulative')}
                >
                  累计流量榜
                </button>
              </div>
              <div className={s.segRow}>
                {(
                  [
                    ['all', '全部'],
                    ['guard', '家宽'],
                    ['fast', '极速'],
                    ['direct', '直连'],
                  ] as const
                ).map(([k, lbl]) => (
                  <button
                    key={k}
                    type='button'
                    className={s.segBtn}
                    data-active={trackFilter === k}
                    onClick={() => setTrackFilter(k)}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className={s.streamList}>
            {streamMode === 'live' ? (
              displayLiveConns.length === 0 ? (
                <div className={s.emptyHint}>
                  正在从 {activeLiveDev?.label || '在线设备'} 拉取实时活跃连接（若设备运行旧版或暂无外网活跃会话，可切至「累计流量榜」）
                </div>
              ) : (
                displayLiveConns.map((c) => {
                  const tk = classifyConnTrack(c)
                  const chainPath = [...(c.chains || [])].reverse().slice(0, 2).join(' → ')
                  return (
                    <div key={c.id} className={s.streamRow}>
                      <span className={s.trackChip} data-track={tk}>
                        {tk === 'guard' ? '固定家宽' : tk === 'fast' ? '极速单跳' : tk === 'direct' ? '国内直连' : '已拦截'}
                      </span>
                      <div className='min-w-0'>
                        <div className='truncate font-mono font-bold text-foreground'>
                          {c.host || c.dstIp}
                          {c.dstPort ? <span className='text-muted-foreground'>:{c.dstPort}</span> : null}
                        </div>
                        <div className='truncate text-[10.5px] text-muted-foreground'>
                          {c.process || '系统进程'} · {c.rule}
                          {c.rulePayload ? `(${c.rulePayload})` : ''}
                        </div>
                      </div>
                      <div className='truncate font-mono text-[10.5px] text-primary' title={chainPath}>
                        {chainPath || '—'}
                      </div>
                      <div className='text-right font-mono text-[11px] font-bold text-emerald-600 dark:text-emerald-400'>
                        {fmtBytes(c.upload + c.download)}
                      </div>
                    </div>
                  )
                })
              )
            ) : (
              cumulativeAllTracks.map((d) => (
                <div key={`${d.track}-${d.host}`} className={s.streamRow}>
                  <span className={s.trackChip} data-track={d.track}>
                    {d.track === 'guard' ? '固定家宽' : '极速单跳'}
                  </span>
                  <div className='min-w-0'>
                    <div className='truncate font-mono font-bold text-foreground'>{d.host}</div>
                    <div className='truncate text-[10.5px] text-muted-foreground'>
                      {(d.processes || []).slice(0, 3).join(', ') || '多进程'} · {d.lastRule || '智能分流'}
                    </div>
                  </div>
                  <div className='text-right font-mono text-[10.5px] text-muted-foreground'>
                    {fmtNum(d.hitCount)} 次
                  </div>
                  <div
                    className='text-right font-mono text-[11px] font-bold'
                    style={{ color: d.track === 'guard' ? 'var(--sr-teal, #0d9488)' : 'var(--primary)' }}
                  >
                    {fmtBytes(d.bytes)}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Col 2: Full Fleet Devices Live Matrix */}
        <div className={s.panel}>
          <div className={s.panelHead}>
            <span className={s.panelTitle}>
              <Laptop className='size-4 text-primary' />
              全车队实时终端与选线 ({fleet.onlineCount}/{fleet.totalCount})
            </span>
            <span className='text-[11px] text-muted-foreground'>点击切换实时抓流</span>
          </div>
          <div className={s.fleetList}>
            {fleet.devices.length === 0 ? (
              <div className={s.emptyHint}>正在同步全车队终端列表…</div>
            ) : (
              fleet.devices.map((d) => (
                <button
                  key={d.id}
                  type='button'
                  className={s.fleetRow}
                  data-active={d.id === activeLiveDevId}
                  onClick={() => setSelectedLiveDevId(d.id)}
                >
                  <div className='flex items-center justify-between gap-2'>
                    <span className='flex items-center gap-1.5 truncate text-xs font-bold text-foreground'>
                      <span
                        className='size-2 shrink-0 rounded-full'
                        style={{ background: d.online ? 'var(--sr-teal, #0d9488)' : 'var(--muted-foreground)' }}
                      />
                      {d.label}
                    </span>
                    <span className='shrink-0 font-mono text-[10.5px] font-semibold text-primary'>
                      {d.online ? `↓${fmtRate(d.rateDown)}` : '离线'}
                    </span>
                  </div>
                  <div className='flex items-center justify-between gap-2 text-[10.5px] text-muted-foreground'>
                    <span className='truncate'>
                      第一跳：{d.node}
                      {d.delay > 0 ? ` (${d.delay}ms)` : ''}
                    </span>
                    <span className='shrink-0 font-mono'>
                      {d.version || '旧版'} · {d.engineMode === 'builtin' ? '内置内核' : d.engineMode === 'external' ? '外部内核' : '订阅'}
                    </span>
                  </div>
                  {(d.region || d.meshIp) && (
                    <div className='flex items-center justify-between gap-2 text-[10px] text-muted-foreground'>
                      <span className='truncate'>
                        {d.region} {d.isp}
                      </span>
                      {d.meshIp && <span className='font-mono text-emerald-600 dark:text-emerald-400'>Mesh {d.meshIp}</span>}
                    </div>
                  )}
                </button>
              ))
            )}
          </div>
        </div>

        {/* Col 3: Live Throughput Pulse Waveform + Active Alerts & Audit Feed */}
        <div className={s.panel}>
          <div className={s.panelHead}>
            <span className={s.panelTitle}>
              <Activity className='size-4 text-emerald-600 dark:text-emerald-400' />
              落地出口实时网速脉冲 (KB/s)
            </span>
            <span className='font-mono text-[11px] font-semibold text-primary'>
              ↑{fmtRate(hostTx)} · ↓{fmtRate(hostRx)}
            </span>
          </div>

          <div className={s.waveBox}>
            {waveData.length > 1 ? (
              <ResponsiveContainer width='100%' height='100%'>
                <AreaChart data={waveData} margin={{ top: 4, right: 4, left: -18, bottom: 0 }}>
                  <defs>
                    <linearGradient id='nocWaveRx' x1='0' y1='0' x2='0' y2='1'>
                      <stop offset='5%' stopColor='#1f6f8b' stopOpacity={0.42} />
                      <stop offset='95%' stopColor='#1f6f8b' stopOpacity={0.02} />
                    </linearGradient>
                    <linearGradient id='nocWaveTx' x1='0' y1='0' x2='0' y2='1'>
                      <stop offset='5%' stopColor='#0d9488' stopOpacity={0.36} />
                      <stop offset='95%' stopColor='#0d9488' stopOpacity={0.02} />
                    </linearGradient>
                  </defs>
                  <XAxis dataKey='t' hide />
                  <YAxis tick={{ fontSize: 10, fill: 'var(--muted-foreground)' }} width={48} />
                  <Tooltip
                    contentStyle={{
                      background: 'var(--card)',
                      border: '1px solid var(--border)',
                      borderRadius: 10,
                      fontSize: 11,
                      color: 'var(--foreground)',
                    }}
                    formatter={(v: unknown, name: string) => [
                      `${v} KB/s`,
                      name === 'rxKB' ? '出口下行 RX' : '出口上行 TX',
                    ]}
                  />
                  <Area type='monotone' dataKey='rxKB' stroke='var(--primary)' strokeWidth={2} fill='url(#nocWaveRx)' isAnimationActive={false} />
                  <Area type='monotone' dataKey='txKB' stroke='var(--sr-teal, #0d9488)' strokeWidth={1.6} fill='url(#nocWaveTx)' isAnimationActive={false} />
                </AreaChart>
              </ResponsiveContainer>
            ) : (
              <div className={s.emptyHint}>正在采集实时脉冲波形…</div>
            )}
          </div>

          <div className='mt-1 flex items-center justify-between text-xs font-bold text-foreground'>
            <span className='inline-flex items-center gap-1.5'>
              <ShieldAlert className='size-3.5 text-amber-600 dark:text-amber-400' />
              主动预警与最新审计
            </span>
            <span className='text-[11px] font-normal text-muted-foreground'>{props.alerts.length} 条活跃</span>
          </div>

          <div className={s.eventMiniList}>
            {props.alerts.map((al) => (
              <div
                key={al.id}
                className={s.eventRow}
                style={{
                  borderColor:
                    al.level === 'critical' ? 'var(--sr-danger, #c83333)' : 'var(--sr-amber, #d97706)',
                }}
              >
                <span className='truncate font-semibold text-amber-700 dark:text-amber-300'>{al.title}</span>
              </div>
            ))}
            {props.recentEvents.slice(0, 6).map((ev, i) => (
              <div key={`${ev.time}-${i}`} className={s.eventRow}>
                <span className='truncate text-foreground'>
                  {ev.title}{' '}
                  <span className='text-muted-foreground'>({ev.deviceLabel})</span>
                </span>
                <span className='shrink-0 font-mono text-[10px] text-muted-foreground'>
                  {fmtClock(ev.time)}
                </span>
              </div>
            ))}
          </div>
        </div>
      </section>
    </div>
  )
}
