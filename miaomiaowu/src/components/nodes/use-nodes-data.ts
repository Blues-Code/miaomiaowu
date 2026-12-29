import { useRef, useState, useEffect, useCallback, useMemo } from 'react'
import { useQuery, useMutation } from '@tanstack/react-query'
import {
  useSensors,
  useSensor,
  PointerSensor,
  TouchSensor,
} from '@dnd-kit/core'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import {
  getStoredFilterState,
  type RenderMode,
  getStoredRenderMode,
  getStoredNodePageSize,
  STORAGE_KEY_PROTOCOL,
  STORAGE_KEY_TAG,
  STORAGE_KEY_SELECTED_IDS,
  STORAGE_KEY_RENDER_MODE,
  STORAGE_KEY_PAGE_SIZE,
  type ParsedNode,
} from '@/components/nodes/model'
import { type NodesState } from '@/components/nodes/use-nodes-state'

/** 读取用户配置和节点列表;筛选条件、选中项等偏好存进 localStorage */
export function useNodesData(page: NodesState) {
  const {
    auth,
    setSubscriptionTag,
    selectedNodeIds,
    action,
    queryClient,
    setSelectedNodeIds,
  } = page

  // 订阅 URL 输入框引用
  const subscriptionUrlInputRef = useRef<HTMLInputElement>(null)
  // 从 localStorage 恢复筛选状态
  const [selectedProtocol, setSelectedProtocol] = useState<string>(
    () => getStoredFilterState().protocol
  ) // 'manual' 或 'subscription'
  const [tagFilter, setTagFilter] = useState<string>(
    () => getStoredFilterState().tag
  )

  // 自定义标签状态
  const [manualTag, setManualTag] = useState<string>('手动输入')
  // 拉取订阅时是否跳过 HTTPS 证书校验（持久化）。兼容旧 key mmw-skip-cert-verify。
  const [fetchSkipCertVerify, setFetchSkipCertVerify] = useState<boolean>(
    () => {
      const cached = localStorage.getItem('mmw-fetch-skip-cert')
      if (cached !== null) return cached === 'true'
      return localStorage.getItem('mmw-skip-cert-verify') === 'true'
    }
  )

  // 导入节点卡片折叠状态 - 默认折叠
  const [isInputCardExpanded, setIsInputCardExpanded] = useState(false)

  // 导入节点 Tab 状态
  const [importTab, setImportTab] = useState<string>('manual')

  // 虚拟滚动模式状态 - 从 localStorage 恢复，无缓存时先默认 virtual（后续根据节点数调整）
  const [renderMode, setRenderMode] = useState<RenderMode>(
    () => getStoredRenderMode() ?? 'virtual'
  )
  const [renderModeInitialized, setRenderModeInitialized] = useState(
    () => getStoredRenderMode() !== null
  )
  const [nodePageSize, setNodePageSize] = useState<number>(() =>
    getStoredNodePageSize()
  )
  const nodeOrderSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  )

  // 节点排序状态
  const [nodeOrder, setNodeOrder] = useState<number[]>([])
  // 获取用户配置
  const { data: userConfig } = useQuery({
    queryKey: ['user-config'],
    queryFn: async () => {
      const response = await api.get('/api/user/config')
      return response.data as {
        force_sync_external: boolean
        match_rule: string
        cache_expire_minutes: number
        sync_traffic: boolean
        enable_probe_binding: boolean
        node_order: number[]
      }
    },
    enabled: auth.signedIn,
  })

  // 同步 nodeOrder 状态
  useEffect(() => {
    if (userConfig?.node_order) {
      setNodeOrder(userConfig.node_order)
    }
  }, [userConfig?.node_order])

  // 保存筛选状态到 localStorage
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY_PROTOCOL, selectedProtocol)
    } catch {
      // 无痕模式或存储配额已满时写入失败,只影响偏好记忆,忽略
    }
  }, [selectedProtocol])

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY_TAG, tagFilter)
    } catch {
      // 无痕模式或存储配额已满时写入失败,只影响偏好记忆,忽略
    }
  }, [tagFilter])

  // 当标签筛选变化时，自动填入对应的标签
  useEffect(() => {
    if (tagFilter !== 'all') {
      setManualTag(tagFilter)
      setSubscriptionTag(tagFilter)
    }
  }, [setSubscriptionTag, tagFilter])

  // 保存选中节点状态到 localStorage
  useEffect(() => {
    try {
      localStorage.setItem(
        STORAGE_KEY_SELECTED_IDS,
        JSON.stringify(Array.from(selectedNodeIds))
      )
    } catch {
      // 无痕模式或存储配额已满时写入失败,只影响偏好记忆,忽略
    }
  }, [selectedNodeIds])

  // 保存渲染模式到 localStorage
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY_RENDER_MODE, renderMode)
    } catch {
      // 无痕模式或存储配额已满时写入失败,只影响偏好记忆,忽略
    }
  }, [renderMode])

  // 保存每页条数到 localStorage
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY_PAGE_SIZE, String(nodePageSize))
    } catch {
      // 无痕模式或存储配额已满时写入失败,只影响偏好记忆,忽略
    }
  }, [nodePageSize])

  useEffect(() => {
    try {
      localStorage.setItem('mmw-fetch-skip-cert', String(fetchSkipCertVerify))
    } catch {
      // 无痕模式或存储配额已满时写入失败,只影响偏好记忆,忽略
    }
  }, [fetchSkipCertVerify])

  // 处理 URL 参数：打开导入卡片并聚焦订阅输入框
  useEffect(() => {
    if (action === 'import-subscription') {
      setIsInputCardExpanded(true)
      setImportTab('subscription')
      // 延迟聚焦，等待 DOM 更新
      setTimeout(() => {
        subscriptionUrlInputRef.current?.focus()
      }, 100)
    }
  }, [action])

  // dnd-kit sensors
  // 移动端需要更长的 delay 以允许正常滚动，只有长按才触发拖拽
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 8 },
    }),
    useSensor(TouchSensor, {
      activationConstraint: { delay: 500, tolerance: 8 },
    })
  )

  // 更新节点排序
  const updateNodeOrderMutation = useMutation({
    mutationFn: async (newOrder: number[]) => {
      await api.put('/api/user/config', {
        ...userConfig,
        node_order: newOrder,
      })
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['user-config'] })
    },
    onError: (error: any) => {
      toast.error(
        '保存排序失败: ' + (error.response?.data?.error || error.message)
      )
    },
  })

  // useMutation 返回的对象每次渲染都会变,直接放进 useCallback 依赖会让缓存失效;
  // mutate/mutateAsync 是稳定引用,单独取出来作为依赖。
  const mutateNodeOrder = updateNodeOrderMutation.mutate
  const mutateNodeOrderAsync = updateNodeOrderMutation.mutateAsync

  // Debounced 排序保存：先更新本地状态，延迟 3s 再调 API
  const debouncedSaveNodeOrder = useCallback(
    (newOrder: number[]) => {
      setNodeOrder(newOrder)
      if (nodeOrderSaveTimerRef.current)
        clearTimeout(nodeOrderSaveTimerRef.current)
      nodeOrderSaveTimerRef.current = setTimeout(() => {
        mutateNodeOrder(newOrder)
        nodeOrderSaveTimerRef.current = null
      }, 3000)
    },
    [mutateNodeOrder]
  )

  // 组件卸载或退出排序模式时，立即保存未提交的排序
  useEffect(() => {
    return () => {
      if (nodeOrderSaveTimerRef.current) {
        clearTimeout(nodeOrderSaveTimerRef.current)
      }
    }
  }, [])

  // 获取探针服务器列表
  const { data: probeConfigResponse, refetch: refetchProbeConfig } = useQuery({
    queryKey: ['probe-config'],
    queryFn: async () => {
      const response = await api.get('/api/admin/probe-config')
      return response.data as {
        config: {
          probe_type: string
          address: string
          servers: Array<{ id: number; name: string; server_id: string }>
        }
      }
    },
    enabled: false, // 手动触发，不自动执行
  })

  const probeConfig = probeConfigResponse?.config

  // 获取已保存的节点
  const { data: nodesData } = useQuery({
    queryKey: ['nodes'],
    queryFn: async () => {
      const response = await api.get('/api/admin/nodes')
      return response.data as { nodes: ParsedNode[] }
    },
    enabled: auth.signedIn,
  })

  const savedNodes = useMemo(() => nodesData?.nodes ?? [], [nodesData?.nodes])
  const nodeIdToName = useMemo(() => {
    const map = new Map<number, string>()
    for (const n of savedNodes) map.set(n.id, n.node_name)
    return map
  }, [savedNodes])

  // 节点数据加载后，清理已不存在的选中节点 ID
  useEffect(() => {
    if (!nodesData) return
    const validIds = new Set(savedNodes.map((n) => n.id))
    setSelectedNodeIds((prev) => {
      const filtered = new Set(
        Array.from(prev).filter((id) => validIds.has(id))
      )
      // 只有当有变化时才更新，避免不必要的重渲染
      if (filtered.size !== prev.size) {
        return filtered
      }
      return prev
    })
  }, [nodesData, savedNodes, setSelectedNodeIds])

  // 节点数据加载后，根据节点数量初始化渲染模式（仅在无缓存时）
  useEffect(() => {
    if (!nodesData || renderModeInitialized) return
    // 超过 50 个节点使用虚拟滚动，否则展开模式
    setRenderMode(savedNodes.length > 50 ? 'virtual' : 'expanded')
    setRenderModeInitialized(true)
  }, [nodesData, savedNodes.length, renderModeInitialized])

  return {
    subscriptionUrlInputRef,
    selectedProtocol,
    setSelectedProtocol,
    tagFilter,
    setTagFilter,
    manualTag,
    setManualTag,
    fetchSkipCertVerify,
    setFetchSkipCertVerify,
    isInputCardExpanded,
    setIsInputCardExpanded,
    importTab,
    setImportTab,
    renderMode,
    setRenderMode,
    nodePageSize,
    setNodePageSize,
    nodeOrderSaveTimerRef,
    nodeOrder,
    setNodeOrder,
    userConfig,
    sensors,
    updateNodeOrderMutation,
    mutateNodeOrderAsync,
    debouncedSaveNodeOrder,
    refetchProbeConfig,
    probeConfig,
    nodesData,
    savedNodes,
    nodeIdToName,
  }
}
export type NodesData = ReturnType<typeof useNodesData>
