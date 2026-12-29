import { KeyRound } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { type FilesPage } from '@/components/subscribe-files/use-files-page'

/** 验证或设置密保密码 */
export function VaultDialog({ page }: { page: FilesPage }) {
  const {
    vaultDialogOpen,
    setVaultDialogOpen,
    setVaultError,
    vaultDialogMode,
    vaultTargetSub,
    handleVaultSubmit,
    vaultForm,
    setVaultForm,
    setVaultDialogMode,
    vaultError,
    revealExternalSubMutation,
    updateVaultPasswordMutation,
  } = page
  return (
    <Dialog
      open={vaultDialogOpen}
      onOpenChange={(open) => {
        setVaultDialogOpen(open)
        if (!open) setVaultError(null)
      }}
    >
      <DialogContent className='sm:max-w-md'>
        <DialogHeader>
          <DialogTitle className='flex items-center gap-2'>
            <KeyRound className='text-primary h-4 w-4' />
            <span>
              {vaultDialogMode === 'reveal'
                ? `验证密保密码 · ${vaultTargetSub?.name || ''}`
                : vaultDialogMode === 'setup'
                  ? '设置管理员密保密码'
                  : '修改 / 重置管理员密保密码'}
            </span>
          </DialogTitle>
          <DialogDescription>
            {vaultDialogMode === 'reveal'
              ? '外部订阅链接已在服务端接口脱敏，输入管理员密保密码后可临时查看（60 秒后自动重新隐藏）。'
              : vaultDialogMode === 'setup'
                ? '首次查看脱敏订阅链接前，请先设置独立的管理员密保密码（需验证当前管理员登录密码）。'
                : '输入原密保密码即可修改；若忘记原密保密码，也可输入管理员登录密码直接重置。'}
          </DialogDescription>
        </DialogHeader>

        <form
          className='space-y-4 py-1'
          onSubmit={(e) => {
            e.preventDefault()
            handleVaultSubmit()
          }}
        >
          {vaultDialogMode === 'reveal' ? (
            <div className='space-y-2'>
              <Label htmlFor='vault-verify-pwd'>密保密码</Label>
              <Input
                id='vault-verify-pwd'
                type='password'
                autoFocus
                autoComplete='off'
                value={vaultForm.vaultPassword}
                onChange={(e) =>
                  setVaultForm((prev) => ({
                    ...prev,
                    vaultPassword: e.target.value,
                  }))
                }
                placeholder='输入管理员密保密码'
              />
              <div className='flex justify-end'>
                <button
                  type='button'
                  className='text-primary text-xs hover:underline'
                  onClick={() => {
                    setVaultError(null)
                    setVaultDialogMode('change')
                  }}
                >
                  修改或重置密保密码
                </button>
              </div>
            </div>
          ) : (
            <>
              {vaultDialogMode === 'change' && (
                <div className='space-y-2'>
                  <Label htmlFor='vault-current-pwd'>
                    原密保密码（记得时填此项）
                  </Label>
                  <Input
                    id='vault-current-pwd'
                    type='password'
                    autoComplete='off'
                    value={vaultForm.currentVaultPassword}
                    onChange={(e) =>
                      setVaultForm((prev) => ({
                        ...prev,
                        currentVaultPassword: e.target.value,
                      }))
                    }
                    placeholder='输入原密保密码'
                  />
                </div>
              )}
              <div className='space-y-2'>
                <Label htmlFor='vault-login-pwd'>
                  {vaultDialogMode === 'setup'
                    ? '当前管理员登录密码 *'
                    : '管理员登录密码（忘记原密保时填此项重置）'}
                </Label>
                <Input
                  id='vault-login-pwd'
                  type='password'
                  autoComplete='current-password'
                  value={vaultForm.loginPassword}
                  onChange={(e) =>
                    setVaultForm((prev) => ({
                      ...prev,
                      loginPassword: e.target.value,
                    }))
                  }
                  placeholder='输入管理员账号登录密码'
                />
              </div>
              <div className='space-y-2'>
                <Label htmlFor='vault-new-pwd'>新密保密码（至少 6 位）*</Label>
                <Input
                  id='vault-new-pwd'
                  type='password'
                  autoComplete='new-password'
                  value={vaultForm.newVaultPassword}
                  onChange={(e) =>
                    setVaultForm((prev) => ({
                      ...prev,
                      newVaultPassword: e.target.value,
                    }))
                  }
                  placeholder='设置独立密保密码'
                />
              </div>
              <div className='space-y-2'>
                <Label htmlFor='vault-confirm-pwd'>确认新密保密码 *</Label>
                <Input
                  id='vault-confirm-pwd'
                  type='password'
                  autoComplete='new-password'
                  value={vaultForm.confirmVaultPassword}
                  onChange={(e) =>
                    setVaultForm((prev) => ({
                      ...prev,
                      confirmVaultPassword: e.target.value,
                    }))
                  }
                  placeholder='再次输入新密保密码'
                />
              </div>
            </>
          )}

          {vaultError && (
            <div className='border-destructive/40 bg-destructive/10 text-destructive rounded-md border px-3 py-2 text-xs'>
              {vaultError}
            </div>
          )}

          <DialogFooter>
            {vaultDialogMode === 'change' && vaultTargetSub && (
              <Button
                type='button'
                variant='ghost'
                onClick={() => {
                  setVaultError(null)
                  setVaultDialogMode('reveal')
                }}
              >
                返回验证
              </Button>
            )}
            <Button
              type='button'
              variant='outline'
              onClick={() => setVaultDialogOpen(false)}
            >
              取消
            </Button>
            <Button
              type='submit'
              disabled={
                revealExternalSubMutation.isPending ||
                updateVaultPasswordMutation.isPending
              }
            >
              {vaultDialogMode === 'reveal'
                ? revealExternalSubMutation.isPending
                  ? '验证中...'
                  : '验证并查看'
                : updateVaultPasswordMutation.isPending
                  ? '保存中...'
                  : '保存密保密码'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
