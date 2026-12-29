import { Outlet, createFileRoute, redirect } from '@tanstack/react-router'
import { useAuthStore } from '@/stores/auth-store'

// @ts-ignore - simple route definition retained
export const Route = createFileRoute('/subscription')({
  beforeLoad: () => {
    if (!useAuthStore.getState().auth.signedIn) {
      throw redirect({ to: '/' })
    }
  },
  component: SubscriptionShell,
})

function SubscriptionShell() {
  return <Outlet />
}
