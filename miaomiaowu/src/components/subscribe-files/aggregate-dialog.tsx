import { ALL_TEMPLATE_PRESETS } from '@/lib/template-presets'
import { Button } from '@/components/ui/button'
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
  SelectGroup,
  SelectLabel,
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { type FilesPage } from '@/components/subscribe-files/use-files-page'

/** 创建聚合订阅 */
export function AggregateDialog({ page }: { page: FilesPage }) {
  const {
    aggregateDialogOpen,
    setAggregateDialogOpen,
    setAggregateForm,
    aggregateForm,
    externalSubs,
    allNodeTags,
    v3Templates,
    v2UserTemplates,
    handleCreateAggregate,
    createAggregateMutation,
    isConvertingV2Template,
  } = page
  return (
    <Dialog
      open={aggregateDialogOpen}
      onOpenChange={(open) => {
        setAggregateDialogOpen(open)
        if (!open) {
          setAggregateForm({
            name: '',
            description: '',
            filename: '',
            selected_tags: [],
            template_filename: '',
          })
        }
      }}
    >
      <DialogContent className='flex max-h-[90vh] flex-col sm:max-w-lg'>
        <DialogHeader>
          <DialogTitle>聚合订阅</DialogTitle>
          <DialogDescription>
            选择多个外部订阅（按标签），生成一个会随源订阅节点自动更新的新订阅。
            源订阅节点从 100 变为 20 时，聚合订阅也会同步变为 20。
          </DialogDescription>
        </DialogHeader>
        <div className='min-h-0 flex-1 space-y-4 overflow-y-auto py-2'>
          <div className='space-y-2'>
            <Label htmlFor='aggregate-name'>订阅名称 *</Label>
            <Input
              id='aggregate-name'
              value={aggregateForm.name}
              onChange={(e) =>
                setAggregateForm({ ...aggregateForm, name: e.target.value })
              }
              placeholder='例如：聚合机场'
            />
          </div>
          <div className='space-y-2'>
            <Label htmlFor='aggregate-desc'>说明（可选）</Label>
            <Textarea
              id='aggregate-desc'
              value={aggregateForm.description}
              onChange={(e) =>
                setAggregateForm({
                  ...aggregateForm,
                  description: e.target.value,
                })
              }
              placeholder='留空将自动生成说明'
              rows={2}
            />
          </div>
          <div className='space-y-2'>
            <Label htmlFor='aggregate-filename'>文件名（可选）</Label>
            <Input
              id='aggregate-filename'
              value={aggregateForm.filename}
              onChange={(e) =>
                setAggregateForm({ ...aggregateForm, filename: e.target.value })
              }
              placeholder='留空则使用订阅名称'
            />
          </div>
          <div className='space-y-2'>
            <Label>源订阅 / 标签 *</Label>
            <p className='text-muted-foreground text-xs'>
              外部订阅同步后会以订阅名作为节点标签。也可选择其它节点标签。
            </p>
            <div className='flex max-h-[220px] flex-wrap gap-2 overflow-y-auto rounded-md border p-3'>
              {(() => {
                const externalNames = externalSubs
                  .map((s: any) => s.name)
                  .filter(Boolean)
                const tagSet = new Set<string>([
                  ...externalNames,
                  ...allNodeTags,
                ])
                const options = Array.from(tagSet).sort((a, b) =>
                  a.localeCompare(b, 'zh-CN')
                )
                if (options.length === 0) {
                  return (
                    <span className='text-muted-foreground text-sm'>
                      暂无可用标签，请先导入外部订阅或为节点打标签
                    </span>
                  )
                }
                return options.map((tag) => {
                  const selected = aggregateForm.selected_tags.includes(tag)
                  return (
                    <Button
                      key={tag}
                      type='button'
                      size='sm'
                      variant={selected ? 'default' : 'outline'}
                      onClick={() => {
                        const next = selected
                          ? aggregateForm.selected_tags.filter((t) => t !== tag)
                          : [...aggregateForm.selected_tags, tag]
                        setAggregateForm({
                          ...aggregateForm,
                          selected_tags: next,
                        })
                      }}
                    >
                      {tag}
                    </Button>
                  )
                })
              })()}
            </div>
            {aggregateForm.selected_tags.length > 0 && (
              <p className='text-muted-foreground text-xs'>
                已选 {aggregateForm.selected_tags.length} 个：
                {aggregateForm.selected_tags.join('、')}
              </p>
            )}
          </div>
          <div className='space-y-2'>
            <Label>绑定模板（可选）</Label>
            <Select
              value={aggregateForm.template_filename || '__none__'}
              onValueChange={(v) =>
                setAggregateForm({
                  ...aggregateForm,
                  template_filename: v === '__none__' ? '' : v,
                })
              }
            >
              <SelectTrigger>
                <SelectValue placeholder='不绑定模板' />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value='__none__'>
                  不绑定模板（精简配置，实时节点）
                </SelectItem>
                {v3Templates.length > 0 && (
                  <SelectGroup>
                    <SelectLabel>V3 模板</SelectLabel>
                    {v3Templates.map((template: any) => (
                      <SelectItem
                        key={template.filename}
                        value={template.filename}
                      >
                        {template.name}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                )}
                {v2UserTemplates.length > 0 && (
                  <SelectGroup>
                    <SelectLabel>我的 V2 模板（转换为 V3 后绑定）</SelectLabel>
                    {v2UserTemplates.map((template) => (
                      <SelectItem
                        key={`v2-user-${template.id}`}
                        value={`user:${template.id}`}
                      >
                        {template.name}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                )}
                <SelectGroup>
                  <SelectLabel>V2 预设模板（转换为 V3 后绑定）</SelectLabel>
                  {ALL_TEMPLATE_PRESETS.map((preset) => (
                    <SelectItem
                      key={`v2-preset-${preset.name}`}
                      value={`preset:${preset.name}`}
                    >
                      {preset.label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
            <p className='text-muted-foreground text-xs'>
              绑定模板后，获取订阅时会按模板 +
              所选标签动态生成；不绑定则输出精简 Clash 配置，节点同样实时更新。
              选择 V2 模板时会先转换为 V3 模板文件再绑定，之后可在 V3
              模板页继续编辑。
            </p>
          </div>
        </div>
        <DialogFooter className='shrink-0'>
          <Button
            variant='outline'
            onClick={() => setAggregateDialogOpen(false)}
          >
            取消
          </Button>
          <Button
            onClick={handleCreateAggregate}
            disabled={
              createAggregateMutation.isPending || isConvertingV2Template
            }
          >
            {isConvertingV2Template
              ? '转换模板中...'
              : createAggregateMutation.isPending
                ? '创建中...'
                : '创建聚合订阅'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
