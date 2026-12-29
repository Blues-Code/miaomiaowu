import { useState, useMemo } from 'react'
import { useMutation } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import {
  type TempNode,
  cloneProxyWithName,
  type ParsedNode,
} from '@/components/nodes/model'
import { type NodeTools } from '@/components/nodes/use-node-tools'
import { type NodesData } from '@/components/nodes/use-nodes-data'
import { type NodesState } from '@/components/nodes/use-nodes-state'

/** 批量新增、删除、改标签、改名和改参数 */
export function useBatchActions(page: NodesState & NodesData & NodeTools) {
  const {
    manualTag,
    subscriptionTag,
    nodeOrder,
    setNodeOrder,
    updateNodeOrderMutation,
    queryClient,
    setTempNodes,
    savedNodes,
    setSelectedNodeIds,
    selectedNodeIds,
  } = page

  const [input, setInput] = useState('')
  const [currentTag, setCurrentTag] = useState<string>('manual')
  const [batchTagDialogOpen, setBatchTagDialogOpen] = useState(false)
  const [batchTagInput, setBatchTagInput] = useState('')
  const [batchTagSelectedTag, setBatchTagSelectedTag] = useState<string | null>(
    null
  )
  const [tagManageInput, setTagManageInput] = useState('')
  const [tagManageSelectedTag, setTagManageSelectedTag] = useState<
    string | null
  >(null)
  const [batchRenameDialogOpen, setBatchRenameDialogOpen] = useState(false)
  const [batchRenameText, setBatchRenameText] = useState<string>('')
  // VLESS REALITY 客户端参数批量配置:目前只有 X25519MLKEM768 一个开关
  const [realityOptionsDialogOpen, setRealityOptionsDialogOpen] =
    useState(false)
  const [realityMlkemEnabled, setRealityMlkemEnabled] = useState(true)
  const [findText, setFindText] = useState<string>('')
  const [replaceText, setReplaceText] = useState<string>('')
  const [prefixText, setPrefixText] = useState<string>('')
  const [suffixText, setSuffixText] = useState<string>('')

  // 批量创建节点
  const batchCreateMutation = useMutation({
    mutationFn: async (nodes: TempNode[]) => {
      // 根据当前标签类型使用对应的自定义标签
      const tag =
        currentTag === 'manual'
          ? manualTag.trim() || '手动输入'
          : subscriptionTag.trim() || '订阅导入'

      const payload = nodes.map((n) => ({
        raw_url: n.rawUrl,
        node_name: n.name || '未知',
        protocol: n.parsed?.type || 'unknown',
        parsed_config: n.parsed
          ? JSON.stringify(cloneProxyWithName(n.parsed, n.name))
          : '',
        clash_config: n.clash
          ? JSON.stringify(cloneProxyWithName(n.clash, n.name))
          : '',
        enabled: n.enabled,
        tag: tag,
        tags: [tag],
      }))

      const response = await api.post('/api/admin/nodes/batch', {
        nodes: payload,
      })
      return response.data
    },
    onSuccess: (data) => {
      // 获取新创建的节点列表
      const newNodes = data.nodes || []
      const newNodeIds = newNodes.map((n: any) => n.id)

      // 将新节点 ID 添加到 nodeOrder 开头，保持节点在列表前面的位置
      if (newNodeIds.length > 0) {
        const newOrder = [...newNodeIds, ...nodeOrder]
        setNodeOrder(newOrder)
        updateNodeOrderMutation.mutate(newOrder)
      }

      // 使用 setQueryData 直接更新缓存，避免闪烁
      queryClient.setQueryData(
        ['nodes'],
        (oldData: { nodes: ParsedNode[] } | undefined) => {
          if (!oldData) return { nodes: newNodes }
          return { nodes: [...newNodes, ...oldData.nodes] }
        }
      )

      toast.success('节点保存成功')
      setInput('')
      setTempNodes([])
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.error || '保存失败')
    },
  })

  // 删除节点
  const deleteMutation = useMutation({
    mutationFn: async (id: number) => {
      await api.delete(`/api/admin/nodes/${id}`)
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['nodes'] })
      toast.success('节点已删除')
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.error || '删除失败')
    },
  })

  const isDeletingNode = deleteMutation.isPending

  // 清空所有节点
  const clearAllMutation = useMutation({
    mutationFn: async () => {
      await api.post('/api/admin/nodes/clear')
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['nodes'] })
      toast.success('所有节点已清空')
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.error || '清空失败')
    },
  })

  // 单节点标签更新
  const updateNodeTagsMutation = useMutation({
    mutationFn: async ({
      nodeId,
      tags,
    }: {
      nodeId: number
      tags: string[]
    }) => {
      const node = savedNodes.find((n) => n.id === nodeId)
      if (!node) throw new Error('节点未找到')
      return api.put(`/api/admin/nodes/${nodeId}`, {
        raw_url: node.raw_url,
        node_name: node.node_name,
        protocol: node.protocol,
        parsed_config: node.parsed_config,
        clash_config: node.clash_config,
        enabled: node.enabled,
        tag: tags[0] || '',
        tags,
        chain_proxy_node_id: node.chain_proxy_node_id ?? null,
      })
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['nodes'] })
      toast.success('标签已更新')
      setTagManageSelectedTag(null)
      setTagManageInput('')
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.error || '标签更新失败')
    },
  })

  // 批量管理节点标签
  const batchUpdateTagMutation = useMutation({
    mutationFn: async ({
      nodeIds,
      action,
      tag,
      oldTag,
    }: {
      nodeIds: number[]
      action: 'add' | 'rename' | 'delete'
      tag: string
      oldTag?: string
    }) => {
      const promises = nodeIds.map((id) => {
        const node = savedNodes.find((n) => n.id === id)
        if (!node) return Promise.resolve()

        let newTags = [
          ...(node.tags?.length ? node.tags : node.tag ? [node.tag] : []),
        ]
        if (action === 'add') {
          if (!newTags.includes(tag)) newTags.push(tag)
        } else if (action === 'rename' && oldTag) {
          newTags = newTags.map((t) => (t === oldTag ? tag : t))
        } else if (action === 'delete') {
          newTags = newTags.filter((t) => t !== tag)
        }
        if (newTags.length === 0) newTags = ['手动输入']

        return api.put(`/api/admin/nodes/${id}`, {
          raw_url: node.raw_url,
          node_name: node.node_name,
          protocol: node.protocol,
          parsed_config: node.parsed_config,
          clash_config: node.clash_config,
          enabled: node.enabled,
          tag: newTags[0],
          tags: newTags,
        })
      })
      await Promise.all(promises)
    },
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: ['nodes'] })
      const actionText =
        variables.action === 'add'
          ? '添加'
          : variables.action === 'rename'
            ? '修改'
            : '删除'
      toast.success(
        `成功${actionText} ${variables.nodeIds.length} 个节点的标签`
      )
      setBatchTagInput('')
      setBatchTagSelectedTag(null)
      if (variables.action !== 'delete') {
        setBatchTagDialogOpen(false)
        setSelectedNodeIds(new Set())
      }
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.error || '批量管理标签失败')
    },
  })

  // 批量修改节点名称
  const batchRenameMutation = useMutation({
    mutationFn: async (
      updates: Array<{ node_id: number; new_name: string }>
    ) => {
      const response = await api.post('/api/admin/nodes/batch-rename', {
        updates,
      })
      return response.data
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['nodes'] })
      toast.success(`成功修改 ${data.success} 个节点名称`)
      setBatchRenameDialogOpen(false)
      setSelectedNodeIds(new Set())
      setBatchRenameText('')
      setFindText('')
      setReplaceText('')
      setPrefixText('')
      setSuffixText('')
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.error || '批量修改名称失败')
    },
  })

  const batchDisableSkipCertMutation = useMutation({
    mutationFn: async (nodeIds: number[]) => {
      const response = await api.post(
        '/api/admin/nodes/batch-disable-skip-cert',
        { node_ids: nodeIds }
      )
      return response.data
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['nodes'] })
      toast.success(
        `已关闭 ${data.success} 个节点的证书跳过，跳过 ${data.skipped} 个不适用节点`
      )
      setSelectedNodeIds(new Set())
    },
    onError: (error: any) =>
      toast.error(error.response?.data?.error || '批量关闭证书验证失败'),
  })

  // 选中节点里 clash 配置为 vless 且带 reality-opts 的(REALITY 参数批量配置的候选)
  const realityCandidates = useMemo(
    () =>
      (savedNodes as ParsedNode[]).filter((n) => {
        if (!selectedNodeIds.has(n.id)) return false
        try {
          const cfg = JSON.parse(n.clash_config)
          return (
            cfg?.type?.toLowerCase() === 'vless' &&
            !!cfg['reality-opts'] &&
            typeof cfg['reality-opts'] === 'object'
          )
        } catch {
          return false
        }
      }),
    [savedNodes, selectedNodeIds]
  )

  const updateRealityOptionsMutation = useMutation({
    mutationFn: async () => {
      const response = await api.post(
        '/api/admin/nodes/batch-reality-options',
        {
          node_ids: realityCandidates.map((n) => n.id),
          support_x25519mlkem768: realityMlkemEnabled,
        }
      )
      return response.data
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['nodes'] })
      toast.success(
        `已更新 ${data.success} 个 VLESS REALITY 节点，跳过 ${data.skipped} 个`
      )
      setRealityOptionsDialogOpen(false)
    },
    onError: (error: any) =>
      toast.error(error.response?.data?.error || 'VLESS REALITY 参数修改失败'),
  })

  return {
    input,
    setInput,
    setCurrentTag,
    batchTagDialogOpen,
    setBatchTagDialogOpen,
    batchTagInput,
    setBatchTagInput,
    batchTagSelectedTag,
    setBatchTagSelectedTag,
    tagManageInput,
    setTagManageInput,
    tagManageSelectedTag,
    setTagManageSelectedTag,
    batchRenameDialogOpen,
    setBatchRenameDialogOpen,
    batchRenameText,
    setBatchRenameText,
    realityOptionsDialogOpen,
    setRealityOptionsDialogOpen,
    realityMlkemEnabled,
    setRealityMlkemEnabled,
    findText,
    setFindText,
    replaceText,
    setReplaceText,
    prefixText,
    setPrefixText,
    suffixText,
    setSuffixText,
    batchCreateMutation,
    deleteMutation,
    isDeletingNode,
    clearAllMutation,
    updateNodeTagsMutation,
    batchUpdateTagMutation,
    batchRenameMutation,
    batchDisableSkipCertMutation,
    realityCandidates,
    updateRealityOptionsMutation,
  }
}
export type BatchActions = ReturnType<typeof useBatchActions>
