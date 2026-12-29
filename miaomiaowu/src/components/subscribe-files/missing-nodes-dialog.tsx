import { load as parseYAML } from 'js-yaml'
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
import { type FilesPage } from '@/components/subscribe-files/use-files-page'

/** 替换配置里已不存在的节点 */
export function MissingNodesDialog({ page }: { page: FilesPage }) {
  const {
    missingNodesDialogOpen,
    setMissingNodesDialogOpen,
    missingNodes,
    replacementChoice,
    setReplacementChoice,
    pendingConfigAfterSave,
    handleApplyReplacement,
  } = page
  return (
    <Dialog
      open={missingNodesDialogOpen}
      onOpenChange={setMissingNodesDialogOpen}
    >
      <DialogContent className='max-w-md'>
        <DialogHeader>
          <DialogTitle>发现缺失节点</DialogTitle>
          <DialogDescription>
            以下节点在 rules 中被引用，但不存在于代理组与节点中
          </DialogDescription>
        </DialogHeader>
        <div className='space-y-4'>
          {/* 缺失节点列表 */}
          <div className='max-h-[200px] space-y-1 overflow-y-auto rounded-md border p-3'>
            {missingNodes.map((node, index) => (
              <div
                key={index}
                className='bg-muted rounded px-2 py-1 font-mono text-sm'
              >
                {node}
              </div>
            ))}
          </div>
          {/* 替换选项 */}
          <div className='space-y-2'>
            <Label>选择替换为：</Label>
            <div className='grid grid-cols-3 gap-2'>
              <Button
                variant={replacementChoice === 'DIRECT' ? 'default' : 'outline'}
                onClick={() => setReplacementChoice('DIRECT')}
                className='w-full'
              >
                DIRECT
              </Button>
              <Button
                variant={replacementChoice === 'REJECT' ? 'default' : 'outline'}
                onClick={() => setReplacementChoice('REJECT')}
                className='w-full'
              >
                REJECT
              </Button>
              {(() => {
                try {
                  const parsedConfig = parseYAML(pendingConfigAfterSave) as any
                  const proxyGroupNames =
                    parsedConfig['proxy-groups']?.map((g: any) => g.name) || []
                  return proxyGroupNames.map((name: string) => (
                    <Button
                      key={name}
                      variant={
                        replacementChoice === name ? 'default' : 'outline'
                      }
                      onClick={() => setReplacementChoice(name)}
                      className='w-full'
                    >
                      {name}
                    </Button>
                  ))
                } catch {
                  return null
                }
              })()}
            </div>
            <p className='text-muted-foreground text-xs'>
              将把上述缺失的节点替换为{' '}
              <span className='font-semibold'>{replacementChoice}</span>
            </p>
          </div>
        </div>
        <DialogFooter>
          <Button
            variant='outline'
            onClick={() => setMissingNodesDialogOpen(false)}
          >
            取消
          </Button>
          <Button onClick={handleApplyReplacement}>应用替换</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
