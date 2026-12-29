import { Copy } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import {
  PROXY_TYPES,
  type OverrideForm,
  IP_VERSION_OPTIONS,
  overrideFormToJSON,
} from '@/components/subscribe-files/model'
import { type FilesPage } from '@/components/subscribe-files/use-files-page'

/** 新建或编辑代理集合 */
export function ProviderDialog({ page }: { page: FilesPage }) {
  const {
    proxyProviderDialogOpen,
    setProxyProviderDialogOpen,
    setSelectedExternalSub,
    setEditingProxyProvider,
    editingProxyProvider,
    selectedExternalSub,
    externalSubs,
    proxyProviderForm,
    setProxyProviderForm,
    userToken,
    generateProxyProviderYAML,
    updateProxyProviderMutation,
    createProxyProviderMutation,
  } = page
  return (
    <Dialog
      open={proxyProviderDialogOpen}
      onOpenChange={(open) => {
        setProxyProviderDialogOpen(open)
        if (!open) {
          setSelectedExternalSub(null)
          setEditingProxyProvider(null)
        }
      }}
    >
      <DialogContent className='max-h-[85vh] w-[95vw] overflow-y-auto sm:w-auto sm:!max-w-fit'>
        <DialogHeader>
          <DialogTitle>
            {editingProxyProvider ? '编辑代理集合配置' : '创建代理集合配置'}
          </DialogTitle>
          <DialogDescription>
            {editingProxyProvider
              ? `编辑代理集合 "${editingProxyProvider.name}" 的配置`
              : selectedExternalSub
                ? `为外部订阅 "${selectedExternalSub.name}" 创建 proxy-provider 配置`
                : '创建新的 proxy-provider 配置'}
          </DialogDescription>
        </DialogHeader>
        <div className='w-full sm:w-[600px] sm:max-w-[80vw]'>
          <div className='space-y-6'>
            {/* 基础配置 */}
            <div className='space-y-4'>
              <h4 className='text-sm font-medium'>基础配置</h4>
              <div className='grid grid-cols-1 gap-4 sm:grid-cols-2'>
                {/* 外部订阅选择器 - 仅在创建模式下显示 */}
                {!editingProxyProvider && (
                  <div className='space-y-2 sm:col-span-2'>
                    <Label htmlFor='pp-subscription'>外部订阅 *</Label>
                    <Select
                      value={String(selectedExternalSub?.id ?? 'none')}
                      onValueChange={(id) =>
                        setSelectedExternalSub(
                          externalSubs.find((sub) => String(sub.id) === id) ??
                            null
                        )
                      }
                    >
                      <SelectTrigger id='pp-subscription'>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value='none'>请选择外部订阅</SelectItem>
                        {externalSubs.map((sub) => (
                          <SelectItem key={sub.id} value={String(sub.id)}>
                            {sub.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}
                <div className='space-y-2'>
                  <Label htmlFor='pp-name'>代理集合名称</Label>
                  <Input
                    id='pp-name'
                    value={proxyProviderForm.name}
                    onChange={(e) =>
                      setProxyProviderForm((prev) => ({
                        ...prev,
                        name: e.target.value,
                      }))
                    }
                    placeholder='例如: 机场A'
                  />
                </div>
                {/* 妙妙屋处理模式显示 URL */}
                {proxyProviderForm.process_mode === 'mmw' && (
                  <div className='space-y-2'>
                    <Label>订阅 URL</Label>
                    <div className='flex items-center gap-2'>
                      <Input
                        value={(() => {
                          const baseUrl =
                            typeof window !== 'undefined'
                              ? window.location.origin
                              : ''
                          const configId =
                            editingProxyProvider?.id || '{config_id}'
                          return `${baseUrl}/api/proxy-provider/${configId}?token=${userToken || '{user_token}'}`
                        })()}
                        readOnly
                        className='bg-muted font-mono text-xs'
                      />
                      <Button
                        type='button'
                        variant='outline'
                        size='sm'
                        onClick={() => {
                          const baseUrl =
                            typeof window !== 'undefined'
                              ? window.location.origin
                              : ''
                          const configId =
                            editingProxyProvider?.id || '{config_id}'
                          const url = `${baseUrl}/api/proxy-provider/${configId}?token=${userToken || '{user_token}'}`
                          navigator.clipboard.writeText(url)
                          toast.success('URL 已复制')
                        }}
                      >
                        <Copy className='h-4 w-4' />
                      </Button>
                    </div>
                    {!editingProxyProvider && (
                      <p className='text-muted-foreground text-xs'>
                        保存后将生成实际的 config_id
                      </p>
                    )}
                  </div>
                )}
                <div className='space-y-2'>
                  <Label htmlFor='pp-type'>类型</Label>
                  <Select
                    value={proxyProviderForm.type}
                    onValueChange={(type) =>
                      setProxyProviderForm((prev) => ({ ...prev, type }))
                    }
                  >
                    <SelectTrigger id='pp-type'>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value='http'>http</SelectItem>
                      <SelectItem value='file'>file</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className='space-y-2'>
                  <Label htmlFor='pp-interval'>更新间隔(秒)</Label>
                  <Input
                    id='pp-interval'
                    type='number'
                    value={proxyProviderForm.interval}
                    onChange={(e) =>
                      setProxyProviderForm((prev) => ({
                        ...prev,
                        interval: parseInt(e.target.value) || 3600,
                      }))
                    }
                  />
                </div>
                <div className='space-y-2'>
                  <Label htmlFor='pp-proxy'>下载代理</Label>
                  <Input
                    id='pp-proxy'
                    value={proxyProviderForm.proxy}
                    onChange={(e) =>
                      setProxyProviderForm((prev) => ({
                        ...prev,
                        proxy: e.target.value,
                      }))
                    }
                    placeholder='DIRECT'
                  />
                </div>
                <div className='space-y-2'>
                  <Label htmlFor='pp-size-limit'>文件大小限制</Label>
                  <Input
                    id='pp-size-limit'
                    type='number'
                    value={proxyProviderForm.size_limit}
                    onChange={(e) =>
                      setProxyProviderForm((prev) => ({
                        ...prev,
                        size_limit: parseInt(e.target.value) || 0,
                      }))
                    }
                  />
                </div>
              </div>
            </div>

            {/* 请求头配置 */}
            <div className='space-y-4'>
              <h4 className='text-sm font-medium'>请求头</h4>
              <div className='grid grid-cols-1 gap-4 sm:grid-cols-2'>
                <div className='space-y-2'>
                  <Label htmlFor='pp-user-agent'>User-Agent</Label>
                  <Input
                    id='pp-user-agent'
                    value={proxyProviderForm.header_user_agent}
                    onChange={(e) =>
                      setProxyProviderForm((prev) => ({
                        ...prev,
                        header_user_agent: e.target.value,
                      }))
                    }
                    placeholder='Clash/v1.18.0'
                  />
                </div>
                <div className='space-y-2'>
                  <Label htmlFor='pp-authorization'>Authorization</Label>
                  <Input
                    id='pp-authorization'
                    value={proxyProviderForm.header_authorization}
                    onChange={(e) =>
                      setProxyProviderForm((prev) => ({
                        ...prev,
                        header_authorization: e.target.value,
                      }))
                    }
                    placeholder='鉴权token，如有则必填'
                  />
                </div>
              </div>
            </div>

            {/* 健康检查配置 */}
            <div className='space-y-4'>
              <div className='flex items-center justify-between'>
                <h4 className='text-sm font-medium'>健康检查</h4>
                <Switch
                  checked={proxyProviderForm.health_check_enabled}
                  onCheckedChange={(checked) =>
                    setProxyProviderForm((prev) => ({
                      ...prev,
                      health_check_enabled: checked,
                    }))
                  }
                />
              </div>
              {proxyProviderForm.health_check_enabled && (
                <div className='grid grid-cols-1 gap-4 sm:grid-cols-2'>
                  <div className='space-y-2 sm:col-span-2'>
                    <Label htmlFor='pp-hc-url'>检查URL</Label>
                    <Input
                      id='pp-hc-url'
                      value={proxyProviderForm.health_check_url}
                      onChange={(e) =>
                        setProxyProviderForm((prev) => ({
                          ...prev,
                          health_check_url: e.target.value,
                        }))
                      }
                    />
                  </div>
                  <div className='space-y-2'>
                    <Label htmlFor='pp-hc-interval'>检查间隔(秒)</Label>
                    <Input
                      id='pp-hc-interval'
                      type='number'
                      value={proxyProviderForm.health_check_interval}
                      onChange={(e) =>
                        setProxyProviderForm((prev) => ({
                          ...prev,
                          health_check_interval:
                            parseInt(e.target.value) || 300,
                        }))
                      }
                    />
                  </div>
                  <div className='space-y-2'>
                    <Label htmlFor='pp-hc-timeout'>超时(ms)</Label>
                    <Input
                      id='pp-hc-timeout'
                      type='number'
                      value={proxyProviderForm.health_check_timeout}
                      onChange={(e) =>
                        setProxyProviderForm((prev) => ({
                          ...prev,
                          health_check_timeout:
                            parseInt(e.target.value) || 5000,
                        }))
                      }
                    />
                  </div>
                  <div className='space-y-2'>
                    <Label htmlFor='pp-hc-status'>期望状态码</Label>
                    <Input
                      id='pp-hc-status'
                      type='number'
                      value={proxyProviderForm.health_check_expected_status}
                      onChange={(e) =>
                        setProxyProviderForm((prev) => ({
                          ...prev,
                          health_check_expected_status:
                            parseInt(e.target.value) || 204,
                        }))
                      }
                    />
                  </div>
                  <div className='flex items-center space-x-2'>
                    <Checkbox
                      id='pp-hc-lazy'
                      checked={proxyProviderForm.health_check_lazy}
                      onCheckedChange={(checked) =>
                        setProxyProviderForm((prev) => ({
                          ...prev,
                          health_check_lazy: !!checked,
                        }))
                      }
                    />
                    <Label htmlFor='pp-hc-lazy' className='text-sm'>
                      懒惰模式
                    </Label>
                  </div>
                </div>
              )}
            </div>

            {/* 高级配置处理方式 */}
            <div className='space-y-3'>
              <h4 className='text-sm font-medium'>高级配置处理方式</h4>
              <div className='grid grid-cols-1 gap-2 sm:grid-cols-2'>
                <Button
                  type='button'
                  variant={
                    proxyProviderForm.process_mode === 'client'
                      ? 'default'
                      : 'outline'
                  }
                  className='flex h-auto flex-col items-start px-4 py-3 text-left'
                  onClick={() =>
                    setProxyProviderForm((prev) => ({
                      ...prev,
                      process_mode: 'client',
                    }))
                  }
                >
                  <span className='font-medium'>由客户端处理</span>
                  <span className='text-xs font-normal opacity-70'>
                    高级配置输出到订阅配置中
                  </span>
                </Button>
                <Button
                  type='button'
                  variant={
                    proxyProviderForm.process_mode === 'mmw'
                      ? 'default'
                      : 'outline'
                  }
                  className='flex h-auto flex-col items-start px-4 py-3 text-left'
                  onClick={() =>
                    setProxyProviderForm((prev) => ({
                      ...prev,
                      process_mode: 'mmw',
                    }))
                  }
                >
                  <span className='font-medium'>由SmartRealm 处理</span>
                  <span className='text-xs font-normal opacity-70'>
                    URL 指向SmartRealm接口
                  </span>
                </Button>
              </div>
            </div>

            {/* 高级配置 */}
            <div className='space-y-4'>
              <h4 className='text-sm font-medium'>
                高级配置{' '}
                {proxyProviderForm.process_mode === 'client'
                  ? '(输出到配置)'
                  : '(由SmartRealm 处理)'}
              </h4>
              <div className='grid grid-cols-1 gap-4 sm:grid-cols-2'>
                <div className='space-y-2'>
                  <Label htmlFor='pp-filter'>节点过滤(正则)</Label>
                  <Input
                    id='pp-filter'
                    value={proxyProviderForm.filter}
                    onChange={(e) =>
                      setProxyProviderForm((prev) => ({
                        ...prev,
                        filter: e.target.value,
                      }))
                    }
                    placeholder='例如: 香港|日本'
                  />
                  <p className='text-muted-foreground text-xs'>
                    保留匹配的节点
                  </p>
                </div>
                <div className='space-y-2'>
                  <Label htmlFor='pp-exclude-filter'>节点排除(正则)</Label>
                  <Input
                    id='pp-exclude-filter'
                    value={proxyProviderForm.exclude_filter}
                    onChange={(e) =>
                      setProxyProviderForm((prev) => ({
                        ...prev,
                        exclude_filter: e.target.value,
                      }))
                    }
                    placeholder='例如: 过期|剩余'
                  />
                  <p className='text-muted-foreground text-xs'>
                    排除匹配的节点
                  </p>
                </div>
              </div>
              <div className='space-y-2'>
                <Label>排除协议类型</Label>
                <div className='flex flex-wrap gap-1.5'>
                  {PROXY_TYPES.map((type) => {
                    const isSelected =
                      proxyProviderForm.exclude_type.includes(type)
                    return (
                      <Button
                        key={type}
                        type='button'
                        variant={isSelected ? 'default' : 'outline'}
                        size='sm'
                        className='h-7 px-2.5 text-xs'
                        onClick={() => {
                          if (isSelected) {
                            setProxyProviderForm((prev) => ({
                              ...prev,
                              exclude_type: prev.exclude_type.filter(
                                (t) => t !== type
                              ),
                            }))
                          } else {
                            setProxyProviderForm((prev) => ({
                              ...prev,
                              exclude_type: [...prev.exclude_type, type],
                            }))
                          }
                        }}
                      >
                        {type}
                      </Button>
                    )
                  })}
                </div>
              </div>
              {/* 覆写配置 */}
              <div className='space-y-3'>
                <h4 className='text-sm font-medium'>覆写配置</h4>

                {/* 连接设置 */}
                <div className='space-y-2'>
                  <Label className='text-muted-foreground text-xs'>
                    连接设置
                  </Label>
                  <div className='grid grid-cols-1 gap-3 sm:grid-cols-2'>
                    <div className='flex items-center justify-between'>
                      <Label htmlFor='pp-override-tfo' className='text-xs'>
                        TCP Fast Open
                      </Label>
                      <Switch
                        id='pp-override-tfo'
                        checked={proxyProviderForm.override.tfo}
                        onCheckedChange={(checked) =>
                          setProxyProviderForm((prev) => ({
                            ...prev,
                            override: { ...prev.override, tfo: checked },
                          }))
                        }
                      />
                    </div>
                    <div className='flex items-center justify-between'>
                      <Label htmlFor='pp-override-mptcp' className='text-xs'>
                        Multipath TCP
                      </Label>
                      <Switch
                        id='pp-override-mptcp'
                        checked={proxyProviderForm.override.mptcp}
                        onCheckedChange={(checked) =>
                          setProxyProviderForm((prev) => ({
                            ...prev,
                            override: { ...prev.override, mptcp: checked },
                          }))
                        }
                      />
                    </div>
                    <div className='flex items-center justify-between'>
                      <Label htmlFor='pp-override-udp' className='text-xs'>
                        启用 UDP
                      </Label>
                      <Switch
                        id='pp-override-udp'
                        checked={proxyProviderForm.override.udp}
                        onCheckedChange={(checked) =>
                          setProxyProviderForm((prev) => ({
                            ...prev,
                            override: { ...prev.override, udp: checked },
                          }))
                        }
                      />
                    </div>
                    <div className='flex items-center justify-between'>
                      <Label htmlFor='pp-override-uot' className='text-xs'>
                        UDP over TCP
                      </Label>
                      <Switch
                        id='pp-override-uot'
                        checked={proxyProviderForm.override.udp_over_tcp}
                        onCheckedChange={(checked) =>
                          setProxyProviderForm((prev) => ({
                            ...prev,
                            override: {
                              ...prev.override,
                              udp_over_tcp: checked,
                            },
                          }))
                        }
                      />
                    </div>
                    <div className='flex items-center justify-between sm:col-span-2'>
                      <Label
                        htmlFor='pp-override-skip-cert'
                        className='text-xs'
                      >
                        跳过证书验证
                      </Label>
                      <Switch
                        id='pp-override-skip-cert'
                        checked={proxyProviderForm.override.skip_cert_verify}
                        onCheckedChange={(checked) =>
                          setProxyProviderForm((prev) => ({
                            ...prev,
                            override: {
                              ...prev.override,
                              skip_cert_verify: checked,
                            },
                          }))
                        }
                      />
                    </div>
                  </div>
                </div>

                {/* 代理设置 */}
                <div className='space-y-2'>
                  <Label
                    htmlFor='pp-override-dialer-proxy'
                    className='text-muted-foreground text-xs'
                  >
                    链式代理 (dialer-proxy)
                  </Label>
                  <Input
                    id='pp-override-dialer-proxy'
                    value={proxyProviderForm.override.dialer_proxy}
                    onChange={(e) =>
                      setProxyProviderForm((prev) => ({
                        ...prev,
                        override: {
                          ...prev.override,
                          dialer_proxy: e.target.value,
                        },
                      }))
                    }
                    placeholder='例如: 节点选择'
                    className='h-8 text-sm'
                  />
                </div>

                {/* 网络设置 */}
                <div className='space-y-2'>
                  <Label className='text-muted-foreground text-xs'>
                    网络设置
                  </Label>
                  <div className='grid grid-cols-1 gap-3 sm:grid-cols-2'>
                    <div className='space-y-1'>
                      <Label
                        htmlFor='pp-override-interface'
                        className='text-xs'
                      >
                        出站接口
                      </Label>
                      <Input
                        id='pp-override-interface'
                        value={proxyProviderForm.override.interface_name}
                        onChange={(e) =>
                          setProxyProviderForm((prev) => ({
                            ...prev,
                            override: {
                              ...prev.override,
                              interface_name: e.target.value,
                            },
                          }))
                        }
                        placeholder='例如: eth0'
                        className='h-8 text-sm'
                      />
                    </div>
                    <div className='space-y-1'>
                      <Label
                        htmlFor='pp-override-routing-mark'
                        className='text-xs'
                      >
                        路由标记
                      </Label>
                      <Input
                        id='pp-override-routing-mark'
                        value={proxyProviderForm.override.routing_mark}
                        onChange={(e) =>
                          setProxyProviderForm((prev) => ({
                            ...prev,
                            override: {
                              ...prev.override,
                              routing_mark: e.target.value,
                            },
                          }))
                        }
                        placeholder='例如: 255'
                        className='h-8 text-sm'
                      />
                    </div>
                  </div>
                  <div className='space-y-1'>
                    <Label htmlFor='pp-override-ip-version' className='text-xs'>
                      IP 版本
                    </Label>
                    <Select
                      value={proxyProviderForm.override.ip_version}
                      onValueChange={(value) =>
                        setProxyProviderForm((prev) => ({
                          ...prev,
                          override: {
                            ...prev.override,
                            ip_version: value as OverrideForm['ip_version'],
                          },
                        }))
                      }
                    >
                      <SelectTrigger
                        id='pp-override-ip-version'
                        className='h-8 text-sm'
                      >
                        <SelectValue placeholder='选择 IP 版本' />
                      </SelectTrigger>
                      <SelectContent>
                        {IP_VERSION_OPTIONS.map((opt) => (
                          <SelectItem
                            key={opt.value}
                            value={opt.value || '_default'}
                          >
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                {/* 节点名称修改 */}
                <div className='space-y-2'>
                  <Label className='text-muted-foreground text-xs'>
                    节点名称修改
                  </Label>
                  <div className='grid grid-cols-1 gap-3 sm:grid-cols-2'>
                    <div className='space-y-1'>
                      <Label htmlFor='pp-override-prefix' className='text-xs'>
                        名称前缀
                      </Label>
                      <Input
                        id='pp-override-prefix'
                        value={proxyProviderForm.override.additional_prefix}
                        onChange={(e) =>
                          setProxyProviderForm((prev) => ({
                            ...prev,
                            override: {
                              ...prev.override,
                              additional_prefix: e.target.value,
                            },
                          }))
                        }
                        placeholder='例如: [机场A]'
                        className='h-8 text-sm'
                      />
                    </div>
                    <div className='space-y-1'>
                      <Label htmlFor='pp-override-suffix' className='text-xs'>
                        名称后缀
                      </Label>
                      <Input
                        id='pp-override-suffix'
                        value={proxyProviderForm.override.additional_suffix}
                        onChange={(e) =>
                          setProxyProviderForm((prev) => ({
                            ...prev,
                            override: {
                              ...prev.override,
                              additional_suffix: e.target.value,
                            },
                          }))
                        }
                        placeholder='例如: -Premium'
                        className='h-8 text-sm'
                      />
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {/* 生成的配置预览 */}
            <div className='space-y-2'>
              <div className='flex items-center justify-between'>
                <h4 className='text-sm font-medium'>生成的配置预览</h4>
                <Button
                  variant='outline'
                  size='sm'
                  onClick={() => {
                    const preview = generateProxyProviderYAML()
                    navigator.clipboard.writeText(preview)
                    toast.success('配置已复制到剪贴板')
                  }}
                >
                  <Copy className='mr-1 h-4 w-4' />
                  复制
                </Button>
              </div>
              <pre className='bg-muted overflow-x-auto rounded-md p-3 text-xs whitespace-pre-wrap'>
                {generateProxyProviderYAML()}
              </pre>
            </div>
          </div>
        </div>
        <DialogFooter>
          <Button
            variant='outline'
            onClick={() => setProxyProviderDialogOpen(false)}
          >
            取消
          </Button>
          <Button
            onClick={() => {
              // 构建 header JSON
              const headerObj: Record<string, string[]> = {}
              if (proxyProviderForm.header_user_agent) {
                headerObj['User-Agent'] = proxyProviderForm.header_user_agent
                  .split(',')
                  .map((s) => s.trim())
              }
              if (proxyProviderForm.header_authorization) {
                headerObj['Authorization'] = [
                  proxyProviderForm.header_authorization,
                ]
              }

              const payload = {
                name: proxyProviderForm.name,
                type: proxyProviderForm.type,
                interval: proxyProviderForm.interval,
                proxy: proxyProviderForm.proxy,
                size_limit: proxyProviderForm.size_limit,
                header:
                  Object.keys(headerObj).length > 0
                    ? JSON.stringify(headerObj)
                    : '',
                health_check_enabled: proxyProviderForm.health_check_enabled,
                health_check_url: proxyProviderForm.health_check_url,
                health_check_interval: proxyProviderForm.health_check_interval,
                health_check_timeout: proxyProviderForm.health_check_timeout,
                health_check_lazy: proxyProviderForm.health_check_lazy,
                health_check_expected_status:
                  proxyProviderForm.health_check_expected_status,
                filter: proxyProviderForm.filter,
                exclude_filter: proxyProviderForm.exclude_filter,
                exclude_type: proxyProviderForm.exclude_type.join(','),
                override: overrideFormToJSON(proxyProviderForm.override),
                process_mode: proxyProviderForm.process_mode,
              }

              if (editingProxyProvider) {
                // 编辑模式
                updateProxyProviderMutation.mutate({
                  id: editingProxyProvider.id,
                  external_subscription_id:
                    editingProxyProvider.external_subscription_id,
                  ...payload,
                })
              } else {
                // 创建模式
                if (!selectedExternalSub) {
                  toast.error('请选择外部订阅')
                  return
                }
                createProxyProviderMutation.mutate({
                  external_subscription_id: selectedExternalSub.id,
                  ...payload,
                })
              }
            }}
            disabled={
              !proxyProviderForm.name ||
              (!editingProxyProvider && !selectedExternalSub) ||
              createProxyProviderMutation.isPending ||
              updateProxyProviderMutation.isPending
            }
          >
            {editingProxyProvider ? '更新配置' : '保存配置'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
