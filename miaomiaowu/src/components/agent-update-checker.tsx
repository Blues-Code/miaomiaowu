import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  ArrowUpCircle,
  Check,
  CheckCircle2,
  Copy,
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
    // Sort outdated devices first, then online devices first
    return out.sort((a, b) => {
      if (a.needsUpdate !== b.needsUpdate) return a.needsUpdate ? -1 : 1
      if (Boolean(a.offline) !== Boolean(b.offline)) return a.offline ? 1 : -1
      return a.displayName.localeCompare(b.displayName)
    })
  }, [data, latestVersion])

  const outdatedCount = devices.filter((d) => d.needsUpdate).length
  const origin =
    typeof window !== 'undefined' && window.location.origin
      ? window.location.origin
      : ''

  const unixCmd = `curl -fsSL ${origin}/agent/upgrade.sh | bash`
  const winCmd = `irm ${origin}/agent/upgrade.ps1 | iex`

  const copyCommand = async (id: string, cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd)
      setCopiedId(id)
      toast.success('已复制离线验签升级命令')
      setTimeout(() => setCopiedId((prev) => (prev === id ? '' : prev)), 1800)
    } catch {
      toast.error('复制失败，请手动复制')
    }
  }

  // Only show when overview data is accessible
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
        <DialogContent className='max-h-[85vh] overflow-y-auto sm:max-w-xl'>
          <DialogHeader>
            <div className='flex items-center justify-between gap-2 pr-6'>
              <DialogTitle className='flex items-center gap-2 text-base'>
                <Terminal className='size-4 text-primary' />
                本地 Agent 版本检测与更新
              </DialogTitle>
              <Button
                variant='outline'
                size='sm'
                className='h-7 gap-1.5 px-2.5 text-xs'
                disabled={isFetching}
                onClick={() => void refetch()}
              >
                <RefreshCw
                  className={`size-3 ${isFetching ? 'animate-spin' : ''}`}
                />
                {isFetching ? '检测中...' : '重新检测'}
              </Button>
            </div>
            <DialogDescription>
              自动对比各终端已安装的 Agent 版本与服务端最新离线签名版本，支持一键复制原地升级命令。
            </DialogDescription>
          </DialogHeader>

          {/* Latest Version Banner */}
          <div
            className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-3.5 py-3 text-xs ${
              outdatedCount > 0
                ? 'border-amber-500/30 bg-amber-500/8 text-amber-900 dark:text-amber-200'
                : 'border-emerald-500/30 bg-emerald-500/8 text-emerald-900 dark:text-emerald-200'
            }`}
          >
            <div className='flex items-center gap-2'>
              {outdatedCount > 0 ? (
                <ArrowUpCircle className='size-4 shrink-0 text-amber-600 dark:text-amber-400' />
              ) : (
                <ShieldCheck className='size-4 shrink-0 text-emerald-600 dark:text-emerald-400' />
              )}
              <div>
                <div className='font-semibold'>
                  {outdatedCount > 0
                    ? `发现 ${outdatedCount} 台设备有新版本可更新`
                    : devices.length > 0
                      ? '所有已接入设备均为最新版本'
                      : '暂无已接入设备'}
                </div>
                <div className='mt-0.5 opacity-80'>
                  服务端最新签发版本：
                  <code className='mx-1 rounded bg-background/80 px-1.5 py-0.5 font-mono font-semibold'>
                    {latestVersion || '未知'}
                  </code>
                  · Ed25519 离线签名保护
                </div>
              </div>
            </div>
          </div>

          {/* Per-device Version List */}
          {devices.length > 0 && (
            <div className='space-y-2.5'>
              {devices.map((dev) => {
                const isWin = (dev.os ?? '').toLowerCase() === 'windows'
                const cmd = isWin ? winCmd : unixCmd
                const osUser = dev.access?.osUser || dev.osUser
                const model = dev.model || dev.access?.model || dev.os || ''
                return (
                  <div
                    key={dev.device}
                    className={`rounded-xl border p-3 transition-colors ${
                      dev.needsUpdate
                        ? 'border-amber-500/30 bg-amber-500/[0.03]'
                        : 'border-border bg-card'
                    }`}
                  >
                    <div className='flex flex-wrap items-center justify-between gap-2'>
                      <div className='flex min-w-0 items-center gap-2'>
                        <Laptop className='size-4 shrink-0 text-primary' />
                        <span className='truncate text-sm font-semibold'>
                          {dev.displayName}
                        </span>
                        <span
                          className={`inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                            dev.offline
                              ? 'bg-muted text-muted-foreground'
                              : 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                          }`}
                        >
                          <span
                            className={`size-1.5 rounded-full ${
                              dev.offline ? 'bg-muted-foreground/60' : 'bg-emerald-500'
                            }`}
                          />
                          {dev.offline ? '离线' : '在线'}
                        </span>
                      </div>

                      <div className='flex items-center gap-1.5'>
                        {dev.needsUpdate ? (
                          <span className='inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 font-mono text-[11px] font-semibold text-amber-700 dark:text-amber-300'>
                            {dev.currentVersion || '旧版未上报'} → {latestVersion}
                          </span>
                        ) : (
                          <span className='inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 font-mono text-[11px] font-semibold text-emerald-700 dark:text-emerald-300'>
                            <Check className='size-3' />
                            已最新 {dev.currentVersion}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className='mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground'>
                      {model && <span className='font-mono'>{model}</span>}
                      {osUser && (
                        <span className='inline-flex items-center gap-1 font-mono'>
                          <User className='size-3' />
                          {osUser}
                        </span>
                      )}
                      {dev.access?.source && (
                        <span className='font-mono'>
                          {dev.access.source}
                          {dev.access.region
                            ? ` · ${dev.access.region
                                .split('·')
                                .map((x) => x.trim())
                                .filter((x) => x && x !== '中国')
                                .map((x) => x.replace(/(省|市)$/, ''))
                                .join(' ')}`
                            : ''}
                        </span>
                      )}
                    </div>

                    {dev.needsUpdate && (
                      <div className='mt-2.5 flex items-center gap-2 rounded-lg border border-border/80 bg-muted/40 px-2.5 py-1.5'>
                        {dev.isLegacyStatic ? (
                          <span className='text-[11px] text-muted-foreground'>
                            该设备运行早期静态采集器，请前往「监控中心 → + 设备与接入」获取一次性配对命令平滑迁移至 {latestVersion}。
                          </span>
                        ) : (
                          <>
                            <code className='min-w-0 flex-1 truncate font-mono text-[11px] text-foreground'>
                              {cmd}
                            </code>
                            <Button
                              variant='outline'
                              size='sm'
                              className='h-6 shrink-0 gap-1 px-2 text-[11px]'
                              onClick={() => copyCommand(dev.device, cmd)}
                            >
                              {copiedId === dev.device ? (
                                <>
                                  <Check className='size-3 text-emerald-500' />
                                  已复制
                                </>
                              ) : (
                                <>
                                  <Copy className='size-3' />
                                  复制升级命令
                                </>
                              )}
                            </Button>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}

          {/* Universal One-Click Upgrade Command */}
          <div className='rounded-xl border border-border bg-muted/30 p-3'>
            <div className='flex items-center justify-between gap-2'>
              <span className='text-xs font-medium text-foreground'>
                通用一键原地升级命令（保留设备密钥与配置）
              </span>
              <div className='inline-flex rounded-md border border-border bg-background p-0.5 text-[11px]'>
                <button
                  type='button'
                  className={`cursor-pointer rounded px-2 py-0.5 ${
                    quickOs === 'unix'
                      ? 'bg-primary text-primary-foreground font-medium'
                      : 'text-muted-foreground'
                  }`}
                  onClick={() => setQuickOs('unix')}
                >
                  macOS / Linux
                </button>
                <button
                  type='button'
                  className={`cursor-pointer rounded px-2 py-0.5 ${
                    quickOs === 'win'
                      ? 'bg-primary text-primary-foreground font-medium'
                      : 'text-muted-foreground'
                  }`}
                  onClick={() => setQuickOs('win')}
                >
                  Windows
                </button>
              </div>
            </div>
            <div className='mt-2 flex items-center gap-2'>
              <code className='min-w-0 flex-1 overflow-x-auto rounded-lg border border-border bg-background px-2.5 py-1.5 font-mono text-[11px] whitespace-nowrap'>
                {quickOs === 'unix' ? unixCmd : winCmd}
              </code>
              <Button
                variant='outline'
                size='sm'
                className='h-7.5 shrink-0 gap-1 px-2.5 text-xs'
                onClick={() =>
                  copyCommand('quick', quickOs === 'unix' ? unixCmd : winCmd)
                }
              >
                {copiedId === 'quick' ? (
                  <>
                    <Check className='size-3.5 text-emerald-500' />
                    已复制
                  </>
                ) : (
                  <>
                    <Copy className='size-3.5' />
                    复制
                  </>
                )}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}
