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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { useNowSec } from '@/hooks/use-now-sec'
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

interface FleetEntry {
  id: string
  fid: string
  kind: 'device' | 'sub_only'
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
  exitIP: string
  localIP: string
  hasOwnRate: boolean
  rateUp: number
  rateDown: number
  todayBytes: number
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

function cleanRelayName(raw?: string): string {
  if (!raw) return '直连 / 待测'
  return raw
    .replace(/\s*→\s*SmartRealm$/i, '')
    .replace(/^Hop\s*·\s*/i, '')
    .trim()
}

// Preserves trailing region + node number (e.g. "WgetCloud-🇭🇰 香港 01" -> "WgetCloud · 香港 01")
function formatRelayCompact(raw: string, maxLen = 20): string {
  const cleaned = cleanRelayName(raw)
    .replace(/[\u{1F1E6}-\u{1F1FF}]{2}\s*/gu, '')
    .replace(/[-_]+/g, ' · ')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length <= maxLen) return cleaned
  // Keep head + tail so trailing number ("01", "03") is NEVER lost!
  const tail = cleaned.slice(-7)
  const head = cleaned.slice(0, Math.max(6, maxLen - 8)).trimEnd()
  return `${head}…${tail}`
}

// Filters out Mihomo internal dialer-proxy outer tunnels (e.g. exit-server:8388 via Hop · ...),
// SR-EXIT-PROBE probes, and SR-MESH internal sockets so they never pollute user track metrics.
function isInternalTunnelConn(c: LiveConnItem, exitIP: string): boolean {
  const chains = c.chains || []
  const upper = chains.join(' ').toUpperCase()
  if (upper.includes('SR-EXIT-PROBE') || upper.includes('SR-MESH')) return true
  const host = (c.host || '').trim()
  const dstIp = (c.dstIp || '').trim()
  const proc = (c.process || '').trim()
  const rule = (c.rule || '').trim()
  const hasUserGroup =
    upper.includes('SR-EXIT-GUARD') ||
    upper.includes('SR-FAST') ||
    upper.includes('SSFP') ||
    upper.includes('SMARTREALM') ||
    upper.includes('DIRECT') ||
    upper.includes('REJECT')
  // Outer dialer-proxy tunnel carrying SSFP/SmartRealm to the residential server
  if (exitIP && (host === exitIP || dstIp === exitIP) && !hasUserGroup) return true
  if (!proc && !rule && !hasUserGroup) return true
  return false
}

function classifyConnTrack(c: LiveConnItem): 'guard' | 'fast' | 'direct' | 'reject' {
  const ch = (c.chains || []).join(' ').toUpperCase()
  if (ch.includes('REJECT') || ch.includes('DROP')) return 'reject'
  if (ch.includes('DIRECT')) return 'direct'
  if (ch.includes('SR-EXIT-GUARD') || ch.includes('SSFP') || ch.includes('SMARTREALM')) return 'guard'
  if (ch.includes('SR-FAST') || ch.includes('HOP ·')) return 'fast'
  return 'direct'
}

export function SecurityCommandScreen(props: CommandScreenProps) {
  const [clockText, setClockText] = useState(() =>
    new Date().toLocaleTimeString('zh-CN', { hour12: false }),
  )
  const [selectedLiveDevId, setSelectedLiveDevId] = useState<string>('')
  const [streamMode, setStreamMode] = useState<'live' | 'cumulative'>('live')
  const [trackFilter, setTrackFilter] = useState<'all' | 'guard' | 'fast' | 'direct' | 'reject'>('all')
  const [waveWindow, setWaveWindow] = useState<'recent' | 'all'>('recent')
  const [hoverStageKey, setHoverStageKey] = useState<string>('')

  const exitIP = props.latestExitIP || SR_TARGET_IP

  useEffect(() => {
    const tk = window.setInterval(() => {
      setClockText(new Date().toLocaleTimeString('zh-CN', { hour12: false }))
    }, 1000)
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('[data-slot="select-content"]')) {
        props.onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.clearInterval(tk)
      window.removeEventListener('keydown', onKey)
    }
  }, [props.onClose])

  // 1. Live 5-second full-fleet overview
  const { data: overview } = useQuery<OverviewStatus>({
    queryKey: ['sr-noc-live-overview'],
    queryFn: async () => {
      const res = await api.get<OverviewStatus>('/api/smartrealm/overview', { timeout: 10000 })
      return res.data
    },
    refetchInterval: 5000,
    staleTime: 3000,
  })

  // 2. Fetch subscription names so sub-only / mobile members are displayed with real labels
  const { data: subNames } = useQuery<Record<string, string>>({
    queryKey: ['sr-noc-sub-names'],
    queryFn: async () => {
      try {
        const res = await api.get<{ subscriptions?: Array<{ id: number; name?: string; filename?: string }> }>(
          '/api/subscriptions',
          { timeout: 8000 },
        )
        const map: Record<string, string> = {}
        for (const it of res.data?.subscriptions || []) {
          const clean = (it.name || it.filename || `订阅 #${it.id}`)
            .replace(/^sr-/i, '')
            .replace(/\.(yaml|yml)$/i, '')
          map[String(it.id)] = clean
        }
        return map
      } catch {
        return {}
      }
    },
    staleTime: 300_000,
  })

  // Extract full fleet entries: ALL desktop devices (using their OWN real per-device traffic/rate!)
  // + active subscription-only / mobile members so zero members vanish!
  const nowSec = useNowSec()
  const fleet = useMemo(() => {
    const clients = overview?.clients || {}
    const entries: FleetEntry[] = []
    let windowFleetBytes = 0
    let subRateUp = 0
    let subRateDown = 0
    let activeClients = 0

    for (const [fid, cli] of Object.entries(clients)) {
      const rUp = Number(cli.rate?.[0] || 0)
      const rDown = Number(cli.rate?.[1] || 0)
      subRateUp += rUp
      subRateDown += rDown
      let cliHistBytes = 0
      for (const h of cli.history || []) {
        cliHistBytes += Number(h?.[1] || 0) + Number(h?.[2] || 0)
      }
      windowFleetBytes += cliHistBytes
      const devList = cli.devices || []
      const hasOnlineDev = devList.some((d) => !d.offline)
      const recentSub = cli.last > 0 && nowSec - cli.last < 3600
      if (rUp + rDown > 0 || hasOnlineDev || recentSub) {
        activeClients++
      }

      if (devList.length === 0) {
        if (cliHistBytes > 0 || rUp + rDown > 0 || recentSub) {
          const subLabel = subNames?.[fid] ? `${subNames[fid]} (移动端/订阅)` : `订阅 #${fid} (移动端)`
          entries.push({
            id: `sub:${fid}`,
            fid,
            kind: 'sub_only',
            label: subLabel,
            region: recentSub ? '订阅活跃' : '待连接',
            isp: '无桌面探针',
            node: '订阅分流',
            delay: 0,
            online: rUp + rDown > 0 || recentSub,
            os: 'mobile',
            version: '订阅直连',
            engineMode: 'sub',
            meshIp: '',
            exitIP: '',
            localIP: '',
            hasOwnRate: true,
            rateUp: rUp,
            rateDown: rDown,
            todayBytes: 0,
            totalBytes: cliHistBytes,
          })
        }
        continue
      }

      for (const d of devList) {
        const online = !d.offline
        const acc = d.access
        const tr = d.traffic
        const hasOwnRate = Boolean(tr && (typeof tr.downRate === 'number' || typeof tr.upRate === 'number'))
        const ownUp = hasOwnRate ? Number(tr?.upRate || 0) : devList.length === 1 ? rUp : 0
        const ownDown = hasOwnRate ? Number(tr?.downRate || 0) : devList.length === 1 ? rDown : 0
        const todayB = Number(tr?.todayUp || 0) + Number(tr?.todayDown || 0)
        const totalB = Number(tr?.totalUp || 0) + Number(tr?.totalDown || 0) || (devList.length === 1 ? cliHistBytes : 0)
        entries.push({
          id: d.device,
          fid,
          kind: 'device',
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
          exitIP: (d.ip || '').trim(),
          localIP: (acc?.source || '').trim(),
          hasOwnRate: hasOwnRate || devList.length === 1,
          rateUp: online ? ownUp : 0,
          rateDown: online ? ownDown : 0,
          todayBytes: todayB,
          totalBytes: totalB,
        })
      }
    }

    entries.sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1
      if (a.kind !== b.kind) return a.kind === 'device' ? -1 : 1
      if (a.node !== b.node) return a.node.localeCompare(b.node)
      return b.todayBytes - a.todayBytes
    })

    const desktopDevices = entries.filter((e) => e.kind === 'device')
    return {
      entries,
      desktopDevices,
      onlineDevices: desktopDevices.filter((d) => d.online).length,
      totalDevices: desktopDevices.length,
      activeClients,
      totalClients: Object.keys(clients).length,
      windowFleetBytes,
      subRateUp,
      subRateDown,
    }
  }, [overview, subNames, nowSec])

  const activeLiveDevId = useMemo(() => {
    if (selectedLiveDevId && fleet.desktopDevices.some((d) => d.id === selectedLiveDevId && d.online)) {
      return selectedLiveDevId
    }
    const builtinFirst = fleet.desktopDevices.find((d) => d.online && d.engineMode === 'builtin')
    return builtinFirst?.id || fleet.desktopDevices.find((d) => d.online)?.id || ''
  }, [selectedLiveDevId, fleet.desktopDevices])

  const activeLiveDev = fleet.desktopDevices.find((d) => d.id === activeLiveDevId) || null

  // 3. Live 6-second real-time Mihomo active connections from the focused online device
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

  // Filter out internal dialer-proxy / probe / mesh tunnels BEFORE counting & displaying!
  const cleanLiveConns = useMemo(() => {
    return (liveConns?.connections || []).filter((c) => !isInternalTunnelConn(c, exitIP))
  }, [liveConns, exitIP])

  const liveTrackStats = useMemo(() => {
    const out = { guard: 0, fast: 0, direct: 0, reject: 0, total: 0 }
    for (const c of cleanLiveConns) {
      const t = classifyConnTrack(c)
      out[t]++
      out.total++
    }
    return out
  }, [cleanLiveConns])

  // Active first-hop relay summary (with full region + number preserved!)
  const relaySummary = useMemo(() => {
    const map = new Map<string, { full: string; short: string; count: number; minDelay: number }>()
    for (const d of fleet.desktopDevices) {
      if (!d.online || !d.node || d.node === '直连 / 待测') continue
      const cur = map.get(d.node) || {
        full: d.node,
        short: formatRelayCompact(d.node, 18),
        count: 0,
        minDelay: d.delay || 0,
      }
      cur.count++
      if (d.delay > 0 && (cur.minDelay === 0 || d.delay < cur.minDelay)) cur.minDelay = d.delay
      map.set(d.node, cur)
    }
    return Array.from(map.values()).sort((a, b) => b.count - a.count)
  }, [fleet.desktopDevices])

  const relaySummaryText = useMemo(() => {
    if (relaySummary.length === 0) return '智能第一跳中转'
    return relaySummary
      .slice(0, 2)
      .map((r) => `${r.short.replace(/^WgetCloud\s*·\s*/i, '')}(${r.count}台)`)
      .join(' · ')
  }, [relaySummary])

  // Real-time VPS pulse waveform with smart outlier handling (recent 30 pts by default so daily waves fill the chart!)
  const { waveData, wavePeakKB, waveYMax } = useMemo(() => {
    const raw = overview?.samples || []
    const slice = waveWindow === 'recent' ? raw.slice(-30) : raw.slice(-90)
    const pts = slice.map((pt) => ({
      t: fmtClock(pt[0]),
      txKB: Math.round((Number(pt[1] || 0) / 1024) * 10) / 10,
      rxKB: Math.round((Number(pt[2] || 0) / 1024) * 10) / 10,
    }))
    const vals = pts.flatMap((p) => [p.txKB, p.rxKB]).sort((a, b) => a - b)
    const peak = vals[vals.length - 1] || 0
    // Use p95 * 1.35 soft ceiling in recent mode if a single historical spike is > 4x p95
    const p95 = vals[Math.floor(vals.length * 0.92)] || peak
    const yMax =
      waveWindow === 'recent' && peak > 0 && p95 > 0 && peak > p95 * 4
        ? Math.ceil(p95 * 1.4)
        : Math.max(10, Math.ceil(peak * 1.15))
    return { waveData: pts, wavePeakKB: peak, waveYMax: yMax }
  }, [overview?.samples, waveWindow])

  const hostTx = Number(overview?.host?.tx || 0)
  const hostRx = Number(overview?.host?.rx || 0)
  const hostConns = Number(overview?.host?.connections || 0)
  const hostCpu = Number(overview?.host?.cpu || 0)

  const displayLiveConns = useMemo(() => {
    const filtered =
      trackFilter === 'all' ? cleanLiveConns : cleanLiveConns.filter((c) => classifyConnTrack(c) === trackFilter)
    return [...filtered].sort((a, b) => b.upload + b.download - (a.upload + a.download)).slice(0, 40)
  }, [cleanLiveConns, trackFilter])

  const cumulativeAllTracks = useMemo(() => {
    const combined = [
      ...props.heavyGuardDomains.map((d) => ({ ...d, track: 'guard' as const })),
      ...props.heavyFastDomains.map((d) => ({ ...d, track: 'fast' as const })),
    ]
    const filtered = trackFilter === 'all' ? combined : combined.filter((d) => d.track === trackFilter)
    filtered.sort((a, b) => b.bytes - a.bytes)
    return filtered.slice(0, 24)
  }, [props.heavyGuardDomains, props.heavyFastDomains, trackFilter])

  // Stage 1: Up to 5 ingress entries (prioritize online desktop + active mobile/sub)
  const topoIngress = fleet.entries.slice(0, 5)

  // Stage 3 (Physical Transport Path AFTER Core Decision!) & Stage 4 (Egress Node) — 100% aligned row-by-row (ZERO crossing lines!)
  const topoPaths = [
    {
      key: 'guard',
      y: 34,
      color: 'var(--sr-teal, #0d9488)',
      pathTitle: `家宽链式中转跳`,
      pathSub: relaySummaryText,
      exitTitle: `固定住宅 · ${exitIP}`,
      exitSub: `${fmtBytes(props.guardBytes)} · 聚焦 ${liveTrackStats.guard} 条 · IPPure ${props.fraudScore >= 0 ? props.fraudScore : '—'}`,
      active: props.guardBytes > 0 || liveTrackStats.guard > 0,
    },
    {
      key: 'fast',
      y: 122,
      color: 'var(--primary)',
      pathTitle: `极速单跳直出 (SR-FAST)`,
      pathSub: `绕过住宅落地 · 省流 ${props.offloadPct}%`,
      exitTitle: `机场单跳海外出口`,
      exitSub: `${fmtBytes(props.fastBytes)} · 聚焦 ${liveTrackStats.fast} 条 · 低延迟直出`,
      active: props.fastBytes > 0 || liveTrackStats.fast > 0,
    },
    {
      key: 'direct',
      y: 210,
      color: 'var(--chart-4, #6d4fc2)',
      pathTitle: `国内 / 局域网直连 (不经中转)`,
      pathSub: `GeoIP(CN) · 私有网段 · Mesh`,
      exitTitle: `本地运营商宽带直出`,
      exitSub: `${fmtBytes(props.directBytes)} · 聚焦 ${liveTrackStats.direct} 条 · 零绕路`,
      active: props.directBytes > 0 || liveTrackStats.direct > 0,
    },
    {
      key: 'reject',
      y: 298,
      color: 'var(--sr-amber, #d97706)',
      pathTitle: `网络锁拦截 & 自动回拉`,
      pathSub: `高危 ${props.deviationHighRisk} · 历史噪声 ${Math.max(0, props.deviationTotal - props.deviationHighRisk)}`,
      exitTitle: `熔断阻断 / 规则热自愈`,
      exitSub: `聚焦实时阻断 ${liveTrackStats.reject} 条 · Fail-Closed`,
      active: props.deviationTotal > 0 || liveTrackStats.reject > 0,
    },
  ]

  // Stage 5: Destination Ecosystems — Gemini properly wired to Fixed Residential Guard (NEVER 海外极速!)
  const topoDestinations = useMemo(() => {
    const claude = props.aiList.find((x) => x.id === 'claude')
    const openai = props.aiList.find((x) => x.id === 'openai')
    const gemini = props.aiList.find((x) => x.id === 'gemini')
    const ogHits = (openai?.hits || 0) + (gemini?.hits || 0)
    const ogBytes = (openai?.bytes || 0) + (gemini?.bytes || 0)
    return [
      {
        key: 'dst-claude',
        fromExit: 'guard',
        y: 26,
        color: 'var(--sr-teal, #0d9488)',
        title: 'Claude / Anthropic',
        sub: `${fmtNum(claude?.hits)} 次 · ${fmtBytes(claude?.bytes)} · 家宽 ${claude?.guardCoveragePct ?? 100}%`,
      },
      {
        key: 'dst-ai-other',
        fromExit: 'guard',
        y: 96,
        color: '#0d9488',
        title: 'ChatGPT · Google Gemini AI',
        sub: `${fmtNum(ogHits)} 次 · ${fmtBytes(ogBytes)} · 100% 锁死家宽`,
      },
      {
        key: 'dst-fast',
        fromExit: 'fast',
        y: 168,
        color: 'var(--primary)',
        title: '海外极速 · GitHub / Google / CDN',
        sub: `极速承载 ${fmtBytes(props.fastBytes)} · ${fmtNum(props.fastHits)} 次`,
      },
      {
        key: 'dst-cn',
        fromExit: 'direct',
        y: 240,
        color: 'var(--chart-4, #6d4fc2)',
        title: '国内直连 · 飞书 / 微信 / 内网',
        sub: `直连 ${fmtBytes(props.directBytes)} · ${fmtNum(props.directHits)} 次`,
      },
      {
        key: 'dst-audit',
        fromExit: 'reject',
        y: 312,
        color: 'var(--sr-amber, #d97706)',
        title: '风控遥测审计 & 自动回拉',
        sub: `高危偏离 ${props.deviationHighRisk} 次 · 规则闭环守护`,
      },
    ]
  }, [props.aiList, props.fastBytes, props.fastHits, props.directBytes, props.directHits, props.deviationHighRisk])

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
            在线 {fleet.onlineDevices}/{fleet.totalDevices} 台桌面终端 · {fleet.activeClients}/{fleet.totalClients} 订阅活跃 ·{' '}
            {props.isAdmin ? '管理员全局视角' : `@${props.username}`}
          </span>
        </div>

        <div className={s.headerRight}>
          {fleet.desktopDevices.length > 0 && (
            <Select value={activeLiveDevId} onValueChange={setSelectedLiveDevId}>
              <SelectTrigger
                size='sm'
                aria-label='切换当前实时连接抓流终端'
                className='h-8 w-auto min-w-[205px] max-w-[290px] rounded-[9px] border-border bg-card/90 px-2.5 text-xs font-semibold text-foreground shadow-xs hover:border-primary/60'
              >
                <SelectValue placeholder='选择实时抓流终端' />
              </SelectTrigger>
              <SelectContent
                align='end'
                className='z-[120] min-w-[240px] rounded-[11px] border-border/80 bg-popover/95 shadow-xl backdrop-blur-md'
              >
                {fleet.desktopDevices.map((d) => (
                  <SelectItem key={d.id} value={d.id} className='text-xs font-medium'>
                    <span className='inline-flex items-center gap-1.5'>
                      <span
                        className={`inline-block size-2 shrink-0 rounded-full ${
                          d.online ? 'bg-emerald-500' : 'bg-muted-foreground/45'
                        }`}
                      />
                      <span className='truncate'>聚焦抓流：{d.label}</span>
                      <span className='text-[11px] text-muted-foreground'>({d.version || '旧版'})</span>
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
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
            <span>落地出口实时吞吐 (VPS)</span>
            <Activity className='size-3.5 text-primary' />
          </span>
          <span className={s.kpiValue} style={{ color: 'var(--primary)' }}>
            ↓ {fmtRate(hostRx)}
          </span>
          <span className={s.kpiSub}>
            ↑ {fmtRate(hostTx)} · 订阅汇总 ↓{fmtRate(fleet.subRateDown)} · 活跃 {hostConns} TCP · CPU {hostCpu.toFixed(1)}%
          </span>
        </div>

        <div className={s.kpiCard}>
          <span className={s.kpiLabel}>
            <span>全车队终端与近窗流量</span>
            <Laptop className='size-3.5 text-emerald-600 dark:text-emerald-400' />
          </span>
          <span className={s.kpiValue}>
            {fleet.onlineDevices} <span className='text-sm font-semibold text-muted-foreground'>/ {fleet.totalDevices} 桌面在线</span>
          </span>
          <span className={s.kpiSub}>
            近窗全网累计 {fmtBytes(fleet.windowFleetBytes)} · 域名采样 {fmtBytes(props.guardBytes + props.fastBytes + props.directBytes)}
          </span>
        </div>

        <div className={s.kpiCard}>
          <span className={s.kpiLabel}>
            <span>三轨分流占比（域名遥测）</span>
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
            {exitIP} · {props.latestGrade || '原生住宅'} · {props.latestDnsblText}
          </span>
        </div>

        <div className={s.kpiCard}>
          <span className={s.kpiLabel}>
            <span>AI 护航 · 聚焦终端实时流</span>
            <Cpu className='size-3.5 text-amber-600 dark:text-amber-400' />
          </span>
          <span className={s.kpiValue} style={{ color: 'var(--sr-teal, #0d9488)' }}>
            {props.aiGuardPct === null ? '—' : `${props.aiGuardPct}%`}
          </span>
          <span className={s.kpiSub}>
            {activeLiveDev?.label || '终端'} 活跃 {liveTrackStats.total} 条 (家宽 {liveTrackStats.guard} / 极速 {liveTrackStats.fast} / 直连 {liveTrackStats.direct})
          </span>
        </div>
      </section>

      {/* ==================== 3. Centerpiece Full-Width 5-Stage End-to-End Physical Topology ==================== */}
      <section className={s.panel}>
        <div className={s.panelHead}>
          <span className={s.panelTitle}>
            <Radar className='size-4 text-primary' />
            全网入→出五级真实转发拓扑（终端入口 → 双轨调度内核 → 四轨物理路径 → 出口落地 → 目标服务生态）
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
              国内直连（跳过中转）
            </span>
            <span className={s.legendDot}>
              <span className={s.legendSwatch} style={{ background: 'var(--sr-amber, #d97706)' }} />
              网络锁拦截/自愈
            </span>
          </div>
        </div>

        <div className={s.topoStage}>
          <svg className={s.topoSvg} viewBox='0 0 1440 378' preserveAspectRatio='xMidYMid meet'>
            <defs>
              <linearGradient id='nocG' x1='0' y1='0' x2='1' y2='0'>
                <stop offset='0%' stopColor='#0d9488' stopOpacity='0.85' />
                <stop offset='100%' stopColor='#10b981' stopOpacity='0.95' />
              </linearGradient>
              <linearGradient id='nocF' x1='0' y1='0' x2='1' y2='0'>
                <stop offset='0%' stopColor='#1f6f8b' stopOpacity='0.85' />
                <stop offset='100%' stopColor='#0284c7' stopOpacity='0.95' />
              </linearGradient>
              <linearGradient id='nocD' x1='0' y1='0' x2='1' y2='0'>
                <stop offset='0%' stopColor='#6d4fc2' stopOpacity='0.78' />
                <stop offset='100%' stopColor='#8b5cf6' stopOpacity='0.92' />
              </linearGradient>
              <linearGradient id='nocW' x1='0' y1='0' x2='1' y2='0'>
                <stop offset='0%' stopColor='#d97706' stopOpacity='0.82' />
                <stop offset='100%' stopColor='#ef4444' stopOpacity='0.92' />
              </linearGradient>
            </defs>

            {/* Stage Column Headers */}
            {[
              { x: 114, t: '① 全网终端与订阅入口' },
              { x: 386, t: '② 双轨自愈调度引擎' },
              { x: 674, t: '③ 四轨物理传输路径' },
              { x: 988, t: '④ 出口落地节点' },
              { x: 1309, t: '⑤ 目标服务终点' },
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

            {/* Beams: Stage 1 (Ingress) -> Stage 2 (Core Reactor) — Zero crossing! */}
            {topoIngress.map((dev, di) => {
              const dy = 52 + di * 68
              const dPath = `M 218 ${dy} C 258 ${dy}, 264 190, 296 190`
              const hot = !hoverStageKey || hoverStageKey === dev.id
              return (
                <g key={`b1-${dev.id}`}>
                  <path
                    d={dPath}
                    className={s.streamBase}
                    stroke={dev.online ? 'url(#nocF)' : 'var(--border)'}
                    strokeOpacity={dev.online ? (hot ? 0.44 : 0.12) : 0.45}
                    strokeWidth={dev.online ? 4.4 : 1.5}
                  />
                  {dev.online && (
                    <path
                      d={dPath}
                      className={dev.rateUp + dev.rateDown > 2048 ? s.particleFast : s.particleMid}
                      stroke='var(--primary)'
                      strokeOpacity={hot ? 0.95 : 0.16}
                      strokeWidth='2.3'
                    />
                  )}
                </g>
              )
            })}

            {/* Beams: Stage 2 (Core) -> Stage 3 (Physical Paths) -> Stage 4 (Egress Nodes) — Parallel aligned! */}
            {topoPaths.map((pt, idx) => {
              const cy = pt.y + 27
              const sy = 158 + idx * 21
              const dCoreToPath = `M 476 ${sy} C 516 ${sy}, 524 ${cy}, 562 ${cy}`
              const dPathToExit = `M 786 ${cy} L 876 ${cy}`
              const grad =
                pt.key === 'guard'
                  ? 'url(#nocG)'
                  : pt.key === 'fast'
                    ? 'url(#nocF)'
                    : pt.key === 'direct'
                      ? 'url(#nocD)'
                      : 'url(#nocW)'
              const hot = !hoverStageKey || hoverStageKey === `track:${pt.key}`
              return (
                <g key={`b23-${pt.key}`}>
                  <path
                    d={dCoreToPath}
                    className={s.streamBase}
                    stroke={grad}
                    strokeOpacity={pt.active ? (hot ? 0.46 : 0.13) : 0.14}
                    strokeWidth={pt.active ? (pt.key === 'reject' ? 3.5 : 6.8) : 2}
                  />
                  <path
                    d={dPathToExit}
                    className={s.streamBase}
                    stroke={grad}
                    strokeOpacity={pt.active ? (hot ? 0.46 : 0.13) : 0.14}
                    strokeWidth={pt.active ? (pt.key === 'reject' ? 3.5 : 6.8) : 2}
                  />
                  {pt.active && (
                    <>
                      <path
                        d={dCoreToPath}
                        className={pt.key === 'fast' ? s.particleFast : pt.key === 'direct' ? s.particleSlow : s.particleMid}
                        stroke={pt.color}
                        strokeOpacity={hot ? 1 : 0.18}
                        strokeWidth='2.5'
                      />
                      <path
                        d={dPathToExit}
                        className={pt.key === 'fast' ? s.particleFast : pt.key === 'direct' ? s.particleSlow : s.particleMid}
                        stroke={pt.color}
                        strokeOpacity={hot ? 1 : 0.18}
                        strokeWidth='2.5'
                      />
                    </>
                  )}
                </g>
              )
            })}

            {/* Beams: Stage 4 (Egress) -> Stage 5 (Destinations) */}
            {topoDestinations.map((dst) => {
              const ex = topoPaths.find((x) => x.key === dst.fromExit) || topoPaths[0]
              const sy = ex.y + 27
              const dy = dst.y + 25
              const dPath = `M 1100 ${sy} C 1142 ${sy}, 1148 ${dy}, 1188 ${dy}`
              const hot = !hoverStageKey || hoverStageKey === `track:${ex.key}` || hoverStageKey === dst.key
              return (
                <g key={`b4-${dst.key}`}>
                  <path
                    d={dPath}
                    className={s.streamBase}
                    stroke={dst.color}
                    strokeOpacity={hot ? 0.40 : 0.10}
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

            {/* Stage 1 Cards: Ingress Devices & Active Subscriptions */}
            {topoIngress.map((dev, di) => {
              const cy = 52 + di * 68
              const selected = dev.id === activeLiveDevId
              const subLine = dev.online
                ? dev.hasOwnRate && dev.rateDown + dev.rateUp > 0
                  ? `${dev.region || '在线'} · ↓${fmtRate(dev.rateDown)}`
                  : dev.todayBytes > 0
                    ? `${dev.region || '在线'} · 今日 ${fmtBytes(dev.todayBytes)}`
                    : `${dev.region || '在线'} · ${dev.delay > 0 ? `${dev.delay}ms` : '在线'}`
                : `离线 · 累计 ${fmtBytes(dev.totalBytes)}`
              return (
                <g
                  key={dev.id}
                  style={{ cursor: dev.kind === 'device' ? 'pointer' : 'default' }}
                  onMouseEnter={() => setHoverStageKey(dev.id)}
                  onMouseLeave={() => setHoverStageKey('')}
                  onClick={() => {
                    if (dev.kind === 'device') setSelectedLiveDevId(dev.id)
                  }}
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
                    {subLine}
                  </text>
                </g>
              )
            })}

            {/* Stage 2: CloudRealm Dual-Track Core Reactor */}
            <g>
              <circle
                cx='386'
                cy='190'
                r='102'
                fill='none'
                stroke='var(--primary)'
                strokeOpacity='0.22'
                strokeWidth='1.3'
                strokeDasharray='8 8'
                className={s.radarRingOuter}
              />
              <circle
                cx='386'
                cy='190'
                r='86'
                fill='none'
                stroke='var(--sr-teal, #0d9488)'
                strokeOpacity='0.28'
                strokeWidth='1.3'
                strokeDasharray='4 10'
                className={s.radarRingInner}
              />
              <rect
                x='296'
                y='122'
                width='180'
                height='136'
                rx='20'
                fill='var(--sr-surface, var(--card))'
                stroke='var(--primary)'
                strokeOpacity='0.68'
                strokeWidth='1.8'
              />
              <text x='386' y='149' textAnchor='middle' fill='var(--primary)' fontSize='10.5' fontWeight='800' letterSpacing='0.08em'>
                CLOUDREALM CORE
              </text>
              <text x='386' y='174' textAnchor='middle' fill='var(--foreground)' fontSize='15.5' fontWeight='800'>
                双轨自愈调度引擎
              </text>
              <text x='386' y='196' textAnchor='middle' fill='var(--sr-teal, #0d9488)' fontSize='11' fontWeight='700'>
                落地 ↓{fmtRate(hostRx)} · ↑{fmtRate(hostTx)}
              </text>
              <text x='386' y='217' textAnchor='middle' fill='var(--foreground)' fontSize='10.2' fontWeight='600'>
                聚焦 {activeLiveDev?.label ? activeLiveDev.label.slice(0, 11) : '终端'} · {liveTrackStats.total} 条
              </text>
              <text x='386' y='238' textAnchor='middle' fill='var(--muted-foreground)' fontSize='9.8' fontWeight='600'>
                SSFP 抗指纹 · Fail-Closed · 网络锁
              </text>
            </g>

            {/* Stage 3 (Transport Paths) + Stage 4 (Egress Nodes) */}
            {topoPaths.map((pt) => (
              <g
                key={pt.key}
                style={{ cursor: 'pointer' }}
                onMouseEnter={() => setHoverStageKey(`track:${pt.key}`)}
                onMouseLeave={() => setHoverStageKey('')}
                onClick={() =>
                  setTrackFilter(trackFilter === pt.key ? 'all' : (pt.key as 'guard' | 'fast' | 'direct' | 'reject'))
                }
              >
                {/* Stage 3 Card: Physical Path */}
                <rect
                  x='562'
                  y={pt.y}
                  width='224'
                  height='54'
                  rx='11'
                  fill='var(--sr-surface, var(--card))'
                  stroke={pt.color}
                  strokeOpacity={trackFilter === pt.key ? 1 : 0.45}
                  strokeWidth={trackFilter === pt.key ? 1.8 : 1.15}
                />
                <circle cx='577' cy={pt.y + 18} r='3.8' fill={pt.color} />
                <text x='587' y={pt.y + 22} fill='var(--foreground)' fontSize='11.8' fontWeight='700'>
                  {pt.pathTitle}
                </text>
                <text x='575' y={pt.y + 41} fill='var(--muted-foreground)' fontSize='10.1' fontWeight='600'>
                  {pt.pathSub.length > 28 ? pt.pathSub.slice(0, 27) + '…' : pt.pathSub}
                </text>

                {/* Stage 4 Card: Egress Node */}
                <rect
                  x='876'
                  y={pt.y}
                  width='224'
                  height='54'
                  rx='11'
                  fill='var(--sr-surface, var(--card))'
                  stroke={pt.color}
                  strokeOpacity={trackFilter === pt.key ? 1 : 0.48}
                  strokeWidth={trackFilter === pt.key ? 1.8 : 1.2}
                />
                <circle cx='891' cy={pt.y + 18} r='4' fill={pt.color} />
                <text x='901' y={pt.y + 22} fill='var(--foreground)' fontSize='11.8' fontWeight='700'>
                  {pt.exitTitle}
                </text>
                <text x='889' y={pt.y + 41} fill='var(--muted-foreground)' fontSize='10.1' fontWeight='600'>
                  {pt.exitSub}
                </text>
              </g>
            ))}

            {/* Stage 5 Cards: Destination Services */}
            {topoDestinations.map((dst) => (
              <g
                key={dst.key}
                onMouseEnter={() => setHoverStageKey(dst.key)}
                onMouseLeave={() => setHoverStageKey('')}
              >
                <rect
                  x='1188'
                  y={dst.y}
                  width='242'
                  height='50'
                  rx='11'
                  fill='var(--sr-surface, var(--card))'
                  stroke={dst.color}
                  strokeOpacity='0.44'
                  strokeWidth='1.1'
                />
                <circle cx='1202' cy={dst.y + 17} r='3.8' fill={dst.color} />
                <text x='1212' y={dst.y + 21} fill='var(--foreground)' fontSize='11.5' fontWeight='700'>
                  {dst.title}
                </text>
                <text x='1200' y={dst.y + 39} fill='var(--muted-foreground)' fontSize='10' fontWeight='600'>
                  {dst.sub}
                </text>
              </g>
            ))}
          </svg>
        </div>
      </section>

      {/* ==================== 4. Bottom 3-Column Live Operational Deck ==================== */}
      <section className={s.bottomGrid}>
        {/* Col 1: Live End-to-End Request Stream (internal tunnels filtered out!) */}
        <div className={s.panel}>
          <div className={s.panelHead}>
            <span className={s.panelTitle}>
              <Radio className={`size-4 text-emerald-600 dark:text-emerald-400 ${connsFetching ? 'animate-pulse' : ''}`} />
              {streamMode === 'live'
                ? `聚焦实时连接流 · ${activeLiveDev?.label || '在线终端'} (${displayLiveConns.length})`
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

          <div className={s.streamColHead}>
            <span>轨道</span>
            <span>目标域名 / 进程与规则</span>
            <span>转发链路</span>
            <span>最终出口 IP</span>
            <span className='text-right'>流量</span>
          </div>

          <div className={s.streamList}>
            {streamMode === 'live' ? (
              displayLiveConns.length === 0 ? (
                <div className={s.emptyHint}>
                  正在从 {activeLiveDev?.label || '在线设备'} 拉取实时活跃连接（已自动过滤内部外层隧道连接）
                </div>
              ) : (
                displayLiveConns.map((c) => {
                  const tk = classifyConnTrack(c)
                  const chains = c.chains || []
                  const leafRaw = chains[0] || ''
                  const leafClean = formatRelayCompact(
                    leafRaw.replace(/\s*→\s*SSFP.*$/i, ''),
                    22,
                  )
                  const chainDisplay =
                    tk === 'direct'
                      ? 'DIRECT · 零绕路'
                      : tk === 'reject'
                        ? 'REJECT · 网络锁拦截'
                        : tk === 'guard'
                          ? `${chains.some((x) => x.toUpperCase().includes('SSFP')) ? 'SSFP · ' : ''}${leafClean || formatRelayCompact(activeLiveDev?.node || '固定家宽', 22)}`
                          : `SR-FAST → ${leafClean || '单跳节点'}`
                  const egressLabel =
                    tk === 'guard'
                      ? activeLiveDev?.exitIP || exitIP || '固定家宽'
                      : tk === 'direct'
                        ? activeLiveDev?.localIP || activeLiveDev?.isp || '本机宽带直出'
                        : tk === 'fast'
                          ? `单跳 · ${formatRelayCompact(leafRaw, 14) || '机场出口'}`
                          : '已阻断'
                  const egressTitle =
                    tk === 'guard'
                      ? `固定家宽最终出口 IP：${egressLabel}（经 ${leafRaw || activeLiveDev?.node || '中转'} 落地）`
                      : tk === 'direct'
                        ? `本机宽带直出出口：${egressLabel}${activeLiveDev?.region ? ` (${activeLiveDev.region} ${activeLiveDev.isp})` : ''}`
                        : tk === 'fast'
                          ? `极速单跳出口节点：${cleanRelayName(leafRaw)}${c.dstIp ? ` → 目标 ${c.dstIp}` : ''}`
                          : '网络锁已拦截偏离流量'
                  const showDstIp = Boolean(c.dstIp && c.host && c.dstIp !== c.host)
                  return (
                    <div key={c.id} className={s.streamRow}>
                      <span className={s.trackChip} data-track={tk}>
                        {tk === 'guard' ? '固定家宽' : tk === 'fast' ? '极速单跳' : tk === 'direct' ? '国内直连' : '已拦截'}
                      </span>
                      <div className='min-w-0 leading-snug'>
                        <div className='truncate font-mono font-bold text-foreground'>
                          {c.host || c.dstIp}
                          {c.dstPort ? <span className='text-muted-foreground'>:{c.dstPort}</span> : null}
                          {showDstIp ? (
                            <span className='ml-1.5 text-[10px] font-normal text-muted-foreground'>
                              ({c.dstIp})
                            </span>
                          ) : null}
                        </div>
                        <div className='truncate text-[10.5px] text-muted-foreground'>
                          {c.process || '系统进程'} · {c.rule || '智能分流'}
                          {c.rulePayload ? `(${c.rulePayload})` : ''}
                        </div>
                      </div>
                      <div className='truncate font-mono text-[10.5px] text-primary' title={chains.slice().reverse().join(' → ')}>
                        {chainDisplay}
                      </div>
                      <div className={s.egressChip} data-track={tk} title={egressTitle}>
                        {egressLabel}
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
                  <div className='min-w-0 leading-snug'>
                    <div className='truncate font-mono font-bold text-foreground'>{d.host}</div>
                    <div className='truncate text-[10.5px] text-muted-foreground'>
                      {(d.processes || []).slice(0, 3).join(', ') || '多进程'} · {d.lastRule || '智能分流'}
                    </div>
                  </div>
                  <div className='truncate font-mono text-[10.5px] text-muted-foreground'>
                    {fmtNum(d.hitCount)} 次采样
                  </div>
                  <div className={s.egressChip} data-track={d.track}>
                    {d.track === 'guard' ? exitIP : '单跳直出'}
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

        {/* Col 2: Full Fleet Devices + Subscription-Only Members Live Matrix */}
        <div className={s.panel}>
          <div className={s.panelHead}>
            <span className={s.panelTitle}>
              <Laptop className='size-4 text-primary' />
              全车队终端与订阅 ({fleet.onlineDevices}/{fleet.totalDevices} 桌面 · {fleet.entries.length} 总项)
            </span>
            <span className='text-[11px] text-muted-foreground'>点击桌面端切换抓流</span>
          </div>
          <div className={s.fleetList}>
            {fleet.entries.length === 0 ? (
              <div className={s.emptyHint}>正在同步全车队终端列表…</div>
            ) : (
              fleet.entries.map((d) => (
                <button
                  key={d.id}
                  type='button'
                  className={s.fleetRow}
                  data-active={d.id === activeLiveDevId}
                  onClick={() => {
                    if (d.kind === 'device') setSelectedLiveDevId(d.id)
                  }}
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
                      {d.online
                        ? d.hasOwnRate && d.rateDown + d.rateUp > 0
                          ? `↓${fmtRate(d.rateDown)}`
                          : d.todayBytes > 0
                            ? `今日 ${fmtBytes(d.todayBytes)}`
                            : '在线'
                        : '离线'}
                    </span>
                  </div>
                  <div className='flex items-center justify-between gap-2 text-[10.5px] text-muted-foreground'>
                    <span className='truncate' title={d.node}>
                      {d.kind === 'sub_only'
                        ? `近窗流量 ${fmtBytes(d.totalBytes)}`
                        : `中转：${formatRelayCompact(d.node, 22)}${d.delay > 0 ? ` (${d.delay}ms)` : ''}`}
                    </span>
                    <span className='shrink-0 font-mono'>
                      {d.version || '旧版'} · {d.engineMode === 'builtin' ? '内置' : d.engineMode === 'external' ? '外部' : '订阅'}
                    </span>
                  </div>
                  {(d.region || d.meshIp || d.todayBytes > 0) && (
                    <div className='flex items-center justify-between gap-2 text-[10px] text-muted-foreground'>
                      <span className='truncate'>
                        {d.region} {d.isp}
                        {d.todayBytes > 0 && d.hasOwnRate && d.rateDown + d.rateUp > 0 ? ` · 今日 ${fmtBytes(d.todayBytes)}` : ''}
                      </span>
                      {d.meshIp && <span className='font-mono text-emerald-600 dark:text-emerald-400'>Mesh {d.meshIp}</span>}
                    </div>
                  )}
                </button>
              ))
            )}
          </div>
        </div>

        {/* Col 3: Smart Auto-Scaled Live Throughput Pulse Waveform + Active Alerts & Audit Feed */}
        <div className={s.panel}>
          <div className={s.panelHead}>
            <span className={s.panelTitle}>
              <Activity className='size-4 text-emerald-600 dark:text-emerald-400' />
              落地出口实时脉冲
            </span>
            <div className='flex items-center gap-1.5'>
              <span className='font-mono text-[10.5px] font-semibold text-primary'>
                峰值 {wavePeakKB.toFixed(0)} KB/s
              </span>
              <div className={s.segRow}>
                <button
                  type='button'
                  className={s.segBtn}
                  data-active={waveWindow === 'recent'}
                  onClick={() => setWaveWindow('recent')}
                >
                  近30点
                </button>
                <button
                  type='button'
                  className={s.segBtn}
                  data-active={waveWindow === 'all'}
                  onClick={() => setWaveWindow('all')}
                >
                  全量
                </button>
              </div>
            </div>
          </div>

          <div className={s.waveBox}>
            {waveData.length > 1 ? (
              <ResponsiveContainer width='100%' height='100%'>
                <AreaChart data={waveData} margin={{ top: 6, right: 4, left: -14, bottom: 0 }}>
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
                  <YAxis domain={[0, waveYMax]} tick={{ fontSize: 10, fill: 'var(--muted-foreground)' }} width={46} />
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
            {props.recentEvents.slice(0, 18).map((ev, i) => (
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
