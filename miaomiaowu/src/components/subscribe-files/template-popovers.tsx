import { ChevronDown, Check } from 'lucide-react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import {
  Popover,
  PopoverTrigger,
  PopoverContent,
} from '@/components/ui/popover'
import { type SubscribeFile } from '@/components/subscribe-files/model'
import { type FilesPage } from '@/components/subscribe-files/use-files-page'

/** 绑定 V3 模板 */
export function TemplatePopover({
  page,
  selectedTemplate,
  file,
}: {
  page: FilesPage
  selectedTemplate: { name: string } | undefined
  file: SubscribeFile
}) {
  const { updateMetadataMutation, v3Templates } = page
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant='outline'
          size='sm'
          className='h-8 w-[140px] justify-between text-xs'
          disabled={updateMetadataMutation.isPending}
        >
          <span className='truncate'>
            {selectedTemplate ? selectedTemplate.name : '选择模板'}
          </span>
          <ChevronDown className='h-3 w-3 shrink-0 opacity-50' />
        </Button>
      </PopoverTrigger>
      <PopoverContent className='w-[200px] p-1' align='start'>
        <div className='flex flex-col'>
          <Button
            variant='ghost'
            size='sm'
            className={cn(
              'h-8 justify-start text-xs',
              !file.template_filename && 'bg-accent'
            )}
            onClick={() => {
              updateMetadataMutation.mutate(
                {
                  id: file.id,
                  data: {
                    name: file.name,
                    description: file.description,
                    auto_sync_custom_rules: file.auto_sync_custom_rules,
                    template_filename: '',
                  },
                },
                {
                  onSuccess: () => {
                    toast.success('已解除模板绑定')
                  },
                }
              )
            }}
          >
            {!file.template_filename && <Check className='mr-2 h-3 w-3' />}
            <span className={!file.template_filename ? '' : 'ml-5'}>无</span>
          </Button>
          {v3Templates.map((template) => (
            <Button
              key={template.filename}
              variant='ghost'
              size='sm'
              className={cn(
                'h-8 justify-start text-xs',
                file.template_filename === template.filename && 'bg-accent'
              )}
              onClick={() => {
                updateMetadataMutation.mutate(
                  {
                    id: file.id,
                    data: {
                      name: file.name,
                      description: file.description,
                      auto_sync_custom_rules: file.auto_sync_custom_rules,
                      template_filename: template.filename,
                    },
                  },
                  {
                    onSuccess: () => {
                      toast.success(`已绑定模板: ${template.name}`)
                    },
                  }
                )
              }}
            >
              {file.template_filename === template.filename && (
                <Check className='mr-2 h-3 w-3' />
              )}
              <span
                className={
                  file.template_filename === template.filename ? '' : 'ml-5'
                }
              >
                {template.name}
              </span>
            </Button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  )
}

/** 选择节点标签 */
export function TagsPopover({
  page,
  selectedTags,
  file,
}: {
  page: FilesPage
  selectedTags: string[]
  file: SubscribeFile
}) {
  const { updateMetadataMutation, allNodeTags } = page
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant='outline'
          size='sm'
          className='h-8 w-[120px] justify-between text-xs'
          disabled={updateMetadataMutation.isPending}
        >
          <span className='truncate'>
            {selectedTags.length === 1
              ? selectedTags[0]
              : selectedTags.length > 1
                ? `${selectedTags.length} 个标签`
                : '全部节点'}
          </span>
          <ChevronDown className='h-3 w-3 shrink-0 opacity-50' />
        </Button>
      </PopoverTrigger>
      <PopoverContent className='w-[200px] p-1' align='start'>
        <div className='flex max-h-[300px] flex-col overflow-y-auto'>
          <Button
            variant='ghost'
            size='sm'
            className={cn(
              'h-8 justify-start text-xs',
              selectedTags.length === 0 && 'bg-accent'
            )}
            onClick={() => {
              updateMetadataMutation.mutate(
                {
                  id: file.id,
                  data: {
                    name: file.name,
                    description: file.description,
                    auto_sync_custom_rules: file.auto_sync_custom_rules,
                    template_filename: file.template_filename,
                    selected_tags: [],
                  },
                },
                {
                  onSuccess: () => {
                    toast.success('已设置为使用全部节点')
                  },
                }
              )
            }}
          >
            {selectedTags.length === 0 && <Check className='mr-2 h-3 w-3' />}
            <span className={selectedTags.length === 0 ? '' : 'ml-5'}>
              全部节点
            </span>
          </Button>
          {allNodeTags.map((tag) => {
            const isSelected = selectedTags.includes(tag)
            return (
              <Button
                key={tag}
                variant='ghost'
                size='sm'
                className={cn(
                  'h-8 justify-start text-xs',
                  isSelected && 'bg-accent'
                )}
                onClick={() => {
                  const newTags = isSelected
                    ? selectedTags.filter((t) => t !== tag)
                    : [...selectedTags, tag]
                  updateMetadataMutation.mutate(
                    {
                      id: file.id,
                      data: {
                        name: file.name,
                        description: file.description,
                        auto_sync_custom_rules: file.auto_sync_custom_rules,
                        template_filename: file.template_filename,
                        selected_tags: newTags,
                      },
                    },
                    {
                      onSuccess: () => {
                        toast.success(
                          isSelected
                            ? `已移除标签: ${tag}`
                            : `已添加标签: ${tag}`
                        )
                      },
                    }
                  )
                }}
              >
                {isSelected && <Check className='mr-2 h-3 w-3' />}
                <span className={isSelected ? '' : 'ml-5'}>{tag}</span>
              </Button>
            )
          })}
        </div>
      </PopoverContent>
    </Popover>
  )
}
