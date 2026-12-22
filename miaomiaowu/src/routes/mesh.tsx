import { useMemo, useState } from 'react'
import { createFileRoute, redirect } from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Check,
  Copy,
  Laptop,
  Loader2,
  Network,
  Pencil,
  Plus,
  RefreshCw,
  Terminal,
  Trash2,
  UserPlus,
} from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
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
  approvedRoutes?: string[]
  availableRoutes?: string[]
}

interface MeshRoute {
  id: string
  prefix: string
  enabled: boolean
  advertised?: boolean
  node?: { id?: string; givenName?: string; name?: string }
}

interface MeshOverviewResp {
  configured: boolean
  server_url: string
  admin_url?: string
  users: MeshUser[]
  nodes: MeshNode[]
  routes: MeshRoute[]
}

function formatRelativeTime(iso?: string): string {
  if (!iso) return '未知'
  const ts = Date.parse(iso)
  if (Number.isNaN(ts)) return iso
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) return '刚刚活跃'
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`
  return `${Math.floor(diffSec / 86400)} 天前`
}

function MeshPage() {
  const qc = useQueryClient()
  const [selectedUser, setSelectedUser] = useState<string>('all')
  const [copiedText, setCopiedText] = useState<string>('')

  // 接入新设备弹窗
  const [joinOpen, setJoinOpen] = useState(false)
  const [joinUser, setJoinUser] = useState('wei')
  const [joinReusable, setJoinReusable] = useState(true)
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

  const [busyId, setBusyId] = useState<string | null>(null)

  const overviewQuery = useQuery({
    queryKey: ['admin-mesh-overview'],
    queryFn: async () => {
      const res = await api.get('/api/admin/mesh/overview')
      return res.data as MeshOverviewResp
    },
    refetchInterval: 20_000,
    retry: false,
  })

  const data = overviewQuery.data
  const users = data?.users ?? []
  const nodes = data?.nodes ?? []
  const routes = data?.routes ?? []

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

  async function handleGenerateJoinCmd() {
    const targetUser = joinUser || users[0]?.name
    if (!targetUser) {
      toast.error('请先创建一个组网成员')
      return
    }
    setGeneratingKey(true)
    try {
      const res = await api.post('/api/admin/mesh/preauth', {
        user: targetUser,
        reusable: joinReusable,
        ephemeral: false,
        expiration_days: Number(joinDays) || 30,
      })
      setGeneratedCmd(res.data)
      toast.success('已生成一键入网命令')
    } catch (err: any) {
      toast.error(err?.response?.data?.error || '生成入网命令失败')
    } finally {
      setGeneratingKey(false)
    }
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
      await qc.invalidateQueries({ queryKey: ['admin-mesh-overview'] })
    } catch (err: any) {
      toast.error(err?.response?.data?.error || '创建成员失败')
    } finally {
      setCreatingUser(false)
    }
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
      await api.post(`/api/admin/mesh/nodes/${encodeURIComponent(renameNode.id)}/rename`, {
        name: next,
      })
      toast.success(`设备已更名为「${next}」`)
      setRenameNode(null)
      await qc.invalidateQueries({ queryKey: ['admin-mesh-overview'] })
    } catch (err: any) {
      toast.error(err?.response?.data?.error || '重命名失败')
    } finally {
      setRenaming(false)
    }
  }

  async function handleDeleteNode(node: MeshNode) {
    const label = node.givenName || node.name || node.id
    if (!window.confirm(`确认移除组网设备「${label}」？移除后该设备需重新认证入网。`)) {
      return
    }
    setBusyId(node.id)
    try {
      await api.delete(`/api/admin/mesh/nodes/${encodeURIComponent(node.id)}`)
      toast.success(`已移除设备「${label}」`)
      await qc.invalidateQueries({ queryKey: ['admin-mesh-overview'] })
    } catch (err: any) {
      toast.error(err?.response?.data?.error || '移除设备失败')
    } finally {
      setBusyId(null)
    }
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
      await qc.invalidateQueries({ queryKey: ['admin-mesh-overview'] })
    } catch (err: any) {
      toast.error(err?.response?.data?.error || '切换子网路由失败')
    } finally {
      setBusyId(null)
    }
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
              <span>与科学上网订阅完全解耦，国内直连不绕海外</span>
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
          <Button
            variant='outline'
            size='sm'
            className='h-8 text-xs gap-1.5'
            onClick={() => setNewUserOpen(true)}
          >
            <UserPlus className='h-3.5 w-3.5' />
            新建成员
          </Button>
          <Button
            size='sm'
            className='h-8 text-xs gap-1.5'
            onClick={() => {
              if (users.length > 0 && !users.some((u) => u.name === joinUser)) {
                setJoinUser(users[0].name)
              }
              setGeneratedCmd(null)
              setJoinOpen(true)
            }}
          >
            <Plus className='h-3.5 w-3.5' />
            接入新设备
          </Button>
        </div>
      </header>

      {/* 核心状态指标 */}
      <section className={s.statsGrid}>
        <div className={s.statCard}>
          <span className={s.statLabel}>在线设备</span>
          <span className={s.statValue}>
            {onlineCount} / {nodes.length}
          </span>
          <span className={s.statHint}>实时在线 / 已接入总数</span>
        </div>
        <div className={s.statCard}>
          <span className={s.statLabel}>组网成员</span>
          <span className={s.statValue}>{users.length}</span>
          <span className={s.statHint}>不限人数与设备上限</span>
        </div>
        <div className={s.statCard}>
          <span className={s.statLabel}>子网路由</span>
          <span className={s.statValue}>
            {enabledRouteCount} / {routes.length}
          </span>
          <span className={s.statHint}>已批准 / 已宣告网段</span>
        </div>
        <div className={s.statCard}>
          <span className={s.statLabel}>专网网段</span>
          <span className={s.statValue} style={{ fontSize: 16 }}>
            100.64.0.0/10
          </span>
          <span className={s.statHint}>已与 SmartRealm 订阅无冲突兼容</span>
        </div>
      </section>

      {/* 设备列表面板 */}
      <section className={s.panel}>
        <div className={s.panelHead}>
          <div className={s.panelTitle}>
            <Laptop className='h-4 w-4 text-primary' />
            <span>已接入设备（{filteredNodes.length}）</span>
          </div>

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
        ) : !data?.configured ? (
          <div className={s.emptyState}>
            <h3>尚未绑定组网控制面</h3>
            <p>
              请在服务端配置 <code>SMARTREALM_MESH_URL</code> 与{' '}
              <code>SMARTREALM_MESH_API_KEY</code> 环境变量后重启服务。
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
              onClick={() => {
                setGeneratedCmd(null)
                setJoinOpen(true)
              }}
            >
              <Plus className='h-3.5 w-3.5' />
              立即接入第一台设备
            </Button>
          </div>
        ) : (
          <div className={s.nodeList}>
            {filteredNodes.map((node) => {
              const displayName = node.givenName || node.name || `节点 #${node.id}`
              const ipv4 = (node.ipAddresses ?? []).find((ip) => !ip.includes(':'))
              const nodeRoutes = routesByNodeId.get(node.id) ?? []
              const magicHost = `${displayName}.mesh.ts.net`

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
                      nodeRoutes.map((rt) => (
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
                      ))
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
                    <Button
                      type='button'
                      variant='ghost'
                      size='icon'
                      className='h-8 w-8 text-muted-foreground hover:text-destructive'
                      title='移除设备'
                      disabled={busyId === node.id}
                      onClick={() => void handleDeleteNode(node)}
                    >
                      <Trash2 className='h-3.5 w-3.5' />
                    </Button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* 接入新设备弹窗 */}
      <Dialog open={joinOpen} onOpenChange={setJoinOpen}>
        <DialogContent className='sm:max-w-lg'>
          <DialogHeader>
            <DialogTitle className='flex items-center gap-2'>
              <Terminal className='h-4 w-4 text-primary' />
              一键接入新设备
            </DialogTitle>
            <DialogDescription>
              生成预授权入网命令，在目标电脑安装 Tailscale 后执行即可免登录自动加入国内组网。
            </DialogDescription>
          </DialogHeader>

          <div className='space-y-4 py-1'>
            <div className='grid grid-cols-2 gap-3'>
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

            <div className='flex items-center justify-between rounded-lg border border-border px-3 py-2.5'>
              <div>
                <div className='text-xs font-medium'>允许重复使用（多台设备共用同一命令）</div>
                <div className='text-[11px] text-muted-foreground'>
                  开启后同一条命令可直接粘贴到你的 2 台或多台电脑上
                </div>
              </div>
              <Switch checked={joinReusable} onCheckedChange={setJoinReusable} />
            </div>

            {generatedCmd && (
              <div className='space-y-3'>
                <div className='space-y-1.5'>
                  <div className='flex items-center justify-between'>
                    <Label className='text-xs font-semibold'>
                      macOS 图形客户端入网命令
                    </Label>
                    <Button
                      type='button'
                      variant='outline'
                      size='sm'
                      className='h-7 text-xs gap-1'
                      onClick={() => {
                        const macCmd = `/Applications/Tailscale.app/Contents/MacOS/Tailscale up --login-server=${generatedCmd.server_url} --authkey=${generatedCmd.key} --accept-routes=true`
                        void copyText(macCmd, 'macOS 入网命令')
                      }}
                    >
                      {copiedText.startsWith('/Applications/Tailscale.app') ? (
                        <Check className='h-3 w-3 text-emerald-500' />
                      ) : (
                        <Copy className='h-3 w-3' />
                      )}
                      复制 macOS 命令
                    </Button>
                  </div>
                  <div className={s.cmdBox}>
                    {`/Applications/Tailscale.app/Contents/MacOS/Tailscale up --login-server=${generatedCmd.server_url} --authkey=${generatedCmd.key} --accept-routes=true`}
                  </div>
                </div>

                <div className='space-y-1.5'>
                  <div className='flex items-center justify-between'>
                    <Label className='text-xs font-semibold'>
                      Windows (PowerShell) / Linux 入网命令
                    </Label>
                    <Button
                      type='button'
                      variant='outline'
                      size='sm'
                      className='h-7 text-xs gap-1'
                      onClick={() => {
                        const winCmd = `${generatedCmd.command} --accept-routes=true`
                        void copyText(winCmd, 'Windows / Linux 入网命令')
                      }}
                    >
                      {copiedText === `${generatedCmd.command} --accept-routes=true` ? (
                        <Check className='h-3 w-3 text-emerald-500' />
                      ) : (
                        <Copy className='h-3 w-3' />
                      )}
                      复制 Win/Linux 命令
                    </Button>
                  </div>
                  <div className={s.cmdBox}>
                    {`${generatedCmd.command} --accept-routes=true`}
                  </div>
                </div>

                <p className='text-[11.5px] text-muted-foreground'>
                  未安装客户端？前往{' '}
                  <a
                    href='https://tailscale.com/download'
                    target='_blank'
                    rel='noreferrer'
                    className='text-primary underline'
                  >
                    Tailscale 官网下载
                  </a>{' '}
                  安装后，无需点击登录按钮，直接在终端或 PowerShell 执行上方对应命令即可。
                </p>
              </div>
            )}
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
    </main>
  )
}
