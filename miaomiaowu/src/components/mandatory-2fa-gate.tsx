import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  CheckCircle2,
  Copy,
  Download,
  KeyRound,
  LogOut,
  ShieldCheck,
  Smartphone,
} from 'lucide-react'
import { QRCodeSVG } from 'qrcode.react'
import { toast } from 'sonner'
import { api, signOut } from '@/lib/api'
import { handleServerError } from '@/lib/handle-server-error'
import { passkeySupported, registerPasskey } from '@/lib/passkey'
import type { ProfileResponse } from '@/lib/profile'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  InputOTP,
  InputOTPGroup,
  InputOTPSlot,
} from '@/components/ui/input-otp'
import { Label } from '@/components/ui/label'

interface Mandatory2FAGateProps {
  profile: ProfileResponse
}

export function Mandatory2FAGate({ profile }: Mandatory2FAGateProps) {
  const queryClient = useQueryClient()
  const supportsPasskey = passkeySupported()

  const [mode, setMode] = useState<'totp' | 'passkey'>('totp')
  const [step, setStep] = useState<'password' | 'bind' | 'recovery'>('password')
  const [password, setPassword] = useState('')
  const [totpUrl, setTotpUrl] = useState('')
  const [totpSecret, setTotpSecret] = useState('')
  const [verifyCode, setVerifyCode] = useState('')
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([])
  const [passkeyName, setPasskeyName] = useState('')

  const unlockDashboard = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['profile'] }),
      queryClient.invalidateQueries({ queryKey: ['2fa-status'] }),
      queryClient.invalidateQueries({ queryKey: ['passkeys'] }),
    ])
  }

  const setupMutation = useMutation({
    mutationFn: async (pwd: string) => {
      const res = await api.post('/api/user/2fa/setup', { password: pwd })
      return res.data as { secret: string; url: string }
    },
    onSuccess: (data) => {
      setTotpSecret(data.secret)
      setTotpUrl(data.url)
      setStep('bind')
    },
    onError: (error) => {
      handleServerError(error)
      toast.error('当前密码不正确，请重试')
    },
  })

  const verifyMutation = useMutation({
    mutationFn: async (code: string) => {
      const res = await api.post('/api/user/2fa/verify-setup', { code })
      return res.data as { recovery_codes: string[] }
    },
    onSuccess: (data) => {
      setRecoveryCodes(data.recovery_codes ?? [])
      setStep('recovery')
      toast.success('双因素认证绑定成功，请保存恢复码')
    },
    onError: (error) => {
      handleServerError(error)
      toast.error('6 位验证码无效，请核对后重试')
      setVerifyCode('')
    },
  })

  const passkeyMutation = useMutation({
    mutationFn: async () =>
      registerPasskey(passkeyName.trim() || `${profile.username} 的设备`),
    onSuccess: async () => {
      toast.success('Passkey 绑定成功，正在进入控制台')
      await unlockDashboard()
    },
    onError: (error) => {
      if (error instanceof Error && error.name === 'NotAllowedError') return
      handleServerError(error)
      toast.error('Passkey 绑定失败，请改用验证器 App 或重试')
    },
  })

  const handleLogout = async () => {
    try {
      await signOut()
    } catch {
      toast.error('退出失败，请检查网络后重试')
      return
    }
    queryClient.clear()
    if (typeof window !== 'undefined') {
      window.location.href = '/login'
    }
  }

  const copyText = async (text: string, msg: string) => {
    try {
      await navigator.clipboard.writeText(text)
      toast.success(msg)
    } catch {
      toast.error('复制失败，请手动选中复制')
    }
  }

  const downloadRecoveryCodes = () => {
    const blob = new Blob(
      [
        `SmartRealm 2FA Recovery Codes (${profile.username})\n` +
          `Generated: ${new Date().toISOString()}\n\n` +
          recoveryCodes.join('\n') +
          '\n',
      ],
      { type: 'text/plain;charset=utf-8' }
    )
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `SmartRealm-${profile.username}-recovery-codes.txt`
    a.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div className='relative flex min-h-svh items-center justify-center bg-gradient-to-b from-slate-50 via-white to-slate-100/80 px-4 py-10 dark:from-slate-950 dark:via-slate-950 dark:to-slate-900'>
      <div className='w-full max-w-lg rounded-2xl border border-slate-200/80 bg-white/95 p-6 shadow-xl shadow-slate-200/50 backdrop-blur sm:p-8 dark:border-slate-800 dark:bg-slate-900/95 dark:shadow-none'>
        {/* Header */}
        <div className='flex items-start justify-between gap-4'>
          <div className='flex items-center gap-3'>
            <div className='flex size-11 shrink-0 items-center justify-center rounded-xl bg-blue-600/10 text-blue-600 dark:bg-blue-500/15 dark:text-blue-400'>
              <ShieldCheck className='size-6' />
            </div>
            <div>
              <h1 className='text-lg font-semibold tracking-tight text-slate-900 dark:text-slate-100'>
                请先绑定双因素认证 (2FA)
              </h1>
              <div className='mt-0.5 flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400'>
                <span>当前账号：{profile.nickname || profile.username}</span>
                <span className='rounded-full bg-slate-100 px-2 py-0.5 font-medium text-slate-700 dark:bg-slate-800 dark:text-slate-300'>
                  {profile.is_admin ? '管理员' : '普通用户'}
                </span>
              </div>
            </div>
          </div>

          <Button
            variant='ghost'
            size='sm'
            className='h-8 shrink-0 gap-1.5 text-xs text-slate-500 hover:text-slate-900'
            onClick={handleLogout}
          >
            <LogOut className='size-3.5' />
            退出
          </Button>
        </div>

        {/* Security Notice */}
        <div className='mt-5 rounded-xl border border-blue-100 bg-blue-50/70 px-3.5 py-2.5 text-xs leading-relaxed text-blue-900/90 dark:border-blue-900/50 dark:bg-blue-950/40 dark:text-blue-200'>
          系统已对<strong>管理员账号强制开启 2FA</strong>
          ，防止管理权限撞库或密码泄露（普通用户默认不强制）。
          <strong>现有客户端订阅拉取不受任何影响</strong>
          ，绑定完成后即可立即进入控制台。
        </div>

        {/* Method Tabs (hide when viewing recovery codes) */}
        {step !== 'recovery' && (
          <div className='mt-5 grid grid-cols-2 gap-2 rounded-xl bg-slate-100/90 p-1 dark:bg-slate-800/80'>
            <button
              type='button'
              onClick={() => setMode('totp')}
              className={`flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium transition-all ${
                mode === 'totp'
                  ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-900 dark:text-slate-100'
                  : 'text-slate-500 hover:text-slate-800 dark:text-slate-400'
              }`}
            >
              <Smartphone className='size-3.5' />
              验证器 App（推荐）
            </button>
            <button
              type='button'
              disabled={!supportsPasskey}
              onClick={() => setMode('passkey')}
              className={`flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium transition-all disabled:cursor-not-allowed disabled:opacity-50 ${
                mode === 'passkey'
                  ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-900 dark:text-slate-100'
                  : 'text-slate-500 hover:text-slate-800 dark:text-slate-400'
              }`}
            >
              <KeyRound className='size-3.5' />
              Passkey 通行密钥
            </button>
          </div>
        )}

        {/* TOTP Flow */}
        {mode === 'totp' && (
          <div className='mt-5'>
            {step === 'password' && (
              <div className='space-y-4'>
                <div className='space-y-1.5'>
                  <Label htmlFor='gate-2fa-pwd' className='text-xs font-medium'>
                    第 1 步 · 验证当前登录密码
                  </Label>
                  <Input
                    id='gate-2fa-pwd'
                    type='password'
                    placeholder='请输入当前账号密码以生成专属二维码'
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && password && !setupMutation.isPending) {
                        setupMutation.mutate(password)
                      }
                    }}
                    autoFocus
                  />
                </div>
                <Button
                  className='w-full'
                  disabled={!password || setupMutation.isPending}
                  onClick={() => setupMutation.mutate(password)}
                >
                  {setupMutation.isPending ? '正在生成二维码...' : '下一步 · 生成绑定二维码'}
                </Button>
                <p className='text-center text-[11px] text-slate-500'>
                  支持 Apple 密码、Google Authenticator、Microsoft Authenticator、1Password 等标准 TOTP 应用
                </p>
              </div>
            )}

            {step === 'bind' && (
              <div className='space-y-4'>
                <div className='flex flex-col items-center gap-3 rounded-xl border border-slate-200/80 bg-slate-50/70 p-4 dark:border-slate-800 dark:bg-slate-950/60'>
                  <div className='rounded-xl bg-white p-3 shadow-xs'>
                    <QRCodeSVG value={totpUrl} size={184} />
                  </div>
                  <div className='w-full space-y-1'>
                    <div className='flex items-center justify-between text-[11px] text-slate-500'>
                      <span>无法扫码？手动输入密钥</span>
                      <button
                        type='button'
                        className='inline-flex items-center gap-1 font-medium text-blue-600 hover:underline'
                        onClick={() => copyText(totpSecret, '密钥已复制')}
                      >
                        <Copy className='size-3' />
                        复制密钥
                      </button>
                    </div>
                    <div className='rounded-lg border bg-white px-2.5 py-1.5 text-center font-mono text-xs break-all select-all dark:bg-slate-900'>
                      {totpSecret}
                    </div>
                  </div>
                </div>

                <div className='space-y-2.5'>
                  <Label className='block text-center text-xs font-medium'>
                    第 2 步 · 输入验证器显示的 6 位动态验证码
                  </Label>
                  <div className='flex justify-center'>
                    <InputOTP
                      maxLength={6}
                      value={verifyCode}
                      onChange={setVerifyCode}
                      onComplete={(code) => verifyMutation.mutate(code)}
                      autoFocus
                    >
                      <InputOTPGroup>
                        <InputOTPSlot index={0} />
                        <InputOTPSlot index={1} />
                        <InputOTPSlot index={2} />
                      </InputOTPGroup>
                      <InputOTPGroup>
                        <InputOTPSlot index={3} />
                        <InputOTPSlot index={4} />
                        <InputOTPSlot index={5} />
                      </InputOTPGroup>
                    </InputOTP>
                  </div>
                </div>

                <Button
                  className='w-full'
                  disabled={verifyCode.length !== 6 || verifyMutation.isPending}
                  onClick={() => verifyMutation.mutate(verifyCode)}
                >
                  {verifyMutation.isPending ? '正在验证...' : '验证并完成绑定'}
                </Button>
              </div>
            )}

            {step === 'recovery' && (
              <div className='space-y-4'>
                <div className='flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50/80 px-3.5 py-2.5 text-xs text-emerald-900 dark:border-emerald-900/50 dark:bg-emerald-950/40 dark:text-emerald-200'>
                  <CheckCircle2 className='size-4 shrink-0 text-emerald-600' />
                  <span>
                    双因素认证已生效！请务必保存下方 8 个一次性恢复码，用于更换手机或丢失验证器时应急登录。
                  </span>
                </div>

                <div className='grid grid-cols-2 gap-2 rounded-xl border border-slate-200 bg-slate-50/80 p-3.5 dark:border-slate-800 dark:bg-slate-950/60'>
                  {recoveryCodes.map((code) => (
                    <div
                      key={code}
                      className='rounded-md bg-white px-2 py-1 text-center font-mono text-xs font-medium tracking-wider text-slate-800 shadow-2xs dark:bg-slate-900 dark:text-slate-200'
                    >
                      {code}
                    </div>
                  ))}
                </div>

                <div className='grid grid-cols-2 gap-2'>
                  <Button
                    variant='outline'
                    onClick={() =>
                      copyText(recoveryCodes.join('\n'), '恢复码已复制')
                    }
                  >
                    <Copy className='mr-1.5 size-3.5' />
                    复制恢复码
                  </Button>
                  <Button variant='outline' onClick={downloadRecoveryCodes}>
                    <Download className='mr-1.5 size-3.5' />
                    下载备份文件
                  </Button>
                </div>

                <Button className='w-full' onClick={unlockDashboard}>
                  我已安全保存恢复码，进入控制台
                </Button>
              </div>
            )}
          </div>
        )}

        {/* Passkey Flow */}
        {mode === 'passkey' && step !== 'recovery' && (
          <div className='mt-5 space-y-4'>
            <p className='text-xs leading-relaxed text-slate-600 dark:text-slate-400'>
              使用本机的 Face ID、Touch ID、Windows Hello 或 iCloud 钥匙串直接注册一把通行密钥，后续无需输入密码和验证码即可秒登。
            </p>
            <div className='space-y-1.5'>
              <Label htmlFor='gate-passkey-name' className='text-xs font-medium'>
                设备备注名称（可选）
              </Label>
              <Input
                id='gate-passkey-name'
                placeholder='例如：我的 MacBook / iPhone'
                value={passkeyName}
                onChange={(e) => setPasskeyName(e.target.value)}
              />
            </div>
            <Button
              className='w-full'
              disabled={passkeyMutation.isPending}
              onClick={() => passkeyMutation.mutate()}
            >
              <KeyRound className='mr-2 size-4' />
              {passkeyMutation.isPending
                ? '请在系统弹窗中确认...'
                : '立即绑定 Passkey 并进入控制台'}
            </Button>
            <p className='text-center text-[11px] text-slate-500'>
              建议进入控制台后，在「个人设置」中额外绑定验证器 App 作为换域/换机兜底
            </p>
          </div>
        )}
      </div>
    </div>
  )
}
