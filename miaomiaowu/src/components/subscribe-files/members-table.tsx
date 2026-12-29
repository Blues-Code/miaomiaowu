import {
  addDays,
  isToday,
  isPast,
  differenceInCalendarDays,
  format,
} from 'date-fns'
import { Info, Clock, Trash2, Settings, Edit } from 'lucide-react'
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
import { personalUsage, PersonalUsage } from '@/components/personal-usage'
import { CustomLinkPopover } from '@/components/subscribe-files/custom-link-popover'
import {
  ExpirePopover,
  MobileExpirePopover,
} from '@/components/subscribe-files/expire-popover'
import { MemberActions } from '@/components/subscribe-files/member-actions'
import {
  type SubscribeFile,
  TYPE_COLORS,
  TYPE_LABELS,
} from '@/components/subscribe-files/model'
import {
  OverridesPopover,
  MobileOverridesPopover,
} from '@/components/subscribe-files/overrides-popover'
import {
  TemplatePopover,
  TagsPopover,
} from '@/components/subscribe-files/template-popovers'
import { TrafficPopover } from '@/components/subscribe-files/traffic-popover'
import { type FilesPage } from '@/components/subscribe-files/use-files-page'

/** 成员订阅表格 */
export function MembersTable({ page }: { page: FilesPage }) {
  const {
    files,
    updateMetadataMutation,
    setExpirePopoverFileId,
    setCustomDateFileId,
    enabledCustomRules,
    enabledOverrideScripts,
    isV3Mode,
    v3Templates,
    subscribeTrafficMap,
    probeTotal,
    dateFormatter,
    deleteMutation,
    handleDelete,
    setMobileExpirePopoverFileId,
    setMobileCustomDateFileId,
    handleEditMetadata,
    handleEditConfig,
  } = page
  return (
    <DataTable
      data={files}
      getRowKey={(file) => file.id}
      emptyText='暂无订阅，点击上方按钮添加'
      columns={
        [
          {
            header: '订阅名称',
            cell: (file) => (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className='block max-w-[16ch] truncate font-medium'>
                    {file.name}
                  </span>
                </TooltipTrigger>
                <TooltipContent>{file.name}</TooltipContent>
              </Tooltip>
            ),
          },
          {
            header: '',
            cell: (file) =>
              file.description ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Info className='text-muted-foreground h-4 w-4 cursor-help' />
                  </TooltipTrigger>
                  <TooltipContent className='max-w-xs'>
                    {personalUsage(file.description)?.note ?? file.description}
                  </TooltipContent>
                </Tooltip>
              ) : null,
            width: '36px',
          },
          {
            header: '过期时间',
            cell: (file) => {
              const handleQuickExpire = (days: number | 'expired' | Date) => {
                let newExpireAt: string | null = null

                if (days === 'expired') {
                  newExpireAt = new Date().toISOString()
                } else if (days instanceof Date) {
                  newExpireAt = days.toISOString()
                } else {
                  const baseDate = file.expire_at
                    ? new Date(file.expire_at)
                    : new Date()
                  newExpireAt = addDays(baseDate, days).toISOString()
                }

                updateMetadataMutation.mutate(
                  {
                    id: file.id,
                    data: {
                      name: file.name,
                      description: file.description,
                      auto_sync_custom_rules: file.auto_sync_custom_rules,
                      expire_at: newExpireAt,
                    },
                  },
                  {
                    onSuccess: () => {
                      setExpirePopoverFileId(null)
                      setCustomDateFileId(null)
                      toast.success('过期时间已更新')
                    },
                  }
                )
              }

              const getExpirationStatus = () => {
                if (!file.expire_at) return null

                const expireDate = new Date(file.expire_at)

                // 先检查是否是今天过期
                if (isToday(expireDate)) {
                  return {
                    status: 'expiring',
                    label: '今天过期',
                    className:
                      'bg-yellow-500/10 text-yellow-700 dark:text-yellow-400',
                  }
                }

                // 再检查是否已过期
                if (isPast(expireDate)) {
                  return {
                    status: 'expired',
                    label: '已过期',
                    className: 'bg-red-500/10 text-red-700 dark:text-red-400',
                  }
                }

                // 计算剩余天数（使用日历天数）
                const daysRemaining = differenceInCalendarDays(
                  expireDate,
                  new Date()
                )

                if (daysRemaining <= 7) {
                  return {
                    status: 'expiring',
                    label: `${daysRemaining}天后过期`,
                    className:
                      'bg-yellow-500/10 text-yellow-700 dark:text-yellow-400',
                  }
                }

                return {
                  status: 'valid',
                  label: format(expireDate, 'yyyy-MM-dd HH:mm'),
                  className:
                    'bg-green-500/10 text-green-700 dark:text-green-400',
                }
              }

              const expirationStatus = getExpirationStatus()

              return (
                <ExpirePopover
                  page={page}
                  file={file}
                  expirationStatus={expirationStatus}
                  handleQuickExpire={handleQuickExpire}
                />
              )
            },
            width: '180px',
          },
          {
            header: '覆写配置',
            cell: (file) => {
              const ruleIds = file.selected_custom_rule_ids || []
              const scriptIds = file.selected_override_script_ids || []
              const totalSelected = ruleIds.length + scriptIds.length
              const totalAvailable =
                enabledCustomRules.length + enabledOverrideScripts.length
              const isEnabled = file.auto_sync_custom_rules
              return (
                <OverridesPopover
                  page={page}
                  isEnabled={isEnabled}
                  totalSelected={totalSelected}
                  totalAvailable={totalAvailable}
                  file={file}
                  ruleIds={ruleIds}
                  scriptIds={scriptIds}
                />
              )
            },
            headerClassName: 'text-center',
            cellClassName: 'text-center',
            width: '140px',
          },
          {
            header: '自定义连接',
            cell: (file) => {
              const code = file.custom_short_code || ''
              return <CustomLinkPopover page={page} file={file} code={code} />
            },
            headerClassName: 'text-center',
            cellClassName: 'text-center',
            width: '120px',
          },
          // V3 模板绑定列（仅 v3 模式显示）
          ...(isV3Mode
            ? ([
                {
                  header: 'V3 模板',
                  cell: (file: SubscribeFile) => {
                    const selectedTemplate = v3Templates.find(
                      (t) => t.filename === file.template_filename
                    )
                    return (
                      <TemplatePopover
                        page={page}
                        selectedTemplate={selectedTemplate}
                        file={file}
                      />
                    )
                  },
                  headerClassName: 'text-center',
                  cellClassName: 'text-center',
                  width: '160px',
                },
                // 节点标签选择列（仅绑定模板时显示）
                {
                  header: '节点标签',
                  cell: (file: SubscribeFile) => {
                    if (!file.template_filename) {
                      return (
                        <span className='text-muted-foreground text-xs'>-</span>
                      )
                    }
                    const selectedTags = file.selected_tags || []
                    return (
                      <TagsPopover
                        page={page}
                        selectedTags={selectedTags}
                        file={file}
                      />
                    )
                  },
                  headerClassName: 'text-center',
                  cellClassName: 'text-center',
                  width: '140px',
                },
              ] as DataTableColumn<SubscribeFile>[])
            : []),
          {
            header: '流量',
            cell: (file) => {
              const traffic = subscribeTrafficMap.get(file.id)
              const isCustom =
                file.traffic_limit != null || !!file.stats_server_ids
              const displayTraffic =
                traffic ||
                (probeTotal && probeTotal.limit_gb > 0 ? probeTotal : null)

              const progressBar = (() => {
                const usage = personalUsage(file.description)
                if (usage) return <PersonalUsage data={usage} compact />
                if (!displayTraffic || displayTraffic.limit_gb === 0) {
                  return (
                    <span className='text-muted-foreground text-xs'>
                      未配置探针
                    </span>
                  )
                }
                const percentage = Math.min(
                  (displayTraffic.used_gb / displayTraffic.limit_gb) * 100,
                  100
                )
                const remainingGB = Math.max(
                  displayTraffic.limit_gb - displayTraffic.used_gb,
                  0
                )
                return (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <div className='w-20 cursor-pointer space-y-1'>
                        <Progress value={percentage} className='h-2' />
                        <div className='text-muted-foreground text-center text-xs'>
                          {percentage.toFixed(0)}%{!isCustom && ' (默认)'}
                        </div>
                      </div>
                    </TooltipTrigger>
                    <TooltipContent className='space-y-1'>
                      <div className='text-xs'>
                        <span className='font-medium'>已用: </span>
                        {displayTraffic.used_gb.toFixed(2)} GB
                      </div>
                      <div className='text-xs'>
                        <span className='font-medium'>总量: </span>
                        {displayTraffic.limit_gb.toFixed(2)} GB
                      </div>
                      <div className='text-xs'>
                        <span className='font-medium'>剩余: </span>
                        {remainingGB.toFixed(2)} GB
                      </div>
                      {!isCustom && (
                        <div className='text-muted-foreground text-xs'>
                          点击可设置独立流量
                        </div>
                      )}
                    </TooltipContent>
                  </Tooltip>
                )
              })()

              return (
                <TrafficPopover
                  page={page}
                  progressBar={progressBar}
                  file={file}
                />
              )
            },
            headerClassName: 'text-center',
            cellClassName: 'text-center',
            width: '214px',
          },
          {
            header: '',
            cell: (file) =>
              file.updated_at ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Clock className='text-muted-foreground h-4 w-4 cursor-help' />
                  </TooltipTrigger>
                  <TooltipContent>
                    {dateFormatter.format(new Date(file.updated_at))}
                  </TooltipContent>
                </Tooltip>
              ) : null,
            width: '36px',
          },
          {
            header: '操作',
            cell: (file) => {
              const idx = files.findIndex((f) => f.id === file.id)
              return <MemberActions page={page} idx={idx} file={file} />
            },
            headerClassName: 'text-center',
            cellClassName: 'text-center',
            width: '180px',
          },
        ] as DataTableColumn<SubscribeFile>[]
      }
      mobileCard={{
        header: (file) => (
          <div className='mb-1 flex items-center justify-between gap-2'>
            <div className='flex min-w-0 flex-1 items-center gap-2'>
              <Badge variant='outline' className={TYPE_COLORS[file.type]}>
                {TYPE_LABELS[file.type]}
              </Badge>
              {file.raw_output && (
                <Badge
                  variant='outline'
                  className='bg-orange-500/10 text-orange-700 dark:text-orange-400'
                >
                  原始输出
                </Badge>
              )}
              <div className='truncate text-sm font-medium'>{file.name}</div>
            </div>
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button
                  variant='outline'
                  size='icon'
                  className='text-destructive hover:text-destructive hover:bg-destructive/10 size-8 shrink-0'
                  disabled={deleteMutation.isPending}
                  onClick={(e) => e.stopPropagation()}
                >
                  <Trash2 className='size-4' />
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>确认删除</AlertDialogTitle>
                  <AlertDialogDescription>
                    确定要删除订阅 "{file.name}"
                    吗？此操作将同时删除对应的文件，不可撤销。
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>取消</AlertDialogCancel>
                  <AlertDialogAction onClick={() => handleDelete(file.id)}>
                    删除
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </div>
        ),
        fields: [
          {
            label: '描述',
            value: (file) => (
              <span className='line-clamp-1 text-xs'>{file.description}</span>
            ),
            hidden: (file) => !file.description,
          },
          {
            label: '文件',
            value: (file) => (
              <span className='font-mono break-all'>{file.filename}</span>
            ),
          },
          {
            label: '更新时间',
            value: (file) => (
              <div className='flex flex-wrap items-center gap-2'>
                <span>
                  {file.updated_at
                    ? dateFormatter.format(new Date(file.updated_at))
                    : '-'}
                </span>
                {file.latest_version && (
                  <>
                    <span className='text-muted-foreground'>·</span>
                    <Badge variant='secondary' className='text-xs'>
                      v{file.latest_version}
                    </Badge>
                  </>
                )}
              </div>
            ),
          },
          {
            label: '覆写配置',
            value: (file) => {
              const ruleIds = file.selected_custom_rule_ids || []
              const scriptIds = file.selected_override_script_ids || []
              const totalSelected = ruleIds.length + scriptIds.length
              const totalAvailable =
                enabledCustomRules.length + enabledOverrideScripts.length
              const isEnabled = file.auto_sync_custom_rules
              return (
                <MobileOverridesPopover
                  page={page}
                  isEnabled={isEnabled}
                  totalSelected={totalSelected}
                  totalAvailable={totalAvailable}
                  file={file}
                  ruleIds={ruleIds}
                  scriptIds={scriptIds}
                />
              )
            },
          },
          {
            label: '过期时间',
            value: (file) => {
              const handleQuickExpire = (days: number | 'expired' | Date) => {
                let newExpireAt: string | null = null

                if (days === 'expired') {
                  newExpireAt = new Date().toISOString()
                } else if (days instanceof Date) {
                  newExpireAt = days.toISOString()
                } else {
                  const baseDate = file.expire_at
                    ? new Date(file.expire_at)
                    : new Date()
                  newExpireAt = addDays(baseDate, days).toISOString()
                }

                updateMetadataMutation.mutate(
                  {
                    id: file.id,
                    data: {
                      name: file.name,
                      description: file.description,
                      auto_sync_custom_rules: file.auto_sync_custom_rules,
                      expire_at: newExpireAt,
                    },
                  },
                  {
                    onSuccess: () => {
                      setMobileExpirePopoverFileId(null)
                      setMobileCustomDateFileId(null)
                      toast.success('过期时间已更新')
                    },
                  }
                )
              }

              const getExpirationStatus = () => {
                if (!file.expire_at) return null
                const expireDate = new Date(file.expire_at)
                if (isToday(expireDate)) {
                  return {
                    status: 'expiring',
                    label: '今天过期',
                    className:
                      'bg-yellow-500/10 text-yellow-700 dark:text-yellow-400',
                  }
                }
                if (isPast(expireDate)) {
                  return {
                    status: 'expired',
                    label: '已过期',
                    className: 'bg-red-500/10 text-red-700 dark:text-red-400',
                  }
                }
                const daysRemaining = differenceInCalendarDays(
                  expireDate,
                  new Date()
                )
                if (daysRemaining <= 7) {
                  return {
                    status: 'expiring',
                    label: `${daysRemaining}天后过期`,
                    className:
                      'bg-yellow-500/10 text-yellow-700 dark:text-yellow-400',
                  }
                }
                return {
                  status: 'valid',
                  label: format(expireDate, 'yyyy-MM-dd HH:mm'),
                  className:
                    'bg-green-500/10 text-green-700 dark:text-green-400',
                }
              }

              const expirationStatus = getExpirationStatus()

              return (
                <MobileExpirePopover
                  page={page}
                  file={file}
                  expirationStatus={expirationStatus}
                  handleQuickExpire={handleQuickExpire}
                />
              )
            },
          },
        ],
        actions: (file) => (
          <>
            <Button
              variant='outline'
              size='sm'
              className='flex-1'
              onClick={() => handleEditMetadata(file)}
              disabled={updateMetadataMutation.isPending}
            >
              <Settings className='mr-1 h-4 w-4' />
              编辑信息
            </Button>
            <Button
              variant='outline'
              size='sm'
              className='flex-1'
              onClick={() => handleEditConfig(file)}
            >
              <Edit className='mr-1 h-4 w-4' />
              编辑配置
            </Button>
          </>
        ),
      }}
    />
  )
}
