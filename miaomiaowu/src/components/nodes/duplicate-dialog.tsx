import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog'
import { type NodesPage } from '@/components/nodes/use-nodes-page'

/** 删除重复节点 */
export function DuplicateDialog({ page }: { page: NodesPage }) {
  const {
    duplicateDialogOpen,
    setDuplicateDialogOpen,
    duplicateGroups,
    setDuplicateGroups,
    deletingDuplicates,
    handleDeleteDuplicates,
  } = page
  return (
    <Dialog open={duplicateDialogOpen} onOpenChange={setDuplicateDialogOpen}>
      <DialogContent className='flex max-h-[80vh] max-w-2xl flex-col'>
        <DialogHeader>
          <DialogTitle>删除重复节点</DialogTitle>
          <DialogDescription>
            发现 {duplicateGroups.length} 组重复节点，共{' '}
            {duplicateGroups.reduce((sum, g) => sum + g.nodes.length - 1, 0)}{' '}
            个重复节点将被删除（每组保留最早创建的节点）
          </DialogDescription>
        </DialogHeader>
        <div className='flex-1 space-y-4 overflow-y-auto py-4'>
          {duplicateGroups.map((group, groupIndex) => (
            <div key={groupIndex} className='space-y-2 rounded-lg border p-3'>
              <div className='flex items-center justify-between'>
                <span className='text-sm font-medium'>
                  重复组 {groupIndex + 1}（{group.nodes.length} 个节点）
                </span>
                <Badge variant='secondary'>
                  将删除 {group.nodes.length - 1} 个
                </Badge>
              </div>
              <div className='space-y-1'>
                {[...group.nodes]
                  .sort(
                    (a, b) =>
                      new Date(a.created_at).getTime() -
                      new Date(b.created_at).getTime()
                  )
                  .map((node, nodeIndex) => (
                    <div
                      key={node.id}
                      className={`flex items-center justify-between rounded p-2 text-sm ${
                        nodeIndex === 0
                          ? 'border border-green-500/20 bg-green-500/10'
                          : 'border border-red-500/20 bg-red-500/10'
                      }`}
                    >
                      <div className='flex min-w-0 flex-1 items-center gap-2'>
                        <Badge variant='outline' className='shrink-0'>
                          {node.protocol.toUpperCase()}
                        </Badge>
                        <span className='truncate'>{node.node_name}</span>
                        {(node.tags?.length
                          ? node.tags
                          : node.tag
                            ? [node.tag]
                            : []
                        ).map((t) => (
                          <Badge
                            key={t}
                            variant='secondary'
                            className='shrink-0'
                          >
                            {t}
                          </Badge>
                        ))}
                      </div>
                      <span
                        className={`ml-2 shrink-0 text-xs ${nodeIndex === 0 ? 'text-green-600' : 'text-red-600'}`}
                      >
                        {nodeIndex === 0 ? '保留' : '删除'}
                      </span>
                    </div>
                  ))}
              </div>
            </div>
          ))}
        </div>
        <div className='flex justify-end gap-2 border-t pt-4'>
          <Button
            variant='outline'
            onClick={() => {
              setDuplicateDialogOpen(false)
              setDuplicateGroups([])
            }}
            disabled={deletingDuplicates}
          >
            取消
          </Button>
          <Button
            variant='destructive'
            onClick={handleDeleteDuplicates}
            disabled={deletingDuplicates}
          >
            {deletingDuplicates
              ? '删除中...'
              : `确认删除 ${duplicateGroups.reduce((sum, g) => sum + g.nodes.length - 1, 0)} 个重复节点`}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
