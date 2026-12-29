import { useState, useCallback, useEffect } from 'react'
import { useMutation } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { type ClashProxy } from '@/lib/proxy-types'
import { type ParsedNode } from '@/components/nodes/model'
import { type NodesData } from '@/components/nodes/use-nodes-data'
import { type NodesState } from '@/components/nodes/use-nodes-state'

/** 临时订阅、链式代理和中转组 */
export function useRelayAndTempSub(page: NodesState & NodesData) {
  const { selectedNodeIds, nodeOrder, savedNodes, queryClient } = page

  const [exchangeDialogOpen, setExchangeDialogOpen] = useState(false)
  const [sourceNodeForExchange, setSourceNodeForExchange] =
    useState<ParsedNode | null>(null)
  const [relayGroupMode, setRelayGroupMode] = useState(false)
  const [relayGroupName, setRelayGroupName] = useState('')
  const [relayGroupSelectedIds, setRelayGroupSelectedIds] = useState<
    Set<number>
  >(new Set()) // 节点探测面板是否打开
  const [tempSubDialogOpen, setTempSubDialogOpen] = useState(false)
  const [tempSubMaxAccess, setTempSubMaxAccess] = useState<number>(1)
  const [tempSubExpireSeconds, setTempSubExpireSeconds] = useState<number>(60)
  const [tempSubUrl, setTempSubUrl] = useState<string>('')
  const [tempSubGenerating, setTempSubGenerating] = useState(false)
  const [tempSubSingleNodeId, setTempSubSingleNodeId] = useState<number | null>(
    null
  )

  // 生成临时订阅 (支持单个节点或批量模式)
  const generateTempSubscription = useCallback(
    async (singleNodeId?: number) => {
      const nodeIds =
        singleNodeId !== undefined
          ? [singleNodeId]
          : Array.from(selectedNodeIds)
      if (nodeIds.length === 0) {
        toast.error('请先选择节点')
        return
      }

      setTempSubGenerating(true)
      try {
        // 获取节点的 clash 配置（按 nodeOrder 排序）
        const nodeIdsSet = new Set(nodeIds)
        // 直接从 savedNodes 获取，按 nodeOrder 排序
        const orderMap = new Map<number, number>()
        nodeOrder.forEach((id, index) => orderMap.set(id, index))
        const nodesData = savedNodes
          .filter((n) => nodeIdsSet.has(n.id))
          .sort((a, b) => {
            const orderA = orderMap.get(a.id) ?? Number.MAX_SAFE_INTEGER
            const orderB = orderMap.get(b.id) ?? Number.MAX_SAFE_INTEGER
            return orderA - orderB
          })
        const proxies = nodesData
          .map((node) => {
            try {
              return JSON.parse(node.clash_config)
            } catch {
              return null
            }
          })
          .filter(Boolean)

        if (proxies.length === 0) {
          toast.error('无法解析节点的配置')
          return
        }

        const response = await api.post('/api/admin/temp-subscription', {
          proxies,
          max_access: tempSubMaxAccess,
          expire_seconds: tempSubExpireSeconds,
        })

        const fullUrl = `${window.location.origin}${response.data.url}`
        setTempSubUrl(fullUrl)
      } catch (error: any) {
        toast.error(error.response?.data?.error || '生成临时订阅失败')
      } finally {
        setTempSubGenerating(false)
      }
    },
    [
      selectedNodeIds,
      savedNodes,
      nodeOrder,
      tempSubMaxAccess,
      tempSubExpireSeconds,
    ]
  )

  // 自动生成临时订阅：Dialog 打开时或参数变化时自动生成
  useEffect(() => {
    if (tempSubDialogOpen) {
      // 使用 setTimeout 来 debounce，避免频繁请求
      const timer = setTimeout(() => {
        generateTempSubscription(tempSubSingleNodeId ?? undefined)
      }, 300)
      return () => clearTimeout(timer)
    }
  }, [
    tempSubDialogOpen,
    tempSubMaxAccess,
    tempSubExpireSeconds,
    tempSubSingleNodeId,
  ])

  // 创建链式代理节点
  const createRelayNodeMutation = useMutation({
    mutationFn: async ({
      sourceNode,
      targetNode,
    }: {
      sourceNode: ParsedNode
      targetNode: ParsedNode
    }) => {
      // 解析源节点的 clash 配置
      let sourceClashConfig: ClashProxy
      try {
        sourceClashConfig = JSON.parse(sourceNode.clash_config)
      } catch {
        throw new Error('源节点配置解析失败')
      }

      // 创建新的节点名称：源节点名称 | 目标节点名称
      const newNodeName = `${sourceNode.node_name} | ${targetNode.node_name}`

      // 不再在 clash_config 中设置 dialer-proxy，通过 chain_proxy_node_id 在订阅生成时动态注入
      const newClashConfig = {
        ...sourceClashConfig,
        name: newNodeName,
      }

      // 创建新节点
      const response = await api.post('/api/admin/nodes', {
        raw_url: sourceNode.raw_url,
        node_name: newNodeName,
        protocol: `${sourceNode.protocol}⇋${targetNode.protocol}`,
        parsed_config: JSON.stringify(newClashConfig),
        clash_config: JSON.stringify(newClashConfig),
        enabled: true,
        tag: '链式代理',
        tags: ['链式代理'],
        original_server: sourceNode.original_server,
        probe_server: sourceNode.probe_server || '',
        chain_proxy_node_id: targetNode.id,
      })
      return response.data
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['nodes'] })
      toast.success('链式代理节点创建成功')
      setExchangeDialogOpen(false)
      setSourceNodeForExchange(null)
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.error || '创建链式代理节点失败')
    },
  })

  // 创建中转组
  const createRelayGroupMutation = useMutation({
    mutationFn: async ({
      sourceNode,
      groupName,
      nodeIds,
    }: {
      sourceNode: ParsedNode
      groupName: string
      nodeIds: number[]
    }) => {
      const response = await api.put(`/api/admin/nodes/${sourceNode.id}`, {
        relay_group_name: groupName,
        relay_group_node_ids: nodeIds,
        chain_proxy_node_id: null,
        enabled: sourceNode.enabled,
      })
      return response.data
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['nodes'] })
      toast.success('中转组创建成功')
      setExchangeDialogOpen(false)
      setSourceNodeForExchange(null)
      setRelayGroupMode(false)
      setRelayGroupName('')
      setRelayGroupSelectedIds(new Set())
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.error || '创建中转组失败')
    },
  })

  // 解除中转组
  const unbindRelayGroupMutation = useMutation({
    mutationFn: async (nodeId: number) => {
      const response = await api.put(`/api/admin/nodes/${nodeId}`, {
        relay_group_name: '',
        relay_group_node_ids: [],
      })
      return response.data
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['nodes'] })
      toast.success('已解除中转组')
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.error || '解除中转组失败')
    },
  })

  return {
    exchangeDialogOpen,
    setExchangeDialogOpen,
    sourceNodeForExchange,
    setSourceNodeForExchange,
    relayGroupMode,
    setRelayGroupMode,
    relayGroupName,
    setRelayGroupName,
    relayGroupSelectedIds,
    setRelayGroupSelectedIds,
    tempSubDialogOpen,
    setTempSubDialogOpen,
    tempSubMaxAccess,
    setTempSubMaxAccess,
    tempSubExpireSeconds,
    setTempSubExpireSeconds,
    tempSubUrl,
    setTempSubUrl,
    tempSubGenerating,
    tempSubSingleNodeId,
    setTempSubSingleNodeId,
    createRelayNodeMutation,
    createRelayGroupMutation,
    unbindRelayGroupMutation,
  }
}
