import {
  useState,
  useRef,
  useMemo,
  useCallback,
  useDeferredValue,
  useEffect,
} from 'react'
import { useQuery } from '@tanstack/react-query'
import { type DragEndEvent } from '@dnd-kit/core'
import { arrayMove } from '@dnd-kit/sortable'
import { useVirtualizer } from '@tanstack/react-virtual'
import { EyeOff } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Badge } from '@/components/ui/badge'
import { type TempNode, PROTOCOLS } from '@/components/nodes/model'
import { type NodeOrder } from '@/components/nodes/use-node-order'
import { type NodeTools } from '@/components/nodes/use-node-tools'
import { type NodesData } from '@/components/nodes/use-nodes-data'
import { type NodesState } from '@/components/nodes/use-nodes-state'

/** 隐藏节点、筛选、分页、虚拟滚动和标签排序 */
export function useNodeFilters(
  page: NodesState & NodesData & NodeTools & NodeOrder
) {
  const {
    displayNodes,
    savedNodes,
    queryClient,
    tcpingResults,
    selectedProtocol,
    tagFilter,
    nodePageSize,
    renderMode,
    isTablet,
    activeId,
    selectedNodeIds,
    setNodeOrder,
    mutateNodeOrderAsync,
    nodesData,
    setTagFilter,
    setSelectedProtocol,
  } = page

  const [healthFilter, setHealthFilter] = useState<
    'all' | 'ok' | 'slow' | 'failed' | 'untested'
  >('all')
  const [nodePage, setNodePage] = useState(1)
  const virtualListRef = useRef<HTMLDivElement>(null)
  const tableVirtualListRef = useRef<HTMLDivElement>(null)
  // 标签排序状态（用于标签拖拽排序）
  const [tagOrder, setTagOrder] = useState<string[]>([])
  const [draggingTag, setDraggingTag] = useState<string | null>(null)
  // 标签排序中的 Loading 状态
  const [isReorderingByTag, setIsReorderingByTag] = useState(false)

  // ===== 隐藏节点:只影响这里的列表显示,订阅 / 下发不受影响 =====
  // 过滤放在列表这一层而不是 displayNodes:拖动排序要按全量节点算顺序,否则隐藏节点的位置会丢
  const hiddenNodesQ = useQuery({
    queryKey: ['nodes-hidden'],
    queryFn: async () =>
      (await api.get('/api/admin/nodes/hidden')).data as { ids: number[] },
  })
  const hiddenNodeIds = useMemo(
    () => new Set<number>(hiddenNodesQ.data?.ids ?? []),
    [hiddenNodesQ.data]
  )
  const [showHiddenNodes, setShowHiddenNodes] = useState(false)
  const [hideDialogOpen, setHideDialogOpen] = useState(false)
  const listNodes = useMemo(
    () =>
      showHiddenNodes || hiddenNodeIds.size === 0
        ? displayNodes
        : displayNodes.filter(
            (n) => !(n.isSaved && n.dbId && hiddenNodeIds.has(n.dbId))
          ),
    [displayNodes, hiddenNodeIds, showHiddenNodes]
  )
  const hiddenCount = useMemo(
    () => savedNodes.filter((n) => hiddenNodeIds.has(n.id)).length,
    [savedNodes, hiddenNodeIds]
  )
  const hiddenBadge = (node: { isSaved?: boolean; dbId?: number }) =>
    showHiddenNodes &&
    node.isSaved &&
    node.dbId &&
    hiddenNodeIds.has(node.dbId) ? (
      <Badge
        variant='outline'
        className='text-muted-foreground shrink-0 gap-1 text-[10px]'
      >
        <EyeOff className='size-3' />
        已隐藏
      </Badge>
    ) : null
  const saveHiddenNodes = async (next: Set<number>) => {
    const toHide = [...next].filter((id) => !hiddenNodeIds.has(id))
    const toShow = [...hiddenNodeIds].filter((id) => !next.has(id))
    try {
      if (toHide.length)
        await api.post('/api/admin/nodes/hidden', { ids: toHide, hidden: true })
      if (toShow.length)
        await api.post('/api/admin/nodes/hidden', {
          ids: toShow,
          hidden: false,
        })
      toast.success(`已隐藏 ${toHide.length} 个,取消隐藏 ${toShow.length} 个`)
    } catch (e) {
      const err = e as {
        response?: { data?: { error?: string } }
        message?: string
      }
      toast.error(err.response?.data?.error || err.message || '保存失败')
      throw e
    } finally {
      queryClient.invalidateQueries({ queryKey: ['nodes-hidden'] })
    }
  }

  const getNodeHealth = useCallback(
    (node: TempNode): 'ok' | 'slow' | 'failed' | 'untested' => {
      const key = node.isSaved ? String(node.dbId) : node.id
      const res = tcpingResults[key]
      if (!res || res.loading) return 'untested'
      if (!res.success) return 'failed'
      return res.latency >= 500 ? 'slow' : 'ok'
    },
    [tcpingResults]
  )

  const healthCounts = useMemo(() => {
    const counts = {
      all: listNodes.length,
      ok: 0,
      slow: 0,
      failed: 0,
      untested: 0,
    }
    for (const node of listNodes) {
      counts[getNodeHealth(node)] += 1
    }
    return counts
  }, [listNodes, getNodeHealth])

  const filteredNodes = useMemo(() => {
    let nodes = listNodes

    // 按协议筛选
    if (selectedProtocol !== 'all') {
      nodes = nodes.filter((node) => node.parsed?.type === selectedProtocol)
    }

    // 按标签筛选
    if (tagFilter !== 'all') {
      nodes = nodes.filter(
        (node) =>
          node.dbNode?.tags?.includes(tagFilter) || node.tag === tagFilter
      )
    }

    // 按探测健康状态筛选
    if (healthFilter !== 'all') {
      nodes = nodes.filter((node) => getNodeHealth(node) === healthFilter)
    }

    return nodes
  }, [listNodes, selectedProtocol, tagFilter, healthFilter, getNodeHealth])

  const deferredFilteredNodes = useDeferredValue(filteredNodes)

  // 筛选变化时回到第 1 页
  useEffect(() => {
    setNodePage(1)
  }, [selectedProtocol, tagFilter, healthFilter, displayNodes.length])

  const totalFilteredNodes = deferredFilteredNodes.length
  const totalNodePages = Math.max(
    1,
    Math.ceil(totalFilteredNodes / nodePageSize) || 1
  )

  useEffect(() => {
    if (nodePage > totalNodePages) {
      setNodePage(totalNodePages)
    }
  }, [nodePage, totalNodePages])

  const paginatedNodes = useMemo(() => {
    const start = (nodePage - 1) * nodePageSize
    return deferredFilteredNodes.slice(start, start + nodePageSize)
  }, [deferredFilteredNodes, nodePage, nodePageSize])

  const pageRangeLabel = useMemo(() => {
    if (totalFilteredNodes === 0) return '0'
    const start = (nodePage - 1) * nodePageSize + 1
    const end = Math.min(nodePage * nodePageSize, totalFilteredNodes)
    return `${start}-${end}`
  }, [nodePage, nodePageSize, totalFilteredNodes])

  // 翻页时滚回列表顶部
  useEffect(() => {
    virtualListRef.current?.scrollTo?.({ top: 0 })
    tableVirtualListRef.current?.scrollTo?.({ top: 0 })
  }, [nodePage, nodePageSize])

  // 虚拟列表 - 移动端卡片视图
  const mobileVirtualEnabled = renderMode === 'virtual' && !isTablet
  const rowVirtualizer = useVirtualizer({
    count: mobileVirtualEnabled ? paginatedNodes.length : 0,
    getScrollElement: () => virtualListRef.current,
    estimateSize: () => 180,
    overscan: 10,
    enabled: mobileVirtualEnabled,
  })

  // 虚拟列表 - 桌面端/平板端表格视图
  const tableVirtualEnabled = renderMode === 'virtual' && isTablet
  const tableVirtualizer = useVirtualizer({
    count: tableVirtualEnabled ? paginatedNodes.length : 0,
    getScrollElement: () => tableVirtualListRef.current,
    estimateSize: () => 56,
    overscan: 20,
    enabled: tableVirtualEnabled,
  })

  // 获取要在 DragOverlay 中显示的节点
  const dragOverlayNodes = useMemo(() => {
    if (!activeId) return []

    const activeNode = deferredFilteredNodes.find((n) => n.id === activeId)
    if (!activeNode) return []

    // 如果是批量拖动，返回所有选中的节点
    if (
      activeNode.dbId &&
      selectedNodeIds.has(activeNode.dbId) &&
      selectedNodeIds.size > 1
    ) {
      return deferredFilteredNodes.filter(
        (n) => n.dbId && selectedNodeIds.has(n.dbId)
      )
    }

    // 单节点拖动
    return [activeNode]
  }, [activeId, deferredFilteredNodes, selectedNodeIds])

  const protocolCounts = useMemo(() => {
    const counts: Record<string, number> = { all: displayNodes.length }
    for (const protocol of PROTOCOLS) {
      counts[protocol] = displayNodes.filter(
        (n) => n.parsed?.type === protocol
      ).length
    }
    return counts
  }, [displayNodes])

  const tagCounts = useMemo(() => {
    const counts: Record<string, number> = { all: displayNodes.length }
    displayNodes.forEach((node) => {
      const nodeTags = node.dbNode?.tags?.length
        ? node.dbNode.tags
        : node.tag
          ? [node.tag]
          : []
      for (const t of nodeTags) {
        counts[t] = (counts[t] || 0) + 1
      }
    })
    return counts
  }, [displayNodes])

  // 排序后的标签列表（根据 tagOrder 排序）
  const sortedTags = useMemo(() => {
    const tags = Object.keys(tagCounts).filter(
      (tag) => tag !== 'all' && tagCounts[tag] > 0
    )
    if (tagOrder.length === 0) {
      return tags
    }
    // 按 tagOrder 排序，不在 tagOrder 中的标签放到最后
    return [...tags].sort((a, b) => {
      const indexA = tagOrder.indexOf(a)
      const indexB = tagOrder.indexOf(b)
      if (indexA === -1 && indexB === -1) return 0
      if (indexA === -1) return 1
      if (indexB === -1) return -1
      return indexA - indexB
    })
  }, [tagCounts, tagOrder])

  // 标签拖拽结束处理 - 同步更新节点顺序
  const handleTagDragEnd = useCallback(
    async (event: DragEndEvent) => {
      setDraggingTag(null)
      const { active, over } = event
      if (!over || active.id === over.id) return

      const oldIndex = sortedTags.indexOf(active.id as string)
      const newIndex = sortedTags.indexOf(over.id as string)
      if (oldIndex === -1 || newIndex === -1) return

      // 开始 Loading
      setIsReorderingByTag(true)

      // 使用 requestAnimationFrame 让 UI 先更新显示 Loading
      await new Promise((resolve) => requestAnimationFrame(resolve))

      try {
        // 更新标签顺序
        const newTagOrder = arrayMove(sortedTags, oldIndex, newIndex)
        setTagOrder(newTagOrder)

        // 根据新的标签顺序，重新排列节点
        // 1. 获取所有已保存的节点
        const savedDisplayNodes = displayNodes.filter(
          (n) => n.isSaved && n.dbId
        )

        // 2. 按新的标签顺序分组节点
        const nodesByTag: Record<string, typeof savedDisplayNodes> = {}
        savedDisplayNodes.forEach((node) => {
          const primaryTag = node.dbNode?.tags?.[0] || node.tag || ''
          if (!nodesByTag[primaryTag]) {
            nodesByTag[primaryTag] = []
          }
          nodesByTag[primaryTag].push(node)
        })

        // 3. 按新的标签顺序重建节点顺序
        const newNodeOrder: number[] = []
        newTagOrder.forEach((tag) => {
          const nodesInTag = nodesByTag[tag] || []
          nodesInTag.forEach((node) => {
            if (node.dbId) {
              newNodeOrder.push(node.dbId)
            }
          })
        })
        // 添加没有标签或标签不在列表中的节点
        savedDisplayNodes.forEach((node) => {
          if (node.dbId && !newNodeOrder.includes(node.dbId)) {
            newNodeOrder.push(node.dbId)
          }
        })

        // 4. 更新节点顺序并等待数据刷新完成
        setNodeOrder(newNodeOrder)
        await mutateNodeOrderAsync(newNodeOrder)
        // 等待数据刷新完成
        await queryClient.invalidateQueries({ queryKey: ['user-config'] })
        await queryClient.invalidateQueries({ queryKey: ['nodes'] })
      } finally {
        setIsReorderingByTag(false)
      }
    },
    [sortedTags, displayNodes, setNodeOrder, mutateNodeOrderAsync, queryClient]
  )

  // 提取所有唯一的标签
  const allUniqueTags = useMemo(() => {
    const tags = new Set<string>()
    savedNodes.forEach((node) => {
      const nodeTags = node.tags?.length
        ? node.tags
        : node.tag
          ? [node.tag]
          : []
      for (const t of nodeTags) {
        if (t.trim()) tags.add(t.trim())
      }
    })
    return Array.from(tags).sort()
  }, [savedNodes])

  // 当选中的筛选器对应的节点都被删除时，自动重置为 'all'
  // 注意：只有在节点数据加载完成后才执行检查，避免在初始化时错误重置从 localStorage 恢复的状态
  useEffect(() => {
    // 如果节点数据还没加载完成，不执行检查
    if (!nodesData) return

    // 检查 tagFilter
    if (
      tagFilter !== 'all' &&
      (!tagCounts[tagFilter] || tagCounts[tagFilter] === 0)
    ) {
      setTagFilter('all')
    }
    // 检查 selectedProtocol
    if (
      selectedProtocol !== 'all' &&
      (!protocolCounts[selectedProtocol] ||
        protocolCounts[selectedProtocol] === 0)
    ) {
      setSelectedProtocol('all')
    }
  }, [
    nodesData,
    tagCounts,
    protocolCounts,
    tagFilter,
    selectedProtocol,
    setTagFilter,
    setSelectedProtocol,
  ])

  return {
    healthFilter,
    setHealthFilter,
    nodePage,
    setNodePage,
    virtualListRef,
    tableVirtualListRef,
    draggingTag,
    setDraggingTag,
    isReorderingByTag,
    hiddenNodeIds,
    showHiddenNodes,
    setShowHiddenNodes,
    hideDialogOpen,
    setHideDialogOpen,
    listNodes,
    hiddenCount,
    hiddenBadge,
    saveHiddenNodes,
    getNodeHealth,
    healthCounts,
    deferredFilteredNodes,
    totalFilteredNodes,
    totalNodePages,
    paginatedNodes,
    pageRangeLabel,
    rowVirtualizer,
    tableVirtualizer,
    dragOverlayNodes,
    protocolCounts,
    tagCounts,
    sortedTags,
    handleTagDragEnd,
    allUniqueTags,
  }
}
export type NodeFilters = ReturnType<typeof useNodeFilters>
