import { RefreshCw, Copy } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog'
import { ScrollArea } from '@/components/ui/scroll-area'
import { type FilesPage } from '@/components/subscribe-files/use-files-page'

/** 预览代理集合的处理结果 */
export function ProviderPreviewDialog({ page }: { page: FilesPage }) {
  const {
    previewDialogOpen,
    setPreviewDialogOpen,
    previewConfigName,
    previewLoading,
    previewContent,
  } = page
  return (
    <Dialog open={previewDialogOpen} onOpenChange={setPreviewDialogOpen}>
      <DialogContent className='max-h-[80vh] max-w-3xl'>
        <DialogHeader>
          <DialogTitle>预览处理结果 - {previewConfigName}</DialogTitle>
          <DialogDescription>SmartRealm 处理后的代理节点配置</DialogDescription>
        </DialogHeader>

        <div className='relative'>
          {previewLoading ? (
            <div className='flex items-center justify-center py-8'>
              <RefreshCw className='text-muted-foreground h-6 w-6 animate-spin' />
              <span className='text-muted-foreground ml-2'>加载中...</span>
            </div>
          ) : (
            <ScrollArea className='h-[50vh] rounded-md border'>
              <pre className='p-4 font-mono text-xs break-all whitespace-pre-wrap'>
                {previewContent}
              </pre>
            </ScrollArea>
          )}
        </div>

        <DialogFooter className='flex-row gap-2 sm:justify-between'>
          <Button
            variant='outline'
            size='sm'
            onClick={() => {
              navigator.clipboard.writeText(previewContent)
              toast.success('已复制到剪贴板')
            }}
            disabled={previewLoading || !previewContent}
          >
            <Copy className='mr-2 h-4 w-4' />
            复制
          </Button>
          <Button variant='outline' onClick={() => setPreviewDialogOpen(false)}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
