import { createFileRoute, redirect, Outlet } from '@tanstack/react-router'
import { useAuthStore } from '@/stores/auth-store'

export const Route = createFileRoute('/subscribe-files')({
  beforeLoad: async () => {
    if (!useAuthStore.getState().auth.signedIn) {
      throw redirect({ to: '/' })
    }
  },
  component: SubscribeFilesLayout,
})

function SubscribeFilesLayout() {
  return (
    <div className='min-h-svh bg-background'>
      <Outlet />
    </div>
  )
}
