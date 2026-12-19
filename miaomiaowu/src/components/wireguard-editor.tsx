import { useState, useRef } from 'react'
import { Shield } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogTrigger,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog'

function address(value: string, prefixRequired: boolean) {
  const [ip, mask, extra] = value.split('/')
  const v6 = ip.includes(':')
  if (
    extra !== undefined ||
    (mask === undefined
      ? prefixRequired
      : !/^\d+$/.test(mask) || Number(mask) > (v6 ? 128 : 32))
  )
    return false
  if (!v6)
    return (
      ip.split('.').length === 4 &&
      ip
        .split('.')
        .every((x) => /^(0|[1-9]\d{0,2})$/.test(x) && Number(x) < 256)
    )
  if (!/^[a-f\d:.]+$/i.test(ip)) return false
  try {
    return !!new URL('http://[' + ip + ']/').hostname
  } catch {
    return false
  }
}
const port = (v: string) => /^\d+$/.test(v) && Number(v) <= 65535
const hostname = (v: string) =>
  v.length <= 253 &&
  v.split('.').every((x) => /^[\da-z]([\da-z-]{0,61}[\da-z])?$/i.test(x))
const key = (v: string) =>
  /^[A-Za-z0-9+/]{43}=$/.test(v) && btoa(atob(v)) === v && !/^A{43}=$/.test(v)
export function inspectTunnel(text: string) {
  const peers = new Set<string>()
  const notes = new Set<string>()
  const errors: string[] = []
  let section = '',
    fields = new Set<string>(),
    n = 0
  const finish = () => {
    if (section === 'Interface' && !fields.has('PrivateKey'))
      errors.push('Interface 缺少 PrivateKey')
    if (section === 'Peer' && !fields.has('PublicKey'))
      errors.push('Peer ' + n + ' 缺少 PublicKey')
  }
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    const raw = line.split('#')[0].trim()
    if (!raw) continue
    const err = (reason: string) =>
      errors.push('第 ' + (i + 1) + ' 行：' + reason)
    if (raw === '[Interface]' || raw === '[Peer]') {
      finish()
      if ((raw === '[Interface]') === !!section)
        err('需要一个 Interface，随后添加 Peer')
      section = raw.slice(1, -1)
      fields = new Set()
      if (section === 'Peer') n++
      continue
    }
    const pos = raw.indexOf('=')
    if (!section || pos < 1) {
      err('检查分区或等号')
      continue
    }
    const k = raw.slice(0, pos).trim(),
      v = raw.slice(pos + 1).trim()
    if (
      !(
        section === 'Interface'
          ? [
              'PrivateKey',
              'ListenPort',
              'FwMark',
              'Address',
              'DNS',
              'MTU',
              'Table',
              'SaveConfig',
              'PreUp',
              'PostUp',
              'PreDown',
              'PostDown',
            ]
          : [
              'PublicKey',
              'PresharedKey',
              'Endpoint',
              'AllowedIPs',
              'PersistentKeepalive',
            ]
      ).includes(k)
    ) {
      err('不支持的字段')
      continue
    }
    if (
      fields.has(k) &&
      ![
        'Address',
        'DNS',
        'AllowedIPs',
        'PreUp',
        'PostUp',
        'PreDown',
        'PostDown',
      ].includes(k)
    )
      err('字段重复')
    fields.add(k)
    const parts = v.split(',').map((x) => x.trim())
    if (!v) {
      err('字段为空')
      continue
    }
    switch (k) {
      case 'PrivateKey':
      case 'PresharedKey':
      case 'PublicKey':
        if (!key(v)) err('需要 32 字节的 Base64 密钥')
        if (k === 'PublicKey') {
          if (peers.has(v)) err('Peer 公钥重复')
          peers.add(v)
        }
        break
      case 'Address':
      case 'AllowedIPs':
        if (!parts.every((x) => address(x, k === 'AllowedIPs')))
          err('检查 IPv4 / IPv6 地址和前缀长度')
        if (k === 'AllowedIPs' && parts.some((x) => /\/0+$/.test(x)))
          notes.add('含默认路由，启用后可能改变公网出口。')
        break
      case 'Endpoint': {
        const m = /^(?:\[([a-f\d:.]+)\]|([^:]+)):(\d+)$/i.exec(v)
        if (
          !m ||
          !port(m[3]) ||
          !Number(m[3]) ||
          !(m[1] ? address(m[1], false) : hostname(m[2]))
        )
          err('需要主机名或 IP 和端口')
        break
      }
      case 'DNS':
        if (
          !parts.every(
            (x) => hostname(x) || (!x.includes('/') && address(x, false))
          )
        )
          err('检查 DNS 地址或搜索域')
        break
      case 'ListenPort':
        if (!port(v)) err('端口范围 0–65535')
        break
      case 'PersistentKeepalive':
        if (v !== 'off' && !port(v)) err('保活间隔范围 0–65535 秒')
        break
      case 'MTU':
        if (!port(v) || Number(v) < 68) err('检查 MTU')
        break
      case 'Table':
        if (!/^[\w.-]+$/.test(v)) err('检查路由表名称')
        break
      case 'FwMark':
        if (
          v !== 'off' &&
          (!/^(0x[\da-f]+|\d+)$/i.test(v) || Number(v) > 4294967295)
        )
          err('检查标记值')
        break
      case 'SaveConfig':
        if (!['true', 'false'].includes(v)) err('使用 true 或 false')
        break
      default:
        notes.add('含系统命令，编辑器不会执行；导出后启用前请审查命令。')
    }
  }
  finish()
  if (!n) errors.push('至少需要一个 Peer')
  return { errors, notes: [...notes], n }
}
export function WireGuardEditor() {
  const [text, set] = useState('')
  const [error, fail] = useState('')
  const file = useRef<HTMLInputElement>(null)
  const result = inspectTunnel(text)
  const epoch = useRef(0)
  function download() {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }))
    const a = document.createElement('a')
    a.href = url
    a.download = 'wg0.conf'
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) {
          epoch.current++
          set('')
          fail('')
        }
      }}
    >
      <DialogTrigger asChild>
        <Button size='sm' variant='outline'>
          <Shield size={14} />
          WireGuard 配置
        </Button>
      </DialogTrigger>
      <DialogContent className='max-h-[90dvh] overflow-auto sm:max-w-[720px]'>
        <DialogTitle>WireGuard · 本地编辑</DialogTitle>
        <DialogDescription>
          导入或粘贴 .conf，支持多个
          Peer。配置仅在当前页面处理，关闭即清空。不会启动隧道或写入订阅。
        </DialogDescription>
        <div className='flex items-center justify-between gap-3'>
          <input
            hidden
            ref={file}
            aria-label='WireGuard 文件'
            type='file'
            accept='.conf'
            onChange={async (e) => {
              const f = e.target.files?.[0]
              e.target.value = ''
              if (!f) return
              const ticket = ++epoch.current
              if (f.size > 262144) {
                fail('文件超过 256 KiB')
                return
              }
              try {
                const value = await f.text()
                if (ticket === epoch.current) {
                  set(value)
                  fail('')
                }
              } catch {
                fail('读取失败')
              }
            }}
          />
          <Button
            variant='outline'
            size='sm'
            onClick={() => file.current?.click()}
          >
            导入 .conf
          </Button>
          <span className='text-muted-foreground text-sm'>
            {result.n} 个 Peer
          </span>
        </div>
        <textarea
          className='bg-muted/40 min-h-56 w-full rounded-lg border p-4 font-mono text-sm'
          autoComplete='off'
          autoCorrect='off'
          spellCheck={false}
          aria-label='隧道配置'
          placeholder={
            '[Interface]\nPrivateKey = …\nAddress = …\n\n[Peer]\nPublicKey = …\nAllowedIPs = …'
          }
          value={text}
          onChange={(e) => {
            epoch.current++
            set(e.target.value)
            fail('')
          }}
        />
        <div aria-live='polite' className='text-sm'>
          {error ||
            (text && (result.errors.slice(0, 3).join(' · ') || '格式检查通过'))}
          {result.notes.map((x) => (
            <p className='text-orange-700 dark:text-orange-300' key={x}>
              {x}
            </p>
          ))}
        </div>
        <div className='flex flex-wrap items-center justify-between gap-2'>
          <span className='text-muted-foreground text-xs'>
            导出文件包含明文密钥，请妥善保管。
          </span>
          <Button
            disabled={!!error || !!result.errors.length}
            onClick={download}
          >
            导出 wg0.conf
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
