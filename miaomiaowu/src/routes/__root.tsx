import { useEffect, useState } from 'react'
import { type QueryClient, useQuery } from '@tanstack/react-query'
import {
  createRootRouteWithContext,
  Outlet,
  useRouterState,
} from '@tanstack/react-router'
import { ReactQueryDevtools } from '@tanstack/react-query-devtools'
import { TanStackRouterDevtools } from '@tanstack/react-router-devtools'
import { useAuthStore } from '@/stores/auth-store'
import { profileQueryFn } from '@/lib/profile'
import { Toaster } from '@/components/ui/sonner'
import { GlobalConfirmDialog } from '@/lib/confirm-dialog'
import { AnimeStarfield } from '@/components/anime-starfield'
import { DebugFloatingViewer } from '@/components/debug-floating-viewer'
import { Mandatory2FAGate } from '@/components/mandatory-2fa-gate'
import { GlobalReauthDialog } from '@/components/reauth-dialog'
import { NavigationProgress } from '@/components/navigation-progress'
import { Topbar } from '@/components/layout/topbar'
import { CommandPalette } from '@/components/command-palette'

function RootComponent() {
  const [isMobile, setIsMobile] = useState(false)
  const { auth } = useAuthStore()
  const pathname = useRouterState({ select: (s) => s.location.pathname })

  // Topbar 挂在根组件里、只渲染一次:页面间导航时它不再卸载重建 —— 既省掉每次
  // 重新测量溢出/重新拉 profile,也让液态玻璃的「流动滑块」能真正滑动而不是跳变
  // (滑块靠对同一个持久 DOM 容器做布局动画,topbar 每页重建就没有「上一个位置」可动)。
  const isAuthedAppRoute =
    auth.signedIn && pathname !== '/login' && pathname !== '/404'

  const { data: profile, isFetched: profileFetched } = useQuery({
    queryKey: ['profile'],
    queryFn: profileQueryFn,
    enabled: isAuthedAppRoute,
    staleTime: 60 * 1000,
    retry: false,
    // 失败后每 10 秒再试,后端恢复时页面能自己恢复
    refetchInterval: (query) => (query.state.status === 'error' ? 10_000 : false),
  })

  const isRemoteFullScreen = pathname === '/remote' || pathname.startsWith('/remote/')
  const mustSetup2FA = Boolean(isAuthedAppRoute && profile?.require_2fa_setup)
  // 只等第一次结果。失败后再按「加载中」处理会卸载页面,页面重新挂载又触发请求,后端不可用时就成了无间隔的死循环。
  const waitingSecurityGate = isAuthedAppRoute && !profileFetched && !profile
  const showTopbar = isAuthedAppRoute && !mustSetup2FA && !waitingSecurityGate && !isRemoteFullScreen

  useEffect(() => {
    const checkMobile = () => {
      setIsMobile(window.innerWidth < 768)
    }

    checkMobile()
    window.addEventListener('resize', checkMobile)

    return () => window.removeEventListener('resize', checkMobile)
  }, [])

  return (
    <>
      <NavigationProgress />
      {auth.signedIn && !mustSetup2FA && !isRemoteFullScreen && <AnimeStarfield />}
      {showTopbar && <Topbar />}
      {isAuthedAppRoute && !mustSetup2FA && !waitingSecurityGate && !isRemoteFullScreen && <CommandPalette />}
      {mustSetup2FA && profile ? (
        <Mandatory2FAGate profile={profile} />
      ) : waitingSecurityGate ? (
        <div className='flex min-h-svh items-center justify-center text-sm text-muted-foreground'>
          正在验证账号安全状态...
        </div>
      ) : (
        <Outlet />
      )}
      {!mustSetup2FA && !isRemoteFullScreen && <DebugFloatingViewer />}
      <Toaster
        duration={5000}
        visibleToasts={5}
        position={isMobile ? 'top-center' : 'bottom-right'}
      />
      <GlobalConfirmDialog />
      <GlobalReauthDialog />
      {import.meta.env.MODE === 'development' && (
        <>
          <ReactQueryDevtools buttonPosition='bottom-left' />
          <TanStackRouterDevtools position='bottom-right' />
        </>
      )}
    </>
  )
}

export const Route = createRootRouteWithContext<{
  queryClient: QueryClient
}>()({
  component: RootComponent,
  notFoundComponent: () => (
    <div className='flex min-h-svh flex-col items-center justify-center gap-4 px-4 text-center'>
      <h1 className='text-3xl font-semibold tracking-tight'>页面不存在</h1>
      <p className='text-muted-foreground'>请检查链接或返回首页。</p>
    </div>
  ),
  errorComponent: ({ error }) => (
    <div className='flex min-h-svh flex-col items-center justify-center gap-4 px-4 text-center'>
      <h1 className='text-3xl font-semibold tracking-tight'>发生错误</h1>
      <p className='text-muted-foreground'>
        {error instanceof Error && error.message ? error.message : '请稍后重试。'}
      </p>
    </div>
  ),
})
