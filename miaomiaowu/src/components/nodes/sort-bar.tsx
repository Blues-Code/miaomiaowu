import {
  ArrowUpToLine,
  ArrowUp,
  ArrowDown,
  ArrowDownToLine,
  X,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
} from '@/components/ui/tooltip'
import { type NodesPage } from '@/components/nodes/use-nodes-page'

/** 排序模式下移动选中节点 */
export function SortBar({ page }: { page: NodesPage }) {
  const { selectedNodeIds, handleMoveNodes, setSortMode, setSelectedNodeIds } =
    page
  return (
    <div className='bg-background/95 fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 items-center gap-3 rounded-lg border px-4 py-2 shadow-lg backdrop-blur'>
      <span className='text-muted-foreground text-sm whitespace-nowrap'>
        已选 {selectedNodeIds.size} 个节点
      </span>
      <div className='flex items-center gap-0.5 rounded-md border px-0.5'>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant='ghost'
              size='icon'
              className='h-8 w-8'
              onClick={() => handleMoveNodes('top')}
            >
              <ArrowUpToLine className='size-4' />
            </Button>
          </TooltipTrigger>
          <TooltipContent side='top'>置顶</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant='ghost'
              size='icon'
              className='h-8 w-8'
              onClick={() => handleMoveNodes('up')}
            >
              <ArrowUp className='size-4' />
            </Button>
          </TooltipTrigger>
          <TooltipContent side='top'>上移</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant='ghost'
              size='icon'
              className='h-8 w-8'
              onClick={() => handleMoveNodes('down')}
            >
              <ArrowDown className='size-4' />
            </Button>
          </TooltipTrigger>
          <TooltipContent side='top'>下移</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant='ghost'
              size='icon'
              className='h-8 w-8'
              onClick={() => handleMoveNodes('bottom')}
            >
              <ArrowDownToLine className='size-4' />
            </Button>
          </TooltipTrigger>
          <TooltipContent side='top'>置底</TooltipContent>
        </Tooltip>
      </div>
      <Button
        variant='ghost'
        size='icon'
        className='text-muted-foreground h-8 w-8'
        onClick={() => {
          setSortMode(false)
          setSelectedNodeIds(new Set())
        }}
      >
        <X className='size-4' />
      </Button>
    </div>
  )
}
