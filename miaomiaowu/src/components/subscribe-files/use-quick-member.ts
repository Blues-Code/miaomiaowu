import { useState, useMemo } from 'react'
import { useMutation } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { type ExternalSubscription } from '@/components/subscribe-files/model'
import { type FilesData } from '@/components/subscribe-files/use-files-data'
import { type FilesState } from '@/components/subscribe-files/use-files-state'

/** 一键新建成员订阅 */
export function useQuickMember(page: FilesState & FilesData) {
  const { queryClient, externalSubs } = page

  // 订阅编排工作台标签与视图状态
  const [studioTab, setStudioTab] = useState<
    'members' | 'groups' | 'external' | 'providers'
  >('members')
  const [memberViewMode, setMemberViewMode] = useState<'cards' | 'classic'>(
    'cards'
  )
  const [extViewMode, setExtViewMode] = useState<'cards' | 'classic'>('cards')

  // 一键新建成员订阅弹窗状态
  const [quickMemberOpen, setQuickMemberOpen] = useState(false)
  const [quickMemberName, setQuickMemberName] = useState('')
  const [quickMemberAirports, setQuickMemberAirports] = useState<string[]>([])
  const [quickMemberExit, setQuickMemberExit] = useState('SmartRealm')

  const quickCreateMemberMutation = useMutation({
    mutationFn: async () => {
      const raw = quickMemberName.trim()
      if (!raw) throw new Error('请输入成员名称')
      if (quickMemberAirports.length === 0)
        throw new Error('请至少选择一个外部机场')
      const slug =
        raw
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, '-')
          .replace(/^-+|-+$/g, '') || `member-${Date.now().toString(36)}`
      const filename = `smartrealm-${slug}.yaml`
      const tags = [
        ...quickMemberAirports,
        ...(quickMemberExit ? [quickMemberExit] : []),
      ]
      const content = [
        'allow-lan: false',
        'mode: rule',
        'proxies: []',
        'proxy-groups: []',
        'rules:',
        '  - MATCH,REJECT',
        'mixed-port: 10808',
        '',
      ].join('\n')
      const res = await api.post(
        '/api/admin/subscribe-files/create-from-config',
        {
          name: `SmartRealm · ${raw}`,
          filename,
          description: 'SmartRealm 成员订阅（自动链路择优）',
          content,
          selected_tags: tags,
        }
      )
      return res.data
    },
    onSuccess: () => {
      toast.success('成员订阅已创建，可直接前往「订阅与接入」复制链接或扫码！')
      setQuickMemberOpen(false)
      setQuickMemberName('')
      queryClient.invalidateQueries({ queryKey: ['subscribe-files'] })
      queryClient.invalidateQueries({ queryKey: ['user-subscriptions'] })
    },
    onError: (err: any) => {
      toast.error(
        err?.response?.data?.error || err?.message || '创建成员订阅失败'
      )
    },
  })

  const openQuickMemberDialog = () => {
    setQuickMemberName('')
    setQuickMemberAirports(
      realAirports.map((a) => a.name).filter((n) => n && !/^\s*$/.test(n))
    )
    setQuickMemberExit(internalExits[0]?.name || 'SmartRealm')
    setQuickMemberOpen(true)
  }

  // 将第三方外部机场源与系统固定出口源（SmartRealm*）分离展示
  const { realAirports, internalExits } = useMemo(() => {
    const airports: ExternalSubscription[] = []
    const exits: ExternalSubscription[] = []
    for (const sub of externalSubs) {
      if (/^smartrealm/i.test(sub.name || '')) {
        exits.push(sub)
      } else {
        airports.push(sub)
      }
    }
    return { realAirports: airports, internalExits: exits }
  }, [externalSubs])

  return {
    studioTab,
    setStudioTab,
    memberViewMode,
    setMemberViewMode,
    extViewMode,
    setExtViewMode,
    quickMemberOpen,
    setQuickMemberOpen,
    quickMemberName,
    setQuickMemberName,
    quickMemberAirports,
    setQuickMemberAirports,
    quickMemberExit,
    setQuickMemberExit,
    quickCreateMemberMutation,
    openQuickMemberDialog,
    realAirports,
    internalExits,
  }
}
