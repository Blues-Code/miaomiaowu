import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog'
import { Textarea } from '@/components/ui/textarea'
import { type NodesPage } from '@/components/nodes/use-nodes-page'

/** 编辑 Clash 配置 */
export function ClashConfigDialog({ page }: { page: NodesPage }) {
  const {
    clashDialogOpen,
    editingClashConfig,
    setClashDialogOpen,
    setEditingClashConfig,
    setClashConfigError,
    setJsonErrorLines,
    configFormat,
    handleConfigFormatChange,
    jsonErrorLines,
    handleClashConfigChange,
    clashConfigError,
    handleSaveClashConfig,
    updateClashConfigMutation,
  } = page
  return (
    <Dialog
      open={clashDialogOpen && editingClashConfig !== null}
      onOpenChange={(open) => {
        setClashDialogOpen(open)
        if (!open) {
          setTimeout(() => {
            setEditingClashConfig(null)
            setClashConfigError('')
            setJsonErrorLines([])
          }, 150)
        }
      }}
    >
      <DialogContent className='flex max-h-[80vh] max-w-4xl flex-col sm:max-w-4xl'>
        <DialogHeader>
          <DialogTitle>
            Clash 配置详情
            {editingClashConfig?.nodeId === -1 ? '（仅查看）' : ''}
          </DialogTitle>
          <DialogDescription>
            {editingClashConfig?.nodeId === -1 && '保存节点后可编辑配置'}
          </DialogDescription>
        </DialogHeader>
        <div className='mt-4 flex min-h-0 flex-1 flex-col gap-3'>
          <div className='flex gap-1'>
            <Button
              variant={configFormat === 'json' ? 'default' : 'outline'}
              size='sm'
              className='h-7 px-3 text-xs'
              onClick={() => handleConfigFormatChange('json')}
            >
              JSON
            </Button>
            <Button
              variant={configFormat === 'yaml' ? 'default' : 'outline'}
              size='sm'
              className='h-7 px-3 text-xs'
              onClick={() => handleConfigFormatChange('yaml')}
            >
              YAML
            </Button>
          </div>
          <div className='bg-muted flex flex-1 overflow-hidden rounded border'>
            {/* 行号列 */}
            <div className='bg-muted-foreground/10 text-muted-foreground flex flex-col px-2 py-3 text-right font-mono text-xs select-none'>
              {editingClashConfig?.config.split('\n').map((_, i) => {
                const lineNum = i + 1
                const isErrorLine = jsonErrorLines.includes(lineNum)
                return (
                  <div
                    key={i}
                    className={`h-5 leading-5 ${isErrorLine ? 'bg-destructive/20 text-destructive font-bold' : ''}`}
                  >
                    {lineNum}
                  </div>
                )
              })}
            </div>
            {/* 文本编辑区 */}
            <Textarea
              value={editingClashConfig?.config || ''}
              onChange={(e) => handleClashConfigChange(e.target.value)}
              className='min-h-[400px] flex-1 resize-none rounded-none border-0 font-mono text-xs leading-5 focus-visible:ring-0'
              placeholder={
                configFormat === 'yaml'
                  ? '输入 YAML 配置...'
                  : '输入 JSON 配置...'
              }
              readOnly={editingClashConfig?.nodeId === -1}
            />
          </div>
          {clashConfigError && (
            <div className='text-destructive bg-destructive/10 rounded p-2 text-xs'>
              {clashConfigError}
            </div>
          )}
          <div className='flex justify-end gap-2'>
            <Button
              variant='outline'
              size='sm'
              onClick={() => setClashDialogOpen(false)}
            >
              {editingClashConfig?.nodeId === -1 ? '关闭' : '取消'}
            </Button>
            {editingClashConfig?.nodeId !== -1 && (
              <Button
                size='sm'
                onClick={handleSaveClashConfig}
                disabled={
                  !!clashConfigError || updateClashConfigMutation.isPending
                }
              >
                {updateClashConfigMutation.isPending ? '保存中...' : '保存'}
              </Button>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
