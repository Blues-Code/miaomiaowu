import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable'
import {
  Table,
  TableHeader,
  TableRow,
  TableHead,
  TableBody,
  TableCell,
} from '@/components/ui/table'
import { ExpandedDesktopRow } from '@/components/nodes/expanded-desktop-row'
import { type NodesPage } from '@/components/nodes/use-nodes-page'
import { VirtualDesktopRow } from '@/components/nodes/virtual-desktop-row'

/** 电脑:展开模式 */
export function ExpandedDesktopTable({ page }: { page: NodesPage }) {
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
              <TableHead style={{ width: '90px' }}>协议</TableHead>
              <TableHead>节点名称</TableHead>
              <TableHead style={{ width: '120px' }}>标签</TableHead>
              <TableHead style={{ width: '280px', maxWidth: '280px' }}>
                服务器地址
              </TableHead>
              <TableHead style={{ width: '80px' }} className='text-center'>
                配置
              </TableHead>
              <TableHead style={{ width: '80px' }} className='text-center'>
                操作
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {deferredFilteredNodes.length === 0 ? (
              <TableRow>
                <TableCell
                  colSpan={7}
                  className='text-muted-foreground py-8 text-center'
                >
                  没有找到匹配的节点
                </TableCell>
              </TableRow>
            ) : (
              paginatedNodes.map((node) => (
                <ExpandedDesktopRow key={node.id} page={page} node={node} />
              ))
            )}
          </TableBody>
        </Table>
      </SortableContext>
    </div>
  )
}

/** 电脑:滚动模式 */
export function VirtualDesktopTable({ page }: { page: NodesPage }) {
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
            <TableHead style={{ width: '90px' }}>协议</TableHead>
            <TableHead>节点名称</TableHead>
            <TableHead style={{ width: '120px' }}>标签</TableHead>
            <TableHead style={{ width: '280px', maxWidth: '280px' }}>
              服务器地址
            </TableHead>
            <TableHead style={{ width: '80px' }} className='text-center'>
              配置
            </TableHead>
            <TableHead style={{ width: '80px' }} className='text-center'>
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
                <VirtualDesktopRow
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
