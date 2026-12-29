import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { Download, Upload, HardDrive, AlertTriangle } from 'lucide-react'
import { toast } from 'sonner'
import { api, REAUTH_HEADER } from '@/lib/api'
import { requestReauth } from '@/lib/reauth-prompt'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

interface BackupDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function BackupDialog({ open, onOpenChange }: BackupDialogProps) {
  const [backupFile, setBackupFile] = useState<File | null>(null)
  const [isDownloading, setIsDownloading] = useState(false)
  const [downloadPassphrase, setDownloadPassphrase] = useState('')
  const [restorePassphrase, setRestorePassphrase] = useState('')
  const passphraseTooShort =
    downloadPassphrase !== '' && [...downloadPassphrase].length < 12

  // Download backup
  const handleDownload = async () => {
    setIsDownloading(true)
    try {
      const response = downloadPassphrase
        ? await api.post(
            '/api/admin/backup/download',
            { passphrase: downloadPassphrase },
            { responseType: 'blob' }
          )
        : await api.get('/api/admin/backup/download', { responseType: 'blob' })
      const url = window.URL.createObjectURL(new Blob([response.data]))
      const link = document.createElement('a')
      link.href = url
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
      link.setAttribute('download', `miaomiaowu-backup-${timestamp}.zip${downloadPassphrase ? '.age' : ''}`)
      document.body.appendChild(link)
      link.click()
      link.remove()
      window.URL.revokeObjectURL(url)
      toast.success('备份下载成功')
    } catch {
      toast.error('备份下载失败')
    } finally {
      setIsDownloading(false)
    }
  }

  // Restore backup
  const restoreMutation = useMutation({
    mutationFn: async (file: File) => {
      // 先确认身份再上传,否则整个文件传完才被拒绝
      const ticket = await requestReauth()
      if (!ticket) throw new Error('已取消')
      const formData = new FormData()
      formData.append('backup', file)
      formData.append('passphrase', restorePassphrase)
      return api.post('/api/admin/backup/restore', formData, {
        headers: { 'Content-Type': 'multipart/form-data', [REAUTH_HEADER]: ticket },
      })
    },
    onSuccess: () => {
      toast.success('备份恢复成功，请刷新页面')
      setBackupFile(null)
      setRestorePassphrase('')
      onOpenChange(false)
      // Reload page after a short delay
      setTimeout(() => {
        window.location.reload()
      }, 1500)
    },
    onError: (e: any) =>
      toast.error(e?.response?.data?.error || e?.message || '备份恢复失败'),
  })

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='sm:max-w-md'>
        <DialogHeader>
          <DialogTitle className='flex items-center gap-2'>
            <HardDrive className='size-5' /> 数据备份
          </DialogTitle>
          <DialogDescription>
            备份包含数据库和订阅文件，恢复后页面会自动刷新
          </DialogDescription>
        </DialogHeader>

        <div className='space-y-6'>
          {/* Download backup */}
          <div className='space-y-2'>
            <Label htmlFor='backup-download-passphrase'>下载备份</Label>
            <Input
              id='backup-download-passphrase'
              type='password'
              autoComplete='new-password'
              placeholder='备份口令（至少 12 个字符，留空则不加密）'
              value={downloadPassphrase}
              onChange={(e) => setDownloadPassphrase(e.target.value)}
            />
            <p className='text-xs text-muted-foreground'>
              备份里有节点密码和订阅地址，建议设置口令。口令丢失后无法恢复这份备份。
            </p>
            <Button
              onClick={handleDownload}
              disabled={isDownloading || passphraseTooShort}
              className='w-full'
            >
              <Download className='size-4 mr-2' />
              {isDownloading ? '正在生成备份...' : '下载当前数据备份'}
            </Button>
          </div>

          {/* Restore backup */}
          <div className='space-y-3'>
            <Label>恢复备份</Label>
            <Input
              type='file'
              accept='.zip,.age'
              onChange={(e) => setBackupFile(e.target.files?.[0] || null)}
              className='cursor-pointer'
            />
            {backupFile?.name.endsWith('.age') && (
              <Input
                type='password'
                autoComplete='off'
                aria-label='备份口令'
                placeholder='备份口令'
                value={restorePassphrase}
                onChange={(e) => setRestorePassphrase(e.target.value)}
              />
            )}
            <Button
              onClick={() => backupFile && restoreMutation.mutate(backupFile)}
              disabled={!backupFile || restoreMutation.isPending}
              variant='destructive'
              className='w-full'
            >
              <Upload className='size-4 mr-2' />
              {restoreMutation.isPending ? '恢复中...' : '恢复备份'}
            </Button>
            <div className='flex items-start gap-2 text-xs text-muted-foreground'>
              <AlertTriangle className='size-4 shrink-0 text-destructive' />
              <span>恢复备份将覆盖当前所有数据，请谨慎操作</span>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
