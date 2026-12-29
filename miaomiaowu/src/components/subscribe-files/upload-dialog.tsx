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
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { type FilesPage } from '@/components/subscribe-files/use-files-page'

/** 上传订阅文件 */
export function UploadDialog({ page }: { page: FilesPage }) {
  const {
    uploadDialogOpen,
    setUploadDialogOpen,
    uploadForm,
    setUploadForm,
    files,
    setUploadFile,
    handleUpload,
    uploadMutation,
  } = page
  return (
    <Dialog open={uploadDialogOpen} onOpenChange={setUploadDialogOpen}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>上传文件</DialogTitle>
          <DialogDescription>
            上传本地文件作为订阅配置，或覆盖已有订阅的文件内容
          </DialogDescription>
        </DialogHeader>
        <div className='space-y-4 py-4'>
          <div className='space-y-2'>
            <Label>覆盖已有订阅</Label>
            <Select
              value={String(uploadForm.overwrite_id)}
              onValueChange={(val) =>
                setUploadForm({ ...uploadForm, overwrite_id: Number(val) })
              }
            >
              <SelectTrigger>
                <SelectValue placeholder='新建订阅' />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value='0'>新建订阅</SelectItem>
                {files.map((f) => (
                  <SelectItem key={f.id} value={String(f.id)}>
                    {f.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className='flex items-center justify-between'>
            <Label htmlFor='upload-raw-output'>这不是 Clash 配置</Label>
            <Switch
              id='upload-raw-output'
              checked={uploadForm.raw_output}
              onCheckedChange={(checked) =>
                setUploadForm({ ...uploadForm, raw_output: checked })
              }
            />
          </div>
          <div className='space-y-2'>
            <Label htmlFor='upload-file'>选择文件 *</Label>
            <Input
              id='upload-file'
              type='file'
              accept={uploadForm.raw_output ? undefined : '.yaml,.yml'}
              onChange={(e) => setUploadFile(e.target.files?.[0] || null)}
            />
          </div>
          {uploadForm.overwrite_id === 0 && (
            <>
              <div className='space-y-2'>
                <Label htmlFor='upload-name'>订阅名称（可选）</Label>
                <Input
                  id='upload-name'
                  placeholder='留空则使用文件名'
                  value={uploadForm.name}
                  onChange={(e) =>
                    setUploadForm({ ...uploadForm, name: e.target.value })
                  }
                />
              </div>
              <div className='space-y-2'>
                <Label htmlFor='upload-filename'>文件名（可选）</Label>
                <Input
                  id='upload-filename'
                  placeholder='留空则使用原文件名'
                  value={uploadForm.filename}
                  onChange={(e) =>
                    setUploadForm({ ...uploadForm, filename: e.target.value })
                  }
                />
              </div>
              <div className='space-y-2'>
                <Label htmlFor='upload-description'>说明（可选）</Label>
                <Textarea
                  id='upload-description'
                  placeholder='订阅说明信息'
                  value={uploadForm.description}
                  onChange={(e) =>
                    setUploadForm({
                      ...uploadForm,
                      description: e.target.value,
                    })
                  }
                />
              </div>
            </>
          )}
        </div>
        <DialogFooter>
          <Button variant='outline' onClick={() => setUploadDialogOpen(false)}>
            取消
          </Button>
          <Button onClick={handleUpload} disabled={uploadMutation.isPending}>
            {uploadMutation.isPending
              ? '上传中...'
              : uploadForm.overwrite_id > 0
                ? '覆盖上传'
                : '上传'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
