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
import { Textarea } from '@/components/ui/textarea'
import { type NodesPage } from '@/components/nodes/use-nodes-page'

/** 批量改名 */
export function BatchRenameDialog({ page }: { page: NodesPage }) {
  const {
    batchRenameDialogOpen,
    setBatchRenameDialogOpen,
    selectedNodeIds,
    findText,
    setFindText,
    replaceText,
    setReplaceText,
    batchRenameText,
    setBatchRenameText,
    prefixText,
    setPrefixText,
    suffixText,
    setSuffixText,
    batchRenameMutation,
    displayNodes,
  } = page
  return (
    <Dialog
      open={batchRenameDialogOpen}
      onOpenChange={setBatchRenameDialogOpen}
    >
      <DialogContent className='flex max-h-[80vh] max-w-3xl flex-col'>
        <DialogHeader>
          <DialogTitle>批量修改节点名称</DialogTitle>
          <DialogDescription>
            修改选中的 {selectedNodeIds.size} 个节点名称
          </DialogDescription>
        </DialogHeader>
        <div className='flex min-h-0 flex-1 flex-col space-y-4 py-4'>
          {/* 搜索替换工具 */}
          <div className='grid grid-cols-3 grid-cols-[1fr_1fr_auto] items-end gap-2'>
            <div className='space-y-2'>
              <Label htmlFor='find-text' className='text-sm font-medium'>
                查找内容
              </Label>
              <Input
                id='find-text'
                placeholder='输入要查找的文本'
                value={findText}
                onChange={(e) => setFindText(e.target.value)}
                className='text-sm'
              />
            </div>
            <div className='space-y-2'>
              <Label htmlFor='replace-text' className='text-sm font-medium'>
                替换为
              </Label>
              <div className='flex gap-2'>
                <Input
                  id='replace-text'
                  placeholder='输入替换后的文本'
                  value={replaceText}
                  onChange={(e) => setReplaceText(e.target.value)}
                  className='text-sm'
                />
              </div>
            </div>
            <Button
              size='sm'
              variant='outline'
              onClick={() => {
                if (!findText) {
                  toast.error('请输入要查找的内容')
                  return
                }
                const replaced = batchRenameText
                  .split('\n')
                  .map((line) =>
                    line.replace(
                      new RegExp(
                        findText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
                        'g'
                      ),
                      replaceText
                    )
                  )
                  .join('\n')
                setBatchRenameText(replaced)
                toast.success('替换完成')
              }}
            >
              替换
            </Button>
          </div>

          {/* 前缀后缀工具 */}
          <div className='grid grid-cols-3 grid-cols-[1fr_1fr_auto] items-end gap-2'>
            <div className='space-y-2'>
              <Label htmlFor='prefix-text' className='text-sm font-medium'>
                前缀
              </Label>
              <Input
                id='prefix-text'
                placeholder='添加到名称前面'
                value={prefixText}
                onChange={(e) => setPrefixText(e.target.value)}
                className='text-sm'
              />
            </div>
            <div className='space-y-2'>
              <Label htmlFor='suffix-text' className='text-sm font-medium'>
                后缀
              </Label>
              <Input
                id='suffix-text'
                placeholder='添加到名称后面'
                value={suffixText}
                onChange={(e) => setSuffixText(e.target.value)}
                className='text-sm'
              />
            </div>
            <Button
              size='sm'
              variant='outline'
              onClick={() => {
                if (!prefixText && !suffixText) {
                  toast.error('请输入前缀或后缀')
                  return
                }
                const updated = batchRenameText
                  .split('\n')
                  .map((line) =>
                    line ? `${prefixText}${line}${suffixText}` : line
                  )
                  .join('\n')
                setBatchRenameText(updated)
                setPrefixText('')
                setSuffixText('')
                toast.success('应用完成')
              }}
            >
              应用
            </Button>
          </div>

          {/* 名称编辑区 */}
          <div className='flex min-h-0 flex-1 flex-col space-y-2'>
            <Label htmlFor='batch-rename-text' className='text-sm font-medium'>
              节点名称 (每行一个，共 {batchRenameText.split('\n').length} 行)
            </Label>
            <Textarea
              id='batch-rename-text'
              value={batchRenameText}
              onChange={(e) => setBatchRenameText(e.target.value)}
              className='min-h-[300px] flex-1 resize-none font-mono text-sm'
              placeholder='每行一个节点名称'
            />
            {/* <p className='text-xs text-muted-foreground'>
                支持多行编辑，使用上方的查找替换功能批量修改文本
              </p> */}
          </div>

          {/* 操作按钮 */}
          <div className='flex justify-end gap-2 pt-2'>
            <Button
              variant='outline'
              onClick={() => {
                setBatchRenameDialogOpen(false)
                setBatchRenameText('')
                setFindText('')
                setReplaceText('')
                setPrefixText('')
                setSuffixText('')
              }}
              disabled={batchRenameMutation.isPending}
            >
              取消
            </Button>
            <Button
              onClick={() => {
                const newNames = batchRenameText
                  .split('\n')
                  .map((line) => line.trim())
                  .filter((line) => line)
                // 按 displayNodes 顺序获取选中节点 ID，与打开时一致
                const nodeIds = displayNodes
                  .filter(
                    (n) => n.isSaved && n.dbId && selectedNodeIds.has(n.dbId)
                  )
                  .map((n) => n.dbId!)

                if (newNames.length === 0) {
                  toast.error('请输入节点名称')
                  return
                }

                if (newNames.length !== nodeIds.length) {
                  toast.error(
                    `名称数量 (${newNames.length}) 与选中节点数量 (${nodeIds.length}) 不匹配`
                  )
                  return
                }

                // 构建更新请求
                const updates = nodeIds.map((nodeId, index) => ({
                  node_id: nodeId,
                  new_name: newNames[index],
                }))

                batchRenameMutation.mutate(updates)
              }}
              disabled={
                batchRenameMutation.isPending || !batchRenameText.trim()
              }
            >
              {batchRenameMutation.isPending ? '保存中...' : '确认修改'}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
