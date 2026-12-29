import { useState, useRef, useEffect } from 'react'
import { useQuery, useMutation } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { type FilesState } from '@/components/subscribe-files/use-files-state'

/** 密保密码:临时查看外部订阅的原始地址 */
export function useVault(page: FilesState) {
  const { auth, queryClient } = page

  // 管理员密保密码状态（后端接口级脱敏，验证密保后按需临时查看原链接）
  const { data: vaultStatusData } = useQuery({
    queryKey: ['external-sub-vault-status'],
    queryFn: async () => {
      const response = await api.get(
        '/api/admin/external-subscriptions/vault-status'
      )
      return response.data as { configured: boolean }
    },
    enabled: auth.signedIn,
    retry: false,
  })
  const vaultConfigured = Boolean(vaultStatusData?.configured)
  const [revealedUrls, setRevealedUrls] = useState<Record<number, string>>({})
  const revealTimersRef = useRef<Record<number, number>>({})
  const [vaultDialogOpen, setVaultDialogOpen] = useState(false)
  const [vaultDialogMode, setVaultDialogMode] = useState<
    'reveal' | 'setup' | 'change'
  >('reveal')
  const [vaultTargetSub, setVaultTargetSub] = useState<{
    id: number
    name: string
  } | null>(null)
  const [vaultForm, setVaultForm] = useState({
    vaultPassword: '',
    loginPassword: '',
    currentVaultPassword: '',
    newVaultPassword: '',
    confirmVaultPassword: '',
  })
  const [vaultError, setVaultError] = useState<string | null>(null)

  useEffect(() => {
    return () => {
      for (const timer of Object.values(revealTimersRef.current)) {
        window.clearTimeout(timer)
      }
    }
  }, [])

  const scheduleHideRevealedUrl = (subId: number) => {
    if (revealTimersRef.current[subId]) {
      window.clearTimeout(revealTimersRef.current[subId])
    }
    revealTimersRef.current[subId] = window.setTimeout(() => {
      setRevealedUrls((prev) => {
        if (!(subId in prev)) return prev
        const next = { ...prev }
        delete next[subId]
        return next
      })
      delete revealTimersRef.current[subId]
    }, 60_000)
  }

  const hideRevealedUrl = (subId: number) => {
    if (revealTimersRef.current[subId]) {
      window.clearTimeout(revealTimersRef.current[subId])
      delete revealTimersRef.current[subId]
    }
    setRevealedUrls((prev) => {
      const next = { ...prev }
      delete next[subId]
      return next
    })
  }

  const openVaultRevealDialog = (sub: { id: number; name: string }) => {
    setVaultTargetSub(sub)
    setVaultError(null)
    setVaultForm({
      vaultPassword: '',
      loginPassword: '',
      currentVaultPassword: '',
      newVaultPassword: '',
      confirmVaultPassword: '',
    })
    setVaultDialogMode(vaultConfigured ? 'reveal' : 'setup')
    setVaultDialogOpen(true)
  }

  const openVaultManageDialog = () => {
    setVaultTargetSub(null)
    setVaultError(null)
    setVaultForm({
      vaultPassword: '',
      loginPassword: '',
      currentVaultPassword: '',
      newVaultPassword: '',
      confirmVaultPassword: '',
    })
    setVaultDialogMode(vaultConfigured ? 'change' : 'setup')
    setVaultDialogOpen(true)
  }

  const revealExternalSubMutation = useMutation({
    mutationFn: async (payload: { id: number; vault_password: string }) => {
      const response = await api.post(
        '/api/admin/external-subscriptions/reveal',
        payload
      )
      return response.data as { id: number; name: string; url: string }
    },
    onSuccess: (data) => {
      setRevealedUrls((prev) => ({ ...prev, [data.id]: data.url }))
      scheduleHideRevealedUrl(data.id)
      setVaultDialogOpen(false)
      setVaultError(null)
      toast.success('已临时显示原链接（60 秒后自动重新脱敏）')
    },
    onError: (error: any) => {
      const code = error?.response?.data?.code
      if (code === 'VAULT_NOT_CONFIGURED') {
        setVaultDialogMode('setup')
      }
      setVaultError(error?.response?.data?.error || '密保验证失败')
    },
  })

  const updateVaultPasswordMutation = useMutation({
    mutationFn: async (payload: {
      login_password?: string
      current_vault_password?: string
      new_vault_password: string
    }) => {
      const response = await api.post(
        '/api/admin/external-subscriptions/vault-password',
        payload
      )
      return response.data as { configured: boolean; message: string }
    },
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: ['external-sub-vault-status'] })
      setVaultError(null)
      toast.success('管理员密保密码已保存')
      if (vaultTargetSub) {
        revealExternalSubMutation.mutate({
          id: vaultTargetSub.id,
          vault_password: variables.new_vault_password,
        })
      } else {
        setVaultDialogOpen(false)
      }
    },
    onError: (error: any) => {
      setVaultError(error?.response?.data?.error || '保存密保密码失败')
    },
  })

  const handleVaultSubmit = () => {
    setVaultError(null)
    if (vaultDialogMode === 'reveal') {
      if (!vaultTargetSub) return
      if (!vaultForm.vaultPassword.trim()) {
        setVaultError('请输入密保密码')
        return
      }
      revealExternalSubMutation.mutate({
        id: vaultTargetSub.id,
        vault_password: vaultForm.vaultPassword.trim(),
      })
      return
    }
    const newPwd = vaultForm.newVaultPassword.trim()
    if (newPwd.length < 6) {
      setVaultError('密保密码长度至少 6 位')
      return
    }
    if (newPwd !== vaultForm.confirmVaultPassword.trim()) {
      setVaultError('两次输入的密保密码不一致')
      return
    }
    if (vaultDialogMode === 'setup') {
      if (!vaultForm.loginPassword.trim()) {
        setVaultError('首次设置需验证当前管理员登录密码')
        return
      }
      updateVaultPasswordMutation.mutate({
        login_password: vaultForm.loginPassword,
        new_vault_password: newPwd,
      })
      return
    }
    if (
      !vaultForm.currentVaultPassword.trim() &&
      !vaultForm.loginPassword.trim()
    ) {
      setVaultError('请输入原密保密码，或输入管理员登录密码进行重置')
      return
    }
    updateVaultPasswordMutation.mutate({
      current_vault_password:
        vaultForm.currentVaultPassword.trim() || undefined,
      login_password: vaultForm.loginPassword || undefined,
      new_vault_password: newPwd,
    })
  }

  return {
    vaultConfigured,
    revealedUrls,
    vaultDialogOpen,
    setVaultDialogOpen,
    vaultDialogMode,
    setVaultDialogMode,
    vaultTargetSub,
    vaultForm,
    setVaultForm,
    vaultError,
    setVaultError,
    hideRevealedUrl,
    openVaultRevealDialog,
    openVaultManageDialog,
    revealExternalSubMutation,
    updateVaultPasswordMutation,
    handleVaultSubmit,
  }
}
