import { useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import {
  type SubscribeFile,
  type SubscribeFileUpdatePayload,
} from '@/components/subscribe-files/model'
import { type FilesData } from '@/components/subscribe-files/use-files-data'
import { type FilesState } from '@/components/subscribe-files/use-files-state'

/** 订阅的上传、排序、删除、聚合和信息修改 */
export function useFileActions(page: FilesState & FilesData) {
  const { queryClient, files, setAggregateDialogOpen } = page

  // 对话框状态
  const [uploadDialogOpen, setUploadDialogOpen] = useState(false)
  const [aggregateForm, setAggregateForm] = useState({
    name: '',
    description: '',
    filename: '',
    selected_tags: [] as string[],
    template_filename: '',
  })
  const [editMetadataDialogOpen, setEditMetadataDialogOpen] = useState(false)
  const [editingMetadata, setEditingMetadata] = useState<SubscribeFile | null>(
    null
  )

  // 自定义连接Popover状态
  const [customLinkFileId, setCustomLinkFileId] = useState<number | null>(null)

  // 上传表单
  const [uploadForm, setUploadForm] = useState({
    name: '',
    description: '',
    filename: '',
    overwrite_id: 0,
    raw_output: false,
  })
  const [uploadFile, setUploadFile] = useState<File | null>(null)

  // 编辑元数据表单
  const [metadataForm, setMetadataForm] = useState({
    name: '',
    description: '',
    filename: '',
    template_filename: '',
    selected_tags: [] as string[],
    selected_node_ids: [] as number[],
    expire: undefined as Date | undefined,
    traffic_limit: '' as string,
    stats_server_ids: '' as string,
  })

  // 上传文件
  const uploadMutation = useMutation({
    mutationFn: async () => {
      if (!uploadFile) {
        throw new Error('请选择文件')
      }

      const formData = new FormData()
      formData.append('file', uploadFile)
      if (uploadForm.overwrite_id > 0) {
        formData.append('overwrite_id', String(uploadForm.overwrite_id))
      } else {
        formData.append('name', uploadForm.name || uploadFile.name)
        formData.append('description', uploadForm.description)
        formData.append('filename', uploadForm.filename || uploadFile.name)
      }
      if (uploadForm.raw_output) {
        formData.append('raw_output', 'true')
      }

      const response = await api.post(
        '/api/admin/subscribe-files/upload',
        formData,
        {
          headers: {
            'Content-Type': 'multipart/form-data',
          },
        }
      )
      return response.data
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['subscribe-files'] })
      queryClient.invalidateQueries({ queryKey: ['user-subscriptions'] })
      toast.success(
        uploadForm.overwrite_id > 0 ? '文件覆盖成功' : '文件上传成功'
      )
      setUploadDialogOpen(false)
      setUploadForm({
        name: '',
        description: '',
        filename: '',
        overwrite_id: 0,
        raw_output: false,
      })
      setUploadFile(null)
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.error || '上传失败')
    },
  })

  // 排序订阅
  const reorderMutation = useMutation({
    mutationFn: async (ids: number[]) => {
      await api.put('/api/admin/subscribe-files/reorder', { ids })
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['subscribe-files'] })
      queryClient.invalidateQueries({ queryKey: ['user-subscriptions'] })
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.error || '排序失败')
    },
  })

  const handleMoveUp = (index: number) => {
    if (index === 0) return
    const newFiles = [...files]
    ;[newFiles[index - 1], newFiles[index]] = [
      newFiles[index],
      newFiles[index - 1],
    ]
    reorderMutation.mutate(newFiles.map((f) => f.id))
  }

  const handleMoveDown = (index: number) => {
    if (index >= files.length - 1) return
    const newFiles = [...files]
    ;[newFiles[index], newFiles[index + 1]] = [
      newFiles[index + 1],
      newFiles[index],
    ]
    reorderMutation.mutate(newFiles.map((f) => f.id))
  }

  // 删除订阅
  const deleteMutation = useMutation({
    mutationFn: async (id: number) => {
      await api.delete(`/api/admin/subscribe-files/${id}`)
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['subscribe-files'] })
      queryClient.invalidateQueries({ queryKey: ['user-subscriptions'] })
      toast.success('订阅已删除')
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.error || '删除失败')
    },
  })

  // 创建聚合订阅
  const createAggregateMutation = useMutation({
    mutationFn: async (payload: {
      name: string
      description?: string
      filename?: string
      selected_tags: string[]
      template_filename?: string
    }) => {
      const response = await api.post(
        '/api/admin/subscribe-files/create-aggregate',
        payload
      )
      return response.data
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['subscribe-files'] })
      setAggregateDialogOpen(false)
      setAggregateForm({
        name: '',
        description: '',
        filename: '',
        selected_tags: [],
        template_filename: '',
      })
      toast.success('聚合订阅已创建，将随源订阅节点自动更新')
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.error || '创建聚合订阅失败')
    },
  })

  // 更新订阅元数据
  const updateMetadataMutation = useMutation({
    mutationFn: async (payload: {
      id: number
      data: SubscribeFileUpdatePayload
    }) => {
      const response = await api.put(
        `/api/admin/subscribe-files/${payload.id}`,
        payload.data
      )
      return response.data
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['subscribe-files'] })
      queryClient.invalidateQueries({ queryKey: ['user-subscriptions'] })
      toast.success('订阅信息已更新')
      setEditMetadataDialogOpen(false)
      setEditingMetadata(null)
      setMetadataForm({
        name: '',
        description: '',
        filename: '',
        template_filename: '',
        selected_tags: [],
        selected_node_ids: [],
        expire: undefined,
        traffic_limit: '',
        stats_server_ids: '',
      })
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.error || '更新失败')
    },
  })

  // 查询订阅关联的用户短码
  const subscriptionUsersQuery = useQuery({
    queryKey: ['subscription-users', customLinkFileId],
    queryFn: async () => {
      const response = await api.get(
        `/api/admin/subscribe-files/${customLinkFileId}/users`
      )
      return response.data.users as Array<{
        username: string
        user_short_code: string
        custom_user_short_code: string
      }>
    },
    enabled: customLinkFileId !== null,
  })

  // 更新用户自定义短码
  const updateUserShortCodeMutation = useMutation({
    mutationFn: async (payload: {
      username: string
      custom_short_code: string
    }) => {
      await api.post('/api/admin/users/custom-short-code', payload)
    },
    onSuccess: (_data, variables) => {
      toast.success(`${variables.username} 短链接已更新`)
      queryClient.invalidateQueries({
        queryKey: ['subscription-users', customLinkFileId],
      })
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.error || '更新失败')
    },
  })

  return {
    uploadDialogOpen,
    setUploadDialogOpen,
    aggregateForm,
    setAggregateForm,
    editMetadataDialogOpen,
    setEditMetadataDialogOpen,
    editingMetadata,
    setEditingMetadata,
    customLinkFileId,
    setCustomLinkFileId,
    uploadForm,
    setUploadForm,
    uploadFile,
    setUploadFile,
    metadataForm,
    setMetadataForm,
    uploadMutation,
    reorderMutation,
    handleMoveUp,
    handleMoveDown,
    deleteMutation,
    createAggregateMutation,
    updateMetadataMutation,
    subscriptionUsersQuery,
    updateUserShortCodeMutation,
  }
}
export type FileActions = ReturnType<typeof useFileActions>
