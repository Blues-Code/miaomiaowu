import { useState } from 'react'
import { load as parseYAML, dump as dumpYAML } from 'js-yaml'
import { toast } from 'sonner'
import {
  validateClashConfig,
  formatValidationIssues,
} from '@/lib/clash-validator'
import {
  resolveV2TemplateSelection,
  v2TemplateToV3Filename,
  convertV2RuleSourceToV3,
  uploadV3Template,
} from '@/lib/template-v2-to-v3'
import { type SubscribeFile } from '@/components/subscribe-files/model'
import { type FileActions } from '@/components/subscribe-files/use-file-actions'
import { type FileEditors } from '@/components/subscribe-files/use-file-editors'
import { type FilesData } from '@/components/subscribe-files/use-files-data'
import { type FilesState } from '@/components/subscribe-files/use-files-state'

/** 各对话框的打开和提交 */
export function useFileForms(
  page: FilesState & FilesData & FileActions & FileEditors
) {
  const {
    editingFile,
    editorValue,
    setValidationError,
    saveMutation,
    fileContentQuery,
    setEditorValue,
    setIsDirty,
    aggregateForm,
    v2UserTemplates,
    v3Templates,
    queryClient,
    createAggregateMutation,
    uploadFile,
    uploadForm,
    uploadMutation,
    deleteMutation,
    setEditingMetadata,
    setMetadataForm,
    setEditMetadataDialogOpen,
    editingMetadata,
    metadataForm,
    updateMetadataMutation,
    setEditingConfigFile,
    setEditConfigDialogOpen,
    editingConfigFile,
    configContent,
    saveConfigMutation,
  } = page

  // 聚合订阅选了 V2 模板时,先转换为 V3 模板文件再绑定(issue #125)
  const [isConvertingV2Template, setIsConvertingV2Template] = useState(false)
  // 节点筛选模式:新订阅默认 node;编辑老订阅有 selected_tags 但无 selected_node_ids 时进 tag(向后兼容)
  const [pickerMode, setPickerMode] = useState<'tag' | 'node'>('node')

  const handleSave = () => {
    if (!editingFile) return
    try {
      parseYAML(editorValue || '')
      setValidationError(null)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'YAML 解析失败'
      setValidationError(message)
      toast.error('保存失败，YAML 格式错误')
      return
    }

    saveMutation.mutate({ file: editingFile.filename, content: editorValue })
  }

  const handleReset = () => {
    if (!fileContentQuery.data) return
    setEditorValue(fileContentQuery.data.content ?? '')
    setIsDirty(false)
    setValidationError(null)
  }

  const handleCreateAggregate = async () => {
    if (!aggregateForm.name.trim()) {
      toast.error('请输入订阅名称')
      return
    }
    if (aggregateForm.selected_tags.length === 0) {
      toast.error('请至少选择一个源订阅/标签')
      return
    }

    // 选中的是 V2 模板:转换为 V3 模板文件后绑定;同名 V3 文件已存在则直接复用
    let templateFilename = aggregateForm.template_filename
    const v2Selection = resolveV2TemplateSelection(
      templateFilename,
      v2UserTemplates
    )
    if (v2Selection) {
      const v3Filename = v2TemplateToV3Filename(v2Selection.baseName)
      if (v3Templates.some((t) => t.filename === v3Filename)) {
        templateFilename = v3Filename
      } else {
        setIsConvertingV2Template(true)
        try {
          const content = await convertV2RuleSourceToV3(
            v2Selection.ruleSourceUrl
          )
          templateFilename = await uploadV3Template(v3Filename, content)
          queryClient.invalidateQueries({ queryKey: ['template-v3-list'] })
          queryClient.invalidateQueries({ queryKey: ['rule-templates'] })
          toast.success(`已将 V2 模板转换为 V3 模板：${templateFilename}`)
        } catch (error: any) {
          toast.error(error.response?.data?.error || 'V2 模板转换失败')
          return
        } finally {
          setIsConvertingV2Template(false)
        }
      }
    }

    createAggregateMutation.mutate({
      name: aggregateForm.name.trim(),
      description: aggregateForm.description.trim() || undefined,
      filename: aggregateForm.filename.trim() || undefined,
      selected_tags: aggregateForm.selected_tags,
      template_filename: templateFilename || undefined,
    })
  }

  const handleUpload = () => {
    if (!uploadFile) {
      toast.error('请选择文件')
      return
    }
    if (uploadForm.overwrite_id === 0 && !uploadForm.name && !uploadFile.name) {
      toast.error('请填写订阅名称')
      return
    }
    uploadMutation.mutate()
  }

  const handleDelete = (id: number) => {
    deleteMutation.mutate(id)
  }

  const handleEditMetadata = (file: SubscribeFile) => {
    setEditingMetadata(file)
    const nodeIDs = file.selected_node_ids || []
    const tags = file.selected_tags || []
    setMetadataForm({
      name: file.name,
      description: file.description,
      filename: file.filename,
      template_filename: file.template_filename || '',
      selected_tags: tags,
      selected_node_ids: nodeIDs,
      expire: file.expire_at ? new Date(file.expire_at) : undefined,
      traffic_limit:
        file.traffic_limit != null ? String(file.traffic_limit) : '',
      stats_server_ids: file.stats_server_ids || '',
    })
    // 自动判 mode:有 node_ids → node 模式;只有 tags → tag 模式(老数据)
    setPickerMode(
      nodeIDs.length > 0 ? 'node' : tags.length > 0 ? 'tag' : 'node'
    )
    setEditMetadataDialogOpen(true)
  }

  const handleUpdateMetadata = () => {
    if (!editingMetadata) return
    if (!metadataForm.name.trim()) {
      toast.error('请填写订阅名称')
      return
    }
    if (!metadataForm.filename.trim()) {
      toast.error('请填写文件名')
      return
    }
    updateMetadataMutation.mutate({
      id: editingMetadata.id,
      data: {
        name: metadataForm.name,
        description: metadataForm.description,
        filename: metadataForm.filename,
        template_filename: metadataForm.template_filename || null,
        // 节点 mode → 提交 node_ids 清空 tags;tag mode → 反之
        selected_tags: pickerMode === 'node' ? [] : metadataForm.selected_tags,
        selected_node_ids:
          pickerMode === 'node' ? metadataForm.selected_node_ids : [],
        expire_at: metadataForm.expire
          ? (() => {
              const endOfDay = new Date(metadataForm.expire)
              endOfDay.setHours(23, 59, 59, 999)
              return endOfDay.toISOString()
            })()
          : '',
        traffic_limit: metadataForm.traffic_limit
          ? parseFloat(metadataForm.traffic_limit)
          : null,
        stats_server_ids: metadataForm.stats_server_ids,
      },
    })
  }

  const handleEditConfig = (file: SubscribeFile) => {
    setEditingConfigFile(file)
    setEditConfigDialogOpen(true)
  }

  const handleSaveConfig = () => {
    if (!editingConfigFile) return

    let parsed: any
    try {
      parsed = parseYAML(configContent || '')
    } catch (error) {
      const message = error instanceof Error ? error.message : 'YAML 解析失败'
      toast.error('保存失败，YAML 格式错误：' + message)
      return
    }

    // 校验配置有效性
    const clashValidationResult = validateClashConfig(parsed)

    if (!clashValidationResult.valid) {
      // 有错误级别的问题，阻止保存
      const errorMessage = formatValidationIssues(clashValidationResult.issues)
      toast.error('配置校验失败', {
        description: errorMessage,
        duration: 10000,
      })
      console.error('Clash配置校验失败:', clashValidationResult.issues)
      return
    }

    // 准备保存的内容
    let contentToSave = configContent

    // 如果有自动修复的内容，使用修复后的配置
    if (clashValidationResult.fixedConfig) {
      contentToSave = dumpYAML(clashValidationResult.fixedConfig, {
        lineWidth: -1,
        noRefs: true,
      })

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

    saveConfigMutation.mutate({
      filename: editingConfigFile.filename,
      content: contentToSave,
    })
  }

  return {
    isConvertingV2Template,
    pickerMode,
    setPickerMode,
    handleSave,
    handleReset,
    handleCreateAggregate,
    handleUpload,
    handleDelete,
    handleEditMetadata,
    handleUpdateMetadata,
    handleEditConfig,
    handleSaveConfig,
  }
}
