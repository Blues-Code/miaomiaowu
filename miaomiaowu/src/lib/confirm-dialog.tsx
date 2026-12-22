import { useEffect, useState } from 'react'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'

export interface ConfirmDialogOptions {
  title: string
  description?: string
  confirmText?: string
  cancelText?: string
  destructive?: boolean
}

type PendingConfirm = {
  options: ConfirmDialogOptions
  resolve: (ok: boolean) => void
}

let dispatchConfirm: ((pending: PendingConfirm) => void) | null = null

export function confirmDialog(options: ConfirmDialogOptions): Promise<boolean> {
  return new Promise((resolve) => {
    if (!dispatchConfirm) {
      resolve(false)
      return
    }
    dispatchConfirm({ options, resolve })
  })
}

export function GlobalConfirmDialog() {
  const [pending, setPending] = useState<PendingConfirm | null>(null)

  useEffect(() => {
    dispatchConfirm = (next) => {
      setPending((prev) => {
        if (prev) prev.resolve(false)
        return next
      })
    }
    return () => {
      dispatchConfirm = null
    }
  }, [])

  function settle(ok: boolean) {
    if (!pending) return
    const current = pending
    setPending(null)
    current.resolve(ok)
  }

  return (
    <AlertDialog
      open={Boolean(pending)}
      onOpenChange={(open) => {
        if (!open) settle(false)
      }}
    >
      <AlertDialogContent className='sm:max-w-md'>
        <AlertDialogHeader>
          <AlertDialogTitle>{pending?.options.title}</AlertDialogTitle>
          {pending?.options.description && (
            <AlertDialogDescription className='whitespace-pre-line'>
              {pending.options.description}
            </AlertDialogDescription>
          )}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={() => settle(false)}>
            {pending?.options.cancelText || '取消'}
          </AlertDialogCancel>
          <AlertDialogAction
            className={
              pending?.options.destructive !== false
                ? 'bg-destructive text-destructive-foreground hover:bg-destructive/90'
                : undefined
            }
            onClick={() => settle(true)}
          >
            {pending?.options.confirmText || '确认'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
