import { useState, useRef, useEffect } from 'react'
import { useQuery, useMutation } from '@tanstack/react-query'
import { load as parseYAML } from 'js-yaml'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { handleServerError } from '@/lib/handle-server-error'
import { type SubscribeFile } from '@/components/subscribe-files/model'
import { type FilesState } from '@/components/subscribe-files/use-files-state'

/** 读取并保存订阅文件内容,含代理组草稿的恢复 */
export function useFileEditors(page: FilesState) {
  const { auth, queryClient, EDIT_NODES_DRAFT_KEY_PREFIX } = page

  const [editDialogOpen, setEditDialogOpen] = useState(false)
  const [editingFile, setEditingFile] = useState<SubscribeFile | null>(null)
  const [editConfigDialogOpen, setEditConfigDialogOpen] = useState(false)
  const [editingConfigFile, setEditingConfigFile] =
    useState<SubscribeFile | null>(null)

  // 编辑节点Dialog状态
  const [editNodesDialogOpen, setEditNodesDialogOpen] = useState(false)
  const [editingNodesFile, setEditingNodesFile] =
    useState<SubscribeFile | null>(null)
  const [proxyGroups, setProxyGroups] = useState<
    Array<{
      name: string
      type: string
      proxies: string[]
      use?: string[]
      dialerProxyGroup?: string
    }>
  >([])
  // 还没保存的代理组改名,按先后顺序;保存时再改规则
  const [groupRenames, setGroupRenames] = useState<[string, string][]>([])
  const [isNodesDraftRecoveryOpen, setIsNodesDraftRecoveryOpen] =
    useState(false)
  const pendingNodesDraftRef = useRef<any>(null)
  const proxyGroupsOriginalRef = useRef<string>('')

  // 编辑器状态
  const [editorValue, setEditorValue] = useState('')
  const [isDirty, setIsDirty] = useState(false)
  const [validationError, setValidationError] = useState<string | null>(null)

  // 编辑配置状态
  const [configContent, setConfigContent] = useState('')

  // 获取文件内容
  const fileContentQuery = useQuery({
    queryKey: ['rule-file', editingFile?.filename],
    queryFn: async () => {
      if (!editingFile) return null
      const response = await api.get(
        `/api/admin/rules/${encodeURIComponent(editingFile.filename)}`
      )
      return response.data as {
        name: string
        content: string
        latest_version: number
      }
    },
    enabled: Boolean(editingFile && auth.signedIn),
    refetchOnWindowFocus: false,
  })

  // 查询配置文件内容（编辑配置用）
  const configFileContentQuery = useQuery({
    queryKey: ['subscribe-file-content', editingConfigFile?.filename],
    queryFn: async () => {
      if (!editingConfigFile) return null
      const response = await api.get(
        `/api/admin/subscribe-files/${encodeURIComponent(editingConfigFile.filename)}/content`
      )
      return response.data as { content: string }
    },
    enabled: Boolean(editingConfigFile && auth.signedIn),
    refetchOnWindowFocus: false,
  })

  // 查询节点列表（编辑节点用）
  const nodesQuery = useQuery({
    queryKey: ['nodes'],
    queryFn: async () => {
      const response = await api.get('/api/admin/nodes')
      return response.data as {
        nodes: Array<{ id: number; node_name: string; tag?: string }>
      }
    },
    enabled: Boolean(editNodesDialogOpen && auth.signedIn),
    refetchOnWindowFocus: false,
  })

  // 获取用户配置（包含节点排序）
  const userConfigQuery = useQuery({
    queryKey: ['user-config'],
    queryFn: async () => {
      const response = await api.get('/api/user/config')
      return response.data as {
        force_sync_external: boolean
        match_rule: string
        cache_expire_minutes: number
        sync_traffic: boolean
        enable_probe_binding: boolean
        node_order: number[]
      }
    },
    enabled: auth.signedIn,
  })

  // 查询配置文件内容（编辑节点用）
  const nodesConfigQuery = useQuery({
    queryKey: ['nodes-config-content', editingNodesFile?.filename],
    queryFn: async () => {
      if (!editingNodesFile) return null
      const response = await api.get(
        `/api/admin/subscribe-files/${encodeURIComponent(editingNodesFile.filename)}/content`
      )
      return response.data as { content: string }
    },
    enabled: Boolean(editingNodesFile && auth.signedIn),
    refetchOnWindowFocus: false,
  })

  // 保存文件
  const saveMutation = useMutation({
    mutationFn: async (payload: { file: string; content: string }) => {
      const response = await api.put(
        `/api/admin/rules/${encodeURIComponent(payload.file)}`,
        {
          content: payload.content,
        }
      )
      return response.data as { version: number }
    },
    onSuccess: () => {
      toast.success('规则已保存')
      setIsDirty(false)
      setValidationError(null)
      queryClient.invalidateQueries({
        queryKey: ['rule-file', editingFile?.filename],
      })
      // 关闭编辑对话框
      setEditDialogOpen(false)
      setEditingFile(null)
      setEditorValue('')
    },
    onError: (error) => {
      handleServerError(error)
    },
  })

  // 保存配置文件内容
  const saveConfigMutation = useMutation({
    mutationFn: async (payload: { filename: string; content: string }) => {
      const response = await api.put(
        `/api/admin/subscribe-files/${encodeURIComponent(payload.filename)}/content`,
        {
          content: payload.content,
        }
      )
      return response.data
    },
    onSuccess: () => {
      toast.success('配置已保存')
      queryClient.invalidateQueries({
        queryKey: ['subscribe-file-content', editingConfigFile?.filename],
      })
      queryClient.invalidateQueries({ queryKey: ['subscribe-files'] })
      setEditConfigDialogOpen(false)
      setEditingConfigFile(null)
      setConfigContent('')
    },
    onError: (error) => {
      handleServerError(error)
    },
  })

  // 当文件内容加载完成时，更新编辑器
  useEffect(() => {
    if (!fileContentQuery.data) return
    setEditorValue(fileContentQuery.data.content ?? '')
    setIsDirty(false)
    setValidationError(null)
  }, [fileContentQuery.data])

  // YAML 验证
  useEffect(() => {
    if (!editingFile || fileContentQuery.isLoading) return

    const timer = setTimeout(() => {
      const trimmed = editorValue.trim()
      if (!trimmed) {
        setValidationError('内容不能为空')
        return
      }

      try {
        parseYAML(editorValue)
        setValidationError(null)
      } catch (error) {
        const message = error instanceof Error ? error.message : 'YAML 解析失败'
        setValidationError(message)
      }
    }, 300)

    return () => clearTimeout(timer)
  }, [editorValue, editingFile, fileContentQuery.isLoading])

  // 加载配置文件内容
  useEffect(() => {
    if (!configFileContentQuery.data) return
    setConfigContent(configFileContentQuery.data.content ?? '')
  }, [configFileContentQuery.data])

  // 解析YAML配置并提取代理组（编辑节点用）
  useEffect(() => {
    if (!nodesConfigQuery.data?.content) return

    try {
      const parsed = parseYAML(nodesConfigQuery.data.content) as any
      if (parsed && parsed['proxy-groups']) {
        // 保留代理组的所有原始属性
        const groups = parsed['proxy-groups'].map((group: any) => ({
          ...group, // 保留所有原始属性
          name: group.name || '',
          type: group.type || '',
          proxies: Array.isArray(group.proxies) ? group.proxies : [],
          dialerProxyGroup: group['dialer-proxy-group'] || undefined,
        }))
        setProxyGroups(groups)
        setGroupRenames([])
        proxyGroupsOriginalRef.current = JSON.stringify(groups)

        // Check for local draft — only when dialog is open
        if (editingNodesFile && editNodesDialogOpen) {
          const draftJson = localStorage.getItem(
            EDIT_NODES_DRAFT_KEY_PREFIX + editingNodesFile.id
          )
          if (draftJson) {
            try {
              const draft = JSON.parse(draftJson)
              // Compare only the meaningful fields to avoid false positives from property ordering
              const normalize = (gs: any[]) =>
                gs.map((g) => ({
                  name: g.name,
                  type: g.type,
                  proxies: g.proxies,
                  use: g.use,
                }))
              if (
                JSON.stringify(normalize(draft.proxyGroups)) !==
                JSON.stringify(normalize(groups))
              ) {
                pendingNodesDraftRef.current = draft
                setIsNodesDraftRecoveryOpen(true)
              } else {
                localStorage.removeItem(
                  EDIT_NODES_DRAFT_KEY_PREFIX + editingNodesFile.id
                )
              }
            } catch {
              localStorage.removeItem(
                EDIT_NODES_DRAFT_KEY_PREFIX + editingNodesFile.id
              )
            }
          }
        }
      }
    } catch (error) {
      console.error('解析YAML失败:', error)
      toast.error('解析配置文件失败')
    }
  }, [
    nodesConfigQuery.data,
    editNodesDialogOpen,
    editingNodesFile,
    EDIT_NODES_DRAFT_KEY_PREFIX,
  ])

  // Write edit-nodes draft to localStorage when proxyGroups change
  useEffect(() => {
    if (!editNodesDialogOpen || !editingNodesFile) return
    const normalize = (gs: any[]) =>
      gs.map((g) => ({
        name: g.name,
        type: g.type,
        proxies: g.proxies,
        use: g.use,
      }))
    if (
      JSON.stringify(normalize(proxyGroups)) ===
      JSON.stringify(
        normalize(JSON.parse(proxyGroupsOriginalRef.current || '[]'))
      )
    )
      return
    localStorage.setItem(
      EDIT_NODES_DRAFT_KEY_PREFIX + editingNodesFile.id,
      JSON.stringify({ proxyGroups, groupRenames, savedAt: Date.now() })
    )
  }, [
    proxyGroups,
    groupRenames,
    editNodesDialogOpen,
    editingNodesFile,
    EDIT_NODES_DRAFT_KEY_PREFIX,
  ])

  const handleRecoverNodesDraft = () => {
    const draft = pendingNodesDraftRef.current
    if (!draft) return
    setProxyGroups(draft.proxyGroups)
    setGroupRenames(draft.groupRenames ?? [])
    setIsNodesDraftRecoveryOpen(false)
    pendingNodesDraftRef.current = null
  }

  const handleDiscardNodesDraft = () => {
    if (editingNodesFile) {
      localStorage.removeItem(EDIT_NODES_DRAFT_KEY_PREFIX + editingNodesFile.id)
    }
    setIsNodesDraftRecoveryOpen(false)
    pendingNodesDraftRef.current = null
  }

  return {
    editDialogOpen,
    setEditDialogOpen,
    editingFile,
    setEditingFile,
    editConfigDialogOpen,
    setEditConfigDialogOpen,
    editingConfigFile,
    setEditingConfigFile,
    editNodesDialogOpen,
    setEditNodesDialogOpen,
    editingNodesFile,
    setEditingNodesFile,
    proxyGroups,
    setProxyGroups,
    groupRenames,
    setGroupRenames,
    isNodesDraftRecoveryOpen,
    setIsNodesDraftRecoveryOpen,
    editorValue,
    setEditorValue,
    isDirty,
    setIsDirty,
    validationError,
    setValidationError,
    configContent,
    setConfigContent,
    fileContentQuery,
    nodesQuery,
    userConfigQuery,
    nodesConfigQuery,
    saveMutation,
    saveConfigMutation,
    handleRecoverNodesDraft,
    handleDiscardNodesDraft,
  }
}
export type FileEditors = ReturnType<typeof useFileEditors>
