import { ChevronDown, Check } from 'lucide-react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Popover,
  PopoverTrigger,
  PopoverContent,
} from '@/components/ui/popover'
import { type SubscribeFile } from '@/components/subscribe-files/model'
import { type FilesPage } from '@/components/subscribe-files/use-files-page'

/** 选择覆写规则和脚本(表格) */
export function OverridesPopover({
  page,
  isEnabled,
  totalSelected,
  totalAvailable,
  file,
  ruleIds,
  scriptIds,
}: {
  page: FilesPage
  isEnabled: boolean
  totalSelected: number
  totalAvailable: number
  file: SubscribeFile
  ruleIds: number[]
  scriptIds: number[]
}) {
  const { updateMetadataMutation, enabledCustomRules, enabledOverrideScripts } =
    page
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
            {!isEnabled
              ? '未启用'
              : totalSelected === 0
                ? `全部(${totalAvailable})`
                : `${totalSelected} 项`}
          </span>
          <ChevronDown className='h-3 w-3 shrink-0 opacity-50' />
        </Button>
      </PopoverTrigger>
      <PopoverContent className='w-[240px] p-1' align='start'>
        <div className='flex max-h-[400px] flex-col overflow-y-auto'>
          <Button
            variant='ghost'
            size='sm'
            className={cn(
              'h-8 justify-start text-xs',
              !isEnabled && 'bg-accent'
            )}
            onClick={() => {
              updateMetadataMutation.mutate(
                {
                  id: file.id,
                  data: {
                    name: file.name,
                    description: file.description,
                    auto_sync_custom_rules: false,
                    selected_custom_rule_ids: [],
                    selected_override_script_ids: [],
                  },
                },
                { onSuccess: () => toast.success('已关闭覆写') }
              )
            }}
          >
            {!isEnabled && <Check className='mr-2 h-3 w-3' />}
            <span className={!isEnabled ? '' : 'ml-5'}>不启用</span>
          </Button>
          <Button
            variant='ghost'
            size='sm'
            className={cn(
              'h-8 justify-start text-xs',
              isEnabled && totalSelected === 0 && 'bg-accent'
            )}
            onClick={() => {
              updateMetadataMutation.mutate(
                {
                  id: file.id,
                  data: {
                    name: file.name,
                    description: file.description,
                    auto_sync_custom_rules: true,
                    selected_custom_rule_ids: [],
                    selected_override_script_ids: [],
                  },
                },
                { onSuccess: () => toast.success('已启用全部覆写') }
              )
            }}
          >
            {isEnabled && totalSelected === 0 && (
              <Check className='mr-2 h-3 w-3' />
            )}
            <span className={isEnabled && totalSelected === 0 ? '' : 'ml-5'}>
              全部启用
            </span>
          </Button>
          {enabledCustomRules.length > 0 && (
            <>
              <div className='text-muted-foreground mt-1 border-t px-2 py-1.5 pt-1.5 text-xs font-medium'>
                自定义规则
              </div>
              {enabledCustomRules.map((rule) => {
                const isSelected =
                  isEnabled &&
                  (totalSelected === 0 || ruleIds.includes(rule.id))
                return (
                  <Button
                    key={`rule-${rule.id}`}
                    variant='ghost'
                    size='sm'
                    className={cn(
                      'h-8 justify-start text-xs',
                      isSelected && 'bg-accent'
                    )}
                    onClick={() => {
                      let newRuleIds: number[]
                      let newScriptIds: number[]
                      if (!isEnabled) {
                        newRuleIds = [rule.id]
                        newScriptIds = []
                      } else if (totalSelected === 0) {
                        newRuleIds = enabledCustomRules
                          .filter((r) => r.id !== rule.id)
                          .map((r) => r.id)
                        newScriptIds = enabledOverrideScripts.map((s) => s.id)
                      } else {
                        newRuleIds = ruleIds.includes(rule.id)
                          ? ruleIds.filter((id) => id !== rule.id)
                          : [...ruleIds, rule.id]
                        newScriptIds = scriptIds
                      }
                      if (
                        newRuleIds.length === enabledCustomRules.length &&
                        newScriptIds.length === enabledOverrideScripts.length
                      ) {
                        newRuleIds = []
                        newScriptIds = []
                      }
                      const allEmpty =
                        newRuleIds.length === 0 && newScriptIds.length === 0
                      updateMetadataMutation.mutate({
                        id: file.id,
                        data: {
                          name: file.name,
                          description: file.description,
                          auto_sync_custom_rules: !allEmpty,
                          selected_custom_rule_ids: newRuleIds,
                          selected_override_script_ids: newScriptIds,
                        },
                      })
                    }}
                  >
                    {isSelected && <Check className='mr-2 h-3 w-3' />}
                    <span className={isSelected ? '' : 'ml-5'}>
                      {rule.name}
                    </span>
                    <Badge
                      variant='outline'
                      className='ml-auto px-1 py-0 text-[10px]'
                    >
                      {rule.type}
                    </Badge>
                  </Button>
                )
              })}
            </>
          )}
          {enabledOverrideScripts.length > 0 && (
            <>
              <div className='text-muted-foreground mt-1 border-t px-2 py-1.5 pt-1.5 text-xs font-medium'>
                覆写脚本
              </div>
              {enabledOverrideScripts.map((script) => {
                const isSelected =
                  isEnabled &&
                  (totalSelected === 0 || scriptIds.includes(script.id))
                return (
                  <Button
                    key={`script-${script.id}`}
                    variant='ghost'
                    size='sm'
                    className={cn(
                      'h-8 justify-start text-xs',
                      isSelected && 'bg-accent'
                    )}
                    onClick={() => {
                      let newScriptIds: number[]
                      let newRuleIds: number[]
                      if (!isEnabled) {
                        newScriptIds = [script.id]
                        newRuleIds = []
                      } else if (totalSelected === 0) {
                        newScriptIds = enabledOverrideScripts
                          .filter((s) => s.id !== script.id)
                          .map((s) => s.id)
                        newRuleIds = enabledCustomRules.map((r) => r.id)
                      } else {
                        newScriptIds = scriptIds.includes(script.id)
                          ? scriptIds.filter((id) => id !== script.id)
                          : [...scriptIds, script.id]
                        newRuleIds = ruleIds
                      }
                      if (
                        newRuleIds.length === enabledCustomRules.length &&
                        newScriptIds.length === enabledOverrideScripts.length
                      ) {
                        newRuleIds = []
                        newScriptIds = []
                      }
                      const allEmpty =
                        newRuleIds.length === 0 && newScriptIds.length === 0
                      updateMetadataMutation.mutate({
                        id: file.id,
                        data: {
                          name: file.name,
                          description: file.description,
                          auto_sync_custom_rules: !allEmpty,
                          selected_custom_rule_ids: newRuleIds,
                          selected_override_script_ids: newScriptIds,
                        },
                      })
                    }}
                  >
                    {isSelected && <Check className='mr-2 h-3 w-3' />}
                    <span className={isSelected ? '' : 'ml-5'}>
                      {script.name}
                    </span>
                    <Badge
                      variant='outline'
                      className='ml-auto px-1 py-0 text-[10px]'
                    >
                      {script.hook === 'post_fetch' ? '获取后' : '保存前'}
                    </Badge>
                  </Button>
                )
              })}
            </>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}

/** 选择覆写规则和脚本(手机卡片) */
export function MobileOverridesPopover({
  page,
  isEnabled,
  totalSelected,
  totalAvailable,
  file,
  ruleIds,
  scriptIds,
}: {
  page: FilesPage
  isEnabled: boolean
  totalSelected: number
  totalAvailable: number
  file: SubscribeFile
  ruleIds: number[]
  scriptIds: number[]
}) {
  const { updateMetadataMutation, enabledCustomRules, enabledOverrideScripts } =
    page
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant='outline'
          size='sm'
          className='h-8 w-[120px] justify-between text-xs'
        >
          <span className='truncate'>
            {!isEnabled
              ? '未启用'
              : totalSelected === 0
                ? `全部(${totalAvailable})`
                : `${totalSelected} 项`}
          </span>
          <ChevronDown className='h-3 w-3 shrink-0 opacity-50' />
        </Button>
      </PopoverTrigger>
      <PopoverContent className='w-[240px] p-1' align='start'>
        <div className='flex max-h-[400px] flex-col overflow-y-auto'>
          <Button
            variant='ghost'
            size='sm'
            className={cn(
              'h-8 justify-start text-xs',
              !isEnabled && 'bg-accent'
            )}
            onClick={() => {
              updateMetadataMutation.mutate(
                {
                  id: file.id,
                  data: {
                    name: file.name,
                    description: file.description,
                    auto_sync_custom_rules: false,
                    selected_custom_rule_ids: [],
                    selected_override_script_ids: [],
                  },
                },
                { onSuccess: () => toast.success('已关闭覆写') }
              )
            }}
          >
            {!isEnabled && <Check className='mr-2 h-3 w-3' />}
            <span className={!isEnabled ? '' : 'ml-5'}>不启用</span>
          </Button>
          <Button
            variant='ghost'
            size='sm'
            className={cn(
              'h-8 justify-start text-xs',
              isEnabled && totalSelected === 0 && 'bg-accent'
            )}
            onClick={() => {
              updateMetadataMutation.mutate(
                {
                  id: file.id,
                  data: {
                    name: file.name,
                    description: file.description,
                    auto_sync_custom_rules: true,
                    selected_custom_rule_ids: [],
                    selected_override_script_ids: [],
                  },
                },
                { onSuccess: () => toast.success('已启用全部覆写') }
              )
            }}
          >
            {isEnabled && totalSelected === 0 && (
              <Check className='mr-2 h-3 w-3' />
            )}
            <span className={isEnabled && totalSelected === 0 ? '' : 'ml-5'}>
              全部启用
            </span>
          </Button>
          {enabledCustomRules.length > 0 && (
            <>
              <div className='text-muted-foreground mt-1 border-t px-2 py-1.5 pt-1.5 text-xs font-medium'>
                自定义规则
              </div>
              {enabledCustomRules.map((rule) => {
                const isSelected =
                  isEnabled &&
                  (totalSelected === 0 || ruleIds.includes(rule.id))
                return (
                  <Button
                    key={`rule-${rule.id}`}
                    variant='ghost'
                    size='sm'
                    className={cn(
                      'h-8 justify-start text-xs',
                      isSelected && 'bg-accent'
                    )}
                    onClick={() => {
                      if (!isEnabled) return
                      let newRuleIds: number[]
                      let newScriptIds: number[]
                      if (totalSelected === 0) {
                        newRuleIds = enabledCustomRules
                          .filter((r) => r.id !== rule.id)
                          .map((r) => r.id)
                        newScriptIds = enabledOverrideScripts.map((s) => s.id)
                      } else {
                        newRuleIds = ruleIds.includes(rule.id)
                          ? ruleIds.filter((id) => id !== rule.id)
                          : [...ruleIds, rule.id]
                        newScriptIds = scriptIds
                      }
                      if (
                        newRuleIds.length === enabledCustomRules.length &&
                        newScriptIds.length === enabledOverrideScripts.length
                      ) {
                        newRuleIds = []
                        newScriptIds = []
                      }
                      const allEmpty =
                        newRuleIds.length === 0 &&
                        newScriptIds.length === 0 &&
                        totalSelected > 0
                      updateMetadataMutation.mutate({
                        id: file.id,
                        data: {
                          name: file.name,
                          description: file.description,
                          auto_sync_custom_rules: !allEmpty,
                          selected_custom_rule_ids: newRuleIds,
                          selected_override_script_ids: newScriptIds,
                        },
                      })
                    }}
                  >
                    {isSelected && <Check className='mr-2 h-3 w-3' />}
                    <span className={isSelected ? '' : 'ml-5'}>
                      {rule.name}
                    </span>
                    <Badge
                      variant='outline'
                      className='ml-auto px-1 py-0 text-[10px]'
                    >
                      {rule.type}
                    </Badge>
                  </Button>
                )
              })}
            </>
          )}
          {enabledOverrideScripts.length > 0 && (
            <>
              <div className='text-muted-foreground mt-1 border-t px-2 py-1.5 pt-1.5 text-xs font-medium'>
                覆写脚本
              </div>
              {enabledOverrideScripts.map((script) => {
                const isSelected =
                  isEnabled &&
                  (totalSelected === 0 || scriptIds.includes(script.id))
                return (
                  <Button
                    key={`script-${script.id}`}
                    variant='ghost'
                    size='sm'
                    className={cn(
                      'h-8 justify-start text-xs',
                      isSelected && 'bg-accent'
                    )}
                    onClick={() => {
                      if (!isEnabled) return
                      let newScriptIds: number[]
                      let newRuleIds: number[]
                      if (totalSelected === 0) {
                        newScriptIds = enabledOverrideScripts
                          .filter((s) => s.id !== script.id)
                          .map((s) => s.id)
                        newRuleIds = enabledCustomRules.map((r) => r.id)
                      } else {
                        newScriptIds = scriptIds.includes(script.id)
                          ? scriptIds.filter((id) => id !== script.id)
                          : [...scriptIds, script.id]
                        newRuleIds = ruleIds
                      }
                      if (
                        newRuleIds.length === enabledCustomRules.length &&
                        newScriptIds.length === enabledOverrideScripts.length
                      ) {
                        newRuleIds = []
                        newScriptIds = []
                      }
                      const allEmpty =
                        newRuleIds.length === 0 &&
                        newScriptIds.length === 0 &&
                        totalSelected > 0
                      updateMetadataMutation.mutate({
                        id: file.id,
                        data: {
                          name: file.name,
                          description: file.description,
                          auto_sync_custom_rules: !allEmpty,
                          selected_custom_rule_ids: newRuleIds,
                          selected_override_script_ids: newScriptIds,
                        },
                      })
                    }}
                  >
                    {isSelected && <Check className='mr-2 h-3 w-3' />}
                    <span className={isSelected ? '' : 'ml-5'}>
                      {script.name}
                    </span>
                    <Badge
                      variant='outline'
                      className='ml-auto px-1 py-0 text-[10px]'
                    >
                      {script.hook === 'post_fetch' ? '获取后' : '保存前'}
                    </Badge>
                  </Button>
                )
              })}
            </>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
