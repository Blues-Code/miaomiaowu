import { dump as dumpYAML } from 'js-yaml'
import { Eye, Edit, Copy, Trash2 } from 'lucide-react'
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
import { Checkbox } from '@/components/ui/checkbox'
import {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
} from '@/components/ui/tooltip'
import { DataTable, type DataTableColumn } from '@/components/data-table'
import {
  jsonToOverrideForm,
  type ProxyProviderConfig,
} from '@/components/subscribe-files/model'
import { type FilesPage } from '@/components/subscribe-files/use-files-page'

/** 代理集合表格 */
export function ProvidersTable({ page }: { page: FilesPage }) {
  const {
    filteredProxyProviderConfigs,
    selectedProxyProviderIds,
    handleSelectAllProxyProviders,
    handleSelectProxyProvider,
    externalSubs,
    toggleProcessModeMutation,
    handlePreviewProxyProvider,
    setEditingProxyProvider,
    setSelectedExternalSub,
    setProxyProviderForm,
    setProxyProviderDialogOpen,
    userToken,
    deleteProxyProviderMutation,
  } = page
  return (
    <DataTable
      data={filteredProxyProviderConfigs}
      getRowKey={(config) => config.id}
      columns={
        [
          {
            header: (
              <Checkbox
                checked={
                  filteredProxyProviderConfigs.length > 0 &&
                  filteredProxyProviderConfigs.every((c) =>
                    selectedProxyProviderIds.has(c.id)
                  )
                }
                onCheckedChange={handleSelectAllProxyProviders}
                aria-label='全选'
              />
            ),
            cell: (config) => (
              <Checkbox
                checked={selectedProxyProviderIds.has(config.id)}
                onCheckedChange={(checked) =>
                  handleSelectProxyProvider(config.id, checked as boolean)
                }
                aria-label={`选择 ${config.name}`}
              />
            ),
            width: '40px',
            cellClassName: 'text-center',
            headerClassName: 'text-center',
          },
          {
            header: '名称',
            cell: (config) => <div className='font-medium'>{config.name}</div>,
          },
          {
            header: '关联订阅',
            cell: (config) => {
              const sub = externalSubs.find(
                (s) => s.id === config.external_subscription_id
              )
              return sub ? (
                <Badge variant='outline'>{sub.name}</Badge>
              ) : (
                <span className='text-muted-foreground'>未知</span>
              )
            },
          },
          {
            header: '处理模式',
            cell: (config) => (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant='ghost'
                    size='sm'
                    className='h-auto p-0.5'
                    onClick={() => toggleProcessModeMutation.mutate(config)}
                    disabled={toggleProcessModeMutation.isPending}
                  >
                    <Badge
                      variant={
                        config.process_mode === 'mmw' ? 'default' : 'secondary'
                      }
                      className='cursor-pointer hover:opacity-80'
                    >
                      {config.process_mode === 'mmw'
                        ? 'SmartRealm 处理'
                        : '客户端处理'}
                    </Badge>
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  点击切换为
                  {config.process_mode === 'mmw'
                    ? '客户端处理'
                    : 'SmartRealm 处理'}
                </TooltipContent>
              </Tooltip>
            ),
            headerClassName: 'text-center',
            cellClassName: 'text-center',
          },
          {
            header: '过滤规则',
            cell: (config) => (
              <div className='text-muted-foreground max-w-[150px] truncate text-xs'>
                {config.filter ||
                config.exclude_filter ||
                config.exclude_type ? (
                  <span>
                    {config.filter && `保留: ${config.filter}`}
                    {config.exclude_filter && ` 排除: ${config.exclude_filter}`}
                    {config.exclude_type && ` 类型: ${config.exclude_type}`}
                  </span>
                ) : (
                  '-'
                )}
              </div>
            ),
          },
          {
            header: '操作',
            cell: (config) => (
              <div className='flex items-center gap-1'>
                {config.process_mode === 'mmw' && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        variant='ghost'
                        size='sm'
                        onClick={() => handlePreviewProxyProvider(config)}
                      >
                        <Eye className='h-4 w-4' />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>预览处理结果</TooltipContent>
                  </Tooltip>
                )}
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant='ghost'
                      size='sm'
                      onClick={() => {
                        // 编辑配置
                        setEditingProxyProvider(config)
                        const sub = externalSubs.find(
                          (s) => s.id === config.external_subscription_id
                        )
                        setSelectedExternalSub(sub || null)
                        // 解析 header JSON
                        let headerUserAgent = 'Clash/v1.18.0'
                        let headerAuthorization = ''
                        if (config.header) {
                          try {
                            const headerObj = JSON.parse(config.header)
                            if (headerObj['User-Agent']) {
                              headerUserAgent = Array.isArray(
                                headerObj['User-Agent']
                              )
                                ? headerObj['User-Agent'].join(', ')
                                : headerObj['User-Agent']
                            }
                            if (headerObj['Authorization']) {
                              headerAuthorization = Array.isArray(
                                headerObj['Authorization']
                              )
                                ? headerObj['Authorization'][0]
                                : headerObj['Authorization']
                            }
                          } catch {
                            // 字段不是合法 JSON 时按未配置处理,不阻断导出
                          }
                        }
                        setProxyProviderForm({
                          name: config.name,
                          type: config.type,
                          interval: config.interval,
                          proxy: config.proxy,
                          size_limit: config.size_limit,
                          header_user_agent: headerUserAgent,
                          header_authorization: headerAuthorization,
                          health_check_enabled: config.health_check_enabled,
                          health_check_url: config.health_check_url,
                          health_check_interval: config.health_check_interval,
                          health_check_timeout: config.health_check_timeout,
                          health_check_lazy: config.health_check_lazy,
                          health_check_expected_status:
                            config.health_check_expected_status,
                          filter: config.filter,
                          exclude_filter: config.exclude_filter,
                          exclude_type: config.exclude_type
                            ? config.exclude_type
                                .split(',')
                                .map((s) => s.trim())
                            : [],
                          override: jsonToOverrideForm(config.override),
                          process_mode: config.process_mode as 'client' | 'mmw',
                        })
                        setProxyProviderDialogOpen(true)
                      }}
                    >
                      <Edit className='h-4 w-4' />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>编辑配置</TooltipContent>
                </Tooltip>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant='ghost'
                      size='sm'
                      onClick={() => {
                        // 复制 YAML 配置
                        const sub = externalSubs.find(
                          (s) => s.id === config.external_subscription_id
                        )
                        if (!sub) return
                        setSelectedExternalSub(sub)
                        // 解析 header
                        let headerUserAgent = ''
                        let headerAuthorization = ''
                        if (config.header) {
                          try {
                            const headerObj = JSON.parse(config.header)
                            if (headerObj['User-Agent']) {
                              headerUserAgent = Array.isArray(
                                headerObj['User-Agent']
                              )
                                ? headerObj['User-Agent'].join(', ')
                                : headerObj['User-Agent']
                            }
                            if (headerObj['Authorization']) {
                              headerAuthorization = Array.isArray(
                                headerObj['Authorization']
                              )
                                ? headerObj['Authorization'][0]
                                : headerObj['Authorization']
                            }
                          } catch {
                            // 字段不是合法 JSON 时按未配置处理,不阻断导出
                          }
                        }
                        // 生成 YAML
                        const isClientMode = config.process_mode === 'client'
                        const yamlConfig: Record<string, any> = {
                          type: config.type,
                          path: `./proxy_providers/${config.name}.yaml`,
                          interval: config.interval,
                        }
                        if (isClientMode) {
                          yamlConfig.url = sub.url
                        } else {
                          const baseUrl =
                            typeof window !== 'undefined'
                              ? window.location.origin
                              : ''
                          yamlConfig.url = `${baseUrl}/api/proxy-provider/${config.id}?token=${userToken}`
                        }
                        if (config.proxy && config.proxy !== 'DIRECT') {
                          yamlConfig.proxy = config.proxy
                        }
                        if (config.size_limit > 0) {
                          yamlConfig['size-limit'] = config.size_limit
                        }
                        if (headerUserAgent || headerAuthorization) {
                          yamlConfig.header = {}
                          if (headerUserAgent) {
                            yamlConfig.header['User-Agent'] = headerUserAgent
                              .split(',')
                              .map((s) => s.trim())
                          }
                          if (headerAuthorization) {
                            yamlConfig.header['Authorization'] = [
                              headerAuthorization,
                            ]
                          }
                        }
                        if (config.health_check_enabled) {
                          yamlConfig['health-check'] = {
                            enable: true,
                            url: config.health_check_url,
                            interval: config.health_check_interval,
                            timeout: config.health_check_timeout,
                            lazy: config.health_check_lazy,
                            'expected-status':
                              config.health_check_expected_status,
                          }
                        }
                        if (isClientMode) {
                          if (config.filter) yamlConfig.filter = config.filter
                          if (config.exclude_filter)
                            yamlConfig['exclude-filter'] = config.exclude_filter
                          if (config.exclude_type)
                            yamlConfig['exclude-type'] = config.exclude_type
                          if (config.override) {
                            try {
                              yamlConfig.override = JSON.parse(config.override)
                            } catch {
                              // 字段不是合法 JSON 时按未配置处理,不阻断导出
                            }
                          }
                        }
                        const yamlObj: Record<string, any> = {}
                        yamlObj[config.name] = yamlConfig
                        const yamlStr = dumpYAML(yamlObj, {
                          indent: 2,
                          lineWidth: -1,
                        })
                        navigator.clipboard.writeText(yamlStr)
                        toast.success('配置已复制到剪贴板')
                      }}
                    >
                      <Copy className='h-4 w-4' />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>复制配置</TooltipContent>
                </Tooltip>
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <Button
                      variant='ghost'
                      size='sm'
                      className='text-destructive hover:text-destructive'
                    >
                      <Trash2 className='h-4 w-4' />
                    </Button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>确认删除</AlertDialogTitle>
                      <AlertDialogDescription>
                        确定要删除代理集合配置 "{config.name}"
                        吗？此操作无法撤销。
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel>取消</AlertDialogCancel>
                      <AlertDialogAction
                        onClick={() =>
                          deleteProxyProviderMutation.mutate(config.id)
                        }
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
            width: '120px',
          },
        ] as DataTableColumn<ProxyProviderConfig>[]
      }
      mobileCard={{
        header: (config) => (
          <div className='mb-1 flex items-center justify-between gap-2'>
            <div className='flex min-w-0 flex-1 items-center gap-2'>
              <Checkbox
                checked={selectedProxyProviderIds.has(config.id)}
                onCheckedChange={(checked) =>
                  handleSelectProxyProvider(config.id, checked as boolean)
                }
                onClick={(e) => e.stopPropagation()}
                aria-label={`选择 ${config.name}`}
                className='shrink-0'
              />
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant='ghost'
                    size='sm'
                    className='h-auto shrink-0 p-0'
                    onClick={(e) => {
                      e.stopPropagation()
                      toggleProcessModeMutation.mutate(config)
                    }}
                    disabled={toggleProcessModeMutation.isPending}
                  >
                    <Badge
                      variant={
                        config.process_mode === 'mmw' ? 'default' : 'secondary'
                      }
                      className='cursor-pointer hover:opacity-80'
                    >
                      {config.process_mode === 'mmw' ? 'SmartRealm' : '客户端'}
                    </Badge>
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  点击切换为
                  {config.process_mode === 'mmw'
                    ? '客户端处理'
                    : 'SmartRealm 处理'}
                </TooltipContent>
              </Tooltip>
              <div className='truncate text-sm font-medium'>{config.name}</div>
            </div>
            <div className='flex items-center gap-1'>
              {config.process_mode === 'mmw' && (
                <Button
                  variant='outline'
                  size='icon'
                  className='size-8 shrink-0'
                  onClick={(e) => {
                    e.stopPropagation()
                    handlePreviewProxyProvider(config)
                  }}
                >
                  <Eye className='size-4' />
                </Button>
              )}
              <Button
                variant='outline'
                size='icon'
                className='size-8 shrink-0'
                onClick={(e) => {
                  e.stopPropagation()
                  // 编辑
                  setEditingProxyProvider(config)
                  const sub = externalSubs.find(
                    (s) => s.id === config.external_subscription_id
                  )
                  setSelectedExternalSub(sub || null)
                  let headerUserAgent = 'Clash/v1.18.0'
                  let headerAuthorization = ''
                  if (config.header) {
                    try {
                      const headerObj = JSON.parse(config.header)
                      if (headerObj['User-Agent']) {
                        headerUserAgent = Array.isArray(headerObj['User-Agent'])
                          ? headerObj['User-Agent'].join(', ')
                          : headerObj['User-Agent']
                      }
                      if (headerObj['Authorization']) {
                        headerAuthorization = Array.isArray(
                          headerObj['Authorization']
                        )
                          ? headerObj['Authorization'][0]
                          : headerObj['Authorization']
                      }
                    } catch {
                      // 字段不是合法 JSON 时按未配置处理,不阻断导出
                    }
                  }
                  setProxyProviderForm({
                    name: config.name,
                    type: config.type,
                    interval: config.interval,
                    proxy: config.proxy,
                    size_limit: config.size_limit,
                    header_user_agent: headerUserAgent,
                    header_authorization: headerAuthorization,
                    health_check_enabled: config.health_check_enabled,
                    health_check_url: config.health_check_url,
                    health_check_interval: config.health_check_interval,
                    health_check_timeout: config.health_check_timeout,
                    health_check_lazy: config.health_check_lazy,
                    health_check_expected_status:
                      config.health_check_expected_status,
                    filter: config.filter,
                    exclude_filter: config.exclude_filter,
                    exclude_type: config.exclude_type
                      ? config.exclude_type.split(',').map((s) => s.trim())
                      : [],
                    override: jsonToOverrideForm(config.override),
                    process_mode: config.process_mode as 'client' | 'mmw',
                  })
                  setProxyProviderDialogOpen(true)
                }}
              >
                <Edit className='size-4' />
              </Button>
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button
                    variant='outline'
                    size='icon'
                    className='text-destructive size-8 shrink-0'
                    onClick={(e) => e.stopPropagation()}
                  >
                    <Trash2 className='size-4' />
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>确认删除</AlertDialogTitle>
                    <AlertDialogDescription>
                      确定要删除代理集合配置 "{config.name}" 吗？
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>取消</AlertDialogCancel>
                    <AlertDialogAction
                      onClick={() =>
                        deleteProxyProviderMutation.mutate(config.id)
                      }
                    >
                      删除
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </div>
          </div>
        ),
        fields: [
          {
            label: '关联订阅',
            value: (config) => {
              const sub = externalSubs.find(
                (s) => s.id === config.external_subscription_id
              )
              return sub?.name || '未知'
            },
          },
          {
            label: '过滤规则',
            value: (config) =>
              config.filter ||
              config.exclude_filter ||
              config.exclude_type ||
              '-',
          },
        ],
      }}
    />
  )
}
