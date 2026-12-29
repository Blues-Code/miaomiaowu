import { DndContext, closestCenter, DragOverlay } from '@dnd-kit/core'
import {
  SortableContext,
  horizontalListSortingStrategy,
} from '@dnd-kit/sortable'
import { ArrowUpDown, EyeOff, Eye, Expand, List } from 'lucide-react'
import { createPortal } from 'react-dom'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { PROTOCOLS } from '@/components/nodes/model'
import { SortableTagButton } from '@/components/nodes/sortable'
import { type NodesPage } from '@/components/nodes/use-nodes-page'

/** 协议、测速状态和标签筛选 */
export function NodeListFilters({ page }: { page: NodesPage }) {
  const {
    selectedProtocol,
    setSelectedProtocol,
    protocolCounts,
    healthCounts,
    listNodes,
    getNodeHealth,
    setSelectedNodeIds,
    setHealthFilter,
    healthFilter,
    tagFilter,
    setTagFilter,
    displayNodes,
    selectedNodeIds,
    tagCounts,
    sensors,
    setDraggingTag,
    handleTagDragEnd,
    sortedTags,
    draggingTag,
    sortMode,
    setSortMode,
    nodeOrderSaveTimerRef,
    updateNodeOrderMutation,
    nodeOrder,
    setHideDialogOpen,
    hiddenCount,
    showHiddenNodes,
    setShowHiddenNodes,
    setRenderMode,
    renderMode,
  } = page
  return (
    <div className='space-y-3'>
      <div>
        <div className='mb-2 text-sm font-medium'>按协议筛选</div>
        <div className='flex flex-wrap gap-2'>
          <Button
            size='sm'
            variant={selectedProtocol === 'all' ? 'default' : 'outline'}
            onClick={() => setSelectedProtocol('all')}
          >
            全部 ({protocolCounts.all})
          </Button>
          {PROTOCOLS.map((protocol) => {
            const count = protocolCounts[protocol] || 0
            if (count === 0) return null
            return (
              <Button
                key={protocol}
                size='sm'
                variant={selectedProtocol === protocol ? 'default' : 'outline'}
                onClick={() => setSelectedProtocol(protocol)}
              >
                {protocol.toUpperCase()} ({count})
              </Button>
            )
          })}
        </div>
      </div>

      {/* 按探测健康度快筛 */}
      <div>
        <div className='mb-2 flex flex-wrap items-center justify-between gap-2'>
          <span className='text-sm font-medium'>按探测健康度快筛</span>
          {healthCounts.failed + healthCounts.slow > 0 && (
            <Button
              size='sm'
              variant='outline'
              className='text-destructive hover:text-destructive h-7 text-xs'
              onClick={() => {
                const badIds = listNodes
                  .filter((n) => n.isSaved && n.dbId)
                  .filter((n) => {
                    const h = getNodeHealth(n)
                    return h === 'failed' || h === 'slow'
                  })
                  .map((n) => n.dbId!)
                setSelectedNodeIds(new Set(badIds))
                setHealthFilter(healthCounts.failed > 0 ? 'failed' : 'slow')
                toast.success(
                  `已勾选 ${badIds.length} 个异常/高延迟节点，可直接批量处理`
                )
              }}
            >
              一键勾选异常节点 ({healthCounts.failed + healthCounts.slow})
            </Button>
          )}
        </div>
        <div className='flex flex-wrap gap-2'>
          {(
            [
              ['all', `全部 (${healthCounts.all})`],
              ['ok', `正常 <500ms (${healthCounts.ok})`],
              ['slow', `高延迟 ≥500ms (${healthCounts.slow})`],
              ['failed', `探测失败 (${healthCounts.failed})`],
              ['untested', `未测速 (${healthCounts.untested})`],
            ] as const
          ).map(([key, label]) => (
            <Button
              key={key}
              size='sm'
              variant={healthFilter === key ? 'default' : 'outline'}
              onClick={() => setHealthFilter(key)}
            >
              {label}
            </Button>
          ))}
        </div>
      </div>

      {/* 标签筛选按钮 - 支持拖拽排序 */}
      <div>
        <div className='mb-2 text-sm font-medium'>
          按标签筛选{' '}
          <span className='text-muted-foreground text-xs'>
            (拖拽标签可排序节点)
          </span>
        </div>
        <div className='flex flex-wrap items-center justify-between gap-2'>
          <div className='flex flex-wrap gap-2'>
            <Button
              size='sm'
              variant={tagFilter === 'all' ? 'default' : 'outline'}
              onClick={() => {
                setTagFilter('all')
                // 计算应该选中的节点
                const nodesToSelect = displayNodes
                  .filter((n) => n.isSaved && n.dbId)
                  .filter(
                    (n) =>
                      selectedProtocol === 'all' ||
                      n.dbNode?.protocol?.toLowerCase() === selectedProtocol
                  )
                const nodeIdsToSelect = new Set(
                  nodesToSelect.map((n) => n.dbId!)
                )

                // 如果当前选中的节点和应该选中的节点完全一致，则取消选中
                const currentIds = Array.from(selectedNodeIds).sort()
                const targetIds = Array.from(nodeIdsToSelect).sort()
                if (
                  tagFilter === 'all' &&
                  currentIds.length === targetIds.length &&
                  currentIds.every((id, i) => id === targetIds[i])
                ) {
                  setSelectedNodeIds(new Set())
                } else {
                  setSelectedNodeIds(nodeIdsToSelect)
                }
              }}
            >
              全部 ({tagCounts.all})
            </Button>
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              onDragStart={(event) => setDraggingTag(event.active.id as string)}
              onDragEnd={handleTagDragEnd}
              onDragCancel={() => setDraggingTag(null)}
            >
              <SortableContext
                items={sortedTags}
                strategy={horizontalListSortingStrategy}
              >
                {sortedTags.map((tag) => (
                  <SortableTagButton
                    key={tag}
                    tag={tag}
                    count={tagCounts[tag]}
                    isActive={tagFilter === tag}
                    onClick={() => {
                      setTagFilter(tag)
                      // 计算应该选中的节点
                      const nodesToSelect = displayNodes
                        .filter(
                          (n) =>
                            n.isSaved && n.dbId && n.dbNode?.tags?.includes(tag)
                        )
                        .filter(
                          (n) =>
                            selectedProtocol === 'all' ||
                            n.dbNode?.protocol?.toLowerCase() ===
                              selectedProtocol
                        )
                      const nodeIdsToSelect = new Set(
                        nodesToSelect.map((n) => n.dbId!)
                      )

                      // 如果当前选中的节点和应该选中的节点完全一致，则取消选中
                      const currentIds = Array.from(selectedNodeIds).sort()
                      const targetIds = Array.from(nodeIdsToSelect).sort()
                      if (
                        tagFilter === tag &&
                        currentIds.length === targetIds.length &&
                        currentIds.every((id, i) => id === targetIds[i])
                      ) {
                        setSelectedNodeIds(new Set())
                      } else {
                        setSelectedNodeIds(nodeIdsToSelect)
                      }
                    }}
                  />
                ))}
              </SortableContext>
              {draggingTag &&
                createPortal(
                  <DragOverlay>
                    <Button
                      size='sm'
                      variant='default'
                      className='opacity-80 shadow-lg'
                    >
                      {draggingTag} ({tagCounts[draggingTag]})
                    </Button>
                  </DragOverlay>,
                  document.body
                )}
            </DndContext>
          </div>
          <div className='flex gap-2'>
            <Button
              variant={sortMode ? 'default' : 'outline'}
              size='sm'
              onClick={() => {
                setSortMode((m) => !m)
                if (sortMode) {
                  setSelectedNodeIds(new Set())
                  // 退出排序模式时，立即保存未提交的排序
                  if (nodeOrderSaveTimerRef.current) {
                    clearTimeout(nodeOrderSaveTimerRef.current)
                    nodeOrderSaveTimerRef.current = null
                    updateNodeOrderMutation.mutate(nodeOrder)
                  }
                }
              }}
            >
              <ArrowUpDown className='mr-1 size-3.5' />
              排序模式
            </Button>
            <Button
              variant='outline'
              size='sm'
              onClick={() => setHideDialogOpen(true)}
            >
              <EyeOff className='mr-1 size-3.5' />
              隐藏节点
            </Button>
            {hiddenCount > 0 && (
              <Button
                variant={showHiddenNodes ? 'default' : 'outline'}
                size='sm'
                onClick={() => setShowHiddenNodes((v) => !v)}
              >
                <Eye className='mr-1 size-3.5' />
                显示已隐藏 ({hiddenCount})
              </Button>
            )}
            <Button
              variant='outline'
              size='sm'
              onClick={() =>
                setRenderMode((m) => (m === 'virtual' ? 'expanded' : 'virtual'))
              }
            >
              {renderMode === 'virtual' ? (
                <>
                  <Expand className='mr-1 size-3.5' />
                  展开模式
                </>
              ) : (
                <>
                  <List className='mr-1 size-3.5' />
                  滚动模式
                </>
              )}
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}
