import { format } from 'date-fns'
import { Calendar as CalendarIcon, ChevronDown, Check } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Calendar } from '@/components/ui/calendar'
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
  Popover,
  PopoverTrigger,
  PopoverContent,
} from '@/components/ui/popover'
import { Textarea } from '@/components/ui/textarea'
import { NodePickerByTag } from '@/components/subscribe-files/node-picker'
import { type FilesPage } from '@/components/subscribe-files/use-files-page'

/** 编辑订阅信息 */
export function MetadataDialog({ page }: { page: FilesPage }) {
  const {
    editMetadataDialogOpen,
    setEditMetadataDialogOpen,
    setEditingMetadata,
    setMetadataForm,
    metadataForm,
    v3Templates,
    pickerMode,
    setPickerMode,
    allNodesData,
    allNodeTags,
    probeServers,
    updateMetadataMutation,
    handleUpdateMetadata,
  } = page
  return (
    <Dialog
      open={editMetadataDialogOpen}
      onOpenChange={(open) => {
        setEditMetadataDialogOpen(open)
        if (!open) {
          setEditingMetadata(null)
          setMetadataForm({
            name: '',
            description: '',
            filename: '',
            template_filename: '',
            selected_tags: [],
            selected_node_ids: [],
            expire: undefined,
            traffic_limit: '',
            stats_server_ids: '',
          })
        }
      }}
    >
      <DialogContent className='flex max-h-[90vh] flex-col sm:max-w-lg'>
        <DialogHeader>
          <DialogTitle>编辑订阅信息</DialogTitle>
          <DialogDescription>修改订阅名称、说明和文件名</DialogDescription>
        </DialogHeader>
        <div className='min-h-0 flex-1 space-y-4 overflow-y-auto py-4'>
          <div className='space-y-2'>
            <Label htmlFor='metadata-name'>订阅名称 *</Label>
            <Input
              id='metadata-name'
              value={metadataForm.name}
              onChange={(e) =>
                setMetadataForm({ ...metadataForm, name: e.target.value })
              }
              placeholder='例如：机场A'
            />
          </div>
          <div className='space-y-2'>
            <Label htmlFor='metadata-description'>说明（可选）</Label>
            <Textarea
              id='metadata-description'
              value={metadataForm.description}
              onChange={(e) =>
                setMetadataForm({
                  ...metadataForm,
                  description: e.target.value,
                })
              }
              placeholder='订阅说明信息'
              rows={3}
            />
          </div>
          <div className='space-y-2'>
            <Label htmlFor='metadata-filename'>文件名 *</Label>
            <Input
              id='metadata-filename'
              value={metadataForm.filename}
              onChange={(e) =>
                setMetadataForm({ ...metadataForm, filename: e.target.value })
              }
              placeholder='例如：subscription.yaml'
            />
            <p className='text-muted-foreground text-xs'>
              修改文件名后需确保该文件在 subscribes 目录中存在
            </p>
          </div>
          <div className='space-y-2'>
            <Label>过期时间（可选）</Label>
            <Popover>
              <PopoverTrigger asChild>
                <Button
                  variant='outline'
                  className={cn(
                    'w-full justify-start text-left font-normal',
                    !metadataForm.expire && 'text-muted-foreground'
                  )}
                >
                  <CalendarIcon className='mr-2 h-4 w-4' />
                  {metadataForm.expire ? (
                    format(metadataForm.expire, 'PPP')
                  ) : (
                    <span>无过期时间</span>
                  )}
                </Button>
              </PopoverTrigger>
              <PopoverContent className='w-auto p-0' align='start'>
                <Calendar
                  mode='single'
                  selected={metadataForm.expire}
                  onSelect={(date) =>
                    setMetadataForm({ ...metadataForm, expire: date })
                  }
                  initialFocus
                />
              </PopoverContent>
            </Popover>
            <p className='text-muted-foreground text-xs'>
              设置订阅链接的过期时间，过期后链接将失效
            </p>
          </div>
          <div className='space-y-2'>
            <Label>绑定 V3 模板（可选）</Label>
            <Popover>
              <PopoverTrigger asChild>
                <Button variant='outline' className='w-full justify-between'>
                  <span className='truncate'>
                    {metadataForm.template_filename
                      ? v3Templates.find(
                          (t) => t.filename === metadataForm.template_filename
                        )?.name || metadataForm.template_filename
                      : '不绑定模板'}
                  </span>
                  <ChevronDown className='h-4 w-4 shrink-0 opacity-50' />
                </Button>
              </PopoverTrigger>
              <PopoverContent
                className='w-[--radix-popover-trigger-width] p-1'
                align='start'
              >
                <div className='flex max-h-[300px] flex-col overflow-y-auto'>
                  <Button
                    variant='ghost'
                    size='sm'
                    className={cn(
                      'h-9 justify-start',
                      !metadataForm.template_filename && 'bg-accent'
                    )}
                    onClick={() =>
                      setMetadataForm({
                        ...metadataForm,
                        template_filename: '',
                      })
                    }
                  >
                    {!metadataForm.template_filename && (
                      <Check className='mr-2 h-4 w-4' />
                    )}
                    <span
                      className={!metadataForm.template_filename ? '' : 'ml-6'}
                    >
                      不绑定模板
                    </span>
                  </Button>
                  {v3Templates.map((template) => (
                    <Button
                      key={template.filename}
                      variant='ghost'
                      size='sm'
                      className={cn(
                        'h-9 justify-start',
                        metadataForm.template_filename === template.filename &&
                          'bg-accent'
                      )}
                      onClick={() =>
                        setMetadataForm({
                          ...metadataForm,
                          template_filename: template.filename,
                        })
                      }
                    >
                      {metadataForm.template_filename === template.filename && (
                        <Check className='mr-2 h-4 w-4' />
                      )}
                      <span
                        className={
                          metadataForm.template_filename === template.filename
                            ? ''
                            : 'ml-6'
                        }
                      >
                        {template.name}
                      </span>
                    </Button>
                  ))}
                </div>
              </PopoverContent>
            </Popover>
            <p className='text-muted-foreground text-xs'>
              绑定模板后，获取订阅时将根据模板动态生成配置。绑定模板会自动禁用覆写开关。
            </p>
          </div>
          {/* 节点选择(绑定模板时显示):新模式 node mode(按 tag 分组列节点),老模式 tag mode(按标签筛) */}
          {metadataForm.template_filename && (
            <div className='space-y-2'>
              <div className='flex items-center justify-between gap-2'>
                <Label>节点筛选</Label>
                <div className='inline-flex rounded-md border text-xs'>
                  <button
                    type='button'
                    className={cn(
                      'rounded-l-md px-2 py-0.5',
                      pickerMode === 'node'
                        ? 'bg-accent text-foreground'
                        : 'text-muted-foreground'
                    )}
                    onClick={() => setPickerMode('node')}
                  >
                    节点选择
                  </button>
                  <button
                    type='button'
                    className={cn(
                      'rounded-r-md border-l px-2 py-0.5',
                      pickerMode === 'tag'
                        ? 'bg-accent text-foreground'
                        : 'text-muted-foreground'
                    )}
                    onClick={() => setPickerMode('tag')}
                  >
                    按标签筛选(兼容)
                  </button>
                </div>
              </div>
              {pickerMode === 'node' ? (
                <NodePickerByTag
                  allNodes={
                    (allNodesData?.nodes ?? []) as Array<{
                      id: number
                      node_name: string
                      tag?: string
                      protocol?: string
                    }>
                  }
                  selectedIds={metadataForm.selected_node_ids}
                  onChange={(ids) =>
                    setMetadataForm({ ...metadataForm, selected_node_ids: ids })
                  }
                />
              ) : (
                <Popover>
                  <PopoverTrigger asChild>
                    <Button
                      variant='outline'
                      className='w-full justify-between'
                    >
                      {metadataForm.selected_tags.length > 0
                        ? `已选择 ${metadataForm.selected_tags.length} 个标签`
                        : '使用全部节点'}
                      <ChevronDown className='h-4 w-4 shrink-0 opacity-50' />
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent className='w-[300px] p-1' align='start'>
                    <div className='flex max-h-[300px] flex-col overflow-y-auto'>
                      <Button
                        variant='ghost'
                        size='sm'
                        className={cn(
                          'h-9 justify-start',
                          metadataForm.selected_tags.length === 0 && 'bg-accent'
                        )}
                        onClick={() =>
                          setMetadataForm({
                            ...metadataForm,
                            selected_tags: [],
                          })
                        }
                      >
                        {metadataForm.selected_tags.length === 0 && (
                          <Check className='mr-2 h-4 w-4' />
                        )}
                        <span
                          className={
                            metadataForm.selected_tags.length === 0
                              ? ''
                              : 'ml-6'
                          }
                        >
                          全部节点
                        </span>
                      </Button>
                      {allNodeTags.map((tag) => {
                        const isSelected =
                          metadataForm.selected_tags.includes(tag)
                        return (
                          <Button
                            key={tag}
                            variant='ghost'
                            size='sm'
                            className={cn(
                              'h-9 justify-start',
                              isSelected && 'bg-accent'
                            )}
                            onClick={() => {
                              const newTags = isSelected
                                ? metadataForm.selected_tags.filter(
                                    (t) => t !== tag
                                  )
                                : [...metadataForm.selected_tags, tag]
                              setMetadataForm({
                                ...metadataForm,
                                selected_tags: newTags,
                              })
                            }}
                          >
                            {isSelected && <Check className='mr-2 h-4 w-4' />}
                            <span className={isSelected ? '' : 'ml-6'}>
                              {tag}
                            </span>
                          </Button>
                        )
                      })}
                    </div>
                  </PopoverContent>
                </Popover>
              )}
              <p className='text-muted-foreground text-xs'>
                {pickerMode === 'node'
                  ? '选中具体节点;同时顶层 proxies 会自动裁掉未被代理组引用的孤儿。不选 = 使用全部节点。'
                  : '兼容模式:按标签筛选节点。不选则使用全部节点(老订阅自动进此模式)。'}
              </p>
            </div>
          )}
          <div className='space-y-2'>
            <Label htmlFor='traffic-limit'>总流量上限（GB，可选）</Label>
            <Input
              id='traffic-limit'
              type='number'
              min='0'
              step='0.01'
              value={metadataForm.traffic_limit}
              onChange={(e) =>
                setMetadataForm({
                  ...metadataForm,
                  traffic_limit: e.target.value,
                })
              }
              placeholder='留空则使用探针服务器的总流量'
            />
            <p className='text-muted-foreground text-xs'>
              手动设置总流量上限，订阅信息中的总流量将使用此值。留空则跟随探针。
            </p>
          </div>
          <div className='space-y-2'>
            <Label>统计服务器（可选）</Label>
            {probeServers.length > 0 ? (
              <>
                <div className='flex flex-wrap gap-2'>
                  {probeServers.map((srv) => {
                    const selectedIds = metadataForm.stats_server_ids
                      ? metadataForm.stats_server_ids
                          .split(',')
                          .map((s) => s.trim())
                          .filter(Boolean)
                      : []
                    const isSelected = selectedIds.includes(srv.server_id)
                    return (
                      <Button
                        key={srv.server_id}
                        variant={isSelected ? 'default' : 'outline'}
                        size='sm'
                        onClick={() => {
                          const newIds = isSelected
                            ? selectedIds.filter((id) => id !== srv.server_id)
                            : [...selectedIds, srv.server_id]
                          setMetadataForm({
                            ...metadataForm,
                            stats_server_ids: newIds.join(','),
                          })
                        }}
                      >
                        {srv.name}
                      </Button>
                    )
                  })}
                </div>
                <p className='text-muted-foreground text-xs'>
                  选择后，订阅信息中的已用流量将只统计选中服务器的流量。不选择则使用全部服务器。
                </p>
              </>
            ) : (
              <p className='text-muted-foreground text-xs'>
                未配置探针服务器，请先在节点管理中配置探针。
              </p>
            )}
          </div>
        </div>
        <DialogFooter className='shrink-0'>
          <Button
            variant='outline'
            onClick={() => setEditMetadataDialogOpen(false)}
            disabled={updateMetadataMutation.isPending}
          >
            取消
          </Button>
          <Button
            onClick={handleUpdateMetadata}
            disabled={updateMetadataMutation.isPending}
          >
            {updateMetadataMutation.isPending ? '保存中...' : '保存'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
