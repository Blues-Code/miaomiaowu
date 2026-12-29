import { Copy } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { type NodesPage } from '@/components/nodes/use-nodes-page'

/** 生成临时订阅 */
export function TempSubscriptionDialog({ page }: { page: NodesPage }) {
  const {
    tempSubDialogOpen,
    setTempSubDialogOpen,
    setTempSubUrl,
    setTempSubSingleNodeId,
    tempSubSingleNodeId,
    savedNodes,
    selectedNodeIds,
    tempSubMaxAccess,
    setTempSubMaxAccess,
    tempSubExpireSeconds,
    setTempSubExpireSeconds,
    tempSubGenerating,
    tempSubUrl,
  } = page
  return (
    <Dialog
      open={tempSubDialogOpen}
      onOpenChange={(open) => {
        setTempSubDialogOpen(open)
        if (!open) {
          setTempSubUrl('')
          setTempSubSingleNodeId(null)
        }
      }}
    >
      <DialogContent className='max-w-md'>
        <DialogHeader>
          <DialogTitle>生成临时订阅</DialogTitle>
          <DialogDescription>
            {tempSubSingleNodeId !== null
              ? `为节点 "${savedNodes.find((n) => n.id === tempSubSingleNodeId)?.node_name || '未知'}" 生成临时订阅链接`
              : `为选中的 ${selectedNodeIds.size} 个节点生成临时订阅链接`}
          </DialogDescription>
        </DialogHeader>
        <div className='space-y-4 py-4'>
          <div className='grid grid-cols-2 gap-4'>
            <div className='space-y-2'>
              <Label
                htmlFor='temp-sub-max-access'
                className='text-sm font-medium'
              >
                访问次数
              </Label>
              <Input
                id='temp-sub-max-access'
                type='number'
                min={1}
                max={100}
                value={tempSubMaxAccess}
                onChange={(e) =>
                  setTempSubMaxAccess(parseInt(e.target.value) || 1)
                }
                className='text-sm'
              />
            </div>
            <div className='space-y-2'>
              <Label htmlFor='temp-sub-expire' className='text-sm font-medium'>
                过期时间（秒）
              </Label>
              <Input
                id='temp-sub-expire'
                type='number'
                min={10}
                max={3600}
                value={tempSubExpireSeconds}
                onChange={(e) =>
                  setTempSubExpireSeconds(parseInt(e.target.value) || 60)
                }
                className='text-sm'
              />
            </div>
          </div>
          <div className='space-y-2'>
            <Label className='text-sm font-medium'>临时订阅链接</Label>
            <div className='flex gap-2'>
              <Input
                value={tempSubGenerating ? '生成中...' : tempSubUrl}
                readOnly
                placeholder='自动生成中...'
                className='font-mono text-sm'
              />
              {tempSubUrl && !tempSubGenerating && (
                <Button
                  variant='outline'
                  size='icon'
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(tempSubUrl)
                      toast.success('链接已复制')
                      setTempSubDialogOpen(false)
                      setTempSubUrl('')
                      setTempSubSingleNodeId(null)
                    } catch {
                      toast.error('复制失败，请手动复制')
                    }
                  }}
                >
                  <Copy className='h-4 w-4' />
                </Button>
              )}
            </div>
            {tempSubUrl && !tempSubGenerating && (
              <p className='text-muted-foreground text-xs'>
                链接将在 {tempSubExpireSeconds} 秒后或访问 {tempSubMaxAccess}{' '}
                次后失效
              </p>
            )}
          </div>
          <div className='flex justify-end pt-2'>
            <Button
              variant='outline'
              onClick={() => {
                setTempSubDialogOpen(false)
                setTempSubUrl('')
                setTempSubSingleNodeId(null)
              }}
            >
              关闭
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
