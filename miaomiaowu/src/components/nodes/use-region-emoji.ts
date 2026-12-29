import { useState, useCallback } from 'react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import {
  hasRegionEmoji,
  getIPCountryCode,
  countryCodeToFlag,
  stripFlagEmoji,
} from '@/lib/country-flag'
import {
  type ParsedNode,
  isIpAddress,
  updateConfigName,
} from '@/components/nodes/model'
import { type NodesData } from '@/components/nodes/use-nodes-data'
import { type NodesState } from '@/components/nodes/use-nodes-state'

/** 给节点加地区标记;清理重复节点 */
export function useRegionEmoji(page: NodesState & NodesData) {
  const { selectedNodeIds, savedNodes, queryClient } = page
  // 单个节点模式

  // 添加地区 emoji 状态
  const [addingRegionEmoji, setAddingRegionEmoji] = useState(false)
  const [addingEmojiForNode, setAddingEmojiForNode] = useState<number | null>(
    null
  )

  // 删除重复节点状态
  const [duplicateDialogOpen, setDuplicateDialogOpen] = useState(false)
  const [duplicateGroups, setDuplicateGroups] = useState<
    Array<{ config: string; nodes: ParsedNode[] }>
  >([])
  const [deletingDuplicates, setDeletingDuplicates] = useState(false)

  // 批量添加地区 emoji
  const handleAddRegionEmoji = useCallback(async () => {
    const nodeIds = Array.from(selectedNodeIds)
    if (nodeIds.length === 0) {
      toast.error('请先选择节点')
      return
    }

    setAddingRegionEmoji(true)
    let successCount = 0
    let skipCount = 0
    let failCount = 0

    try {
      for (const nodeId of nodeIds) {
        const node = savedNodes.find((n) => n.id === nodeId)
        if (!node) continue

        // 检查节点名称是否已有 emoji 前缀
        if (hasRegionEmoji(node.node_name)) {
          skipCount++
          continue
        }

        try {
          // 获取 server 地址
          let parsedConfig
          try {
            parsedConfig = JSON.parse(node.parsed_config)
          } catch {
            failCount++
            continue
          }

          const server = parsedConfig?.server
          if (!server) {
            failCount++
            continue
          }

          let ip = server

          // 如果是域名，先解析为 IP（优先 IPv4）
          if (!isIpAddress(server)) {
            try {
              const dnsResult = await api.get(
                `/api/dns/resolve?hostname=${encodeURIComponent(server)}`
              )
              const ips = dnsResult.data?.ips || []
              if (ips.length === 0) {
                failCount++
                continue
              }
              // 优先使用 IPv4（DNS 接口已经排序好）
              ip = ips[0]
            } catch {
              failCount++
              continue
            }
          }

          // 获取 IP 地理位置
          const countryCode = await getIPCountryCode(ip)
          if (!countryCode) {
            failCount++
            continue
          }

          // 转换为旗帜 emoji
          const flag = countryCodeToFlag(countryCode)
          if (!flag) {
            failCount++
            continue
          }

          // 更新节点名称
          const newName = `${flag} ${node.node_name}`
          const updatedParsedConfig = updateConfigName(
            node.parsed_config,
            newName
          )
          const updatedClashConfig = updateConfigName(
            node.clash_config,
            newName
          )

          await api.put(`/api/admin/nodes/${nodeId}`, {
            raw_url: node.raw_url,
            node_name: newName,
            protocol: node.protocol,
            parsed_config: updatedParsedConfig,
            clash_config: updatedClashConfig,
            enabled: node.enabled,
            tag: node.tag,
            tags: node.tags || [node.tag],
          })

          successCount++
        } catch (error) {
          console.error(`Failed to add emoji for node ${nodeId}:`, error)
          failCount++
        }
      }

      // 刷新节点列表
      queryClient.invalidateQueries({ queryKey: ['nodes'] })

      // 显示结果
      if (successCount > 0 && failCount === 0 && skipCount === 0) {
        toast.success(`成功为 ${successCount} 个节点添加地区 emoji`)
      } else {
        const parts = []
        if (successCount > 0) parts.push(`成功 ${successCount}`)
        if (skipCount > 0) parts.push(`跳过 ${skipCount} (已有emoji)`)
        if (failCount > 0) parts.push(`失败 ${failCount}`)
        toast.info(parts.join('，'))
      }
    } finally {
      setAddingRegionEmoji(false)
    }
  }, [selectedNodeIds, savedNodes, queryClient])

  // 为单个节点添加地区 emoji
  const handleAddSingleNodeEmoji = useCallback(
    async (nodeId: number) => {
      const node = savedNodes.find((n) => n.id === nodeId)
      if (!node) return

      setAddingEmojiForNode(nodeId)

      try {
        // 获取 server 地址
        let parsedConfig
        try {
          parsedConfig = JSON.parse(node.parsed_config)
        } catch {
          toast.error('无法解析节点配置')
          return
        }

        const server = parsedConfig?.server
        if (!server) {
          toast.error('节点配置中没有 server 地址')
          return
        }

        let ip = server

        // 如果是域名，先解析为 IP（优先 IPv4）
        if (!isIpAddress(server)) {
          try {
            const dnsResult = await api.get(
              `/api/dns/resolve?hostname=${encodeURIComponent(server)}`
            )
            const ips = dnsResult.data?.ips || []
            if (ips.length === 0) {
              toast.error('DNS 解析失败')
              return
            }
            ip = ips[0]
          } catch {
            toast.error('DNS 解析失败')
            return
          }
        }

        // 获取 IP 地理位置
        const countryCode = await getIPCountryCode(ip)
        if (!countryCode) {
          toast.error('获取地理位置失败')
          return
        }

        // 转换为旗帜 emoji
        const flag = countryCodeToFlag(countryCode)
        if (!flag) {
          toast.error('无法生成旗帜 emoji')
          return
        }

        // 更新节点名称（先去除已有国旗 emoji）
        const baseName = stripFlagEmoji(node.node_name)
        const newName = `${flag} ${baseName}`
        const updatedParsedConfig = updateConfigName(
          node.parsed_config,
          newName
        )
        const updatedClashConfig = updateConfigName(node.clash_config, newName)

        await api.put(`/api/admin/nodes/${nodeId}`, {
          raw_url: node.raw_url,
          node_name: newName,
          protocol: node.protocol,
          parsed_config: updatedParsedConfig,
          clash_config: updatedClashConfig,
          enabled: node.enabled,
          tag: node.tag,
          tags: node.tags || [node.tag],
        })

        queryClient.invalidateQueries({ queryKey: ['nodes'] })
        toast.success('已添加地区 emoji')
      } catch (error) {
        console.error('Failed to add emoji:', error)
        const reason = (error as { response?: { data?: { error?: string } } })
          .response?.data?.error
        toast.error(reason || '添加 emoji 失败')
      } finally {
        setAddingEmojiForNode(null)
      }
    },
    [savedNodes, queryClient]
  )

  // 手动选择国旗 emoji
  const handleSetNodeFlag = useCallback(
    async (nodeId: number, flag: string) => {
      const node = savedNodes.find((n) => n.id === nodeId)
      if (!node) return

      setAddingEmojiForNode(nodeId)
      try {
        const baseName = stripFlagEmoji(node.node_name)
        const newName = `${flag} ${baseName}`
        const updatedParsedConfig = updateConfigName(
          node.parsed_config,
          newName
        )
        const updatedClashConfig = updateConfigName(node.clash_config, newName)

        await api.put(`/api/admin/nodes/${nodeId}`, {
          raw_url: node.raw_url,
          node_name: newName,
          protocol: node.protocol,
          parsed_config: updatedParsedConfig,
          clash_config: updatedClashConfig,
          enabled: node.enabled,
          tag: node.tag,
          tags: node.tags || [node.tag],
        })

        queryClient.invalidateQueries({ queryKey: ['nodes'] })
        toast.success('已设置国旗 emoji')
      } catch (error) {
        console.error('Failed to set flag emoji:', error)
        toast.error('设置国旗 emoji 失败')
      } finally {
        setAddingEmojiForNode(null)
      }
    },
    [savedNodes, queryClient]
  )

  // 删除重复节点（保留每组的第一个）
  const handleDeleteDuplicates = useCallback(async () => {
    if (duplicateGroups.length === 0) return

    // 收集所有要删除的节点 ID（每组保留第一个，删除其余）
    const nodeIdsToDelete: number[] = []
    for (const group of duplicateGroups) {
      // 按创建时间排序，保留最早创建的
      const sortedNodes = [...group.nodes].sort(
        (a, b) =>
          new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
      )
      // 跳过第一个，删除其余
      for (let i = 1; i < sortedNodes.length; i++) {
        nodeIdsToDelete.push(sortedNodes[i].id)
      }
    }

    if (nodeIdsToDelete.length === 0) {
      toast.info('没有需要删除的节点')
      return
    }

    setDeletingDuplicates(true)
    try {
      await api.post('/api/admin/nodes/batch-delete', {
        node_ids: nodeIdsToDelete,
      })
      queryClient.invalidateQueries({ queryKey: ['nodes'] })
      toast.success(`成功删除 ${nodeIdsToDelete.length} 个重复节点`)
      setDuplicateDialogOpen(false)
      setDuplicateGroups([])
    } catch (error: any) {
      toast.error(error.response?.data?.error || '删除失败')
    } finally {
      setDeletingDuplicates(false)
    }
  }, [duplicateGroups, queryClient])

  return {
    addingRegionEmoji,
    addingEmojiForNode,
    duplicateDialogOpen,
    setDuplicateDialogOpen,
    duplicateGroups,
    setDuplicateGroups,
    deletingDuplicates,
    handleAddRegionEmoji,
    handleAddSingleNodeEmoji,
    handleSetNodeFlag,
    handleDeleteDuplicates,
  }
}
