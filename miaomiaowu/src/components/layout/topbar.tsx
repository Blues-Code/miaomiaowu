import { useState, useRef } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link, useRouterState } from '@tanstack/react-router'
import { ChevronDown, Menu, Search, Wrench } from 'lucide-react'
import { openCommandPalette } from '@/components/command-palette'
import { useAuthStore } from '@/stores/auth-store'
import {
  adminNavLinks,
  adminPrimaryNavLinks,
  applyNavMenuConfig,
  baseNavLinks,
  navMenuQueryFn,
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
  '/nodes',
  '/generator',
  '/templates-v3',
  '/custom-rules',
  '/rule-providers',
])

export function Topbar() {
  const { auth } = useAuthStore()
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const [opsMenuOpen, setOpsMenuOpen] = useState(false)
  const barRef = useRef<HTMLDivElement>(null)
  const navRef = useRef<HTMLElement>(null)
  const rightRef = useRef<HTMLDivElement>(null)
  const pathname = useRouterState({ select: (s) => s.location.pathname })

  const { data: profile } = useQuery({
    queryKey: ['profile'],
    queryFn: profileQueryFn,
    enabled: Boolean(auth.accessToken),
    staleTime: 5 * 60 * 1000,
  })

  const isAdmin = Boolean(profile?.is_admin)

  const { data: navMenu } = useQuery({
    queryKey: ['nav-menu'],
    queryFn: navMenuQueryFn,
    enabled: Boolean(auth.accessToken),
    staleTime: 5 * 60 * 1000,
  })

  // 顶栏主导航收敛为高频入口: 监控中心 / 订阅与接入 / 订阅编排(管理员) / 异地组网 / 路由策略
  const primaryLinks = applyNavMenuConfig(
    isAdmin
      ? [
          baseNavLinks[0],
          baseNavLinks[1],
          ...adminPrimaryNavLinks,
          ...baseNavLinks.slice(2),
        ]
      : baseNavLinks,
    navMenu
  )
  // 低频运维/底层配置统一收进「系统运维」下拉
  const primaryPathSet = new Set(primaryLinks.map((l) => l.to))
  const opsLinks = applyNavMenuConfig(
    adminNavLinks.filter((l) => !primaryPathSet.has(l.to)),
    navMenu
  )
  const opsSubGroup = opsLinks.filter((l) => OPS_SUB_PATHS.has(l.to))
  const opsSysGroup = opsLinks.filter((l) => !OPS_SUB_PATHS.has(l.to))
  const activeOpsLink = opsLinks.find(
    (l) => pathname === l.to || pathname.startsWith(l.to + '/')
  )
  const mobileBaseLinks = primaryLinks
  const mobileAdminLinks = opsLinks

  return (
    <header className='bg-background/85 supports-[backdrop-filter]:bg-background/72 border-border fixed top-0 right-0 left-0 z-50 border-b backdrop-blur-md'>
      <div
        ref={barRef}
        className='mx-auto flex h-14 max-w-[1480px] items-center justify-between gap-2 overflow-hidden px-3 sm:px-6 md:h-15 md:gap-3'
      >
        <div className='flex min-w-0 flex-1 items-center gap-2 overflow-hidden sm:gap-5'>
          <Link
            to='/'
            className='hover:opacity-90 flex shrink-0 items-center gap-2 text-base font-semibold tracking-tight transition outline-none focus:outline-none sm:gap-2.5'
          >
            <img
              src={`${import.meta.env.BASE_URL}assets/smartrealm.svg`}
              alt='灵域 · CloudRealm Logo'
              className='size-7.5 shrink-0 rounded-lg shadow-xs sm:size-8'
            />
            <span className='text-foreground hidden text-[16px] font-semibold tracking-tight whitespace-nowrap md:inline'>
              灵域 <span className='text-muted-foreground text-xs font-medium'>CloudRealm</span>
            </span>
          </Link>

          {/* Desktop Navigation: 4 clean primary pillars + 1 collapsible Ops menu */}
          <nav
            ref={navRef}
            data-glass-nav
            className='hidden items-center gap-1 md:flex'
          >
            {primaryLinks.map(({ title, to, icon: Icon }) => (
              <Link
                key={to}
                to={to}
                data-nav-item
                aria-label={title}
                title={title}
                className='text-muted-foreground hover:bg-muted/80 hover:text-foreground inline-flex h-8.5 items-center justify-start gap-1.5 rounded-lg border border-transparent px-3 text-[13px] font-medium whitespace-nowrap transition-colors'
                activeProps={{
                  className:
                    'bg-primary/10 text-primary border-primary/20 font-semibold hover:bg-primary/14 hover:text-primary',
                }}
              >
                <NavIcon
                  icon={Icon}
                  to={to}
                  className='size-[16px] shrink-0'
                />
                <span>{title}</span>
              </Link>
            ))}

            {isAdmin && opsLinks.length > 0 && (
              <DropdownMenu open={opsMenuOpen} onOpenChange={setOpsMenuOpen}>
                <DropdownMenuTrigger asChild>
                  <button
                    type='button'
                    className={`inline-flex h-8.5 items-center gap-1.5 rounded-lg border px-2.5 text-[13px] font-medium whitespace-nowrap transition-colors cursor-pointer ${
                      activeOpsLink
                        ? 'bg-primary/10 text-primary border-primary/20 font-semibold'
                        : 'text-muted-foreground hover:bg-muted/80 hover:text-foreground border-transparent'
                    }`}
                  >
                    <Wrench className='size-[15px] shrink-0' />
                    <span>{activeOpsLink ? activeOpsLink.title : '系统运维'}</span>
                    <ChevronDown className='size-3.5 opacity-70' />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align='start' className='w-52 rounded-xl p-1.5'>
                  {opsSubGroup.length > 0 && (
                    <>
                      <DropdownMenuLabel className='px-2.5 py-1 text-[11px] font-medium text-muted-foreground'>
                        订阅底层配置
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
                        客户端与系统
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
          <nav className='flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden md:hidden'>
            {mobileBaseLinks.map(({ title, to, icon: Icon }) => (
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
                <NavIcon icon={Icon} to={to} className='size-[15px] shrink-0' />
                <span className='hidden min-[400px]:inline'>{title.slice(0, 2)}</span>
              </Link>
            ))}
          </nav>

          {/* Mobile Ops Dropdown */}
          {isAdmin && mobileAdminLinks.length > 0 && (
            <DropdownMenu
              open={mobileMenuOpen}
              onOpenChange={setMobileMenuOpen}
            >
              <DropdownMenuTrigger asChild>
                <Button
                  variant='outline'
                  size='icon'
                  className='h-8.5 w-8.5 rounded-lg md:hidden'
                >
                  <Menu className='h-4.5 w-4.5' />
                  <span className='sr-only'>打开运维菜单</span>
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align='start' className='w-48 rounded-xl'>
                {mobileAdminLinks.map(({ title, to, icon: Icon }) => (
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

        <div
          ref={rightRef}
          className='flex shrink-0 items-center gap-1.5 pl-1 sm:gap-2.5 sm:pl-0'
        >
          <AgentUpdateChecker />
          <NotificationBell />
          <button
            type='button'
            onClick={openCommandPalette}
            title='全局快捷命令面板 (⌘K)'
            aria-label='打开全局快捷命令面板'
            className='hidden sm:inline-flex h-8.5 items-center gap-1.5 rounded-lg border border-border bg-card/85 px-2.5 text-xs text-muted-foreground shadow-2xs transition-colors hover:border-primary/40 hover:text-foreground cursor-pointer'
          >
            <Search className='size-3.5' />
            <kbd className='font-mono text-[10.5px] font-semibold opacity-80'>⌘K</kbd>
          </button>
          <ThemeSwitch />
          <UserMenu />
        </div>
      </div>
    </header>
  )
}
