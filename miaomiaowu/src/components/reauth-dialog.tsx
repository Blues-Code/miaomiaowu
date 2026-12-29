import { useEffect, useState, type FormEvent } from 'react'
import { AxiosError } from 'axios'
import { api } from '@/lib/api'
import { registerReauthPrompt } from '@/lib/reauth-prompt'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

type Resolve = (ticket: string | null) => void

export function GlobalReauthDialog() {
  const [pending, setPending] = useState<{ resolve: Resolve } | null>(null)
  const [proof, setProof] = useState('')
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    registerReauthPrompt((resolve) => {
      setProof('')
      setError('')
      setPending((prev) => {
        prev?.resolve(null)
        return { resolve }
      })
    })
    return () => registerReauthPrompt(null)
  }, [])

  const settle = (ticket: string | null) => {
    pending?.resolve(ticket)
    setPending(null)
    setProof('')
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    event.stopPropagation()
    setSubmitting(true)
    setError('')
    try {
      const { data } = await api.post<{ ticket: string }>('/api/user/reauth', { proof })
      settle(data.ticket)
    } catch (e) {
      const message = e instanceof AxiosError ? e.response?.data?.error : ''
      setError(message || '确认失败，请重试')
      setProof('')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={Boolean(pending)} onOpenChange={(open) => !open && settle(null)}>
      <DialogContent className='sm:max-w-sm'>
        <form onSubmit={submit} className='space-y-4'>
          <DialogHeader>
            <DialogTitle>确认是你本人</DialogTitle>
            <DialogDescription>这项操作比较敏感，请再验证一次身份。</DialogDescription>
          </DialogHeader>
          <div className='space-y-2'>
            <Label htmlFor='reauth-proof'>登录密码，或验证器的 6 位验证码</Label>
            <Input
              id='reauth-proof'
              type='password'
              autoComplete='current-password'
              autoFocus
              value={proof}
              aria-invalid={Boolean(error)}
              aria-describedby={error ? 'reauth-error' : undefined}
              onChange={(e) => setProof(e.target.value)}
            />
            {error && (
              <p id='reauth-error' role='alert' className='text-sm text-destructive'>
                {error}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button type='button' variant='outline' onClick={() => settle(null)}>
              取消
            </Button>
            <Button type='submit' disabled={!proof || submitting}>
              {submitting ? '验证中…' : '确认'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
