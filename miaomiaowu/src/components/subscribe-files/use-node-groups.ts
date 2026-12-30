import { useState, useMemo } from 'react'
import { load as parseYAML, dump as dumpYAML } from 'js-yaml'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import {
  validateClashConfig,
  formatValidationIssues,
} from '@/lib/clash-validator'
import {
  renameGroup,
  renameGroupInConfig,
  replaceMissingTargets,
} from '@/lib/rule-target'
import { type SubscribeFile } from '@/components/subscribe-files/model'
import {
  usedProviders,
  applyProxyGroups,
  validateRulesNodes,
} from '@/components/subscribe-files/nodes-config'
import { type FileEditors } from '@/components/subscribe-files/use-file-editors'
import { type FilesOptions } from '@/components/subscribe-files/use-files-options'
import { type FilesState } from '@/components/subscribe-files/use-files-state'

/** 编辑订阅里的代理组,并写回配置 */
export function useNodeGroups(page: FilesState & FilesOptions & FileEditors) {
  const {
    setEditingNodesFile,
    setEditNodesDialogOpen,
    editingNodesFile,
    setConfigContent,
    queryClient,
    EDIT_NODES_DRAFT_KEY_PREFIX,
    configContent,
    nodesConfigQuery,
    proxyGroups,
    proxyProviderConfigs,
    nodesQuery,
    userConfigQuery,
    proxyGroupCategories,
    setProxyGroups,
    groupRenames,
    setGroupRenames,
  } = page

  const [showAllNodes, setShowAllNodes] = useState(true)

  // 缺失节点替换对话框状态
  const [missingNodesDialogOpen, setMissingNodesDialogOpen] = useState(false)
  const [missingNodes, setMissingNodes] = useState<string[]>([])
  const [replacementChoice, setReplacementChoice] = useState<string>('DIRECT')
  const [pendingConfigAfterSave, setPendingConfigAfterSave] = useState('')

  const handleEditNodes = (file: SubscribeFile) => {
    setEditingNodesFile(file)
    setEditNodesDialogOpen(true)
    setShowAllNodes(false)
  }

  // 应用缺失节点替换
  const handleApplyReplacement = async () => {
    try {
      const parsedConfig = parseYAML(pendingConfigAfterSave) as any
      parsedConfig.rules = replaceMissingTargets(
        parsedConfig,
        replacementChoice
      )

      // 转换回YAML
      const finalConfig = dumpYAML(parsedConfig, {
        lineWidth: -1,
        noRefs: true,
      })

      // 保存到文件
      if (editingNodesFile) {
        await api.put(
          `/api/admin/subscribe-files/${encodeURIComponent(editingNodesFile.filename)}/content`,
          {
            content: finalConfig,
          }
        )
      }

      setConfigContent(finalConfig)

      // 更新查询缓存
      queryClient.setQueryData(
        ['nodes-config-content', editingNodesFile?.filename],
        {
          content: finalConfig,
        }
      )
      queryClient.invalidateQueries({ queryKey: ['subscribe-files'] })

      // 关闭替换对话框和编辑节点对话框
      setMissingNodesDialogOpen(false)
      setEditNodesDialogOpen(false)
      if (editingNodesFile) {
        localStorage.removeItem(
          EDIT_NODES_DRAFT_KEY_PREFIX + editingNodesFile.id
        )
      }
      toast.success(`已保存节点配置（缺失节点已替换为 ${replacementChoice}）`)
    } catch (error) {
      const message = error instanceof Error ? error.message : '应用替换失败'
      toast.error(message)
      console.error('应用替换失败:', error)
    }
  }

  const handleSaveNodes = async () => {
    if (!editingNodesFile) return

    // 优先用配置编辑窗口里的内容,没有时用查询数据
    const currentContent = configContent || nodesConfigQuery.data?.content
    if (!currentContent) return

    try {
      let parsed = parseYAML(currentContent) as any
      for (const [from, to] of groupRenames)
        parsed = renameGroupInConfig(parsed, from, to)

      const usedProviderNames = usedProviders(proxyGroups, proxyProviderConfigs)

      // 筛选 MMW 模式的代理集合
      const mmwProviderConfigs = proxyProviderConfigs.filter(
        (c) => usedProviderNames.has(c.name) && c.process_mode === 'mmw'
      )

      // 获取 MMW 节点数据（提前获取，用于保留已有节点）
      const mmwNodesMap: Record<string, { nodes: any[]; prefix: string }> = {}

      for (const config of mmwProviderConfigs) {
        try {
          const resp = await api.get(
            `/api/user/proxy-provider-nodes?id=${config.id}`
          )
          if (resp.data && resp.data.nodes) {
            mmwNodesMap[config.name] = resp.data
          }
        } catch (err) {
          console.error(`获取代理集合 ${config.name} 节点失败:`, err)
        }
      }

      applyProxyGroups(parsed, {
        proxyGroups,
        nodes: nodesQuery.data?.nodes,
        nodeOrder: userConfigQuery.data?.node_order,
        configs: proxyProviderConfigs,
        mmwNodes: mmwNodesMap,
        categories: proxyGroupCategories,
      })

      // 校验配置有效性
      const clashValidationResult = validateClashConfig(parsed)

      if (!clashValidationResult.valid) {
        // 有错误级别的问题，阻止保存
        const errorMessage = formatValidationIssues(
          clashValidationResult.issues
        )
        toast.error('配置校验失败', {
          description: errorMessage,
          duration: 10000,
        })
        console.error('Clash配置校验失败:', clashValidationResult.issues)
        return
      }

      // 如果有自动修复的内容，使用修复后的配置
      if (clashValidationResult.fixedConfig) {
        parsed = clashValidationResult.fixedConfig

        // 显示修复提示
        const warningIssues = clashValidationResult.issues.filter(
          (i) => i.level === 'warning'
        )
        if (warningIssues.length > 0) {
          toast.warning('配置已自动修复', {
            description: formatValidationIssues(warningIssues),
            duration: 8000,
          })
        }
      }

      // 转换回YAML
      const newContent = dumpYAML(parsed, { lineWidth: -1, noRefs: true })

      // 验证 rules 中引用的节点是否都存在
      const validationResult = validateRulesNodes(parsed)
      if (validationResult.missingNodes.length > 0) {
        // 有缺失的节点，显示替换对话框
        setMissingNodes(validationResult.missingNodes)
        setPendingConfigAfterSave(newContent)
        setMissingNodesDialogOpen(true)
      } else {
        // 没有缺失节点，直接保存到文件
        await api.put(
          `/api/admin/subscribe-files/${encodeURIComponent(editingNodesFile.filename)}/content`,
          {
            content: newContent,
          }
        )
        setConfigContent(newContent)
        queryClient.setQueryData(
          ['nodes-config-content', editingNodesFile?.filename],
          {
            content: newContent,
          }
        )
        queryClient.invalidateQueries({ queryKey: ['subscribe-files'] })
        setEditNodesDialogOpen(false)
        if (editingNodesFile) {
          localStorage.removeItem(
            EDIT_NODES_DRAFT_KEY_PREFIX + editingNodesFile.id
          )
        }
        toast.success('已保存节点配置')
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '应用配置失败'
      toast.error(message)
      console.error('应用节点配置失败:', error)
    }
  }

  const handleRemoveNodeFromGroup = (groupName: string, nodeIndex: number) => {
    const updatedGroups = proxyGroups.map((group) => {
      if (group.name === groupName) {
        return {
          ...group,
          proxies: group.proxies.filter((_, idx) => idx !== nodeIndex),
        }
      }
      return group
    })
    setProxyGroups(updatedGroups)
  }

  // 删除整个代理组
  const handleRemoveGroup = (groupName: string) => {
    setProxyGroups((groups) => {
      // 先过滤掉要删除的组
      const filteredGroups = groups.filter((group) => group.name !== groupName)

      // 从所有剩余组的 proxies 列表中移除对被删除组的引用
      return filteredGroups.map((group) => ({
        ...group,
        proxies: group.proxies.filter((proxy) => proxy !== groupName),
      }))
    })
  }

  // 处理代理组改名。规则在保存时才改,中途取消就不会留下改了一半的配置
  const handleRenameGroup = (oldName: string, newName: string) => {
    setProxyGroups((groups) => renameGroup(groups, oldName, newName))
    setGroupRenames((renames) => [...renames, [oldName, newName]])
  }

  // 计算可用节点（按节点管理的排序顺序）
  const availableNodes = useMemo(() => {
    if (!nodesQuery.data?.nodes) return []

    // 先按 node_order 排序节点
    const nodeOrder = userConfigQuery.data?.node_order || []
    const orderMap = new Map<number, number>()
    nodeOrder.forEach((id, index) => orderMap.set(id, index))

    const sortedNodes = [...nodesQuery.data.nodes].sort((a, b) => {
      const aOrder = orderMap.get(a.id) ?? Infinity
      const bOrder = orderMap.get(b.id) ?? Infinity
      return aOrder - bOrder
    })

    const allNodeNames = sortedNodes.map((n) => n.node_name)

    if (showAllNodes) {
      return allNodeNames
    }

    // 获取所有代理组中已使用的节点
    const usedNodes = new Set<string>()
    proxyGroups.forEach((group) => {
      group.proxies.forEach((proxy) => usedNodes.add(proxy))
    })

    // 只返回未使用的节点
    return allNodeNames.filter((name) => !usedNodes.has(name))
  }, [
    nodesQuery.data,
    proxyGroups,
    showAllNodes,
    userConfigQuery.data?.node_order,
  ])

  // 处理编辑节点对话框关闭
  const handleEditNodesDialogOpenChange = (open: boolean) => {
    if (!open) {
      // 先关闭对话框
      setEditNodesDialogOpen(false)

      // 延迟重置数据，避免用户看到复位动画
      setTimeout(() => {
        // 关闭时重新加载原始数据
        if (nodesConfigQuery.data?.content) {
          try {
            const parsed = parseYAML(nodesConfigQuery.data.content) as any
            if (parsed && parsed['proxy-groups']) {
              // 保留代理组的所有原始属性
              const groups = parsed['proxy-groups'].map((group: any) => ({
                ...group, // 保留所有原始属性
                name: group.name || '',
                type: group.type || '',
                proxies: Array.isArray(group.proxies) ? group.proxies : [],
              }))
              setProxyGroups(groups)
            }
          } catch (error) {
            console.error('重新加载配置失败:', error)
          }
        }
        setEditingNodesFile(null)
        setShowAllNodes(false)
      }, 200)
    } else {
      setEditNodesDialogOpen(open)
    }
  }

  return {
    showAllNodes,
    setShowAllNodes,
    missingNodesDialogOpen,
    setMissingNodesDialogOpen,
    missingNodes,
    replacementChoice,
    setReplacementChoice,
    pendingConfigAfterSave,
    handleEditNodes,
    handleApplyReplacement,
    handleSaveNodes,
    handleRemoveNodeFromGroup,
    handleRemoveGroup,
    handleRenameGroup,
    availableNodes,
    handleEditNodesDialogOpenChange,
  }
}
