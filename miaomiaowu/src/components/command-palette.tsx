import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import {
  Search,
  LayoutDashboard,
  Link2,
  FileCode2,
  Server,
  FolderCog,
  Users,
  Settings,
  ScrollText,
  Sparkles,
  SunMoon,
  RefreshCw,
  BellRing,
  Activity,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-react'
import { useAuthStore } from '@/stores/auth-store'
import { profileQueryFn } from '@/lib/profile'
import { api } from '@/lib/api'
import s from './command-palette.module.css'

export const CMD_PALETTE_EVENT = 'sr:open-command-palette'

export function openCommandPalette() {
  window.dispatchEvent(new CustomEvent(CMD_PALETTE_EVENT))
}

interface CommandItem {
  id: string
  group: string
  title: string
  subtitle?: string
  keywords: string
  hint?: string
  icon: ReactNode
  run: () => void
}

export function CommandPalette() {
  const { auth } = useAuthStore()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [activeIdx, setActiveIdx] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  const { data: profile } = useQuery({
    queryKey: ['profile'],
    queryFn: profileQueryFn,
    enabled: Boolean(auth.accessToken),
    staleTime: 5 * 60 * 1000,
  })
  const isAdmin = Boolean(profile?.is_admin)

  const { data: tplData } = useQuery<{ templates: string[] }>({
    queryKey: ['rule-templates'],
    queryFn: async () => (await api.get('/api/admin/rule-templates')).data,
    enabled: open && isAdmin && Boolean(auth.accessToken),
    staleTime: 60 * 1000,
  })

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        if (!auth.accessToken) return
        e.preventDefault()
        setOpen((v) => !v)
      } else if (e.key === 'Escape' && open) {
        setOpen(false)
      }
    }
    const onCustomOpen = () => {
      if (auth.accessToken) setOpen(true)
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener(CMD_PALETTE_EVENT, onCustomOpen)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener(CMD_PALETTE_EVENT, onCustomOpen)
    }
  }, [auth.accessToken, open])

  useEffect(() => {
    if (open) {
      setQuery('')
      setActiveIdx(0)
      requestAnimationFrame(() => inputRef.current?.focus())
    }
  }, [open])

  const items = useMemo<CommandItem[]>(() => {
    const go = (to: string, search?: Record<string, string>) => {
      setOpen(false)
      navigate({ to: to as any, search: search as any })
    }
    const base: CommandItem[] = [
      {
        id: 'nav-home',
        group: '页面导航',
        title: '综合监控中心',
        subtitle: '总览、实时速率、订阅明细与流量趋势',
        keywords: 'home monitor dashboard 总览 监控 流量',
        hint: '/',
        icon: <LayoutDashboard size={15} />,
        run: () => go('/'),
      },
      {
        id: 'nav-sub',
        group: '页面导航',
        title: '订阅链接',
        subtitle: '复制订阅地址、扫码导入与个人用量',
        keywords: 'subscription link qr 订阅 链接 二维码',
        hint: '/subscription',
        icon: <Link2 size={15} />,
        run: () => go('/subscription'),
      },
    ]

    if (isAdmin) {
      base.push(
        {
          id: 'nav-tpl',
          group: '页面导航',
          title: '模板管理',
          subtitle: '管理 Clash / Surge / Loon / QX / sing-box 模板与快照',
          keywords: 'template yaml surge loon singbox 模板 规则',
          hint: '/templates-v3',
          icon: <FileCode2 size={15} />,
          run: () => go('/templates-v3'),
        },
        {
          id: 'nav-nodes',
          group: '页面导航',
          title: '节点管理',
          subtitle: '节点列表、延迟测速、链式代理与状态筛选',
          keywords: 'nodes proxy speed 节点 代理 测速',
          hint: '/nodes',
          icon: <Server size={15} />,
          run: () => go('/nodes'),
        },
        {
          id: 'nav-subfiles',
          group: '页面导航',
          title: '订阅文件',
          subtitle: '管理订阅配置与外部同步源',
          keywords: 'subscribe files 订阅文件 配置',
          hint: '/subscribe-files',
          icon: <FolderCog size={15} />,
          run: () => go('/subscribe-files'),
        },
        {
          id: 'nav-users',
          group: '页面导航',
          title: '用户管理',
          subtitle: '账号启用状态、订阅分配与短链审计',
          keywords: 'users admin account 用户 账号 权限',
          hint: '/users',
          icon: <Users size={15} />,
          run: () => go('/users'),
        },
        {
          id: 'nav-gen',
          group: '页面导航',
          title: '订阅生成器',
          subtitle: '组合节点、模板与规则生成新订阅',
          keywords: 'generator 生成器 组合',
          hint: '/generator',
          icon: <Sparkles size={15} />,
          run: () => go('/generator'),
        },
        {
          id: 'nav-probe',
          group: '页面导航',
          title: '探针管理',
          subtitle: '配置服务器流量探针与配额监控',
          keywords: 'probe 探针 服务器',
          hint: '/probe',
          icon: <Activity size={15} />,
          run: () => go('/probe'),
        },
        {
          id: 'nav-custom-rules',
          group: '页面导航',
          title: '自定义规则',
          subtitle: '自定义域名、IP 与分流策略',
          keywords: 'custom rules 自定义 规则 分流',
          hint: '/custom-rules',
          icon: <SlidersHorizontal size={15} />,
          run: () => go('/custom-rules'),
        },
        {
          id: 'nav-sys',
          group: '页面导航',
          title: '系统设置',
          subtitle: '面板参数、导航菜单、安全与备份配置',
          keywords: 'system settings 系统 设置 备份',
          hint: '/system-settings',
          icon: <Settings size={15} />,
          run: () => go('/system-settings'),
        },
        {
          id: 'nav-logs',
          group: '页面导航',
          title: '日志与安全审计',
          subtitle: '系统日志、安全封禁、操作与拉取记录',
          keywords: 'logs security audit 日志 安全 审计',
          hint: '/logs',
          icon: <ScrollText size={15} />,
          run: () => go('/logs'),
        }
      )
    }

    const actions: CommandItem[] = [
      {
        id: 'act-wechat-notify',
        group: '快捷操作',
        title: '打开个人微信告警推送配置',
        subtitle: '跳转至监控中心 → 告警中心配置 Server酱 / PushPlus / 企微插件',
        keywords: 'wechat notify alert push 微信 告警 推送 通知',
        hint: '告警中心',
        icon: <BellRing size={15} />,
        run: () => {
          setOpen(false)
          window.sessionStorage.setItem('sr:open-tab', '4')
          window.dispatchEvent(new CustomEvent('sr:switch-tab', { detail: 4 }))
          navigate({ to: '/' })
        },
      },
      {
        id: 'act-health-check',
        group: '快捷操作',
        title: '跳转链路与安全 · 全链路体检',
        subtitle: '查看 6 站点业务质量、固定出口与 TLS 证书健康度',
        keywords: 'health security exit ssl 体检 安全 证书 出口',
        hint: '链路与安全',
        icon: <ShieldCheck size={15} />,
        run: () => {
          setOpen(false)
          window.sessionStorage.setItem('sr:open-tab', '2')
          window.dispatchEvent(new CustomEvent('sr:switch-tab', { detail: 2 }))
          navigate({ to: '/' })
        },
      },
      {
        id: 'act-refresh',
        group: '快捷操作',
        title: '立即刷新监控与系统数据',
        subtitle: '重新拉取 SmartRealm 实时遥测与列表缓存',
        keywords: 'refresh reload 刷新 重载',
        hint: 'Refetch',
        icon: <RefreshCw size={15} />,
        run: () => {
          setOpen(false)
          queryClient.invalidateQueries()
          toast.success('已触发全站数据刷新')
        },
      },
      {
        id: 'act-theme',
        group: '快捷操作',
        title: '切换浅色 / 深色主题',
        subtitle: '即时切换 SmartRealm 视觉主题模式',
        keywords: 'theme dark light 主题 深色 浅色',
        hint: 'Theme',
        icon: <SunMoon size={15} />,
        run: () => {
          setOpen(false)
          const root = document.documentElement
          const isDark = root.classList.contains('dark')
          root.classList.toggle('dark', !isDark)
          root.classList.toggle('light', isDark)
          localStorage.setItem('vite-ui-theme', isDark ? 'light' : 'dark')
          toast.success(isDark ? '已切换为浅色主题' : '已切换为深色主题')
        },
      },
    ]

    const tplItems: CommandItem[] = (tplData?.templates ?? []).map((name) => ({
      id: `tpl-${name}`,
      group: '规则模板',
      title: name,
      subtitle: '前往模板管理查看或编辑此模板',
      keywords: `template 模板 ${name}`,
      hint: '模板',
      icon: <FileCode2 size={15} />,
      run: () => go('/templates-v3'),
    }))

    return [...actions, ...base, ...tplItems]
  }, [isAdmin, navigate, queryClient, tplData?.templates])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return items
    return items.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        (item.subtitle?.toLowerCase().includes(q) ?? false) ||
        item.keywords.toLowerCase().includes(q)
    )
  }, [items, query])

  useEffect(() => {
    setActiveIdx(0)
  }, [query])

  const grouped = useMemo(() => {
    const map = new Map<string, Array<CommandItem & { flatIdx: number }>>()
    filtered.forEach((item, idx) => {
      const list = map.get(item.group) ?? []
      list.push({ ...item, flatIdx: idx })
      map.set(item.group, list)
    })
    return Array.from(map.entries())
  }, [filtered])

  if (!open || !auth.accessToken) return null

  return (
    <div
      className={s.overlay}
      role="dialog"
      aria-modal="true"
      aria-label="全局命令面板"
      onClick={() => setOpen(false)}
    >
      <div className={s.dialog} onClick={(e) => e.stopPropagation()}>
        <div className={s.inputRow}>
          <Search size={17} />
          <input
            ref={inputRef}
            className={s.input}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="输入命令、页面名称或模板名…（如 微信、体检、节点、yaml）"
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault()
                setActiveIdx((i) => (filtered.length ? (i + 1) % filtered.length : 0))
              } else if (e.key === 'ArrowUp') {
                e.preventDefault()
                setActiveIdx((i) =>
                  filtered.length ? (i - 1 + filtered.length) % filtered.length : 0
                )
              } else if (e.key === 'Enter' && filtered[activeIdx]) {
                e.preventDefault()
                filtered[activeIdx].run()
              }
            }}
          />
          <span className={s.kbd}>ESC</span>
        </div>

        <div className={s.list}>
          {grouped.length === 0 ? (
            <div className={s.empty}>未找到与「{query}」匹配的页面或命令</div>
          ) : (
            grouped.map(([group, list]) => (
              <div key={group}>
                <div className={s.groupLabel}>{group}</div>
                {list.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={s.item}
                    data-active={item.flatIdx === activeIdx}
                    onMouseEnter={() => setActiveIdx(item.flatIdx)}
                    onClick={() => item.run()}
                  >
                    <span className={s.itemIcon}>{item.icon}</span>
                    <span className={s.itemText}>
                      <strong>{item.title}</strong>
                      {item.subtitle && <small>{item.subtitle}</small>}
                    </span>
                    {item.hint && <span className={s.itemHint}>{item.hint}</span>}
                  </button>
                ))}
              </div>
            ))
          )}
        </div>

        <div className={s.footer}>
          <span>SmartRealm 快捷命令面板</span>
          <span className={s.footerKeys}>
            <span>
              <kbd className={s.kbd}>↑↓</kbd> 选择
            </span>
            <span>
              <kbd className={s.kbd}>↵</kbd> 执行
            </span>
            <span>
              <kbd className={s.kbd}>⌘K</kbd> 开关
            </span>
          </span>
        </div>
      </div>
    </div>
  )
}
