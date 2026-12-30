import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link, useRouterState } from '@tanstack/react-router'
import {
  ChevronDown,
  Compass,
  Menu,
  Network,
  Search,
  Wrench,
} from 'lucide-react'
import { openCommandPalette } from '@/components/command-palette'
import { useAuthStore } from '@/stores/auth-store'
import {
  adminNavLinks,
  applyNavMenuConfig,
  baseNavLinks,
  navMenuQueryFn,
  type NavLink,
} from '@/lib/nav-links'
import { profileQueryFn } from '@/lib/profile'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { NavIcon } from '@/components/layout/nav-icon'
import { AgentUpdateChecker } from '@/components/agent-update-checker'
import { NotificationBell } from '@/components/notification-bell'
import { ThemeSwitch } from '@/components/theme-switch'
import { UserMenu } from './user-menu'

const OPS_SUB_PATHS = new Set([
  '/subscribe-files',
  '/nodes',
  '/generator',
  '/templates-v3',
  '/custom-rules',
  '/rule-providers',
])

const LINK_DESCS: Record<string, string> = {
  '/mesh': '加密专网互联、文件隔空直传与内置终端',
  '/remote': '低延迟桌面远控、触控板与 PWA 全屏',
  '/routing': '可视化分流规则、应用锁与双轨策略',
  '/checkup': '出口 IPPure 纯净度、防泄漏与 10 大服务实测',
}

interface NavGroupDef {
  id: string
  label: string
  icon: typeof Network
  paths: string[]
}

const DESKTOP_NAV_GROUPS: NavGroupDef[] = [
  {
    id: 'connect',
    label: '互联远控',
    icon: Network,
    paths: ['/mesh', '/remote'],
  },
  {
    id: 'network-tools',
    label: '策略与体检',
    icon: Compass,
    paths: ['/routing', '/checkup'],
  },
]

const GROUPED_PATH_SET = new Set(DESKTOP_NAV_GROUPS.flatMap((g) => g.paths))

function isPathActive(pathname: string, to: string): boolean {
  if (to === '/') return pathname === '/'
  return pathname === to || pathname.startsWith(to + '/')
}

export function Topbar() {
  const { auth } = useAuthStore()
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const [openGroupId, setOpenGroupId] = useState<string | null>(null)
  const [opsMenuOpen, setOpsMenuOpen] = useState(false)
  const pathname = useRouterState({ select: (s) => s.location.pathname })

  const { data: profile } = useQuery({
    queryKey: ['profile'],
    queryFn: profileQueryFn,
    enabled: auth.signedIn,
    staleTime: 5 * 60 * 1000,
  })

  const isAdmin = Boolean(profile?.is_admin)

  const { data: navMenu } = useQuery({
    queryKey: ['nav-menu'],
    queryFn: navMenuQueryFn,
    enabled: auth.signedIn,
    staleTime: 5 * 60 * 1000,
  })

  // 全量用户侧入口按管理员排序/隐藏配置生效
  const visibleBaseLinks = applyNavMenuConfig(baseNavLinks, navMenu)
  const baseByPath = new Map<string, NavLink>(visibleBaseLinks.map((l) => [l.to, l]))

  // 桌面顶栏收敛为 5 个高频直达/分组胶囊 + 1 个管理员「系统运维」下拉。
  // 导航不会自动收缩,放不下就会压到右侧按钮,所以按宽度逐级显示文字:
  // <1024 用手机导航;1024 起桌面导航;1280 起加菜单图标和本机版本;1400 起加用户名;1480 起加配色名和 ⌘K。
  // 增减菜单项或右侧按钮后,要在这几个宽度上各看一眼。
  const directLinks = visibleBaseLinks.filter((l) => !GROUPED_PATH_SET.has(l.to))
  // 确保「安全洞察」紧跟「监控中心」呈现核心位置
  const orderedDirectLinks = [
    ...directLinks.filter((l) => l.to === '/'),
    ...directLinks.filter((l) => l.to === '/security'),
    ...directLinks.filter((l) => l.to !== '/' && l.to !== '/security'),
  ]

  const desktopGroups = DESKTOP_NAV_GROUPS.map((g) => ({
    ...g,
    items: g.paths.map((p) => baseByPath.get(p)).filter((x): x is NavLink => Boolean(x)),
  })).filter((g) => g.items.length > 0)

  // 管理员低频运维 & 订阅底层配置统一收进「系统运维」（含订阅编排）
  const opsLinks = applyNavMenuConfig(adminNavLinks, navMenu)
  const opsSubGroup = opsLinks.filter((l) => OPS_SUB_PATHS.has(l.to))
  const opsSysGroup = opsLinks.filter((l) => !OPS_SUB_PATHS.has(l.to))
  const activeOpsLink = opsLinks.find((l) => isPathActive(pathname, l.to))

  return (
    <header className='bg-background/88 supports-[backdrop-filter]:bg-background/76 border-border fixed top-0 right-0 left-0 z-50 border-b backdrop-blur-md'>
      <div className='mx-auto flex h-14 max-w-[1480px] items-center justify-between gap-2 px-3 sm:px-5 md:h-15 md:gap-3'>
        <div className='flex min-w-0 flex-1 items-center gap-2 lg:gap-4'>
          <Link
            to='/'
            className='hover:opacity-90 flex shrink-0 items-center gap-2 text-base font-semibold tracking-tight transition outline-none focus:outline-none sm:gap-2.5'
          >
            <img
              src={`${import.meta.env.BASE_URL}assets/smartrealm.svg`}
              alt='灵域 · CloudRealm Logo'
              className='size-7.5 shrink-0 rounded-lg shadow-xs sm:size-8'
            />
            <span className='text-foreground hidden text-[15.5px] font-semibold tracking-tight whitespace-nowrap md:inline'>
              灵域{' '}
              <span className='text-muted-foreground hidden text-xs font-medium xl:inline'>
                CloudRealm
              </span>
            </span>
          </Link>

          {/* Desktop Navigation: Clean 5-pillar architecture + Admin Ops menu (zero clipping) */}
          <nav
            data-glass-nav
            className='hidden min-w-0 items-center gap-1 lg:flex'
          >
            {orderedDirectLinks.map(({ title, to, icon: Icon }) => (
              <Link
                key={to}
                to={to}
                data-nav-item
                aria-label={title}
                title={title}
                className='text-muted-foreground hover:bg-muted/80 hover:text-foreground inline-flex h-8.5 shrink-0 items-center gap-1.5 rounded-lg border border-transparent px-2.5 text-[13px] font-medium whitespace-nowrap transition-colors'
                activeProps={{
                  className:
                    'bg-primary/10 text-primary border-primary/20 font-semibold hover:bg-primary/14 hover:text-primary',
                }}
              >
                <NavIcon icon={Icon} to={to} className='hidden size-[15px] shrink-0 xl:block' />
                <span>{title}</span>
              </Link>
            ))}

            {desktopGroups.map((group) => {
              if (group.items.length === 1) {
                const only = group.items[0]
                return (
                  <Link
                    key={only.to}
                    to={only.to}
                    data-nav-item
                    aria-label={only.title}
                    title={only.title}
                    className='text-muted-foreground hover:bg-muted/80 hover:text-foreground inline-flex h-8.5 shrink-0 items-center gap-1.5 rounded-lg border border-transparent px-2.5 text-[13px] font-medium whitespace-nowrap transition-colors'
                    activeProps={{
                      className:
                        'bg-primary/10 text-primary border-primary/20 font-semibold hover:bg-primary/14 hover:text-primary',
                    }}
                  >
                    <NavIcon icon={only.icon} to={only.to} className='hidden size-[15px] shrink-0 xl:block' />
                    <span>{only.title}</span>
                  </Link>
                )
              }

              const activeChild = group.items.find((it) => isPathActive(pathname, it.to))
              const TriggerIcon = activeChild ? activeChild.icon : group.icon
              return (
                <DropdownMenu
                  key={group.id}
                  open={openGroupId === group.id}
                  onOpenChange={(open) => setOpenGroupId(open ? group.id : null)}
                >
                  <DropdownMenuTrigger asChild>
                    <button
                      type='button'
                      className={`inline-flex h-8.5 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-[13px] font-medium whitespace-nowrap transition-colors cursor-pointer ${
                        activeChild
                          ? 'bg-primary/10 text-primary border-primary/20 font-semibold'
                          : 'text-muted-foreground hover:bg-muted/80 hover:text-foreground border-transparent'
                      }`}
                    >
                      <TriggerIcon className='hidden size-[15px] shrink-0 xl:block' />
                      <span>{activeChild ? activeChild.title : group.label}</span>
                      <ChevronDown className='size-3.5 opacity-65' />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align='start' className='w-64 rounded-xl p-1.5'>
                    <DropdownMenuLabel className='px-2.5 py-1 text-[11px] font-medium text-muted-foreground'>
                      {group.label}
                    </DropdownMenuLabel>
                    {group.items.map(({ title, to, icon: Icon }) => (
                      <DropdownMenuItem key={to} asChild>
                        <Link
                          to={to}
                          className='flex cursor-pointer items-start gap-2.5 rounded-lg px-2.5 py-2'
                          activeProps={{
                            className: 'bg-primary/10 text-primary',
                          }}
                          onClick={() => setOpenGroupId(null)}
                        >
                          <NavIcon icon={Icon} to={to} className='mt-0.5 size-[15px] shrink-0' />
                          <div className='min-w-0'>
                            <div className='text-[13px] font-semibold leading-tight'>{title}</div>
                            {LINK_DESCS[to] && (
                              <div className='mt-0.5 text-[11px] leading-snug text-muted-foreground'>
                                {LINK_DESCS[to]}
                              </div>
                            )}
                          </div>
                        </Link>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              )
            })}

            {isAdmin && opsLinks.length > 0 && (
              <DropdownMenu open={opsMenuOpen} onOpenChange={setOpsMenuOpen}>
                <DropdownMenuTrigger asChild>
                  <button
                    type='button'
                    className={`inline-flex h-8.5 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-[13px] font-medium whitespace-nowrap transition-colors cursor-pointer ${
                      activeOpsLink
                        ? 'bg-primary/10 text-primary border-primary/20 font-semibold'
                        : 'text-muted-foreground hover:bg-muted/80 hover:text-foreground border-transparent'
                    }`}
                  >
                    <Wrench className='hidden size-[15px] shrink-0 xl:block' />
                    <span>{activeOpsLink ? activeOpsLink.title : '系统运维'}</span>
                    <ChevronDown className='size-3.5 opacity-65' />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align='start' className='w-56 rounded-xl p-1.5'>
                  {opsSubGroup.length > 0 && (
                    <>
                      <DropdownMenuLabel className='px-2.5 py-1 text-[11px] font-medium text-muted-foreground'>
                        订阅编排与规则配置
                      </DropdownMenuLabel>
                      {opsSubGroup.map(({ title, to, icon: Icon }) => (
                        <DropdownMenuItem key={to} asChild>
                          <Link
                            to={to}
                            className='flex cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px]'
                            activeProps={{
                              className: 'bg-primary/10 text-primary font-semibold',
                            }}
                            onClick={() => setOpsMenuOpen(false)}
                          >
                            <NavIcon icon={Icon} to={to} className='size-[15px] shrink-0' />
                            <span>{title}</span>
                          </Link>
                        </DropdownMenuItem>
                      ))}
                    </>
                  )}
                  {opsSubGroup.length > 0 && opsSysGroup.length > 0 && (
                    <DropdownMenuSeparator className='my-1' />
                  )}
                  {opsSysGroup.length > 0 && (
                    <>
                      <DropdownMenuLabel className='px-2.5 py-1 text-[11px] font-medium text-muted-foreground'>
                        探针、用户与系统
                      </DropdownMenuLabel>
                      {opsSysGroup.map(({ title, to, icon: Icon }) => (
                        <DropdownMenuItem key={to} asChild>
                          <Link
                            to={to}
                            className='flex cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px]'
                            activeProps={{
                              className: 'bg-primary/10 text-primary font-semibold',
                            }}
                            onClick={() => setOpsMenuOpen(false)}
                          >
                            <NavIcon icon={Icon} to={to} className='size-[15px] shrink-0' />
                            <span>{title}</span>
                          </Link>
                        </DropdownMenuItem>
                      ))}
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </nav>

          {/* Mobile Base Navigation */}
          <nav className='flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden lg:hidden'>
            {visibleBaseLinks.map(({ title, to, icon: Icon }) => (
              <Link
                key={to}
                to={to}
                aria-label={title}
                title={title}
                className='text-muted-foreground hover:bg-muted hover:text-foreground inline-flex h-8.5 shrink-0 items-center gap-1 rounded-lg border border-transparent px-2 text-[12px] font-medium whitespace-nowrap transition-colors'
                activeProps={{
                  className:
                    'bg-primary/10 text-primary border-primary/20 font-semibold',
                }}
              >
                <NavIcon icon={Icon} to={to} className='size-[15px] shrink-0 md:hidden' />
                <span className='hidden min-[400px]:inline'>{title.slice(0, 2)}</span>
              </Link>
            ))}
          </nav>

          {/* Mobile Ops Dropdown */}
          {isAdmin && opsLinks.length > 0 && (
            <DropdownMenu
              open={mobileMenuOpen}
              onOpenChange={setMobileMenuOpen}
            >
              <DropdownMenuTrigger asChild>
                <Button
                  variant='outline'
                  size='icon'
                  className='h-8.5 w-8.5 shrink-0 rounded-lg lg:hidden'
                >
                  <Menu className='h-4.5 w-4.5' />
                  <span className='sr-only'>打开运维菜单</span>
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align='start' className='w-52 rounded-xl'>
                {opsLinks.map(({ title, to, icon: Icon }) => (
                  <DropdownMenuItem key={to} asChild>
                    <Link
                      to={to}
                      className='flex cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm'
                      onClick={() => setMobileMenuOpen(false)}
                    >
                      <NavIcon
                        icon={Icon}
                        to={to}
                        className='size-[16px] shrink-0'
                      />
                      <span>{title}</span>
                    </Link>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>

        <div className='flex shrink-0 items-center gap-1.5 pl-1 sm:gap-2 sm:pl-0'>
          <AgentUpdateChecker />
          <NotificationBell />
          <button
            type='button'
            onClick={openCommandPalette}
            title='全局快捷命令面板 (⌘K)'
            aria-label='打开全局快捷命令面板'
            className='hidden sm:inline-flex h-8.5 items-center gap-1.5 rounded-lg border border-border bg-card/85 px-2 text-xs text-muted-foreground shadow-2xs transition-colors hover:border-primary/40 hover:text-foreground cursor-pointer lg:px-2.5'
          >
            <Search className='size-3.5' />
            <kbd className='hidden font-mono text-[10.5px] font-semibold opacity-80 min-[1480px]:inline'>⌘K</kbd>
          </button>
          <ThemeSwitch />
          <UserMenu />
        </div>
      </div>
    </header>
  )
}
