import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { probeLocalLoopbackAgent, type LocalAgentProbe } from '@/lib/local-agent'
import { SR_CN_ENTRY_ORIGIN } from '@/lib/smartrealm-config'
import { useQuery } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import {
  ArrowUpCircle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  Copy,
  Download,
  Laptop,
  Radio,
  RefreshCw,
  ShieldCheck,
  Terminal,
  User,
} from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { profileQueryFn } from '@/lib/profile'
import { useAuthStore } from '@/stores/auth-store'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

interface OverviewDevice {
  device: string
  alias?: string
  label?: string
  hostname?: string
  model?: string
  osUser?: string
  agentVersion?: string
  source?: string
  os?: string
  arch?: string
  offline?: boolean
  received?: number
  access?: {
    computer?: string
    model?: string
    osUser?: string
    agentVersion?: string
    source?: string
    region?: string
    isp?: string
  }
}

interface OverviewPayload {
  time?: number
  latestAgentVersion?: string
  clients?: Record<string, { name?: string; devices?: OverviewDevice[] }>
}

function normalizeVersion(v?: string): string {
  const s = (v ?? '').trim()
  if (!s) return ''
  return s.startsWith('v') || s.startsWith('V') ? 'v' + s.slice(1) : 'v' + s
}

function compareSemver(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0)
  const pb = b.replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0)
  for (let i = 0; i < 3; i++) {
    const da = pa[i] ?? 0
    const db = pb[i] ?? 0
    if (da !== db) return da > db ? 1 : -1
  }
  return 0
}

function detectBrowserOS(): 'darwin' | 'windows' | 'linux' {
  if (typeof navigator === 'undefined') return 'darwin'
  const ua = (navigator.userAgent || '').toLowerCase()
  if (ua.includes('windows')) return 'windows'
  if (ua.includes('mac os') || ua.includes('macintosh')) return 'darwin'
  return 'linux'
}

function isIpLike(v?: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test((v ?? '').trim())
}

function resolveDeviceName(d: OverviewDevice): string {
  const computer = (d.access?.computer ?? '').replace(/\.local$/i, '').trim()
  const label = (d.label ?? '').trim()
  const host = (d.hostname ?? '').replace(/\.local$/i, '').trim()
  if (d.alias?.trim()) return d.alias.trim()
  if (label && (!isIpLike(label) || !computer)) return label
  if (computer && !isIpLike(computer)) return computer
  if (host && !isIpLike(host)) return host
  return label || `设备 ${d.device.slice(0, 6)}`
}

interface SubEntry {
  id: number
  name?: string
  filename?: string
}

export function AgentUpdateChecker() {
  const { auth } = useAuthStore()
  const navigate = useNavigate()
  const browserOS = useMemo(() => detectBrowserOS(), [])
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const [probingLocal, setProbingLocal] = useState(false)
  const [upgrading, setUpgrading] = useState(false)
  const [localProbe, setLocalProbe] = useState<LocalAgentProbe | null>(null)

  const { data: profile } = useQuery({
    queryKey: ['profile'],
    queryFn: profileQueryFn,
    enabled: Boolean(auth.accessToken),
    staleTime: 5 * 60 * 1000,
  })

  const { data: subsData } = useQuery({
    queryKey: ['sr-agent-checker-subs'],
    queryFn: async () => {
      const res = await api.get<{ subscriptions?: SubEntry[] }>(
        '/api/subscriptions'
      )
      return res.data?.subscriptions ?? []
    },
    enabled: Boolean(auth.accessToken),
    staleTime: 5 * 60 * 1000,
    retry: false,
  })

  const { data, isFetching, refetch } = useQuery({
    queryKey: ['sr-agent-version-check'],
    queryFn: async () => {
      const res = await api.get<OverviewPayload>('/api/smartrealm/overview')
      return res.data
    },
    enabled: Boolean(auth.accessToken),
    staleTime: 60 * 1000,
    refetchInterval: 2 * 60 * 1000,
    retry: false,
  })

  const lastProbeAtRef = useRef(0)
  const prevStatusRef = useRef<'latest' | 'outdated' | 'legacy' | 'none'>('none')

  const runLocalProbe = useCallback(async (force = false) => {
    const now = Date.now()
    if (!force && now - lastProbeAtRef.current < 3000) return
    lastProbeAtRef.current = now
    setProbingLocal(true)
    try {
      const hit = await probeLocalLoopbackAgent(force)
      setLocalProbe(hit)
    } finally {
      setProbingLocal(false)
    }
  }, [])

  useEffect(() => {
    if (!auth.accessToken) return
    void runLocalProbe(true)
    const onResume = () => {
      if (document.hidden) return
      void runLocalProbe(true)
      void refetch()
    }
    window.addEventListener('focus', onResume)
    document.addEventListener('visibilitychange', onResume)
    return () => {
      window.removeEventListener('focus', onResume)
      document.removeEventListener('visibilitychange', onResume)
    }
  }, [auth.accessToken, runLocalProbe, refetch])

  const latestVersion = normalizeVersion(data?.latestAgentVersion)

  // Match strictly the current logged-in user's own device on this OS as fallback
  // when local loopback (v0.3.5+) isn't reachable (e.g. Safari blocks https->http loopback,
  // or device is still on v0.3.0-v0.3.4).
  const matchedOwnDevice = useMemo(() => {
    const clientsMap = data?.clients ?? {}
    const allDevices = Object.values(clientsMap).flatMap((c) => c.devices ?? [])
    if (localProbe?.deviceId) {
      const exact = allDevices.find((d) => d.device === localProbe.deviceId)
      if (exact) return exact
    }

    const uname = (profile?.username ?? '').toLowerCase()
    const shortUname = uname.replace(/^sr-/, '')

    // Resolve the logged-in user's own subscription FIDs from /api/subscriptions
    const ownFids = new Set<string>()
    for (const sub of subsData ?? []) {
      const fname = (sub.filename ?? '').toLowerCase()
      const sname = (sub.name ?? '').toLowerCase()
      if (
        !uname ||
        fname === `smartrealm-${uname}.yaml` ||
        fname === `smartrealm-${shortUname}.yaml` ||
        sname === uname ||
        sname === shortUname
      ) {
        ownFids.add(String(sub.id))
      }
    }

    // Filter to ONLY devices belonging to the current user's subscription(s)
    // (for regular users /api/smartrealm/overview already returns only their own clients)
    const ownPool =
      ownFids.size > 0
        ? Object.entries(clientsMap)
            .filter(([fid]) => ownFids.has(String(fid)))
            .flatMap(([, c]) => c.devices ?? [])
        : profile?.is_admin
          ? []
          : allDevices

    const sameOs = ownPool.filter(
      (d) => (d.os ?? '').toLowerCase() === browserOS
    )
    const candidates = sameOs.length ? sameOs : ownPool
    // Prefer modern enrolled online agent over legacy static reporter, then newest version
    const ranked = [...candidates].sort((a, b) => {
      const aOnline = a.offline ? 0 : 1
      const bOnline = b.offline ? 0 : 1
      if (aOnline !== bOnline) return bOnline - aOnline
      const aModern = a.source === 'static' ? 0 : 1
      const bModern = b.source === 'static' ? 0 : 1
      if (aModern !== bModern) return bModern - aModern
      const aUserMatch =
        (a.access?.osUser || a.osUser || '').toLowerCase() === shortUname
          ? 1
          : 0
      const bUserMatch =
        (b.access?.osUser || b.osUser || '').toLowerCase() === shortUname
          ? 1
          : 0
      if (aUserMatch !== bUserMatch) return bUserMatch - aUserMatch
      return (b.received ?? 0) - (a.received ?? 0)
    })
    return ranked[0] ?? null
  }, [data, subsData, profile?.username, profile?.is_admin, browserOS, localProbe?.deviceId])

  const detectedMode: 'direct' | 'matched' | 'none' = localProbe
    ? 'direct'
    : matchedOwnDevice
      ? 'matched'
      : 'none'

  const probeVer = normalizeVersion(localProbe?.version)
  const overviewVer = normalizeVersion(
    matchedOwnDevice?.access?.agentVersion || matchedOwnDevice?.agentVersion
  )
  const currentVersion =
    probeVer && overviewVer && localProbe?.deviceId && matchedOwnDevice?.device === localProbe.deviceId
      ? compareSemver(overviewVer, probeVer) > 0
        ? overviewVer
        : probeVer
      : probeVer || overviewVer
  const isLegacyStatic =
    !localProbe && matchedOwnDevice?.source === 'static'

  const status: 'latest' | 'outdated' | 'legacy' | 'none' = (() => {
    if (detectedMode === 'none') return 'none'
    if (isLegacyStatic) return 'legacy'
    if (
      latestVersion &&
      (!currentVersion || compareSemver(currentVersion, latestVersion) < 0)
    ) {
      return 'outdated'
    }
    return 'latest'
  })()

  // While an update is pending, periodically re-probe the local agent so upgrading
  // directly in the desktop app auto-clears the "本机可更新" badge without manual refresh.
  useEffect(() => {
    if (!auth.accessToken || status !== 'outdated') return
    const id = window.setInterval(() => {
      if (!document.hidden) {
        void runLocalProbe(true)
      }
    }, 12_000)
    return () => window.clearInterval(id)
  }, [auth.accessToken, status, runLocalProbe])

  useEffect(() => {
    if (prevStatusRef.current === 'outdated' && status === 'latest' && currentVersion) {
      toast.success(`本机灵域客户端已更新至 ${currentVersion}`)
    }
    prevStatusRef.current = status
  }, [status, currentVersion])

  const origin =
    SR_CN_ENTRY_ORIGIN ||
    (typeof window !== 'undefined' && window.location.origin
      ? window.location.origin
      : '')
  const isWin = (localProbe?.os || browserOS) === 'windows'
  const upgradeCmd = isWin
    ? `$env:SR_SERVER="${origin}"; irm ${origin}/agent/upgrade.ps1 | iex`
    : `curl -fsSL ${origin}/agent/upgrade.sh | bash -s -- --server ${origin}`

  const copyCommand = async () => {
    try {
      await navigator.clipboard.writeText(upgradeCmd)
      setCopied(true)
      toast.success('已复制本机离线验签升级命令')
      setTimeout(() => setCopied(false), 1800)
    } catch {
      toast.error('复制失败，请手动复制')
    }
  }

  const recheckAll = async () => {
    await Promise.all([runLocalProbe(true), refetch()])
  }

  const supportsAutoHotUpgrade = Boolean(
    currentVersion && compareSemver(currentVersion, 'v0.3.6') >= 0
  )
  const supportsInstantInPageTrigger = Boolean(
    localProbe?.canTrigger ||
      (currentVersion && compareSemver(currentVersion, 'v0.3.9') >= 0)
  )
  const canInPageUpdate = Boolean(
    status === 'outdated' &&
      latestVersion &&
      (localProbe?.canTrigger ||
        (supportsInstantInPageTrigger &&
          matchedOwnDevice &&
          !matchedOwnDevice.offline))
  )

  const handleInPageUpgrade = async () => {
    if (!latestVersion || upgrading) return
    setUpgrading(true)
    try {
      let triggered = false
      // 1. Prefer direct local loopback trigger (works even when v2rayN is in standby!)
      if (localProbe?.canTrigger) {
        try {
          const res = await fetch('http://127.0.0.1:28931/upgrade', {
            method: 'POST',
            mode: 'cors',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ target: latestVersion }),
          })
          if (res.ok || res.status === 202) {
            const payload = (await res.json().catch(() => ({}))) as {
              status?: string
              version?: string
            }
            if (payload.status === 'up-to-date') {
              await recheckAll()
              toast.success(
                `本机 Agent 已是最新版本 ${normalizeVersion(payload.version) || latestVersion}`
              )
              return
            }
            triggered = true
          }
        } catch {
          // fall through to VPS remote control
        }
      }
      // 2. Fallback / Safari path: enqueue remote Ed25519-verified upgrade via VPS control channel (v0.3.9+)
      if (
        !triggered &&
        supportsInstantInPageTrigger &&
        matchedOwnDevice?.device
      ) {
        await api.post('/api/smartrealm/overview', {
          action: 'upgrade',
          device: matchedOwnDevice.device,
        })
        triggered = true
      }
      if (!triggered) {
        toast.error('当前设备暂不支持页面直推，请使用下方终端命令完成升级')
        return
      }
      toast.success(`已向本机下发离线验签热更新指令（目标 ${latestVersion}），约 3–5 秒生效…`)
      // Poll for new version up to 15s
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setTimeout(r, 2500))
        const hit = await probeLocalLoopbackAgent()
        if (hit) {
          setLocalProbe(hit)
          if (
            compareSemver(normalizeVersion(hit.version), latestVersion) >= 0
          ) {
            await refetch()
            toast.success(`本机 Agent 已热更新至 ${normalizeVersion(hit.version)}！`)
            return
          }
        }
        const refreshed = await refetch()
        const devId = matchedOwnDevice?.device
        if (devId && refreshed.data?.clients) {
          const all = Object.values(refreshed.data.clients).flatMap(
            (c) => c.devices ?? []
          )
          const found = all.find((d) => d.device === devId)
          const newVer = normalizeVersion(
            found?.access?.agentVersion || found?.agentVersion
          )
          if (newVer && compareSemver(newVer, latestVersion) >= 0) {
            toast.success(`本机 Agent 已热更新至 ${newVer}！`)
            return
          }
        }
      }
      toast.info('热更新指令已送达，如稍后仍显示旧版本请点「重新检测」')
    } catch (e: any) {
      toast.error(
        e?.response?.data?.detail ||
          '下发更新指令失败，可使用下方终端命令升级'
      )
    } finally {
      setUpgrading(false)
    }
  }

  if (!latestVersion && detectedMode === 'none') return null

  const machineName =
    localProbe?.computer ||
    (matchedOwnDevice ? resolveDeviceName(matchedOwnDevice) : '当前电脑')
  const machineModel =
    localProbe?.model ||
    matchedOwnDevice?.model ||
    matchedOwnDevice?.access?.model ||
    (browserOS === 'darwin'
      ? 'macOS'
      : browserOS === 'windows'
        ? 'Windows'
        : 'Linux')
  const machineUser =
    localProbe?.osUser ||
    matchedOwnDevice?.access?.osUser ||
    matchedOwnDevice?.osUser

  const needsAction = status === 'outdated' || status === 'legacy'

  return (
    <>
      <button
        type='button'
        onClick={() => {
          setOpen(true)
          void recheckAll()
        }}
        title={
          status === 'latest'
            ? `本机灵域客户端已是最新 (${currentVersion})`
            : needsAction
              ? `当前电脑灵域客户端可更新至 ${latestVersion}，点击查看`
              : `检测当前电脑灵域客户端版本（服务端最新 ${latestVersion}）`
        }
        aria-label='本机灵域客户端版本检测'
        className={`relative hidden h-8.5 cursor-pointer items-center gap-1.5 rounded-lg border px-2 text-xs font-medium transition-colors md:inline-flex sm:px-2.5 ${
          needsAction
            ? 'border-amber-500/40 bg-amber-500/10 text-amber-700 hover:bg-amber-500/15 dark:text-amber-300'
            : 'border-border bg-card/85 text-muted-foreground hover:border-primary/40 hover:text-foreground'
        }`}
      >
        {needsAction ? (
          <>
            <ArrowUpCircle className='size-3.5 shrink-0' />
            <span className='hidden whitespace-nowrap lg:inline'>
              本机可更新
            </span>
            <span className='size-1.5 rounded-full bg-amber-500' />
          </>
        ) : status === 'latest' ? (
          <>
            <CheckCircle2 className='size-3.5 shrink-0 text-emerald-500' />
            <span className='hidden whitespace-nowrap lg:inline'>
              本机 {currentVersion}
            </span>
          </>
        ) : (
          <>
            <Laptop className='size-3.5 shrink-0' />
            <span className='hidden whitespace-nowrap lg:inline'>
              客户端检测
            </span>
          </>
        )}
      </button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className='flex max-h-[85vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-[620px]'>
          <DialogHeader className='border-b border-border/70 px-6 pt-5 pb-4 pr-12 text-left'>
            <DialogTitle className='flex items-center gap-2 text-[16px] font-semibold tracking-tight'>
              <span className='flex size-7 items-center justify-center rounded-lg bg-primary/10 text-primary'>
                <Laptop className='size-4' />
              </span>
              本机 灵域客户端检测
            </DialogTitle>
            <DialogDescription className='text-xs text-muted-foreground'>
              检测当前电脑的「灵域 · CloudRealm」客户端版本并与服务端 Ed25519 签名版比对；其他设备可在「监控中心」查看。
            </DialogDescription>
          </DialogHeader>

          <div className='flex-1 space-y-4 overflow-y-auto px-6 py-4'>
            {/* Current Machine Status Card */}
            <div className='rounded-xl border border-border/80 bg-muted/30 p-4'>
              <div className='flex flex-wrap items-start justify-between gap-3'>
                <div className='flex items-start gap-3'>
                  <div
                    className={`mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-xl ${
                      status === 'latest'
                        ? 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                        : needsAction
                          ? 'bg-amber-500/12 text-amber-600 dark:text-amber-400'
                          : 'bg-muted text-muted-foreground'
                    }`}
                  >
                    {status === 'latest' ? (
                      <ShieldCheck className='size-5' />
                    ) : needsAction ? (
                      <ArrowUpCircle className='size-5' />
                    ) : (
                      <Laptop className='size-5' />
                    )}
                  </div>
                  <div>
                    <div className='flex flex-wrap items-center gap-2'>
                      <span className='text-sm font-semibold text-foreground'>
                        {machineName}
                      </span>
                      {detectedMode === 'direct' ? (
                        <>
                          <span className='inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300'>
                            <Radio className='size-2.5' />
                            本机直连探测
                          </span>
                          {localProbe?.proxyActive === false && (
                            <span className='inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground'>
                              代理待机中（可在灵域主界面一键开启）
                            </span>
                          )}
                          {localProbe?.autoUpgrade && (
                            <span className='inline-flex items-center rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary'>
                              已启用自动热更
                            </span>
                          )}
                        </>
                      ) : detectedMode === 'matched' ? (
                        <span className='inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary'>
                          当前账号设备匹配
                        </span>
                      ) : null}
                    </div>
                    <div className='mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11.5px] text-muted-foreground'>
                      <span className='font-mono'>{machineModel}</span>
                      {machineUser && (
                        <span className='inline-flex items-center gap-1 font-mono'>
                          <User className='size-3' />
                          {machineUser}
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                <Button
                  variant='outline'
                  size='sm'
                  className='h-8 gap-1.5 rounded-lg px-3 text-xs'
                  disabled={isFetching || probingLocal}
                  onClick={() => void recheckAll()}
                >
                  <RefreshCw
                    className={`size-3.5 ${
                      isFetching || probingLocal ? 'animate-spin' : ''
                    }`}
                  />
                  重新检测
                </Button>
              </div>

              {/* Version Comparison Row */}
              <div className='mt-4 grid grid-cols-2 gap-2.5'>
                <div className='rounded-lg border border-border/70 bg-background/80 px-3 py-2'>
                  <div className='text-[11px] text-muted-foreground'>
                    本机当前版本
                  </div>
                  <div className='mt-0.5 font-mono text-sm font-semibold text-foreground'>
                    {status === 'none'
                      ? '未检测到灵域客户端'
                      : status === 'legacy'
                        ? '早期版本'
                        : currentVersion || '旧版（未上报版本）'}
                  </div>
                </div>
                <div className='rounded-lg border border-border/70 bg-background/80 px-3 py-2'>
                  <div className='flex items-center justify-between text-[11px] text-muted-foreground'>
                    <span>服务端最新版本</span>
                    <span className='inline-flex items-center gap-0.5 text-emerald-600 dark:text-emerald-400'>
                      <ShieldCheck className='size-3' />
                      Ed25519
                    </span>
                  </div>
                  <div className='mt-0.5 font-mono text-sm font-semibold text-primary'>
                    {latestVersion || '—'}
                  </div>
                </div>
              </div>

              {status === 'outdated' && (
                <div className='mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-800 dark:text-amber-300'>
                  <span>
                    {canInPageUpdate
                      ? `检测到本机灵域客户端运行中，支持直接从页面一键离线验签更新至 ${latestVersion}（自动校验 Ed25519 + SHA256）。`
                      : localProbe?.autoUpgrade
                        ? `本机已开启后台自动热更，在线时将自动升至 ${latestVersion}；也可直接打开客户端点击版本号手动升级。`
                        : supportsAutoHotUpgrade
                          ? `发现新版本 ${latestVersion}（当前 ${currentVersion}）。为避免后台意外断网，默认不静默重启——请打开本机「灵域」客户端点击左上角版本号升级，或直接下载下方新版安装包。`
                          : '当前版本较旧，建议直接下载下方最新桌面安装包覆盖安装，升级后永久支持应用内一键验签更新。'}
                  </span>
                  {canInPageUpdate && (
                    <Button
                      size='sm'
                      className='h-7.5 shrink-0 gap-1.5 rounded-lg px-3 text-xs'
                      disabled={upgrading}
                      onClick={() => void handleInPageUpgrade()}
                    >
                      <RefreshCw
                        className={`size-3.5 ${upgrading ? 'animate-spin' : ''}`}
                      />
                      {upgrading
                        ? '正在更新…'
                        : `一键更新至 ${latestVersion}`}
                    </Button>
                  )}
                </div>
              )}

              {status === 'latest' && (
                <div className='mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300'>
                  <span className='inline-flex items-center gap-2'>
                    <CheckCircle2 className='size-4 shrink-0' />
                    当前电脑已是最新「灵域 · CloudRealm」全合一签名版（内置代理 · 异地组网 · 原生远程桌面）。
                  </span>
                </div>
              )}

              {status === 'legacy' && (
                <div className='mt-3 flex items-center justify-between gap-3 rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300'>
                  <span>
                    当前电脑运行的是早期版本，建议前往「订阅与接入」下载最新「灵域 · CloudRealm」桌面安装包覆盖升级。
                  </span>
                  <Button
                    variant='outline'
                    size='sm'
                    className='h-7 shrink-0 gap-1 rounded-lg px-2.5 text-[11px]'
                    onClick={() => {
                      setOpen(false)
                      void navigate({ to: '/subscription' })
                    }}
                  >
                    去下载
                    <ArrowUpRight className='size-3' />
                  </Button>
                </div>
              )}

              {status === 'none' && (
                <div className='mt-3 flex items-center justify-between gap-3 rounded-lg bg-muted/60 px-3 py-2 text-xs text-muted-foreground'>
                  <span>
                    当前电脑未运行灵域桌面客户端，可前往「订阅与接入」下载安装，或先手动打开已安装的「灵域」。
                  </span>
                  <Button
                    variant='outline'
                    size='sm'
                    className='h-7 shrink-0 gap-1 rounded-lg px-2.5 text-[11px]'
                    onClick={() => {
                      setOpen(false)
                      void navigate({ to: '/subscription' })
                    }}
                  >
                    去下载
                    <ArrowUpRight className='size-3' />
                  </Button>
                </div>
              )}
            </div>
          </div>

          {/* Pinned Footer: Desktop direct installers for macOS/Windows; CLI only for Linux */}
          {status !== 'legacy' && status !== 'none' && (() => {
            const origin = SR_CN_ENTRY_ORIGIN || (typeof window !== 'undefined' ? window.location.origin : '')
            const detectedOS = (localProbe?.os || matchedOwnDevice?.os || browserOS || 'darwin').toLowerCase()
            const isLinuxOS = detectedOS === 'linux'
            if (!isLinuxOS) {
              const downloads = isWin
                ? [
                    { label: `下载 灵域 安装包 (${latestVersion || '最新'})`, href: `${origin}/agent/core/CloudRealm-Windows-x64-Setup.exe`, primary: true },
                    { label: '绿色便携版 (.exe)', href: `${origin}/agent/core/CloudRealm-Windows-x64.exe`, primary: false },
                  ]
                : [
                    { label: `下载 灵域.dmg · M 芯片 (${latestVersion || '最新'})`, href: `${origin}/agent/core/CloudRealm-macOS-arm64.dmg`, primary: true },
                    { label: 'Intel Mac (.dmg)', href: `${origin}/agent/core/CloudRealm-macOS-amd64.dmg`, primary: false },
                  ]
              return (
                <div className='border-t border-border/70 bg-muted/25 px-6 py-3.5'>
                  <div className='flex items-center justify-between gap-2 text-[11.5px] text-muted-foreground'>
                    <span>
                      {status === 'outdated'
                        ? `下载最新桌面安装包覆盖安装即可升级至 ${latestVersion}（自动保留账号与配置）`
                        : '如需重装或分享给其他电脑，可直接下载国内免梯安装包：'}
                    </span>
                    <span className='font-mono text-[10.5px] opacity-80'>
                      {isWin ? 'Windows' : 'macOS'}
                    </span>
                  </div>
                  <div className='mt-2.5 flex flex-wrap items-center gap-2'>
                    {downloads.map((d) => (
                      <a
                        key={d.href}
                        href={d.href}
                        download
                        className={`inline-flex h-8.5 items-center gap-1.5 rounded-lg px-3.5 text-xs font-medium transition-colors ${
                          d.primary
                            ? 'bg-primary text-primary-foreground hover:bg-primary/90'
                            : 'border border-border bg-background text-foreground hover:border-primary/50 hover:text-primary'
                        }`}
                      >
                        <Download className='size-3.5' />
                        <span>{d.label}</span>
                      </a>
                    ))}
                  </div>
                </div>
              )
            }
            return (
              <div className='border-t border-border/70 bg-muted/25 px-6 py-3.5'>
                <div className='flex items-center justify-between gap-2 text-[11.5px] text-muted-foreground'>
                  <span>
                    {status === 'outdated'
                      ? `在 Linux 终端执行以下命令即可升级至 ${latestVersion}（自动验签并保留密钥）`
                      : '如需在 Linux 终端手动重装或强制校验二进制，可执行：'}
                  </span>
                  <span className='font-mono text-[10.5px] opacity-80'>Linux</span>
                </div>
                <div className='mt-2 flex items-center gap-2 rounded-lg border border-slate-800/80 bg-slate-950 px-3 py-2 text-slate-100 dark:border-border'>
                  <span className='select-none font-mono text-[11px] text-slate-500'>
                    $
                  </span>
                  <code className='min-w-0 flex-1 overflow-x-auto font-mono text-[11.5px] whitespace-nowrap text-slate-100'>
                    {upgradeCmd}
                  </code>
                  <button
                    type='button'
                    onClick={() => void copyCommand()}
                    className='inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md bg-white/10 px-2 text-[11px] font-medium text-white transition-colors hover:bg-white/20'
                  >
                    {copied ? (
                      <>
                        <Check className='size-3 text-emerald-400' />
                        已复制
                      </>
                    ) : (
                      <>
                        <Copy className='size-3' />
                        复制
                      </>
                    )}
                  </button>
                </div>
              </div>
            )
          })()}
        </DialogContent>
      </Dialog>
    </>
  )
}
