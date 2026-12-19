import { useState, useRef, useEffect, useCallback } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { Menu, Search } from 'lucide-react'
import { openCommandPalette } from '@/components/command-palette'
import { useAuthStore } from '@/stores/auth-store'
import {
  adminNavLinks,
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
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { NavIcon } from '@/components/layout/nav-icon'
import { AgentUpdateChecker } from '@/components/agent-update-checker'
import { ThemeSwitch } from '@/components/theme-switch'
import { UserMenu } from './user-menu'

export function Topbar() {
  const { auth } = useAuthStore()
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const barRef = useRef<HTMLDivElement>(null)
  const navRef = useRef<HTMLElement>(null)
  const rightRef = useRef<HTMLDivElement>(null)
  const [iconOnlyCount, setIconOnlyCount] = useState(0)
  const [hideLogoText, setHideLogoText] = useState(false)

  const { data: profile } = useQuery({
    queryKey: ['profile'],
    queryFn: profileQueryFn,
    enabled: Boolean(auth.accessToken),
    staleTime: 5 * 60 * 1000,
  })

  const isAdmin = Boolean(profile?.is_admin)

  // 管理员配的菜单顺序/隐藏。取不到就按默认顺序全显示 —— 导航不该因为一个
  // 附属请求失败而变空。
  const { data: navMenu } = useQuery({
    queryKey: ['nav-menu'],
    queryFn: navMenuQueryFn,
    enabled: Boolean(auth.accessToken),
    staleTime: 5 * 60 * 1000,
  })

  const allNavLinks = applyNavMenuConfig(
    isAdmin ? [...baseNavLinks, ...adminNavLinks] : baseNavLinks,
    navMenu
  )
  // 移动端:基础菜单直接摆在顶栏,管理菜单收进下拉。同一份配置也套上去,免得两处顺序不一致。
  const mobileBaseLinks = applyNavMenuConfig(baseNavLinks, navMenu)
  const mobileAdminLinks = applyNavMenuConfig(adminNavLinks, navMenu)
  const totalLinks = allNavLinks.length

  // 按顶栏容器实际宽度（受 max-w-[1480px] 限制）+ 右侧控件真实宽度计算折叠数量，彻底防止宽屏/中屏重叠
  const calculateIconOnlyCount = useCallback(() => {
    const barWidth =
      barRef.current?.clientWidth || Math.min(window.innerWidth, 1480)
    const rightWidth = rightRef.current?.offsetWidth || 250
    // 容器左右 padding(48) + Logo 图标(32) + Logo/Nav 间距(20) + 左右区安全间距(36)
    const logoTextWidth = 112
    const baseReservedSpace = rightWidth + 136

    // 每个带文字按钮约 100px（4字+图标+padding），纯图标按钮 34px，gap 4px
    const fullButtonWidth = 100
    const iconButtonWidth = 34
    const gap = 4

    const fullWidth = totalLinks * (fullButtonWidth + gap) - gap
    const availableWithLogoText = barWidth - baseReservedSpace - logoTextWidth

    if (fullWidth <= availableWithLogoText) {
      setIconOnlyCount(0)
      setHideLogoText(false)
      return
    }

    setHideLogoText(true)
    const availableWithoutLogoText = barWidth - baseReservedSpace

    if (fullWidth <= availableWithoutLogoText) {
      setIconOnlyCount(0)
      return
    }

    const savedPerButton = fullButtonWidth - iconButtonWidth
    const overflowWidth = fullWidth - availableWithoutLogoText
    const needed = Math.ceil(overflowWidth / savedPerButton)
    setIconOnlyCount(Math.min(needed, totalLinks))
  }, [totalLinks])

  useEffect(() => {
    calculateIconOnlyCount()

    const resizeObserver = new ResizeObserver(() => {
      calculateIconOnlyCount()
    })

    if (barRef.current) resizeObserver.observe(barRef.current)
    if (rightRef.current) resizeObserver.observe(rightRef.current)

    window.addEventListener('resize', calculateIconOnlyCount)

    return () => {
      resizeObserver.disconnect()
      window.removeEventListener('resize', calculateIconOnlyCount)
    }
  }, [calculateIconOnlyCount])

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
              alt='SmartRealm Logo'
              className='size-7.5 shrink-0 rounded-lg shadow-xs sm:size-8'
            />
            {!hideLogoText && (
              <span className='text-foreground hidden text-[16px] font-semibold tracking-tight whitespace-nowrap md:inline'>
                SmartRealm
              </span>
            )}
          </Link>

          {/* Desktop Navigation - Base links + Admin links */}
          <nav
            ref={navRef}
            data-glass-nav
            className='hidden items-center gap-1 md:flex'
          >
            {allNavLinks.map(({ title, to, icon: Icon }, index) => {
              const showIconOnly = index >= totalLinks - iconOnlyCount

              return (
                <Link
                  key={to}
                  to={to}
                  data-nav-item
                  aria-label={title}
                  title={title}
                  className={`text-muted-foreground hover:bg-muted/80 hover:text-foreground inline-flex h-8.5 items-center gap-1.5 rounded-lg border border-transparent text-[13px] font-medium whitespace-nowrap transition-colors ${
                    showIconOnly
                      ? 'w-8.5 justify-center px-0'
                      : 'justify-start px-2.5'
                  }`}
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
                  {!showIconOnly && <span>{title}</span>}
                </Link>
              )
            })}
          </nav>

          {/* Mobile Base Navigation - Only show on mobile */}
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

          {/* Mobile Navigation Dropdown - Only show on mobile for admin */}
          {isAdmin && (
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
                  <span className='sr-only'>打开菜单</span>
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
