import { useState, useCallback } from 'react'
import { useMutation } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { type ClashProxy, type ProxyNode } from '@/lib/proxy-types'
import {
  type TempNode,
  resolveNodeNamePrefix,
  applyNodeNamePrefix,
  cloneProxyWithName,
  parseYAMLProxies,
  type DisplayNode,
} from '@/components/nodes/model'
import { type BatchActions } from '@/components/nodes/use-batch-actions'
import { type NodeEdit } from '@/components/nodes/use-node-edit'
import { type NodeTools } from '@/components/nodes/use-node-tools'
import { type NodesData } from '@/components/nodes/use-nodes-data'
import { type NodesState } from '@/components/nodes/use-nodes-state'

/** 解析手动输入或订阅内容并保存成节点 */
export function useNodeImport(
  page: NodesState & NodesData & NodeEdit & NodeTools & BatchActions
) {
  const {
    subscriptionTag,
    nodeNamePrefixTouchedRef,
    nodeNamePrefix,
    setTempNodes,
    setCurrentTag,
    setSubscriptionTag,
    queryClient,
    input,
    manualTag,
    tempNodes,
    batchCreateMutation,
    deleteMutation,
    setEditingNode,
    updateNodeNameMutation,
    editingNode,
    clearAllMutation,
    subscriptionUrl,
    userAgent,
    customUserAgent,
    fetchSkipCertVerify,
  } = page

  // 是否给导入节点强制写 skip-cert-verify（默认关，不污染节点原配置；不持久化）
  const [forceNodeSkipCert, setForceNodeSkipCert] = useState<boolean>(false)

  // 订阅导入：定时自动更新
  const [subscriptionAutoUpdate, setSubscriptionAutoUpdate] = useState(false)
  const [subscriptionUpdateInterval, setSubscriptionUpdateInterval] =
    useState<number>(60)

  // 从订阅获取节点
  const fetchSubscriptionMutation = useMutation({
    mutationFn: async ({
      url,
      userAgent,
      fetchSkipCertVerify,
      forceNodeSkipCert,
    }: {
      url: string
      userAgent: string
      fetchSkipCertVerify: boolean
      forceNodeSkipCert: boolean
      autoUpdate: boolean
      updateIntervalMinutes: number
    }) => {
      const response = await api.post('/api/admin/nodes/fetch-subscription', {
        url,
        user_agent: userAgent,
        fetch_skip_cert_verify: fetchSkipCertVerify,
        force_node_skip_cert: forceNodeSkipCert,
      })
      return response.data as {
        proxies?: ClashProxy[]
        count: number
        suggested_tag?: string
      }
    },
    onSuccess: async (data, variables) => {
      // 优先使用后端返回的 suggested_tag（从 Content-Disposition 提取）
      // 其次使用 URL hostname
      let defaultTag = data.suggested_tag || ''
      if (!defaultTag) {
        try {
          const urlObj = new URL(variables.url)
          defaultTag = urlObj.hostname || '外部订阅'
        } catch {
          defaultTag = '外部订阅'
        }
      }

      let parsed: TempNode[] = []

      // 优先使用用户输入的标签，如果没有则使用 defaultTag（从 Content-Disposition 提取或域名）
      const finalTag = subscriptionTag.trim() || defaultTag
      const namePrefix = resolveNodeNamePrefix(
        nodeNamePrefixTouchedRef.current,
        nodeNamePrefix,
        finalTag
      )

      if (data.proxies) {
        // 后端已统一解析(v2ray / clash 均返回 proxies),并按 force_node_skip_cert 处理过证书字段，前端直接消费
        parsed = data.proxies.map((clashNode) => {
          // 先展开原始字段，再用默认值兜底缺失的必填字段（顺序反了默认值会被覆盖）
          const proxyNode: ProxyNode = {
            ...clashNode,
            name: clashNode.name || '未知',
            type: clashNode.type || 'unknown',
            server: clashNode.server || '',
            port: clashNode.port || 0,
          }
          const name = applyNodeNamePrefix(namePrefix, proxyNode.name || '未知')
          const parsedProxy = cloneProxyWithName(proxyNode, name)
          const clashProxy = cloneProxyWithName(clashNode, name)

          return {
            id: Math.random().toString(36).substring(7),
            rawUrl: variables.url,
            name,
            parsed: parsedProxy,
            clash: clashProxy,
            enabled: true,
            tag: subscriptionTag.trim() || defaultTag,
          }
        })
      }

      setTempNodes(parsed)
      setCurrentTag('subscription') // 订阅导入

      // 如果用户没有设置标签，自动使用 suggested_tag 或服务器地址作为标签
      if (!subscriptionTag.trim()) {
        setSubscriptionTag(defaultTag)
      }

      toast.success(`成功导入 ${parsed.length} 个节点`)

      // 保存外部订阅链接
      try {
        await api.post('/api/user/external-subscriptions', {
          name: finalTag,
          url: variables.url,
          user_agent: variables.userAgent, // 保存 User-Agent
          auto_update: variables.autoUpdate,
          update_interval_minutes: variables.updateIntervalMinutes,
          skip_cert_verify: Boolean(variables.fetchSkipCertVerify),
          name_prefix: namePrefix,
        })
        // 刷新外部订阅列表和流量数据
        queryClient.invalidateQueries({ queryKey: ['external-subscriptions'] })
        queryClient.invalidateQueries({ queryKey: ['traffic-summary'] })
      } catch (error) {
        // 如果保存失败（比如已经存在），忽略错误
        console.log('保存外部订阅链接失败（可能已存在）:', error)
      }
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.error || '获取订阅失败')
    },
  })

  const handleParse = async () => {
    const parsed: TempNode[] = []

    // yaml 格式（本地解析）
    const yamlProxies = parseYAMLProxies(input)
    if (yamlProxies && yamlProxies.length > 0) {
      for (const clashNode of yamlProxies) {
        if (forceNodeSkipCert) clashNode['skip-cert-verify'] = true
        // 先展开原始字段，再用默认值兜底缺失的必填字段（顺序反了默认值会被覆盖）
        const proxyNode: ProxyNode = {
          ...clashNode,
          name: clashNode.name || '未知',
          type: clashNode.type || 'unknown',
          server: clashNode.server || '',
          port: clashNode.port || 0,
        }
        const name = proxyNode.name || '未知'
        parsed.push({
          id: Math.random().toString(36).substring(7),
          rawUrl: '', // YAML 格式没有原始 URL
          name,
          parsed: cloneProxyWithName(proxyNode, name),
          clash: cloneProxyWithName(clashNode, name),
          enabled: true,
          tag: manualTag.trim() || '手动输入',
        })
      }
      setTempNodes(parsed)
      setCurrentTag('manual')
      toast.success(`成功解析 ${parsed.length} 个节点`)
      return
    }

    // 逐行：URI 行与 Surge INI 行(含 snell)统一交后端 proxyparser 解析
    const lines = input
      .split('\n')
      .map((l) => l.trim())
      .filter(
        (l) =>
          l && !l.startsWith('#') && !l.startsWith(';') && !l.startsWith('[')
      )
    const uriLines: string[] = lines.filter(
      (l) => l.includes('://') || l.includes('=')
    )

    // 统一交后端解析
    if (uriLines.length > 0) {
      try {
        const resp = await api.post('/api/admin/nodes/parse-uris', {
          content: uriLines.join('\n'),
          force_node_skip_cert: forceNodeSkipCert,
        })
        const data = resp.data as { proxies?: ClashProxy[] }
        for (const clashNode of data.proxies || []) {
          // 先展开原始字段，再用默认值兜底缺失的必填字段（顺序反了默认值会被覆盖）
          const proxyNode: ProxyNode = {
            ...clashNode,
            name: clashNode.name || '未知',
            type: clashNode.type || 'unknown',
            server: clashNode.server || '',
            port: clashNode.port || 0,
          }
          const name = proxyNode.name || '未知'
          parsed.push({
            id: Math.random().toString(36).substring(7),
            rawUrl: '',
            name,
            parsed: cloneProxyWithName(proxyNode, name),
            clash: cloneProxyWithName(clashNode, name),
            enabled: true,
            tag: manualTag.trim() || '手动输入',
          })
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        toast.error(`URI 解析失败: ${msg}`)
      }
    }

    setTempNodes(parsed)
    setCurrentTag('manual') // 手动输入
    if (parsed.length > 0) {
      toast.success(`成功解析 ${parsed.length} 个节点`)
    } else {
      toast.error('未能解析任何有效节点')
    }
  }

  const handleSave = () => {
    if (tempNodes.length === 0) {
      toast.error('没有可保存的节点')
      return
    }
    batchCreateMutation.mutate(tempNodes)
  }

  const mutateDelete = deleteMutation.mutate
  const handleDelete = useCallback(
    (id: number) => {
      mutateDelete(id)
    },
    [mutateDelete]
  )

  const handleDeleteTemp = useCallback(
    (id: string) => {
      setTempNodes((prev) => prev.filter((node) => node.id !== id))
      toast.success('已移除临时节点')
    },
    [setTempNodes]
  )

  const handleNameEditStart = useCallback(
    (node: DisplayNode) => {
      setEditingNode({ id: node.id, value: node.name })
    },
    [setEditingNode]
  )

  const handleNameEditChange = useCallback(
    (value: string) => {
      setEditingNode((prev) => (prev ? { ...prev, value } : prev))
    },
    [setEditingNode]
  )

  const handleNameEditCancel = useCallback(() => {
    setEditingNode(null)
  }, [setEditingNode])

  const mutateNodeName = updateNodeNameMutation.mutate
  const handleNameEditSubmit = useCallback(
    (node: DisplayNode) => {
      if (!editingNode) return
      const trimmed = editingNode.value.trim()
      if (!trimmed) {
        toast.error('节点名称不能为空')
        return
      }
      if (trimmed === node.name) {
        setEditingNode(null)
        return
      }

      if (node.isSaved) {
        mutateNodeName({ id: node.dbId, name: trimmed })
        return
      }

      setTempNodes((prev) =>
        prev.map((item) => {
          if (item.id !== node.id) return item
          return {
            ...item,
            name: trimmed,
            parsed: cloneProxyWithName(item.parsed, trimmed),
            clash: cloneProxyWithName(item.clash, trimmed),
          }
        })
      )
      toast.success('已更新临时节点名称')
      setEditingNode(null)
    },
    [editingNode, mutateNodeName, setEditingNode, setTempNodes]
  )

  const handleClearAll = () => {
    clearAllMutation.mutate()
  }

  const handleFetchSubscription = () => {
    if (!subscriptionUrl.trim()) {
      toast.error('请输入订阅链接')
      return
    }

    // 确定使用哪个 User-Agent
    const finalUserAgent =
      userAgent === '手动输入' ? customUserAgent : userAgent

    if (userAgent === '手动输入' && !customUserAgent.trim()) {
      toast.error('请输入自定义 User-Agent')
      return
    }

    fetchSubscriptionMutation.mutate({
      url: subscriptionUrl,
      userAgent: finalUserAgent,
      fetchSkipCertVerify,
      forceNodeSkipCert,
      autoUpdate: subscriptionAutoUpdate,
      updateIntervalMinutes: subscriptionUpdateInterval,
    })
  }

  return {
    forceNodeSkipCert,
    setForceNodeSkipCert,
    subscriptionAutoUpdate,
    setSubscriptionAutoUpdate,
    subscriptionUpdateInterval,
    setSubscriptionUpdateInterval,
    fetchSubscriptionMutation,
    handleParse,
    handleSave,
    handleDelete,
    handleDeleteTemp,
    handleNameEditStart,
    handleNameEditChange,
    handleNameEditCancel,
    handleNameEditSubmit,
    handleClearAll,
    handleFetchSubscription,
  }
}
