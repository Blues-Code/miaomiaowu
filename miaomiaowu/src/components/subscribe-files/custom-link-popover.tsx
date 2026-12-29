import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Popover,
  PopoverTrigger,
  PopoverContent,
} from '@/components/ui/popover'
import {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
} from '@/components/ui/tooltip'
import { type SubscribeFile } from '@/components/subscribe-files/model'
import { type FilesPage } from '@/components/subscribe-files/use-files-page'

/** 自定义订阅短链接 */
export function CustomLinkPopover({
  page,
  file,
  code,
}: {
  page: FilesPage
  file: SubscribeFile
  code: string
}) {
  const {
    customLinkFileId,
    setCustomLinkFileId,
    setCustomLinkInput,
    setUserShortCodes,
    customLinkInput,
    updateMetadataMutation,
    subscriptionUsersQuery,
    userShortCodes,
    updateUserShortCodeMutation,
  } = page
  return (
    <Popover
      open={customLinkFileId === file.id}
      onOpenChange={(open) => {
        if (open) {
          setCustomLinkFileId(file.id)
          setCustomLinkInput(code)
          setUserShortCodes({})
        } else {
          setCustomLinkFileId(null)
        }
      }}
    >
      <PopoverTrigger asChild>
        <Button
          variant='ghost'
          size='sm'
          className='h-8 max-w-[80px] truncate px-2 font-mono text-xs'
        >
          {code ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <span>{code.length > 6 ? code.slice(0, 6) + '…' : code}</span>
              </TooltipTrigger>
              {code.length > 6 && <TooltipContent>{code}</TooltipContent>}
            </Tooltip>
          ) : (
            <span className='text-muted-foreground'>-</span>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent className='w-[280px] p-3' align='start'>
        <div className='space-y-2'>
          <p className='text-muted-foreground text-xs'>
            订阅短链接（仅字母数字）
          </p>
          <Input
            value={customLinkInput}
            onChange={(e) => setCustomLinkInput(e.target.value)}
            placeholder='例: mylink'
            className='h-8 font-mono text-xs'
          />
          <div className='flex gap-1'>
            <Button
              size='sm'
              className='h-7 flex-1 text-xs'
              disabled={updateMetadataMutation.isPending}
              onClick={() => {
                updateMetadataMutation.mutate(
                  {
                    id: file.id,
                    data: {
                      name: file.name,
                      description: file.description,
                      auto_sync_custom_rules: file.auto_sync_custom_rules,
                      // 输入为空即清除：必须提交空字符串，null 在后端 *string 上等同“未提供”，不会清除
                      custom_short_code: customLinkInput.trim(),
                    },
                  },
                  {
                    onSuccess: () => {
                      setCustomLinkFileId(null)
                      toast.success(
                        customLinkInput.trim()
                          ? '自定义连接已设置'
                          : '自定义连接已清除'
                      )
                    },
                  }
                )
              }}
            >
              保存
            </Button>
            {code && (
              <Button
                variant='outline'
                size='sm'
                className='h-7 text-xs'
                disabled={updateMetadataMutation.isPending}
                onClick={() => {
                  updateMetadataMutation.mutate(
                    {
                      id: file.id,
                      data: {
                        name: file.name,
                        description: file.description,
                        auto_sync_custom_rules: file.auto_sync_custom_rules,
                        custom_short_code: '',
                      },
                    },
                    {
                      onSuccess: () => {
                        setCustomLinkFileId(null)
                        toast.success('自定义连接已清除')
                      },
                    }
                  )
                }}
              >
                清除
              </Button>
            )}
          </div>
        </div>
        {subscriptionUsersQuery.data &&
          subscriptionUsersQuery.data.length > 0 && (
            <div className='mt-3 space-y-2 border-t pt-3'>
              <p className='text-muted-foreground text-xs'>用户短链接</p>
              {subscriptionUsersQuery.data.map((user) => {
                const currentValue =
                  userShortCodes[user.username] ??
                  (user.custom_user_short_code || user.user_short_code)
                return (
                  <div key={user.username} className='space-y-1'>
                    <Label className='text-muted-foreground text-xs font-normal'>
                      {user.username}
                    </Label>
                    <div className='flex gap-1'>
                      <Input
                        value={currentValue}
                        onChange={(e) =>
                          setUserShortCodes((prev) => ({
                            ...prev,
                            [user.username]: e.target.value,
                          }))
                        }
                        placeholder='用户短码'
                        className='h-7 flex-1 font-mono text-xs'
                      />
                      <Button
                        size='sm'
                        className='h-7 px-2 text-xs'
                        disabled={updateUserShortCodeMutation.isPending}
                        onClick={() => {
                          const val = (
                            userShortCodes[user.username] ?? currentValue
                          ).trim()
                          updateUserShortCodeMutation.mutate({
                            username: user.username,
                            custom_short_code: val,
                          })
                        }}
                      >
                        保存
                      </Button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        {subscriptionUsersQuery.isLoading && (
          <div className='mt-3 border-t pt-3'>
            <p className='text-muted-foreground text-center text-xs'>
              加载中...
            </p>
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
