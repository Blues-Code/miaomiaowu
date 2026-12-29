import React, { useState, useRef, useEffect, useCallback } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useSearch } from '@tanstack/react-router'
import { useAuthStore } from '@/stores/auth-store'
import { useExternalSyncSelection } from '@/hooks/use-external-sync-selection'
import { useMediaQuery } from '@/hooks/use-media-query'
import { getStoredSelectedIds } from '@/components/nodes/model'

/** 页面上被多处共用的状态:筛选、分页、选中项、导入表单 */
export function useNodesState() {
  const externalSyncSelection = useExternalSyncSelection()
  const { auth } = useAuthStore()
  const queryClient = useQueryClient()

  // URL 搜索参数
  const { action } = useSearch({ from: '/nodes/' })

  // 视口宽度判断 - 用于条件渲染 SortableContext，避免重复注册导致拖动偏移
  const isDesktop = useMediaQuery('(min-width: 1024px)')
  const isTablet = useMediaQuery('(min-width: 768px)')
  const [subscriptionUrl, setSubscriptionUrl] = useState('')
  const [userAgent, setUserAgent] = useState<string>('clash.meta')
  const [customUserAgent, setCustomUserAgent] = useState<string>('')
  const [probeSearchQuery, setProbeSearchQuery] = useState('')
  const [exchangeFilterText, setExchangeFilterText] = useState<string>('')
  const [subscriptionTag, setSubscriptionTag] = useState<string>('')
  // 节点展示名前缀。未手动编辑时随订阅名变为 〖订阅名〗，清空则不加前缀。
  const [nodeNamePrefix, setNodeNamePrefix] = useState('')
  const nodeNamePrefixTouchedRef = useRef(false)

  useEffect(() => {
    if (nodeNamePrefixTouchedRef.current) return
    const tag = subscriptionTag.trim()
    setNodeNamePrefix(tag ? `〖${tag}〗` : '')
  }, [subscriptionTag])
  const [sortMode, setSortMode] = useState(false)

  // 批量操作状态 - 从 localStorage 恢复选中状态
  const [selectedNodeIds, setSelectedNodeIds] = useState<Set<number>>(() =>
    getStoredSelectedIds()
  )
  const [batchTagMode, setBatchTagMode] = useState<'add' | 'rename' | 'delete'>(
    'add'
  )

  // 单节点标签管理
  const [tagManageDialogOpen, setTagManageDialogOpen] = useState(false)
  const [tagManageNodeId, setTagManageNodeId] = useState<number | null>(null)

  // 临时订阅状态
  const [speedDialogOpen, setSpeedDialogOpen] = useState(false)
  const [speedDialogMin, setSpeedDialogMin] = useState(false)
  const [nodeProbeOpen, setNodeProbeOpen] = useState(false) // 正在测试的节点ID

  // 优化的回调函数
  const handleUserAgentChange = useCallback((value: string) => {
    setUserAgent(value)
  }, [])

  const handleCustomUserAgentChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      setCustomUserAgent(e.target.value)
    },
    []
  )

  const handleSubscriptionUrlChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      setSubscriptionUrl(e.target.value)
    },
    []
  )

  // 节点选择回调 - 使用函数式更新避免依赖 selectedNodeIds
  const handleNodeSelect = useCallback((nodeId: number) => {
    setSelectedNodeIds((prev) => {
      const newSet = new Set(prev)
      if (newSet.has(nodeId)) {
        newSet.delete(nodeId)
      } else {
        newSet.add(nodeId)
      }
      return newSet
    })
  }, [])

  // 表格行点击处理 - 过滤掉按钮/复选框等的点击
  const handleRowClick = useCallback(
    (e: React.MouseEvent, nodeId: number | undefined) => {
      const target = e.target as HTMLElement
      if (
        target.closest('button, input, [role="checkbox"], [data-drag-handle]')
      ) {
        return
      }
      if (nodeId) {
        handleNodeSelect(nodeId)
      }
    },
    [handleNodeSelect]
  )

  return {
    externalSyncSelection,
    auth,
    queryClient,
    action,
    isDesktop,
    isTablet,
    subscriptionUrl,
    userAgent,
    customUserAgent,
    probeSearchQuery,
    setProbeSearchQuery,
    exchangeFilterText,
    setExchangeFilterText,
    subscriptionTag,
    setSubscriptionTag,
    nodeNamePrefix,
    setNodeNamePrefix,
    nodeNamePrefixTouchedRef,
    sortMode,
    setSortMode,
    selectedNodeIds,
    setSelectedNodeIds,
    batchTagMode,
    setBatchTagMode,
    tagManageDialogOpen,
    setTagManageDialogOpen,
    tagManageNodeId,
    setTagManageNodeId,
    speedDialogOpen,
    setSpeedDialogOpen,
    speedDialogMin,
    setSpeedDialogMin,
    nodeProbeOpen,
    setNodeProbeOpen,
    handleUserAgentChange,
    handleCustomUserAgentChange,
    handleSubscriptionUrlChange,
    handleNodeSelect,
    handleRowClick,
  }
}
export type NodesState = ReturnType<typeof useNodesState>
