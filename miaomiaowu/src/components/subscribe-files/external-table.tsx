import {
  Copy,
  EyeOff,
  Eye,
  Ban,
  Download,
  Upload,
  Edit,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  AlertDialog,
  AlertDialogTrigger,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
} from '@/components/ui/tooltip'
import { DataTable, type DataTableColumn } from '@/components/data-table'
import {
  formatTrafficGB,
  type ExternalSubscription,
} from '@/components/subscribe-files/model'
import s from '@/components/subscribe-files/page.module.css'
import { type FilesPage } from '@/components/subscribe-files/use-files-page'
import { Twemoji } from '@/components/twemoji'

/** 外部订阅表格 */
export function ExternalTable({ page }: { page: FilesPage }) {
  const {
    externalSubs,
    revealedUrls,
    hideRevealedUrl,
    openVaultRevealDialog,
    nodesByTag,
    allNodesData,
    updateExternalSubMutation,
    dateFormatter,
    setEditingExternalSub,
    setEditExternalSubForm,
    setEditExternalSubDialogOpen,
    syncSingleExternalSubMutation,
    syncingSingleId,
    syncExternalSubsMutation,
    deleteExternalSubMutation,
  } = page
  return (
    <DataTable
      data={externalSubs}
      getRowKey={(sub) => sub.id}
      emptyText='暂无外部订阅'
      columns={
        [
          {
            header: '名称',
            cell: (sub) => (
              <div className='flex flex-col gap-1'>
                <span>{sub.name}</span>
                {sub.name_prefix ? (
                  <span className='text-muted-foreground text-[10px] font-normal'>
                    前缀 {sub.name_prefix}
                  </span>
                ) : null}
                {sub.auto_update && (
                  <Badge variant='secondary' className='w-fit text-[10px]'>
                    定时{' '}
                    {sub.update_interval_minutes >= 60
                      ? `${Math.round(sub.update_interval_minutes / 60)}h`
                      : `${sub.update_interval_minutes}m`}
                  </Badge>
                )}
              </div>
            ),
            cellClassName: 'font-medium',
          },
          {
            header: '订阅链接',
            cell: (sub) => {
              const revealed = revealedUrls[sub.id]
              return (
                <div className='flex max-w-[260px] items-center gap-1.5'>
                  <div
                    className='text-muted-foreground flex-1 truncate font-mono text-xs'
                    title={revealed || '已脱敏，需验证管理员密保密码查看'}
                  >
                    {revealed || sub.url}
                  </div>
                  {revealed ? (
                    <>
                      <button
                        type='button'
                        className={s.urlActBtn}
                        onClick={() => {
                          navigator.clipboard.writeText(revealed)
                          toast.success('原订阅地址已复制')
                        }}
                      >
                        <Copy className='h-3 w-3' />
                      </button>
                      <button
                        type='button'
                        className={s.urlActBtn}
                        onClick={() => hideRevealedUrl(sub.id)}
                      >
                        <EyeOff className='h-3 w-3' />
                      </button>
                    </>
                  ) : (
                    <button
                      type='button'
                      className={s.urlActBtn}
                      onClick={() =>
                        openVaultRevealDialog({ id: sub.id, name: sub.name })
                      }
                    >
                      <Eye className='h-3 w-3' />
                    </button>
                  )}
                </div>
              )
            },
          },
          {
            header: '节点数',
            cell: (sub) => {
              const nodes = nodesByTag[sub.name] ?? []
              // 优先使用实际查询到的节点数量，如果还没加载则使用数据库存储的数量
              const nodeCount = allNodesData ? nodes.length : sub.node_count
              return (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Badge variant='secondary' className='cursor-help'>
                      {nodeCount}
                    </Badge>
                  </TooltipTrigger>
                  <TooltipContent className='max-h-60 max-w-64 overflow-y-auto p-2'>
                    <div className='mb-1 text-xs font-medium'>
                      {sub.name} 的节点
                    </div>
                    {nodes.length > 0 ? (
                      <ul className='space-y-0.5'>
                        {nodes.map((nodeName, idx) => (
                          <li key={idx} className='truncate text-xs'>
                            <Twemoji>{nodeName}</Twemoji>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <div className='text-xs'>暂无节点</div>
                    )}
                  </TooltipContent>
                </Tooltip>
              )
            },
            headerClassName: 'text-center',
            cellClassName: 'text-center',
          },
          {
            header: '流量使用',
            cell: (sub) => {
              if (sub.total <= 0) {
                return <span className='text-muted-foreground text-sm'>-</span>
              }
              // 根据 traffic_mode 计算已用流量
              const mode = sub.traffic_mode || 'both'
              const modeLabel =
                mode === 'download'
                  ? '仅下行'
                  : mode === 'upload'
                    ? '仅上行'
                    : mode === 'none'
                      ? '不统计'
                      : '上下行'

              // 不统计模式：显示提示而不是进度条
              if (mode === 'none') {
                return (
                  <div className='flex items-center gap-1'>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <div className='w-20 cursor-help space-y-1'>
                          <div className='text-muted-foreground text-center text-xs'>
                            不统计
                          </div>
                        </div>
                      </TooltipTrigger>
                      <TooltipContent className='space-y-1'>
                        <div className='text-muted-foreground text-xs'>
                          统计方式: {modeLabel}
                        </div>
                        <div className='text-muted-foreground text-xs'>
                          此订阅的流量不计入总流量
                        </div>
                      </TooltipContent>
                    </Tooltip>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          variant='ghost'
                          size='icon'
                          className='h-6 w-6'
                          onClick={() => {
                            // 循环切换 both -> download -> upload -> none -> both；此处已在 none 分支内，下一个固定为 both
                            const nextMode = 'both'
                            updateExternalSubMutation.mutate({
                              id: sub.id,
                              name: sub.name,
                              url: sub.url,
                              user_agent: sub.user_agent,
                              traffic_mode: nextMode,
                            })
                          }}
                          disabled={updateExternalSubMutation.isPending}
                        >
                          <Ban className='h-3 w-3' />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>
                        <span>切换统计方式: {modeLabel}</span>
                      </TooltipContent>
                    </Tooltip>
                  </div>
                )
              }

              const used =
                mode === 'download'
                  ? sub.download
                  : mode === 'upload'
                    ? sub.upload
                    : sub.upload + sub.download
              const percentage = Math.min((used / sub.total) * 100, 100)
              const remaining = Math.max(sub.total - used, 0)
              return (
                <div className='flex items-center gap-1'>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <div className='w-20 cursor-help space-y-1'>
                        <Progress value={percentage} className='h-2' />
                        <div className='text-muted-foreground text-center text-xs'>
                          {percentage.toFixed(0)}%
                        </div>
                      </div>
                    </TooltipTrigger>
                    <TooltipContent className='space-y-1'>
                      <div className='text-xs'>
                        <span className='font-medium'>上传: </span>
                        {formatTrafficGB(sub.upload)}
                      </div>
                      <div className='text-xs'>
                        <span className='font-medium'>下载: </span>
                        {formatTrafficGB(sub.download)}
                      </div>
                      <div className='text-xs'>
                        <span className='font-medium'>总量: </span>
                        {formatTrafficGB(sub.total)}
                      </div>
                      <div className='text-xs'>
                        <span className='font-medium'>剩余: </span>
                        {formatTrafficGB(remaining)}
                      </div>
                      <div className='text-muted-foreground text-xs'>
                        统计方式: {modeLabel}
                      </div>
                    </TooltipContent>
                  </Tooltip>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        variant='ghost'
                        size='icon'
                        className='h-6 w-6'
                        onClick={() => {
                          // 循环切换: both -> download -> upload -> none -> both
                          const nextMode =
                            mode === 'both'
                              ? 'download'
                              : mode === 'download'
                                ? 'upload'
                                : mode === 'upload'
                                  ? 'none'
                                  : 'both'
                          updateExternalSubMutation.mutate({
                            id: sub.id,
                            name: sub.name,
                            url: sub.url,
                            user_agent: sub.user_agent,
                            traffic_mode: nextMode,
                          })
                        }}
                        disabled={updateExternalSubMutation.isPending}
                      >
                        {mode === 'download' ? (
                          <Download className='h-3 w-3' />
                        ) : mode === 'upload' ? (
                          <Upload className='h-3 w-3' />
                        ) : (
                          <svg
                            className='h-3 w-3'
                            viewBox='0 0 24 24'
                            fill='none'
                            stroke='currentColor'
                            strokeWidth='2'
                            strokeLinecap='round'
                            strokeLinejoin='round'
                          >
                            <path d='M12 5v14M5 12l7-7 7 7M5 12l7 7 7-7' />
                          </svg>
                        )}
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>
                      <span>切换统计方式: {modeLabel}</span>
                    </TooltipContent>
                  </Tooltip>
                </div>
              )
            },
            width: '140px',
          },
          {
            header: '到期时间',
            cell: (sub) =>
              sub.expire ? (
                <span className='text-sm'>
                  {dateFormatter.format(new Date(sub.expire))}
                </span>
              ) : (
                <span className='text-muted-foreground text-sm'>-</span>
              ),
          },
          {
            header: '最后同步',
            cell: (sub) => (
              <span className='text-muted-foreground text-sm'>
                {sub.last_sync_at
                  ? dateFormatter.format(new Date(sub.last_sync_at))
                  : '-'}
              </span>
            ),
          },
          {
            header: '操作',
            cell: (sub) => (
              <div className='flex items-center gap-1'>
                <Button
                  variant='ghost'
                  size='sm'
                  onClick={() => {
                    setEditingExternalSub(sub)
                    setEditExternalSubForm({
                      name: sub.name,
                      url: '',
                      user_agent: sub.user_agent,
                      traffic_mode: sub.traffic_mode || 'both',
                      auto_update: Boolean(sub.auto_update),
                      update_interval_minutes:
                        sub.update_interval_minutes > 0
                          ? sub.update_interval_minutes
                          : 60,
                      skip_cert_verify: Boolean(sub.skip_cert_verify),
                      name_prefix: sub.name_prefix || '',
                    })
                    setEditExternalSubDialogOpen(true)
                  }}
                >
                  <Edit className='h-4 w-4' />
                </Button>
                <Button
                  variant='ghost'
                  size='sm'
                  onClick={() => syncSingleExternalSubMutation.mutate(sub.id)}
                  disabled={
                    syncingSingleId === sub.id ||
                    syncExternalSubsMutation.isPending
                  }
                >
                  <RefreshCw
                    className={`h-4 w-4 ${syncingSingleId === sub.id ? 'animate-spin' : ''}`}
                  />
                </Button>
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <Button
                      variant='ghost'
                      size='sm'
                      className='text-destructive hover:text-destructive'
                      disabled={deleteExternalSubMutation.isPending}
                    >
                      <Trash2 className='h-4 w-4' />
                    </Button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>确认删除</AlertDialogTitle>
                      <AlertDialogDescription>
                        确定要删除外部订阅 "{sub.name}"
                        吗？此操作不会删除已同步的节点，但会停止后续同步。
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel>取消</AlertDialogCancel>
                      <AlertDialogAction
                        onClick={() => deleteExternalSubMutation.mutate(sub.id)}
                      >
                        删除
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              </div>
            ),
            headerClassName: 'text-center',
            cellClassName: 'text-center',
            width: '130px',
          },
        ] as DataTableColumn<ExternalSubscription>[]
      }
      mobileCard={{
        header: (sub) => {
          const nodes = nodesByTag[sub.name] ?? []
          // 优先使用实际查询到的节点数量，如果还没加载则使用数据库存储的数量
          const nodeCount = allNodesData ? nodes.length : sub.node_count
          return (
            <div className='mb-1 flex items-center justify-between gap-2'>
              <div className='flex min-w-0 flex-1 items-center gap-2'>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Badge variant='secondary' className='cursor-help'>
                      {nodeCount} 节点
                    </Badge>
                  </TooltipTrigger>
                  <TooltipContent className='max-h-60 max-w-64 overflow-y-auto p-2'>
                    <div className='mb-1 text-xs font-medium'>
                      {sub.name} 的节点
                    </div>
                    {nodes.length > 0 ? (
                      <ul className='space-y-0.5'>
                        {nodes.map((nodeName, idx) => (
                          <li key={idx} className='truncate text-xs'>
                            <Twemoji>{nodeName}</Twemoji>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <div className='text-xs'>暂无节点</div>
                    )}
                  </TooltipContent>
                </Tooltip>
                <div className='truncate text-sm font-medium'>{sub.name}</div>
                {sub.name_prefix ? (
                  <span
                    className='text-muted-foreground max-w-[8rem] truncate text-[10px]'
                    title={sub.name_prefix}
                  >
                    {sub.name_prefix}
                  </span>
                ) : null}
                {sub.auto_update && (
                  <div className='text-muted-foreground text-[10px]'>
                    定时更新 ·{' '}
                    {sub.update_interval_minutes >= 60
                      ? `${Math.round(sub.update_interval_minutes / 60)} 小时`
                      : `${sub.update_interval_minutes} 分钟`}
                  </div>
                )}
              </div>
              <div className='flex items-center gap-1'>
                <Button
                  variant='outline'
                  size='icon'
                  className='size-8 shrink-0'
                  onClick={(e) => {
                    e.stopPropagation()
                    setEditingExternalSub(sub)
                    setEditExternalSubForm({
                      name: sub.name,
                      url: sub.url,
                      user_agent: sub.user_agent,
                      traffic_mode: sub.traffic_mode || 'both',
                      auto_update: Boolean(sub.auto_update),
                      update_interval_minutes:
                        sub.update_interval_minutes > 0
                          ? sub.update_interval_minutes
                          : 60,
                      skip_cert_verify: Boolean(sub.skip_cert_verify),
                      name_prefix: sub.name_prefix || '',
                    })
                    setEditExternalSubDialogOpen(true)
                  }}
                >
                  <Edit className='size-4' />
                </Button>
                <Button
                  variant='outline'
                  size='icon'
                  className='size-8 shrink-0'
                  disabled={
                    syncingSingleId === sub.id ||
                    syncExternalSubsMutation.isPending
                  }
                  onClick={(e) => {
                    e.stopPropagation()
                    syncSingleExternalSubMutation.mutate(sub.id)
                  }}
                >
                  <RefreshCw
                    className={`size-4 ${syncingSingleId === sub.id ? 'animate-spin' : ''}`}
                  />
                </Button>
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <Button
                      variant='outline'
                      size='icon'
                      className='text-destructive hover:text-destructive hover:bg-destructive/10 size-8 shrink-0'
                      disabled={deleteExternalSubMutation.isPending}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <Trash2 className='size-4' />
                    </Button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>确认删除</AlertDialogTitle>
                      <AlertDialogDescription>
                        确定要删除外部订阅 "{sub.name}"
                        吗？此操作不会删除已同步的节点，但会停止后续同步。
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel>取消</AlertDialogCancel>
                      <AlertDialogAction
                        onClick={() => deleteExternalSubMutation.mutate(sub.id)}
                      >
                        删除
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              </div>
            </div>
          )
        },
        fields: [
          {
            label: '链接',
            value: (sub) => (
              <span className='font-mono text-xs break-all'>{sub.url}</span>
            ),
          },
          {
            label: '流量',
            value: (sub) => {
              if (sub.total <= 0) {
                return <span className='text-muted-foreground'>-</span>
              }
              // 根据 traffic_mode 计算已用流量
              const mode = sub.traffic_mode || 'both'
              const used =
                mode === 'download'
                  ? sub.download
                  : mode === 'upload'
                    ? sub.upload
                    : sub.upload + sub.download
              const percentage = Math.min((used / sub.total) * 100, 100)
              const remaining = Math.max(sub.total - used, 0)
              const modeLabel =
                mode === 'download'
                  ? '仅下行'
                  : mode === 'upload'
                    ? '仅上行'
                    : mode === 'none'
                      ? '不统计'
                      : '上下行'
              return (
                <div className='flex items-center gap-2'>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <div className='flex flex-1 cursor-help items-center gap-2'>
                        <Progress
                          value={percentage}
                          className='h-2 max-w-20 flex-1'
                        />
                        <span className='text-xs whitespace-nowrap'>
                          {formatTrafficGB(used)} / {formatTrafficGB(sub.total)}
                        </span>
                      </div>
                    </TooltipTrigger>
                    <TooltipContent className='space-y-1'>
                      <div className='text-xs'>
                        <span className='font-medium'>上传: </span>
                        {formatTrafficGB(sub.upload)}
                      </div>
                      <div className='text-xs'>
                        <span className='font-medium'>下载: </span>
                        {formatTrafficGB(sub.download)}
                      </div>
                      <div className='text-xs'>
                        <span className='font-medium'>剩余: </span>
                        {formatTrafficGB(remaining)}
                      </div>
                      <div className='text-muted-foreground text-xs'>
                        统计方式: {modeLabel}
                      </div>
                    </TooltipContent>
                  </Tooltip>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        variant='ghost'
                        size='icon'
                        className='h-6 w-6 shrink-0'
                        onClick={(e) => {
                          e.stopPropagation()
                          // 循环切换: both -> download -> upload -> none -> both
                          const nextMode =
                            mode === 'both'
                              ? 'download'
                              : mode === 'download'
                                ? 'upload'
                                : mode === 'upload'
                                  ? 'none'
                                  : 'both'
                          updateExternalSubMutation.mutate({
                            id: sub.id,
                            name: sub.name,
                            url: sub.url,
                            user_agent: sub.user_agent,
                            traffic_mode: nextMode,
                          })
                        }}
                        disabled={updateExternalSubMutation.isPending}
                      >
                        {mode === 'download' ? (
                          <Download className='h-3 w-3' />
                        ) : mode === 'upload' ? (
                          <Upload className='h-3 w-3' />
                        ) : (
                          <svg
                            className='h-3 w-3'
                            viewBox='0 0 24 24'
                            fill='none'
                            stroke='currentColor'
                            strokeWidth='2'
                            strokeLinecap='round'
                            strokeLinejoin='round'
                          >
                            <path d='M12 5v14M5 12l7-7 7 7M5 12l7 7 7-7' />
                          </svg>
                        )}
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>
                      <span>切换统计方式: {modeLabel}</span>
                    </TooltipContent>
                  </Tooltip>
                </div>
              )
            },
          },
          {
            label: '到期',
            value: (sub) =>
              sub.expire ? dateFormatter.format(new Date(sub.expire)) : '-',
          },
          {
            label: '最后同步',
            value: (sub) =>
              sub.last_sync_at
                ? dateFormatter.format(new Date(sub.last_sync_at))
                : '-',
          },
        ],
      }}
    />
  )
}
