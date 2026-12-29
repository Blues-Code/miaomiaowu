import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { type NodesPage } from '@/components/nodes/use-nodes-page'

/** 批量设置 VLESS REALITY 参数 */
export function RealityOptionsDialog({ page }: { page: NodesPage }) {
  const {
    realityOptionsDialogOpen,
    setRealityOptionsDialogOpen,
    realityMlkemEnabled,
    setRealityMlkemEnabled,
    realityCandidates,
    updateRealityOptionsMutation,
  } = page
  return (
    <Dialog
      open={realityOptionsDialogOpen}
      onOpenChange={setRealityOptionsDialogOpen}
    >
      <DialogContent className='flex max-h-[85vh] max-w-2xl flex-col'>
        <DialogHeader>
          <DialogTitle>VLESS REALITY 参数配置</DialogTitle>
          <DialogDescription>
            批量修改 VLESS REALITY
            节点的客户端参数。仅影响订阅里的客户端配置，服务端不需要改。
          </DialogDescription>
        </DialogHeader>
        <div className='flex items-center justify-between gap-3 rounded-lg border p-3'>
          <div>
            <Label htmlFor='reality-mlkem-switch'>
              X25519MLKEM768 后量子密钥交换
            </Label>
            <p className='text-muted-foreground text-xs'>
              客户端开启 X25519MLKEM768 后量子密钥交换（mihomo
              reality-opts.support-x25519mlkem768）。关闭时删除该参数
            </p>
          </div>
          <Switch
            id='reality-mlkem-switch'
            checked={realityMlkemEnabled}
            onCheckedChange={setRealityMlkemEnabled}
          />
        </div>
        <div className='min-h-0 flex-1 space-y-1 overflow-y-auto rounded-lg border p-2'>
          {realityCandidates.map((node) => {
            let mlkem = false
            try {
              mlkem =
                JSON.parse(node.clash_config)?.['reality-opts']?.[
                  'support-x25519mlkem768'
                ] === true
            } catch {
              // 候选已按可解析过滤,这里只做兜底
            }
            return (
              <div
                key={node.id}
                className='flex items-center gap-3 rounded-md px-2 py-2'
              >
                <span className='min-w-0 flex-1 truncate text-sm'>
                  {node.node_name}
                </span>
                <span className='text-muted-foreground shrink-0 text-xs'>
                  MLKEM {mlkem ? '已开启' : '未开启'}
                </span>
              </div>
            )
          })}
        </div>
        <DialogFooter>
          <Button
            variant='outline'
            onClick={() => setRealityOptionsDialogOpen(false)}
            disabled={updateRealityOptionsMutation.isPending}
          >
            取消
          </Button>
          <Button
            onClick={() => updateRealityOptionsMutation.mutate()}
            disabled={
              updateRealityOptionsMutation.isPending ||
              realityCandidates.length === 0
            }
          >
            {updateRealityOptionsMutation.isPending
              ? '保存中...'
              : `保存 ${realityCandidates.length} 个节点`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
