import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable'
import {
  Table,
  TableHeader,
  TableRow,
  TableHead,
  TableBody,
  TableCell,
} from '@/components/ui/table'
import { ExpandedTabletRow } from '@/components/nodes/expanded-tablet-row'
import { type NodesPage } from '@/components/nodes/use-nodes-page'
import { VirtualTabletRow } from '@/components/nodes/virtual-tablet-row'

/** 平板:展开模式 */
export function ExpandedTabletTable({ page }: { page: NodesPage }) {
  const { paginatedNodes, deferredFilteredNodes } = page
  return (
    <div className='rounded-md border'>
      <SortableContext
        items={paginatedNodes.map((n) => n.id)}
        strategy={verticalListSortingStrategy}
      >
        <Table className='w-full'>
          <TableHeader>
            <TableRow>
              <TableHead style={{ width: '36px' }}></TableHead>
              <TableHead style={{ width: '60px' }}>协议</TableHead>
              <TableHead>节点名称</TableHead>
              <TableHead style={{ width: '100px' }}>标签</TableHead>
              <TableHead style={{ width: '70px' }} className='text-center'>
                配置
              </TableHead>
              <TableHead style={{ width: '70px' }} className='text-center'>
                操作
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {deferredFilteredNodes.length === 0 ? (
              <TableRow>
                <TableCell
                  colSpan={6}
                  className='text-muted-foreground py-8 text-center'
                >
                  没有找到匹配的节点
                </TableCell>
              </TableRow>
            ) : (
              paginatedNodes.map((node) => (
                <ExpandedTabletRow key={node.id} page={page} node={node} />
              ))
            )}
          </TableBody>
        </Table>
      </SortableContext>
    </div>
  )
}

/** 平板:滚动模式 */
export function VirtualTabletTable({ page }: { page: NodesPage }) {
  const {
    tableVirtualListRef,
    deferredFilteredNodes,
    tableVirtualizer,
    paginatedNodes,
  } = page
  return (
    <div className='rounded-md border'>
      <Table className='w-full'>
        <TableHeader>
          <TableRow>
            <TableHead style={{ width: '36px' }}></TableHead>
            <TableHead style={{ width: '60px' }}>协议</TableHead>
            <TableHead>节点名称</TableHead>
            <TableHead style={{ width: '100px' }}>标签</TableHead>
            <TableHead style={{ width: '70px' }} className='text-center'>
              配置
            </TableHead>
            <TableHead style={{ width: '70px' }} className='text-center'>
              操作
            </TableHead>
          </TableRow>
        </TableHeader>
      </Table>
      <div
        ref={tableVirtualListRef}
        className='overflow-auto'
        style={{
          height: 'calc(100vh - 420px)',
          minHeight: '400px',
          contain: 'strict',
          willChange: 'transform',
        }}
      >
        {deferredFilteredNodes.length === 0 ? (
          <div className='text-muted-foreground py-8 text-center'>
            没有找到匹配的节点
          </div>
        ) : (
          <div
            style={{
              height: `${tableVirtualizer.getTotalSize()}px`,
              position: 'relative',
              contain: 'content',
            }}
          >
            {tableVirtualizer.getVirtualItems().map((virtualRow) => {
              const node = paginatedNodes[virtualRow.index]
              if (!node) return null
              return (
                <VirtualTabletRow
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
    </div>
  )
}
