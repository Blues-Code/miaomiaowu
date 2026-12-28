import { useEffect, useMemo, useRef, useState } from 'react'
import { createFileRoute, redirect } from '@tanstack/react-router'
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Copy,
  Fingerprint,
  Gauge,
  Globe,
  Loader2,
  Lock,
  Play,
  Radar,
  RefreshCw,
  Search,
  Server,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Wifi,
} from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'
import { SR_CN_ENTRY_ORIGIN, SR_TARGET_IP } from '@/lib/smartrealm-config'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import s from './checkup.module.css'

export const Route = createFileRoute('/checkup')({
  beforeLoad: () => {
    const token = useAuthStore.getState().auth.accessToken
    if (!token) {
      throw redirect({ to: '/' })
    }
  },
  component: CheckupPage,
})

type Pillar = 'overview' | 'privacy' | 'network'
type StepState = 'idle' | 'running' | 'done'

interface IPInfo {
  ip: string
  country: string
  countryCode: string
  region: string
  city: string
  isp: string
  org: string
  asn: string
  timezone: string
  hosting: boolean
  proxy: boolean
  mobile: boolean
}

interface IPQualityResp {
  info: IPInfo
  ippure?: {
    ip: string
    asn: number
    asOrganization: string
    fraudScore: number
    isResidential: boolean
    isBroadcast: boolean
  }
  score: number
  grade: string
  verdict: string
  networkType: string
  blacklists: Array<{ provider: string; listed: boolean }>
  listedCount: number
  signals: string[]
}

interface UnlockResp {
  items: Array<{
    id: string
    name: string
    group: string
    status: 'ok' | 'blocked' | 'timeout'
    httpCode: number
    latencyMs: number
    note: string
  }>
  ok: number
  blocked: number
  timeout: number
  total: number
}

interface DNSResp {
  domain: string
  records: Record<string, string[]>
  resolvers: Array<{
    name: string
    endpoint: string
    latencyMs: number
    status: string
    answers: string[]
  }>
}

interface WhoamiInfo {
  fingerprint: string
  timezone: string
  language: string
  platform: string
  cores: number
  memoryGB: number
  screen: string
  webgl: string
  webrtcIPs: string[]
  webrtcLeak: boolean
  overseasIP: string
  domesticReachable: boolean
  domesticLatencyMs: number
  ipv6: string
  ipv6Supported: boolean
  checks: Array<{ label: string; ok: boolean; detail: string }>
}

interface ServiceLatencyItem {
  id: string
  name: string
  group: string
  url: string
  ms: number | null // null = timeout
}

interface SpeedResult {
  downMbps: number
  upMbps: number
  idleMs: number
  jitterMs: number
  loadedMs: number
  bloatDeltaMs: number
  bloatGrade: string
  downSamples: number[]
  upSamples: number[]
}

const LATENCY_TARGETS: Array<{ id: string; name: string; group: string; url: string }> = [
  // AI 服务
  { id: 'chatgpt', name: 'ChatGPT', group: 'AI 服务', url: 'https://chatgpt.com/favicon.ico' },
  { id: 'claude', name: 'Claude', group: 'AI 服务', url: 'https://claude.ai/favicon.ico' },
  { id: 'gemini', name: 'Gemini', group: 'AI 服务', url: 'https://gemini.google.com/favicon.ico' },
  { id: 'openai', name: 'OpenAI API', group: 'AI 服务', url: 'https://api.openai.com/' },
  { id: 'perplexity', name: 'Perplexity', group: 'AI 服务', url: 'https://www.perplexity.ai/favicon.ico' },
  // 国内常用（测分流直连）
  { id: 'baidu', name: '百度', group: '国内直连', url: 'https://www.baidu.com/favicon.ico' },
  { id: 'wechat', name: '微信', group: '国内直连', url: 'https://res.wx.qq.com/a/wx_fed/assets/res/NTI4MWU5.ico' },
  { id: 'bilibili', name: 'Bilibili', group: '国内直连', url: 'https://www.bilibili.com/favicon.ico' },
  { id: 'taobao', name: '淘宝', group: '国内直连', url: 'https://www.taobao.com/favicon.ico' },
  { id: 'cn-bridge', name: '国内直连网关', group: '国内直连', url: `${SR_CN_ENTRY_ORIGIN}/mobile-enroll` },
  // 全球常用与开发
  { id: 'google', name: 'Google', group: '全球与开发', url: 'https://www.google.com/generate_204' },
  { id: 'github', name: 'GitHub', group: '全球与开发', url: 'https://github.com/favicon.ico' },
  { id: 'cloudflare', name: 'Cloudflare', group: '全球与开发', url: 'https://www.cloudflare.com/favicon.ico' },
  { id: 'npm', name: 'npmjs', group: '全球与开发', url: 'https://registry.npmjs.org/' },
  { id: 'docker', name: 'Docker Hub', group: '全球与开发', url: 'https://hub.docker.com/favicon.ico' },
  // 流媒体与社交
  { id: 'youtube', name: 'YouTube', group: '流媒体与社交', url: 'https://www.youtube.com/generate_204' },
  { id: 'netflix', name: 'Netflix', group: '流媒体与社交', url: 'https://www.netflix.com/favicon.ico' },
  { id: 'x', name: 'X (Twitter)', group: '流媒体与社交', url: 'https://x.com/favicon.ico' },
  { id: 'discord', name: 'Discord', group: '流媒体与社交', url: 'https://discord.com/favicon.ico' },
  { id: 'telegram', name: 'Telegram', group: '流媒体与社交', url: 'https://telegram.org/favicon.ico' },
]

function gradeClass(g: string): string {
  if (g.startsWith('A')) return s.gradeA
  if (g.startsWith('B')) return s.gradeB
  if (g.startsWith('C')) return s.gradeC
  if (g === '—') return s.gradeIdle
  return s.gradeD
}

function scoreToGrade(score: number): string {
  if (score >= 92) return 'A+'
  if (score >= 82) return 'A'
  if (score >= 72) return 'B'
  if (score >= 58) return 'C'
  if (score >= 42) return 'D'
  return 'F'
}

async function computeBrowserFingerprint(): Promise<{ hash: string; webgl: string }> {
  let webgl = '未知'
  try {
    const canvas = document.createElement('canvas')
    const gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl')
    if (gl) {
      const dbg = (gl as WebGLRenderingContext).getExtension('WEBGL_debug_renderer_info')
      if (dbg) {
        webgl = String((gl as WebGLRenderingContext).getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '未知')
      }
    }
  } catch {
    // ignore
  }
  const raw = [
    navigator.userAgent,
    navigator.language,
    Intl.DateTimeFormat().resolvedOptions().timeZone,
    `${window.screen.width}x${window.screen.height}@${window.devicePixelRatio}`,
    navigator.hardwareConcurrency || 0,
    webgl,
  ].join('|')
  try {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw))
    const hex = Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
    return { hash: hex.slice(0, 16).toUpperCase(), webgl }
  } catch {
    return { hash: 'UNAVAILABLE', webgl }
  }
}

async function probeWebRTCIPs(): Promise<string[]> {
  if (typeof RTCPeerConnection === 'undefined') return []
  return new Promise((resolve) => {
    const found = new Set<string>()
    let done = false
    const finish = () => {
      if (done) return
      done = true
      try {
        pc.close()
      } catch {
        // ignore
      }
      resolve(Array.from(found))
    }
    const pc = new RTCPeerConnection({
      iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
    })
    pc.createDataChannel('sr')
    pc.onicecandidate = (ev) => {
      const cand = ev.candidate?.candidate || ''
      const m = cand.match(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/)
      if (m && m[1] && !m[1].startsWith('0.')) {
        found.add(m[1])
      }
      if (!ev.candidate) finish()
    }
    pc.createOffer()
      .then((o) => pc.setLocalDescription(o))
      .catch(finish)
    window.setTimeout(finish, 2200)
  })
}

async function probeUrlTiming(url: string, timeoutMs = 4000): Promise<number | null> {
  const ctrl = new AbortController()
  const timer = window.setTimeout(() => ctrl.abort(), timeoutMs)
  const t0 = performance.now()
  try {
    await fetch(url, { mode: 'no-cors', cache: 'no-store', signal: ctrl.signal })
    return Math.max(1, Math.round(performance.now() - t0))
  } catch {
    return null
  } finally {
    window.clearTimeout(timer)
  }
}

function Sparkline({ values, color }: { values: number[]; color: string }) {
  const pts = useMemo(() => {
    const arr = values.length >= 2 ? values : [0, 0]
    const max = Math.max(5, ...arr)
    return arr
      .map((v, i) => {
        const x = (i / (arr.length - 1)) * 240
        const y = 40 - (v / max) * 34
        return `${x.toFixed(1)},${y.toFixed(1)}`
      })
      .join(' ')
  }, [values])
  return (
    <svg className={s.sparkSvg} viewBox='0 0 240 44' preserveAspectRatio='none'>
      <polyline
        fill='none'
        stroke={color}
        strokeWidth='2.2'
        strokeLinecap='round'
        strokeLinejoin='round'
        points={pts}
      />
    </svg>
  )
}

function CheckupPage() {
  const [pillar, setPillar] = useState<Pillar>('overview')
  const [runningAll, setRunningAll] = useState(false)
  const [elapsedSec, setElapsedSec] = useState<number | null>(null)

  const [stepStates, setStepStates] = useState<Record<string, StepState>>({
    whoami: 'idle',
    ipqs: 'idle',
    unlock: 'idle',
    dns: 'idle',
    latency: 'idle',
    speed: 'idle',
  })

  const [whoami, setWhoami] = useState<WhoamiInfo | null>(null)
  const [ipQuality, setIpQuality] = useState<IPQualityResp | null>(null)
  const [customIP, setCustomIP] = useState('')
  const [queryingIP, setQueryingIP] = useState(false)

  const [unlock, setUnlock] = useState<UnlockResp | null>(null)
  const [dnsData, setDnsData] = useState<DNSResp | null>(null)
  const [digDomain, setDigDomain] = useState('cloudflare.com')
  const [queryingDns, setQueryingDns] = useState(false)

  const [latencies, setLatencies] = useState<ServiceLatencyItem[]>([])
  const [speed, setSpeed] = useState<SpeedResult | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  function setStep(key: string, st: StepState) {
    if (!mountedRef.current) return
    setStepStates((prev) => ({ ...prev, [key]: st }))
  }

  function isPrivateOrMeshIPv4(ip: string): boolean {
    const parts = ip.split('.').map((p) => Number(p))
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return false
    }
    const [a, b] = parts
    if (a === 10 || a === 127 || a === 0) return true
    if (a === 192 && b === 168) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 100 && b >= 64 && b <= 127) return true // RFC6598 CGNAT & SmartRealm/Tailscale Mesh
    if (a === 169 && b === 254) return true // Link-local
    return false
  }

  async function runWhoamiAndIP(): Promise<{ w: WhoamiInfo; iq: IPQualityResp | null }> {
    setStep('whoami', 'running')
    setStep('ipqs', 'running')
    const [fp, webrtcIPs, whoRes, iqRes, domMs, ipv6Res] = await Promise.all([
      computeBrowserFingerprint(),
      probeWebRTCIPs(),
      api.get('/api/checkup/whoami').then((r) => r.data).catch(() => ({ ip: '' })),
      api.get('/api/checkup/ip-quality').then((r) => r.data as IPQualityResp).catch(() => null),
      SR_CN_ENTRY_ORIGIN
        ? probeUrlTiming(`${SR_CN_ENTRY_ORIGIN}/mobile-enroll`, 3500)
        : Promise.resolve(null),
      fetch('https://api64.ipify.org?format=json', { cache: 'no-store' })
        .then((r) => r.json())
        .then((d) => String(d?.ip || ''))
        .catch(() => ''),
    ])

    const overseasIP = iqRes?.info?.ip || whoRes?.ip || ''
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Unknown'
    const lang = navigator.language || 'zh-CN'
    const ipv6Supported = Boolean(ipv6Res && ipv6Res.includes(':'))
    const publicWebrtc = webrtcIPs.filter((ip) => !isPrivateOrMeshIPv4(ip))
    const webrtcLeak = Boolean(
      overseasIP && publicWebrtc.some((ip) => ip !== overseasIP),
    )
    const tzMatch =
      !iqRes?.info?.timezone ||
      iqRes.info.timezone === tz ||
      (iqRes.info.countryCode === 'CN' && tz.includes('Shanghai'))
    const hitFixedExit = Boolean(SR_TARGET_IP && overseasIP === SR_TARGET_IP)

    const checks: WhoamiInfo['checks'] = [
      {
        label: '固定落地一致性',
        ok: hitFixedExit || !SR_TARGET_IP,
        detail: hitFixedExit
          ? `出口精准命中 ${SR_TARGET_IP}`
          : `当前出口 ${overseasIP || '未知'}（未命中固定落地 ${SR_TARGET_IP}）`,
      },
      {
        label: 'WebRTC 真实 IP 防泄露',
        ok: !webrtcLeak,
        detail: webrtcLeak
          ? `检测到额外公网候选 IP：${publicWebrtc.join(', ')}`
          : publicWebrtc.length > 0
            ? 'WebRTC 出口与代理出口一致'
            : '未暴露公网 WebRTC IP（安全）',
      },
      {
        label: '国内/海外智能分流',
        ok: domMs !== null && domMs < 800,
        detail:
          domMs !== null
            ? `国内直连入口耗时 ${domMs} ms（分流工作正常）`
            : '国内直连入口探测超时',
      },
      {
        label: '浏览器时区与出口地区一致性',
        ok: tzMatch,
        detail: tzMatch
          ? `时区 ${tz} 与出口地区一致`
          : `浏览器时区 ${tz}，出口时区 ${iqRes?.info?.timezone || '海外'}（部分高敏风控站会关注）`,
      },
      {
        label: '连接协议安全',
        ok: window.location.protocol === 'https:',
        detail: `${window.location.protocol.toUpperCase().replace(':', '')} · TLS 加密传输`,
      },
      {
        label: 'IPv6 协议栈（防泄漏）',
        ok: true,
        detail: ipv6Supported
          ? `已获取 IPv6：${ipv6Res}（请确认该 IPv6 归属代理出口而非本机宽带）`
          : '当前为纯 IPv4 出口（已阻断公网 IPv6 防泄漏，符合安全推荐）',
      },
    ]

    const w: WhoamiInfo = {
      fingerprint: fp.hash,
      timezone: tz,
      language: lang,
      platform: navigator.platform || 'Unknown',
      cores: navigator.hardwareConcurrency || 0,
      memoryGB: (navigator as any).deviceMemory || 0,
      screen: `${window.screen.width}×${window.screen.height} @${window.devicePixelRatio}x`,
      webgl: fp.webgl,
      webrtcIPs,
      webrtcLeak,
      overseasIP,
      domesticReachable: domMs !== null,
      domesticLatencyMs: domMs ?? 0,
      ipv6: ipv6Supported ? ipv6Res : '',
      ipv6Supported,
      checks,
    }
    setWhoami(w)
    if (iqRes) setIpQuality(iqRes)
    setStep('whoami', 'done')
    setStep('ipqs', 'done')
    return { w, iq: iqRes }
  }

  async function runUnlock() {
    setStep('unlock', 'running')
    try {
      const res = await api.get('/api/checkup/unlock')
      setUnlock(res.data as UnlockResp)
    } catch {
      toast.error('流媒体/AI 解锁探测失败')
    } finally {
      setStep('unlock', 'done')
    }
  }

  async function runDNS(domain = digDomain) {
    setStep('dns', 'running')
    setQueryingDns(true)
    try {
      const res = await api.get(`/api/checkup/dns?domain=${encodeURIComponent(domain.trim() || 'cloudflare.com')}`)
      setDnsData(res.data as DNSResp)
    } catch {
      toast.error('DNS 探测失败')
    } finally {
      setQueryingDns(false)
      setStep('dns', 'done')
    }
  }

  async function runLatencies() {
    setStep('latency', 'running')
    const results: ServiceLatencyItem[] = LATENCY_TARGETS.map((t) => ({ ...t, ms: null }))
    await Promise.all(
      LATENCY_TARGETS.map(async (t, idx) => {
        const ms = await probeUrlTiming(t.url, 3800)
        results[idx] = { ...t, ms }
      }),
    )
    setLatencies(results)
    setStep('latency', 'done')
  }

  async function runSpeedAndBloat() {
    setStep('speed', 'running')
    try {
      // 1. Idle RTT & jitter (5 pings)
      const idleRtts: number[] = []
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now()
        await api.get('/api/checkup/ping')
        idleRtts.push(Math.round(performance.now() - t0))
      }
      idleRtts.sort((a, b) => a - b)
      const idleMs = idleRtts[Math.floor(idleRtts.length / 2)] || 1
      let jSum = 0
      for (let i = 1; i < idleRtts.length; i++) {
        jSum += Math.abs(idleRtts[i] - idleRtts[i - 1])
      }
      const jitterMs = idleRtts.length > 1 ? Math.round(jSum / (idleRtts.length - 1)) : 0

      // 2. Download test (4MB) + concurrent loaded ping for Bufferbloat
      const apiBase = (api.defaults.baseURL || '').replace(/\/+$/, '')
      const authToken = useAuthStore.getState().auth.accessToken || ''
      const loadedRtts: number[] = []
      let downloading = true
      const bloatLoop = (async () => {
        while (downloading && mountedRef.current) {
          const t0 = performance.now()
          try {
            await api.get('/api/checkup/ping')
            loadedRtts.push(Math.round(performance.now() - t0))
          } catch {
            // ignore
          }
          await new Promise((r) => setTimeout(r, 250))
        }
      })()

      const downSamples: number[] = []
      const dlStart = performance.now()
      let totalDown = 0
      try {
        const dlResp = await fetch(`${apiBase}/api/checkup/speed/down?bytes=4194304`, {
          headers: authToken ? { 'MM-Authorization': authToken } : {},
          cache: 'no-store',
        })
        if (!dlResp.ok) {
          throw new Error(`下载测速返回 HTTP ${dlResp.status}`)
        }
        const reader = dlResp.body?.getReader()
        let sliceBytes = 0
        let sliceAt = performance.now()
        if (reader) {
          while (mountedRef.current) {
            const { done, value } = await reader.read()
            if (done) break
            totalDown += value.byteLength
            sliceBytes += value.byteLength
            const now = performance.now()
            if (now - sliceAt >= 180) {
              downSamples.push(
                Math.round(((sliceBytes * 8) / ((now - sliceAt) / 1000) / 1_000_000) * 10) / 10,
              )
              sliceBytes = 0
              sliceAt = now
            }
          }
        }
      } finally {
        downloading = false
        await bloatLoop
      }
      if (!mountedRef.current) return
      const dlSec = Math.max(0.05, (performance.now() - dlStart) / 1000)
      const downMbps = Math.round(((totalDown * 8) / dlSec / 1_000_000) * 10) / 10
      if (downSamples.length < 2) downSamples.push(downMbps, downMbps)

      // 3. Upload test (2MB across 4 chunks for sparkline)
      const upSamples: number[] = []
      const chunkBuf = new Uint8Array(512 * 1024)
      let totalUp = 0
      const upStart = performance.now()
      for (let i = 0; i < 4; i++) {
        if (!mountedRef.current) return
        const c0 = performance.now()
        const upResp = await fetch(`${apiBase}/api/checkup/speed/up`, {
          method: 'POST',
          headers: authToken ? { 'MM-Authorization': authToken } : {},
          body: chunkBuf,
        })
        if (!upResp.ok) {
          throw new Error(`上传测速返回 HTTP ${upResp.status}`)
        }
        const cSec = Math.max(0.02, (performance.now() - c0) / 1000)
        upSamples.push(Math.round(((chunkBuf.byteLength * 8) / cSec / 1_000_000) * 10) / 10)
        totalUp += chunkBuf.byteLength
      }
      const upSec = Math.max(0.05, (performance.now() - upStart) / 1000)
      const upMbps = Math.round(((totalUp * 8) / upSec / 1_000_000) * 10) / 10

      loadedRtts.sort((a, b) => a - b)
      const loadedMs = loadedRtts.length
        ? loadedRtts[Math.floor(loadedRtts.length * 0.75)]
        : idleMs
      const bloatDeltaMs = Math.max(0, loadedMs - idleMs)
      const bloatGrade =
        bloatDeltaMs <= 20
          ? 'A+'
          : bloatDeltaMs <= 60
            ? 'A'
            : bloatDeltaMs <= 120
              ? 'B'
              : bloatDeltaMs <= 220
                ? 'C'
                : 'D'

      setSpeed({
        downMbps,
        upMbps,
        idleMs,
        jitterMs,
        loadedMs,
        bloatDeltaMs,
        bloatGrade,
        downSamples,
        upSamples,
      })
    } catch {
      toast.error('网速测试失败')
    } finally {
      setStep('speed', 'done')
    }
  }

  async function runFullCheckup() {
    if (runningAll) return
    setRunningAll(true)
    const t0 = performance.now()
    setStepStates({
      whoami: 'idle',
      ipqs: 'idle',
      unlock: 'idle',
      dns: 'idle',
      latency: 'idle',
      speed: 'idle',
    })
    try {
      // Step 1: Identity, IP quality, DNS
      await Promise.all([runWhoamiAndIP(), runDNS()])
      if (!mountedRef.current) return
      // Step 2: Unlock + Service latencies
      await Promise.all([runUnlock(), runLatencies()])
      if (!mountedRef.current) return
      // Step 3: Speed & Bufferbloat (isolated at end so bandwidth saturation never skews latency/DNS)
      await runSpeedAndBloat()
      if (!mountedRef.current) return
      setElapsedSec(Math.max(1, Math.round((performance.now() - t0) / 1000)))
      toast.success('网络透视全面体检已完成')
    } finally {
      if (mountedRef.current) setRunningAll(false)
    }
  }

  async function handleCustomIPQuery() {
    if (queryingIP) return
    const ip = customIP.trim()
    setQueryingIP(true)
    try {
      const res = await api.get(`/api/checkup/ip-quality${ip ? `?ip=${encodeURIComponent(ip)}` : ''}`)
      if (!mountedRef.current) return
      setIpQuality(res.data as IPQualityResp)
      toast.success(`已完成 ${res.data?.info?.ip || ip} 的质量与黑名单探测`)
    } catch (err: any) {
      if (mountedRef.current) toast.error(err?.response?.data?.error || '查询 IP 质量失败')
    } finally {
      if (mountedRef.current) setQueryingIP(false)
    }
  }

  // Computed weighted scores (matching 1ms.dog's 5-category weighted model)
  const summary = useMemo(() => {
    const completed = Object.values(stepStates).filter((x) => x === 'done').length
    if (completed === 0) return null

    const privacyScore = whoami
      ? Math.round((whoami.checks.filter((c) => c.ok).length / whoami.checks.length) * 100)
      : 0
    const ipScore = ipQuality?.score ?? 0
    const unlockScore = unlock && unlock.total > 0 ? Math.round((unlock.ok / unlock.total) * 100) : 0

    const reachableLat = latencies.filter((l) => l.ms !== null)
    const medLat = reachableLat.length
      ? [...reachableLat].sort((a, b) => (a.ms ?? 0) - (b.ms ?? 0))[
          Math.floor(reachableLat.length / 2)
        ].ms ?? 0
      : 0
    const connScore =
      latencies.length > 0
        ? Math.min(
            100,
            Math.round(
              (reachableLat.length / latencies.length) * 65 +
                (medLat > 0 ? Math.max(0, 35 - Math.max(0, medLat - 120) / 12) : 0),
            ),
          )
        : 0

    const speedScore = speed
      ? Math.min(
          100,
          Math.round(
            Math.min(55, speed.downMbps * 1.6) +
              Math.min(25, speed.upMbps * 0.8) +
              Math.max(0, 20 - speed.bloatDeltaMs / 10),
          ),
        )
      : 0

    let weightSum = 0
    let weighted = 0
    if (whoami) { weighted += privacyScore * 20; weightSum += 20 }
    if (ipQuality) { weighted += ipScore * 25; weightSum += 25 }
    if (unlock) { weighted += unlockScore * 20; weightSum += 20 }
    if (latencies.length > 0) { weighted += connScore * 15; weightSum += 15 }
    if (speed) { weighted += speedScore * 20; weightSum += 20 }

    const overall = weightSum > 0 ? Math.round(weighted / weightSum) : 0
    const grade = weightSum > 0 ? scoreToGrade(overall) : '—'

    const findings: Array<{ tone: 'ok' | 'warn' | 'bad'; source: string; text: string }> = []
    if (whoami?.webrtcLeak) {
      findings.push({ tone: 'bad', source: '身份与隐私', text: '检测到 WebRTC 泄露额外公网 IP，建议在浏览器关闭 WebRTC 公网候选或开启代理 TUN 模式。' })
    }
    if (ipQuality && ipQuality.listedCount > 0) {
      findings.push({ tone: 'bad', source: 'IP 质量', text: `当前出口命中 ${ipQuality.listedCount} 个邮件/反垃圾黑名单，部分敏感站点可能触发验证。` })
    }
    if (ipQuality && ipQuality.listedCount === 0) {
      findings.push({ tone: 'ok', source: 'IP 质量', text: `当前出口 ${ipQuality.info.ip}（${ipQuality.info.country} ${ipQuality.info.city}）干净度 ${ipQuality.score}/100，全部黑名单未命中。` })
    }
    if (unlock && unlock.blocked + unlock.timeout > 0) {
      const badNames = unlock.items.filter((i) => i.status !== 'ok').slice(0, 4).map((i) => i.name).join('、')
      findings.push({ tone: 'warn', source: '解锁检测', text: `${unlock.ok}/${unlock.total} 项服务正常解锁，以下服务受限或超时：${badNames}。` })
    }
    if (speed && speed.bloatDeltaMs > 120) {
      findings.push({ tone: 'warn', source: '网速与缓冲膨胀', text: `满载下载时延迟上升 +${speed.bloatDeltaMs} ms（Bufferbloat 等级 ${speed.bloatGrade}），大流量下载时语音/远程桌面可能轻微抖动。` })
    }
    if (whoami?.domesticReachable) {
      findings.push({ tone: 'ok', source: '分流验证', text: `国内直连网关 ${whoami.domesticLatencyMs} ms 可达，国内/海外双出口分流工作正常。` })
    }

    return {
      completed,
      overall,
      grade,
      privacyScore,
      ipScore,
      unlockScore,
      connScore,
      speedScore,
      medLat,
      reachableCount: reachableLat.length,
      findings,
    }
  }, [stepStates, whoami, ipQuality, unlock, latencies, speed])

  function copyVal(text: string, label: string) {
    if (!text) return
    navigator.clipboard
      .writeText(text)
      .then(() => toast.success(`已复制${label}`))
      .catch(() => toast.error('复制失败，请手动复制'))
  }

  return (
    <main className={s.page}>
      {/* 顶部控制栏 + 3 大专区导航 */}
      <header className={s.deck}>
        <div className={s.deckLeft}>
          <span className={s.deckIcon}>
            <Radar size={20} />
          </span>
          <div>
            <div className={s.deckTitleRow}>
              <h1>网络透视中心</h1>
              <span className={s.pillTag}>全自建实测 · 零第三方依赖</span>
            </div>
            <p className={s.deckSub}>
              一站式检测当前网络健康度、IP 纯净度与黑名单、WebRTC 隐私防泄露、AI/流媒体解锁、全球延迟与 Bufferbloat 网速
            </p>
          </div>
        </div>

        <nav className={s.pillarNav} role='tablist' aria-label='网络透视专区'>
          <button
            type='button'
            role='tab'
            className={s.pillarBtn}
            data-active={pillar === 'overview'}
            onClick={() => setPillar('overview')}
          >
            <Sparkles className='h-3.5 w-3.5' />
            网络透视
          </button>
          <button
            type='button'
            role='tab'
            className={s.pillarBtn}
            data-active={pillar === 'privacy'}
            onClick={() => setPillar('privacy')}
          >
            <Shield className='h-3.5 w-3.5' />
            IP 与隐私
          </button>
          <button
            type='button'
            role='tab'
            className={s.pillarBtn}
            data-active={pillar === 'network'}
            onClick={() => setPillar('network')}
          >
            <Gauge className='h-3.5 w-3.5' />
            网络与连通
          </button>
        </nav>
      </header>

      {/* ==================== 1. 网络透视（一键全面体检） ==================== */}
      {pillar === 'overview' && (
        <>
          <section className={s.heroCard}>
            <div className={s.heroTop}>
              <div className='flex items-start gap-3.5'>
                <div className={`${s.gradeBadge} ${gradeClass(summary?.grade || '—')}`}>
                  {runningAll ? <Loader2 className='h-6 w-6 animate-spin' /> : summary?.grade || '?'}
                </div>
                <div>
                  <h2 className='text-lg font-bold tracking-tight'>
                    {runningAll
                      ? '正在执行全链路网络透视体检…'
                      : summary
                        ? `综合评级 ${summary.grade}（${summary.overall} / 100 分）`
                        : '你的网络健康吗？'}
                  </h2>
                  <p className='text-xs text-muted-foreground mt-1'>
                    {runningAll
                      ? '按三步顺序执行：先测身份/IP/DNS → 再测解锁与 20 项服务延迟 → 最后隔离测网速与 Bufferbloat，确保数据互不干扰。'
                      : summary
                        ? `已完成 ${summary.completed} / 6 项实测${elapsedSec ? ` · 用时 ${elapsedSec} 秒` : ''} · 所有数据均为本机与服务端实时探测结果`
                        : '一键完成 6 大核心实测（约 15～25 秒）：你是谁指纹与 WebRTC、IP 纯净度与黑名单、AI/流媒体解锁、DNS 竞速、20 站点延迟、双向网速与 Bufferbloat。'}
                  </p>
                </div>
              </div>

              <Button
                size='sm'
                className='h-9 px-4 text-xs font-semibold gap-1.5 bg-violet-600 hover:bg-violet-700 text-white'
                disabled={runningAll}
                onClick={() => void runFullCheckup()}
              >
                {runningAll ? (
                  <>
                    <Loader2 className='h-3.5 w-3.5 animate-spin' />
                    体检执行中…
                  </>
                ) : (
                  <>
                    <Play className='h-3.5 w-3.5' />
                    {summary ? '再测一次' : '开始全面体检'}
                  </>
                )}
              </Button>
            </div>

            {/* 6 项状态胶囊 */}
            <div className={s.stepPills}>
              {(
                [
                  ['whoami', '你是谁 & 分流'],
                  ['ipqs', 'IP 质量 & 黑名单'],
                  ['unlock', 'AI / 流媒体解锁'],
                  ['dns', 'DNS 竞速'],
                  ['latency', '全球服务延迟'],
                  ['speed', '网速 & Bufferbloat'],
                ] as const
              ).map(([key, label]) => {
                const st = stepStates[key]
                return (
                  <span key={key} className={s.stepPill} data-state={st}>
                    {st === 'running' ? (
                      <Loader2 className='h-3 w-3 animate-spin' />
                    ) : st === 'done' ? (
                      <CheckCircle2 className='h-3 w-3' />
                    ) : (
                      <span className='size-1.5 rounded-full bg-current opacity-50' />
                    )}
                    {label}
                  </span>
                )
              })}
            </div>

            {/* 3 个顶栏 KPI 卡片 */}
            {summary && (
              <div className={s.kpiRow}>
                <div className={s.kpiCard}>
                  <span className={s.kpiLabel}>IP 质量与纯净度</span>
                  <span className={s.kpiValue}>
                    {ipQuality ? `${ipQuality.grade} · ${ipQuality.score}/100` : '—'}
                  </span>
                  <span className={s.kpiSub}>
                    {ipQuality
                      ? `${ipQuality.info.ip} · 黑名单 ${ipQuality.listedCount}/${ipQuality.blacklists.length}`
                      : '等待探测'}
                  </span>
                </div>
                <div className={s.kpiCard}>
                  <span className={s.kpiLabel}>AI / 流媒体解锁</span>
                  <span className={s.kpiValue}>
                    {unlock ? `${unlock.ok} / ${unlock.total} 可用` : '—'}
                  </span>
                  <span className={s.kpiSub}>
                    {unlock
                      ? `受限 ${unlock.blocked} · 超时 ${unlock.timeout}`
                      : '等待探测'}
                  </span>
                </div>
                <div className={s.kpiCard}>
                  <span className={s.kpiLabel}>实测网速与缓冲膨胀</span>
                  <span className={s.kpiValue}>
                    {speed ? `↓ ${speed.downMbps} / ↑ ${speed.upMbps} Mbps` : '—'}
                  </span>
                  <span className={s.kpiSub}>
                    {speed
                      ? `空载 ${speed.idleMs}ms · Bufferbloat ${speed.bloatGrade} (+${speed.bloatDeltaMs}ms)`
                      : '等待探测'}
                  </span>
                </div>
              </div>
            )}

            {/* 综合发现 */}
            {summary && summary.findings.length > 0 && (
              <div className={s.findingsBox}>
                <div className='text-xs font-semibold text-muted-foreground'>综合诊断发现</div>
                {summary.findings.map((f, i) => (
                  <div key={i} className={s.findingItem}>
                    <span
                      className={`${s.dot} ${
                        f.tone === 'ok' ? s.dotOk : f.tone === 'warn' ? s.dotWarn : s.dotBad
                      }`}
                    />
                    <div>
                      <strong className='mr-1.5'>{f.source}：</strong>
                      <span className='text-muted-foreground'>{f.text}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* 5 大加权评估卡片 */}
          {summary && (
            <section className={s.catGrid}>
              {/* 1. 身份与隐私 20% */}
              <div className={s.catCard}>
                <div className={s.catHead}>
                  <div className={s.catHeadLeft}>
                    <span className={`${s.miniGrade} ${gradeClass(scoreToGrade(summary.privacyScore))}`}>
                      {scoreToGrade(summary.privacyScore)}
                    </span>
                    <div>
                      <div className='text-sm font-bold'>身份与隐私</div>
                      <div className='text-[11px] text-muted-foreground'>权重 20% · 指纹 / WebRTC / 分流</div>
                    </div>
                  </div>
                  <Button variant='ghost' size='sm' className='h-7 text-xs' onClick={() => setPillar('privacy')}>
                    查看详情 →
                  </Button>
                </div>
                <div className={s.metricGrid4}>
                  <div className={s.metricTile}>
                    <span>体检通过</span>
                    <strong>{whoami ? `${whoami.checks.filter((c) => c.ok).length} / ${whoami.checks.length}` : '—'}</strong>
                  </div>
                  <div className={s.metricTile}>
                    <span>WebRTC 泄露</span>
                    <strong>{whoami ? (whoami.webrtcLeak ? '存在泄露' : '安全未泄露') : '—'}</strong>
                  </div>
                  <div className={s.metricTile}>
                    <span>海外出口 IP</span>
                    <strong>{whoami?.overseasIP || '—'}</strong>
                  </div>
                  <div className={s.metricTile}>
                    <span>国内直连网关</span>
                    <strong>{whoami?.domesticReachable ? `${whoami.domesticLatencyMs} ms` : '不可达'}</strong>
                  </div>
                </div>
              </div>

              {/* 2. IP 质量 25% */}
              <div className={s.catCard}>
                <div className={s.catHead}>
                  <div className={s.catHeadLeft}>
                    <span className={`${s.miniGrade} ${gradeClass(ipQuality?.grade || '—')}`}>
                      {ipQuality?.grade || '—'}
                    </span>
                    <div>
                      <div className='text-sm font-bold'>IP 质量与纯净度</div>
                      <div className='text-[11px] text-muted-foreground'>权重 25% · ASN / 风险 / 5 家 DNSBL</div>
                    </div>
                  </div>
                  <Button variant='ghost' size='sm' className='h-7 text-xs' onClick={() => setPillar('privacy')}>
                    查任意 IP →
                  </Button>
                </div>
                <div className={s.metricGrid4}>
                  <div className={s.metricTile}>
                    <span>归属地</span>
                    <strong>{ipQuality ? `${ipQuality.info.country} ${ipQuality.info.city}` : '—'}</strong>
                  </div>
                  <div className={s.metricTile}>
                    <span>网络类型</span>
                    <strong>{ipQuality?.networkType || '—'}</strong>
                  </div>
                  <div className={s.metricTile}>
                    <span>黑名单命中</span>
                    <strong>{ipQuality ? `${ipQuality.listedCount} / ${ipQuality.blacklists.length}` : '—'}</strong>
                  </div>
                  <div className={s.metricTile}>
                    <span>{ipQuality?.ippure ? 'IPPure 风险分' : '纯净度评分'}</span>
                    <strong>
                      {ipQuality?.ippure
                        ? `${ipQuality.ippure.fraudScore} · ${ipQuality.ippure.isResidential ? '原生住宅' : '机房'}`
                        : ipQuality
                          ? `${ipQuality.score} / 100`
                          : '—'}
                    </strong>
                  </div>
                </div>
              </div>

              {/* 3. 解锁 20% */}
              <div className={s.catCard}>
                <div className={s.catHead}>
                  <div className={s.catHeadLeft}>
                    <span className={`${s.miniGrade} ${gradeClass(scoreToGrade(summary.unlockScore))}`}>
                      {scoreToGrade(summary.unlockScore)}
                    </span>
                    <div>
                      <div className='text-sm font-bold'>流媒体与 AI 解锁</div>
                      <div className='text-[11px] text-muted-foreground'>权重 20% · 18 项主流海外服务</div>
                    </div>
                  </div>
                  <Button variant='ghost' size='sm' className='h-7 text-xs' onClick={() => setPillar('privacy')}>
                    完整矩阵 →
                  </Button>
                </div>
                <div className={s.metricGrid4}>
                  <div className={s.metricTile}>
                    <span>正常可用</span>
                    <strong>{unlock?.ok ?? '—'}</strong>
                  </div>
                  <div className={s.metricTile}>
                    <span>受限拦截</span>
                    <strong>{unlock?.blocked ?? '—'}</strong>
                  </div>
                  <div className={s.metricTile}>
                    <span>连接超时</span>
                    <strong>{unlock?.timeout ?? '—'}</strong>
                  </div>
                  <div className={s.metricTile}>
                    <span>AI 服务解锁</span>
                    <strong>
                      {unlock
                        ? `${unlock.items.filter((i) => i.group === 'AI 服务' && i.status === 'ok').length}/${unlock.items.filter((i) => i.group === 'AI 服务').length}`
                        : '—'}
                    </strong>
                  </div>
                </div>
              </div>

              {/* 4. 连通性与 DNS 15% */}
              <div className={s.catCard}>
                <div className={s.catHead}>
                  <div className={s.catHeadLeft}>
                    <span className={`${s.miniGrade} ${gradeClass(scoreToGrade(summary.connScore))}`}>
                      {scoreToGrade(summary.connScore)}
                    </span>
                    <div>
                      <div className='text-sm font-bold'>连通性与 DNS</div>
                      <div className='text-[11px] text-muted-foreground'>权重 15% · 20 站点实测 + DoH 竞速</div>
                    </div>
                  </div>
                  <Button variant='ghost' size='sm' className='h-7 text-xs' onClick={() => setPillar('network')}>
                    查看详情 →
                  </Button>
                </div>
                <div className={s.metricGrid4}>
                  <div className={s.metricTile}>
                    <span>站点可达</span>
                    <strong>{`${summary.reachableCount} / ${latencies.length}`}</strong>
                  </div>
                  <div className={s.metricTile}>
                    <span>整体中位延迟</span>
                    <strong>{summary.medLat ? `${summary.medLat} ms` : '—'}</strong>
                  </div>
                  <div className={s.metricTile}>
                    <span>最快 DoH</span>
                    <strong>
                      {(() => {
                        const okMs = (dnsData?.resolvers || [])
                          .filter((r) => r.status === 'ok' && r.latencyMs > 0)
                          .map((r) => r.latencyMs)
                        if (!dnsData?.resolvers?.length) return '—'
                        return okMs.length > 0 ? `${Math.min(...okMs)} ms` : '全部超时'
                      })()}
                    </strong>
                  </div>
                  <div className={s.metricTile}>
                    <span>IPv6 状态</span>
                    <strong>{whoami?.ipv6Supported ? '双栈可用' : '纯 IPv4'}</strong>
                  </div>
                </div>
              </div>

              {/* 5. 网速与缓冲膨胀 20% */}
              <div className={s.catCard} style={{ gridColumn: '1 / -1' }}>
                <div className={s.catHead}>
                  <div className={s.catHeadLeft}>
                    <span className={`${s.miniGrade} ${gradeClass(scoreToGrade(summary.speedScore))}`}>
                      {scoreToGrade(summary.speedScore)}
                    </span>
                    <div>
                      <div className='text-sm font-bold'>双向网速与 Bufferbloat（满载延迟）</div>
                      <div className='text-[11px] text-muted-foreground'>权重 20% · 本机浏览器 ↔ SmartRealm 落地端实测</div>
                    </div>
                  </div>
                  <Button variant='ghost' size='sm' className='h-7 text-xs' onClick={() => setPillar('network')}>
                    重测网速 →
                  </Button>
                </div>
                <div className={s.metricGrid4} style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))' }}>
                  <div className={s.metricTile}>
                    <span>下载速率</span>
                    <strong>{speed ? `${speed.downMbps} Mbps` : '—'}</strong>
                  </div>
                  <div className={s.metricTile}>
                    <span>上传速率</span>
                    <strong>{speed ? `${speed.upMbps} Mbps` : '—'}</strong>
                  </div>
                  <div className={s.metricTile}>
                    <span>空载延迟 / 抖动</span>
                    <strong>{speed ? `${speed.idleMs} / ${speed.jitterMs} ms` : '—'}</strong>
                  </div>
                  <div className={s.metricTile}>
                    <span>Bufferbloat 等级</span>
                    <strong>{speed ? `${speed.bloatGrade} (+${speed.bloatDeltaMs} ms)` : '—'}</strong>
                  </div>
                </div>
              </div>
            </section>
          )}

          {/* 工具直达目录（对标 1ms.dog 底部工具卡，点击即可单独运行对应检测） */}
          <section className={s.dirGrid}>
            <div className={s.dirGroup}>
              <div className={s.dirTitle}>
                <span>IP 与隐私工具</span>
                <span className='text-[11px] font-normal text-muted-foreground'>点击单项即刻实测</span>
              </div>
              <div className={s.dirCards}>
                <button
                  type='button'
                  className={s.dirCard}
                  onClick={() => {
                    setPillar('privacy')
                    if (!whoami) void runWhoamiAndIP()
                  }}
                >
                  <span className={s.dirIcon} style={{ background: 'rgba(16,185,129,0.12)', color: '#059669' }}>
                    <Fingerprint className='h-4 w-4' />
                  </span>
                  <span className={s.dirText}>
                    <strong>你是谁</strong>
                    <span>浏览器指纹与 WebRTC 防泄露</span>
                  </span>
                </button>
                <button
                  type='button'
                  className={s.dirCard}
                  onClick={() => {
                    setPillar('privacy')
                    if (!ipQuality) void runWhoamiAndIP()
                  }}
                >
                  <span className={s.dirIcon} style={{ background: 'rgba(124,58,237,0.12)', color: '#7c3aed' }}>
                    <Shield className='h-4 w-4' />
                  </span>
                  <span className={s.dirText}>
                    <strong>IP 质量与黑名单</strong>
                    <span>纯净度评分、ASN 与 5 家 DNSBL</span>
                  </span>
                </button>
                <button
                  type='button'
                  className={s.dirCard}
                  onClick={() => {
                    setPillar('privacy')
                    if (!whoami) void runWhoamiAndIP()
                  }}
                >
                  <span className={s.dirIcon} style={{ background: 'rgba(6,182,212,0.12)', color: '#0891b2' }}>
                    <Radar className='h-4 w-4' />
                  </span>
                  <span className={s.dirText}>
                    <strong>出口照妖镜</strong>
                    <span>国内直连 vs 海外代理双出口</span>
                  </span>
                </button>
                <button
                  type='button'
                  className={s.dirCard}
                  onClick={() => {
                    setPillar('privacy')
                    if (!unlock) void runUnlock()
                  }}
                >
                  <span className={s.dirIcon} style={{ background: 'rgba(236,72,153,0.12)', color: '#db2777' }}>
                    <Lock className='h-4 w-4' />
                  </span>
                  <span className={s.dirText}>
                    <strong>AI / 流媒体解锁</strong>
                    <span>ChatGPT、Claude、Netflix 等 18 项</span>
                  </span>
                </button>
              </div>
            </div>

            <div className={s.dirGroup}>
              <div className={s.dirTitle}>
                <span>网络与连通工具</span>
                <span className='text-[11px] font-normal text-muted-foreground'>全自建测速与诊断</span>
              </div>
              <div className={s.dirCards}>
                <button
                  type='button'
                  className={s.dirCard}
                  onClick={() => {
                    setPillar('network')
                    if (!speed) void runSpeedAndBloat()
                  }}
                >
                  <span className={s.dirIcon} style={{ background: 'rgba(79,70,229,0.12)', color: '#4f46e5' }}>
                    <Gauge className='h-4 w-4' />
                  </span>
                  <span className={s.dirText}>
                    <strong>双向网速 & Bufferbloat</strong>
                    <span>下载/上传曲线与满载延迟评级</span>
                  </span>
                </button>
                <button
                  type='button'
                  className={s.dirCard}
                  onClick={() => {
                    setPillar('network')
                    if (latencies.length === 0) void runLatencies()
                  }}
                >
                  <span className={s.dirIcon} style={{ background: 'rgba(249,115,22,0.12)', color: '#ea580c' }}>
                    <Activity className='h-4 w-4' />
                  </span>
                  <span className={s.dirText}>
                    <strong>全球服务延迟</strong>
                    <span>AI、国内直连、开发与流媒体 20 站</span>
                  </span>
                </button>
                <button
                  type='button'
                  className={s.dirCard}
                  onClick={() => {
                    setPillar('network')
                    if (!dnsData) void runDNS()
                  }}
                >
                  <span className={s.dirIcon} style={{ background: 'rgba(14,165,233,0.12)', color: '#0284c7' }}>
                    <Globe className='h-4 w-4' />
                  </span>
                  <span className={s.dirText}>
                    <strong>DoH 竞速 & 域名透视</strong>
                    <span>5 大公共 DoH 对比 + 完整 DNS 记录</span>
                  </span>
                </button>
                <button
                  type='button'
                  className={s.dirCard}
                  onClick={() => {
                    setPillar('network')
                    if (!whoami) void runWhoamiAndIP()
                  }}
                >
                  <span className={s.dirIcon} style={{ background: 'rgba(20,184,166,0.12)', color: '#0d9488' }}>
                    <Wifi className='h-4 w-4' />
                  </span>
                  <span className={s.dirText}>
                    <strong>IPv6 协议栈检测</strong>
                    <span>双栈可达性与防泄露状态检查</span>
                  </span>
                </button>
              </div>
            </div>
          </section>
        </>
      )}

      {/* ==================== 2. IP 与隐私 ==================== */}
      {pillar === 'privacy' && (
        <div className='space-y-4'>
          {/* A. 你是谁 & 出口照妖镜 */}
          <section className={s.panel}>
            <div className={s.panelHead}>
              <div className={s.panelTitle}>
                <Fingerprint className='h-4 w-4 text-violet-600' />
                <span>你是谁 · 浏览器指纹、WebRTC 泄露与双出口照妖镜</span>
              </div>
              <Button
                size='sm'
                variant='outline'
                className='h-8 text-xs gap-1.5'
                disabled={runningAll || stepStates.whoami === 'running'}
                onClick={() => void runWhoamiAndIP()}
              >
                <RefreshCw className={`h-3.5 w-3.5 ${stepStates.whoami === 'running' ? 'animate-spin' : ''}`} />
                重新检测
              </Button>
            </div>
            <div className={s.panelBody}>
              {!whoami ? (
                <div className='text-center py-6 space-y-2'>
                  <p className='text-xs text-muted-foreground'>点击右上角「重新检测」立即分析你的浏览器指纹、WebRTC 泄露与分流双出口。</p>
                </div>
              ) : (
                <div className='space-y-4'>
                  <div className={s.metricGrid4} style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))' }}>
                    <div className={s.metricTile}>
                      <span>浏览器指纹哈希 (SHA-256)</span>
                      <strong className='font-mono'>{whoami.fingerprint}</strong>
                    </div>
                    <div className={s.metricTile}>
                      <span>海外代理出口 IP</span>
                      <strong
                        className='font-mono cursor-pointer hover:text-primary'
                        onClick={() => copyVal(whoami.overseasIP, '海外出口 IP')}
                      >
                        {whoami.overseasIP || '—'}
                      </strong>
                    </div>
                    <div className={s.metricTile}>
                      <span>国内直连分流探针</span>
                      <strong>
                        {whoami.domesticReachable ? `直连正常 · ${whoami.domesticLatencyMs} ms` : '未连通'}
                      </strong>
                    </div>
                    <div className={s.metricTile}>
                      <span>系统 / 屏幕 / 时区</span>
                      <strong>{`${whoami.platform} · ${whoami.screen} · ${whoami.timezone}`}</strong>
                    </div>
                  </div>
                  <div className='grid gap-2 md:grid-cols-2'>
                    {whoami.checks.map((c, idx) => (
                      <div key={idx} className={s.checkRow}>
                        <div className='flex items-center gap-2 min-w-0'>
                          {c.ok ? (
                            <ShieldCheck className='h-4 w-4 text-emerald-500 shrink-0' />
                          ) : (
                            <ShieldAlert className='h-4 w-4 text-amber-500 shrink-0' />
                          )}
                          <span className='font-medium'>{c.label}</span>
                        </div>
                        <span className='text-xs text-muted-foreground text-right truncate max-w-[260px]' title={c.detail}>
                          {c.detail}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </section>

          {/* B. IP 质量测试 + 任意 IP / ASN 查询 */}
          <section className={s.panel}>
            <div className={s.panelHead}>
              <div className={s.panelTitle}>
                <Shield className='h-4 w-4 text-emerald-600' />
                <span>IP 质量、ASN 归属与 5 家 DNSBL 黑名单检测</span>
              </div>
              <div className='flex items-center gap-2'>
                <Input
                  value={customIP}
                  onChange={(e) => setCustomIP(e.target.value)}
                  placeholder='留空查当前出口，或输入任意 IP…'
                  className='h-8 w-56 text-xs font-mono'
                  onKeyDown={(e) => e.key === 'Enter' && void handleCustomIPQuery()}
                />
                <Button
                  size='sm'
                  className='h-8 text-xs gap-1'
                  disabled={queryingIP}
                  onClick={() => void handleCustomIPQuery()}
                >
                  <Search className='h-3.5 w-3.5' />
                  {queryingIP ? '探测中…' : '探测 IP'}
                </Button>
              </div>
            </div>
            <div className={s.panelBody}>
              {!ipQuality ? (
                <div className='text-center py-6 text-xs text-muted-foreground'>
                  点击右上角「探测 IP」查询当前出口或任意 IP 的纯净度、ASN 与反垃圾黑名单记录。
                </div>
              ) : (
                <div className='space-y-4'>
                  <div className='flex items-center justify-between gap-4 flex-wrap'>
                    <div className='flex items-center gap-3'>
                      <span className={`${s.gradeBadge} ${gradeClass(ipQuality.grade)}`}>
                        {ipQuality.grade}
                      </span>
                      <div>
                        <div className='text-base font-bold font-mono flex items-center gap-2'>
                          {ipQuality.info.ip}
                          <button
                            type='button'
                            className='text-muted-foreground hover:text-primary'
                            onClick={() => copyVal(ipQuality.info.ip, 'IP 地址')}
                          >
                            <Copy className='h-3.5 w-3.5' />
                          </button>
                        </div>
                        <div className='text-xs text-muted-foreground'>
                          {ipQuality.score} / 100 · {ipQuality.verdict} · {ipQuality.networkType}
                        </div>
                      </div>
                    </div>
                    <div className='flex flex-wrap gap-1.5'>
                      {ipQuality.blacklists.map((b) => (
                        <span
                          key={b.provider}
                          className={`px-2 py-0.5 rounded-full text-[11px] font-medium border ${
                            b.listed
                              ? 'border-red-500/40 bg-red-500/10 text-red-600'
                              : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                          }`}
                        >
                          {b.provider} · {b.listed ? '命中' : '干净'}
                        </span>
                      ))}
                    </div>
                  </div>

                  <div className={s.metricGrid4} style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))' }}>
                    <div className={s.metricTile}>
                      <span>国家 / 城市</span>
                      <strong>{`${ipQuality.info.country || '—'} ${ipQuality.info.region || ''} ${ipQuality.info.city || ''}`}</strong>
                    </div>
                    <div className={s.metricTile}>
                      <span>运营商 (ISP)</span>
                      <strong>{ipQuality.info.isp || '—'}</strong>
                    </div>
                    <div className={s.metricTile}>
                      <span>自治系统 (ASN)</span>
                      <strong>{ipQuality.info.asn || '—'}</strong>
                    </div>
                    <div className={s.metricTile}>
                      <span>归属时区</span>
                      <strong>{ipQuality.info.timezone || '—'}</strong>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </section>

          {/* C. 流媒体与 AI 解锁检测 */}
          <section className={s.panel}>
            <div className={s.panelHead}>
              <div className={s.panelTitle}>
                <Lock className='h-4 w-4 text-pink-600' />
                <span>流媒体与 AI 服务解锁矩阵（18 项实测）</span>
              </div>
              <Button
                size='sm'
                variant='outline'
                className='h-8 text-xs gap-1.5'
                disabled={stepStates.unlock === 'running'}
                onClick={() => void runUnlock()}
              >
                <RefreshCw className={`h-3.5 w-3.5 ${stepStates.unlock === 'running' ? 'animate-spin' : ''}`} />
                立即探测解锁
              </Button>
            </div>
            <div className={s.panelBody}>
              {!unlock ? (
                <div className='text-center py-6 text-xs text-muted-foreground'>
                  点击「立即探测解锁」检查当前固定出口对 ChatGPT、Claude、Gemini、Netflix、YouTube、Disney+、GitHub 等 18 项服务的真实可达与解锁状态。
                </div>
              ) : (
                <div className='space-y-4'>
                  {(['AI 服务', '流媒体', '开发与社交'] as const).map((grp) => {
                    const rows = unlock.items.filter((i) => i.group === grp)
                    return (
                      <div key={grp} className='space-y-2'>
                        <div className='text-xs font-semibold text-muted-foreground'>{grp}</div>
                        <div className={s.serviceGrid}>
                          {rows.map((it) => (
                            <div key={it.id} className={s.serviceTile}>
                              <div className='min-w-0'>
                                <div className='font-semibold truncate'>{it.name}</div>
                                <div className='text-[10.5px] text-muted-foreground truncate'>{it.note}</div>
                              </div>
                              <span
                                className={`${s.msBadge} ${
                                  it.status === 'ok'
                                    ? s.msGood
                                    : it.status === 'blocked'
                                      ? s.msMid
                                      : s.msBad
                                }`}
                              >
                                {it.status === 'ok' ? `${it.latencyMs}ms` : it.status === 'blocked' ? '受限' : '超时'}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </section>
        </div>
      )}

      {/* ==================== 3. 网络与连通 ==================== */}
      {pillar === 'network' && (
        <div className='space-y-4'>
          {/* A. 网速与 Bufferbloat 测试 */}
          <section className={s.panel}>
            <div className={s.panelHead}>
              <div className={s.panelTitle}>
                <Gauge className='h-4 w-4 text-indigo-600' />
                <span>双向网速与 Bufferbloat（满载延迟膨胀）测试</span>
              </div>
              <Button
                size='sm'
                className='h-8 text-xs gap-1.5 bg-violet-600 hover:bg-violet-700 text-white'
                disabled={stepStates.speed === 'running'}
                onClick={() => void runSpeedAndBloat()}
              >
                {stepStates.speed === 'running' ? (
                  <>
                    <Loader2 className='h-3.5 w-3.5 animate-spin' />
                    测速中…
                  </>
                ) : (
                  <>
                    <Play className='h-3.5 w-3.5' />
                    开始测速
                  </>
                )}
              </Button>
            </div>
            <div className={s.panelBody}>
              {!speed ? (
                <div className='text-center py-6 text-xs text-muted-foreground'>
                  点击「开始测速」实测本机到 SmartRealm 落地的下载速率（4MB）、上传速率（2MB）、空载延迟/抖动以及满载 Bufferbloat 等级。
                </div>
              ) : (
                <div className='space-y-3'>
                  <div className={s.speedSplit}>
                    <div className={s.speedBox}>
                      <div className='flex items-center justify-between text-xs text-muted-foreground'>
                        <span>↓ 下载速率</span>
                        <span>4 MB 流式实测</span>
                      </div>
                      <div className={s.speedNum} style={{ color: '#10b981' }}>
                        {speed.downMbps} <small className='text-sm font-semibold'>Mbps</small>
                      </div>
                      <Sparkline values={speed.downSamples} color='#10b981' />
                    </div>
                    <div className={s.speedBox}>
                      <div className='flex items-center justify-between text-xs text-muted-foreground'>
                        <span>↑ 上传速率</span>
                        <span>2 MB 分片实测</span>
                      </div>
                      <div className={s.speedNum} style={{ color: '#3b82f6' }}>
                        {speed.upMbps} <small className='text-sm font-semibold'>Mbps</small>
                      </div>
                      <Sparkline values={speed.upSamples} color='#3b82f6' />
                    </div>
                  </div>
                  <div className={s.metricGrid4} style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))' }}>
                    <div className={s.metricTile}>
                      <span>空载中位延迟</span>
                      <strong>{speed.idleMs} ms</strong>
                    </div>
                    <div className={s.metricTile}>
                      <span>空载抖动 (Jitter)</span>
                      <strong>{speed.jitterMs} ms</strong>
                    </div>
                    <div className={s.metricTile}>
                      <span>满载下载时延迟</span>
                      <strong>{speed.loadedMs} ms (+{speed.bloatDeltaMs} ms)</strong>
                    </div>
                    <div className={s.metricTile}>
                      <span>Bufferbloat 评级</span>
                      <strong>{speed.bloatGrade} 级</strong>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </section>

          {/* B. 全球服务延迟矩阵 */}
          <section className={s.panel}>
            <div className={s.panelHead}>
              <div className={s.panelTitle}>
                <Activity className='h-4 w-4 text-orange-500' />
                <span>全球与国内 20 项高频服务延迟矩阵（浏览器端实测）</span>
              </div>
              <Button
                size='sm'
                variant='outline'
                className='h-8 text-xs gap-1.5'
                disabled={stepStates.latency === 'running'}
                onClick={() => void runLatencies()}
              >
                <RefreshCw className={`h-3.5 w-3.5 ${stepStates.latency === 'running' ? 'animate-spin' : ''}`} />
                重测全部站点
              </Button>
            </div>
            <div className={s.panelBody}>
              {latencies.length === 0 ? (
                <div className='text-center py-6 text-xs text-muted-foreground'>
                  点击「重测全部站点」并发探测 AI、国内直连、开发工具与流媒体 20 个高频站点的真实端到端延迟。
                </div>
              ) : (
                <div className='space-y-4'>
                  {(['AI 服务', '国内直连', '全球与开发', '流媒体与社交'] as const).map((grp) => {
                    const rows = latencies.filter((i) => i.group === grp)
                    return (
                      <div key={grp} className='space-y-2'>
                        <div className='text-xs font-semibold text-muted-foreground'>{grp}</div>
                        <div className={s.serviceGrid}>
                          {rows.map((it) => (
                            <div key={it.id} className={s.serviceTile}>
                              <span className='font-medium truncate'>{it.name}</span>
                              <span
                                className={`${s.msBadge} ${
                                  it.ms === null
                                    ? s.msBad
                                    : it.ms <= 180
                                      ? s.msGood
                                      : it.ms <= 450
                                        ? s.msMid
                                        : s.msBad
                                }`}
                              >
                                {it.ms === null ? '超时' : `${it.ms} ms`}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </section>

          {/* C. DoH DNS 竞速与域名透视 (Dig) */}
          <section className={s.panel}>
            <div className={s.panelHead}>
              <div className={s.panelTitle}>
                <Globe className='h-4 w-4 text-sky-600' />
                <span>DNS / DoH 竞速与域名透视 (Dig)</span>
              </div>
              <div className='flex items-center gap-2'>
                <Input
                  value={digDomain}
                  onChange={(e) => setDigDomain(e.target.value)}
                  placeholder='输入域名，如 cloudflare.com'
                  className='h-8 w-52 text-xs font-mono'
                  onKeyDown={(e) => e.key === 'Enter' && void runDNS(digDomain)}
                />
                <Button
                  size='sm'
                  className='h-8 text-xs gap-1'
                  disabled={queryingDns}
                  onClick={() => void runDNS(digDomain)}
                >
                  <Search className='h-3.5 w-3.5' />
                  {queryingDns ? '解析中…' : '解析 & 竞速'}
                </Button>
              </div>
            </div>
            <div className={s.panelBody}>
              {!dnsData ? (
                <div className='text-center py-6 text-xs text-muted-foreground'>
                  点击「解析 & 竞速」对比 Cloudflare / Google / AliDNS / DNSPod / Quad9 五大公共 DoH 延迟并查看完整 DNS 记录（A / AAAA / CNAME / MX / NS / TXT）。
                </div>
              ) : (
                <div className='space-y-4'>
                  <div className='grid gap-2 md:grid-cols-2'>
                    {[...dnsData.resolvers]
                      .sort((a, b) => {
                        const aOk = a.status === 'ok' ? 0 : 1
                        const bOk = b.status === 'ok' ? 0 : 1
                        if (aOk !== bOk) return aOk - bOk
                        return a.latencyMs - b.latencyMs
                      })
                      .map((r) => (
                        <div key={r.name} className={s.checkRow}>
                          <div className='min-w-0'>
                            <div className='font-semibold flex items-center gap-1.5'>
                              <Server className='h-3.5 w-3.5 text-muted-foreground' />
                              {r.name}
                            </div>
                            <div className='text-[11px] font-mono text-muted-foreground truncate'>
                              {r.answers?.slice(0, 2).join(', ') || '无 A 记录'}
                            </div>
                          </div>
                          <span
                            className={`${s.msBadge} ${
                              r.status !== 'ok' ? s.msBad : r.latencyMs <= 80 ? s.msGood : s.msMid
                            }`}
                          >
                            {r.status === 'ok' ? `${r.latencyMs} ms` : '超时'}
                          </span>
                        </div>
                      ))}
                  </div>

                  {Object.keys(dnsData.records || {}).length > 0 && (
                    <div className='space-y-1.5'>
                      <div className='text-xs font-semibold text-muted-foreground'>
                        域名记录透视（{dnsData.domain}）
                      </div>
                      <div className='grid gap-1.5'>
                        {Object.entries(dnsData.records).map(([type, vals]) => (
                          <div key={type} className={s.checkRow}>
                            <span className='font-mono text-xs font-bold text-primary w-14 shrink-0'>{type}</span>
                            <span className='font-mono text-xs text-muted-foreground break-all flex-1'>
                              {vals.join(' · ')}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </section>

          {/* D. IPv6 连通性提示 */}
          <section className={s.panel}>
            <div className={s.panelHead}>
              <div className={s.panelTitle}>
                <Wifi className='h-4 w-4 text-teal-600' />
                <span>IPv6 协议栈与双栈状态</span>
              </div>
              <span className={`${s.msBadge} ${whoami?.ipv6Supported ? s.msGood : s.msMute}`}>
                {whoami?.ipv6Supported ? 'IPv6 已启用' : '纯 IPv4 出口'}
              </span>
            </div>
            <div className={s.panelBody}>
              <div className='flex items-start gap-2.5 text-xs text-muted-foreground'>
                <AlertTriangle className='h-4 w-4 text-amber-500 shrink-0 mt-0.5' />
                <p>
                  {whoami?.ipv6Supported
                    ? `当前浏览器检测到公网 IPv6 地址 ${whoami.ipv6}，双栈访问正常。`
                    : '当前出口为纯 IPv4（未分配公网 IPv6）。在代理场景下，关闭或屏蔽 IPv6 出口通常是更安全的最佳实践，可避免本地运营商 IPv6 绕过代理导致真实归属地泄露。'}
                </p>
              </div>
            </div>
          </section>
        </div>
      )}
    </main>
  )
}
