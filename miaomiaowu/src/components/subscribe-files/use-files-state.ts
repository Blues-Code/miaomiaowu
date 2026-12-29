import { useMemo, useState } from 'react'
import { useQueryClient, useQuery } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { useAuthStore } from '@/stores/auth-store'
import { api } from '@/lib/api'
import { useExternalSyncSelection } from '@/hooks/use-external-sync-selection'
import { useMediaQuery } from '@/hooks/use-media-query'
import { useProxyGroupCategories } from '@/hooks/use-proxy-groups'
import { type ExternalSubscription } from '@/components/subscribe-files/model'

/** 页面上被多处共用的状态:打开的对话框和正在编辑的对象 */
export function useFilesState() {
  const EDIT_NODES_DRAFT_KEY_PREFIX = 'mmw_edit_nodes_draft_'
  const { auth } = useAuthStore()
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const isMobile = useMediaQuery('(max-width: 640px)')
  const externalSyncSelection = useExternalSyncSelection()

  // 获取代理组配置
  const { data: proxyGroupCategories = [] } = useProxyGroupCategories()

  // 获取用户配置，用于判断模板版本
  const { data: userConfig } = useQuery({
    queryKey: ['user-config'],
    queryFn: async () => {
      const response = await api.get('/api/user/config')
      return response.data as { template_version: string }
    },
    enabled: auth.signedIn,
    staleTime: 5 * 60 * 1000,
  })
  const templateVersion = userConfig?.template_version || 'v2'
  const isV3Mode = templateVersion === 'v3'

  const { data: providerGroupsData = [] } = useQuery({
    queryKey: ['provider-groups'],
    queryFn: async () => {
      const response = await api.get('/api/admin/provider-groups')
      return (response.data?.groups ?? []) as Array<{
        id: string
        name: string
        providers: string[]
      }>
    },
    enabled: auth.signedIn,
    staleTime: 30_000,
    retry: false,
  })

  // 日期格式化器
  const dateFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat('zh-CN', {
        dateStyle: 'medium',
        timeStyle: 'short',
        hour12: false,
      }),
    []
  )

  // 过期时间Popover状态
  const [expirePopoverFileId, setExpirePopoverFileId] = useState<number | null>(
    null
  )
  const [customDateFileId, setCustomDateFileId] = useState<number | null>(null)
  const [mobileExpirePopoverFileId, setMobileExpirePopoverFileId] = useState<
    number | null
  >(null)
  const [mobileCustomDateFileId, setMobileCustomDateFileId] = useState<
    number | null
  >(null)
  const [customLinkInput, setCustomLinkInput] = useState('')
  const [userShortCodes, setUserShortCodes] = useState<Record<string, string>>(
    {}
  )

  // 编辑外部订阅对话框状态
  const [editExternalSubDialogOpen, setEditExternalSubDialogOpen] =
    useState(false)
  const [editingExternalSub, setEditingExternalSub] =
    useState<ExternalSubscription | null>(null)
  const [editExternalSubForm, setEditExternalSubForm] = useState({
    name: '',
    url: '',
    user_agent: '',
    traffic_mode: 'both' as 'download' | 'upload' | 'both' | 'none',
    auto_update: false,
    update_interval_minutes: 60,
    skip_cert_verify: false,
    name_prefix: '',
  })

  // 代理集合Pro对话框状态
  const [proxyProviderProDialogOpen, setProxyProviderProDialogOpen] =
    useState(false)

  return {
    EDIT_NODES_DRAFT_KEY_PREFIX,
    auth,
    queryClient,
    navigate,
    isMobile,
    externalSyncSelection,
    proxyGroupCategories,
    isV3Mode,
    providerGroupsData,
    dateFormatter,
    expirePopoverFileId,
    setExpirePopoverFileId,
    customDateFileId,
    setCustomDateFileId,
    mobileExpirePopoverFileId,
    setMobileExpirePopoverFileId,
    mobileCustomDateFileId,
    setMobileCustomDateFileId,
    customLinkInput,
    setCustomLinkInput,
    userShortCodes,
    setUserShortCodes,
    editExternalSubDialogOpen,
    setEditExternalSubDialogOpen,
    editingExternalSub,
    setEditingExternalSub,
    editExternalSubForm,
    setEditExternalSubForm,
    proxyProviderProDialogOpen,
    setProxyProviderProDialogOpen,
  }
}
export type FilesState = ReturnType<typeof useFilesState>
