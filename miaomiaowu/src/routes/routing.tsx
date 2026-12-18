// @ts-nocheck
import { useQuery } from '@tanstack/react-query'
import { createFileRoute, redirect } from '@tanstack/react-router'
import { profileQueryFn } from '@/lib/profile'
import { useAuthStore } from '@/stores/auth-store'
import { RoutingWorkbench } from '@/components/routing-workbench'

export const Route = createFileRoute('/routing')({
  beforeLoad: () => {
    const token = useAuthStore.getState().auth.accessToken
    if (!token) {
      throw redirect({ to: '/login' })
    }
  },
  component: RoutingPage,
})

function RoutingPage() {
  const { auth } = useAuthStore()
  const { data: profile } = useQuery({
    queryKey: ['profile'],
    queryFn: profileQueryFn,
    enabled: Boolean(auth.accessToken),
    staleTime: 5 * 60 * 1000,
  })

  if (!profile) {
    return (
      <main className='mx-auto max-w-[1380px] px-6 pt-24 text-sm text-muted-foreground'>
        正在加载用户信息…
      </main>
    )
  }

  return (
    <main>
      <RoutingWorkbench
        key={profile.username}
        username={profile.username}
        admin={Boolean(profile.is_admin)}
      />
    </main>
  )
}
