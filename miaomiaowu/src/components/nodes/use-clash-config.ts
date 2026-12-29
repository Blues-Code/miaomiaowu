import { useState, useRef, useCallback, useEffect } from 'react'
import { dump as dumpYAML, load as parseYAML } from 'js-yaml'
import { type ClashProxy } from '@/lib/proxy-types'
import {
  type ParsedNode,
  type TempNode,
  reorderProxyConfig,
  CLASH_DRAFT_KEY_PREFIX,
} from '@/components/nodes/model'
import { type NodeEdit } from '@/components/nodes/use-node-edit'

/** 编辑节点的 Clash 配置,含未保存草稿的恢复 */
export function useClashConfig(page: NodeEdit) {
  const { setClashDialogOpen, updateClashConfigMutation, clashDialogOpen } =
    page

  const [editingClashConfig, setEditingClashConfig] = useState<{
    nodeId: number
    config: string
  } | null>(null)
  const [clashConfigError, setClashConfigError] = useState<string>('')
  const [jsonErrorLines, setJsonErrorLines] = useState<number[]>([])
  const [configFormat, setConfigFormat] = useState<'json' | 'yaml'>(
    () =>
      (localStorage.getItem('nodeConfigFormat') as 'json' | 'yaml') || 'json'
  )
  const [isClashDraftRecoveryOpen, setIsClashDraftRecoveryOpen] =
    useState(false)
  const pendingClashDraftRef = useRef<any>(null)
  const clashConfigOriginalRef = useRef<string>('')

  // 处理 Clash 配置编辑（支持已保存节点和临时节点）
  const handleEditClashConfig = useCallback(
    (node: ParsedNode | TempNode) => {
      // 对于已保存节点，使用 clash_config 字段
      // 对于临时节点，使用 clash 对象
      const clashConfig =
        'clash_config' in node
          ? node.clash_config
          : node.clash
            ? JSON.stringify(node.clash)
            : null

      if (!clashConfig) return

      const nodeId = 'id' in node && typeof node.id === 'number' ? node.id : -1

      // 根据当前格式偏好格式化
      const fmt =
        (localStorage.getItem('nodeConfigFormat') as 'json' | 'yaml') || 'json'
      let formatted: string
      try {
        // 重排 key: name/type/server/port 置顶 (复用 reorderProxyConfig)
        const parsed = reorderProxyConfig(JSON.parse(clashConfig))
        formatted =
          fmt === 'yaml'
            ? dumpYAML(parsed, { indent: 2, lineWidth: -1, noRefs: true })
            : JSON.stringify(parsed, null, 2)
      } catch {
        formatted = clashConfig
      }

      clashConfigOriginalRef.current = formatted
      setEditingClashConfig({ nodeId, config: formatted })
      setClashConfigError('')
      setJsonErrorLines([])
      setClashDialogOpen(true)

      // Check for local draft
      if (nodeId !== -1) {
        const draftJson = localStorage.getItem(CLASH_DRAFT_KEY_PREFIX + nodeId)
        if (draftJson) {
          try {
            const draft = JSON.parse(draftJson)
            if (draft.config !== formatted) {
              pendingClashDraftRef.current = draft
              setIsClashDraftRecoveryOpen(true)
            } else {
              localStorage.removeItem(CLASH_DRAFT_KEY_PREFIX + nodeId)
            }
          } catch {
            localStorage.removeItem(CLASH_DRAFT_KEY_PREFIX + nodeId)
          }
        }
      }
    },
    [setClashDialogOpen]
  )

  // 验证并保存 Clash 配置
  const handleSaveClashConfig = () => {
    if (!editingClashConfig) return

    try {
      // 根据当前格式解析
      const parsedConfig =
        configFormat === 'yaml'
          ? (parseYAML(editingClashConfig.config) as Record<string, unknown>)
          : JSON.parse(editingClashConfig.config)

      // 检查必需字段 (mieru 用 port-range、hysteria/hysteria2 用 ports 时可省略 port)
      if (
        !parsedConfig.name ||
        !parsedConfig.type ||
        !parsedConfig.server ||
        (!parsedConfig.port &&
          !parsedConfig['port-range'] &&
          !parsedConfig.ports)
      ) {
        setClashConfigError(
          '配置缺少必需字段: name, type, server, port (或 port-range / ports)'
        )
        return
      }

      // 保存配置（压缩 JSON 格式）
      updateClashConfigMutation.mutate({
        nodeId: editingClashConfig.nodeId,
        clashConfig: JSON.stringify(parsedConfig),
      })
    } catch (error) {
      const label = configFormat === 'yaml' ? 'YAML' : 'JSON'
      setClashConfigError(
        `${label} 格式错误: ${error instanceof Error ? error.message : String(error)}`
      )
    }
  }

  // 处理配置文本变化，实时验证
  const handleClashConfigChange = (value: string) => {
    if (!editingClashConfig) return

    setEditingClashConfig({
      ...editingClashConfig,
      config: value,
    })

    // 根据当前格式实时验证
    if (configFormat === 'yaml') {
      try {
        parseYAML(value)
        setClashConfigError('')
        setJsonErrorLines([])
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error)
        setClashConfigError(`YAML 格式错误: ${errorMsg}`)
        setJsonErrorLines([])
      }
    } else {
      try {
        JSON.parse(value)
        setClashConfigError('')
        setJsonErrorLines([])
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error)
        setClashConfigError(`JSON 格式错误: ${errorMsg}`)

        if (error instanceof SyntaxError && errorMsg.includes('position')) {
          const match = errorMsg.match(/position (\d+)/)
          if (match) {
            const position = parseInt(match[1], 10)
            const lines = value.substring(0, position).split('\n')
            const errorLine = lines.length
            const isMissingCommaError = errorMsg.includes("Expected ',' or '}'")
            const errorLines =
              isMissingCommaError && errorLine > 1
                ? [errorLine - 1, errorLine]
                : [errorLine]
            setJsonErrorLines(errorLines)
          }
        } else {
          setJsonErrorLines([])
        }
      }
    }
  }

  // Write clash config draft to localStorage when changed
  useEffect(() => {
    if (
      !editingClashConfig ||
      !clashDialogOpen ||
      editingClashConfig.nodeId === -1
    )
      return
    if (editingClashConfig.config === clashConfigOriginalRef.current) return
    localStorage.setItem(
      CLASH_DRAFT_KEY_PREFIX + editingClashConfig.nodeId,
      JSON.stringify({
        nodeId: editingClashConfig.nodeId,
        config: editingClashConfig.config,
        savedAt: Date.now(),
      })
    )
  }, [editingClashConfig, clashDialogOpen])

  const handleRecoverClashDraft = () => {
    const draft = pendingClashDraftRef.current
    if (!draft) return
    setEditingClashConfig({ nodeId: draft.nodeId, config: draft.config })
    try {
      if (configFormat === 'yaml') parseYAML(draft.config)
      else JSON.parse(draft.config)
      setClashConfigError('')
      setJsonErrorLines([])
    } catch (error) {
      const label = configFormat === 'yaml' ? 'YAML' : 'JSON'
      setClashConfigError(
        `${label} 格式错误: ${error instanceof Error ? error.message : String(error)}`
      )
    }
    setIsClashDraftRecoveryOpen(false)
    pendingClashDraftRef.current = null
  }

  const handleDiscardClashDraft = () => {
    if (editingClashConfig) {
      localStorage.removeItem(
        CLASH_DRAFT_KEY_PREFIX + editingClashConfig.nodeId
      )
    }
    setIsClashDraftRecoveryOpen(false)
    pendingClashDraftRef.current = null
  }

  // 切换配置格式
  const handleConfigFormatChange = (fmt: 'json' | 'yaml') => {
    if (fmt === configFormat || !editingClashConfig) return

    try {
      // 解析当前格式 (并重排 key: name/type/server/port 置顶)
      const parsed = reorderProxyConfig(
        (configFormat === 'yaml'
          ? parseYAML(editingClashConfig.config)
          : JSON.parse(editingClashConfig.config)) as ClashProxy
      )

      // 转为目标格式
      const converted =
        fmt === 'yaml'
          ? dumpYAML(parsed, { indent: 2, lineWidth: -1, noRefs: true })
          : JSON.stringify(parsed, null, 2)

      setEditingClashConfig({ ...editingClashConfig, config: converted })
      clashConfigOriginalRef.current = converted
      setClashConfigError('')
      setJsonErrorLines([])
    } catch {
      // 转换失败不切换，提示用户先修正格式
      setClashConfigError(
        `请先修正当前 ${configFormat === 'yaml' ? 'YAML' : 'JSON'} 格式错误后再切换`
      )
      return
    }

    setConfigFormat(fmt)
    localStorage.setItem('nodeConfigFormat', fmt)
  }

  return {
    editingClashConfig,
    setEditingClashConfig,
    clashConfigError,
    setClashConfigError,
    jsonErrorLines,
    setJsonErrorLines,
    configFormat,
    isClashDraftRecoveryOpen,
    setIsClashDraftRecoveryOpen,
    handleEditClashConfig,
    handleSaveClashConfig,
    handleClashConfigChange,
    handleRecoverClashDraft,
    handleDiscardClashDraft,
    handleConfigFormatChange,
  }
}
