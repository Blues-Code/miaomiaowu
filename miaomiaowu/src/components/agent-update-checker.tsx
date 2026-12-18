import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import {
  ArrowUpCircle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  Copy,
  Globe,
  Laptop,
  RefreshCw,
  ShieldCheck,
  Terminal,
  User,
} from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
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

function isIpLike(v?: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test((v ?? '').trim())
}

function formatShortRegion(region?: string, isp?: string): string {
  const r = (region ?? '')
    .split('·')
    .map((x) => x.trim())
    .filter((x) => x && x !== '中国')
    .map((x) => x.replace(/(省|市|自治区|特别行政区)$/, ''))
    .join(' ')
  const i = (isp ?? '').split('/')[0].split('·')[0].trim()
  return [r, i].filter(Boolean).join(' ')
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

export function AgentUpdateChecker() {
  const { auth } = useAuthStore()
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  const [copiedId, setCopiedId] = useState<string>('')
  const [quickOs, setQuickOs] = useState<'unix' | 'win'>('unix')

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

  const latestVersion = normalizeVersion(data?.latestAgentVersion)

  const devices = useMemo(() => {
    const out: Array<
      OverviewDevice & {
        subName: string
        displayName: string
        currentVersion: string
        needsUpdate: boolean
        isLegacyStatic: boolean
      }
    > = []
    const seen = new Set<string>()
    for (const client of Object.values(data?.clients ?? {})) {
      for (const dev of client.devices ?? []) {
        if (!dev.device || seen.has(dev.device)) continue
        seen.add(dev.device)
        const currentVersion = normalizeVersion(
          dev.access?.agentVersion || dev.agentVersion
        )
        const needsUpdate = Boolean(
          latestVersion &&
            (!currentVersion || compareSemver(currentVersion, latestVersion) < 0)
        )
        out.push({
          ...dev,
          subName: client.name || '',
          displayName: resolveDeviceName(dev),
          currentVersion,
          needsUpdate,
          isLegacyStatic: dev.source === 'static',
        })
      }
    }
    return out.sort((a, b) => {
      if (a.needsUpdate !== b.needsUpdate) return a.needsUpdate ? -1 : 1
      if (Boolean(a.offline) !== Boolean(b.offline)) return a.offline ? 1 : -1
      return a.displayName.localeCompare(b.displayName)
    })
  }, [data, latestVersion])

  const outdatedCount = devices.filter((d) => d.needsUpdate).length
  const upToDateCount = devices.length - outdatedCount
  const origin =
    typeof window !== 'undefined' && window.location.origin
      ? window.location.origin
      : ''

  const unixCmd = `curl -fsSL ${origin}/agent/upgrade.sh | bash`
  const winCmd = `irm ${origin}/agent/upgrade.ps1 | iex`

  const copyCommand = async (id: string, cmd: string, label?: string) => {
    try {
      await navigator.clipboard.writeText(cmd)
      setCopiedId(id)
      toast.success(label ? `已复制 ${label} 的升级命令` : '已复制离线验签升级命令')
      setTimeout(() => setCopiedId((prev) => (prev === id ? '' : prev)), 1800)
    } catch {
      toast.error('复制失败，请手动复制')
    }
  }

  if (!latestVersion && devices.length === 0) return null

  return (
    <>
      <button
        type='button'
        onClick={() => {
          setOpen(true)
          void refetch()
        }}
        title={
          outdatedCount > 0
            ? `检测到 ${outdatedCount} 台设备可升级至 ${latestVersion}，点击查看`
            : `本地 Agent 版本检测（当前最新 ${latestVersion || '—'}）`
        }
        aria-label='本地 Agent 版本检测'
        className={`relative inline-flex h-8.5 cursor-pointer items-center gap-1.5 rounded-lg border px-2 text-xs font-medium transition-colors sm:px-2.5 ${
          outdatedCount > 0
            ? 'border-amber-500/40 bg-amber-500/10 text-amber-700 hover:bg-amber-500/15 dark:text-amber-300'
            : 'border-border bg-card/85 text-muted-foreground hover:border-primary/40 hover:text-foreground'
        }`}
      >
        {outdatedCount > 0 ? (
          <>
            <ArrowUpCircle className='size-3.5 shrink-0' />
            <span className='hidden whitespace-nowrap lg:inline'>
              Agent 更新
            </span>
            <span className='inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500 px-1 font-mono text-[10px] font-bold text-white'>
              {outdatedCount}
            </span>
          </>
        ) : (
          <>
            <CheckCircle2 className='size-3.5 shrink-0 text-emerald-500' />
            <span className='hidden whitespace-nowrap lg:inline'>
              Agent {latestVersion}
            </span>
          </>
        )}
      </button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className='flex max-h-[85vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-[560px]'>
          {/* Clean Header (zero overlap with DialogContent close X) */}
          <DialogHeader className='border-b border-border/70 px-6 pt-5 pb-4 pr-12 text-left'>
            <DialogTitle className='flex items-center gap-2 text-[16px] font-semibold tracking-tight'>
              <span className='flex size-7 items-center justify-center rounded-lg bg-primary/10 text-primary'>
                <Terminal className='size-4' />
              </span>
              Agent 版本检测
            </DialogTitle>
            <DialogDescription className='text-xs text-muted-foreground'>
              实时比对终端版本与服务端离线签名版，点击右侧即可复制对应系统的一键升级命令。
            </DialogDescription>
          </DialogHeader>

          {/* Scrollable Body */}
          <div className='flex-1 space-y-4 overflow-y-auto px-6 py-4'>
            {/* Release Summary Strip */}
            <div className='flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/80 bg-muted/35 px-4 py-3'>
              <div className='flex items-center gap-3'>
                <div
                  className={`flex size-9 shrink-0 items-center justify-center rounded-full ${
                    outdatedCount > 0
                      ? 'bg-amber-500/12 text-amber-600 dark:text-amber-400'
                      : 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                  }`}
                >
                  {outdatedCount > 0 ? (
                    <ArrowUpCircle className='size-4.5' />
                  ) : (
                    <ShieldCheck className='size-4.5' />
                  )}
                </div>
                <div>
                  <div className='flex flex-wrap items-center gap-2'>
                    <span className='text-sm font-semibold text-foreground'>
                      {outdatedCount > 0
                        ? `${outdatedCount} 台设备待更新`
                        : devices.length > 0
                          ? '全部设备已是最新版本'
                          : '暂无已接入设备'}
                    </span>
                    <span className='inline-flex items-center gap-1 rounded-md bg-primary/10 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-primary'>
                      {latestVersion || '—'}
                    </span>
                  </div>
                  <div className='mt-0.5 flex items-center gap-2 text-[11px] text-muted-foreground'>
                    <span className='inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400'>
                      <ShieldCheck className='size-3' />
                      Ed25519 离线签名校验
                    </span>
                    {devices.length > 0 && (
                      <span>
                        · 已最新 {upToDateCount} / {devices.length}
                      </span>
                    )}
                  </div>
                </div>
              </div>

              <Button
                variant='outline'
                size='sm'
                className='h-8 gap-1.5 rounded-lg px-3 text-xs'
                disabled={isFetching}
                onClick={() => void refetch()}
              >
                <RefreshCw
                  className={`size-3.5 ${isFetching ? 'animate-spin' : ''}`}
                />
                {isFetching ? '检测中' : '重新检测'}
              </Button>
            </div>

            {/* Unified Clean Device List */}
            {devices.length > 0 && (
              <div className='overflow-hidden rounded-xl border border-border/80 bg-card divide-y divide-border/70'>
                {devices.map((dev) => {
                  const isWin = (dev.os ?? '').toLowerCase() === 'windows'
                  const cmd = isWin ? winCmd : unixCmd
                  const osUser = dev.access?.osUser || dev.osUser
                  const model = dev.model || dev.access?.model || dev.os || ''
                  const geo = formatShortRegion(
                    dev.access?.region,
                    dev.access?.isp
                  )
                  return (
                    <div
                      key={dev.device}
                      className='flex items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-muted/25'
                    >
                      <div className='min-w-0 flex-1'>
                        <div className='flex items-center gap-2'>
                          <span
                            className={`size-2 shrink-0 rounded-full ${
                              dev.offline
                                ? 'bg-slate-300 dark:bg-slate-600'
                                : 'bg-emerald-500'
                            }`}
                            title={dev.offline ? '当前离线' : '当前在线'}
                          />
                          <Laptop className='size-3.5 shrink-0 text-muted-foreground' />
                          <span className='truncate text-sm font-medium text-foreground'>
                            {dev.displayName}
                          </span>
                          {osUser && (
                            <span className='hidden sm:inline-flex items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground'>
                              <User className='size-2.5' />
                              {osUser}
                            </span>
                          )}
                        </div>
                        <div className='mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 pl-4 text-[11px] text-muted-foreground'>
                          {model && <span className='font-mono'>{model}</span>}
                          {dev.access?.source && (
                            <span className='inline-flex items-center gap-1 font-mono'>
                              <Globe className='size-3 text-primary/80' />
                              {dev.access.source}
                              {geo ? ` · ${geo}` : ''}
                            </span>
                          )}
                          {dev.isLegacyStatic && (
                            <span className='text-amber-600 dark:text-amber-400'>
                              早期采集器 · 需重新配对迁移
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Right side: Version badge + compact action */}
                      <div className='flex shrink-0 items-center gap-2'>
                        {dev.needsUpdate ? (
                          <>
                            <span className='rounded-md bg-amber-500/10 px-2 py-1 font-mono text-[11px] font-medium text-amber-700 dark:text-amber-300'>
                              {dev.currentVersion || '旧版'}
                            </span>
                            {dev.isLegacyStatic ? (
                              <Button
                                variant='outline'
                                size='sm'
                                className='h-7 gap-1 rounded-lg px-2.5 text-[11px]'
                                onClick={() => {
                                  setOpen(false)
                                  void navigate({ to: '/' })
                                }}
                              >
                                去迁移
                                <ArrowUpRight className='size-3' />
                              </Button>
                            ) : (
                              <Button
                                variant='outline'
                                size='sm'
                                className='h-7 gap-1 rounded-lg px-2.5 text-[11px]'
                                onClick={() =>
                                  copyCommand(dev.device, cmd, dev.displayName)
                                }
                              >
                                {copiedId === dev.device ? (
                                  <>
                                    <Check className='size-3 text-emerald-500' />
                                    已复制
                                  </>
                                ) : (
                                  <>
                                    <Copy className='size-3' />
                                    升级命令
                                  </>
                                )}
                              </Button>
                            )}
                          </>
                        ) : (
                          <span className='inline-flex items-center gap-1 rounded-md bg-emerald-500/10 px-2.5 py-1 font-mono text-[11px] font-semibold text-emerald-700 dark:text-emerald-300'>
                            <Check className='size-3' />
                            {dev.currentVersion}
                          </span>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>

          {/* Pinned Footer: Single Universal One-Click Command */}
          <div className='border-t border-border/70 bg-muted/25 px-6 py-3.5'>
            <div className='flex items-center justify-between gap-2'>
              <span className='text-[11.5px] font-medium text-muted-foreground'>
                一键原地升级命令（自动验签，保留设备密钥与配置）
              </span>
              <div className='inline-flex rounded-lg border border-border bg-background p-0.5 text-[11px]'>
                <button
                  type='button'
                  className={`cursor-pointer rounded-md px-2 py-0.5 transition-colors ${
                    quickOs === 'unix'
                      ? 'bg-primary text-primary-foreground font-medium'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                  onClick={() => setQuickOs('unix')}
                >
                  macOS / Linux
                </button>
                <button
                  type='button'
                  className={`cursor-pointer rounded-md px-2 py-0.5 transition-colors ${
                    quickOs === 'win'
                      ? 'bg-primary text-primary-foreground font-medium'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                  onClick={() => setQuickOs('win')}
                >
                  Windows
                </button>
              </div>
            </div>
            <div className='mt-2 flex items-center gap-2 rounded-lg border border-slate-800/80 bg-slate-950 px-3 py-2 text-slate-100 dark:border-border'>
              <span className='select-none font-mono text-[11px] text-slate-500'>
                $
              </span>
              <code className='min-w-0 flex-1 overflow-x-auto font-mono text-[11.5px] whitespace-nowrap text-slate-100'>
                {quickOs === 'unix' ? unixCmd : winCmd}
              </code>
              <button
                type='button'
                onClick={() =>
                  copyCommand('quick', quickOs === 'unix' ? unixCmd : winCmd)
                }
                className='inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md bg-white/10 px-2 text-[11px] font-medium text-white transition-colors hover:bg-white/20'
              >
                {copiedId === 'quick' ? (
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
        </DialogContent>
      </Dialog>
    </>
  )
}
