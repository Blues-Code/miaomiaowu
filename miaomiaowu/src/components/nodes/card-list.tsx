import { DndContext, closestCenter, DragOverlay } from '@dnd-kit/core'
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { createPortal } from 'react-dom'
import { Card, CardContent } from '@/components/ui/card'
import { ExpandedCard } from '@/components/nodes/expanded-card'
import { PROTOCOL_COLORS } from '@/components/nodes/model'
import { DragOverlayContent } from '@/components/nodes/sortable'
import { type NodesPage } from '@/components/nodes/use-nodes-page'
import { VirtualCard } from '@/components/nodes/virtual-card'

/** 手机:展开模式 */
export function ExpandedCardList({ page }: { page: NodesPage }) {
  const {
    sensors,
    handleDragStart,
    handleDragEnd,
    handleDragCancel,
    paginatedNodes,
    deferredFilteredNodes,
    activeId,
    dragOverlayNodes,
  } = page
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onDragCancel={handleDragCancel}
    >
      <SortableContext
        items={paginatedNodes.map((n) => n.id)}
        strategy={verticalListSortingStrategy}
      >
        <div className='space-y-3'>
          {deferredFilteredNodes.length === 0 ? (
            <Card>
              <CardContent className='text-muted-foreground py-8 text-center'>
                没有找到匹配的节点
              </CardContent>
            </Card>
          ) : (
            paginatedNodes.map((node) => (
              <ExpandedCard key={node.id} page={page} node={node} />
            ))
          )}
        </div>
      </SortableContext>
      {createPortal(
        <DragOverlay dropAnimation={null}>
          {activeId && (
            <DragOverlayContent
              nodes={dragOverlayNodes}
              protocolColors={PROTOCOL_COLORS}
            />
          )}
        </DragOverlay>,
        document.body
      )}
    </DndContext>
  )
}

/** 手机:滚动模式 */
export function VirtualCardList({ page }: { page: NodesPage }) {
  const {
    virtualListRef,
    deferredFilteredNodes,
    rowVirtualizer,
    paginatedNodes,
  } = page
  return (
    <div
      ref={virtualListRef}
      className='overflow-auto'
      style={{
        height: 'calc(100vh - 380px)',
        minHeight: '400px',
        contain: 'strict',
        willChange: 'transform',
      }}
    >
      {deferredFilteredNodes.length === 0 ? (
        <Card>
          <CardContent className='text-muted-foreground py-8 text-center'>
            没有找到匹配的节点
          </CardContent>
        </Card>
      ) : (
        <div
          style={{
            height: `${rowVirtualizer.getTotalSize()}px`,
            position: 'relative',
            contain: 'content',
          }}
        >
          {rowVirtualizer.getVirtualItems().map((virtualRow) => {
            const node = paginatedNodes[virtualRow.index]
            if (!node) return null
            return (
              <VirtualCard
                key={node.id}
                page={page}
                virtualRow={virtualRow}
                node={node}
              />
            )
          })}
        </div>
      )}
    </div>
  )
}
