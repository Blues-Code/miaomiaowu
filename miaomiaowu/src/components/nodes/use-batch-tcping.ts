import { useState } from 'react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { type NodeFilters } from '@/components/nodes/use-node-filters'
import { type NodeTools } from '@/components/nodes/use-node-tools'
import { type NodesState } from '@/components/nodes/use-nodes-state'

/** 对选中或当前筛选出的节点批量 TCPing */
export function useBatchTcping(page: NodesState & NodeTools & NodeFilters) {
  const { selectedNodeIds, deferredFilteredNodes, setTcpingResults } = page

  // 批量 TCPing 测试状态
  const [batchTcpingLoading, setBatchTcpingLoading] = useState(false)

  // 批量 TCPing 测试选中的节点
  const handleBatchTcping = async () => {
    if (selectedNodeIds.size === 0) {
      toast.error('请先选择要测试的节点')
      return
    }

    // 获取选中的节点
    const selectedNodes = deferredFilteredNodes.filter(
      (node) =>
        node.isSaved &&
        node.dbId &&
        selectedNodeIds.has(node.dbId) &&
        node.parsed?.server &&
        node.parsed?.port
    )

    if (selectedNodes.length === 0) {
      toast.error('没有可测试的节点')
      return
    }

    setBatchTcpingLoading(true)

    // 设置所有选中节点为加载状态
    const loadingState: Record<
      string,
      { success: boolean; latency: number; loading: boolean }
    > = {}
    selectedNodes.forEach((node) => {
      const nodeKey = String(node.dbId)
      loadingState[nodeKey] = { success: false, latency: 0, loading: true }
    })
    setTcpingResults((prev) => ({ ...prev, ...loadingState }))

    try {
      // 构建批量请求
      const requests = selectedNodes.map((node) => ({
        host: node.parsed!.server,
        port: node.parsed!.port,
        timeout: 5000,
      }))

      const result = await api.post('/api/admin/tcping/batch', requests)

      // 更新结果
      const newResults: Record<
        string,
        { success: boolean; latency: number; error?: string; loading: boolean }
      > = {}
      selectedNodes.forEach((node, index) => {
        const nodeKey = String(node.dbId)
        const response = result.data[index]
        newResults[nodeKey] = {
          success: response.success,
          latency: response.latency,
          error: response.error,
          loading: false,
        }
      })
      setTcpingResults((prev) => ({ ...prev, ...newResults }))

      // 统计结果
      const successCount = result.data.filter(
        (r: { success: boolean }) => r.success
      ).length
      toast.success(
        `测试完成: ${successCount}/${selectedNodes.length} 个节点连通`
      )
    } catch (error: unknown) {
      // 提取后端错误信息
      const axiosError = error as { response?: { data?: { error?: string } } }
      const errorMessage =
        axiosError.response?.data?.error ||
        (error instanceof Error ? error.message : '测试失败')

      // 所有节点标记为失败
      const errorResults: Record<
        string,
        { success: boolean; latency: number; error: string; loading: boolean }
      > = {}
      selectedNodes.forEach((node) => {
        const nodeKey = String(node.dbId)
        errorResults[nodeKey] = {
          success: false,
          latency: 0,
          error: errorMessage,
          loading: false,
        }
      })
      setTcpingResults((prev) => ({ ...prev, ...errorResults }))
      toast.error(errorMessage)
    } finally {
      setBatchTcpingLoading(false)
    }
  }

  return { batchTcpingLoading, handleBatchTcping }
}
