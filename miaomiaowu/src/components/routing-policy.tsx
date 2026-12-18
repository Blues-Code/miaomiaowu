import { Link } from '@tanstack/react-router'
import { Route } from 'lucide-react'
import { Button } from '@/components/ui/button'

export function RoutingPolicy(_props: {
  username?: string
  admin?: boolean
}) {
  return (
    <Button variant='outline' asChild>
      <Link to='/routing'>
        <Route />
        路由策略
      </Link>
    </Button>
  )
}
