import { useEffect, useMemo, useState } from 'react'
import { createFileRoute, redirect } from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  ArrowRightLeft,
  Ban,
  Check,
  Copy,
  Download,
  ExternalLink,
  KeyRound,
  Laptop,
  Loader2,
  MoreHorizontal,
  Network,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Settings2,
  Shield,
  Tag,
  Terminal,
  Trash2,
  UserPlus,
  Users,
} from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import s from './mesh.module.css'

export const Route = createFileRoute('/mesh')({
  beforeLoad: () => {
    const token = useAuthStore.getState().auth.accessToken
    if (!token) {
      throw redirect({ to: '/' })
    }
  },
  component: MeshPage,
})

interface MeshUser {
  id: string
  name: string
  createdAt?: string
}

interface MeshNode {
  id: string
  name?: string
  givenName?: string
  ipAddresses?: string[]
  online?: boolean
  lastSeen?: string
  createdAt?: string
  user?: { id?: string; name?: string }
  forcedTags?: string[]
  validTags?: string[]
}

interface MeshRoute {
  id: string
  prefix: string
  enabled: boolean
  advertised?: boolean
  node?: { id?: string; givenName?: string; name?: string }
}

interface MeshPreAuthKey {
  id: string
  user: string
  key: string
  reusable: boolean
  ephemeral: boolean
  used: boolean
  expiration?: string
  createdAt?: string
  aclTags?: string[]
}

interface MeshAPIKey {
  id: string
  prefix: string
  expiration?: string
  createdAt?: string
  lastSeen?: string | null
}

interface MeshOverviewResp {
  configured: boolean
  server_url: string
  self_user?: string
  users: MeshUser[]
  nodes: MeshNode[]
  routes: MeshRoute[]
  preauth_keys: MeshPreAuthKey[]
  api_keys: MeshAPIKey[]
  policy: string
  policy_updated_at?: string | null
}

type MeshTab = 'devices' | 'users' | 'acl' | 'settings'

const ACL_PRESETS: Array<{ id: string; label: string; desc: string; policy: string }> = [
  {
    id: 'allow-all',
    label: '全员自由互通（默认）',
    desc: '所有入网设备之间完全互通',
    policy: `{
  "acls": [
    {
      "action": "accept",
      "src": ["*"],
      "dst": ["*:*"]
    }
  ]
}
`,
  },
  {
    id: 'self-only',
    label: '按成员隔离（仅本人设备互通）',
    desc: '每位成员只能访问自己名下的电脑与手机',
    policy: `{
  "acls": [
    {
      "action": "accept",
      "src": ["autogroup:member"],
      "dst": ["autogroup:self:*"]
    }
  ]
}
`,
  },
  {
    id: 'admin-all-self',
    label: '管理员全通 + 成员仅连本人',
    desc: 'wei 可访问所有设备，其余成员仅互连本人设备',
    policy: `{
  "acls": [
    {
      "action": "accept",
      "src": ["wei"],
      "dst": ["*:*"]
    },
    {
      "action": "accept",
      "src": ["autogroup:member"],
      "dst": ["autogroup:self:*"]
    }
  ]
}
`,
  },
]

function formatRelativeTime(iso?: string | null): string {
  if (!iso) return '从未'
  const ts = Date.parse(iso)
  if (Number.isNaN(ts)) return iso
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) return '刚刚'
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`
  return `${Math.floor(diffSec / 86400)} 天前`
}

function formatDate(iso?: string | null): string {
  if (!iso) return '永久'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleDateString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
}

function isExpired(iso?: string | null): boolean {
  if (!iso) return false
  const ts = Date.parse(iso)
  return !Number.isNaN(ts) && ts < Date.now()
}

function MeshPage() {
  const qc = useQueryClient()
  const [activeTab, setActiveTab] = useState<MeshTab>('devices')
  const [selectedUser, setSelectedUser] = useState<string>('all')
  const [copiedText, setCopiedText] = useState<string>('')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [confirmState, setConfirmState] = useState<{
    title: string
    description: string
    confirmText?: string
    onConfirm: () => Promise<void> | void
  } | null>(null)

  // 接入新设备弹窗
  const [joinOpen, setJoinOpen] = useState(false)
  const [joinUser, setJoinUser] = useState('wei')
  const [joinPlatform, setJoinPlatform] = useState<'mac' | 'win' | 'linux'>('mac')
  const [joinReusable, setJoinReusable] = useState(true)
  const [joinEphemeral, setJoinEphemeral] = useState(false)
  const [joinDays, setJoinDays] = useState('30')
  const [generatingKey, setGeneratingKey] = useState(false)
  const [generatedCmd, setGeneratedCmd] = useState<{
    key: string
    command: string
    server_url: string
  } | null>(null)

  // 新建成员弹窗
  const [newUserOpen, setNewUserOpen] = useState(false)
  const [newUserName, setNewUserName] = useState('')
  const [creatingUser, setCreatingUser] = useState(false)

  // 设备改名弹窗
  const [renameNode, setRenameNode] = useState<MeshNode | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [renaming, setRenaming] = useState(false)

  // 设备标签编辑弹窗
  const [tagsNode, setTagsNode] = useState<MeshNode | null>(null)
  const [tagsInput, setTagsInput] = useState('')
  const [savingTags, setSavingTags] = useState(false)

  // 转移设备归属弹窗
  const [moveNode, setMoveNode] = useState<MeshNode | null>(null)
  const [moveTargetUser, setMoveTargetUser] = useState('')
  const [movingNode, setMovingNode] = useState(false)

  // ACL 策略编辑器
  const [aclDraft, setAclDraft] = useState('')
  const [aclDirty, setAclDirty] = useState(false)
  const [savingAcl, setSavingAcl] = useState(false)

  // 新建 API 密钥
  const [newApiKeyText, setNewApiKeyText] = useState<string | null>(null)
  const [creatingApiKey, setCreatingApiKey] = useState(false)

  const auth = useAuthStore((state) => state.auth)
  const profileQuery = useQuery({
    queryKey: ['user-profile'],
    queryFn: async () => {
      const res = await api.get('/api/user/profile')
      return res.data as { username?: string; is_admin?: boolean }
    },
    enabled: Boolean(auth.accessToken),
    staleTime: 5 * 60 * 1000,
  })
  const isAdmin = Boolean(profileQuery.data?.is_admin)
  const meshApiBase = isAdmin ? '/api/admin/mesh' : '/api/mesh'

  const overviewQuery = useQuery({
    queryKey: ['mesh-overview', isAdmin ? 'admin' : 'user'],
    queryFn: async () => {
      const res = await api.get(`${meshApiBase}/overview`)
      return res.data as MeshOverviewResp
    },
    enabled: profileQuery.isSuccess,
    refetchInterval: 20_000,
    retry: false,
  })

  const data = overviewQuery.data
  const users = data?.users ?? []
  const nodes = data?.nodes ?? []
  const routes = data?.routes ?? []
  const preAuthKeys = data?.preauth_keys ?? []
  const apiKeys = data?.api_keys ?? []

  useEffect(() => {
    if (!aclDirty && typeof data?.policy === 'string') {
      setAclDraft(data.policy || ACL_PRESETS[0].policy)
    }
  }, [data?.policy, aclDirty])

  const filteredNodes = useMemo(() => {
    const list =
      selectedUser === 'all'
        ? nodes
        : nodes.filter((n) => n.user?.name === selectedUser)
    return [...list].sort((a, b) => {
      if (Boolean(a.online) !== Boolean(b.online)) return a.online ? -1 : 1
      return (a.givenName || a.name || '').localeCompare(
        b.givenName || b.name || '',
      )
    })
  }, [nodes, selectedUser])

  const onlineCount = useMemo(
    () => nodes.filter((n) => n.online).length,
    [nodes],
  )
  const enabledRouteCount = useMemo(
    () => routes.filter((r) => r.enabled).length,
    [routes],
  )
  const activePreAuthCount = useMemo(
    () => preAuthKeys.filter((k) => !isExpired(k.expiration) && (k.reusable || !k.used)).length,
    [preAuthKeys],
  )

  const routesByNodeId = useMemo(() => {
    const map = new Map<string, MeshRoute[]>()
    for (const r of routes) {
      const nid = r.node?.id
      if (!nid) continue
      const list = map.get(nid) ?? []
      list.push(r)
      map.set(nid, list)
    }
    return map
  }, [routes])

  async function refreshAll() {
    await qc.invalidateQueries({ queryKey: ['mesh-overview'] })
  }

  async function copyText(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedText(text)
      toast.success(`已复制${label}`)
      window.setTimeout(() => setCopiedText(''), 1800)
    } catch {
      toast.error('复制失败，请手动选中复制')
    }
  }

  function openJoinDialog(defaultUser?: string) {
    const target = isAdmin
      ? defaultUser ||
        (users.some((u) => u.name === joinUser) ? joinUser : users[0]?.name || 'wei')
      : data?.self_user || users[0]?.name || profileQuery.data?.username || ''
    setJoinUser(target)
    setGeneratedCmd(null)
    setJoinOpen(true)
  }

  async function handleGenerateJoinCmd() {
    const targetUser = isAdmin
      ? joinUser || users[0]?.name
      : data?.self_user || users[0]?.name || profileQuery.data?.username || ''
    if (isAdmin && !targetUser) {
      toast.error('请先创建一个组网成员')
      return
    }
    setGeneratingKey(true)
    try {
      const res = await api.post(
        `${meshApiBase}/preauth`,
        isAdmin
          ? {
              user: targetUser,
              reusable: joinReusable,
              ephemeral: joinEphemeral,
              expiration_days: Number(joinDays) || 30,
            }
          : {
              reusable: joinReusable,
              ephemeral: joinEphemeral,
              expiration_days: Number(joinDays) || 30,
            },
      )
      setGeneratedCmd(res.data)
      toast.success('已生成一键入网命令')
      await refreshAll()
    } catch (err: any) {
      toast.error(err?.response?.data?.error || '生成入网命令失败')
    } finally {
      setGeneratingKey(false)
    }
  }

  function handleExpirePreAuthKey(k: MeshPreAuthKey) {
    setConfirmState({
      title: `吊销${isAdmin ? `成员「${k.user}」的` : '该'}预授权码？`,
      description: `授权码 ${k.key.slice(0, 12)}… 吊销后立即失效，已入网的设备不受影响。`,
      confirmText: '确认吊销',
      onConfirm: async () => {
        setBusyId(`pk-${k.id}`)
        try {
          await api.post(
            `${meshApiBase}/preauth/expire`,
            isAdmin ? { user: k.user, key: k.key } : { key: k.key },
          )
          toast.success('已吊销该预授权码')
          await refreshAll()
        } catch (err: any) {
          toast.error(err?.response?.data?.error || '吊销失败')
        } finally {
          setBusyId(null)
        }
      },
    })
  }

  async function handleCreateUser() {
    const name = newUserName.trim().toLowerCase()
    if (!name) {
      toast.error('请输入成员标识（如 lei、guo）')
      return
    }
    setCreatingUser(true)
    try {
      await api.post('/api/admin/mesh/users', { name })
      toast.success(`已创建组网成员「${name}」`)
      setNewUserName('')
      setNewUserOpen(false)
      await refreshAll()
    } catch (err: any) {
      toast.error(err?.response?.data?.error || '创建成员失败')
    } finally {
      setCreatingUser(false)
    }
  }

  function handleDeleteUser(u: MeshUser) {
    const bound = nodes.filter((n) => n.user?.name === u.name).length
    if (bound > 0) {
      toast.error(`成员「${u.name}」名下仍有 ${bound} 台设备，请先移除或转移设备`)
      return
    }
    setConfirmState({
      title: `确认删除组网成员「${u.name}」？`,
      description: '删除后该成员标识及其名下未使用的预授权码将被清除。',
      confirmText: '确认删除',
      onConfirm: async () => {
        setBusyId(`user-${u.id}`)
        try {
          await api.delete(`/api/admin/mesh/users/${encodeURIComponent(u.id)}`)
          toast.success(`已删除成员「${u.name}」`)
          await refreshAll()
        } catch (err: any) {
          toast.error(err?.response?.data?.error || '删除成员失败')
        } finally {
          setBusyId(null)
        }
      },
    })
  }

  async function handleRenameSubmit() {
    if (!renameNode) return
    const next = renameValue.trim()
    if (!next) {
      toast.error('设备名称不能为空')
      return
    }
    setRenaming(true)
    try {
      await api.post(
        `${meshApiBase}/nodes/${encodeURIComponent(renameNode.id)}/rename`,
        { name: next },
      )
      toast.success(`设备已更名为「${next}」`)
      setRenameNode(null)
      await refreshAll()
    } catch (err: any) {
      toast.error(err?.response?.data?.error || '重命名失败')
    } finally {
      setRenaming(false)
    }
  }

  async function handleSaveTags() {
    if (!tagsNode) return
    const tags = tagsInput
      .split(/[,，\s]+/)
      .map((t) => t.trim())
      .filter(Boolean)
      .map((t) => (t.startsWith('tag:') ? t : `tag:${t}`))
    setSavingTags(true)
    try {
      await api.post(
        `/api/admin/mesh/nodes/${encodeURIComponent(tagsNode.id)}/tags`,
        { tags },
      )
      toast.success('设备 ACL 标签已更新')
      setTagsNode(null)
      await refreshAll()
    } catch (err: any) {
      toast.error(err?.response?.data?.error || '更新标签失败')
    } finally {
      setSavingTags(false)
    }
  }

  async function handleMoveNodeSubmit() {
    if (!moveNode || !moveTargetUser) return
    setMovingNode(true)
    try {
      await api.post(
        `/api/admin/mesh/nodes/${encodeURIComponent(moveNode.id)}/user`,
        { user: moveTargetUser },
      )
      toast.success(`已将设备转移给成员「${moveTargetUser}」`)
      setMoveNode(null)
      await refreshAll()
    } catch (err: any) {
      toast.error(err?.response?.data?.error || '转移成员失败')
    } finally {
      setMovingNode(false)
    }
  }

  function handleExpireNode(node: MeshNode) {
    const label = node.givenName || node.name || node.id
    setConfirmState({
      title: `强制下线设备「${label}」？`,
      description: '强制下线后该设备密钥立即过期，下次连接需重新认证入网。',
      confirmText: '强制下线',
      onConfirm: async () => {
        setBusyId(`exp-${node.id}`)
        try {
          await api.post(`${meshApiBase}/nodes/${encodeURIComponent(node.id)}/expire`)
          toast.success(`已强制下线设备「${label}」`)
          await refreshAll()
        } catch (err: any) {
          toast.error(err?.response?.data?.error || '操作失败')
        } finally {
          setBusyId(null)
        }
      },
    })
  }

  function handleDeleteNode(node: MeshNode) {
    const label = node.givenName || node.name || node.id
    setConfirmState({
      title: `移除组网设备「${label}」？`,
      description: '移除后该设备将从异地组网中注销，需重新执行入网命令才能加入。',
      confirmText: '确认移除',
      onConfirm: async () => {
        setBusyId(node.id)
        try {
          await api.delete(`${meshApiBase}/nodes/${encodeURIComponent(node.id)}`)
          toast.success(`已移除设备「${label}」`)
          await refreshAll()
        } catch (err: any) {
          toast.error(err?.response?.data?.error || '移除设备失败')
        } finally {
          setBusyId(null)
        }
      },
    })
  }

  async function handleToggleRoute(route: MeshRoute) {
    setBusyId(`route-${route.id}`)
    try {
      const action = route.enabled ? 'disable' : 'enable'
      await api.post(
        `/api/admin/mesh/routes/${encodeURIComponent(route.id)}/${action}`,
      )
      toast.success(
        route.enabled
          ? `已停用子网路由 ${route.prefix}`
          : `已批准启用子网路由 ${route.prefix}`,
      )
      await refreshAll()
    } catch (err: any) {
      toast.error(err?.response?.data?.error || '切换子网路由失败')
    } finally {
      setBusyId(null)
    }
  }

  async function handleSaveAcl() {
    if (!aclDraft.trim()) {
      toast.error('ACL 策略不能为空')
      return
    }
    setSavingAcl(true)
    try {
      await api.put('/api/admin/mesh/policy', { policy: aclDraft })
      setAclDirty(false)
      toast.success('ACL 访问控制策略已保存并实时下发到所有设备')
      await refreshAll()
    } catch (err: any) {
      toast.error(err?.response?.data?.error || err?.response?.data?.message || '保存 ACL 失败，请检查 JSON 语法')
    } finally {
      setSavingAcl(false)
    }
  }

  async function handleCreateApiKey() {
    setCreatingApiKey(true)
    try {
      const res = await api.post('/api/admin/mesh/apikeys', { expiration_days: 180 })
      const key = res.data?.apiKey || ''
      if (key) {
        setNewApiKeyText(key)
        toast.success('已生成新的组网 API 密钥（仅展示一次）')
      }
      await refreshAll()
    } catch (err: any) {
      toast.error(err?.response?.data?.error || '生成 API 密钥失败')
    } finally {
      setCreatingApiKey(false)
    }
  }

  function handleExpireApiKey(prefix: string) {
    setConfirmState({
      title: `吊销 API 密钥「${prefix}…」？`,
      description: '吊销后不可恢复。注意：请勿吊销当前管理后台正在使用的密钥。',
      confirmText: '确认吊销',
      onConfirm: async () => {
        setBusyId(`ak-${prefix}`)
        try {
          await api.post('/api/admin/mesh/apikeys/expire', { prefix })
          toast.success(`已吊销密钥 ${prefix}`)
          await refreshAll()
        } catch (err: any) {
          toast.error(err?.response?.data?.error || '吊销密钥失败')
        } finally {
          setBusyId(null)
        }
      },
    })
  }

  return (
    <main className={s.page}>
      {/* 顶部控制栏 */}
      <header className={s.deck}>
        <div className={s.deckLeft}>
          <span className={s.deckIcon}>
            <Network size={20} />
          </span>
          <div>
            <div className={s.deckTitleRow}>
              <h1>异地组网中心</h1>
              <span className={s.statusPill}>国内独立控制面 · P2P / 专属中继</span>
            </div>
            <p className={s.deckSub}>
              <span>
                {isAdmin
                  ? '全中文一体化管理（设备、成员、授权码、子网路由、ACL 隔离、密钥），与科学上网订阅完全解耦'
                  : '个人异地组网工作台（仅展示与管理本人名下设备与授权码），与科学上网订阅完全解耦'}
              </span>
              {data?.server_url && (
                <>
                  <span>·</span>
                  <code>{data.server_url}</code>
                </>
              )}
            </p>
          </div>
        </div>

        <div className={s.deckActions}>
          <Button
            variant='outline'
            size='sm'
            className='h-8 text-xs gap-1.5'
            onClick={() => void overviewQuery.refetch()}
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${overviewQuery.isFetching ? 'animate-spin' : ''}`}
            />
            刷新
          </Button>
          {isAdmin && (
            <Button
              variant='outline'
              size='sm'
              className='h-8 text-xs gap-1.5'
              onClick={() => setNewUserOpen(true)}
            >
              <UserPlus className='h-3.5 w-3.5' />
              新建成员
            </Button>
          )}
          <Button
            size='sm'
            className='h-8 text-xs gap-1.5'
            onClick={() => openJoinDialog()}
          >
            <Plus className='h-3.5 w-3.5' />
            接入新设备
          </Button>
        </div>
      </header>

      {/* 核心状态指标 */}
      <section className={s.statsGrid}>
        <div className={s.statCard}>
          <span className={s.statLabel}>{isAdmin ? '在线设备' : '我的在线设备'}</span>
          <span className={s.statValue}>
            {onlineCount} / {nodes.length}
          </span>
          <span className={s.statHint}>实时在线 / 已接入总数</span>
        </div>
        {isAdmin ? (
          <div className={s.statCard}>
            <span className={s.statLabel}>组网成员</span>
            <span className={s.statValue}>{users.length}</span>
            <span className={s.statHint}>不限人数与设备上限</span>
          </div>
        ) : (
          <div className={s.statCard}>
            <span className={s.statLabel}>我的组网账号</span>
            <span className={s.statValue} style={{ fontSize: 18 }}>
              {data?.self_user || profileQuery.data?.username || '—'}
            </span>
            <span className={s.statHint}>权限隔离 · 仅管理本人设备</span>
          </div>
        )}
        <div className={s.statCard}>
          <span className={s.statLabel}>{isAdmin ? '有效授权码' : '我的有效授权码'}</span>
          <span className={s.statValue}>{activePreAuthCount}</span>
          <span className={s.statHint}>已批准子网路由 {enabledRouteCount} 条</span>
        </div>
        <div className={s.statCard}>
          <span className={s.statLabel}>专网网段</span>
          <span className={s.statValue} style={{ fontSize: 16 }}>
            100.64.0.0/10
          </span>
          <span className={s.statHint} title='Tailscale/Headscale 通用 RFC 6598 共享私网地址池；不同账号间由服务端 ACL 策略强制隔离，互相不可见且不可互通'>
            全站共享地址池 · 账号级 ACL 严格隔离
          </span>
        </div>
      </section>

      {/* 功能分区 Tab */}
      <nav className={s.tabBar} role='tablist' aria-label='异地组网功能导航'>
        <button
          type='button'
          role='tab'
          className={s.tabBtn}
          data-active={activeTab === 'devices'}
          onClick={() => setActiveTab('devices')}
        >
          <Laptop className='h-3.5 w-3.5' />
          <span>{isAdmin ? '设备与路由' : '我的设备'}</span>
          <span className={s.tabCount}>{nodes.length}</span>
        </button>
        <button
          type='button'
          role='tab'
          className={s.tabBtn}
          data-active={activeTab === 'users'}
          onClick={() => setActiveTab('users')}
        >
          {isAdmin ? <Users className='h-3.5 w-3.5' /> : <KeyRound className='h-3.5 w-3.5' />}
          <span>{isAdmin ? '成员与授权码' : '我的授权码'}</span>
          <span className={s.tabCount}>{isAdmin ? users.length : preAuthKeys.length}</span>
        </button>
        {isAdmin && (
          <>
            <button
              type='button'
              role='tab'
              className={s.tabBtn}
              data-active={activeTab === 'acl'}
              onClick={() => setActiveTab('acl')}
            >
              <Shield className='h-3.5 w-3.5' />
              <span>访问控制 (ACL)</span>
            </button>
            <button
              type='button'
              role='tab'
              className={s.tabBtn}
              data-active={activeTab === 'settings'}
              onClick={() => setActiveTab('settings')}
            >
              <Settings2 className='h-3.5 w-3.5' />
              <span>密钥与网络</span>
              <span className={s.tabCount}>{apiKeys.length}</span>
            </button>
          </>
        )}
      </nav>

      {/* Tab 1: 设备与子网路由 */}
      {activeTab === 'devices' && (
        <section className={s.panel}>
          <div className={s.panelHead}>
            <div className={s.panelTitle}>
              <Laptop className='h-4 w-4 text-primary' />
              <span>已接入设备（{filteredNodes.length}）</span>
            </div>

            {isAdmin && (
              <div className={s.userChips}>
                <button
                  type='button'
                  className={s.userChip}
                  data-active={selectedUser === 'all'}
                  onClick={() => setSelectedUser('all')}
                >
                  全部成员 ({nodes.length})
                </button>
                {users.map((u) => {
                  const cnt = nodes.filter((n) => n.user?.name === u.name).length
                  return (
                    <button
                      key={u.id}
                      type='button'
                      className={s.userChip}
                      data-active={selectedUser === u.name}
                      onClick={() => setSelectedUser(u.name)}
                    >
                      {u.name} ({cnt})
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          {overviewQuery.isLoading ? (
            <div className={s.emptyState}>
              <Loader2 className='h-5 w-5 animate-spin' />
              <p>正在连接国内组网控制面…</p>
            </div>
          ) : overviewQuery.isError ? (
            <div className={s.emptyState}>
              <h3>暂时无法连接组网控制面</h3>
              <p>
                {(overviewQuery.error as any)?.response?.data?.error ||
                  '请检查国内组网服务状态后点击右上角「刷新」。'}
              </p>
            </div>
          ) : filteredNodes.length === 0 ? (
            <div className={s.emptyState}>
              <h3>暂无已接入的组网设备</h3>
              <p>
                点击右上角「接入新设备」生成一键入网命令，在需要互连的 Mac / Windows / Linux 电脑上执行后，设备会立刻出现在这里。
              </p>
              <Button
                size='sm'
                className='mt-1 h-8 text-xs gap-1.5'
                onClick={() => openJoinDialog()}
              >
                <Plus className='h-3.5 w-3.5' />
                立即接入设备
              </Button>
            </div>
          ) : (
            <div className={s.nodeList}>
              {filteredNodes.map((node) => {
                const displayName = node.givenName || node.name || `节点 #${node.id}`
                const ipv4 = (node.ipAddresses ?? []).find((ip) => !ip.includes(':'))
                const nodeRoutes = routesByNodeId.get(node.id) ?? []
                const magicHost = `${displayName}.mesh.ts.net`
                const nodeTags = Array.from(
                  new Set([...(node.forcedTags ?? []), ...(node.validTags ?? [])]),
                )

                return (
                  <div key={node.id} className={s.nodeRow}>
                    <div className={s.nodeMain}>
                      <span
                        className={s.onlineDot}
                        data-online={Boolean(node.online)}
                        title={node.online ? '在线' : '离线'}
                      />
                      <div className={s.nodeInfo}>
                        <div className={s.nodeNameRow}>
                          <strong title={displayName}>{displayName}</strong>
                          {node.user?.name && (
                            <span className={s.ownerTag}>{node.user.name}</span>
                          )}
                          {nodeTags.map((t) => (
                            <span key={t} className={s.tagPill}>
                              {t}
                            </span>
                          ))}
                        </div>
                        <span className={s.nodeMeta}>
                          {node.online ? '在线' : `离线 · ${formatRelativeTime(node.lastSeen)}`}
                          {' · '}
                          {magicHost}
                        </span>
                      </div>
                    </div>

                    <div className={s.ipCol}>
                      {ipv4 && (
                        <button
                          type='button'
                          className={s.ipBtn}
                          onClick={() => void copyText(ipv4, `内网 IP ${ipv4}`)}
                          title='点击复制固定内网 IP'
                        >
                          <span>{ipv4}</span>
                          {copiedText === ipv4 ? (
                            <Check className='h-3 w-3' />
                          ) : (
                            <Copy className='h-3 w-3 opacity-70' />
                          )}
                        </button>
                      )}
                    </div>

                    <div className={s.routesCol}>
                      {nodeRoutes.length === 0 ? (
                        <span className='text-[11.5px] text-muted-foreground'>
                          点对点直连
                        </span>
                      ) : (
                        nodeRoutes.map((rt) =>
                          isAdmin ? (
                            <button
                              key={rt.id}
                              type='button'
                              className={s.routePill}
                              data-enabled={rt.enabled}
                              disabled={busyId === `route-${rt.id}`}
                              onClick={() => void handleToggleRoute(rt)}
                              title={
                                rt.enabled
                                  ? '点击停用此子网路由'
                                  : '点击批准并启用此子网路由'
                              }
                            >
                              <span>{rt.prefix}</span>
                              <span>{rt.enabled ? '已启用' : '待批准'}</span>
                            </button>
                          ) : (
                            <span
                              key={rt.id}
                              className={s.routePill}
                              data-enabled={rt.enabled}
                              title='子网路由由管理员审批'
                            >
                              <span>{rt.prefix}</span>
                              <span>{rt.enabled ? '已启用' : '待管理员批准'}</span>
                            </span>
                          ),
                        )
                      )}
                    </div>

                    <div className='flex items-center gap-1 justify-end'>
                      <Button
                        type='button'
                        variant='ghost'
                        size='icon'
                        className='h-8 w-8'
                        title='重命名设备'
                        onClick={() => {
                          setRenameNode(node)
                          setRenameValue(displayName)
                        }}
                      >
                        <Pencil className='h-3.5 w-3.5' />
                      </Button>
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button
                            type='button'
                            variant='ghost'
                            size='icon'
                            className='h-8 w-8'
                            title='更多设备操作'
                          >
                            <MoreHorizontal className='h-4 w-4' />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align='end' className='w-44'>
                          {isAdmin && (
                            <>
                              <DropdownMenuItem
                                className='text-xs cursor-pointer'
                                onClick={() => {
                                  setTagsNode(node)
                                  setTagsInput(nodeTags.join(', '))
                                }}
                              >
                                <Tag className='mr-2 h-3.5 w-3.5' />
                                编辑 ACL 标签
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                className='text-xs cursor-pointer'
                                onClick={() => {
                                  setMoveNode(node)
                                  setMoveTargetUser(node.user?.name || users[0]?.name || '')
                                }}
                              >
                                <ArrowRightLeft className='mr-2 h-3.5 w-3.5' />
                                转移归属成员
                              </DropdownMenuItem>
                            </>
                          )}
                          <DropdownMenuItem
                            className='text-xs cursor-pointer'
                            onClick={() => void handleExpireNode(node)}
                          >
                            <Ban className='mr-2 h-3.5 w-3.5' />
                            强制下线（需重认证）
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            className='text-xs text-destructive focus:text-destructive cursor-pointer'
                            onClick={() => void handleDeleteNode(node)}
                          >
                            <Trash2 className='mr-2 h-3.5 w-3.5' />
                            移除设备
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </section>
      )}

      {/* Tab 2: 成员与预授权码（普通用户仅显示自己的预授权码） */}
      {activeTab === 'users' && (
        <div className='space-y-4'>
          {isAdmin && (
            <section className={s.panel}>
              <div className={s.panelHead}>
                <div className={s.panelTitle}>
                  <Users className='h-4 w-4 text-primary' />
                  <span>组网成员（{users.length}）</span>
                </div>
                <Button
                  size='sm'
                  variant='outline'
                  className='h-8 text-xs gap-1.5'
                  onClick={() => setNewUserOpen(true)}
                >
                  <UserPlus className='h-3.5 w-3.5' />
                  新建成员
                </Button>
              </div>
              <div>
                {users.map((u) => {
                  const count = nodes.filter((n) => n.user?.name === u.name).length
                  return (
                    <div key={u.id} className={s.simpleRow}>
                      <div className='flex items-center gap-3 min-w-0'>
                        <strong className='text-[13.5px] font-semibold'>{u.name}</strong>
                        <span className={s.badgeMuted}>{count} 台设备</span>
                        <span className='text-xs text-muted-foreground'>
                          创建于 {formatDate(u.createdAt)}
                        </span>
                      </div>
                      <div className='flex items-center gap-2'>
                        <Button
                          size='sm'
                          variant='outline'
                          className='h-7 text-xs gap-1'
                          onClick={() => openJoinDialog(u.name)}
                        >
                          <KeyRound className='h-3 w-3' />
                          生成入网码
                        </Button>
                        <Button
                          size='icon'
                          variant='ghost'
                          className='h-7 w-7 text-muted-foreground hover:text-destructive'
                          disabled={busyId === `user-${u.id}`}
                          title='删除成员'
                          onClick={() => void handleDeleteUser(u)}
                        >
                          <Trash2 className='h-3.5 w-3.5' />
                        </Button>
                      </div>
                    </div>
                  )
                })}
              </div>
            </section>
          )}

          <section className={s.panel}>
            <div className={s.panelHead}>
              <div className={s.panelTitle}>
                <KeyRound className='h-4 w-4 text-primary' />
                <span>预授权码列表（{preAuthKeys.length}）</span>
              </div>
              <Button
                size='sm'
                className='h-8 text-xs gap-1.5'
                onClick={() => openJoinDialog()}
              >
                <Plus className='h-3.5 w-3.5' />
                生成新授权码
              </Button>
            </div>
            {preAuthKeys.length === 0 ? (
              <div className={s.emptyState}>
                <p>暂无预授权码，点击右上角「生成新授权码」创建。</p>
              </div>
            ) : (
              <div>
                {preAuthKeys.map((k) => {
                  const expired = isExpired(k.expiration) || (!k.reusable && k.used)
                  const macCmd = `/Applications/Tailscale.app/Contents/MacOS/Tailscale up --login-server=${data?.server_url || ''} --authkey=${k.key} --accept-routes=true`
                  const winCmd = `tailscale up --login-server=${data?.server_url || ''} --authkey=${k.key} --accept-routes=true`
                  return (
                    <div key={`${k.user}-${k.id}`} className={s.simpleRow}>
                      <div className='flex flex-col gap-1 min-w-0'>
                        <div className='flex items-center flex-wrap gap-2'>
                          <span className={s.ownerTag}>{k.user}</span>
                          <code className='text-xs font-mono text-foreground'>
                            {k.key.slice(0, 14)}…{k.key.slice(-6)}
                          </code>
                          <span className={expired ? s.badgeMuted : s.badgeOk}>
                            {expired ? '已失效' : '有效'}
                          </span>
                          {k.reusable && <span className={s.badgeMuted}>可复用</span>}
                          {k.ephemeral && <span className={s.badgeMuted}>临时节点</span>}
                        </div>
                        <span className='text-[11.5px] text-muted-foreground'>
                          有效期至 {formatDate(k.expiration)} · 创建于 {formatDate(k.createdAt)}
                        </span>
                      </div>
                      <div className='flex items-center gap-1.5'>
                        {!expired && (
                          <>
                            <Button
                              size='sm'
                              variant='outline'
                              className='h-7 text-xs gap-1'
                              onClick={() => void copyText(macCmd, 'macOS 入网命令')}
                            >
                              <Copy className='h-3 w-3' />
                              macOS 命令
                            </Button>
                            <Button
                              size='sm'
                              variant='outline'
                              className='h-7 text-xs gap-1'
                              onClick={() => void copyText(winCmd, 'Win/Linux 入网命令')}
                            >
                              <Copy className='h-3 w-3' />
                              Win 命令
                            </Button>
                            <Button
                              size='sm'
                              variant='ghost'
                              className='h-7 text-xs text-destructive hover:text-destructive'
                              disabled={busyId === `pk-${k.id}`}
                              onClick={() => void handleExpirePreAuthKey(k)}
                            >
                              吊销
                            </Button>
                          </>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </section>
        </div>
      )}

      {/* Tab 3: 访问控制 (ACL) */}
      {isAdmin && activeTab === 'acl' && (
        <section className={s.panel}>
          <div className={s.panelHead}>
            <div className={s.panelTitle}>
              <Shield className='h-4 w-4 text-primary' />
              <span>访问控制策略（ACL · 实时生效）</span>
            </div>
            <div className='flex items-center gap-2'>
              {data?.policy_updated_at && (
                <span className='text-xs text-muted-foreground'>
                  上次更新：{formatRelativeTime(data.policy_updated_at)}
                </span>
              )}
              <Button
                size='sm'
                className='h-8 text-xs gap-1.5'
                disabled={savingAcl}
                onClick={() => void handleSaveAcl()}
              >
                <Save className='h-3.5 w-3.5' />
                {savingAcl ? '保存中…' : '保存并下发策略'}
              </Button>
            </div>
          </div>

          <div className={s.aclBody}>
            <div className={s.presetRow}>
              <span className='text-xs font-medium text-muted-foreground'>
                一键套用常用策略：
              </span>
              {ACL_PRESETS.map((p) => (
                <Button
                  key={p.id}
                  type='button'
                  size='sm'
                  variant='outline'
                  className='h-7 text-xs'
                  title={p.desc}
                  onClick={() => {
                    setAclDraft(p.policy)
                    setAclDirty(true)
                    toast.info(`已填入模板「${p.label}」，点击右上角「保存并下发策略」生效`)
                  }}
                >
                  {p.label}
                </Button>
              ))}
            </div>

            <Textarea
              value={aclDraft}
              onChange={(e) => {
                setAclDraft(e.target.value)
                setAclDirty(true)
              }}
              className='min-h-[340px] font-mono text-xs leading-relaxed'
              spellCheck={false}
            />
            <p className='text-xs text-muted-foreground'>
              提示：支持标准 Tailscale HuJSON 语法（<code>acls</code>、<code>groups</code>、<code>tagOwners</code>、<code>autoApprovers</code>）。保存后 Headscale 会自动热更新并推送给所有在线客户端，无需重启。
            </p>
          </div>
        </section>
      )}

      {/* Tab 4: API 密钥与网络配置 */}
      {isAdmin && activeTab === 'settings' && (
        <div className='space-y-4'>
          <section className={s.panel}>
            <div className={s.panelHead}>
              <div className={s.panelTitle}>
                <Settings2 className='h-4 w-4 text-primary' />
                <span>国内组网基础设施状态</span>
              </div>
              <span className={s.badgeOk}>全部运行正常</span>
            </div>
            <div className={s.infoGrid}>
              <div className={s.infoItem}>
                <span>独立控制面地址</span>
                <strong>{data?.server_url || '—'}</strong>
              </div>
              <div className={s.infoItem}>
                <span>MagicDNS 专网域名后缀</span>
                <strong>*.mesh.ts.net</strong>
              </div>
              <div className={s.infoItem}>
                <span>国内专属中继（DERP / STUN）</span>
                <strong>cn-tencent · UDP 3478 已启用</strong>
              </div>
              <div className={s.infoItem}>
                <span>IPv4 / IPv6 专网网段</span>
                <strong>100.64.0.0/10 · fd7a:115c:a1e0::/48</strong>
              </div>
              <div className={s.infoItem}>
                <span>SmartRealm VPN 兼容状态</span>
                <strong>全员订阅已内置 TUN 放行 + MagicDNS</strong>
              </div>
              <div className={s.infoItem}>
                <span>本地 DNS 策略</span>
                <strong>不劫持本地 DNS（override_local_dns: false）</strong>
              </div>
            </div>
          </section>

          <section className={s.panel}>
            <div className={s.panelHead}>
              <div className={s.panelTitle}>
                <KeyRound className='h-4 w-4 text-primary' />
                <span>控制面 API 密钥（{apiKeys.length}）</span>
              </div>
              <Button
                size='sm'
                variant='outline'
                className='h-8 text-xs gap-1.5'
                disabled={creatingApiKey}
                onClick={() => void handleCreateApiKey()}
              >
                <Plus className='h-3.5 w-3.5' />
                {creatingApiKey ? '生成中…' : '新建 API 密钥'}
              </Button>
            </div>

            {newApiKeyText && (
              <div className='mx-4 mt-3 rounded-lg border border-emerald-500/40 bg-emerald-500/8 p-3 space-y-2'>
                <div className='flex items-center justify-between gap-2'>
                  <span className='text-xs font-semibold text-emerald-700 dark:text-emerald-400'>
                    新 API 密钥（仅显示这一次，请妥善保存）
                  </span>
                  <Button
                    size='sm'
                    variant='outline'
                    className='h-7 text-xs gap-1'
                    onClick={() => void copyText(newApiKeyText, 'API 密钥')}
                  >
                    <Copy className='h-3 w-3' />
                    复制密钥
                  </Button>
                </div>
                <div className={s.cmdBox}>{newApiKeyText}</div>
              </div>
            )}

            <div>
              {apiKeys.map((ak) => {
                const expired = isExpired(ak.expiration)
                return (
                  <div key={ak.id} className={s.simpleRow}>
                    <div className='flex items-center flex-wrap gap-2.5'>
                      <code className='text-xs font-mono font-semibold'>
                        {ak.prefix}…
                      </code>
                      <span className={expired ? s.badgeMuted : s.badgeOk}>
                        {expired ? '已过期' : '生效中'}
                      </span>
                      <span className='text-xs text-muted-foreground'>
                        有效期至 {formatDate(ak.expiration)} · 创建于 {formatDate(ak.createdAt)}
                      </span>
                    </div>
                    {!expired && (
                      <Button
                        size='sm'
                        variant='ghost'
                        className='h-7 text-xs text-destructive hover:text-destructive'
                        disabled={busyId === `ak-${ak.prefix}`}
                        onClick={() => void handleExpireApiKey(ak.prefix)}
                      >
                        吊销
                      </Button>
                    )}
                  </div>
                )
              })}
            </div>
          </section>
        </div>
      )}

      {/* 接入新设备弹窗 */}
      <Dialog open={joinOpen} onOpenChange={setJoinOpen}>
        <DialogContent className='sm:max-w-xl max-h-[88vh] overflow-y-auto'>
          <DialogHeader>
            <DialogTitle className='flex items-center gap-2'>
              <Terminal className='h-4 w-4 text-primary' />
              接入新设备到国内私密组网
            </DialogTitle>
            <DialogDescription>
              推荐直接使用 SmartRealm 全合一客户端内置组网（免装 Tailscale）；需要系统级虚拟网卡或手机端可使用下方手动方式。
            </DialogDescription>
          </DialogHeader>

          <div className='space-y-4 py-1'>
            {/* 推荐方式：SmartRealm Agent 内置组网（免装 Tailscale） */}
            <div className='rounded-lg border border-primary/35 bg-primary/5 p-3.5 space-y-2'>
              <div className='flex items-center justify-between gap-2 flex-wrap'>
                <span className='text-xs font-semibold text-foreground flex items-center gap-1.5'>
                  <span className='inline-flex items-center rounded-full bg-primary px-2 py-0.5 text-[10px] font-semibold text-primary-foreground'>
                    推荐 · 免装 Tailscale
                  </span>
                  SmartRealm 全合一客户端内置组网
                </span>
              </div>
              <p className='text-[11.5px] leading-relaxed text-muted-foreground'>
                已安装 <strong className='text-foreground'>SmartRealm Agent (v0.9.0+)</strong> 的 macOS / Windows 电脑，无需下载 Tailscale 或敲任何命令：
                直接点击托盘 <strong className='text-foreground'>S 图标 →「组网」→「一键加入异地组网」</strong>，即可自动获批密钥并分配固定 <code className='font-mono text-[11px]'>100.64.x.x</code> 内网 IP，同时支持一键开启浏览器远程协助。
              </p>
            </div>

            <details open={!!generatedCmd} className='rounded-lg border border-border bg-muted/20 p-3 space-y-3'>
              <summary className='cursor-pointer select-none text-xs font-semibold text-foreground'>
                高级模式：手动安装官方 Tailscale 客户端（系统级虚拟网卡 / Linux 服务器 / 手机端）
              </summary>
              <div className='space-y-4 pt-3'>
            {/* 第 1 步：下载安装与防踩坑提示 */}
            <div className='rounded-lg border border-border bg-muted/30 p-3 space-y-2.5'>
              <div className='flex items-center justify-between gap-2 flex-wrap'>
                <span className='text-xs font-semibold flex items-center gap-1.5'>
                  <Download className='h-3.5 w-3.5 text-primary' />
                  第 1 步：在目标设备下载并安装 Tailscale
                </span>
                <div className='flex items-center gap-1.5 flex-wrap'>
                  <a
                    href='https://tailscale.com/download/mac'
                    target='_blank'
                    rel='noreferrer'
                    className='inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-[11px] font-medium hover:border-primary/50 hover:text-primary transition-colors'
                  >
                    macOS 下载
                    <ExternalLink className='h-2.5 w-2.5' />
                  </a>
                  <a
                    href='https://tailscale.com/download/windows'
                    target='_blank'
                    rel='noreferrer'
                    className='inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-[11px] font-medium hover:border-primary/50 hover:text-primary transition-colors'
                  >
                    Windows 下载
                    <ExternalLink className='h-2.5 w-2.5' />
                  </a>
                  <a
                    href='https://tailscale.com/download/linux'
                    target='_blank'
                    rel='noreferrer'
                    className='inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-[11px] font-medium hover:border-primary/50 hover:text-primary transition-colors'
                  >
                    Linux / 手机
                    <ExternalLink className='h-2.5 w-2.5' />
                  </a>
                </div>
              </div>
              <div className='flex items-start gap-2 rounded-md border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-[11.5px] leading-relaxed text-amber-800 dark:text-amber-300'>
                <AlertTriangle className='h-3.5 w-3.5 shrink-0 mt-0.5' />
                <div>
                  <strong>不要点击「Sign in to your network」登录！</strong>
                  安装并打开 Tailscale 后，保持窗口或菜单栏图标运行即可（若系统弹窗提示「允许添加 VPN 配置」，点一次允许），然后直接执行下方第 2 步命令。
                </div>
              </div>
            </div>

            {/* 第 2 步：参数配置与命令生成 */}
            <div className='space-y-3'>
              <div className='text-xs font-semibold flex items-center gap-1.5'>
                <Terminal className='h-3.5 w-3.5 text-primary' />
                第 2 步：生成预授权入网命令并在终端执行
              </div>

              <div className={isAdmin ? 'grid grid-cols-2 gap-3' : 'space-y-1.5'}>
                {isAdmin && (
                  <div className='space-y-1.5'>
                    <Label className='text-xs'>所属成员</Label>
                    <Select value={joinUser} onValueChange={setJoinUser}>
                      <SelectTrigger className='h-9 text-xs'>
                        <SelectValue placeholder='选择成员' />
                      </SelectTrigger>
                      <SelectContent>
                        {users.map((u) => (
                          <SelectItem key={u.id} value={u.name} className='text-xs'>
                            {u.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}
                <div className='space-y-1.5'>
                  <Label className='text-xs'>授权码有效期</Label>
                  <Select value={joinDays} onValueChange={setJoinDays}>
                    <SelectTrigger className='h-9 text-xs'>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value='7' className='text-xs'>7 天</SelectItem>
                      <SelectItem value='30' className='text-xs'>30 天（推荐）</SelectItem>
                      <SelectItem value='90' className='text-xs'>90 天</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div className='flex items-center justify-between rounded-lg border border-border px-3 py-2'>
                <div>
                  <div className='text-xs font-medium'>允许重复使用（多台设备共用同一命令）</div>
                  <div className='text-[11px] text-muted-foreground'>
                    开启后同一条命令可直接粘贴到多台电脑上
                  </div>
                </div>
                <Switch checked={joinReusable} onCheckedChange={setJoinReusable} />
              </div>

              <div className='flex items-center justify-between rounded-lg border border-border px-3 py-2'>
                <div>
                  <div className='text-xs font-medium'>临时设备模式（离线 30 分钟后自动清理）</div>
                  <div className='text-[11px] text-muted-foreground'>
                    适合临时测试机或一次性容器，常用电脑建议关闭
                  </div>
                </div>
                <Switch checked={joinEphemeral} onCheckedChange={setJoinEphemeral} />
              </div>
            </div>

            {generatedCmd && (
              <div className='rounded-lg border border-emerald-500/35 bg-emerald-500/5 p-3 space-y-2.5'>
                <div className='flex items-center justify-between gap-2 flex-wrap'>
                  <div className='inline-flex rounded-md border border-border bg-background p-0.5'>
                    {(
                      [
                        ['mac', 'macOS'],
                        ['win', 'Windows'],
                        ['linux', 'Linux'],
                      ] as const
                    ).map(([id, label]) => (
                      <button
                        key={id}
                        type='button'
                        className={`px-2.5 py-1 text-[11.5px] font-medium rounded transition-colors ${
                          joinPlatform === id
                            ? 'bg-primary text-primary-foreground'
                            : 'text-muted-foreground hover:text-foreground'
                        }`}
                        onClick={() => setJoinPlatform(id)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <Button
                    type='button'
                    variant='outline'
                    size='sm'
                    className='h-7 text-xs gap-1'
                    onClick={() => {
                      const cmd =
                        joinPlatform === 'mac'
                          ? `/Applications/Tailscale.app/Contents/MacOS/Tailscale up --login-server=${generatedCmd.server_url} --authkey=${generatedCmd.key} --accept-routes=true`
                          : joinPlatform === 'linux'
                            ? `sudo ${generatedCmd.command} --accept-routes=true`
                            : `${generatedCmd.command} --accept-routes=true`
                      void copyText(cmd, '入网命令')
                    }}
                  >
                    <Copy className='h-3 w-3' />
                    复制命令
                  </Button>
                </div>

                <div className={s.cmdBox}>
                  {joinPlatform === 'mac'
                    ? `/Applications/Tailscale.app/Contents/MacOS/Tailscale up --login-server=${generatedCmd.server_url} --authkey=${generatedCmd.key} --accept-routes=true`
                    : joinPlatform === 'linux'
                      ? `sudo ${generatedCmd.command} --accept-routes=true`
                      : `${generatedCmd.command} --accept-routes=true`}
                </div>

                <p className='text-[11.5px] text-muted-foreground leading-relaxed'>
                  {joinPlatform === 'mac' &&
                    '操作方法：保持 Tailscale 客户端已启动（无需点登录），打开 macOS「终端 (Terminal)」，粘贴上方命令回车；约 2 秒后客户端自动变为 Connected，刷新本页即可看到分配的 100.64.x.x 固定内网 IP。'}
                  {joinPlatform === 'win' &&
                    '操作方法：安装并启动 Windows 版 Tailscale 后（无需点登录），打开 PowerShell 或命令提示符，粘贴上方命令回车；约 2 秒后右下角托盘自动变为已连接。'}
                  {joinPlatform === 'linux' &&
                    '操作方法：先执行 curl -fsSL https://tailscale.com/install.sh | sh 安装客户端，再在终端执行上方命令即可自动加入国内组网。'}
                </p>
              </div>
            )}
              </div>
            </details>
          </div>

          <DialogFooter>
            <Button variant='outline' size='sm' onClick={() => setJoinOpen(false)}>
              关闭
            </Button>
            <Button
              size='sm'
              disabled={generatingKey}
              onClick={() => void handleGenerateJoinCmd()}
            >
              {generatingKey ? '生成中…' : generatedCmd ? '重新生成命令' : '生成入网命令'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 新建成员弹窗 */}
      <Dialog open={newUserOpen} onOpenChange={setNewUserOpen}>
        <DialogContent className='sm:max-w-sm'>
          <DialogHeader>
            <DialogTitle>新建组网成员</DialogTitle>
            <DialogDescription>
              为成员创建独立的组网身份（仅支持小写字母、数字和短横线，如 lei、guo）。
            </DialogDescription>
          </DialogHeader>
          <div className='py-2'>
            <Input
              value={newUserName}
              onChange={(e) => setNewUserName(e.target.value)}
              placeholder='输入成员标识，例如：lei'
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleCreateUser()
              }}
            />
          </div>
          <DialogFooter>
            <Button variant='outline' size='sm' onClick={() => setNewUserOpen(false)}>
              取消
            </Button>
            <Button size='sm' disabled={creatingUser} onClick={() => void handleCreateUser()}>
              {creatingUser ? '创建中…' : '确认创建'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 重命名设备弹窗 */}
      <Dialog
        open={Boolean(renameNode)}
        onOpenChange={(open) => {
          if (!open) setRenameNode(null)
        }}
      >
        <DialogContent className='sm:max-w-sm'>
          <DialogHeader>
            <DialogTitle>重命名设备</DialogTitle>
            <DialogDescription>
              修改设备显示名称（同时更新 MagicDNS 域名）。
            </DialogDescription>
          </DialogHeader>
          <div className='py-2'>
            <Input
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              placeholder='例如：wei-macbook-pro'
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleRenameSubmit()
              }}
            />
          </div>
          <DialogFooter>
            <Button variant='outline' size='sm' onClick={() => setRenameNode(null)}>
              取消
            </Button>
            <Button size='sm' disabled={renaming} onClick={() => void handleRenameSubmit()}>
              {renaming ? '保存中…' : '保存'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 编辑 ACL 标签弹窗 */}
      <Dialog
        open={Boolean(tagsNode)}
        onOpenChange={(open) => {
          if (!open) setTagsNode(null)
        }}
      >
        <DialogContent className='sm:max-w-sm'>
          <DialogHeader>
            <DialogTitle>编辑设备 ACL 标签</DialogTitle>
            <DialogDescription>
              多个标签用逗号隔开（自动补全 <code>tag:</code> 前缀，例如：<code>office, nas</code>）。
            </DialogDescription>
          </DialogHeader>
          <div className='py-2'>
            <Input
              value={tagsInput}
              onChange={(e) => setTagsInput(e.target.value)}
              placeholder='例如：tag:office, tag:server'
            />
          </div>
          <DialogFooter>
            <Button variant='outline' size='sm' onClick={() => setTagsNode(null)}>
              取消
            </Button>
            <Button size='sm' disabled={savingTags} onClick={() => void handleSaveTags()}>
              {savingTags ? '保存中…' : '保存标签'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 转移归属成员弹窗 */}
      <Dialog
        open={Boolean(moveNode)}
        onOpenChange={(open) => {
          if (!open) setMoveNode(null)
        }}
      >
        <DialogContent className='sm:max-w-sm'>
          <DialogHeader>
            <DialogTitle>转移设备归属成员</DialogTitle>
            <DialogDescription>
              将设备「{moveNode?.givenName || moveNode?.name}」迁移至指定成员名下。
            </DialogDescription>
          </DialogHeader>
          <div className='py-2'>
            <Select value={moveTargetUser} onValueChange={setMoveTargetUser}>
              <SelectTrigger className='h-9 text-xs'>
                <SelectValue placeholder='选择目标成员' />
              </SelectTrigger>
              <SelectContent>
                {users.map((u) => (
                  <SelectItem key={u.id} value={u.name} className='text-xs'>
                    {u.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <DialogFooter>
            <Button variant='outline' size='sm' onClick={() => setMoveNode(null)}>
              取消
            </Button>
            <Button size='sm' disabled={movingNode} onClick={() => void handleMoveNodeSubmit()}>
              {movingNode ? '转移中…' : '确认转移'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {/* 统一高危操作确认弹窗 */}
      <AlertDialog
        open={Boolean(confirmState)}
        onOpenChange={(open) => {
          if (!open) setConfirmState(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirmState?.title}</AlertDialogTitle>
            <AlertDialogDescription>{confirmState?.description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              className='bg-destructive text-destructive-foreground hover:bg-destructive/90'
              onClick={() => {
                const fn = confirmState?.onConfirm
                setConfirmState(null)
                if (fn) void fn()
              }}
            >
              {confirmState?.confirmText || '确认'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </main>
  )
}
