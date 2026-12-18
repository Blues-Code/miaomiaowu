// @ts-nocheck
import { useState, useEffect, useCallback, useRef, useMemo, type CSSProperties } from 'react'
import { createFileRoute, redirect } from '@tanstack/react-router'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import yaml from 'js-yaml'
import {
  Plus,
  Pencil,
  Trash2,
  Eye,
  Save,
  Star,
  Globe2,
  RefreshCw,
  FileCode2,
  Search,
  Lock,
  Link2,
  Copy,
  Check,
  Layers,
  X,
  Download,
  CopyPlus,
  History,
  FilePenLine,
  ShieldCheck,
  AlertTriangle,
  RotateCcw,
} from 'lucide-react'

import { useAuthStore } from '@/stores/auth-store'
import { api } from '@/lib/api'
import { useMediaQuery } from '@/hooks/use-media-query'
import { cn } from '@/lib/utils'
import { validateClashConfig, type ValidationIssue } from '@/lib/clash-validator'
import {
  listTemplateSnapshots,
  saveTemplateSnapshot,
  deleteTemplateSnapshot,
  computeLineDiff,
  type TemplateSnapshot,
} from '@/lib/template-snapshots'
import s from './templates-v3.module.css'

const TEMPLATE_DRAFT_KEY_PREFIX = 'mmw_template_v3_draft_'

type ClientFormat = 'clash' | 'surge' | 'loon' | 'qx' | 'singbox'

const CLIENT_ORDER: ClientFormat[] = ['clash', 'surge', 'loon', 'qx', 'singbox']

const CLIENT_META: Record<
  ClientFormat,
  {
    label: string
    short: string
    ext: string
    color: string
    soft: string
    defaultKey: string
  }
> = {
  clash: {
    label: 'Clash / Mihomo',
    short: 'Clash',
    ext: 'YAML',
    color: '#2563eb',
    soft: 'rgba(37, 99, 235, 0.11)',
    defaultKey: 'default_template_filename',
  },
  surge: {
    label: 'Surge',
    short: 'Surge',
    ext: 'CONF',
    color: '#6366f1',
    soft: 'rgba(99, 102, 241, 0.11)',
    defaultKey: 'default_surge_template_filename',
  },
  loon: {
    label: 'Loon',
    short: 'Loon',
    ext: 'LCF',
    color: '#0284c7',
    soft: 'rgba(2, 132, 199, 0.11)',
    defaultKey: 'default_loon_template_filename',
  },
  qx: {
    label: 'Quantumult X',
    short: 'QX',
    ext: 'QX',
    color: '#7c3aed',
    soft: 'rgba(124, 58, 237, 0.11)',
    defaultKey: 'default_qx_template_filename',
  },
  singbox: {
    label: 'sing-box',
    short: 'sing-box',
    ext: 'JSON',
    color: '#0d9488',
    soft: 'rgba(13, 148, 136, 0.11)',
    defaultKey: 'default_singbox_template_filename',
  },
}

function detectFormat(name: string): ClientFormat {
  const lower = name.toLowerCase()
  if (lower.endsWith('.conf')) return 'surge'
  if (lower.endsWith('.lcf')) return 'loon'
  if (lower.endsWith('.qx')) return 'qx'
  if (lower.endsWith('.json')) return 'singbox'
  return 'clash'
}

function formatSourceHost(url: string) {
  try {
    return new URL(url).hostname
  } catch {
    return '远程链接'
  }
}

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Badge } from '@/components/ui/badge'

import { ProxyGroupEditor } from '@/components/template-v3/proxy-group-editor'
import { TemplatePreview } from '@/components/template-v3/template-preview'
import { TemplateUploadDialog } from '@/components/template-v3/template-upload-dialog'
import { TemplateSourceUpdateDialog } from '@/components/template-v3/template-source-update-dialog'
import { Switch } from '@/components/ui/switch'
import { Label } from '@/components/ui/label'
import {
  extractProxyGroups,
  extractTemplateVariables,
  updateProxyGroups,
  createDefaultFormState,
  parseTemplate,
  generateProxyGroupsPreview,
  generateRegionProxyGroups,
  getRegionProxyGroupNames,
  PROXY_NODES_MARKER,
  PROXY_PROVIDERS_MARKER,
  REGION_PROXY_GROUPS_MARKER,
  PROXY_NODES_DISPLAY,
  PROXY_PROVIDERS_DISPLAY,
  REGION_PROXY_GROUPS_DISPLAY,
  type ProxyGroupFormState,
} from '@/lib/template-v3-utils'

export const Route = createFileRoute('/templates-v3/')({
  beforeLoad: () => {
    const token = useAuthStore.getState().auth.accessToken
    if (!token) {
      throw redirect({ to: '/' })
    }
  },
  component: TemplatesV3Page,
})

function TemplatesV3Page() {
  const queryClient = useQueryClient()
  const isMobile = useMediaQuery('(max-width: 767px)')
  const isTablet = useMediaQuery('(min-width: 768px) and (max-width: 1024px)')
  const isDesktop = useMediaQuery('(min-width: 1025px)')

  // Dialog states
  const [isEditorOpen, setIsEditorOpen] = useState(false)
  const [isUploadDialogOpen, setIsUploadDialogOpen] = useState(false)
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false)
  const [isRenameDialogOpen, setIsRenameDialogOpen] = useState(false)
  const [isCloseConfirmOpen, setIsCloseConfirmOpen] = useState(false)
  const [isDraftRecoveryOpen, setIsDraftRecoveryOpen] = useState(false)

  // Editing state
  const [editingTemplateName, setEditingTemplateName] = useState<string | null>(null)
	const isSurgeTemplate = editingTemplateName?.toLowerCase().endsWith('.conf') ?? false
	const isLoonTemplate = editingTemplateName?.toLowerCase().endsWith('.lcf') ?? false
	const isQXTemplate = editingTemplateName?.toLowerCase().endsWith('.qx') ?? false
	const isSingboxTemplate = editingTemplateName?.toLowerCase().endsWith('.json') ?? false
	// Surge / Loon / QX 模板都是纯文本段落式配置,sing-box 模板是 JSON:只走文本编辑,不进可视化解析。
	const isTextTemplate = isSurgeTemplate || isLoonTemplate || isQXTemplate || isSingboxTemplate
	const textTemplateLabel = isSurgeTemplate ? 'Surge' : isLoonTemplate ? 'Loon' : isQXTemplate ? 'Quantumult X' : isSingboxTemplate ? 'sing-box' : ''
  const [templateContent, setTemplateContent] = useState('')
  const [proxyGroups, setProxyGroups] = useState<ProxyGroupFormState[]>([])
  const [editorTab, setEditorTab] = useState<'visual' | 'yaml'>('visual')
  const [isDirty, setIsDirty] = useState(false)
  const isInitLoadRef = useRef(false)
  const pendingDraftRef = useRef<any>(null)
  const [enableRegionProxyGroups, setEnableRegionProxyGroups] = useState(false)
  const [templateVariables, setTemplateVariables] = useState<Record<string, string>>({})

  // Delete/Rename state
  const [deletingTemplateName, setDeletingTemplateName] = useState<string | null>(null)
  const [renamingTemplate, setRenamingTemplate] = useState<string | null>(null)
  const [newTemplateName, setNewTemplateName] = useState('')

  // Preview state
  const [previewContent, setPreviewContent] = useState('')
  const [isPreviewLoading, setIsPreviewLoading] = useState(false)
  const [isPreviewOpen, setIsPreviewOpen] = useState(false)

  // List preview state (for eye button in table)
  const [listPreviewOpen, setListPreviewOpen] = useState(false)
  const [listPreviewContent, setListPreviewContent] = useState('')
  const [listPreviewLoading, setListPreviewLoading] = useState(false)
  const [listPreviewTemplateName, setListPreviewTemplateName] = useState<string | null>(null)
  const [listPreviewTemplateContent, setListPreviewTemplateContent] = useState('')
  const [formatFilter, setFormatFilter] = useState<'all' | ClientFormat>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [copiedPane, setCopiedPane] = useState<'tpl' | 'final' | null>(null)
  const [previewSearch, setPreviewSearch] = useState('')
  const [previewOnlyMatch, setPreviewOnlyMatch] = useState(false)
  const [batchSyncing, setBatchSyncing] = useState(false)
  const [snapVersion, setSnapVersion] = useState(0)
  const [historyTarget, setHistoryTarget] = useState<string | null>(null)
  const [historyLiveContent, setHistoryLiveContent] = useState('')
  const [historyLoading, setHistoryLoading] = useState(false)
  const [selectedSnapId, setSelectedSnapId] = useState<string | null>(null)

  const handleCopyPane = async (pane: 'tpl' | 'final', text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedPane(pane)
      toast.success(pane === 'tpl' ? '已复制模板源文件' : '已复制最终订阅配置')
      setTimeout(() => setCopiedPane((cur) => (cur === pane ? null : cur)), 1800)
    } catch {
      toast.error('复制失败')
    }
  }

  const backupBeforeWrite = useCallback(async (name: string, note: string) => {
    try {
      const res = await api.get(`/api/admin/rule-templates/${encodeURIComponent(name)}`)
      const current = res.data?.content
      if (typeof current === 'string' && current.length > 0) {
        saveTemplateSnapshot(name, current, note)
        setSnapVersion((v) => v + 1)
      }
    } catch {
      // Non-fatal snapshot skip
    }
  }, [])

  // Fetch templates list
  const { data: templateListData, isLoading } = useQuery<{ templates: string[]; visibility: Record<string, boolean>; sources?: Record<string, string> }>({
    queryKey: ['rule-templates'],
    queryFn: async () => {
      const response = await api.get('/api/admin/rule-templates')
	  return response.data
	},
  })
	const templates = templateListData?.templates ?? []
	const visibility = templateListData?.visibility ?? {}
	// 从链接导入的模板记着来源链接,「从链接更新」时直接用
	const templateSources: Record<string, string> = templateListData?.sources ?? {}
	const [sourceUpdating, setSourceUpdating] = useState<string | null>(null)
	const { data: defaultTemplates } = useQuery({ queryKey: ['user-default-template'], queryFn: async () => (await api.get('/api/user/default-template')).data })
	const { data: profile } = useQuery({ queryKey: ['user-profile'], queryFn: async () => (await api.get('/api/user/profile')).data })
	const defaultMutation = useMutation({
	  mutationFn: async (name: string) => {
		const lower = name.toLowerCase()
		const isConf = lower.endsWith('.conf')
		const isLcf = lower.endsWith('.lcf')
		const isQx = lower.endsWith('.qx')
		const isJson = lower.endsWith('.json')
		return api.put('/api/user/default-template', {
		  default_template_filename: isConf || isLcf || isQx || isJson ? (defaultTemplates?.default_template_filename ?? '') : name,
		  default_surge_template_filename: isConf ? name : (defaultTemplates?.default_surge_template_filename ?? ''),
		  default_loon_template_filename: isLcf ? name : (defaultTemplates?.default_loon_template_filename ?? ''),
		  default_qx_template_filename: isQx ? name : (defaultTemplates?.default_qx_template_filename ?? ''),
		  default_singbox_template_filename: isJson ? name : (defaultTemplates?.default_singbox_template_filename ?? ''),
		})
	  },
	  onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['user-default-template'] }); toast.success('默认模板已更新') },
	  onError: (error: any) => toast.error(error.response?.data?.error || '设置默认模板失败'),
	})
	const clearDefaultMutation = useMutation({
	  mutationFn: async (fmt: ClientFormat) => {
		return api.put('/api/user/default-template', {
		  default_template_filename: fmt === 'clash' ? '' : (defaultTemplates?.default_template_filename ?? ''),
		  default_surge_template_filename: fmt === 'surge' ? '' : (defaultTemplates?.default_surge_template_filename ?? ''),
		  default_loon_template_filename: fmt === 'loon' ? '' : (defaultTemplates?.default_loon_template_filename ?? ''),
		  default_qx_template_filename: fmt === 'qx' ? '' : (defaultTemplates?.default_qx_template_filename ?? ''),
		  default_singbox_template_filename: fmt === 'singbox' ? '' : (defaultTemplates?.default_singbox_template_filename ?? ''),
		})
	  },
	  onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['user-default-template'] }); toast.success('已清除该客户端默认模板') },
	  onError: (error: any) => toast.error(error.response?.data?.error || '清除默认模板失败'),
	})
	const visibilityMutation = useMutation({
	  mutationFn: async (name: string) => api.put('/api/admin/rule-templates/visibility', { filename: name, public: !visibility[name] }),
	  onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['rule-templates'] }); toast.success('模板可见性已更新') },
	  onError: (error: any) => toast.error(error.response?.data || '更新可见性失败'),
	})

  // Fetch template content when editing
  const { data: templateData } = useQuery({
    queryKey: ['rule-template', editingTemplateName],
    queryFn: async () => {
      const response = await api.get(`/api/admin/rule-templates/${encodeURIComponent(editingTemplateName!)}`)
      return response.data.content as string
    },
    enabled: !!editingTemplateName && isEditorOpen,
  })

  // Fetch nodes for preview
  const { data: nodesData } = useQuery({
    queryKey: ['nodes-for-preview'],
    queryFn: async () => {
      const response = await api.get('/api/admin/nodes')
      const nodes = response.data.nodes || []
      // Convert nodes to Clash format by parsing clash_config
      return nodes.map((node: any) => {
        if (node.clash_config) {
          try {
            return JSON.parse(node.clash_config)
          } catch {
            return { name: node.node_name, type: node.protocol }
          }
        }
        return { name: node.node_name, type: node.protocol }
      }).filter((n: any) => n.name && n.type)
    },
    enabled: isEditorOpen,
  })

  // Update template mutation
  const updateMutation = useMutation({
    mutationFn: async ({ name, content, note = '编辑保存前自动快照' }: { name: string; content: string; note?: string }) => {
      await backupBeforeWrite(name, note)
      await api.put(`/api/admin/rule-templates/${encodeURIComponent(name)}`, { content })
    },
    onSuccess: (_data, vars) => {
      queryClient.invalidateQueries({ queryKey: ['rule-templates'] })
      queryClient.invalidateQueries({ queryKey: ['rule-template', vars.name] })
      if (editingTemplateName) {
        localStorage.removeItem(TEMPLATE_DRAFT_KEY_PREFIX + editingTemplateName)
      }
      toast.success(vars.note === '历史快照回滚' ? `已将「${vars.name}」回滚至所选版本` : '模板保存成功')
      setIsDirty(false)
      if (isEditorOpen) {
        setIsEditorOpen(false)
        setEditingTemplateName(null)
        setTemplateContent('')
        setProxyGroups([])
      }
      if (historyTarget === vars.name) {
        setHistoryLiveContent(vars.content)
      }
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.error || '保存失败')
    },
  })

  const handleCloneTemplate = async (name: string) => {
    try {
      const res = await api.get(`/api/admin/rule-templates/${encodeURIComponent(name)}`)
      const content = res.data?.content
      if (typeof content !== 'string') throw new Error('模板内容为空')
      const dot = name.lastIndexOf('.')
      const stem = dot > 0 ? name.slice(0, dot) : name
      const ext = dot > 0 ? name.slice(dot) : '.yaml'
      let candidate = `${stem}_copy${ext}`
      let n = 2
      while (templates.includes(candidate)) {
        candidate = `${stem}_copy${n}${ext}`
        n += 1
      }
      await createMutation.mutateAsync({ name: candidate, content })
      toast.success(`已克隆副本「${candidate}」`)
    } catch (err: any) {
      toast.error(err?.response?.data?.error || err?.message || '克隆模板失败')
    }
  }

  const handleDownloadTemplate = async (name: string) => {
    try {
      const res = await api.get(`/api/admin/rule-templates/${encodeURIComponent(name)}`)
      const content = res.data?.content ?? ''
      const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = name
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(url)
      toast.success(`已导出 ${name}`)
    } catch (err: any) {
      toast.error(err?.response?.data?.error || '导出模板失败')
    }
  }

  const handleOpenHistory = async (name: string) => {
    setHistoryTarget(name)
    const snaps = listTemplateSnapshots(name)
    setSelectedSnapId(snaps[0]?.id ?? null)
    setHistoryLoading(true)
    try {
      const res = await api.get(`/api/admin/rule-templates/${encodeURIComponent(name)}`)
      setHistoryLiveContent(res.data?.content ?? '')
    } catch {
      setHistoryLiveContent('')
    } finally {
      setHistoryLoading(false)
    }
  }

  const handleBatchSyncSources = async () => {
    const entries = Object.entries(templateSources).filter(([n, u]) => templates.includes(n) && !!u)
    if (!entries.length) return
    setBatchSyncing(true)
    let changed = 0
    let failed = 0
    for (const [name, url] of entries) {
      try {
        await backupBeforeWrite(name, '批量远程同步前快照')
        const res = await api.post('/api/admin/rule-templates/update-from-source', { name, url })
        if (res.data?.changed) changed += 1
      } catch {
        failed += 1
      }
    }
    setBatchSyncing(false)
    queryClient.invalidateQueries({ queryKey: ['rule-templates'] })
    if (failed) {
      toast.warning(`批量同步完成：${changed} 个更新，${failed} 个失败`)
    } else {
      toast.success(`批量同步完成：共 ${entries.length} 个源，${changed} 个有更新`)
    }
  }

  // Delete template mutation
  const deleteMutation = useMutation({
    mutationFn: async (name: string) => {
      await api.delete(`/api/admin/rule-templates/${encodeURIComponent(name)}`)
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['rule-templates'] })
      toast.success('模板已删除')
      setIsDeleteDialogOpen(false)
      setDeletingTemplateName(null)
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.error || '删除失败')
    },
  })

  // Upload template mutation
  const uploadMutation = useMutation({
    mutationFn: async (file: File) => {
      const formData = new FormData()
      formData.append('template', file)
      await api.post('/api/admin/rule-templates/upload', formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      })
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['rule-templates'] })
      toast.success('模板上传成功')
      setIsUploadDialogOpen(false)
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.error || '上传失败')
    },
  })

  // Create template mutation (for paste/blank)
  const createMutation = useMutation({
    mutationFn: async ({ name, content, sourceUrl }: { name: string; content: string; sourceUrl?: string }) => {
      const formData = new FormData()
      const blob = new Blob([content], { type: 'text/yaml' })
      formData.append('template', blob, name)
      if (sourceUrl) formData.append('source_url', sourceUrl)
      await api.post('/api/admin/rule-templates/upload', formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      })
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['rule-templates'] })
      toast.success('模板创建成功')
      setIsUploadDialogOpen(false)
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.error || '创建失败')
    },
  })

  // Rename template mutation
  const renameMutation = useMutation({
    mutationFn: async ({ oldName, newName }: { oldName: string; newName: string }) => {
      await api.post('/api/admin/rule-templates/rename', { old_name: oldName, new_name: newName })
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['rule-templates'] })
      toast.success('模板重命名成功')
      setIsRenameDialogOpen(false)
      setRenamingTemplate(null)
      setNewTemplateName('')
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.error || '重命名失败')
    },
  })

  // Load template content when data is fetched
  useEffect(() => {
    if (templateData && isEditorOpen) {
      isInitLoadRef.current = true
      setTemplateContent(templateData)
	  if (isTextTemplate) {
		setEditorTab('yaml')
		setTemplateVariables({})
		setProxyGroups([])
		setEnableRegionProxyGroups(false)
		setIsDirty(false)
		isInitLoadRef.current = false
		return
	  }
      const vars = extractTemplateVariables(templateData)
      setTemplateVariables(vars)
      const groups = extractProxyGroups(templateData, vars)
      setProxyGroups(groups)
      // Auto-enable region proxy groups toggle if any group has includeRegionProxyGroups
      const hasRegionProxyGroups = groups.some(g => g.includeRegionProxyGroups)
      setEnableRegionProxyGroups(hasRegionProxyGroups)
      setIsDirty(false)
      // Allow ProxyGroupSelect's ensureMarkers setTimeout to finish before enabling dirty tracking
      setTimeout(() => {
        isInitLoadRef.current = false
        // Check for local draft
        if (editingTemplateName) {
          const draftJson = localStorage.getItem(TEMPLATE_DRAFT_KEY_PREFIX + editingTemplateName)
          if (draftJson) {
            try {
              const draft = JSON.parse(draftJson)
              // Normalize templateData the same way draft was saved
              const vars = extractTemplateVariables(templateData)
              const groups = extractProxyGroups(templateData, vars)
              const normalizedData = groups.length > 0 ? updateProxyGroups(templateData, groups) : templateData
              if (draft.templateContent !== normalizedData) {
                pendingDraftRef.current = draft
                setIsDraftRecoveryOpen(true)
              } else {
                localStorage.removeItem(TEMPLATE_DRAFT_KEY_PREFIX + editingTemplateName)
              }
            } catch {
              localStorage.removeItem(TEMPLATE_DRAFT_KEY_PREFIX + editingTemplateName)
            }
          }
        }
      }, 50)
    }
  }, [templateData, isEditorOpen, isTextTemplate])

  // Auto-refresh proxy-groups preview when proxyGroups changes
  useEffect(() => {
    if (!isEditorOpen) return

    // Generate proxy-groups YAML preview locally (no API call needed)
    if (proxyGroups.length > 0) {
      const preview = generateProxyGroupsPreview(proxyGroups)
      setPreviewContent(preview)
    } else {
      setPreviewContent('')
    }
  }, [proxyGroups, isEditorOpen])

  // Write draft to localStorage when dirty
  useEffect(() => {
    if (!isDirty || !editingTemplateName || isInitLoadRef.current) return
    let content = templateContent
    if (editorTab === 'visual' && proxyGroups.length > 0) {
      content = updateProxyGroups(templateContent, proxyGroups)
    }
    const draft = {
      templateContent: content,
      proxyGroups,
      enableRegionProxyGroups,
      templateVariables,
      editorTab,
      savedAt: Date.now(),
    }
    localStorage.setItem(TEMPLATE_DRAFT_KEY_PREFIX + editingTemplateName, JSON.stringify(draft))
  }, [isDirty, templateContent, proxyGroups, enableRegionProxyGroups, templateVariables, editorTab, editingTemplateName])

  // Sync proxy groups to YAML when switching tabs
  const syncProxyGroupsToYaml = useCallback(() => {
    if (proxyGroups.length > 0) {
      const newContent = updateProxyGroups(templateContent, proxyGroups)
      setTemplateContent(newContent)
    }
  }, [proxyGroups, templateContent])

  // Handle tab change
  const handleTabChange = (tab: string) => {
    if (editorTab === 'visual' && tab === 'yaml') {
      syncProxyGroupsToYaml()
    } else if (editorTab === 'yaml' && tab === 'visual') {
      const vars = extractTemplateVariables(templateContent)
      setTemplateVariables(vars)
      setProxyGroups(extractProxyGroups(templateContent, vars))
    }
    setEditorTab(tab as 'visual' | 'yaml')
  }

  // Handle edit
  const handleEdit = (name: string) => {
    setEditingTemplateName(name)
    setIsEditorOpen(true)
    setEditorTab('visual')
    setPreviewContent('')
  }

  // Handle delete
  const handleDelete = (name: string) => {
    setDeletingTemplateName(name)
    setIsDeleteDialogOpen(true)
  }

  // Handle rename
  const handleRename = (name: string) => {
    setRenamingTemplate(name)
    setNewTemplateName(name)
    setIsRenameDialogOpen(true)
  }

  // Handle list preview (eye button in table)
  const handleListPreview = async (name: string) => {
    setListPreviewTemplateName(name)
    setListPreviewOpen(true)
    setListPreviewLoading(true)
    setListPreviewContent('')
    setListPreviewTemplateContent('')

    try {
      // Fetch template content
      const templateResponse = await api.get(`/api/admin/rule-templates/${encodeURIComponent(name)}`)
      const content = templateResponse.data.content
      setListPreviewTemplateContent(content)

      // Fetch nodes for preview
      const nodesResponse = await api.get('/api/admin/nodes')
      const nodes = (nodesResponse.data.nodes || []).map((node: any) => {
        if (node.clash_config) {
          try {
            return JSON.parse(node.clash_config)
          } catch {
            return { name: node.node_name, type: node.protocol }
          }
        }
        return { name: node.node_name, type: node.protocol }
      }).filter((n: any) => n.name && n.type)

      // Generate preview
      const previewResponse = await api.post('/api/admin/template-v3/preview', {
        template_content: content,
        proxies: nodes,
      })
      setListPreviewContent(previewResponse.data.content)
    } catch (error: any) {
      toast.error(error.response?.data?.error || '预览生成失败')
      setListPreviewOpen(false)
    } finally {
      setListPreviewLoading(false)
    }
  }

  // Handle save
  const handleSave = () => {
    if (!editingTemplateName) return
    let content = templateContent
    if (editorTab === 'visual') {
      content = updateProxyGroups(templateContent, proxyGroups)
    }
    updateMutation.mutate({ name: editingTemplateName, content })
  }

  // Handle close editor
  const handleCloseEditor = () => {
    if (isDirty) {
      setIsCloseConfirmOpen(true)
      return
    }
    doCloseEditor()
  }

  const doCloseEditor = () => {
    setIsEditorOpen(false)
    setEditingTemplateName(null)
    setTemplateContent('')
    setProxyGroups([])
    setPreviewContent('')
    setIsDirty(false)
    setIsCloseConfirmOpen(false)
    setEnableRegionProxyGroups(false)
  }

  const handleRecoverDraft = () => {
    const draft = pendingDraftRef.current
    if (!draft) return
    isInitLoadRef.current = true
    setTemplateContent(draft.templateContent)
    setProxyGroups(draft.proxyGroups)
    setEnableRegionProxyGroups(draft.enableRegionProxyGroups)
    setTemplateVariables(draft.templateVariables)
    setEditorTab(draft.editorTab)
    setIsDirty(true)
    setTimeout(() => { isInitLoadRef.current = false }, 50)
    setIsDraftRecoveryOpen(false)
    pendingDraftRef.current = null
  }

  const handleDiscardDraft = () => {
    if (editingTemplateName) {
      localStorage.removeItem(TEMPLATE_DRAFT_KEY_PREFIX + editingTemplateName)
    }
    setIsDraftRecoveryOpen(false)
    pendingDraftRef.current = null
  }

  // Region proxy group names for checking
  const regionGroupNames = getRegionProxyGroupNames()

  // Handle region proxy groups toggle
  const handleRegionProxyGroupsToggle = (enabled: boolean) => {
    setEnableRegionProxyGroups(enabled)
    setIsDirty(true)

    if (enabled) {
      // Add region proxy groups at the end
      const regionGroups = generateRegionProxyGroups('url-test')
      // Filter out any existing region groups to avoid duplicates
      const nonRegionGroups = proxyGroups.filter(g => !regionGroupNames.includes(g.name))
      setProxyGroups([...nonRegionGroups, ...regionGroups])
    } else {
      // Remove region proxy groups and clear includeRegionProxyGroups from all groups
      const updatedGroups = proxyGroups
        .filter(g => !regionGroupNames.includes(g.name))
        .map(g => ({
          ...g,
          includeRegionProxyGroups: false,
          // Remove REGION_PROXY_GROUPS_MARKER from proxyOrder
          proxyOrder: g.proxyOrder.filter(item => item !== REGION_PROXY_GROUPS_MARKER),
        }))
      setProxyGroups(updatedGroups)
    }
  }

  // Handle proxy group change
  const handleProxyGroupChange = (index: number, group: ProxyGroupFormState) => {
    const newGroups = [...proxyGroups]
    newGroups[index] = group
    setProxyGroups(newGroups)
    if (!isInitLoadRef.current) {
      setIsDirty(true)
    }
  }

  // Handle proxy group delete
  const handleProxyGroupDelete = (index: number) => {
    setProxyGroups(proxyGroups.filter((_, i) => i !== index))
    setIsDirty(true)
  }

  // Handle proxy group move
  const handleProxyGroupMoveUp = (index: number) => {
    if (index === 0) return
    const newGroups = [...proxyGroups]
    ;[newGroups[index - 1], newGroups[index]] = [newGroups[index], newGroups[index - 1]]
    setProxyGroups(newGroups)
    setIsDirty(true)
  }

  const handleProxyGroupMoveDown = (index: number) => {
    if (index === proxyGroups.length - 1) return
    const newGroups = [...proxyGroups]
    ;[newGroups[index], newGroups[index + 1]] = [newGroups[index + 1], newGroups[index]]
    setProxyGroups(newGroups)
    setIsDirty(true)
  }

  // Handle add proxy group
  const handleAddProxyGroup = () => {
    setProxyGroups([...proxyGroups, createDefaultFormState(`新代理组 ${proxyGroups.length + 1}`)])
    setIsDirty(true)
  }

  // Handle preview
  const handlePreview = async () => {
    setIsPreviewLoading(true)
    try {
      let content = templateContent
      if (editorTab === 'visual') {
        content = updateProxyGroups(templateContent, proxyGroups)
      }
      const response = await api.post('/api/admin/template-v3/preview', {
        template_content: content,
        proxies: nodesData || [],
      })
      setPreviewContent(response.data.content)
    } catch (error: any) {
      toast.error(error.response?.data?.error || '预览生成失败')
    } finally {
      setIsPreviewLoading(false)
    }
  }

  // Handle YAML content change
  const handleYamlChange = (value: string) => {
    setTemplateContent(value)
    setIsDirty(true)
  }

  // Replace markers with Chinese display names for preview
  const formatTemplateForDisplay = (content: string) => {
    return content
      .replace(new RegExp(PROXY_NODES_MARKER, 'g'), PROXY_NODES_DISPLAY)
      .replace(new RegExp(PROXY_PROVIDERS_MARKER, 'g'), PROXY_PROVIDERS_DISPLAY)
      .replace(new RegExp(REGION_PROXY_GROUPS_MARKER, 'g'), REGION_PROXY_GROUPS_DISPLAY)
  }

  const isDefaultTemplate = useCallback(
    (name: string) => {
      const fmt = detectFormat(name)
      return defaultTemplates?.[CLIENT_META[fmt].defaultKey] === name
    },
    [defaultTemplates]
  )

  const formatCounts = useMemo(() => {
    const counts: Record<ClientFormat, number> = {
      clash: 0,
      surge: 0,
      loon: 0,
      qx: 0,
      singbox: 0,
    }
    for (const name of templates) {
      counts[detectFormat(name)] += 1
    }
    return counts
  }, [templates])

  const publicCount = useMemo(
    () => templates.filter((name) => Boolean(visibility[name])).length,
    [templates, visibility]
  )

  const filteredTemplates = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return templates.filter((name) => {
      if (formatFilter !== 'all' && detectFormat(name) !== formatFilter) return false
      if (q && !name.toLowerCase().includes(q)) return false
      return true
    })
  }, [templates, formatFilter, searchQuery])

  const formattedTemplateSource = useMemo(
    () => formatTemplateForDisplay(listPreviewTemplateContent),
    [listPreviewTemplateContent]
  )

  const linkedSourceCount = useMemo(
    () => Object.entries(templateSources).filter(([n, u]) => templates.includes(n) && !!u).length,
    [templateSources, templates]
  )

  const snapCounts = useMemo(() => {
    const map: Record<string, number> = {}
    for (const n of templates) {
      map[n] = listTemplateSnapshots(n).length
    }
    return map
  }, [templates, snapVersion])

  const previewDiagnostics = useMemo(() => {
    if (!listPreviewContent || !listPreviewTemplateName) return null
    const fmt = detectFormat(listPreviewTemplateName)
    if (fmt === 'singbox') {
      try {
        const parsed = JSON.parse(listPreviewContent)
        return {
          valid: true,
          errors: 0,
          warnings: 0,
          issues: [] as ValidationIssue[],
          groups: Array.isArray(parsed?.outbounds) ? parsed.outbounds.length : 0,
          proxies: 0,
          rules: Array.isArray(parsed?.route?.rules) ? parsed.route.rules.length : 0,
          kind: 'json' as const,
        }
      } catch (e: any) {
        return {
          valid: false,
          errors: 1,
          warnings: 0,
          issues: [{ level: 'error' as const, message: `JSON 语法错误：${e?.message || '解析失败'}` }],
          groups: 0,
          proxies: 0,
          rules: 0,
          kind: 'json' as const,
        }
      }
    }
    if (fmt !== 'clash') return null
    try {
      const parsed: any = yaml.load(listPreviewContent)
      if (!parsed || typeof parsed !== 'object') {
        return {
          valid: false,
          errors: 1,
          warnings: 0,
          issues: [{ level: 'error' as const, message: 'YAML 根节点不是有效对象' }],
          groups: 0,
          proxies: 0,
          rules: 0,
          kind: 'yaml' as const,
        }
      }
      const res = validateClashConfig(parsed)
      const errors = res.issues.filter((i) => i.level === 'error').length
      const warnings = res.issues.filter((i) => i.level === 'warning').length
      return {
        valid: res.valid,
        errors,
        warnings,
        issues: res.issues,
        groups: Array.isArray(parsed['proxy-groups']) ? parsed['proxy-groups'].length : 0,
        proxies: Array.isArray(parsed.proxies) ? parsed.proxies.length : 0,
        rules: Array.isArray(parsed.rules) ? parsed.rules.length : 0,
        kind: 'yaml' as const,
      }
    } catch (e: any) {
      return {
        valid: false,
        errors: 1,
        warnings: 0,
        issues: [{ level: 'error' as const, message: `YAML 语法错误：${e?.message || '解析失败'}` }],
        groups: 0,
        proxies: 0,
        rules: 0,
        kind: 'yaml' as const,
      }
    }
  }, [listPreviewContent, listPreviewTemplateName])

  const previewMatchStats = useMemo(() => {
    const q = previewSearch.trim().toLowerCase()
    if (!q) return { tpl: 0, final: 0 }
    const countMatches = (text: string) =>
      text.split('\n').reduce((acc, line) => acc + (line.toLowerCase().includes(q) ? 1 : 0), 0)
    return {
      tpl: countMatches(formattedTemplateSource),
      final: countMatches(listPreviewContent),
    }
  }, [previewSearch, formattedTemplateSource, listPreviewContent])

  const renderCodeLines = useCallback(
    (text: string) => {
      const q = previewSearch.trim().toLowerCase()
      const lines = text.split('\n')
      if (!q) return text
      const matched = lines
        .map((line, idx) => ({ line, num: idx + 1, hit: line.toLowerCase().includes(q) }))
        .filter((item) => (!previewOnlyMatch ? true : item.hit))
      if (matched.length === 0) {
        return <span className="text-muted-foreground">未命中关键字「{previewSearch}」</span>
      }
      return matched.map(({ line, num, hit }) => (
        <span key={num} className={hit ? cn('block', s.matchLine) : 'block'}>
          {previewOnlyMatch ? `${String(num).padStart(4, ' ')} | ${line}` : line}
        </span>
      ))
    },
    [previewSearch, previewOnlyMatch]
  )

  const activeHistorySnaps = useMemo<TemplateSnapshot[]>(
    () => (historyTarget ? listTemplateSnapshots(historyTarget) : []),
    [historyTarget, snapVersion]
  )
  const selectedSnap = useMemo(
    () => activeHistorySnaps.find((x) => x.id === selectedSnapId) ?? activeHistorySnaps[0] ?? null,
    [activeHistorySnaps, selectedSnapId]
  )
  const selectedDiff = useMemo(() => {
    if (!selectedSnap) return null
    return computeLineDiff(selectedSnap.content, historyLiveContent)
  }, [selectedSnap, historyLiveContent])

  return (
    <div className="min-h-svh bg-background">
      <main className="mx-auto w-full max-w-7xl px-4 py-8 sm:px-6 pt-24">
        <div className={s.page}>
          {/* Frosted Command Header */}
          <header className={s.hero}>
            <div className={s.heroLeft}>
              <div className={s.heroTitleRow}>
                <span className={s.beacon} aria-hidden />
                <h1>模板管理</h1>
              </div>
              <p className={s.heroSub}>
                管理 Clash / Mihomo、Surge、Loon、Quantumult X 与 sing-box 规则模板，并指定各客户端个人默认策略。
              </p>
            </div>
            <div className={s.heroActions}>
              <span className={s.statPill}>
                <strong>{templates.length}</strong> 个模板 · <strong>{publicCount}</strong> 公开
              </span>
              {profile?.role === 'admin' && (
                <Button onClick={() => setIsUploadDialogOpen(true)}>
                  <Plus className="h-4 w-4" />
                  新建模板
                </Button>
              )}
            </div>
          </header>

          {/* 5-Slot Client Default Strategy Dock */}
          <section className={s.dockSection} aria-label="客户端个人默认模板">
            <div className={s.dockHead}>
              <span className={s.dockHeadTitle}>
                <Layers className="h-3.5 w-3.5" />
                客户端个人默认策略
              </span>
              <span className={s.dockHeadHint}>
                点击客户端卡片可快速筛选下方模板
              </span>
            </div>
            <div className={s.defaultDock}>
              {CLIENT_ORDER.map((fmt) => {
                const meta = CLIENT_META[fmt]
                const activeName = defaultTemplates?.[meta.defaultKey] || ''
                const isActiveFilter = formatFilter === fmt
                return (
                  <button
                    key={fmt}
                    type="button"
                    className={s.slotCard}
                    data-configured={Boolean(activeName)}
                    data-active={isActiveFilter}
                    style={
                      {
                        '--slot-color': meta.color,
                        '--slot-soft': meta.soft,
                      } as CSSProperties
                    }
                    onClick={() => setFormatFilter((cur) => (cur === fmt ? 'all' : fmt))}
                    title={activeName ? `${meta.label} 默认：${activeName}` : `${meta.label} 暂未指定默认模板`}
                  >
                    <div className={s.slotTop}>
                      <span className={s.slotName}>
                        <i className={s.slotDot} />
                        {meta.short}
                      </span>
                      <span className={s.slotExt}>.{meta.ext}</span>
                    </div>
                    <div className={s.slotValue} data-empty={!activeName}>
                      {activeName ? (
                        <>
                          <Star className={cn('h-3.5 w-3.5', s.slotStar)} />
                          <span>{activeName}</span>
                          <span
                            role="button"
                            tabIndex={0}
                            className={s.slotClear}
                            title={`清除 ${meta.short} 个人默认模板`}
                            aria-label={`清除 ${meta.short} 个人默认模板`}
                            onClick={(e) => {
                              e.stopPropagation()
                              clearDefaultMutation.mutate(fmt)
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault()
                                e.stopPropagation()
                                clearDefaultMutation.mutate(fmt)
                              }
                            }}
                          >
                            <X className="h-3 w-3" />
                          </span>
                        </>
                      ) : (
                        <span>未指定默认</span>
                      )}
                    </div>
                  </button>
                )
              })}
            </div>
          </section>

          {/* Main Template Studio Workspace */}
          <section className={s.workspace} aria-label="模板列表">
            <div className={s.toolbar}>
              <div className={s.filterGroup} role="group" aria-label="按客户端格式筛选">
                <button
                  type="button"
                  className={s.filterBtn}
                  aria-pressed={formatFilter === 'all'}
                  onClick={() => setFormatFilter('all')}
                >
                  全部
                  <span className={s.filterCount}>{templates.length}</span>
                </button>
                {CLIENT_ORDER.map((fmt) => {
                  const meta = CLIENT_META[fmt]
                  const count = formatCounts[fmt]
                  return (
                    <button
                      key={fmt}
                      type="button"
                      className={s.filterBtn}
                      aria-pressed={formatFilter === fmt}
                      onClick={() => setFormatFilter(fmt)}
                    >
                      {meta.short}
                      <span className={s.filterCount}>{count}</span>
                    </button>
                  )
                })}
              </div>

              <div className={s.toolbarRight}>
                {profile?.role === 'admin' && linkedSourceCount > 0 && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={batchSyncing}
                    onClick={handleBatchSyncSources}
                    title={`批量拉取更新 ${linkedSourceCount} 个已绑定远程链接的模板`}
                  >
                    <RefreshCw className={cn('h-3.5 w-3.5', batchSyncing && 'animate-spin')} />
                    {batchSyncing ? '同步中…' : `全部同步源 (${linkedSourceCount})`}
                  </Button>
                )}
                <div className={s.searchWrap}>
                  <Search className={cn('h-3.5 w-3.5', s.searchIcon)} />
                  <Input
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="搜索模板文件名…"
                    className={s.searchInput}
                    aria-label="搜索模板文件名"
                  />
                </div>
              </div>
            </div>

            {isLoading ? (
              <div className={s.emptyState}>
                <span className="text-sm text-muted-foreground">正在加载模板列表…</span>
              </div>
            ) : filteredTemplates.length === 0 ? (
              <div className={s.emptyState}>
                <span className={s.emptyIcon}>
                  <FileCode2 className="h-5 w-5" />
                </span>
                <strong>{templates.length === 0 ? '暂无规则模板' : '当前筛选条件下无匹配模板'}</strong>
                <p>
                  {templates.length === 0
                    ? '点击右上角「新建模板」，支持上传本地文件、粘贴内容或直接从远程链接导入。'
                    : '尝试切换客户端格式或清空搜索关键字，也可直接新建该客户端模板。'}
                </p>
                {templates.length > 0 && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setFormatFilter('all')
                      setSearchQuery('')
                    }}
                  >
                    显示全部模板
                  </Button>
                )}
              </div>
            ) : (
              <div className={s.list}>
                {filteredTemplates.map((name) => {
                  const fmt = detectFormat(name)
                  const meta = CLIENT_META[fmt]
                  const isDefault = isDefaultTemplate(name)
                  const isPublic = Boolean(visibility[name])
                  const sourceUrl = templateSources[name]
                  const isAdmin = profile?.role === 'admin'

                  return (
                    <article
                      key={name}
                      className={s.rowCard}
                      data-default={isDefault}
                      style={
                        {
                          '--slot-color': meta.color,
                          '--slot-soft': meta.soft,
                        } as CSSProperties
                      }
                    >
                      <div className={s.rowIdentity}>
                        <div className={s.formatTile} aria-hidden>
                          <FileCode2 className="h-4 w-4" />
                          <span>{meta.ext}</span>
                        </div>
                        <div className={s.rowInfo}>
                          <div className={s.nameLine}>
                            <span className={s.fileName}>{name}</span>
                            {isDefault && (
                              <span className={s.defaultPill}>
                                <Star className="h-3 w-3 fill-current" />
                                个人默认
                              </span>
                            )}
                          </div>
                          <div className={s.metaRow}>
                            <span className={s.formatChip}>{meta.label}</span>
                            {isAdmin ? (
                              <button
                                type="button"
                                className={s.visBtn}
                                data-public={isPublic}
                                onClick={() => visibilityMutation.mutate(name)}
                                title={isPublic ? '点击切换为仅管理员可见' : '点击公开给普通用户使用'}
                                aria-label={isPublic ? `${name} 当前公开，点击设为私有` : `${name} 当前私有，点击设为公开`}
                              >
                                {isPublic ? (
                                  <>
                                    <Globe2 className="h-3 w-3" />
                                    公开 · 全员可用
                                  </>
                                ) : (
                                  <>
                                    <Lock className="h-3 w-3" />
                                    仅管理员私有
                                  </>
                                )}
                              </button>
                            ) : (
                              <span className={s.visBtn} data-public={isPublic}>
                                {isPublic ? (
                                  <>
                                    <Globe2 className="h-3 w-3" />
                                    公开模板
                                  </>
                                ) : (
                                  <>
                                    <Lock className="h-3 w-3" />
                                    私有模板
                                  </>
                                )}
                              </span>
                            )}
                            {sourceUrl ? (
                              <button
                                type="button"
                                className={s.sourceChip}
                                data-linked="true"
                                onClick={() => setSourceUpdating(name)}
                                title={`远程源：${sourceUrl}（点击更新）`}
                              >
                                <Link2 className="h-3 w-3" />
                                {formatSourceHost(sourceUrl)}
                              </button>
                            ) : (
                              <span className={s.sourceChip}>本地维护</span>
                            )}
                          </div>
                        </div>
                      </div>

                      <div className={s.rowActions}>
                        {isAdmin && (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => handleEdit(name)}
                            aria-label={`编辑 ${name}`}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                            编辑
                          </Button>
                        )}
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => handleListPreview(name)}
                          aria-label={`预览 ${name}`}
                        >
                          <Eye className="h-3.5 w-3.5" />
                          预览
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          className={isDefault ? s.starActiveBtn : undefined}
                          onClick={() => defaultMutation.mutate(name)}
                          title={isDefault ? '已是当前客户端个人默认模板' : `设为 ${meta.short} 个人默认模板`}
                          aria-label={isDefault ? `${name} 已是个人默认` : `将 ${name} 设为个人默认`}
                        >
                          <Star className={cn('h-3.5 w-3.5', isDefault && 'fill-current')} />
                          {isDefault ? '已默认' : '设默认'}
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8"
                          onClick={() => handleDownloadTemplate(name)}
                          title="导出下载源文件"
                          aria-label={`导出 ${name}`}
                        >
                          <Download className="h-4 w-4" />
                        </Button>
                        {isAdmin && (
                          <>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-8 w-8"
                              onClick={() => {
                                setRenamingTemplate(name)
                                setNewTemplateName(name)
                                setIsRenameDialogOpen(true)
                              }}
                              title="重命名模板"
                              aria-label={`重命名 ${name}`}
                            >
                              <FilePenLine className="h-4 w-4" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-8 w-8"
                              onClick={() => handleCloneTemplate(name)}
                              title="克隆副本（灰度修改用）"
                              aria-label={`克隆 ${name}`}
                            >
                              <CopyPlus className="h-4 w-4" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-8 px-2"
                              onClick={() => handleOpenHistory(name)}
                              title="查看本地版本快照与差异回滚"
                              aria-label={`历史快照 ${name}`}
                            >
                              <History className="h-4 w-4" />
                              {snapCounts[name] > 0 && (
                                <span className={s.snapBadge}>{snapCounts[name]}</span>
                              )}
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-8 w-8"
                              onClick={() => setSourceUpdating(name)}
                              title={sourceUrl ? `从链接更新：${sourceUrl}` : '从远程链接覆盖更新'}
                              aria-label={`从链接更新 ${name}`}
                            >
                              <RefreshCw className={cn('h-4 w-4', sourceUrl && 'text-primary')} />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-8 w-8 text-destructive hover:text-destructive hover:bg-destructive/10"
                              onClick={() => handleDelete(name)}
                              title="删除模板"
                              aria-label={`删除 ${name}`}
                            >
                              <Trash2 className="h-4 w-4" />
                            </Button>
                          </>
                        )}
                      </div>
                    </article>
                  )
                })}
              </div>
            )}
          </section>
        </div>

      {/* Editor Dialog */}
      <Dialog open={isEditorOpen} onOpenChange={(open) => !open && handleCloseEditor()}>
        <DialogContent className={cn(
          "h-[90vh] flex flex-col",
          isMobile ? "!w-[95vw] !max-w-[95vw] p-4" : "!w-[85vw] !max-w-[85vw]"
        )} showCloseButton={false}>
          <DialogHeader className="flex-shrink-0">
            <div className={cn(
              "flex justify-between gap-4",
              isMobile ? "flex-col items-start" : "items-center"
            )}>
              <div>
                <DialogTitle className="break-all">{editingTemplateName}</DialogTitle>
                <DialogDescription>编辑模板配置</DialogDescription>
              </div>
              <div className={cn(
                "flex items-center gap-2",
                isMobile ? "w-full justify-between" : ""
              )}>
                {isDirty && <Badge variant="secondary">未保存</Badge>}
                <div className="flex gap-2">
                  <Button onClick={handleSave} disabled={updateMutation.isPending} size={isMobile ? "sm" : "default"}>
                    <Save className="h-4 w-4 mr-1 sm:mr-2" />
                    保存
                  </Button>
                  <Button variant="outline" onClick={handleCloseEditor} size={isMobile ? "sm" : "default"}>
                    关闭
                  </Button>
                </div>
              </div>
            </div>
          </DialogHeader>

          {/* Mobile: Preview below save button */}
          {isMobile && (
            <div className="flex-shrink-0 border-b pb-4 mt-2">
              <Collapsible open={isPreviewOpen} onOpenChange={setIsPreviewOpen}>
                <CollapsibleTrigger asChild>
                  <Button variant="outline" className="w-full h-8 text-sm">
                    {isPreviewOpen ? '收起配置预览' : '展开配置预览'}
                  </Button>
                </CollapsibleTrigger>
                <CollapsibleContent className="mt-4 h-[250px]">
                  <TemplatePreview
                    content={previewContent}
                    isLoading={isPreviewLoading}
                    onRefresh={handlePreview}
                    title="代理组配置"
                    className="h-full"
                  />
                </CollapsibleContent>
              </Collapsible>
            </div>
          )}

          <div className={cn(
            "flex-1 flex gap-4 overflow-hidden mt-4",
            isMobile ? "flex-col" : "flex-row"
          )}>
            {/* Editor Panel - Left column on tablet/desktop */}
            <div className={cn(
              "flex flex-col overflow-hidden",
              isMobile ? "w-full flex-1" : isTablet ? "w-[55%]" : "w-[40%]"
            )}>
              <Tabs value={editorTab} onValueChange={handleTabChange} className="flex flex-col h-full overflow-hidden">
				<TabsList className={cn("flex-shrink-0 w-full grid", isTextTemplate ? "grid-cols-1" : "grid-cols-2")}>
				  {!isTextTemplate && <TabsTrigger value="visual">可视化编辑</TabsTrigger>}
				  <TabsTrigger value="yaml">{isTextTemplate ? `${textTemplateLabel} 配置` : 'YAML 代码'}</TabsTrigger>
                </TabsList>

				{!isTextTemplate && <TabsContent value="visual" className="flex-1 min-h-0 overflow-hidden mt-4 flex flex-col data-[state=inactive]:hidden">
                  <ScrollArea className="flex-1 h-full">
                    <div className="space-y-3 pb-4 pr-3">
                      {/* Region Proxy Groups Toggle */}
                      <div className="flex items-center justify-between p-3 border rounded-lg bg-muted/30">
                        <div className="flex flex-col sm:flex-row sm:items-center gap-1 sm:gap-2">
                          <Label htmlFor="region-toggle" className="font-medium">开启区域代理组</Label>
                          <span className="text-xs text-muted-foreground">自动添加按地区分类的代理组</span>
                        </div>
                        <Switch
                          id="region-toggle"
                          checked={enableRegionProxyGroups}
                          onCheckedChange={handleRegionProxyGroupsToggle}
                        />
                      </div>

                      {proxyGroups.map((group, index) => (
                        <ProxyGroupEditor
                          key={index}
                          group={group}
                          index={index}
                          allGroupNames={proxyGroups.map(g => g.name)}
                          onChange={handleProxyGroupChange}
                          onDelete={handleProxyGroupDelete}
                          onMoveUp={handleProxyGroupMoveUp}
                          onMoveDown={handleProxyGroupMoveDown}
                          isFirst={index === 0}
                          isLast={index === proxyGroups.length - 1}
                          showRegionToggle={enableRegionProxyGroups}
                          isRegionGroup={regionGroupNames.includes(group.name)}
                          variables={templateVariables}
                        />
                      ))}
                      <Button variant="outline" className="w-full mt-2" onClick={handleAddProxyGroup}>
                        <Plus className="h-4 w-4 mr-2" />
                        添加代理组
                      </Button>
                    </div>
                  </ScrollArea>
				</TabsContent>}

                <TabsContent value="yaml" className="flex-1 min-h-0 overflow-hidden mt-4 flex flex-col data-[state=inactive]:hidden">
                  <Textarea
                    value={templateContent}
                    onChange={(e) => handleYamlChange(e.target.value)}
                    className="flex-1 font-mono text-xs sm:text-sm resize-none p-4"
					placeholder={isSurgeTemplate ? 'Surge .conf 配置内容...' : isLoonTemplate ? 'Loon .lcf 配置内容...' : isQXTemplate ? 'Quantumult X .qx 配置内容...' : isSingboxTemplate ? 'sing-box .json 配置内容...' : 'YAML 内容...'}
                  />
                </TabsContent>
              </Tabs>
            </div>

            {/* Preview Panel - Right column(s) on tablet/desktop */}
            {!isMobile && (
              <div className={cn(
                "border-l pl-4 flex overflow-hidden",
                isTablet ? "w-[45%]" : "w-[60%]"
              )}>
                <TemplatePreview
                  content={previewContent}
                  isLoading={isPreviewLoading}
                  onRefresh={handlePreview}
                  className="flex-1 h-full"
                  title="代理组配置"
                />
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* Upload Dialog */}
      <TemplateUploadDialog
        open={isUploadDialogOpen}
        onOpenChange={setIsUploadDialogOpen}
        onUpload={(file) => uploadMutation.mutate(file)}
        onCreate={(name, content, sourceUrl) => createMutation.mutate({ name, content, sourceUrl })}
        isLoading={uploadMutation.isPending || createMutation.isPending}
      />

      {/* 从链接更新对话框 */}
      <TemplateSourceUpdateDialog
        name={sourceUpdating}
        sourceUrl={sourceUpdating ? templateSources[sourceUpdating] : ''}
        onBeforeOverwrite={(tplName) => backupBeforeWrite(tplName, '从链接覆盖前快照')}
        onClose={() => setSourceUpdating(null)}
      />

      {/* List Preview Dialog */}
      <Dialog
        open={listPreviewOpen}
        onOpenChange={(open) => {
          setListPreviewOpen(open)
          if (!open) {
            setPreviewSearch('')
            setPreviewOnlyMatch(false)
          }
        }}
      >
        <DialogContent className={cn(
          "h-[88vh] flex flex-col",
          isMobile ? "!w-[95vw] !max-w-[95vw] p-4" : "!w-[92vw] !max-w-[92vw]"
        )} showCloseButton={false}>
          <DialogHeader className="flex-shrink-0 pb-2 border-b border-border">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <DialogTitle className="flex items-center gap-2 break-all font-mono text-base">
                  <FileCode2 className="h-4 w-4 text-primary shrink-0" />
                  {listPreviewTemplateName}
                </DialogTitle>
                <DialogDescription className="hidden sm:block mt-1">
                  左侧为模板源文件，右侧为注入当前节点后的最终订阅配置（支持实时语法校验与规则检索）
                </DialogDescription>
              </div>
              <Button variant="outline" onClick={() => setListPreviewOpen(false)} size="sm">
                关闭
              </Button>
            </div>
          </DialogHeader>

          {!listPreviewLoading && (
            <div className="flex-shrink-0 space-y-2">
              <div className={s.diagBar}>
                <div className={s.diagLeft}>
                  {previewDiagnostics && (
                    <>
                      <span
                        className={s.diagStatus}
                        data-tone={
                          previewDiagnostics.errors > 0
                            ? 'danger'
                            : previewDiagnostics.warnings > 0
                              ? 'warn'
                              : 'ok'
                        }
                      >
                        {previewDiagnostics.errors > 0 ? (
                          <AlertTriangle className="h-3.5 w-3.5" />
                        ) : (
                          <ShieldCheck className="h-3.5 w-3.5" />
                        )}
                        {previewDiagnostics.errors > 0
                          ? `发现 ${previewDiagnostics.errors} 项错误`
                          : previewDiagnostics.warnings > 0
                            ? `通过（${previewDiagnostics.warnings} 项提示）`
                            : '配置校验通过'}
                      </span>
                      <span className={s.diagMetric}>
                        代理组 <strong>{previewDiagnostics.groups}</strong>
                      </span>
                      {previewDiagnostics.kind === 'yaml' && (
                        <span className={s.diagMetric}>
                          节点 <strong>{previewDiagnostics.proxies}</strong>
                        </span>
                      )}
                      <span className={s.diagMetric}>
                        规则 <strong>{previewDiagnostics.rules}</strong>
                      </span>
                    </>
                  )}
                </div>
                <div className={s.diagSearch}>
                  <div className={s.searchWrap} style={{ width: '230px' }}>
                    <Search className={cn('h-3.5 w-3.5', s.searchIcon)} />
                    <Input
                      value={previewSearch}
                      onChange={(e) => setPreviewSearch(e.target.value)}
                      placeholder="搜规则/域名/节点，如 OpenAI…"
                      className={s.searchInput}
                    />
                  </div>
                  {previewSearch.trim() && (
                    <>
                      <span className={s.diagMetric}>
                        命中 <strong>{previewMatchStats.tpl}</strong> / <strong>{previewMatchStats.final}</strong> 行
                      </span>
                      <Button
                        variant={previewOnlyMatch ? 'default' : 'outline'}
                        size="sm"
                        className="h-8 text-xs"
                        onClick={() => setPreviewOnlyMatch((v) => !v)}
                      >
                        {previewOnlyMatch ? '显示全部行' : '仅看匹配行'}
                      </Button>
                    </>
                  )}
                </div>
              </div>
              {previewDiagnostics && previewDiagnostics.issues.length > 0 && (
                <div className={s.issueList}>
                  {previewDiagnostics.issues.slice(0, 8).map((issue, idx) => (
                    <div key={idx} className={s.issueRow} data-level={issue.level}>
                      <span>[{issue.level.toUpperCase()}]</span>
                      <span>
                        {issue.location ? `${issue.location}: ` : ''}
                        {issue.message}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className={cn("flex-1 min-h-0 overflow-hidden flex gap-4", isMobile ? "flex-col" : "flex-row")}>
            {listPreviewLoading ? (
              <div className="flex items-center justify-center w-full h-full">
                <span className="text-muted-foreground text-sm">正在生成预览…</span>
              </div>
            ) : (
              <>
                {/* Left: Template Config */}
                <div className={cn(s.codePane, isMobile ? "h-1/2 w-full" : "w-1/2")}>
                  <div className={s.codePaneHead}>
                    <span className={s.codePaneTitle}>
                      <i className={s.codePaneDot} style={{ background: '#2563eb' }} />
                      模板源文件
                    </span>
                    <div className={s.codePaneMeta}>
                      <span className={s.lineCount}>
                        {formattedTemplateSource ? formattedTemplateSource.split('\n').length : 0} 行
                      </span>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs"
                        onClick={() => handleCopyPane('tpl', listPreviewTemplateContent)}
                        disabled={!listPreviewTemplateContent}
                      >
                        {copiedPane === 'tpl' ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                        {copiedPane === 'tpl' ? '已复制' : '复制'}
                      </Button>
                    </div>
                  </div>
                  <div className={s.codeScroll}>
                    <pre className={s.codePre}>{renderCodeLines(formattedTemplateSource)}</pre>
                  </div>
                </div>
                {/* Right: Final Subscription Config */}
                <div className={cn(s.codePane, isMobile ? "h-1/2 w-full" : "w-1/2")}>
                  <div className={s.codePaneHead}>
                    <span className={s.codePaneTitle}>
                      <i className={s.codePaneDot} style={{ background: '#0d9488' }} />
                      最终订阅配置
                    </span>
                    <div className={s.codePaneMeta}>
                      <span className={s.lineCount}>
                        {listPreviewContent ? listPreviewContent.split('\n').length : 0} 行
                      </span>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs"
                        onClick={() => handleCopyPane('final', listPreviewContent)}
                        disabled={!listPreviewContent}
                      >
                        {copiedPane === 'final' ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                        {copiedPane === 'final' ? '已复制' : '复制'}
                      </Button>
                    </div>
                  </div>
                  <div className={s.codeScroll}>
                    <pre className={s.codePre}>{renderCodeLines(listPreviewContent)}</pre>
                  </div>
                </div>
              </>
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* Snapshot History & Diff Rollback Dialog */}
      <Dialog open={!!historyTarget} onOpenChange={(open) => !open && setHistoryTarget(null)}>
        <DialogContent className={cn(
          "h-[82vh] flex flex-col",
          isMobile ? "!w-[95vw] !max-w-[95vw] p-4" : "!w-[86vw] !max-w-[86vw]"
        )} showCloseButton={false}>
          <DialogHeader className="flex-shrink-0 pb-2 border-b border-border">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <DialogTitle className="flex items-center gap-2 font-mono text-base">
                  <History className="h-4 w-4 text-primary shrink-0" />
                  历史快照 · {historyTarget}
                </DialogTitle>
                <DialogDescription className="mt-1">
                  每次编辑保存或远程覆盖前自动记录本地版本快照（最多 10 份），支持 Diff 差异对比与一键回滚。
                </DialogDescription>
              </div>
              <div className="flex items-center gap-2">
                {historyTarget && historyLiveContent && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      saveTemplateSnapshot(historyTarget, historyLiveContent, '手动备份快照')
                      setSnapVersion((v) => v + 1)
                      toast.success('已创建手动快照')
                    }}
                  >
                    立即拍一张快照
                  </Button>
                )}
                <Button variant="outline" size="sm" onClick={() => setHistoryTarget(null)}>
                  关闭
                </Button>
              </div>
            </div>
          </DialogHeader>

          {historyLoading ? (
            <div className="flex-1 flex items-center justify-center text-sm text-muted-foreground">
              正在读取当前模板内容…
            </div>
          ) : activeHistorySnaps.length === 0 ? (
            <div className={s.emptyState}>
              <span className={s.emptyIcon}>
                <History className="h-5 w-5" />
              </span>
              <strong>暂无历史快照</strong>
              <p>每次保存或远程覆盖前会自动留存快照，你也可以点击右上角「立即拍一张快照」手动留档。</p>
            </div>
          ) : (
            <div className={s.snapLayout}>
              <div className={s.snapList}>
                {activeHistorySnaps.map((snap) => (
                  <button
                    key={snap.id}
                    type="button"
                    className={s.snapItem}
                    data-active={selectedSnap?.id === snap.id}
                    onClick={() => setSelectedSnapId(snap.id)}
                  >
                    <strong>{snap.note}</strong>
                    <small>{new Date(snap.ts).toLocaleString('zh-CN', { hour12: false })}</small>
                    <small>{snap.lines} 行 · {(snap.bytes / 1024).toFixed(1)} KB</small>
                  </button>
                ))}
              </div>
              {selectedSnap && selectedDiff && (
                <div className={s.codePane}>
                  <div className={s.codePaneHead}>
                    <span className={s.codePaneTitle}>
                      快照 vs 当前线上版本
                    </span>
                    <div className={s.codePaneMeta}>
                      <span className={s.lineCount}>
                        +{selectedDiff.added} / -{selectedDiff.removed} 行差异
                      </span>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs text-destructive hover:text-destructive"
                        onClick={() => {
                          if (!historyTarget) return
                          deleteTemplateSnapshot(historyTarget, selectedSnap.id)
                          setSnapVersion((v) => v + 1)
                          toast.success('已删除该条快照')
                        }}
                      >
                        删除快照
                      </Button>
                      <Button
                        size="sm"
                        className="h-7 px-2.5 text-xs"
                        disabled={updateMutation.isPending}
                        onClick={() => {
                          if (!historyTarget) return
                          updateMutation.mutate({
                            name: historyTarget,
                            content: selectedSnap.content,
                            note: '历史快照回滚',
                          })
                        }}
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                        回滚到此版本
                      </Button>
                    </div>
                  </div>
                  <div className={s.codeScroll}>
                    <pre className={s.codePre}>
                      {selectedDiff.added === 0 && selectedDiff.removed === 0
                        ? '该快照内容与当前线上模板完全一致。'
                        : selectedDiff.lines.map((line, idx) => (
                            <span
                              key={idx}
                              className={
                                line.type === 'add'
                                  ? s.diffLineAdd
                                  : line.type === 'del'
                                    ? s.diffLineDel
                                    : s.diffLineSame
                              }
                            >
                              {line.type === 'add' ? '+ ' : line.type === 'del' ? '- ' : '  '}
                              {line.text}
                            </span>
                          ))}
                    </pre>
                  </div>
                </div>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation Dialog */}
      <AlertDialog open={isDeleteDialogOpen} onOpenChange={setIsDeleteDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认删除</AlertDialogTitle>
            <AlertDialogDescription>
              确定要删除模板 "{deletingTemplateName}" 吗？此操作无法撤销。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => deletingTemplateName && deleteMutation.mutate(deletingTemplateName)}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Rename Dialog */}
      <Dialog open={isRenameDialogOpen} onOpenChange={setIsRenameDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>重命名模板</DialogTitle>
            <DialogDescription>输入新的模板名称</DialogDescription>
          </DialogHeader>
          <div className="py-4">
            <Input
              value={newTemplateName}
              onChange={(e) => setNewTemplateName(e.target.value)}
              placeholder="新模板名称"
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setIsRenameDialogOpen(false)}>
              取消
            </Button>
            <Button
              onClick={() => renamingTemplate && renameMutation.mutate({ oldName: renamingTemplate, newName: newTemplateName })}
              disabled={renameMutation.isPending || !newTemplateName.trim()}
            >
              确认
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Close Confirmation Dialog */}
      <AlertDialog open={isCloseConfirmOpen} onOpenChange={setIsCloseConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认关闭</AlertDialogTitle>
            <AlertDialogDescription>
              有未保存的更改，确定要关闭吗？
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={doCloseEditor}>
              确定关闭
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Draft Recovery Dialog */}
      <AlertDialog open={isDraftRecoveryOpen} onOpenChange={setIsDraftRecoveryOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>恢复本地缓存</AlertDialogTitle>
            <AlertDialogDescription>
              检测到未保存的本地缓存，是否恢复？
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={handleDiscardDraft}>放弃</AlertDialogCancel>
            <AlertDialogAction onClick={handleRecoverDraft}>恢复</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      </main>
    </div>
  )
}
