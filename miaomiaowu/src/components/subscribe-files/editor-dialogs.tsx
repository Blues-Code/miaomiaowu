import { Edit, Save } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog'
import { Textarea } from '@/components/ui/textarea'
import { type FilesPage } from '@/components/subscribe-files/use-files-page'

/** 编辑规则文件 */
export function RulesEditorDialog({ page }: { page: FilesPage }) {
  const {
    editDialogOpen,
    setEditDialogOpen,
    setEditingFile,
    setEditorValue,
    setIsDirty,
    setValidationError,
    editingFile,
    handleSave,
    isDirty,
    saveMutation,
    fileContentQuery,
    handleReset,
    validationError,
    editorValue,
  } = page
  return (
    <Dialog
      open={editDialogOpen}
      onOpenChange={(open) => {
        setEditDialogOpen(open)
        if (!open) {
          // 关闭对话框时清理状态
          setEditingFile(null)
          setEditorValue('')
          setIsDirty(false)
          setValidationError(null)
        }
      }}
    >
      <DialogContent className='flex h-[90vh] max-w-4xl flex-col p-0'>
        <DialogHeader className='px-6 pt-6'>
          <DialogTitle>{editingFile?.name || '编辑文件'}</DialogTitle>
          <DialogDescription>
            编辑 {editingFile?.filename} 的内容，会自动验证 YAML 格式
          </DialogDescription>
        </DialogHeader>

        <div className='flex flex-1 flex-col overflow-hidden px-6'>
          <div className='flex items-center gap-3 py-4'>
            <Button
              size='sm'
              onClick={handleSave}
              disabled={
                !editingFile ||
                !isDirty ||
                saveMutation.isPending ||
                fileContentQuery.isLoading
              }
            >
              {saveMutation.isPending ? '保存中...' : '保存修改'}
            </Button>
            <Button
              size='sm'
              variant='outline'
              disabled={
                !isDirty || fileContentQuery.isLoading || saveMutation.isPending
              }
              onClick={handleReset}
            >
              还原修改
            </Button>
            {fileContentQuery.data?.latest_version ? (
              <Badge variant='secondary'>
                版本 v{fileContentQuery.data.latest_version}
              </Badge>
            ) : null}
          </div>

          {validationError ? (
            <div className='border-destructive/60 bg-destructive/10 text-destructive mb-4 rounded-md border p-3 text-sm'>
              {validationError}
            </div>
          ) : null}

          <div className='bg-muted/20 mb-4 flex-1 overflow-hidden rounded-lg border'>
            {fileContentQuery.isLoading ? (
              <div className='text-muted-foreground p-4 text-center'>
                加载中...
              </div>
            ) : (
              <Textarea
                value={editorValue}
                onChange={(event) => {
                  const nextValue = event.target.value
                  setEditorValue(nextValue)
                  setIsDirty(
                    nextValue !== (fileContentQuery.data?.content ?? '')
                  )
                  if (validationError) {
                    setValidationError(null)
                  }
                }}
                className='h-full w-full resize-none border-0 bg-transparent font-mono text-sm focus-visible:ring-0 focus-visible:ring-offset-0'
                disabled={!editingFile || saveMutation.isPending}
                spellCheck={false}
              />
            )}
          </div>
        </div>

        <DialogFooter className='px-6 pb-6'>
          <Button variant='outline' onClick={() => setEditDialogOpen(false)}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** 编辑订阅配置 */
export function ConfigEditorDialog({ page }: { page: FilesPage }) {
  const {
    editConfigDialogOpen,
    setEditConfigDialogOpen,
    setEditingConfigFile,
    setConfigContent,
    editingConfigFile,
    handleEditNodes,
    handleSaveConfig,
    saveConfigMutation,
    configContent,
  } = page
  return (
    <Dialog
      open={editConfigDialogOpen}
      onOpenChange={(open) => {
        setEditConfigDialogOpen(open)
        if (!open) {
          setEditingConfigFile(null)
          setConfigContent('')
        }
      }}
    >
      <DialogContent className='flex max-h-[90vh] w-[95vw] flex-col sm:w-[80vw] sm:!max-w-[80vw]'>
        <DialogHeader>
          <DialogTitle>编辑配置 - {editingConfigFile?.name}</DialogTitle>
          <DialogDescription>{editingConfigFile?.filename}</DialogDescription>
          <div className='flex justify-center gap-2 md:justify-end'>
            <Button
              variant='outline'
              size='sm'
              className='flex-1 md:flex-none'
              onClick={() => handleEditNodes(editingConfigFile!)}
            >
              <Edit className='mr-2 h-4 w-4' />
              编辑节点
            </Button>
            <Button
              size='sm'
              className='flex-1 md:flex-none'
              onClick={handleSaveConfig}
              disabled={saveConfigMutation.isPending}
            >
              <Save className='mr-2 h-4 w-4' />
              {saveConfigMutation.isPending ? '保存中...' : '保存'}
            </Button>
          </div>
        </DialogHeader>
        <div className='flex-1 space-y-4 overflow-y-auto'>
          <div className='bg-muted/30 rounded-lg border'>
            <Textarea
              value={configContent}
              onChange={(e) => setConfigContent(e.target.value)}
              className='min-h-[400px] resize-none border-0 bg-transparent font-mono text-xs'
              placeholder='加载配置中...'
            />
          </div>
          <div className='flex justify-end gap-2'>
            <Button
              onClick={handleSaveConfig}
              disabled={saveConfigMutation.isPending}
            >
              <Save className='mr-2 h-4 max-w-md' />
              {saveConfigMutation.isPending ? '保存中...' : '保存'}
            </Button>
          </div>
          <div className='bg-muted/50 rounded-lg border p-4'>
            <h3 className='mb-2 font-semibold'>使用说明</h3>
            <ul className='text-muted-foreground space-y-1 text-sm'>
              <li>• 点击"保存"按钮将修改保存到配置文件</li>
              <li>• 支持直接编辑 YAML 内容</li>
              <li>• 保存前会自动验证 YAML 格式</li>
              <li>• 支持 Clash、Clash Meta、Mihomo 等客户端</li>
            </ul>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
