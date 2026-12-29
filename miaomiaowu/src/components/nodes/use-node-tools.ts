import { useState, useCallback } from 'react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import URI_Producer from '@/lib/substore/producers/uri'
import { type TempNode, type ParsedNode } from '@/components/nodes/model'
import { type NodeEdit } from '@/components/nodes/use-node-edit'

/** 复制 URI、TCPing、域名解析成 IP */
export function useNodeTools(page: NodeEdit) {
  const {
    setResolvingIpFor,
    resolveIpMutation,
    updateNodeServerMutation,
    setIpMenuState,
  } = page

  const [tempNodes, setTempNodes] = useState<TempNode[]>([])

  // URI 复制状态
  const [uriDialogOpen, setUriDialogOpen] = useState(false)
  const [uriContent, setUriContent] = useState<string>('')

  // TCPing 测试状态
  const [tcpingResults, setTcpingResults] = useState<
    Record<
      string,
      { success: boolean; latency: number; error?: string; loading?: boolean }
    >
  >({})
  const [tcpingNodeId, setTcpingNodeId] = useState<string | null>(null)

  // 复制 URI 到剪贴板
  const handleCopyUri = useCallback(async (node: ParsedNode) => {
    if (!node.clash_config) return

    try {
      // 解析 Clash 配置
      const clashConfig = JSON.parse(node.clash_config)

      // 使用 URI producer 转换为 URI
      const producer = URI_Producer()
      const uri = producer.produce(clashConfig)

      // 尝试复制到剪贴板
      try {
        await navigator.clipboard.writeText(uri)
        toast.success('URI 已复制到剪贴板')
      } catch {
        // 复制失败，显示手动复制对话框
        setUriContent(uri)
        setUriDialogOpen(true)
      }
    } catch (error) {
      toast.error(
        '生成 URI 失败: ' +
          (error instanceof Error ? error.message : String(error))
      )
    }
  }, [])

  // 处理 TCPing 测试
  const handleTcping = async (node: TempNode) => {
    if (!node.parsed?.server || !node.parsed?.port) return

    const nodeKey = node.isSaved ? String(node.dbId) : node.id
    setTcpingNodeId(nodeKey)
    setTcpingResults((prev) => ({
      ...prev,
      [nodeKey]: { success: false, latency: 0, loading: true },
    }))

    try {
      const result = await api.post('/api/admin/tcping', {
        host: node.parsed.server,
        port: node.parsed.port,
        timeout: 5000,
      })

      setTcpingResults((prev) => ({
        ...prev,
        [nodeKey]: {
          success: result.data.success,
          latency: result.data.latency,
          error: result.data.error,
          loading: false,
        },
      }))
    } catch (error) {
      setTcpingResults((prev) => ({
        ...prev,
        [nodeKey]: {
          success: false,
          latency: 0,
          error: error instanceof Error ? error.message : '测试失败',
          loading: false,
        },
      }))
    } finally {
      setTcpingNodeId(null)
    }
  }

  // 处理IP解析
  const handleResolveIp = async (node: TempNode) => {
    if (!node.parsed?.server) return

    const nodeKey = node.isSaved ? String(node.dbId) : node.id
    setResolvingIpFor(nodeKey)

    try {
      const result = await resolveIpMutation.mutateAsync(node.parsed.server)

      if (result.ips.length === 0) {
        toast.error('未解析到IP地址')
        setResolvingIpFor(null)
        return
      }

      if (result.ips.length === 1) {
        // 只有一个IP，直接更新
        if (node.isSaved && node.dbId) {
          // 已保存的节点，调用API更新
          updateNodeServerMutation.mutate({
            nodeId: node.dbId,
            server: result.ips[0],
          })
        } else {
          // 未保存的节点，更新临时节点列表
          updateTempNodeServer(node.id, result.ips[0])
          setResolvingIpFor(null)
        }
      } else {
        // 多个IP，显示菜单让用户选择
        setIpMenuState({ nodeId: nodeKey, ips: result.ips })
        setResolvingIpFor(null)
      }
    } catch {
      // Error already handled by mutation
    }
  }

  // 更新临时节点的服务器地址
  const updateTempNodeServer = (nodeId: string, server: string) => {
    setTempNodes((prev) =>
      prev.map((n) => {
        if (n.id !== nodeId) return n

        // 如果还没有保存原始服务器地址，则保存当前的
        const originalServer = n.originalServer || n.parsed?.server

        // 更新 parsed 配置
        const updatedParsed = n.parsed ? { ...n.parsed, server } : n.parsed

        // 更新 clash 配置
        const updatedClash = n.clash ? { ...n.clash, server } : n.clash

        return {
          ...n,
          parsed: updatedParsed,
          clash: updatedClash,
          originalServer,
        }
      })
    )
    toast.success('服务器地址已更新')
  }

  // 恢复临时节点的原始服务器地址
  const restoreTempNodeServer = (nodeId: string) => {
    setTempNodes((prev) =>
      prev.map((n) => {
        if (n.id !== nodeId || !n.originalServer) return n

        // 恢复到原始服务器地址
        const updatedParsed = n.parsed
          ? { ...n.parsed, server: n.originalServer }
          : n.parsed
        const updatedClash = n.clash
          ? { ...n.clash, server: n.originalServer }
          : n.clash

        return {
          ...n,
          parsed: updatedParsed,
          clash: updatedClash,
          originalServer: undefined, // 清除原始服务器地址标记
        }
      })
    )
    toast.success('已恢复原始服务器地址')
  }

  return {
    tempNodes,
    setTempNodes,
    uriDialogOpen,
    setUriDialogOpen,
    uriContent,
    tcpingResults,
    setTcpingResults,
    tcpingNodeId,
    handleCopyUri,
    handleTcping,
    handleResolveIp,
    updateTempNodeServer,
    restoreTempNodeServer,
  }
}
export type NodeTools = ReturnType<typeof useNodeTools>
