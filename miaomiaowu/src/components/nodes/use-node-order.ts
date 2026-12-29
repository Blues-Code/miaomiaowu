import { useState, useMemo, useCallback } from 'react'
import { type DragStartEvent, type DragEndEvent } from '@dnd-kit/core'
import { arrayMove } from '@dnd-kit/sortable'
import { type ProxyNode, type ClashProxy } from '@/lib/proxy-types'
import { type DisplayNode, cloneProxyWithName } from '@/components/nodes/model'
import { type NodeTools } from '@/components/nodes/use-node-tools'
import { type NodesData } from '@/components/nodes/use-nodes-data'
import { type NodesState } from '@/components/nodes/use-nodes-state'

/** 合并已保存和临时节点,处理拖拽排序 */
export function useNodeOrder(page: NodesState & NodesData & NodeTools) {
  const {
    savedNodes,
    tempNodes,
    nodeOrder,
    selectedNodeIds,
    debouncedSaveNodeOrder,
  } = page

  // 批量拖动状态：当拖动选中的节点时，记录正在批量拖动的节点ID集合
  const [batchDraggingIds, setBatchDraggingIds] = useState<Set<number>>(
    new Set()
  )
  // 当前正在拖动的节点ID（用于 DragOverlay）
  const [activeId, setActiveId] = useState<string | null>(null)

  // 合并保存的节点和临时节点用于显示
  const displayNodes = useMemo(() => {
    // 将保存的节点转换为显示格式
    const saved = savedNodes.map((n): DisplayNode => {
      let parsed: ProxyNode | null = null
      let clash: ClashProxy | null = null
      try {
        if (n.parsed_config) parsed = JSON.parse(n.parsed_config)
        if (n.clash_config) clash = JSON.parse(n.clash_config)
      } catch {
        // 解析失败，保持 null
      }
      // 缺少 type 的配置按解析失败处理，避免一条坏数据让整个页面崩溃
      if (typeof parsed?.type !== 'string') parsed = null
      const displayName =
        (n.node_name && n.node_name.trim()) || parsed?.name || '未知'
      const parsedWithName = cloneProxyWithName(parsed, displayName)
      const clashWithName = cloneProxyWithName(clash, displayName)
      return {
        id: n.id.toString(),
        rawUrl: n.raw_url,
        name: displayName,
        parsed: parsedWithName,
        clash: clashWithName,
        enabled: n.enabled,
        tag: n.tag || '手动输入',
        isSaved: true,
        dbId: n.id,
        dbNode: n,
      }
    })

    // 临时节点
    const temp = tempNodes.map(
      (n): DisplayNode => ({
        ...n,
        parsed: cloneProxyWithName(n.parsed, n.name),
        clash: cloneProxyWithName(n.clash, n.name),
        isSaved: false,
        dbId: 0,
      })
    )

    // 按 nodeOrder 排序已保存的节点
    const orderMap = new Map<number, number>()
    nodeOrder.forEach((id, index) => orderMap.set(id, index))

    const sortedSaved = [...saved].sort((a, b) => {
      const aOrder = orderMap.get(a.dbId) ?? Infinity
      const bOrder = orderMap.get(b.dbId) ?? Infinity
      return aOrder - bOrder
    })

    // 临时节点在前，已保存节点按排序顺序在后
    return [...temp, ...sortedSaved]
  }, [savedNodes, tempNodes, nodeOrder])

  // 拖拽开始处理：检测是否批量拖动
  const handleDragStart = useCallback(
    (event: DragStartEvent) => {
      // 锁定 body 滚动
      document.body.style.overflow = 'hidden'
      document.body.style.touchAction = 'none'

      const { active } = event
      setActiveId(active.id as string)

      const savedDisplayNodes = displayNodes.filter((n) => n.isSaved && n.dbId)
      const activeNode = savedDisplayNodes.find((n) => n.id === active.id)

      // 如果拖动的节点在选中集合中，且选中了多个节点，则是批量拖动
      if (
        activeNode?.dbId &&
        selectedNodeIds.has(activeNode.dbId) &&
        selectedNodeIds.size > 1
      ) {
        setBatchDraggingIds(new Set(selectedNodeIds))
      } else {
        setBatchDraggingIds(new Set())
      }
    },
    [displayNodes, selectedNodeIds]
  )

  // 拖拽结束处理（支持批量拖动）
  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      // 恢复 body 滚动
      document.body.style.overflow = ''
      document.body.style.touchAction = ''

      const { active, over } = event

      // 清除拖动状态（无论结果如何都要清除）
      setActiveId(null)
      setBatchDraggingIds(new Set())

      if (!over || active.id === over.id) return

      // 获取当前显示的已保存节点（按当前顺序）
      const savedDisplayNodes = displayNodes.filter((n) => n.isSaved && n.dbId)
      const activeNode = savedDisplayNodes.find((n) => n.id === active.id)
      if (!activeNode) return

      const overIndex = savedDisplayNodes.findIndex((n) => n.id === over.id)
      if (overIndex === -1) return

      // 判断是否批量拖动：拖拽的节点在选中集合中，且选中了多个节点
      const isDraggingSelected =
        activeNode.dbId && selectedNodeIds.has(activeNode.dbId)

      if (isDraggingSelected && selectedNodeIds.size > 1) {
        // 批量拖动逻辑
        const targetNode = savedDisplayNodes[overIndex]

        // 如果目标也是选中的节点，忽略操作
        if (targetNode.dbId && selectedNodeIds.has(targetNode.dbId)) return

        // 获取选中节点的ID（保持当前显示顺序）
        const selectedIds = savedDisplayNodes
          .filter((n) => n.dbId && selectedNodeIds.has(n.dbId))
          .map((n) => n.dbId!)

        // 获取未选中的节点
        const unselectedNodes = savedDisplayNodes.filter(
          (n) => !n.dbId || !selectedNodeIds.has(n.dbId)
        )

        // 计算在目标位置之前还是之后插入
        const activeIndex = savedDisplayNodes.findIndex(
          (n) => n.id === active.id
        )
        const insertAfter = activeIndex < overIndex

        // 重新排列：将选中的节点作为整体插入到目标位置
        const newOrder: number[] = []
        for (const node of unselectedNodes) {
          if (node.dbId === targetNode.dbId && !insertAfter) {
            // 在目标之前插入
            newOrder.push(...selectedIds)
          }
          newOrder.push(node.dbId!)
          if (node.dbId === targetNode.dbId && insertAfter) {
            // 在目标之后插入
            newOrder.push(...selectedIds)
          }
        }

        debouncedSaveNodeOrder(newOrder)
      } else {
        // 单节点拖动（保持原有逻辑）
        const activeIndex = savedDisplayNodes.findIndex(
          (n) => n.id === active.id
        )
        if (activeIndex === -1) return

        const currentIds = savedDisplayNodes.map((n) => n.dbId!)
        const newOrderIds = arrayMove(currentIds, activeIndex, overIndex)

        debouncedSaveNodeOrder(newOrderIds)
      }
    },
    [displayNodes, selectedNodeIds, debouncedSaveNodeOrder]
  )

  // 拖拽取消处理
  const handleDragCancel = useCallback(() => {
    setActiveId(null)
    setBatchDraggingIds(new Set())
  }, [])

  // 节点排序快捷操作：置顶/置底/上移/下移，支持单节点和批量
  const handleMoveNodes = useCallback(
    (direction: 'top' | 'bottom' | 'up' | 'down', targetIds?: Set<number>) => {
      const ids = targetIds || selectedNodeIds
      if (ids.size === 0) return

      const currentOrder = [...nodeOrder]
      // 确保所有已保存节点都在 order 中
      const allSavedIds = savedNodes.map((n) => n.id)
      const orderSet = new Set(currentOrder)
      for (const id of allSavedIds) {
        if (!orderSet.has(id)) currentOrder.push(id)
      }

      const movingIds = new Set(ids)
      const movingItems = currentOrder.filter((id) => movingIds.has(id))
      const restItems = currentOrder.filter((id) => !movingIds.has(id))

      let newOrder: number[]
      if (direction === 'top') {
        newOrder = [...movingItems, ...restItems]
      } else if (direction === 'bottom') {
        newOrder = [...restItems, ...movingItems]
      } else if (direction === 'up') {
        // 找到选中节点块在原 order 中的最小索引
        const firstIdx = currentOrder.findIndex((id) => movingIds.has(id))
        if (firstIdx <= 0) return
        // 将选中节点整体上移一位：插入到 firstIdx-1 的位置
        const insertBefore = currentOrder[firstIdx - 1]
        const insertIdx = restItems.indexOf(insertBefore)
        newOrder = [
          ...restItems.slice(0, insertIdx),
          ...movingItems,
          ...restItems.slice(insertIdx),
        ]
      } else {
        // down: 找到选中节点块在原 order 中的最大索引
        const lastIdx =
          currentOrder.length -
          1 -
          [...currentOrder].reverse().findIndex((id) => movingIds.has(id))
        if (lastIdx >= currentOrder.length - 1) return
        // 将选中节点整体下移一位：插入到 lastIdx+1 之后
        const insertAfter = currentOrder[lastIdx + 1]
        const insertIdx = restItems.indexOf(insertAfter)
        newOrder = [
          ...restItems.slice(0, insertIdx + 1),
          ...movingItems,
          ...restItems.slice(insertIdx + 1),
        ]
      }

      debouncedSaveNodeOrder(newOrder)
    },
    [selectedNodeIds, nodeOrder, savedNodes, debouncedSaveNodeOrder]
  )

  return {
    batchDraggingIds,
    activeId,
    displayNodes,
    handleDragStart,
    handleDragEnd,
    handleDragCancel,
    handleMoveNodes,
  }
}
export type NodeOrder = ReturnType<typeof useNodeOrder>
