import { Calendar as CalendarIcon } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Calendar } from '@/components/ui/calendar'
import {
  Popover,
  PopoverTrigger,
  PopoverContent,
} from '@/components/ui/popover'
import { type SubscribeFile } from '@/components/subscribe-files/model'
import { type FilesPage } from '@/components/subscribe-files/use-files-page'

/** 设置到期时间(表格) */
export function ExpirePopover({
  page,
  file,
  expirationStatus,
  handleQuickExpire,
}: {
  page: FilesPage
  file: SubscribeFile
  expirationStatus: { label: string; className: string } | null
  handleQuickExpire: (days: number | 'expired' | Date) => void
}) {
  const {
    expirePopoverFileId,
    setExpirePopoverFileId,
    updateMetadataMutation,
    customDateFileId,
    setCustomDateFileId,
  } = page
  return (
    <Popover
      open={expirePopoverFileId === file.id}
      onOpenChange={(open) => setExpirePopoverFileId(open ? file.id : null)}
    >
      <PopoverTrigger asChild>
        <Button
          variant='ghost'
          size='sm'
          className='h-8 px-2 whitespace-nowrap'
        >
          {expirationStatus ? (
            <Badge variant='outline' className={expirationStatus.className}>
              {expirationStatus.label}
            </Badge>
          ) : (
            <span className='text-muted-foreground text-sm'>未设置</span>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent className='w-auto p-2' align='start'>
        <div className='flex flex-col gap-2'>
          <Button
            variant='outline'
            size='sm'
            onClick={() => handleQuickExpire(30)}
            disabled={updateMetadataMutation.isPending}
          >
            延长30天
          </Button>
          <Button
            variant='outline'
            size='sm'
            onClick={() => handleQuickExpire('expired')}
            disabled={updateMetadataMutation.isPending}
          >
            标记过期
          </Button>
          <Popover
            open={customDateFileId === file.id}
            onOpenChange={(open) => setCustomDateFileId(open ? file.id : null)}
          >
            <PopoverTrigger asChild>
              <Button variant='outline' size='sm'>
                <CalendarIcon className='mr-2 h-4 w-4' />
                选择时间
              </Button>
            </PopoverTrigger>
            <PopoverContent className='w-auto p-0' align='start'>
              <Calendar
                mode='single'
                selected={file.expire_at ? new Date(file.expire_at) : undefined}
                onSelect={(date) => {
                  if (date) {
                    handleQuickExpire(date)
                  }
                }}
                disabled={(date) => date < new Date()}
                initialFocus
              />
            </PopoverContent>
          </Popover>
          {file.expire_at && (
            <Button
              variant='outline'
              size='sm'
              onClick={() => {
                updateMetadataMutation.mutate(
                  {
                    id: file.id,
                    data: {
                      name: file.name,
                      description: file.description,
                      auto_sync_custom_rules: file.auto_sync_custom_rules,
                      expire_at: null,
                    },
                  },
                  {
                    onSuccess: () => {
                      setExpirePopoverFileId(null)
                      toast.success('已清除过期时间')
                    },
                  }
                )
              }}
              disabled={updateMetadataMutation.isPending}
              className='text-destructive hover:text-destructive'
            >
              清除过期时间
            </Button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}

/** 设置到期时间(手机卡片) */
export function MobileExpirePopover({
  page,
  file,
  expirationStatus,
  handleQuickExpire,
}: {
  page: FilesPage
  file: SubscribeFile
  expirationStatus: { label: string; className: string } | null
  handleQuickExpire: (days: number | 'expired' | Date) => void
}) {
  const {
    mobileExpirePopoverFileId,
    setMobileExpirePopoverFileId,
    updateMetadataMutation,
    mobileCustomDateFileId,
    setMobileCustomDateFileId,
  } = page
  return (
    <Popover
      open={mobileExpirePopoverFileId === file.id}
      onOpenChange={(open) =>
        setMobileExpirePopoverFileId(open ? file.id : null)
      }
    >
      <PopoverTrigger asChild>
        <Button variant='ghost' size='sm' className='h-auto px-0 py-0'>
          {expirationStatus ? (
            <Badge variant='outline' className={expirationStatus.className}>
              {expirationStatus.label}
            </Badge>
          ) : (
            <span className='text-muted-foreground text-xs'>未设置</span>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent className='w-auto p-2' align='start'>
        <div className='flex flex-col gap-2'>
          <Button
            variant='outline'
            size='sm'
            onClick={() => handleQuickExpire(30)}
            disabled={updateMetadataMutation.isPending}
          >
            延长30天
          </Button>
          <Button
            variant='outline'
            size='sm'
            onClick={() => handleQuickExpire('expired')}
            disabled={updateMetadataMutation.isPending}
          >
            标记过期
          </Button>
          <Popover
            open={mobileCustomDateFileId === file.id}
            onOpenChange={(open) =>
              setMobileCustomDateFileId(open ? file.id : null)
            }
          >
            <PopoverTrigger asChild>
              <Button variant='outline' size='sm'>
                <CalendarIcon className='mr-2 h-4 w-4' />
                选择时间
              </Button>
            </PopoverTrigger>
            <PopoverContent className='w-auto p-0' align='start'>
              <Calendar
                mode='single'
                selected={file.expire_at ? new Date(file.expire_at) : undefined}
                onSelect={(date) => {
                  if (date) {
                    handleQuickExpire(date)
                  }
                }}
                disabled={(date) => date < new Date()}
                initialFocus
              />
            </PopoverContent>
          </Popover>
          {file.expire_at && (
            <Button
              variant='outline'
              size='sm'
              onClick={() => {
                updateMetadataMutation.mutate(
                  {
                    id: file.id,
                    data: {
                      name: file.name,
                      description: file.description,
                      auto_sync_custom_rules: file.auto_sync_custom_rules,
                      expire_at: null,
                    },
                  },
                  {
                    onSuccess: () => {
                      setMobileExpirePopoverFileId(null)
                      toast.success('已清除过期时间')
                    },
                  }
                )
              }}
              disabled={updateMetadataMutation.isPending}
              className='text-destructive hover:text-destructive'
            >
              清除过期时间
            </Button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
