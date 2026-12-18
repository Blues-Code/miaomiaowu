import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Rule } from './routing-import'
import { canonicalRuleKey } from './routing-yaml'

export type OutboundBucket = 'SmartRealm' | 'DIRECT' | 'REJECT'

export interface MihomoConnRaw {
  id: string
  upload: number
  download: number
  start: string
  chains: string[]
  rule: string
  rulePayload: string
  metadata: {
    network?: string
    type?: string
    sourceIP?: string
    destinationIP?: string
    sourcePort?: string
    destinationPort?: string
    host?: string
    process?: string
    processPath?: string
  }
}

export interface LiveConnection {
  id: string
  host: string
  ip: string
  port: string
  network: string
  processName: string
  processPath: string
  rule: string
  rulePayload: string
  chains: string[]
  outbound: OutboundBucket
  exitNode: string
  upload: number
  download: number
  upSpeed: number
  downSpeed: number
  startMs: number
}

export interface BucketStats {
  count: number
  upSpeed: number
  downSpeed: number
  upload: number
  download: number
}

export interface RuleHitStat {
  hits: number
  bytes: number
  hosts: string[]
}

export interface LocalMihomoConfig {
  url: string
  secret: string
  autoConnect: boolean
}

const STORAGE_KEY = 'sr_mihomo_local_ctrl_v1'

export const MIHOMO_PRESETS = [
  { label: 'v2rayN / Mihomo (:10814)', url: 'http://127.0.0.1:10814' },
  { label: 'Mihomo / Clash Verge (:9090)', url: 'http://127.0.0.1:9090' },
  { label: 'Clash Verge Rev (:9097)', url: 'http://127.0.0.1:9097' },
  { label: 'ClashX Meta (:6170)', url: 'http://127.0.0.1:6170' },
]

export function loadLocalMihomoConfig(): LocalMihomoConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw)
      return {
        url: typeof parsed.url === 'string' && parsed.url.trim()
          ? parsed.url.trim()
          : 'http://127.0.0.1:10814',
        secret: typeof parsed.secret === 'string' ? parsed.secret : '',
        autoConnect: Boolean(parsed.autoConnect),
      }
    }
  } catch {
    // ignore storage errors
  }
  return {
    url: 'http://127.0.0.1:10814',
    secret: '',
    autoConnect: false,
  }
}

export function saveLocalMihomoConfig(cfg: LocalMihomoConfig) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg))
  } catch {
    // ignore storage errors
  }
}

export function isLoopbackControllerUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim())
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    const h = u.hostname.toLowerCase()
    return h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1'
  } catch {
    return false
  }
}

export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let v = bytes
  let idx = 0
  while (v >= 1024 && idx < units.length - 1) {
    v /= 1024
    idx++
  }
  return `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)} ${units[idx]}`
}

export function formatSpeedCompact(bps: number): string {
  if (!Number.isFinite(bps) || bps < 64) return '0 B/s'
  return `${formatBytesCompact(bps)}/s`
}

function classifyOutbound(chains: string[]): { outbound: OutboundBucket; exitNode: string } {
  const upper = chains.map((c) => c.toUpperCase())
  if (upper.some((c) => c === 'REJECT' || c === 'REJECT-DROP' || c.startsWith('REJECT'))) {
    return { outbound: 'REJECT', exitNode: 'REJECT' }
  }
  if (upper.some((c) => c === 'DIRECT')) {
    return { outbound: 'DIRECT', exitNode: 'DIRECT' }
  }
  const cleanFirst = (chains[0] || 'SmartRealm')
    .replace(/\s*→\s*SmartRealm$/i, '')
    .replace(/^(WgetCloud|JMS)-/, '$1 · ')
  return { outbound: 'SmartRealm', exitNode: cleanFirst }
}

function basenameProcess(p?: string, fallback?: string): string {
  const raw = (p || '').trim()
  if (raw) {
    const parts = raw.split(/[/\\]/)
    const last = parts[parts.length - 1]
    if (last) return last
  }
  return (fallback || '').trim()
}

export function normalizeMihomoRuleType(rawRule: string): string {
  const r = (rawRule || '').trim().toUpperCase()
  if (r === 'DOMAINSUFFIX' || r === 'DOMAIN-SUFFIX') return 'DOMAIN-SUFFIX'
  if (r === 'DOMAIN') return 'DOMAIN'
  if (r === 'IPCIDR' || r === 'IP-CIDR' || r === 'IP-CIDR6') return 'IP-CIDR'
  if (r === 'PROCESSPATH' || r === 'PROCESS-PATH') return 'PROCESS-PATH'
  if (r === 'GEOSITE') return 'GEOSITE'
  if (r === 'GEOIP') return 'GEOIP'
  if (r === 'DSTPORT' || r === 'DST-PORT' || r === 'UDP-PORT') return 'UDP-PORT'
  return r
}

export function buildRuleHitMap(
  connections: LiveConnection[],
  rules: Rule[]
): Map<string, RuleHitStat> {
  const map = new Map<string, RuleHitStat>()
  if (!connections.length || !rules.length) return map

  const enabledRules = rules.filter((r) => r.enabled)
  const addHit = (key: string, conn: LiveConnection) => {
    const prev = map.get(key)
    const label = conn.host || conn.ip
    if (prev) {
      prev.hits += 1
      prev.bytes += conn.upload + conn.download
      if (label && prev.hosts.length < 4 && !prev.hosts.includes(label)) {
        prev.hosts.push(label)
      }
    } else {
      map.set(key, {
        hits: 1,
        bytes: conn.upload + conn.download,
        hosts: label ? [label] : [],
      })
    }
  }

  // Index rules by canonical key for O(1) direct Mihomo rule+payload hit matching
  const ruleKeys = new Set<string>(enabledRules.map((r) => canonicalRuleKey(r)))

  for (const conn of connections) {
    const normKind = normalizeMihomoRuleType(conn.rule)
    const payload = (conn.rulePayload || '').trim()
    let matchedDirect = false

    if (normKind && payload) {
      const candidateKey =
        normKind === 'PROCESS-PATH'
          ? `${normKind},${payload}`
          : normKind === 'GEOIP'
            ? `${normKind},${payload.toUpperCase()}`
            : `${normKind},${payload.toLowerCase()}`
      if (ruleKeys.has(candidateKey)) {
        addHit(candidateKey, conn)
        matchedDirect = true
      }
    }

    // Special check for UDP 443 QUIC rule
    if (
      !matchedDirect &&
      conn.network.toLowerCase() === 'udp' &&
      conn.port === '443' &&
      conn.outbound === 'REJECT' &&
      ruleKeys.has('UDP-PORT,443')
    ) {
      addHit('UDP-PORT,443', conn)
      matchedDirect = true
    }

    // Fallback structural match when Mihomo reported RuleSet or shortened payload
    if (!matchedDirect) {
      const hostLower = conn.host.toLowerCase()
      for (const r of enabledRules) {
        const vLower = r.value.toLowerCase()
        if (
          (r.kind === 'DOMAIN' && hostLower && hostLower === vLower) ||
          (r.kind === 'DOMAIN-SUFFIX' &&
            hostLower &&
            (hostLower === vLower || hostLower.endsWith('.' + vLower))) ||
          (r.kind === 'PROCESS-PATH' &&
            conn.processPath &&
            conn.processPath === r.value) ||
          (r.kind === 'IP-CIDR' &&
            conn.ip &&
            (r.value === `${conn.ip}/32` || r.value === conn.ip))
        ) {
          addHit(canonicalRuleKey(r), conn)
          break
        }
      }
    }
  }

  return map
}

export function connectionToRule(
  conn: LiveConnection,
  action: Rule['action'],
  mode: 'target' | 'process' = 'target'
): Rule | null {
  if (mode === 'process') {
    const p = conn.processPath.trim()
    if (!p || !(p.startsWith('/') || (p.length > 3 && p[1] === ':' && p[2] === '\\'))) {
      return null
    }
    return { kind: 'PROCESS-PATH', value: p, action, enabled: true }
  }
  const host = conn.host.trim().toLowerCase().replace(/\.$/, '')
  if (host && /[a-z]/.test(host) && !host.includes(':')) {
    return { kind: 'DOMAIN', value: host, action, enabled: true }
  }
  const ip = conn.ip.trim()
  if (ip && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
    return { kind: 'IP-CIDR', value: `${ip}/32`, action, enabled: true }
  }
  return null
}

export function useLocalMihomo() {
  const [config, setConfig] = useState<LocalMihomoConfig>(() => loadLocalMihomoConfig())
  const [connected, setConnected] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const [paused, setPaused] = useState(false)
  const [error, setError] = useState('')
  const [connections, setConnections] = useState<LiveConnection[]>([])
  const [lastUpdated, setLastUpdated] = useState(0)
  const [totals, setTotals] = useState<{ upSpeed: number; downSpeed: number; totalUp: number; totalDown: number }>({
    upSpeed: 0,
    downSpeed: 0,
    totalUp: 0,
    totalDown: 0,
  })

  const prevConnMapRef = useRef<Map<string, { up: number; down: number; ts: number }>>(new Map())
  const prevTotalRef = useRef<{ up: number; down: number; ts: number } | null>(null)
  const abortRef = useRef<AbortController | null>(null)

  const fetchOnce = useCallback(
    async (cfg: LocalMihomoConfig, isProbe = false) => {
      const base = cfg.url.trim().replace(/\/+$/, '')
      if (!base) {
        setError('请输入本机 Mihomo 控制地址（如 http://127.0.0.1:9090）')
        return false
      }
      if (!isLoopbackControllerUrl(base)) {
        setError('出于隐私与安全限制，直连雷达仅允许连接本机地址（127.0.0.1 / localhost）')
        return false
      }

      abortRef.current?.abort()
      const ctrl = new AbortController()
      abortRef.current = ctrl
      const timer = window.setTimeout(() => ctrl.abort(), 3500)

      try {
        const headers: Record<string, string> = {}
        if (cfg.secret.trim()) {
          headers.Authorization = `Bearer ${cfg.secret.trim()}`
        }
        const res = await fetch(`${base}/connections`, {
          method: 'GET',
          headers,
          signal: ctrl.signal,
          mode: 'cors',
          cache: 'no-store',
        })
        window.clearTimeout(timer)

        if (res.status === 401 || res.status === 403) {
          setError('认证失败（HTTP 401），请填写本机 Mihomo 的 external-controller Secret')
          setConnected(false)
          return false
        }
        if (!res.ok) {
          setError(`本机控制器返回 HTTP ${res.status}`)
          if (isProbe) setConnected(false)
          return false
        }

        const payload = (await res.json()) as {
          downloadTotal?: number
          uploadTotal?: number
          connections?: MihomoConnRaw[] | null
        }

        const now = Date.now()
        const prevMap = prevConnMapRef.current
        const nextMap = new Map<string, { up: number; down: number; ts: number }>()

        const rawList = Array.isArray(payload.connections) ? payload.connections : []
        const list: LiveConnection[] = rawList.map((item) => {
          const prev = prevMap.get(item.id)
          const dt = prev ? Math.max(0.25, (now - prev.ts) / 1000) : 0
          const upSpeed = prev && dt > 0 ? Math.max(0, (item.upload - prev.up) / dt) : 0
          const downSpeed = prev && dt > 0 ? Math.max(0, (item.download - prev.down) / dt) : 0
          nextMap.set(item.id, { up: item.upload, down: item.download, ts: now })

          const chains = Array.isArray(item.chains) ? item.chains : []
          const { outbound, exitNode } = classifyOutbound(chains)
          const meta = item.metadata || {}
          const host = (meta.host || '').trim()
          const ip = (meta.destinationIP || '').trim()
          const startMs = item.start ? Date.parse(item.start) || now : now

          return {
            id: item.id,
            host,
            ip,
            port: String(meta.destinationPort || ''),
            network: (meta.network || 'tcp').toUpperCase(),
            processName: basenameProcess(meta.processPath, meta.process),
            processPath: (meta.processPath || '').trim(),
            rule: item.rule || 'MATCH',
            rulePayload: item.rulePayload || '',
            chains,
            outbound,
            exitNode,
            upload: item.upload || 0,
            download: item.download || 0,
            upSpeed,
            downSpeed,
            startMs,
          }
        })

        prevConnMapRef.current = nextMap

        const totalUp = Number(payload.uploadTotal || 0)
        const totalDown = Number(payload.downloadTotal || 0)
        let upSpeed = list.reduce((acc, c) => acc + c.upSpeed, 0)
        let downSpeed = list.reduce((acc, c) => acc + c.downSpeed, 0)

        if (prevTotalRef.current) {
          const dt = Math.max(0.25, (now - prevTotalRef.current.ts) / 1000)
          const dUp = (totalUp - prevTotalRef.current.up) / dt
          const dDown = (totalDown - prevTotalRef.current.down) / dt
          if (dUp >= 0 && dDown >= 0) {
            upSpeed = Math.max(upSpeed, dUp)
            downSpeed = Math.max(downSpeed, dDown)
          }
        }
        prevTotalRef.current = { up: totalUp, down: totalDown, ts: now }

        setConnections(list)
        setTotals({ upSpeed, downSpeed, totalUp, totalDown })
        setLastUpdated(now)
        setError('')
        setConnected(true)
        return true
      } catch (err: any) {
        window.clearTimeout(timer)
        if (err?.name === 'AbortError' && !isProbe) {
          return false
        }
        const isSafari =
          typeof navigator !== 'undefined' &&
          /^((?!chrome|android).)*safari/i.test(navigator.userAgent)
        if (isSafari && window.location.protocol === 'https:') {
          setError('Safari 拦截了 HTTPS 页面直连 http://127.0.0.1，请改用 Chrome / Edge / Arc 打开本页')
        } else {
          setError('无法连接本机 Mihomo 控制口：请确认客户端已运行且端口正确（常见为 10814 / 9090 / 9097 / 6170）')
        }
        if (isProbe) setConnected(false)
        return false
      }
    },
    []
  )

  const connect = useCallback(
    async (override?: Partial<LocalMihomoConfig>, autoFallback = true) => {
      const next: LocalMihomoConfig = {
        ...config,
        ...override,
        autoConnect: true,
      }
      setConfig(next)
      saveLocalMihomoConfig(next)
      setConnecting(true)
      setPaused(false)
      setError('')
      prevConnMapRef.current.clear()
      prevTotalRef.current = null

      let ok = await fetchOnce(next, true)
      if (!ok && autoFallback) {
        for (const preset of MIHOMO_PRESETS) {
          if (preset.url === next.url.trim().replace(/\/+$/, '')) continue
          const alt: LocalMihomoConfig = { ...next, url: preset.url }
          if (await fetchOnce(alt, true)) {
            setConfig(alt)
            saveLocalMihomoConfig(alt)
            ok = true
            break
          }
        }
      }

      setConnecting(false)
      if (!ok) {
        saveLocalMihomoConfig({ ...next, autoConnect: false })
      }
      return ok
    },
    [config, fetchOnce]
  )

  const disconnect = useCallback(() => {
    abortRef.current?.abort()
    setConnected(false)
    setPaused(false)
    setConnections([])
    setError('')
    prevConnMapRef.current.clear()
    prevTotalRef.current = null
    const next = { ...config, autoConnect: false }
    setConfig(next)
    saveLocalMihomoConfig(next)
  }, [config])

  // Auto-reconnect on page load if user previously connected
  useEffect(() => {
    if (config.autoConnect) {
      void fetchOnce(config, true)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Poll every 1.5s while connected, active, and visible
  useEffect(() => {
    if (!connected || paused) return
    const id = window.setInterval(() => {
      if (!document.hidden) {
        void fetchOnce(config, false)
      }
    }, 1500)
    return () => window.clearInterval(id)
  }, [connected, paused, config, fetchOnce])

  const buckets = useMemo<Record<OutboundBucket, BucketStats>>(() => {
    const empty = (): BucketStats => ({
      count: 0,
      upSpeed: 0,
      downSpeed: 0,
      upload: 0,
      download: 0,
    })
    const res: Record<OutboundBucket, BucketStats> = {
      SmartRealm: empty(),
      DIRECT: empty(),
      REJECT: empty(),
    }
    for (const c of connections) {
      const b = res[c.outbound]
      b.count += 1
      b.upSpeed += c.upSpeed
      b.downSpeed += c.downSpeed
      b.upload += c.upload
      b.download += c.download
    }
    return res
  }, [connections])

  return {
    config,
    setConfig,
    connected,
    connecting,
    paused,
    setPaused,
    error,
    connections,
    buckets,
    totals,
    lastUpdated,
    connect,
    disconnect,
    refreshNow: () => fetchOnce(config, false),
  }
}
