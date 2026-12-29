import { Activity, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { type NodesPage } from '@/components/nodes/use-nodes-page'

/** 绑定探针服务器 */
export function ProbeBindingDialog({ page }: { page: NodesPage }) {
  const {
    probeBindingDialogOpen,
    setProbeBindingDialogOpen,
    setProbeSearchQuery,
    selectedNodeForProbe,
    probeConfig,
    probeSearchQuery,
    updateProbeBindingMutation,
  } = page
  return (
    <Dialog
      open={probeBindingDialogOpen}
      onOpenChange={(open) => {
        setProbeBindingDialogOpen(open)
        if (!open) setProbeSearchQuery('')
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>绑定探针服务器</DialogTitle>
          <DialogDescription>
            为节点 "{selectedNodeForProbe?.node_name}" 选择要绑定的探针服务器
          </DialogDescription>
        </DialogHeader>
        <div className='space-y-4 py-4'>
          {probeConfig?.servers && probeConfig.servers.length > 0 ? (
            <div className='space-y-2'>
              <Input
                placeholder='搜索服务器...'
                value={probeSearchQuery}
                onChange={(e) => setProbeSearchQuery(e.target.value)}
                className='text-sm'
              />
              <div className='max-h-[300px] space-y-2 overflow-y-auto pr-1'>
                {probeConfig.servers
                  .filter(
                    (s) =>
                      !probeSearchQuery ||
                      s.name
                        .toLowerCase()
                        .includes(probeSearchQuery.toLowerCase()) ||
                      s.server_id
                        .toLowerCase()
                        .includes(probeSearchQuery.toLowerCase())
                  )
                  .map((server) => (
                    <Button
                      key={server.id}
                      variant={
                        selectedNodeForProbe?.probe_server === server.name
                          ? 'default'
                          : 'outline'
                      }
                      className='w-full justify-start'
                      onClick={() => {
                        if (selectedNodeForProbe) {
                          updateProbeBindingMutation.mutate({
                            nodeId: selectedNodeForProbe.id,
                            probeServer: server.name,
                          })
                        }
                      }}
                      disabled={updateProbeBindingMutation.isPending}
                    >
                      <div className='flex items-center gap-2'>
                        <Activity className='size-4' />
                        <div className='text-left'>
                          <div className='font-medium'>{server.name}</div>
                          <div className='text-muted-foreground text-xs'>
                            ID: {server.server_id}
                          </div>
                        </div>
                      </div>
                    </Button>
                  ))}
              </div>
              {selectedNodeForProbe?.probe_server && (
                <Button
                  variant='ghost'
                  className='w-full'
                  onClick={() => {
                    if (selectedNodeForProbe) {
                      updateProbeBindingMutation.mutate({
                        nodeId: selectedNodeForProbe.id,
                        probeServer: '',
                      })
                    }
                  }}
                  disabled={updateProbeBindingMutation.isPending}
                >
                  <X className='mr-2 size-4' />
                  取消绑定
                </Button>
              )}
            </div>
          ) : (
            <div className='text-muted-foreground py-8 text-center text-sm'>
              暂无可用的探针服务器
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
