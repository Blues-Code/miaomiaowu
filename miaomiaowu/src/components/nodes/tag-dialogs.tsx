import { Badge } from '@/components/ui/badge'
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

/** 管理单个节点的标签 */
export function TagManageDialog({ page }: { page: NodesPage }) {
  const {
    tagManageDialogOpen,
    setTagManageDialogOpen,
    setTagManageInput,
    setTagManageSelectedTag,
    setTagManageNodeId,
    tagManageNodeId,
    savedNodes,
    tagManageSelectedTag,
    tagManageInput,
    updateNodeTagsMutation,
  } = page
  return (
    <Dialog
      open={tagManageDialogOpen}
      onOpenChange={(open) => {
        setTagManageDialogOpen(open)
        if (!open) {
          setTagManageInput('')
          setTagManageSelectedTag(null)
          setTagManageNodeId(null)
        }
      }}
    >
      <DialogContent className='max-w-sm'>
        <DialogHeader>
          <DialogTitle>管理标签</DialogTitle>
          <DialogDescription>点击标签可编辑，或添加新标签</DialogDescription>
        </DialogHeader>
        <div className='space-y-4 py-4'>
          {(() => {
            const node = tagManageNodeId
              ? savedNodes.find((n) => n.id === tagManageNodeId)
              : null
            const nodeTags = node?.tags?.length
              ? node.tags
              : node?.tag
                ? [node.tag]
                : []
            return (
              <>
                <div className='flex flex-wrap gap-2'>
                  {nodeTags.map((tag) => (
                    <Badge
                      key={tag}
                      variant={
                        tagManageSelectedTag === tag ? 'default' : 'outline'
                      }
                      className='cursor-pointer transition-colors'
                      onClick={() => {
                        setTagManageSelectedTag(tag)
                        setTagManageInput(tag)
                      }}
                    >
                      {tag}
                    </Badge>
                  ))}
                  {nodeTags.length === 0 && (
                    <span className='text-muted-foreground text-sm'>
                      暂无标签
                    </span>
                  )}
                </div>
                <Input
                  placeholder='输入标签名称'
                  value={tagManageInput}
                  onChange={(e) => setTagManageInput(e.target.value)}
                />
                <div className='flex justify-end gap-2'>
                  {tagManageSelectedTag && (
                    <>
                      <Button
                        variant='destructive'
                        size='sm'
                        disabled={updateNodeTagsMutation.isPending}
                        onClick={() => {
                          if (!tagManageNodeId) return
                          const newTags = nodeTags.filter(
                            (t) => t !== tagManageSelectedTag
                          )
                          updateNodeTagsMutation.mutate({
                            nodeId: tagManageNodeId,
                            tags: newTags.length > 0 ? newTags : ['手动输入'],
                          })
                        }}
                      >
                        删除
                      </Button>
                      <Button
                        size='sm'
                        disabled={
                          updateNodeTagsMutation.isPending ||
                          !tagManageInput.trim() ||
                          tagManageInput.trim() === tagManageSelectedTag
                        }
                        onClick={() => {
                          if (!tagManageNodeId) return
                          const newTags = nodeTags.map((t) =>
                            t === tagManageSelectedTag
                              ? tagManageInput.trim()
                              : t
                          )
                          updateNodeTagsMutation.mutate({
                            nodeId: tagManageNodeId,
                            tags: newTags,
                          })
                        }}
                      >
                        保存
                      </Button>
                    </>
                  )}
                  <Button
                    size='sm'
                    variant='outline'
                    disabled={
                      updateNodeTagsMutation.isPending ||
                      !tagManageInput.trim() ||
                      nodeTags.includes(tagManageInput.trim())
                    }
                    onClick={() => {
                      if (!tagManageNodeId) return
                      updateNodeTagsMutation.mutate({
                        nodeId: tagManageNodeId,
                        tags: [...nodeTags, tagManageInput.trim()],
                      })
                    }}
                  >
                    添加
                  </Button>
                </div>
              </>
            )
          })()}
        </div>
      </DialogContent>
    </Dialog>
  )
}

/** 批量管理标签 */
export function BatchTagDialog({ page }: { page: NodesPage }) {
  const {
    batchTagDialogOpen,
    setBatchTagDialogOpen,
    setBatchTagInput,
    setBatchTagSelectedTag,
    setBatchTagMode,
    selectedNodeIds,
    batchTagMode,
    savedNodes,
    batchTagSelectedTag,
    batchTagInput,
    allUniqueTags,
    batchUpdateTagMutation,
  } = page
  return (
    <Dialog
      open={batchTagDialogOpen}
      onOpenChange={(open) => {
        setBatchTagDialogOpen(open)
        if (!open) {
          setBatchTagInput('')
          setBatchTagSelectedTag(null)
          setBatchTagMode('add')
        }
      }}
    >
      <DialogContent className='max-w-md'>
        <DialogHeader>
          <DialogTitle>批量管理标签</DialogTitle>
          <DialogDescription>
            为选中的 {selectedNodeIds.size} 个节点管理标签
          </DialogDescription>
        </DialogHeader>
        <div className='space-y-4 py-4'>
          {/* 操作模式选择 */}
          <div className='flex gap-2'>
            {(['add', 'rename', 'delete'] as const).map((mode) => (
              <Button
                key={mode}
                variant={batchTagMode === mode ? 'default' : 'outline'}
                size='sm'
                onClick={() => {
                  setBatchTagMode(mode)
                  setBatchTagSelectedTag(null)
                  setBatchTagInput('')
                }}
              >
                {mode === 'add'
                  ? '添加标签'
                  : mode === 'rename'
                    ? '修改标签'
                    : '删除标签'}
              </Button>
            ))}
          </div>

          {/* 修改/删除模式：显示选中节点的已有标签 */}
          {batchTagMode !== 'add' &&
            (() => {
              const tags = new Set<string>()
              for (const id of selectedNodeIds) {
                const node = savedNodes.find((n) => n.id === id)
                ;(node?.tags?.length
                  ? node.tags
                  : node?.tag
                    ? [node.tag]
                    : []
                ).forEach((t) => tags.add(t))
              }
              const batchTags = [...tags].sort()
              return batchTags.length > 0 ? (
                <div className='space-y-2'>
                  <Label className='text-sm font-medium'>
                    选择要{batchTagMode === 'rename' ? '修改' : '删除'}的标签
                  </Label>
                  <div className='flex flex-wrap gap-2'>
                    {batchTags.map((tag) => (
                      <Badge
                        key={tag}
                        variant={
                          batchTagSelectedTag === tag ? 'default' : 'outline'
                        }
                        className='cursor-pointer transition-colors'
                        onClick={() => {
                          setBatchTagSelectedTag(tag)
                          if (batchTagMode === 'rename') setBatchTagInput(tag)
                          if (batchTagMode === 'delete') setBatchTagInput(tag)
                        }}
                      >
                        {tag}
                      </Badge>
                    ))}
                  </div>
                </div>
              ) : (
                <p className='text-muted-foreground text-sm'>
                  选中节点暂无标签
                </p>
              )
            })()}

          {/* 添加/修改模式：输入框 */}
          {batchTagMode !== 'delete' && (
            <div className='space-y-2'>
              <Label className='text-sm font-medium'>
                {batchTagMode === 'add' ? '新标签名称' : '新标签名称'}
              </Label>
              <Input
                placeholder={
                  batchTagMode === 'add' ? '输入新标签' : '输入新标签名'
                }
                value={batchTagInput}
                onChange={(e) => setBatchTagInput(e.target.value)}
              />
            </div>
          )}

          {/* 添加模式：快速选择 */}
          {batchTagMode === 'add' && allUniqueTags.length > 0 && (
            <div className='space-y-2'>
              <Label className='text-sm font-medium'>快速选择</Label>
              <div className='flex flex-wrap gap-2'>
                {allUniqueTags.map((tag) => (
                  <Badge
                    key={tag}
                    variant='outline'
                    className='hover:bg-primary hover:text-primary-foreground cursor-pointer transition-colors'
                    onClick={() => setBatchTagInput(tag)}
                  >
                    {tag}
                  </Badge>
                ))}
              </div>
            </div>
          )}

          {/* 操作按钮 */}
          <div className='flex justify-end gap-2 pt-2'>
            <Button
              variant='outline'
              onClick={() => setBatchTagDialogOpen(false)}
              disabled={batchUpdateTagMutation.isPending}
            >
              取消
            </Button>
            <Button
              variant={batchTagMode === 'delete' ? 'destructive' : 'default'}
              disabled={
                batchUpdateTagMutation.isPending ||
                (batchTagMode === 'add'
                  ? !batchTagInput.trim()
                  : batchTagMode === 'rename'
                    ? !batchTagSelectedTag ||
                      !batchTagInput.trim() ||
                      batchTagInput.trim() === batchTagSelectedTag
                    : !batchTagSelectedTag)
              }
              onClick={() => {
                const nodeIds = Array.from(selectedNodeIds)
                if (batchTagMode === 'add') {
                  batchUpdateTagMutation.mutate({
                    nodeIds,
                    action: 'add',
                    tag: batchTagInput.trim(),
                  })
                } else if (batchTagMode === 'rename' && batchTagSelectedTag) {
                  batchUpdateTagMutation.mutate({
                    nodeIds,
                    action: 'rename',
                    tag: batchTagInput.trim(),
                    oldTag: batchTagSelectedTag,
                  })
                } else if (batchTagMode === 'delete' && batchTagSelectedTag) {
                  batchUpdateTagMutation.mutate({
                    nodeIds,
                    action: 'delete',
                    tag: batchTagSelectedTag,
                  })
                }
              }}
            >
              {batchUpdateTagMutation.isPending
                ? '处理中...'
                : batchTagMode === 'add'
                  ? '添加'
                  : batchTagMode === 'rename'
                    ? '保存'
                    : '删除'}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
