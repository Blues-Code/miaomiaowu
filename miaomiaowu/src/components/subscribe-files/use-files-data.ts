import { useState, useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { type V2UserTemplate } from '@/lib/template-v2-to-v3'
import {
  type SubscribeFile,
  type ExternalSubscription,
} from '@/components/subscribe-files/model'
import { type FilesState } from '@/components/subscribe-files/use-files-state'

/** 读取订阅、流量、模板和外部订阅 */
export function useFilesData(page: FilesState) {
  const { auth } = page

  const [aggregateDialogOpen, setAggregateDialogOpen] = useState(false)

  // 获取订阅文件列表
  const { data: filesData, isLoading } = useQuery({
    refetchInterval: 60_000,
    queryKey: ['subscribe-files'],
    queryFn: async () => {
      const response = await api.get('/api/admin/subscribe-files')
      return response.data as { files: SubscribeFile[] }
    },
    enabled: auth.signedIn,
  })

  const files = filesData?.files ?? []

  // 获取订阅流量数据（含探针总流量）
  const { data: subscribeTrafficData } = useQuery({
    queryKey: ['subscribe-traffic'],
    queryFn: async () => {
      const response = await api.get('/api/traffic/subscribe')
      return response.data as {
        items: Array<{ id: number; limit_gb: number; used_gb: number }>
        probe_total?: { limit_gb: number; used_gb: number }
      }
    },
    enabled: auth.signedIn,
    refetchInterval: 5 * 60 * 1000,
  })
  const subscribeTrafficMap = useMemo(() => {
    const map = new Map<number, { limit_gb: number; used_gb: number }>()
    if (subscribeTrafficData?.items) {
      for (const item of subscribeTrafficData.items) {
        map.set(item.id, item)
      }
    }
    return map
  }, [subscribeTrafficData])
  const probeTotal = subscribeTrafficData?.probe_total

  // 获取 V3 模板列表
  const { data: templatesData } = useQuery({
    queryKey: ['template-v3-list'],
    queryFn: async () => {
      const response = await api.get('/api/admin/template-v3')
      return response.data as {
        templates: Array<{ name: string; filename: string }>
      }
    },
    enabled: auth.signedIn,
  })

  const v3Templates = templatesData?.templates ?? []

  // 获取 V2 模板列表(聚合订阅可选 V2 模板,转换为 V3 后绑定)
  const { data: v2TemplatesData } = useQuery({
    queryKey: ['templates'],
    queryFn: async () => {
      const response = await api.get('/api/admin/templates')
      return response.data as { templates: V2UserTemplate[] }
    },
    enabled: auth.signedIn && aggregateDialogOpen,
  })
  const v2UserTemplates = v2TemplatesData?.templates ?? []

  // 获取外部订阅列表
  const { data: externalSubsData, isLoading: isExternalSubsLoading } = useQuery(
    {
      queryKey: ['external-subscriptions'],
      queryFn: async () => {
        const response = await api.get('/api/user/external-subscriptions')
        return response.data as ExternalSubscription[]
      },
      enabled: auth.signedIn,
    }
  )

  const externalSubs = externalSubsData ?? []

  return {
    aggregateDialogOpen,
    setAggregateDialogOpen,
    isLoading,
    files,
    subscribeTrafficMap,
    probeTotal,
    v3Templates,
    v2UserTemplates,
    isExternalSubsLoading,
    externalSubs,
  }
}
export type FilesData = ReturnType<typeof useFilesData>
