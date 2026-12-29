import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createFileRoute, redirect, useNavigate } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import {
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  Hand,
  Keyboard,
  Laptop,
  Loader2,
  Lock,
  Maximize2,
  Minimize2,
  Monitor,
  MousePointer2,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Smartphone,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { useNowSec } from '@/hooks/use-now-sec'
import { answerPakeOffer, isPakeOffer, newPakeHello, newTicketKey, type PakeHello, type PakeSession } from '@/lib/remote-pake'
import { SR_CN_ENTRY_ORIGIN } from '@/lib/smartrealm-config'
import { useAuthStore } from '@/stores/auth-store'
import s from './remote.module.css'

type RemoteSearch = {
  device?: string
  code?: string
  name?: string
}

export const Route = createFileRoute('/remote')({
  validateSearch: (search: Record<string, unknown>): RemoteSearch => ({
    device: typeof search.device === 'string' ? search.device : undefined,
    code: typeof search.code === 'string' ? search.code : undefined,
    name: typeof search.name === 'string' ? search.name : undefined,
  }),
  beforeLoad: () => {
    const token = useAuthStore.getState().auth.accessToken
    if (!token) {
      throw redirect({ to: '/login' })
    }
  },
  component: MobileWebRemotePage,
})

interface WebRemoteTicket {
  deviceId: string
  user: string
  exp: number
  nonce: string
  viewerKey?: string
  sig: string
}

interface WebRemoteTicketResp {
  ok: boolean
  deviceId: string
  code: string
  name: string
  os: string
  online: boolean
  remoteRunning: boolean
  autoStarted: boolean
  signalUrl: string
  hostKey?: string
  ticket: WebRemoteTicket
}

interface RemoteDisplay {
  id: string
  name: string
  width: number
  height: number
  isPrimary?: boolean
}

interface OverviewDevice {
  device: string
  alias?: string
  displayName?: string
  label?: string
  os?: string
  received: number
  access?: {
    os?: string
    computer?: string
    remoteRunning?: boolean
    version?: string
  }
}

interface OverviewResp {
  time: number
  clients?: Record<string, { devices?: OverviewDevice[] }>
  devices?: OverviewDevice[]
}

interface StickyMods {
  meta: boolean
  ctrl: boolean
  alt: boolean
  shift: boolean
}

const DEFAULT_SIGNAL_WS = `${SR_CN_ENTRY_ORIGIN.replace(/^http/i, 'ws')}/remote-signal/ws`
const DESKTOP_FRESH_SECS = 150
const IME_SENTINEL = '\u200B'

function isTouchPrimary(): boolean {
  if (typeof window === 'undefined') return false
  return Boolean(window.matchMedia?.('(pointer: coarse)').matches)
}

function isStandalonePWA(): boolean {
  if (typeof window === 'undefined') return false
  const nav = window.navigator as Navigator & { standalone?: boolean }
  return Boolean(nav.standalone || window.matchMedia?.('(display-mode: standalone)').matches)
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

function normalizeCode(raw: string): string {
  return raw.toUpperCase().replace(/[\s-]+/g, '').slice(0, 8)
}

function MobileWebRemotePage() {
  const navigate = useNavigate()
  const search = Route.useSearch()
  const { auth } = useAuthStore()

  const [manualCode, setManualCode] = useState('')
  const [activeTarget, setActiveTarget] = useState<{
    device?: string
    code?: string
    name?: string
  } | null>(() => {
    if (search.device || search.code) {
      return { device: search.device, code: search.code, name: search.name }
    }
    return null
  })

  useEffect(() => {
    if (search.device || search.code) {
      setActiveTarget({ device: search.device, code: search.code, name: search.name })
    } else {
      setActiveTarget(null)
    }
  }, [search.device, search.code, search.name])

  const { data: overview, refetch: refetchOverview } = useQuery<OverviewResp>({
    queryKey: ['sr-overview'],
    queryFn: async () => (await api.get('/api/smartrealm/overview')).data,
    enabled: Boolean(auth.accessToken) && !activeTarget,
    refetchInterval: 10000,
  })

  const localNowSec = useNowSec()
  const lobbyDevices = useMemo(() => {
    const rawList: OverviewDevice[] = []
    if (overview?.clients) {
      for (const client of Object.values(overview.clients)) {
        if (Array.isArray(client?.devices)) {
          rawList.push(...client.devices)
        }
      }
    }
    if (Array.isArray(overview?.devices)) {
      rawList.push(...overview.devices)
    }
    const dedup = new Map<string, OverviewDevice>()
    for (const d of rawList) {
      if (d?.device && !dedup.has(d.device)) {
        dedup.set(d.device, d)
      }
    }
    const nowSec = overview?.time ?? localNowSec
    return Array.from(dedup.values())
      .map((d) => ({
        ...d,
        online: nowSec - d.received <= DESKTOP_FRESH_SECS,
        label: d.alias || d.displayName || d.label || d.access?.computer || d.device.slice(0, 8),
        os: d.os || d.access?.os || '',
      }))
      .sort((a, b) => (b.online ? 1 : 0) - (a.online ? 1 : 0) || a.label.localeCompare(b.label))
  }, [overview, localNowSec])

  if (!activeTarget) {
    const standalone = isStandalonePWA()
    const mobile = isTouchPrimary()
    return (
      <div className={s.page}>
        <div className={s.lobby}>
          <div className={s.lobbyInner}>
            <div className={s.lobbyHead}>
              <button
                type='button'
                className={s.backBtn}
                onClick={() => void navigate({ to: '/' })}
              >
                <ArrowLeft size={15} />
                返回控制台
              </button>
              <div className={s.lobbyTitle}>远程桌面</div>
              <button
                type='button'
                className={s.backBtn}
                onClick={() => void refetchOverview()}
                aria-label='刷新设备列表'
              >
                <RefreshCw size={14} />
              </button>
            </div>

            {mobile && !standalone && (
              <div className={s.pwaBanner}>
                <Smartphone size={16} style={{ flexShrink: 0 }} />
                <span>
                  提示：点击浏览器「分享 → 添加到主屏幕」后从桌面打开，即可全屏横屏操控、隐藏地址栏（类原生 App 体验）。
                </span>
              </div>
            )}

            <div className={s.deviceGrid}>
              {lobbyDevices.map((d) => (
                <div key={d.device} className={s.deviceCard} data-online={d.online ? 'true' : 'false'}>
                  <div className={s.deviceTop}>
                    <div className={s.deviceIcon}>
                      <Laptop size={19} />
                    </div>
                    <div className={s.deviceInfo}>
                      <div className={s.deviceName}>{d.label}</div>
                      <div className={s.deviceMeta}>
                        <span className={d.online ? s.dotOnline : s.dotOffline} />
                        <span>{d.online ? '在线' : '离线 / 休眠'}</span>
                        {d.os ? <span>· {d.os}</span> : null}
                        {d.access?.remoteRunning ? <span>· 远程就绪</span> : null}
                      </div>
                    </div>
                  </div>
                  <button
                    type='button'
                    className={s.connectBtn}
                    disabled={!d.online}
                    onClick={() =>
                      void navigate({
                        to: '/remote',
                        search: { device: d.device, name: d.label },
                      })
                    }
                  >
                    <Monitor size={15} />
                    {d.online ? '一键远程连接' : '设备离线'}
                  </button>
                </div>
              ))}
              {lobbyDevices.length === 0 && (
                <div className={s.manualCard}>
                  <div className={s.manualTitle}>暂无绑定的电脑设备</div>
                  <div className={s.modalSub}>
                    在 Mac 或 Windows 上安装并登录「灵域」客户端后，设备会自动出现在此处，也可在下方直接输入 8 位设备码连接。
                  </div>
                </div>
              )}
            </div>

            <div className={s.manualCard}>
              <div className={s.manualTitle}>连接他人电脑（8 位设备码）</div>
              <div className={s.manualRow}>
                <input
                  type='text'
                  className={s.codeInput}
                  placeholder='输入 8 位设备码，如 E940 A61B'
                  value={manualCode}
                  onChange={(e) => setManualCode(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      const norm = normalizeCode(manualCode)
                      if (norm.length >= 6) {
                        void navigate({ to: '/remote', search: { code: norm, name: norm } })
                      }
                    }
                  }}
                />
                <button
                  type='button'
                  className={s.connectBtn}
                  style={{ width: 'auto', padding: '0 18px' }}
                  onClick={() => {
                    const norm = normalizeCode(manualCode)
                    if (norm.length < 6) {
                      toast.error('请输入有效的 8 位设备识别码')
                      return
                    }
                    void navigate({ to: '/remote', search: { code: norm, name: norm } })
                  }}
                >
                  连接
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    )
  }

  return (
    <RemoteSessionStage
      device={activeTarget.device}
      code={activeTarget.code}
      initialName={activeTarget.name}
      onExit={() => void navigate({ to: '/remote', search: {} })}
    />
  )
}

interface RemoteSessionStageProps {
  device?: string
  code?: string
  initialName?: string
  onExit: () => void
}

function RemoteSessionStage({ device, code, initialName, onExit }: RemoteSessionStageProps) {
  const stageRef = useRef<HTMLDivElement | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const imeRef = useRef<HTMLTextAreaElement | null>(null)

  const [targetName, setTargetName] = useState(initialName || code || device || '远程电脑')
  const [phase, setPhase] = useState<'connecting' | 'auth' | 'streaming' | 'error'>('connecting')
  const [statusText, setStatusText] = useState('正在申请连接…')
  const [errMsg, setErrMsg] = useState('')
  const [authPromptErr, setAuthPromptErr] = useState('')
  const [authCodeInput, setAuthCodeInput] = useState('')
  const [authSubmitting, setAuthSubmitting] = useState(false)
  const [legacyHost, setLegacyHost] = useState(false) // 对方版本旧,只能把验证码原文发给它
  const [relayEncrypted, setRelayEncrypted] = useState(false)

  const [hostPlatform, setHostPlatform] = useState<string>('macos')
  const [displays, setDisplays] = useState<RemoteDisplay[]>([])
  const [activeDisplayId, setActiveDisplayId] = useState('')
  const [transportMode, setTransportMode] = useState<'webrtc' | 'relay'>('webrtc')
  const [transportLabel, setTransportLabel] = useState('P2P')
  const [fps, setFps] = useState(0)
  const [rttMs, setRttMs] = useState(0)
  const [audioMuted, setAudioMuted] = useState(true)
  const [hostMuted, setHostMuted] = useState(false)
  const [qualityPreset, setQualityPreset] = useState<'smooth' | 'balanced' | 'ultra'>('balanced')

  const [touchMode, setTouchMode] = useState<'trackpad' | 'direct'>(() =>
    isTouchPrimary() ? 'trackpad' : 'direct',
  )
  const [dragLocked, setDragLocked] = useState(false)
  const [topHudVisible, setTopHudVisible] = useState(true)
  const [dockVisible, setDockVisible] = useState(true)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [keyboardInset, setKeyboardInset] = useState(0)
  const [stickyMods, setStickyMods] = useState<StickyMods>({
    meta: false,
    ctrl: false,
    alt: false,
    shift: false,
  })
  const [gestureHint, setGestureHint] = useState(() =>
    isTouchPrimary() ? '触控板模式：单指移动/轻点左键 · 长按右键 · 双指滚动/缩放' : '',
  )

  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const zoomRef = useRef(1)
  const panRef = useRef({ x: 0, y: 0 })
  zoomRef.current = zoom
  panRef.current = pan

  const cursorRef = useRef({ nx: 0.5, ny: 0.5 })
  const [cursorScreen, setCursorScreen] = useState<{ x: number; y: number; visible: boolean }>({
    x: 0,
    y: 0,
    visible: false,
  })
  const [ripple, setRipple] = useState<{ x: number; y: number; right: boolean; id: number } | null>(null)

  // Stable refs so state updates never trigger accidental WebRTC reconnects
  const phaseRef = useRef(phase)
  phaseRef.current = phase
  const audioMutedRef = useRef(audioMuted)
  audioMutedRef.current = audioMuted
  const transportModeRef = useRef<'webrtc' | 'relay'>(transportMode)
  transportModeRef.current = transportMode
  const dragLockedRef = useRef(dragLocked)
  dragLockedRef.current = dragLocked
  const stickyModsRef = useRef<StickyMods>(stickyMods)
  stickyModsRef.current = stickyMods

  const sigWsRef = useRef<WebSocket | null>(null)
  const relayWsRef = useRef<WebSocket | null>(null)
  const pcRef = useRef<RTCPeerConnection | null>(null)
  const ctrlDCRef = useRef<RTCDataChannel | null>(null)
  const moveDCRef = useRef<RTCDataChannel | null>(null)
  const sidRef = useRef('')
  const relayTokRef = useRef('')
  const signalBaseRef = useRef(DEFAULT_SIGNAL_WS)
  const iceServersRef = useRef<RTCIceServer[]>([])
  const frameCountRef = useRef(0)
  const lastMoveSentRef = useRef(0)
  const lastTouchEndTsRef = useRef(0)
  const imeComposingRef = useRef(false)
  const lastCompositionEndTsRef = useRef(0)
  const sessionDeadRef = useRef(false)
  const connectGenRef = useRef(0)
  const manualAuthAttemptedRef = useRef(false)
  // 正在进行的验证码互相校验;run 在应答目标电脑的 offer 之后才有
  const pakePendingRef = useRef<{ code: string; hello: PakeHello; run?: ReturnType<typeof answerPakeOffer> } | null>(null)
  const pakeSessionRef = useRef<PakeSession | null>(null)
  const allowLegacyRef = useRef(false)
  const offerSdpRef = useRef('')
  const fallbackTimerRef = useRef<number | null>(null)
  const relayReadyTimerRef = useRef<number | null>(null)
  const retryTimerRef = useRef<number | null>(null)
  const pendingRelayDialRef = useRef(false)
  const decodingTileRef = useRef(false)
  const pendingTileRef = useRef<{ codec: number; payload: Uint8Array; w: number; h: number; tileCount: number } | null>(null)

  useEffect(() => {
    if (!gestureHint) return
    const t = window.setTimeout(() => setGestureHint(''), 4500)
    return () => window.clearTimeout(t)
  }, [gestureHint])

  useEffect(() => {
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement))
    document.addEventListener('fullscreenchange', onFs)
    return () => document.removeEventListener('fullscreenchange', onFs)
  }, [])

  // Lift bottom dock cleanly above iOS/Android soft keyboard when IME opens
  useEffect(() => {
    const vv = window.visualViewport
    if (!vv) return
    const update = () => {
      const hidden = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop))
      setKeyboardInset(hidden > 60 ? hidden : 0)
    }
    vv.addEventListener('resize', update)
    vv.addEventListener('scroll', update)
    return () => {
      vv.removeEventListener('resize', update)
      vv.removeEventListener('scroll', update)
    }
  }, [])

  const sendCtrl = useCallback((obj: Record<string, unknown>, isMove = false) => {
    const raw = JSON.stringify(obj)
    if (isMove) {
      const m = moveDCRef.current
      if (m && m.readyState === 'open') {
        try {
          m.send(raw)
          return
        } catch {
          // fall through
        }
      }
    }
    const c = ctrlDCRef.current
    if (c && c.readyState === 'open') {
      try {
        c.send(raw)
        return
      } catch {
        // fall through
      }
    }
    const rws = relayWsRef.current
    if (rws && rws.readyState === WebSocket.OPEN) {
      try {
        rws.send(pakeSessionRef.current?.sealText(raw) ?? raw)
      } catch {
        // ignore
      }
    }
  }, [])

  // Shared JSON handler for both WebRTC ctrlDC and 443 WSS Relay
  const handleCtrlJSON = useCallback((msg: Record<string, unknown>) => {
    if (msg.type === 'hello') {
      if (typeof msg.platform === 'string') setHostPlatform(msg.platform)
      if (Array.isArray(msg.displays)) setDisplays(msg.displays as RemoteDisplay[])
      if (typeof msg.activeDisplayId === 'string') setActiveDisplayId(msg.activeDisplayId)
      if (typeof msg.hostMuted === 'boolean') setHostMuted(msg.hostMuted)
    } else if (msg.type === 'pong' && typeof msg.t === 'number') {
      setRttMs(Math.max(1, Math.round(performance.now() - msg.t)))
    } else if (msg.type === 'clipboard' && typeof msg.text === 'string' && msg.text) {
      void navigator.clipboard?.writeText(msg.text).catch(() => {})
    } else if (msg.type === 'host_op_ack') {
      if (msg.op === 'lock' && msg.ok) toast.success('目标电脑已锁屏')
      if (msg.op === 'mute' && msg.ok) setHostMuted(true)
      if (msg.op === 'unmute' && msg.ok) setHostMuted(false)
    } else if (msg.type === 'error' && typeof msg.error === 'string') {
      setErrMsg(msg.error)
      setPhase('error')
    }
  }, [])

  const getContentRect = useCallback(() => {
    const el = transportModeRef.current === 'webrtc' ? videoRef.current : canvasRef.current
    if (!el) return null
    const rect = el.getBoundingClientRect()
    if (rect.width <= 1 || rect.height <= 1) return null
    const natW =
      el instanceof HTMLVideoElement ? el.videoWidth || rect.width : el.width || rect.width
    const natH =
      el instanceof HTMLVideoElement ? el.videoHeight || rect.height : el.height || rect.height
    const elRatio = rect.width / rect.height
    const mediaRatio = natW / natH
    let drawW = rect.width
    let drawH = rect.height
    let left = rect.left
    let top = rect.top
    if (mediaRatio > elRatio) {
      drawH = rect.width / mediaRatio
      top += (rect.height - drawH) / 2
    } else {
      drawW = rect.height * mediaRatio
      left += (rect.width - drawW) / 2
    }
    return { left, top, width: drawW, height: drawH }
  }, [])

  const syncVirtualCursorScreen = useCallback(() => {
    const r = getContentRect()
    if (!r) return
    setCursorScreen({
      x: r.left + cursorRef.current.nx * r.width,
      y: r.top + cursorRef.current.ny * r.height,
      visible: true,
    })
  }, [getContentRect])

  // Keep virtual cursor aligned whenever zoom, pan, viewport size, or orientation changes
  useEffect(() => {
    if (phase !== 'streaming') return
    const raf = window.requestAnimationFrame(() => syncVirtualCursorScreen())
    const onResize = () => window.requestAnimationFrame(() => syncVirtualCursorScreen())
    window.addEventListener('resize', onResize)
    window.addEventListener('orientationchange', onResize)
    return () => {
      window.cancelAnimationFrame(raf)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('orientationchange', onResize)
    }
  }, [phase, zoom, pan, transportMode, syncVirtualCursorScreen])

  const triggerRipple = useCallback((x: number, y: number, right = false) => {
    setRipple({ x, y, right, id: Date.now() + Math.random() })
    window.setTimeout(() => {
      setRipple((cur) => (cur && cur.x === x && cur.y === y ? null : cur))
    }, 380)
  }, [])

  const decodeAndDrawTile = useCallback(
    (pkt: { codec: number; payload: Uint8Array; w: number; h: number; tileCount: number }) => {
      if (decodingTileRef.current) {
        // If overwriting an unprocessed Windows Tile-JPEG delta, request a clean full keyframe so rects never corrupt
        if (pendingTileRef.current && pendingTileRef.current.codec === 3 && pkt.codec === 3) {
          sendCtrl({ type: 'keyframe' })
        }
        pendingTileRef.current = pkt
        return
      }
      const cvs = canvasRef.current
      if (!cvs) return
      const ctx = cvs.getContext('2d', { alpha: false })
      if (!ctx) return
      decodingTileRef.current = true
      const run = async () => {
        try {
          if (cvs.width !== pkt.w || cvs.height !== pkt.h) {
            cvs.width = pkt.w
            cvs.height = pkt.h
            window.requestAnimationFrame(() => syncVirtualCursorScreen())
          }
          if (pkt.codec === 2) {
            const blob = new Blob([pkt.payload as BlobPart], { type: 'image/jpeg' })
            const bmp = await createImageBitmap(blob)
            ctx.drawImage(bmp, 0, 0, pkt.w, pkt.h)
            bmp.close()
          } else if (pkt.codec === 3) {
            const dv = new DataView(pkt.payload.buffer, pkt.payload.byteOffset, pkt.payload.byteLength)
            let off = 0
            for (let i = 0; i < pkt.tileCount; i++) {
              if (off + 12 > pkt.payload.byteLength) break
              const x = dv.getUint16(off, false)
              const y = dv.getUint16(off + 2, false)
              const tw = dv.getUint16(off + 4, false)
              const th = dv.getUint16(off + 6, false)
              const len = dv.getUint32(off + 8, false)
              off += 12
              if (off + len > pkt.payload.byteLength) break
              const slice = pkt.payload.subarray(off, off + len)
              off += len
              const blob = new Blob([slice as BlobPart], { type: 'image/jpeg' })
              const bmp = await createImageBitmap(blob)
              ctx.drawImage(bmp, x, y, tw, th)
              bmp.close()
            }
          }
          frameCountRef.current += 1
        } catch {
          // ignore decode glitch
        } finally {
          decodingTileRef.current = false
          const next = pendingTileRef.current
          pendingTileRef.current = null
          if (next) decodeAndDrawTile(next)
        }
      }
      void run()
    },
    [sendCtrl, syncVirtualCursorScreen],
  )

  const cleanupConnections = useCallback(() => {
    if (fallbackTimerRef.current) {
      window.clearTimeout(fallbackTimerRef.current)
      fallbackTimerRef.current = null
    }
    if (relayReadyTimerRef.current) {
      window.clearTimeout(relayReadyTimerRef.current)
      relayReadyTimerRef.current = null
    }
    if (retryTimerRef.current) {
      window.clearTimeout(retryTimerRef.current)
      retryTimerRef.current = null
    }
    pendingRelayDialRef.current = false
    try {
      ctrlDCRef.current?.close()
    } catch {
      // ignore
    }
    try {
      moveDCRef.current?.close()
    } catch {
      // ignore
    }
    try {
      pcRef.current?.close()
    } catch {
      // ignore
    }
    try {
      if (sigWsRef.current && sigWsRef.current.readyState === WebSocket.OPEN) {
        sigWsRef.current.send(JSON.stringify({ type: 'close', sessionId: sidRef.current }))
      }
      sigWsRef.current?.close()
    } catch {
      // ignore
    }
    try {
      relayWsRef.current?.close()
    } catch {
      // ignore
    }
    ctrlDCRef.current = null
    moveDCRef.current = null
    pcRef.current = null
    sigWsRef.current = null
    relayWsRef.current = null
    pakePendingRef.current = null
    pakeSessionRef.current = null
    offerSdpRef.current = ''
  }, [])

  // Open the 443 WSS /relay socket once sr-signal confirms relay_ready (prevents 403 race!)
  const openRelaySocket = useCallback(() => {
    if (sessionDeadRef.current || relayWsRef.current || !pendingRelayDialRef.current) return
    pendingRelayDialRef.current = false
    if (relayReadyTimerRef.current) {
      window.clearTimeout(relayReadyTimerRef.current)
      relayReadyTimerRef.current = null
    }

    const relayBase = signalBaseRef.current.replace(/\/ws(\?.*)?$/, '/relay')
    const relayURL = `${relayBase}?sid=${encodeURIComponent(sidRef.current)}&role=viewer&tok=${encodeURIComponent(relayTokRef.current)}`
    const rws = new WebSocket(relayURL)
    rws.binaryType = 'arraybuffer'
    relayWsRef.current = rws

    rws.onopen = () => {
      if (sessionDeadRef.current || relayWsRef.current !== rws) {
        rws.close()
        return
      }
      transportModeRef.current = 'relay'
      setTransportMode('relay')
      setRelayEncrypted(Boolean(pakeSessionRef.current))
      setTransportLabel('443 中继')
      setPhase('streaming')
      const hello = JSON.stringify({ type: 'hello', codecs: ['jpeg'], fps: 30, maxMbps: 6, maxWidth: 1920, maxHeight: 1080 })
      rws.send(pakeSessionRef.current?.sealText(hello) ?? hello)
      window.setTimeout(() => syncVirtualCursorScreen(), 250)
    }

    rws.onmessage = (ev) => {
      if (relayWsRef.current !== rws) return
      let data: unknown = ev.data
      if (pakeSessionRef.current) {
        try {
          const opened = pakeSessionRef.current.open(ev.data)
          data = typeof opened === 'string' ? opened : opened.buffer
        } catch {
          cleanupConnections()
          setErrMsg('中继数据校验失败，可能在传输途中被改动，已中止连接')
          setPhase('error')
          return
        }
      }
      if (typeof data === 'string') {
        try {
          handleCtrlJSON(JSON.parse(data) as Record<string, unknown>)
        } catch {
          // ignore
        }
        return
      }
      if (data instanceof ArrayBuffer && data.byteLength > 16) {
        const buf = new Uint8Array(data)
        const dv = new DataView(data)
        const codec = buf[0]
        const w = dv.getUint16(2, false)
        const h = dv.getUint16(4, false)
        const tileCount = dv.getUint16(6, false)
        if (codec === 2 || codec === 3) {
          decodeAndDrawTile({ codec, payload: buf.subarray(16), w, h, tileCount })
        }
      }
    }

    rws.onerror = () => {
      if (!sessionDeadRef.current && relayWsRef.current === rws) {
        setErrMsg('443 中继连接异常，请稍后重试')
        setPhase('error')
      }
    }
    rws.onclose = () => {
      if (!sessionDeadRef.current && relayWsRef.current === rws) {
        setErrMsg('与目标电脑的连接已断开')
        setPhase('error')
      }
    }
  }, [cleanupConnections, decodeAndDrawTile, handleCtrlJSON, syncVirtualCursorScreen])

  const startRelayFallback = useCallback(() => {
    if (sessionDeadRef.current || relayWsRef.current || pendingRelayDialRef.current) return
    if (fallbackTimerRef.current) {
      window.clearTimeout(fallbackTimerRef.current)
      fallbackTimerRef.current = null
    }
    const sigWs = sigWsRef.current
    if (!sigWs || sigWs.readyState !== WebSocket.OPEN) {
      setErrMsg('与目标电脑的连接已断开，请重新连接')
      setPhase('error')
      return
    }
    setStatusText(
      pakeSessionRef.current
        ? '直连穿透受限，正在切换 443 端到端加密中继…'
        : '直连穿透受限，正在切换 443 中继（非端到端加密，画面与操作经服务器转发）…',
    )
    try {
      pcRef.current?.close()
    } catch {
      // ignore
    }
    pcRef.current = null
    ctrlDCRef.current = null
    moveDCRef.current = null

    pendingRelayDialRef.current = true
    sigWs.send(JSON.stringify({ type: 'relay_fallback', sessionId: sidRef.current }))
    // Wait for sr-signal's relay_ready ack (with 1200ms safety dial fallback)
    relayReadyTimerRef.current = window.setTimeout(() => {
      openRelaySocket()
    }, 1200)
  }, [openRelaySocket])

  const startWebRTC = useCallback(
    async (codecPref: 'auto' | 'h264' = 'auto') => {
      if (sessionDeadRef.current) return
      const sigWs = sigWsRef.current
      if (!sigWs || sigWs.readyState !== WebSocket.OPEN) return

      try {
        pcRef.current?.close()
      } catch {
        // ignore
      }

      const pc = new RTCPeerConnection({
        iceServers: iceServersRef.current.length
          ? iceServersRef.current
          : [{ urls: ['stun:stun.miwifi.com:3478', 'stun:stun.chat.bilibili.com:3478'] }],
      })
      pcRef.current = pc

      if (fallbackTimerRef.current) window.clearTimeout(fallbackTimerRef.current)
      fallbackTimerRef.current = window.setTimeout(() => {
        if (
          !sessionDeadRef.current &&
          pcRef.current === pc &&
          pc.connectionState !== 'connected'
        ) {
          startRelayFallback()
        }
      }, 6200)

      pc.addTransceiver('video', { direction: 'recvonly' })
      pc.addTransceiver('audio', { direction: 'recvonly' })

      const ctrlDC = pc.createDataChannel('sr-ctrl', { ordered: true })
      const moveDC = pc.createDataChannel('sr-move', { ordered: false, maxRetransmits: 0 })
      ctrlDCRef.current = ctrlDC
      moveDCRef.current = moveDC

      ctrlDC.onopen = () => {
        if (sessionDeadRef.current || pcRef.current !== pc) return
        ctrlDC.send(JSON.stringify({ type: 'rtc_active', active: true }))
        ctrlDC.send(JSON.stringify({ type: 'config', fps: 60, maxMbps: 10 }))
        ctrlDC.send(JSON.stringify({ type: 'audio', enabled: !audioMutedRef.current }))
        ctrlDC.send(JSON.stringify({ type: 'keyframe' }))
      }
      ctrlDC.onmessage = (ev) => {
        if (typeof ev.data !== 'string' || pcRef.current !== pc) return
        try {
          handleCtrlJSON(JSON.parse(ev.data) as Record<string, unknown>)
        } catch {
          // ignore
        }
      }

      const stream = new MediaStream()
      pc.ontrack = (ev) => {
        if (pcRef.current !== pc) return
        stream.addTrack(ev.track)
        const v = videoRef.current
        if (v) {
          if (v.srcObject !== stream) v.srcObject = stream
          v.muted = audioMutedRef.current
          void v.play().catch(() => {
            v.muted = true
            audioMutedRef.current = true
            setAudioMuted(true)
            void v.play().catch(() => {})
          })
        }
      }

      pc.onicecandidate = (ev) => {
        if (pcRef.current !== pc) return
        if (ev.candidate && sigWsRef.current?.readyState === WebSocket.OPEN) {
          sigWsRef.current.send(
            JSON.stringify({
              type: 'ice',
              sessionId: sidRef.current,
              candidate: JSON.stringify(ev.candidate.toJSON()),
            }),
          )
        }
      }

      pc.onconnectionstatechange = () => {
        if (sessionDeadRef.current || pcRef.current !== pc) return
        if (pc.connectionState === 'connected') {
          if (fallbackTimerRef.current) {
            window.clearTimeout(fallbackTimerRef.current)
            fallbackTimerRef.current = null
          }
          transportModeRef.current = 'webrtc'
          setTransportMode('webrtc')
          setTransportLabel('P2P 直连')
          setPhase('streaming')
          sendCtrl({ type: 'rtc_active', active: true })
          window.setTimeout(() => syncVirtualCursorScreen(), 250)
        } else if (pc.connectionState === 'failed') {
          if (phaseRef.current !== 'streaming') {
            startRelayFallback()
          } else {
            setErrMsg('P2P 网络连接中断，请点击重新连接')
            setPhase('error')
          }
        } else if (pc.connectionState === 'closed' && phaseRef.current === 'streaming' && transportModeRef.current === 'webrtc') {
          setErrMsg('与目标电脑的连接已断开')
          setPhase('error')
        }
      }

      const offer = await pc.createOffer()
      if (sessionDeadRef.current || pcRef.current !== pc) return
      // Send offer before setLocalDescription so host starts preparing peer before trickle ICE burst
      const offerSdp = offer.sdp || ''
      offerSdpRef.current = offerSdp
      const pake = pakeSessionRef.current
      sigWs.send(
        JSON.stringify({
          type: 'offer',
          sessionId: sidRef.current,
          sdp: offerSdp,
          codec: codecPref,
          payload: pake ? { mac: pake.offerMac(offerSdp, codecPref) } : undefined,
        }),
      )
      await pc.setLocalDescription(offer)
    },
    [handleCtrlJSON, sendCtrl, startRelayFallback, syncVirtualCursorScreen],
  )

  // 先请求互相校验,验证码原文只在用户同意后才发给旧版主机
  const sendCodeAuth = useCallback((ws: WebSocket, plain: string) => {
    const hello = newPakeHello()
    pakePendingRef.current = { code: plain, hello }
    ws.send(JSON.stringify({ type: 'web_auth', sessionId: sidRef.current, payload: { pake: hello } }))
  }, [])

  const connectToHost = useCallback(
    async (manualAuthCode = '') => {
      cleanupConnections()
      const gen = ++connectGenRef.current
      sessionDeadRef.current = false
      manualAuthAttemptedRef.current = Boolean(manualAuthCode)
      setErrMsg('')
      setAuthPromptErr('')
      setPhase('connecting')

      let targetCode = code ? normalizeCode(code) : ''
      let signalUrl = DEFAULT_SIGNAL_WS
      let ticket: WebRemoteTicket | undefined
      let hostKey = ''
      const ticketKey = newTicketKey()

      if (device && !manualAuthCode) {
        setStatusText('正在验证同账号权限并签发一次性票据…')
        try {
          const resp = (
            await api.post<WebRemoteTicketResp>('/api/smartrealm/overview', {
              action: 'webRemoteTicket',
              device,
              viewerKey: ticketKey.publicKey,
            })
          ).data
          if (sessionDeadRef.current || connectGenRef.current !== gen) return
          if (!resp.ok) throw new Error('签发远程票据失败')
          targetCode = normalizeCode(resp.code)
          if (resp.name) setTargetName(resp.name)
          if (resp.os) setHostPlatform(resp.os.toLowerCase().includes('win') ? 'windows' : 'macos')
          if (resp.signalUrl) signalUrl = resp.signalUrl
          ticket = resp.ticket
          // 面板后端还是旧版时不返回这两项,票据也就没有绑定
          hostKey = ticket.viewerKey === ticketKey.publicKey ? resp.hostKey || '' : ''
          if (resp.autoStarted) {
            setStatusText('目标电脑正在自动唤醒远程服务，请稍候…')
          }
        } catch (e: unknown) {
          if (sessionDeadRef.current || connectGenRef.current !== gen) return
          const msg = e instanceof Error ? e.message : '无法获取目标电脑远程授权'
          setErrMsg(msg)
          setPhase('error')
          return
        }
      }

      if (!targetCode) {
        setErrMsg('缺少有效的设备识别码')
        setPhase('error')
        return
      }
      signalBaseRef.current = signalUrl

      const attemptWS = (attempt: number) => {
        if (sessionDeadRef.current || connectGenRef.current !== gen) return
        setStatusText(
          attempt > 1
            ? `等待目标电脑远程服务上线（第 ${attempt} 次尝试）…`
            : '正在连接低延迟国内信令通道…',
        )
        const wsURL = `${signalUrl}?role=viewer&target=${encodeURIComponent(targetCode)}&mode=web`
        const ws = new WebSocket(wsURL)
        sigWsRef.current = ws

        let gotSession = false
        let authSucceeded = false
        const pendingRemoteICE: RTCIceCandidateInit[] = []
        let remoteDescSet = false

        ws.onmessage = async (ev) => {
          if (sessionDeadRef.current || connectGenRef.current !== gen || sigWsRef.current !== ws || typeof ev.data !== 'string') return
          let msg: Record<string, unknown>
          try {
            msg = JSON.parse(ev.data) as Record<string, unknown>
          } catch {
            return
          }
          const typ = String(msg.type || '')

          if (typ === 'session_ready') {
            gotSession = true
            sidRef.current = String(msg.sessionId || '')
            relayTokRef.current = String(msg.relayToken || '')
            if (Array.isArray(msg.iceServers)) {
              iceServersRef.current = msg.iceServers as RTCIceServer[]
            }
            setStatusText('正在等待目标电脑验证…')
            if (manualAuthCode) {
              sendCodeAuth(ws, manualAuthCode)
            } else {
              ws.send(JSON.stringify({ type: 'web_auth', sessionId: sidRef.current, payload: { ticket } }))
            }
            return
          }

          if (typ === 'web_auth_ok') {
            if (authSucceeded) return
            const payload = (msg.payload || {}) as Record<string, unknown>
            const pending = pakePendingRef.current
            pakePendingRef.current = null
            if (pending) {
              pakeSessionRef.current = pending.run?.confirm(payload.pake) ?? null
              if (!pakeSessionRef.current) {
                cleanupConnections()
                setAuthSubmitting(false)
                setErrMsg('无法确认对方身份：应答方不知道验证码，连接可能被中间人劫持，已中止')
                setPhase('error')
                return
              }
            } else if (ticket && hostKey) {
              pakeSessionRef.current = ticketKey.confirm(payload.ticketProof, hostKey, ticket.deviceId, sidRef.current, ticket.nonce)
              if (!pakeSessionRef.current) {
                cleanupConnections()
                setErrMsg('无法确认对方身份：应答方不是所选的电脑，连接可能被中间人劫持，已中止')
                setPhase('error')
                return
              }
            }
            authSucceeded = true
            setAuthSubmitting(false)
            if (typeof payload.platform === 'string') setHostPlatform(payload.platform)
            if (Array.isArray(payload.displays)) setDisplays(payload.displays as RemoteDisplay[])
            if (typeof payload.activeDisplayId === 'string') setActiveDisplayId(payload.activeDisplayId)
            if (typeof payload.hostMuted === 'boolean') setHostMuted(payload.hostMuted)
            if (Array.isArray(payload.iceServers) && payload.iceServers.length > 0) {
              iceServersRef.current = payload.iceServers as RTCIceServer[]
            }
            setStatusText('鉴权通过，正在建立画面通道…')
            void startWebRTC('auto')
            return
          }

          if (typ === 'web_auth_err') {
            const payload = (msg.payload || {}) as Record<string, unknown>
            const pending = pakePendingRef.current
            if (pending && !pending.run && isPakeOffer(payload.pake)) {
              try {
                pending.run = answerPakeOffer(pending.hello, payload.pake, pending.code, targetCode, sidRef.current)
              } catch {
                pakePendingRef.current = null
                setAuthSubmitting(false)
                setAuthPromptErr('验证码校验数据无效，请重试')
                setPhase('auth')
                return
              }
              ws.send(JSON.stringify({ type: 'web_auth', sessionId: sidRef.current, payload: { pake: pending.run.reply } }))
              return
            }
            pakePendingRef.current = null
            // 旧版主机不认识 pake,按「未填验证码」应答(总带 remaining 字段)
            if (pending && !pending.run && 'remaining' in payload) {
              if (allowLegacyRef.current) {
                allowLegacyRef.current = false
                ws.send(JSON.stringify({ type: 'web_auth', sessionId: sidRef.current, payload: { code: pending.code } }))
                return
              }
              setAuthSubmitting(false)
              setAuthPromptErr('')
              setLegacyHost(true)
              setPhase('auth')
              return
            }
            setAuthSubmitting(false)
            const em = String(payload.error || msg.error || '请输入 6 位临时验证码或永久密码')
            // Show error clearly when user submitted a code OR when host explicitly disabled same-account no-code
            const showErr = manualAuthAttemptedRef.current || em.includes('已关闭同账号免密') || em.includes('票据')
            setAuthPromptErr(showErr ? em : '')
            setPhase('auth')
            return
          }

          if (typ === 'relay_ready') {
            openRelaySocket()
            return
          }

          if (typ === 'answer' && typeof msg.sdp === 'string') {
            const pake = pakeSessionRef.current
            const mac = ((msg.payload || {}) as Record<string, unknown>).mac
            // 过期或被改动的应答一律忽略;直连建立不了时会转到加密中继
            if (pake && !pake.verifyAnswer(offerSdpRef.current, msg.sdp, String(msg.codec || ''), mac)) return
            const pc = pcRef.current
            if (pc) {
              try {
                await pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp })
                remoteDescSet = true
              } catch {
                startRelayFallback()
                return
              }
              while (pendingRemoteICE.length > 0) {
                const cand = pendingRemoteICE.shift()
                if (cand) {
                  try {
                    await pc.addIceCandidate(cand)
                  } catch {
                    // Single invalid/incompatible candidate must NEVER abort a healthy WebRTC handshake
                  }
                }
              }
            }
            return
          }

          if (typ === 'ice' && typeof msg.candidate === 'string') {
            try {
              const cand = JSON.parse(msg.candidate) as RTCIceCandidateInit
              const pc = pcRef.current
              if (pc && remoteDescSet) {
                await pc.addIceCandidate(cand)
              } else {
                pendingRemoteICE.push(cand)
              }
            } catch {
              // ignore individual candidate failure
            }
            return
          }

          if (typ === 'renegotiate') {
            remoteDescSet = false
            pendingRemoteICE.length = 0
            void startWebRTC('h264')
            return
          }

          if (typ === 'ice_config') {
            const payload = (msg.payload || {}) as Record<string, unknown>
            if (Array.isArray(payload.iceServers) && payload.iceServers.length > 0) {
              iceServersRef.current = payload.iceServers as RTCIceServer[]
            }
            return
          }

          if (typ === 'hello') {
            const payload = (msg.payload || {}) as Record<string, unknown>
            if (payload.type === 'hello') {
              if (Array.isArray(payload.displays)) setDisplays(payload.displays as RemoteDisplay[])
              if (typeof payload.activeDisplayId === 'string') setActiveDisplayId(payload.activeDisplayId)
            } else if (payload.type === 'rtc_state' && typeof payload.netType === 'string') {
              setTransportLabel(payload.netType)
            }
            return
          }

          if (typ === 'close') {
            if (transportModeRef.current === 'relay' && relayWsRef.current?.readyState === WebSocket.OPEN) {
              return
            }
            cleanupConnections()
            setErrMsg(String(msg.error || '目标电脑已断开远程连接'))
            setPhase('error')
            return
          }

          if (typ === 'error') {
            const em = String(msg.error || '连接失败')
            if (!gotSession && device && attempt < 8 && em.includes('离线')) {
              ws.close()
              retryTimerRef.current = window.setTimeout(() => attemptWS(attempt + 1), 1500)
              return
            }
            setAuthSubmitting(false)
            setErrMsg(em)
            setPhase('error')
          }
        }

        ws.onerror = () => {
          if (sessionDeadRef.current || connectGenRef.current !== gen || sigWsRef.current !== ws) return
          if (!gotSession && device && attempt < 6) {
            retryTimerRef.current = window.setTimeout(() => attemptWS(attempt + 1), 1500)
          } else if (!authSucceeded) {
            setAuthSubmitting(false)
            setErrMsg('无法连接国内远程信令服务，请检查网络后重试')
            setPhase('error')
          }
        }

        ws.onclose = () => {
          if (sessionDeadRef.current || connectGenRef.current !== gen || sigWsRef.current !== ws) return
          if (transportModeRef.current === 'relay' && relayWsRef.current?.readyState === WebSocket.OPEN) {
            return
          }
          if (phaseRef.current === 'connecting' || phaseRef.current === 'auth') {
            if (!gotSession && device && attempt < 6) {
              retryTimerRef.current = window.setTimeout(() => attemptWS(attempt + 1), 1500)
              return
            }
            setAuthSubmitting(false)
            setErrMsg('信令连接已断开，请点击重新连接')
            setPhase('error')
          }
        }
      }

      attemptWS(1)
    },
    [cleanupConnections, code, device, openRelaySocket, sendCodeAuth, startRelayFallback, startWebRTC],
  )

  useEffect(() => {
    void connectToHost()
    return () => {
      sessionDeadRef.current = true
      cleanupConnections()
    }
  }, [connectToHost, cleanupConnections])

  // Periodic keepalive ping + FPS telemetry
  useEffect(() => {
    if (phase !== 'streaming') return
    let prevFrames = -1
    const timer = window.setInterval(async () => {
      if (sigWsRef.current?.readyState === WebSocket.OPEN) {
        sigWsRef.current.send(JSON.stringify({ type: 'ping', sessionId: sidRef.current }))
      }
      sendCtrl({ type: 'ping', t: Math.round(performance.now()) })
      if (transportModeRef.current === 'webrtc' && pcRef.current) {
        try {
          const stats = await pcRef.current.getStats()
          stats.forEach((rep) => {
            if (rep.type === 'inbound-rtp' && rep.kind === 'video') {
              const fd = Number(rep.framesDecoded || 0)
              if (prevFrames >= 0 && fd >= prevFrames) {
                setFps(Math.min(120, Math.round((fd - prevFrames) / 2)))
              }
              prevFrames = fd
            }
          })
        } catch {
          // ignore
        }
      } else {
        setFps(Math.round(frameCountRef.current / 2))
        frameCountRef.current = 0
      }
    }, 2000)
    return () => window.clearInterval(timer)
  }, [phase, sendCtrl])

  function submitManualAuthCode() {
    const trimmed = authCodeInput.trim()
    if (!trimmed || authSubmitting) return
    allowLegacyRef.current = legacyHost
    setLegacyHost(false)
    manualAuthAttemptedRef.current = true
    setAuthSubmitting(true)
    setAuthPromptErr('')
    const ws = sigWsRef.current
    if (ws && ws.readyState === WebSocket.OPEN && sidRef.current) {
      sendCodeAuth(ws, trimmed)
    } else {
      void connectToHost(trimmed)
    }
  }

  // Emit explicit modifier down/up around primary key so shortcuts work on BOTH macOS and Windows!
  const sendKeyTap = useCallback(
    (codeStr: string, keyStr: string, overrideMods?: Partial<StickyMods>) => {
      const m: StickyMods = {
        meta: overrideMods?.meta ?? stickyModsRef.current.meta,
        ctrl: overrideMods?.ctrl ?? stickyModsRef.current.ctrl,
        alt: overrideMods?.alt ?? stickyModsRef.current.alt,
        shift: overrideMods?.shift ?? stickyModsRef.current.shift,
      }
      const modKeys: Array<[string, string]> = []
      if (m.ctrl) modKeys.push(['ControlLeft', 'Control'])
      if (m.alt) modKeys.push(['AltLeft', 'Alt'])
      if (m.shift) modKeys.push(['ShiftLeft', 'Shift'])
      if (m.meta) modKeys.push(['MetaLeft', 'Meta'])

      for (const [mc, mk] of modKeys) {
        sendCtrl({ type: 'key', ev: 'down', code: mc, key: mk, ...m })
      }
      sendCtrl({ type: 'key', ev: 'down', code: codeStr, key: keyStr, ...m })
      window.setTimeout(() => {
        sendCtrl({ type: 'key', ev: 'up', code: codeStr, key: keyStr, ...m })
        for (let i = modKeys.length - 1; i >= 0; i--) {
          const [mc, mk] = modKeys[i]
          sendCtrl({ type: 'key', ev: 'up', code: mc, key: mk, meta: false, ctrl: false, alt: false, shift: false })
        }
      }, 32)
      if (!overrideMods && (m.meta || m.ctrl || m.alt || m.shift)) {
        setStickyMods({ meta: false, ctrl: false, alt: false, shift: false })
      }
    },
    [sendCtrl],
  )

  const toggleStickyMod = (k: keyof StickyMods) => {
    setStickyMods((prev) => ({ ...prev, [k]: !prev[k] }))
  }

  const openMobileKeyboard = () => {
    const el = imeRef.current
    if (!el) return
    el.value = IME_SENTINEL
    el.focus()
    try {
      el.setSelectionRange(1, 1)
    } catch {
      // ignore
    }
  }

  const toggleFullscreenLandscape = async () => {
    try {
      if (!document.fullscreenElement) {
        const rootEl = document.documentElement
        if (rootEl.requestFullscreen) {
          await rootEl.requestFullscreen()
        }
        const ori = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> }
        if (ori?.lock) {
          await ori.lock('landscape').catch(() => {})
        }
      } else {
        if (document.exitFullscreen) await document.exitFullscreen()
        const ori = screen.orientation as ScreenOrientation & { unlock?: () => void }
        ori?.unlock?.()
      }
    } catch {
      toast.info('iOS Safari 请点击底部「分享 → 添加到主屏幕」后横持手机即可全屏')
    }
  }

  const applyQuality = (preset: 'smooth' | 'balanced' | 'ultra') => {
    setQualityPreset(preset)
    const isRelay = transportModeRef.current === 'relay'
    const cfg =
      preset === 'smooth'
        ? { fps: isRelay ? 20 : 30, maxMbps: 4, quality: 65 }
        : preset === 'balanced'
          ? { fps: isRelay ? 30 : 60, maxMbps: isRelay ? 6 : 10, quality: 78 }
          : { fps: isRelay ? 30 : 60, maxMbps: isRelay ? 10 : 24, quality: 90 }
    sendCtrl({ type: 'config', ...cfg })
    toast.success(`已切换画质：${preset === 'smooth' ? '流畅省流' : preset === 'balanced' ? '均衡高清' : '极清原画'}`)
    setMenuOpen(false)
  }

  const toggleAudio = () => {
    const nextMuted = !audioMutedRef.current
    audioMutedRef.current = nextMuted
    setAudioMuted(nextMuted)
    const v = videoRef.current
    if (v) {
      v.muted = nextMuted
      if (!nextMuted) void v.play().catch(() => {})
    }
    sendCtrl({ type: 'audio', enabled: !nextMuted })
  }

  // ───────── Pro Touch Gesture Engine (Trackpad + Direct Touch + Pinch Zoom) ─────────
  const touchStateRef = useRef<{
    count: number
    startX: number
    startY: number
    lastX: number
    lastY: number
    moved: boolean
    startTs: number
    lastTapTs: number
    tapDragActive: boolean
    longPressTimer: number | null
    longPressFired: boolean
    pinchStartDist: number
    pinchStartZoom: number
    twoFingerMode: 'none' | 'pinch' | 'scroll'
    twoFingerLastMidX: number
    twoFingerLastMidY: number
    twoFingerMoved: boolean
  }>({
    count: 0,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    moved: false,
    startTs: 0,
    lastTapTs: 0,
    tapDragActive: false,
    longPressTimer: null,
    longPressFired: false,
    pinchStartDist: 0,
    pinchStartZoom: 1,
    twoFingerMode: 'none',
    twoFingerLastMidX: 0,
    twoFingerLastMidY: 0,
    twoFingerMoved: false,
  })

  const clearLongPress = () => {
    if (touchStateRef.current.longPressTimer) {
      window.clearTimeout(touchStateRef.current.longPressTimer)
      touchStateRef.current.longPressTimer = null
    }
  }

  const clientToNormalized = useCallback(
    (clientX: number, clientY: number) => {
      const r = getContentRect()
      if (!r) return null
      return {
        nx: clamp01((clientX - r.left) / r.width),
        ny: clamp01((clientY - r.top) / r.height),
      }
    },
    [getContentRect],
  )

  const clampPan = useCallback((x: number, y: number, z: number) => {
    if (z <= 1.02) return { x: 0, y: 0 }
    const stage = stageRef.current
    const maxX = Math.max(120, ((stage?.clientWidth || 390) * (z - 1)) / 2)
    const maxY = Math.max(100, ((stage?.clientHeight || 640) * (z - 1)) / 2)
    return {
      x: Math.max(-maxX, Math.min(maxX, x)),
      y: Math.max(-maxY, Math.min(maxY, y)),
    }
  }, [])

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (phase !== 'streaming') return
    if (menuOpen) setMenuOpen(false)
    const ts = touchStateRef.current
    const touches = e.touches
    clearLongPress()

    // Release active tap-drag cleanly before transitioning to a 2-finger gesture so left button never sticks
    if (touches.length >= 2 && ts.tapDragActive) {
      ts.tapDragActive = false
      const { nx, ny } = cursorRef.current
      sendCtrl({ type: 'mouse', ev: 'up', btn: 0, nx, ny })
    }

    ts.count = touches.length

    if (touches.length === 1) {
      const t = touches[0]
      const now = performance.now()
      ts.startX = t.clientX
      ts.startY = t.clientY
      ts.lastX = t.clientX
      ts.lastY = t.clientY
      ts.moved = false
      ts.startTs = now
      ts.longPressFired = false
      ts.tapDragActive = false

      if (touchMode === 'direct') {
        const pt = clientToNormalized(t.clientX, t.clientY)
        if (pt) {
          cursorRef.current = pt
          syncVirtualCursorScreen()
          sendCtrl({ type: 'mouse', ev: 'move', nx: pt.nx, ny: pt.ny }, true)
        }
      } else {
        if (!dragLockedRef.current && now - ts.lastTapTs < 240 && now - ts.lastTapTs > 45) {
          ts.tapDragActive = true
          sendCtrl({ type: 'mouse', ev: 'down', btn: 0, nx: cursorRef.current.nx, ny: cursorRef.current.ny })
        }
        syncVirtualCursorScreen()
      }

      if (!dragLockedRef.current) {
        ts.longPressTimer = window.setTimeout(() => {
          if (!ts.moved && ts.count === 1 && !ts.tapDragActive) {
            ts.longPressFired = true
            const { nx, ny } = cursorRef.current
            sendCtrl({ type: 'mouse', ev: 'down', btn: 2, nx, ny })
            window.setTimeout(() => sendCtrl({ type: 'mouse', ev: 'up', btn: 2, nx, ny }), 35)
            const r = getContentRect()
            if (r) triggerRipple(r.left + nx * r.width, r.top + ny * r.height, true)
            navigator.vibrate?.(15)
          }
        }, 360)
      }
    } else if (touches.length === 2) {
      const t0 = touches[0]
      const t1 = touches[1]
      const dx = t1.clientX - t0.clientX
      const dy = t1.clientY - t0.clientY
      ts.pinchStartDist = Math.hypot(dx, dy)
      ts.pinchStartZoom = zoomRef.current
      ts.twoFingerMode = 'none'
      ts.twoFingerLastMidX = (t0.clientX + t1.clientX) / 2
      ts.twoFingerLastMidY = (t0.clientY + t1.clientY) / 2
      ts.twoFingerMoved = false
      ts.startTs = performance.now()
    }
  }

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (phase !== 'streaming') return
    const ts = touchStateRef.current
    const touches = e.touches

    if (touches.length === 1 && ts.count === 1) {
      const t = touches[0]
      const dx = t.clientX - ts.lastX
      const dy = t.clientY - ts.lastY
      const distFromStart = Math.hypot(t.clientX - ts.startX, t.clientY - ts.startY)
      if (distFromStart > 6) {
        ts.moved = true
        clearLongPress()
      }
      ts.lastX = t.clientX
      ts.lastY = t.clientY

      const now = performance.now()
      if (touchMode === 'trackpad') {
        const r = getContentRect()
        if (!r) return
        const speed = Math.hypot(dx, dy)
        const gain = speed > 16 ? 1.9 : speed > 7 ? 1.38 : 0.96
        const nx = clamp01(cursorRef.current.nx + (dx * gain) / Math.max(r.width, 320))
        const ny = clamp01(cursorRef.current.ny + (dy * gain) / Math.max(r.height, 220))
        cursorRef.current = { nx, ny }
        setCursorScreen({ x: r.left + nx * r.width, y: r.top + ny * r.height, visible: true })
        if (now - lastMoveSentRef.current >= 12) {
          lastMoveSentRef.current = now
          sendCtrl({ type: 'mouse', ev: 'move', nx, ny }, true)
        }
      } else {
        if (ts.longPressFired) return
        const pt = clientToNormalized(t.clientX, t.clientY)
        if (!pt) return
        if (ts.moved && !ts.tapDragActive && !dragLockedRef.current) {
          ts.tapDragActive = true
          sendCtrl({ type: 'mouse', ev: 'down', btn: 0, nx: cursorRef.current.nx, ny: cursorRef.current.ny })
        }
        cursorRef.current = pt
        if (now - lastMoveSentRef.current >= 12) {
          lastMoveSentRef.current = now
          sendCtrl({ type: 'mouse', ev: 'move', nx: pt.nx, ny: pt.ny }, true)
        }
      }
    } else if (touches.length === 2) {
      const t0 = touches[0]
      const t1 = touches[1]
      const midX = (t0.clientX + t1.clientX) / 2
      const midY = (t0.clientY + t1.clientY) / 2
      const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY)
      const moveDX = midX - ts.twoFingerLastMidX
      const moveDY = midY - ts.twoFingerLastMidY
      const distDelta = Math.abs(dist - ts.pinchStartDist)
      if (Math.hypot(moveDX, moveDY) > 4 || distDelta > 14) {
        ts.twoFingerMoved = true
      }

      // Lock gesture mode cleanly to pinch vs scroll/pan so fingers never jitter between modes
      if (ts.twoFingerMode === 'none') {
        if (ts.pinchStartDist > 20 && distDelta > 20) {
          ts.twoFingerMode = 'pinch'
        } else if (Math.hypot(moveDX, moveDY) > 10) {
          ts.twoFingerMode = 'scroll'
        }
      }

      if (ts.twoFingerMode === 'pinch' && ts.pinchStartDist > 20) {
        const nextZoom = Math.min(3.2, Math.max(1, ts.pinchStartZoom * (dist / ts.pinchStartDist)))
        if (nextZoom <= 1.03) {
          setZoom(1)
          setPan({ x: 0, y: 0 })
        } else {
          setZoom(nextZoom)
          setPan((prev) => clampPan(prev.x + moveDX, prev.y + moveDY, nextZoom))
        }
      } else if (ts.twoFingerMode === 'scroll') {
        if (zoomRef.current > 1.05) {
          setPan((prev) => clampPan(prev.x + moveDX, prev.y + moveDY, zoomRef.current))
        } else if (Math.abs(moveDX) > 1 || Math.abs(moveDY) > 1) {
          sendCtrl({
            type: 'wheel',
            nx: cursorRef.current.nx,
            ny: cursorRef.current.ny,
            dx: moveDX * 2.2,
            dy: moveDY * 2.4,
          })
        }
      }

      ts.twoFingerLastMidX = midX
      ts.twoFingerLastMidY = midY
    }
  }

  const handleTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    if (phase !== 'streaming') return
    clearLongPress()
    lastTouchEndTsRef.current = performance.now()
    const ts = touchStateRef.current
    const now = performance.now()

    if (ts.count === 2 && !ts.twoFingerMoved && now - ts.startTs < 280 && e.touches.length === 0) {
      const { nx, ny } = cursorRef.current
      sendCtrl({ type: 'mouse', ev: 'down', btn: 2, nx, ny })
      window.setTimeout(() => sendCtrl({ type: 'mouse', ev: 'up', btn: 2, nx, ny }), 35)
      const r = getContentRect()
      if (r) triggerRipple(r.left + nx * r.width, r.top + ny * r.height, true)
      navigator.vibrate?.(12)
      ts.count = 0
      return
    }

    if (ts.tapDragActive && e.touches.length === 0) {
      ts.tapDragActive = false
      const { nx, ny } = cursorRef.current
      sendCtrl({ type: 'mouse', ev: 'up', btn: 0, nx, ny })
      ts.count = 0
      return
    }

    if (ts.count === 1 && !ts.moved && !ts.longPressFired && !dragLockedRef.current && e.touches.length === 0) {
      const { nx, ny } = cursorRef.current
      sendCtrl({ type: 'mouse', ev: 'down', btn: 0, nx, ny })
      window.setTimeout(() => sendCtrl({ type: 'mouse', ev: 'up', btn: 0, nx, ny }), 30)
      const r = getContentRect()
      if (r) triggerRipple(r.left + nx * r.width, r.top + ny * r.height, false)
      ts.lastTapTs = now
    }

    if (e.touches.length === 0) {
      ts.count = 0
      ts.twoFingerMode = 'none'
    }
  }

  // Dedicated cancel handler: release drag cleanly without firing spurious clicks
  const handleTouchCancel = () => {
    clearLongPress()
    const ts = touchStateRef.current
    if (ts.tapDragActive) {
      ts.tapDragActive = false
      const { nx, ny } = cursorRef.current
      sendCtrl({ type: 'mouse', ev: 'up', btn: 0, nx, ny })
    }
    ts.count = 0
    ts.twoFingerMode = 'none'
  }

  // Hardware mouse/wheel passthrough (works on desktop browsers, touchscreen Windows laptops & iPad mouse!)
  const handleDesktopMouse = (evKind: 'move' | 'down' | 'up', e: React.MouseEvent<HTMLDivElement>) => {
    if (phase !== 'streaming') return
    // Suppress browser-synthesized compatibility mouse events immediately following a touch
    if (performance.now() - lastTouchEndTsRef.current < 500) return
    const pt = clientToNormalized(e.clientX, e.clientY)
    if (!pt) return
    cursorRef.current = pt
    if (evKind === 'move') {
      const now = performance.now()
      if (now - lastMoveSentRef.current < 10) return
      lastMoveSentRef.current = now
      sendCtrl({ type: 'mouse', ev: 'move', nx: pt.nx, ny: pt.ny }, true)
    } else {
      e.preventDefault()
      sendCtrl({ type: 'mouse', ev: evKind, btn: e.button, nx: pt.nx, ny: pt.ny })
    }
  }

  const handleDesktopWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (phase !== 'streaming') return
    if (performance.now() - lastTouchEndTsRef.current < 500) return
    const pt = clientToNormalized(e.clientX, e.clientY)
    if (!pt) return
    sendCtrl({ type: 'wheel', nx: pt.nx, ny: pt.ny, dx: -e.deltaX, dy: -e.deltaY })
  }

  // Physical keyboard support (respects CJK IME composition on desktop)
  useEffect(() => {
    if (phase !== 'streaming') return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      if (document.activeElement === imeRef.current) return
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return
      e.preventDefault()
      sendCtrl({
        type: 'key',
        ev: 'down',
        code: e.code,
        key: e.key,
        shift: e.shiftKey,
        ctrl: e.ctrlKey,
        alt: e.altKey,
        meta: e.metaKey,
      })
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      if (document.activeElement === imeRef.current) return
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return
      e.preventDefault()
      sendCtrl({
        type: 'key',
        ev: 'up',
        code: e.code,
        key: e.key,
        shift: e.shiftKey,
        ctrl: e.ctrlKey,
        alt: e.altKey,
        meta: e.metaKey,
      })
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
    }
  }, [phase, sendCtrl])

  const isMacHost = hostPlatform === 'darwin' || hostPlatform === 'macos'

  const resetIMESentinel = (el: HTMLTextAreaElement) => {
    el.value = IME_SENTINEL
    try {
      el.setSelectionRange(1, 1)
    } catch {
      // ignore
    }
  }

  return (
    <div className={s.page}>
      {/* Hidden textarea with zero-width sentinel for reliable iOS/Android CJK IME & Android Backspace */}
      <textarea
        ref={imeRef}
        className={s.imeSink}
        defaultValue={IME_SENTINEL}
        autoComplete='off'
        autoCorrect='off'
        autoCapitalize='off'
        spellCheck={false}
        onCompositionStart={() => {
          imeComposingRef.current = true
        }}
        onCompositionEnd={(e) => {
          imeComposingRef.current = false
          lastCompositionEndTsRef.current = performance.now()
          const committed = (e.data || e.currentTarget.value).replaceAll(IME_SENTINEL, '')
          if (committed) {
            sendCtrl({ type: 'text', text: committed })
          }
          resetIMESentinel(e.currentTarget)
        }}
        onInput={(e) => {
          if (imeComposingRef.current) return
          const raw = e.currentTarget.value
          // Guard trailing input event fired right after compositionend in WebKit/Chrome
          if (performance.now() - lastCompositionEndTsRef.current < 40) {
            resetIMESentinel(e.currentTarget)
            return
          }
          // Android soft keyboards delete the sentinel instead of emitting key='Backspace'
          if (raw.length === 0) {
            sendKeyTap('Backspace', 'Backspace')
            resetIMESentinel(e.currentTarget)
            return
          }
          const clean = raw.replaceAll(IME_SENTINEL, '')
          if (clean) {
            if (clean === '\n') {
              sendKeyTap('Enter', 'Enter')
            } else {
              sendCtrl({ type: 'text', text: clean })
            }
          }
          resetIMESentinel(e.currentTarget)
        }}
        onKeyDown={(e) => {
          if (imeComposingRef.current) return
          if (e.key === 'Backspace') {
            e.preventDefault()
            sendKeyTap('Backspace', 'Backspace')
            resetIMESentinel(e.currentTarget)
          } else if (e.key === 'Enter') {
            e.preventDefault()
            sendKeyTap('Enter', 'Enter')
            resetIMESentinel(e.currentTarget)
          }
        }}
      />

      {/* Video + Canvas Interactive Stage */}
      <div
        ref={stageRef}
        className={s.stageWrap}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchCancel}
        onMouseMove={(e) => handleDesktopMouse('move', e)}
        onMouseDown={(e) => handleDesktopMouse('down', e)}
        onMouseUp={(e) => handleDesktopMouse('up', e)}
        onWheel={handleDesktopWheel}
        onContextMenu={(e) => e.preventDefault()}
      >
        <div
          className={s.viewport}
          style={{
            transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
          }}
        >
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted={audioMuted}
            onLoadedMetadata={() => syncVirtualCursorScreen()}
            onResize={() => syncVirtualCursorScreen()}
            className={transportMode === 'webrtc' ? s.mediaEl : s.mediaHidden}
          />
          <canvas
            ref={canvasRef}
            className={transportMode === 'relay' ? s.mediaEl : s.mediaHidden}
          />
        </div>
      </div>

      {/* Crisp Virtual Cursor for Mobile Trackpad Mode */}
      {phase === 'streaming' && touchMode === 'trackpad' && cursorScreen.visible && (
        <svg
          className={`${s.vCursor}${dragLocked ? ` ${s.vCursorDrag}` : ''}`}
          style={{ left: cursorScreen.x, top: cursorScreen.y }}
          viewBox='0 0 24 24'
        >
          <path
            d='M4 3 L4 20 L9.2 15.2 L12.6 21.5 L15.2 20.1 L11.8 14 L18.5 14 Z'
            fill={dragLocked ? '#38bdf8' : '#ffffff'}
            stroke='#090d16'
            strokeWidth='1.7'
            strokeLinejoin='round'
          />
        </svg>
      )}

      {/* Touch Tap / Right-Click Ripple */}
      {ripple && (
        <div
          key={ripple.id}
          className={`${s.tapRipple}${ripple.right ? ` ${s.tapRippleRight}` : ''}`}
          style={{ left: ripple.x, top: ripple.y }}
        />
      )}

      {/* Gesture Hint Toast */}
      {phase === 'streaming' && gestureHint && (
        <div className={s.gestureHint}>{gestureHint}</div>
      )}

      {/* Top Floating HUD */}
      {!topHudVisible && phase === 'streaming' && (
        <button
          type='button'
          className={s.hudPillToggle}
          onClick={() => setTopHudVisible(true)}
        >
          <ChevronDown size={13} />
          <span>{targetName}</span>
        </button>
      )}

      <div className={`${s.topBar}${!topHudVisible && phase === 'streaming' ? ` ${s.topBarHidden}` : ''}`}>
        <button
          type='button'
          className={`${s.hudBtn} ${s.hudBtnDanger}`}
          title='断开并返回'
          onClick={() => {
            sessionDeadRef.current = true
            cleanupConnections()
            onExit()
          }}
        >
          <X size={14} />
        </button>
        <span className={s.topTitle}>{targetName}</span>
        {phase === 'streaming' && (
          <span
            className={s.statChip}
            title={
              transportMode === 'relay' && relayEncrypted
                ? '画面与键鼠输入经中转服务器转发，内容端到端加密，服务器无法查看。'
                : transportMode === 'relay'
                  ? '浏览器中继仅有 TLS 传输加密，并非端到端加密：中转服务器可以看到画面与键鼠输入。输入敏感信息请改用灵域客户端或 P2P 直连。'
                  : undefined
            }
          >
            {transportLabel} · {fps}fps{rttMs > 0 ? ` · ${rttMs}ms` : ''}
          </span>
        )}
        <button
          type='button'
          className={`${s.hudBtn}${!audioMuted ? ` ${s.hudBtnActive}` : ''}`}
          title={audioMuted ? '开启远端声音' : '静音'}
          onClick={toggleAudio}
        >
          {audioMuted ? <VolumeX size={14} /> : <Volume2 size={14} />}
        </button>
        <button
          type='button'
          className={s.hudBtn}
          title={isFullscreen ? '退出全屏' : '全屏横屏'}
          onClick={() => void toggleFullscreenLandscape()}
        >
          {isFullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
        </button>
        <button
          type='button'
          className={`${s.hudBtn}${menuOpen ? ` ${s.hudBtnActive}` : ''}`}
          title='更多设置'
          onClick={() => setMenuOpen((v) => !v)}
        >
          <SlidersHorizontal size={14} />
        </button>
        {phase === 'streaming' && (
          <button
            type='button'
            className={s.hudBtn}
            title='收起顶栏'
            onClick={() => {
              setTopHudVisible(false)
              setMenuOpen(false)
            }}
          >
            <ChevronUp size={14} />
          </button>
        )}
      </div>

      {/* More Options Sheet */}
      {menuOpen && (
        <div className={s.menuSheet}>
          <div className={s.menuLabel}>画质档位</div>
          {(
            [
              { id: 'smooth', label: '流畅省流 (30fps · 4M)' },
              { id: 'balanced', label: '均衡高清 (60fps · 10M)' },
              { id: 'ultra', label: '极清原画 (60fps · 24M)' },
            ] as const
          ).map((q) => (
            <button
              key={q.id}
              type='button'
              className={`${s.menuItem}${qualityPreset === q.id ? ` ${s.menuItemActive}` : ''}`}
              onClick={() => applyQuality(q.id)}
            >
              <span>{q.label}</span>
              {qualityPreset === q.id && <span>✓</span>}
            </button>
          ))}

          {displays.length > 1 && (
            <>
              <div className={s.menuLabel}>切换显示器</div>
              {displays.map((d) => (
                <button
                  key={d.id}
                  type='button'
                  className={`${s.menuItem}${activeDisplayId === d.id ? ` ${s.menuItemActive}` : ''}`}
                  onClick={() => {
                    setActiveDisplayId(d.id)
                    sendCtrl({ type: 'config', displayId: d.id })
                    setMenuOpen(false)
                  }}
                >
                  <span>{d.name || d.id}</span>
                  <span>
                    {d.width}×{d.height}
                  </span>
                </button>
              ))}
            </>
          )}

          <div className={s.menuLabel}>远端操作</div>
          <button
            type='button'
            className={s.menuItem}
            onClick={() => {
              sendCtrl({ type: 'keyframe' })
              setMenuOpen(false)
              toast.success('已请求刷新画面关键帧')
            }}
          >
            <span>刷新画面</span>
            <RefreshCw size={13} />
          </button>
          <button
            type='button'
            className={s.menuItem}
            onClick={() => {
              sendCtrl({ type: 'host_op', op: hostMuted ? 'unmute' : 'mute' })
              setMenuOpen(false)
            }}
          >
            <span>{hostMuted ? '恢复被控端外放' : '静音被控端外放'}</span>
            {hostMuted ? <Volume2 size={13} /> : <VolumeX size={13} />}
          </button>
          <button
            type='button'
            className={s.menuItem}
            onClick={() => {
              sendCtrl({ type: 'host_op', op: 'lock' })
              setMenuOpen(false)
            }}
          >
            <span>立即锁定电脑屏幕</span>
            <Lock size={13} />
          </button>
        </div>
      )}

      {/* Bottom Collapsible Virtual Dock & Shortcut Bar */}
      {phase === 'streaming' && !dockVisible && (
        <button
          type='button'
          className={s.dockFab}
          style={keyboardInset > 0 ? { bottom: keyboardInset + 14 } : undefined}
          title='展开操控栏'
          onClick={() => setDockVisible(true)}
        >
          <Keyboard size={19} />
        </button>
      )}

      {phase === 'streaming' && dockVisible && (
        <div
          className={s.dockWrap}
          style={keyboardInset > 0 ? { bottom: keyboardInset + 8 } : undefined}
        >
          <div className={s.dockPanel}>
            {shortcutsOpen && (
              <>
                <div className={s.dockRow}>
                  <button
                    type='button'
                    className={`${s.keyBtn}${stickyMods.meta ? ` ${s.keyBtnSticky}` : ''}`}
                    onClick={() => toggleStickyMod('meta')}
                  >
                    {isMacHost ? '⌘ Cmd' : '⊞ Win'}
                  </button>
                  <button
                    type='button'
                    className={`${s.keyBtn}${stickyMods.ctrl ? ` ${s.keyBtnSticky}` : ''}`}
                    onClick={() => toggleStickyMod('ctrl')}
                  >
                    Ctrl
                  </button>
                  <button
                    type='button'
                    className={`${s.keyBtn}${stickyMods.alt ? ` ${s.keyBtnSticky}` : ''}`}
                    onClick={() => toggleStickyMod('alt')}
                  >
                    {isMacHost ? '⌥ Opt' : 'Alt'}
                  </button>
                  <button
                    type='button'
                    className={`${s.keyBtn}${stickyMods.shift ? ` ${s.keyBtnSticky}` : ''}`}
                    onClick={() => toggleStickyMod('shift')}
                  >
                    Shift
                  </button>
                  <button type='button' className={s.keyBtn} onClick={() => sendKeyTap('Escape', 'Escape')}>
                    Esc
                  </button>
                  <button type='button' className={s.keyBtn} onClick={() => sendKeyTap('Tab', 'Tab')}>
                    Tab
                  </button>
                  <button type='button' className={s.keyBtn} onClick={() => sendKeyTap('Enter', 'Enter')}>
                    ↩
                  </button>
                  <button type='button' className={s.keyBtn} onClick={() => sendKeyTap('Backspace', 'Backspace')}>
                    ⌫
                  </button>
                  <button type='button' className={s.keyBtn} onClick={() => sendKeyTap('ArrowLeft', 'ArrowLeft')}>
                    ←
                  </button>
                  <button type='button' className={s.keyBtn} onClick={() => sendKeyTap('ArrowUp', 'ArrowUp')}>
                    ↑
                  </button>
                  <button type='button' className={s.keyBtn} onClick={() => sendKeyTap('ArrowDown', 'ArrowDown')}>
                    ↓
                  </button>
                  <button type='button' className={s.keyBtn} onClick={() => sendKeyTap('ArrowRight', 'ArrowRight')}>
                    →
                  </button>
                </div>

                <div className={s.dockRow}>
                  <button
                    type='button'
                    className={s.keyBtn}
                    onClick={() =>
                      sendKeyTap('KeyC', 'c', isMacHost ? { meta: true } : { ctrl: true })
                    }
                  >
                    复制
                  </button>
                  <button
                    type='button'
                    className={s.keyBtn}
                    onClick={() =>
                      sendKeyTap('KeyV', 'v', isMacHost ? { meta: true } : { ctrl: true })
                    }
                  >
                    粘贴
                  </button>
                  <button
                    type='button'
                    className={s.keyBtn}
                    onClick={() =>
                      sendKeyTap('KeyZ', 'z', isMacHost ? { meta: true } : { ctrl: true })
                    }
                  >
                    撤销
                  </button>
                  <button
                    type='button'
                    className={s.keyBtn}
                    onClick={() =>
                      sendKeyTap('KeyA', 'a', isMacHost ? { meta: true } : { ctrl: true })
                    }
                  >
                    全选
                  </button>
                  <button
                    type='button'
                    className={s.keyBtn}
                    onClick={() =>
                      sendKeyTap('Tab', 'Tab', isMacHost ? { meta: true } : { alt: true })
                    }
                  >
                    切应用
                  </button>
                  <button
                    type='button'
                    className={s.keyBtn}
                    onClick={() =>
                      isMacHost
                        ? sendKeyTap('Space', ' ', { meta: true })
                        : sendKeyTap('KeyD', 'd', { meta: true })
                    }
                  >
                    {isMacHost ? '聚焦搜索' : '显示桌面'}
                  </button>
                  <button
                    type='button'
                    className={s.keyBtn}
                    onClick={() =>
                      isMacHost
                        ? sendKeyTap('Escape', 'Escape', { meta: true, alt: true })
                        : sendKeyTap('Escape', 'Escape', { ctrl: true, shift: true })
                    }
                  >
                    {isMacHost ? '强退窗口' : '任务管理器'}
                  </button>
                </div>
              </>
            )}

            <div className={s.dockRow}>
              <button type='button' className={s.keyBtn} onClick={openMobileKeyboard}>
                <Keyboard size={14} />
                键盘
              </button>
              <button
                type='button'
                className={`${s.keyBtn}${shortcutsOpen ? ` ${s.keyBtnSticky}` : ''}`}
                onClick={() => setShortcutsOpen((v) => !v)}
              >
                快捷键
              </button>
              <button
                type='button'
                className={`${s.keyBtn}${touchMode === 'trackpad' ? ` ${s.keyBtnSticky}` : ''}`}
                onClick={() => {
                  const next = touchMode === 'trackpad' ? 'direct' : 'trackpad'
                  setTouchMode(next)
                  setGestureHint(
                    next === 'trackpad'
                      ? '已切回触控板模式：单指滑动光标 · 轻点左键 · 长按右键'
                      : '已切至直触模式：点哪按哪 · 长按右键',
                  )
                }}
              >
                {touchMode === 'trackpad' ? <MousePointer2 size={13} /> : <Hand size={13} />}
                {touchMode === 'trackpad' ? '触控板' : '直触'}
              </button>
              <button
                type='button'
                className={s.keyBtn}
                onClick={() => {
                  const { nx, ny } = cursorRef.current
                  sendCtrl({ type: 'mouse', ev: 'down', btn: 2, nx, ny })
                  window.setTimeout(() => sendCtrl({ type: 'mouse', ev: 'up', btn: 2, nx, ny }), 35)
                }}
              >
                右键
              </button>
              <button
                type='button'
                className={`${s.keyBtn}${dragLocked ? ` ${s.keyBtnSticky}` : ''}`}
                onClick={() => {
                  const next = !dragLockedRef.current
                  dragLockedRef.current = next
                  setDragLocked(next)
                  const { nx, ny } = cursorRef.current
                  sendCtrl({ type: 'mouse', ev: next ? 'down' : 'up', btn: 0, nx, ny })
                }}
              >
                {dragLocked ? '松开拖拽' : '拖拽'}
              </button>
              {zoom > 1.05 && (
                <button
                  type='button'
                  className={s.keyBtn}
                  onClick={() => {
                    setZoom(1)
                    setPan({ x: 0, y: 0 })
                  }}
                >
                  <RotateCcw size={13} />
                  1×
                </button>
              )}
              <button
                type='button'
                className={s.keyBtn}
                title='收起底栏'
                onClick={() => setDockVisible(false)}
              >
                <ChevronDown size={14} />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Connecting Overlay */}
      {phase === 'connecting' && (
        <div className={s.centerOverlay}>
          <div className={s.modalCard}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <Loader2 size={19} className='animate-spin' style={{ color: '#38bdf8' }} />
              <div className={s.modalTitle}>正在连接「{targetName}」</div>
            </div>
            <div className={s.modalSub}>{statusText}</div>
            <div className={s.modalBtns}>
              <button
                type='button'
                className={s.secBtn}
                onClick={() => {
                  sessionDeadRef.current = true
                  cleanupConnections()
                  onExit()
                }}
              >
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Manual 6-char Verification Code / Password Modal */}
      {phase === 'auth' && (
        <div className={s.centerOverlay}>
          <div className={s.modalCard}>
            <div className={s.modalTitle}>输入远程验证码</div>
            <div className={s.modalSub}>
              请输入「{targetName}」灵域客户端上显示的 6 位临时验证码或永久访问密码：
            </div>
            {authPromptErr && <div className={s.modalErr}>{authPromptErr}</div>}
            {legacyHost && (
              <div className={s.modalErr}>
                目标电脑的灵域客户端版本较旧，无法确认验证码只会交给它本人（中转服务器可能截获）。建议先升级目标电脑；确认服务器可信时可以继续。
              </div>
            )}
            <input
              type='text'
              className={s.codeInput}
              placeholder='6 位验证码 / 永久密码'
              value={authCodeInput}
              autoFocus
              onChange={(e) => setAuthCodeInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') submitManualAuthCode()
              }}
            />
            <div className={s.modalBtns}>
              <button
                type='button'
                className={s.secBtn}
                onClick={() => {
                  sessionDeadRef.current = true
                  cleanupConnections()
                  onExit()
                }}
              >
                取消
              </button>
              <button
                type='button'
                className={s.connectBtn}
                style={{ width: 'auto', padding: '0 18px', height: 38 }}
                disabled={authSubmitting || !authCodeInput.trim()}
                onClick={submitManualAuthCode}
              >
                {authSubmitting ? '验证中…' : legacyHost ? '仍要发送验证码' : '立即连接'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Error / Disconnected Overlay */}
      {phase === 'error' && (
        <div className={s.centerOverlay}>
          <div className={s.modalCard}>
            <div className={s.modalTitle}>连接中断</div>
            <div className={s.modalErr}>{errMsg || '无法连接到目标电脑'}</div>
            <div className={s.modalSub}>
              请确认目标电脑已升级至 灵域 v2.6.3+ 并保持在线。
            </div>
            <div className={s.modalBtns}>
              <button type='button' className={s.secBtn} onClick={onExit}>
                返回列表
              </button>
              <button
                type='button'
                className={s.connectBtn}
                style={{ width: 'auto', padding: '0 18px', height: 38 }}
                onClick={() => void connectToHost()}
              >
                重新连接
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
