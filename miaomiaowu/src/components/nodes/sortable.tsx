import React from 'react'
import { useSortable } from '@dnd-kit/sortable'
import { GripVertical } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { TableRow } from '@/components/ui/table'
import { type TempNode } from '@/components/nodes/model'

// 拖拽把手组件
export function DragHandle({
  id,
  size = 'default',
}: {
  id: string
  size?: 'default' | 'large'
}) {
  const { attributes, listeners } = useSortable({ id })

  return (
    <div
      {...attributes}
      {...listeners}
      data-drag-handle
      className={cn(
        'cursor-grab touch-none rounded-md active:cursor-grabbing',
        size === 'large' ? 'hover:bg-accent/80 p-2' : 'p-1'
      )}
    >
      <GripVertical
        className={cn(
          'text-muted-foreground',
          size === 'large' ? 'h-5 w-5' : 'h-4 w-4'
        )}
      />
    </div>
  )
}

// 可拖拽排序的表格行组件
interface SortableTableRowProps {
  id: string
  isSaved: boolean
  isBatchDragging?: boolean
  isSelected?: boolean
  onClick?: (e: React.MouseEvent) => void
  children: React.ReactNode
}

export const SortableTableRow = React.memo(function SortableTableRow({
  id,
  isSaved,
  isBatchDragging,
  isSelected,
  onClick,
  children,
}: SortableTableRowProps) {
  const { setNodeRef, transform, transition, isDragging } = useSortable({
    id,
    disabled: !isSaved, // 只有已保存的节点可以拖拽
    animateLayoutChanges: () => false,
  })

  const batchDragging = Boolean(isBatchDragging && !isDragging)

  const style: React.CSSProperties = {
    transform: transform
      ? `translate3d(${transform.x}px, ${transform.y}px, 0)`
      : undefined,
    transition: isDragging ? undefined : transition,
    opacity: isDragging ? 0.5 : 1,
  }

  return (
    <TableRow
      ref={setNodeRef}
      style={style}
      onClick={onClick}
      className={cn(
        'group/row cursor-pointer',
        isDragging
          ? 'opacity-0'
          : batchDragging
            ? 'bg-primary/10 opacity-30'
            : '',
        isSelected &&
          !isDragging &&
          !batchDragging &&
          'bg-primary/15 ring-primary/50 hover:bg-primary/20 ring-2 ring-inset'
      )}
    >
      {children}
    </TableRow>
  )
})

// 可拖拽排序的移动端卡片组件
interface SortableCardProps {
  id: string
  isSaved: boolean
  isBatchDragging?: boolean
  isSelected?: boolean
  onClick?: (e: React.MouseEvent) => void
  children: React.ReactNode
}

export const SortableCard = React.memo(function SortableCard({
  id,
  isSaved,
  isBatchDragging,
  isSelected,
  onClick,
  children,
}: SortableCardProps) {
  const { setNodeRef, transform, transition, isDragging } = useSortable({
    id,
    disabled: !isSaved,
    animateLayoutChanges: () => false,
  })

  const batchDragging = Boolean(isBatchDragging && !isDragging)

  const style: React.CSSProperties = {
    transform: transform
      ? `translate3d(${transform.x}px, ${transform.y}px, 0)`
      : undefined,
    transition: isDragging ? undefined : transition,
    opacity: isDragging ? 0.5 : 1,
  }

  return (
    <Card
      ref={setNodeRef}
      style={style}
      onClick={onClick}
      className={cn(
        'cursor-pointer overflow-hidden',
        isDragging
          ? 'opacity-0'
          : batchDragging
            ? 'bg-primary/10 opacity-30'
            : '',
        isSelected && !isDragging && !batchDragging && 'bg-accent'
      )}
    >
      {children}
    </Card>
  )
})

// 可拖拽的标签按钮组件
interface SortableTagButtonProps {
  tag: string
  count: number
  isActive: boolean
  onClick: () => void
}

export const SortableTagButton = React.memo(function SortableTagButton({
  tag,
  count,
  isActive,
  onClick,
}: SortableTagButtonProps) {
  const {
    setNodeRef,
    attributes,
    listeners,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: tag,
  })

  const style: React.CSSProperties = {
    transform: transform
      ? `translate3d(${transform.x}px, ${transform.y}px, 0)`
      : undefined,
    transition,
    opacity: isDragging ? 0.5 : 1,
    cursor: 'grab',
  }

  return (
    <Button
      ref={setNodeRef}
      style={style}
      {...attributes}
      {...listeners}
      size='sm'
      variant={isActive ? 'default' : 'outline'}
      onClick={onClick}
      className='touch-none'
    >
      {tag} ({count})
    </Button>
  )
})

// DragOverlay 内容组件
export function DragOverlayContent({
  nodes,
  protocolColors,
}: {
  nodes: TempNode[]
  protocolColors: Record<string, string>
}) {
  if (nodes.length === 0) return null

  if (nodes.length === 1) {
    // 单节点：显示简单的节点卡片
    const node = nodes[0]
    return (
      <div className='bg-background max-w-[300px] min-w-[200px] rounded-md border p-3 shadow-lg'>
        <div className='flex items-center gap-2'>
          <Badge
            variant='secondary'
            className={protocolColors[node.parsed?.type || ''] || ''}
          >
            {node.parsed?.type?.toUpperCase() || 'UNKNOWN'}
          </Badge>
          <span className='truncate font-medium'>{node.name}</span>
        </div>
      </div>
    )
  }

  // 多节点：显示堆叠效果 + 数量标记
  const firstNode = nodes[0]
  return (
    <div className='relative'>
      {/* 底部堆叠效果 */}
      {nodes.length > 2 && (
        <div className='bg-muted absolute top-2 left-2 h-[48px] max-w-[300px] min-w-[200px] rounded-md border p-3 opacity-60 shadow' />
      )}
      <div className='bg-muted absolute top-1 left-1 h-[48px] max-w-[300px] min-w-[200px] rounded-md border p-3 opacity-80 shadow' />

      {/* 主卡片 */}
      <div className='bg-background relative max-w-[300px] min-w-[200px] rounded-md border p-3 shadow-lg'>
        <div className='flex items-center gap-2'>
          <Badge
            variant='secondary'
            className={protocolColors[firstNode.parsed?.type || ''] || ''}
          >
            {firstNode.parsed?.type?.toUpperCase() || 'UNKNOWN'}
          </Badge>
          <span className='truncate font-medium'>{firstNode.name}</span>
        </div>

        {/* 数量标记 */}
        <Badge className='bg-primary text-primary-foreground absolute -top-2 -right-2'>
          {nodes.length} 个节点
        </Badge>
      </div>
    </div>
  )
}
