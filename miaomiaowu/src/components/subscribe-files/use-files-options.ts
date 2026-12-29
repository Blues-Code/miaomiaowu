import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { type ProxyProviderConfig } from '@/components/subscribe-files/model'
import { type FilesState } from '@/components/subscribe-files/use-files-state'

/** 表单里可选的服务器、标签、规则和脚本 */
export function useFilesOptions(page: FilesState) {
  const { auth } = page

  // 获取用户订阅 token（用于代理集合 MMW 模式）
  const { data: userTokenData } = useQuery({
    queryKey: ['user-token'],
    queryFn: async () => {
      const response = await api.get('/api/user/token')
      return response.data as { token: string }
    },
    enabled: auth.signedIn,
  })
  const userToken = userTokenData?.token ?? ''

  // 获取用户设置（用于判断是否显示代理集合）
  const { data: userConfigData } = useQuery({
    queryKey: ['user-config'],
    queryFn: async () => {
      const response = await api.get('/api/user/config')
      return response.data as { enable_proxy_provider: boolean }
    },
    enabled: auth.signedIn,
  })
  const enableProxyProvider = userConfigData?.enable_proxy_provider ?? false

  // 获取代理集合配置列表（仅在启用时查询）
  const {
    data: proxyProviderConfigsData,
    isLoading: isProxyProviderConfigsLoading,
  } = useQuery({
    queryKey: ['proxy-provider-configs'],
    queryFn: async () => {
      const response = await api.get('/api/user/proxy-provider-configs')
      return response.data as ProxyProviderConfig[]
    },
    enabled: Boolean(auth.signedIn && enableProxyProvider),
  })
  const proxyProviderConfigs = proxyProviderConfigsData ?? []

  // 获取探针服务器列表（用于统计服务器选择）
  const { data: probeConfigData } = useQuery({
    queryKey: ['probe-config'],
    queryFn: async () => {
      const response = await api.get('/api/admin/probe-config')
      return response.data as {
        config: {
          servers: Array<{ id: number; name: string; server_id: string }>
        }
      }
    },
    enabled: auth.signedIn,
  })
  const probeServers = probeConfigData?.config?.servers ?? []

  // 获取所有节点（用于在外部订阅卡片中显示节点名称, v3模板订阅标签）
  const { data: allNodesData } = useQuery({
    queryKey: ['all-nodes-with-tags'],
    queryFn: async () => {
      const response = await api.get('/api/admin/nodes')
      return response.data as {
        nodes: Array<{
          id: number
          node_name: string
          tag: string
          tags: string[]
        }>
      }
    },
    enabled: auth.signedIn,
  })

  const { data: customRulesData } = useQuery({
    queryKey: ['custom-rules'],
    queryFn: async () => {
      const response = await api.get('/api/admin/custom-rules')
      return response.data as {
        id: number
        name: string
        type: string
        enabled: boolean
      }[]
    },
  })

  const { data: overrideScriptsData } = useQuery({
    queryKey: ['override-scripts'],
    queryFn: async () => {
      const response = await api.get('/api/admin/override-scripts')
      return response.data as {
        id: number
        name: string
        hook: string
        enabled: boolean
      }[]
    },
  })

  const enabledCustomRules = useMemo(
    () => (customRulesData ?? []).filter((r) => r.enabled),
    [customRulesData]
  )

  const enabledOverrideScripts = useMemo(
    () => (overrideScriptsData ?? []).filter((s) => s.enabled),
    [overrideScriptsData]
  )

  // 按 tag 分组的节点名称
  const nodesByTag = useMemo(() => {
    const nodes = allNodesData?.nodes ?? []
    const grouped: Record<string, string[]> = {}
    for (const node of nodes) {
      const nodeTags = node.tags?.length
        ? node.tags
        : node.tag
          ? [node.tag]
          : ['手动输入']
      for (const t of nodeTags) {
        if (!grouped[t]) grouped[t] = []
        grouped[t].push(node.node_name)
      }
    }
    return grouped
  }, [allNodesData])

  // 获取所有唯一的节点标签
  const allNodeTags = useMemo(() => {
    const nodes = allNodesData?.nodes ?? []
    const tags = new Set<string>()
    for (const node of nodes) {
      const nodeTags = node.tags?.length
        ? node.tags
        : node.tag
          ? [node.tag]
          : ['手动输入']
      for (const t of nodeTags) tags.add(t)
    }
    return Array.from(tags).sort()
  }, [allNodesData])

  return {
    userToken,
    enableProxyProvider,
    isProxyProviderConfigsLoading,
    proxyProviderConfigs,
    probeServers,
    allNodesData,
    enabledCustomRules,
    enabledOverrideScripts,
    nodesByTag,
    allNodeTags,
  }
}
export type FilesOptions = ReturnType<typeof useFilesOptions>
