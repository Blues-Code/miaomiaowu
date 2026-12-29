import { useState } from 'react'
import { SR_CN_ENTRY_ORIGIN } from '@/lib/smartrealm-config'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  FileText,
  History,
  Package,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Terminal,
} from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'

type Settings = { controller: number; proxy: number; interval: number }
type Change = 'agent_settings' | 'agent_publish' | 'agent_rollback'
type ReleaseNoteItem = { type: string; text: string }
type ReleaseNote = { date?: string; title?: string; items?: ReleaseNoteItem[] }
type Entry = {
  version: string
  created: number
  bytes?: number
  error?: string
  note?: ReleaseNote | null
}
const NOTE_TYPE_META: Record<string, { label: string; cls: string }> = {
  feat: {
    label: '新增',
    cls: 'bg-sky-500/12 text-sky-700 dark:text-sky-300',
  },
  security: {
    label: '安全',
    cls: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
  },
  perf: {
    label: '优化',
    cls: 'bg-amber-500/12 text-amber-700 dark:text-amber-300',
  },
  fix: {
    label: '修复',
    cls: 'bg-rose-500/12 text-rose-700 dark:text-rose-300',
  },
  refactor: {
    label: '架构',
    cls: 'bg-muted text-muted-foreground',
  },
}
type Channel = {
  active: string
  previous: string
  revision: string
  settings: Settings
  versions: Entry[]
  events: { action: Change; version: string; user: string; time: number }[]
}
const labels = {
  agent_settings: '更新安装参数',
  agent_publish: '发布',
  agent_rollback: '回滚',
}
const url = '/api/smartrealm/overview'
const queryKey = ['agent-releases']
const date = (s: number) =>
  new Date(s * 1000).toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
const panel = 'rounded-2xl border bg-card p-5 sm:p-6 shadow-sm min-w-0'
const heading = 'flex items-center gap-2 text-base font-semibold'
const detail = 'text-sm text-muted-foreground leading-6'
const downloads = [
  ['Mac · Apple 芯片', 'darwin-arm64'],
  ['Mac · Intel', 'darwin-amd64'],
  ['Windows · x64', 'windows-amd64.exe'],
  ['Linux · ARM64', 'linux-arm64'],
  ['Linux · x64', 'linux-amd64'],
]
export function AgentConsole() {
  const qc = useQueryClient()
  const [pending, setPending] = useState<{
    action: Change
    version: string
    revision: string
  } | null>(null)
  const [draft, setDraft] = useState<Settings | null>(null)
  const [cmdMode, setCmdMode] = useState<'upgrade' | 'uninstall'>('upgrade')
  const [upgradeOs, setUpgradeOs] = useState<'unix' | 'win'>('unix')
  const [uninstallPlat, setUninstallPlat] = useState<
    'macos' | 'linux' | 'win' | 'legacy'
  >('macos')
  const [copiedUpgrade, setCopiedUpgrade] = useState(false)
  const [expandedVers, setExpandedVers] = useState<Record<string, boolean>>({})
  const toggleVerNotes = (ver: string) =>
    setExpandedVers((prev) => ({ ...prev, [ver]: !prev[ver] }))
  const { data, isFetching, refetch, isError } = useQuery({
    queryKey,
    queryFn: async () =>
      (await api.post<Channel>(url, { action: 'agent_list' })).data,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const update = useMutation({
    mutationFn: async (input: {
      action: Change
      revision: string
      version?: string
      settings?: Settings
    }) => (await api.post<Channel>(url, input, { timeout: 30000 })).data,
    onSuccess: (next, input) => {
      qc.setQueryData(queryKey, next)
      if (input.action === 'agent_settings') setDraft(null)
      toast.success(labels[input.action] + '成功')
    },
    onError: (e: { response?: { data?: { detail?: string } } }) => {
      toast.error(e.response?.data?.detail || '操作未确认，请刷新核对')
      void refetch()
    },
  })
  if (!data || isError)
    return (
      <div className={panel}>
        {isError ? '无法读取版本库' : '正在读取版本库…'}{' '}
        <Button variant='ghost' onClick={() => refetch()}>
          刷新
        </Button>
      </div>
    )
  const opts = draft ?? data.settings
  const invalid =
    [opts.controller, opts.proxy].some(
      (p) => !Number.isInteger(p) || p < 0 || p > 65535
    ) ||
    (!!opts.controller && opts.controller === opts.proxy)
  const busy = update.isPending || isFetching
  const current = data.versions.find((v) => v.version === data.active)
  const origin =
    SR_CN_ENTRY_ORIGIN ||
    (typeof window !== 'undefined' && window.location.origin
      ? window.location.origin
      : '')
  const upgradeCmd =
    upgradeOs === 'unix'
      ? `curl -fsSL ${origin}/agent/upgrade.sh | bash`
      : `irm ${origin}/agent/upgrade.ps1 | iex`
  const uninstallCmdMap: Record<'macos' | 'linux' | 'win' | 'legacy', string> =
    {
      macos:
        'launchctl unload -w ~/Library/LaunchAgents/ai.smartrealm.agent.plist 2>/dev/null; rm -f ~/Library/LaunchAgents/ai.smartrealm.agent.plist ~/.local/bin/smartrealm-agent; rm -rf ~/.smartrealm-agent',
      linux:
        'systemctl --user disable --now smartrealm-agent.service 2>/dev/null; pkill -f smartrealm-agent 2>/dev/null; rm -f ~/.config/systemd/user/smartrealm-agent.service ~/.local/bin/smartrealm-agent; rm -rf ~/.smartrealm-agent',
      win: 'Start-Process "$env:ProgramFiles\\CloudRealm\\app\\SmartRealm.exe" uninstall-program -Wait -EA 0; Get-Process smartrealm-agent -EA 0 | Stop-Process -Force; Remove-Item -Recurse -Force "$env:LOCALAPPDATA\\SmartRealm","$env:USERPROFILE\\.smartrealm-agent" -EA 0',
      legacy:
        'launchctl unload -w ~/Library/LaunchAgents/ai.smartrealm.wei-monitor.plist 2>/dev/null; rm -f ~/Library/LaunchAgents/ai.smartrealm.wei-monitor.plist; rm -rf ~/Library/Application\\ Support/SmartRealm\\ Monitor',
    }
  const activeCmd =
    cmdMode === 'upgrade' ? upgradeCmd : uninstallCmdMap[uninstallPlat]
  const copyUpgradeCmd = async () => {
    try {
      await navigator.clipboard.writeText(activeCmd)
      setCopiedUpgrade(true)
      toast.success(
        cmdMode === 'upgrade' ? '已复制原地升级命令' : '已复制彻底卸载命令'
      )
      setTimeout(() => setCopiedUpgrade(false), 1800)
    } catch {
      toast.error('复制失败，请手动选中复制')
    }
  }
  return (
    <div className='space-y-5'>
      <section className='via-card relative overflow-hidden rounded-2xl border border-blue-500/20 bg-gradient-to-br from-blue-500/10 to-cyan-500/5 p-6'>
        <div className='flex flex-wrap items-center justify-between gap-4'>
          <div>
            <div className={heading}>
              <span
                className={
                  'size-2 rounded-full ' +
                  (current && !current.error
                    ? 'bg-emerald-500'
                    : 'bg-amber-500')
                }
              />
              当前下载版本
            </div>
            <div className='my-2 text-3xl font-semibold tracking-tight'>
              {data.active || '沿用原下载源'}
            </div>
            {current?.note?.title && (
              <div className='text-foreground/90 mb-1 flex items-center gap-1.5 text-sm font-medium'>
                <FileText size={14} className='text-primary shrink-0' />
                <span>{current.note.title}</span>
              </div>
            )}
            <p className={detail}>
              {current?.error ||
                '发布和回滚只影响新下载与手动升级，不会重启在线设备。'}
            </p>
          </div>
          <div className='flex flex-wrap gap-2'>
            <Button variant='outline' disabled={busy} onClick={() => refetch()}>
              <RefreshCw className={isFetching ? 'animate-spin' : ''} />
              刷新
            </Button>
            {data.previous && (
              <Button
                variant='outline'
                disabled={busy}
                onClick={() =>
                  setPending({
                    action: 'agent_rollback',
                    version: data.previous,
                    revision: data.revision,
                  })
                }
              >
                <RotateCcw />
                回滚到 {data.previous}
              </Button>
            )}
          </div>
        </div>
        <div className='mt-5 flex flex-wrap gap-x-5 gap-y-3 border-t pt-4 text-sm'>
          {downloads.map(([text, file]) => (
            <a
              key={file}
              className='inline-flex items-center gap-1.5 hover:underline'
              href={'/agent/smartrealm-agent-' + file}
              download
            >
              <Download size={14} />
              {text}
            </a>
          ))}
          <a
            className='text-primary'
            href='/agent/SHA256SUMS.txt'
            target='_blank'
            rel='noreferrer'
          >
            校验清单 ↗
          </a>
        </div>
        <div className='bg-background/70 mt-4 rounded-xl border p-3.5'>
          <div className='flex flex-wrap items-center justify-between gap-2'>
            <div className='flex flex-wrap items-center gap-2 text-xs font-medium'>
              <div className='bg-muted inline-flex rounded-lg p-0.5 text-xs'>
                <button
                  type='button'
                  className={
                    'inline-flex items-center gap-1 rounded-md px-2.5 py-1 transition ' +
                    (cmdMode === 'upgrade'
                      ? 'bg-background text-foreground font-medium shadow-xs'
                      : 'text-muted-foreground')
                  }
                  onClick={() => setCmdMode('upgrade')}
                >
                  <Terminal size={13} className='text-primary' />
                  一键原地升级
                </button>
                <button
                  type='button'
                  className={
                    'rounded-md px-2.5 py-1 transition ' +
                    (cmdMode === 'uninstall'
                      ? 'bg-background text-foreground font-medium shadow-xs'
                      : 'text-muted-foreground')
                  }
                  onClick={() => setCmdMode('uninstall')}
                >
                  彻底卸载 / 清理旧版
                </button>
              </div>
              <span className='text-muted-foreground font-normal'>
                {cmdMode === 'upgrade'
                  ? '自动 Ed25519 离线验签、SHA256 校验、保留密钥并重启服务'
                  : '停止后台服务并清理二进制、LaunchAgent 与本地配置'}
              </span>
            </div>
            {cmdMode === 'upgrade' ? (
              <div className='bg-muted inline-flex rounded-lg p-0.5 text-xs'>
                <button
                  type='button'
                  className={
                    'rounded-md px-2.5 py-1 transition ' +
                    (upgradeOs === 'unix'
                      ? 'bg-background text-foreground font-medium shadow-xs'
                      : 'text-muted-foreground')
                  }
                  onClick={() => setUpgradeOs('unix')}
                >
                  macOS / Linux
                </button>
                <button
                  type='button'
                  className={
                    'rounded-md px-2.5 py-1 transition ' +
                    (upgradeOs === 'win'
                      ? 'bg-background text-foreground font-medium shadow-xs'
                      : 'text-muted-foreground')
                  }
                  onClick={() => setUpgradeOs('win')}
                >
                  Windows
                </button>
              </div>
            ) : (
              <div className='bg-muted inline-flex flex-wrap rounded-lg p-0.5 text-xs'>
                {(
                  [
                    ['macos', 'macOS'],
                    ['linux', 'Linux'],
                    ['win', 'Windows'],
                    ['legacy', '早期版 Mac'],
                  ] as const
                ).map(([k, lbl]) => (
                  <button
                    key={k}
                    type='button'
                    className={
                      'rounded-md px-2.5 py-1 transition ' +
                      (uninstallPlat === k
                        ? 'bg-background text-foreground font-medium shadow-xs'
                        : 'text-muted-foreground')
                    }
                    onClick={() => setUninstallPlat(k)}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className='mt-2.5 flex flex-wrap items-center gap-2'>
            <code className='bg-muted/70 min-w-0 flex-1 overflow-x-auto rounded-lg border px-3 py-2 font-mono text-xs whitespace-nowrap'>
              {activeCmd}
            </code>
            <Button
              type='button'
              size='sm'
              variant='outline'
              onClick={copyUpgradeCmd}
            >
              {copiedUpgrade ? <Check size={14} /> : <Copy size={14} />}
              {copiedUpgrade ? '已复制' : '复制命令'}
            </Button>
          </div>
        </div>
      </section>
      <div className='grid items-start gap-5 lg:grid-cols-[minmax(0,1.65fr)_minmax(315px,1fr)]'>
        <div className='grid min-w-0 gap-5'>
          <section className={panel}>
            <h2 className={heading}>
              <Package size={18} />
              版本库 <span className={detail}>· {data.versions.length}</span>
            </h2>
            <p className={detail}>
              仅列出已入库版本。发布前校验五个平台的程序及安装、升级脚本。
            </p>
            {!data.versions.length && (
              <p className='bg-muted mt-5 rounded-xl p-4 text-sm'>
                暂无版本。请先用构建脚本将发布包送入版本库。
              </p>
            )}
            <div className='mt-3 divide-y'>
              {data.versions.map((v) => {
                const isActive = data.active === v.version
                const noteItems = v.note?.items ?? []
                const expanded =
                  expandedVers[v.version] !== undefined
                    ? expandedVers[v.version]
                    : isActive
                return (
                  <div key={v.version} className='py-4'>
                    <div className='flex flex-wrap items-center justify-between gap-3'>
                      <div className='min-w-0 flex-1'>
                        <div className='flex flex-wrap items-center gap-2 font-mono text-base font-semibold'>
                          {v.version}
                          {isActive && (
                            <span className='rounded-md bg-emerald-500/10 px-2 py-0.5 font-sans text-xs text-emerald-700 dark:text-emerald-300'>
                              当前
                            </span>
                          )}
                          {v.note?.title && (
                            <span className='text-foreground/90 font-sans text-sm font-medium'>
                              {v.note.title}
                            </span>
                          )}
                        </div>
                        <div className={detail}>
                          {v.note?.date ? `${v.note.date} · ` : ''}
                          {date(v.created)} ·{' '}
                          {v.error ||
                            ((v.bytes ?? 0) / 1048576).toFixed(1) + ' MiB'}
                        </div>
                      </div>
                      <div className='flex items-center gap-2'>
                        {noteItems.length > 0 && (
                          <Button
                            size='sm'
                            variant='ghost'
                            onClick={() => toggleVerNotes(v.version)}
                          >
                            {expanded ? '收起说明' : `更新说明 (${noteItems.length})`}
                            {expanded ? (
                              <ChevronUp size={14} />
                            ) : (
                              <ChevronDown size={14} />
                            )}
                          </Button>
                        )}
                        {isActive ? (
                          <Check size={18} className='text-emerald-600' />
                        ) : (
                          <Button
                            size='sm'
                            disabled={busy || !!v.error}
                            variant={
                              v.version === data.versions[0].version
                                ? 'default'
                                : 'outline'
                            }
                            onClick={() =>
                              setPending({
                                action: 'agent_publish',
                                version: v.version,
                                revision: data.revision,
                              })
                            }
                          >
                            发布 <ArrowUpRight />
                          </Button>
                        )}
                      </div>
                    </div>
                    {expanded && noteItems.length > 0 && (
                      <ul className='bg-muted/40 mt-3 space-y-1.5 rounded-xl border px-3.5 py-2.5 text-xs leading-5'>
                        {noteItems.map((it, idx) => {
                          const meta =
                            NOTE_TYPE_META[it.type] ?? NOTE_TYPE_META.feat
                          return (
                            <li key={idx} className='flex items-start gap-2'>
                              <span
                                className={
                                  'mt-0.5 shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold ' +
                                  meta.cls
                                }
                              >
                                {meta.label}
                              </span>
                              <span className='text-muted-foreground flex-1'>
                                {it.text}
                              </span>
                            </li>
                          )
                        })}
                      </ul>
                    )}
                  </div>
                )
              })}
            </div>
          </section>
          <section className={panel}>
            <h2 className={heading}>
              <History size={18} />
              操作记录
            </h2>
            {!data.events.length && (
              <p className={detail}>还没有发布或参数变更。</p>
            )}
            <div className='mt-3 max-h-64 divide-y overflow-auto'>
              {data.events.map((e, i) => (
                <div
                  key={i}
                  className='flex flex-wrap items-center justify-between gap-2 py-3 text-sm'
                >
                  <span>
                    {labels[e.action]}{' '}
                    {e.action !== 'agent_settings' && e.version}
                  </span>
                  <span className='text-muted-foreground'>
                    {e.user} · {date(e.time)}
                  </span>
                </div>
              ))}
            </div>
          </section>
        </div>
        <section className={panel}>
          <h2 className={heading}>
            <SlidersHorizontal size={18} />
            安装参数
          </h2>
          <p className={detail}>
            仅用于新配对的 v0.3.0 及以上探针。手动指定的端口优先。
          </p>
          <div className='mt-6 space-y-5'>
            <div>
              <label htmlFor='period' className='text-sm font-medium'>
                状态上报间隔
              </label>
              <Select
                value={String(opts.interval)}
                onValueChange={(v) =>
                  setDraft({ ...opts, interval: Number(v) })
                }
              >
                <SelectTrigger id='period' className='mt-2 w-full'>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {[30, 60, 120].map((s) => (
                    <SelectItem key={s} value={String(s)}>
                      {s} 秒
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className='text-muted-foreground mt-2 text-xs'>
                16 站完整链路仍每 6 小时采样。
              </p>
            </div>
            {(['controller', 'proxy'] as const).map((k) => (
              <label key={k} className='block text-sm font-medium'>
                {k === 'controller' ? 'Mihomo 控制端口' : '混合 / SOCKS 端口'}
                <Input
                  inputMode='numeric'
                  placeholder='自动检测'
                  className='mt-2'
                  value={opts[k] || ''}
                  onChange={(e) => {
                    if (/^\d{0,5}$/.test(e.target.value))
                      setDraft({ ...opts, [k]: Number(e.target.value) })
                  }}
                />
              </label>
            ))}
            <p className={invalid ? 'text-destructive text-sm' : detail}>
              {invalid
                ? '请填写两个不同的有效端口（1–65535）'
                : '仅连接设备本机，留空自动检测。'}
            </p>
            <Button
              className='w-full'
              disabled={!draft || invalid || busy}
              onClick={() =>
                update.mutate({
                  action: 'agent_settings',
                  revision: data.revision,
                  settings: opts,
                })
              }
            >
              保存安装参数
            </Button>
          </div>
        </section>
      </div>
      <AlertDialog
        open={!!pending}
        onOpenChange={(open) => {
          if (!open) setPending(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              确认{pending && labels[pending.action]} {pending?.version}？
            </AlertDialogTitle>
            <AlertDialogDescription>
              所有订阅用户的新下载和手动升级将使用此版本。正在运行的设备不会自动更新。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => pending && update.mutate(pending)}
            >
              确认{pending && labels[pending.action]}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
