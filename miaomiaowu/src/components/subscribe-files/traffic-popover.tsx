import { type ReactNode, useRef } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Popover,
  PopoverTrigger,
  PopoverContent,
} from '@/components/ui/popover'
import { personalUsage } from '@/components/personal-usage'
import { type SubscribeFile } from '@/components/subscribe-files/model'
import { type FilesPage } from '@/components/subscribe-files/use-files-page'

/** 流量上限和统计服务器 */
export function TrafficPopover({
  page,
  progressBar,
  file,
}: {
  page: FilesPage
  progressBar: ReactNode
  file: SubscribeFile
}) {
  const { probeServers, updateMetadataMutation, queryClient } = page
  const trafficInputRef = useRef<HTMLInputElement>(null)
  return (
    <Popover>
      <PopoverTrigger asChild>
        <div className='cursor-pointer'>{progressBar}</div>
      </PopoverTrigger>
      <PopoverContent className='w-72 space-y-3' align='center'>
        <div className='space-y-1'>
          <Label className='text-xs'>总流量上限（GB）</Label>
          <Input
            type='number'
            min='0'
            step='0.01'
            placeholder='留空则使用探针总流量'
            defaultValue={
              file.traffic_limit != null ? String(file.traffic_limit) : ''
            }
            ref={trafficInputRef}
            className='h-8 text-sm'
          />
        </div>
        <div className='space-y-1'>
          <Label className='text-xs'>统计服务器</Label>
          {probeServers.length > 0 ? (
            <div className='flex flex-wrap gap-1'>
              {probeServers.map((srv) => {
                const currentIds = file.stats_server_ids
                  ? file.stats_server_ids
                      .split(',')
                      .map((s) => s.trim())
                      .filter(Boolean)
                  : []
                const isSelected = currentIds.includes(srv.server_id)
                return (
                  <Button
                    key={srv.server_id}
                    variant={isSelected ? 'default' : 'outline'}
                    size='sm'
                    className='h-6 px-2 text-xs'
                    onClick={() => {
                      const newIds = isSelected
                        ? currentIds.filter((id) => id !== srv.server_id)
                        : [...currentIds, srv.server_id]
                      updateMetadataMutation.mutate(
                        {
                          id: file.id,
                          data: {
                            name: file.name,
                            description: file.description,
                            stats_server_ids: newIds.join(','),
                            traffic_limit: file.traffic_limit ?? null,
                          },
                        },
                        {
                          onSuccess: () => {
                            queryClient.invalidateQueries({
                              queryKey: ['subscribe-traffic'],
                            })
                          },
                        }
                      )
                    }}
                    disabled={updateMetadataMutation.isPending}
                  >
                    {srv.name}
                  </Button>
                )
              })}
            </div>
          ) : (
            <p className='text-muted-foreground text-xs'>
              {personalUsage(file.description)
                ? '个人流量来自 3X-UI，不使用整机探针。'
                : '未配置探针'}
            </p>
          )}
        </div>
        <Button
          size='sm'
          className='h-7 w-full text-xs'
          disabled={updateMetadataMutation.isPending}
          onClick={() => {
            const val = trafficInputRef.current?.value ?? ''
            updateMetadataMutation.mutate(
              {
                id: file.id,
                data: {
                  name: file.name,
                  description: file.description,
                  traffic_limit: val ? parseFloat(val) : null,
                  stats_server_ids: file.stats_server_ids,
                },
              },
              {
                onSuccess: () => {
                  queryClient.invalidateQueries({
                    queryKey: ['subscribe-traffic'],
                  })
                },
              }
            )
          }}
        >
          {updateMetadataMutation.isPending ? '保存中...' : '保存流量设置'}
        </Button>
      </PopoverContent>
    </Popover>
  )
}
