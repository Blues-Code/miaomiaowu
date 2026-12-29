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
import { type NodesPage } from '@/components/nodes/use-nodes-page'
import { Twemoji } from '@/components/twemoji'

/** 创建链式代理或中转组 */
export function ExchangeDialog({ page }: { page: NodesPage }) {
  const {
    exchangeDialogOpen,
    setExchangeDialogOpen,
    setExchangeFilterText,
    setRelayGroupMode,
    setRelayGroupName,
    setRelayGroupSelectedIds,
    sourceNodeForExchange,
    relayGroupMode,
    relayGroupName,
    savedNodes,
    exchangeFilterText,
    relayGroupSelectedIds,
    createRelayNodeMutation,
    createRelayGroupMutation,
  } = page
  return (
    <Dialog
      open={exchangeDialogOpen}
      onOpenChange={(open) => {
        setExchangeDialogOpen(open)
        if (!open) {
          setExchangeFilterText('')
          setRelayGroupMode(false)
          setRelayGroupName('')
          setRelayGroupSelectedIds(new Set())
        } else if (
          sourceNodeForExchange?.relay_group_name &&
          sourceNodeForExchange?.relay_group_node_ids?.length
        ) {
          setRelayGroupMode(true)
          setRelayGroupName(sourceNodeForExchange.relay_group_name)
          setRelayGroupSelectedIds(
            new Set(sourceNodeForExchange.relay_group_node_ids)
          )
        }
      }}
    >
      <DialogContent className='flex max-h-[80vh] max-w-2xl flex-col'>
        <DialogHeader>
          <DialogTitle>
            <Twemoji>{sourceNodeForExchange?.node_name ?? ''}</Twemoji>
          </DialogTitle>
          <DialogDescription>
            {relayGroupMode
              ? '多选节点组成中转代理组'
              : '选择目标节点创建链式代理'}
          </DialogDescription>
        </DialogHeader>
        <div className='flex shrink-0 border-b'>
          <button
            className={`flex-1 py-1.5 text-center text-sm font-medium transition-colors ${!relayGroupMode ? 'border-primary text-primary border-b-2' : 'text-muted-foreground hover:text-foreground'}`}
            onClick={() => {
              if (relayGroupMode) {
                setRelayGroupMode(false)
                setRelayGroupSelectedIds(new Set())
              }
            }}
          >
            链式代理
          </button>
          <button
            className={`flex-1 py-1.5 text-center text-sm font-medium transition-colors ${relayGroupMode ? 'border-primary text-primary border-b-2' : 'text-muted-foreground hover:text-foreground'}`}
            onClick={() => {
              if (!relayGroupMode) {
                setRelayGroupMode(true)
                if (!relayGroupName) {
                  setRelayGroupName(
                    `${sourceNodeForExchange?.node_name ?? ''}中转`
                  )
                }
              }
            }}
          >
            中转组
          </button>
        </div>
        {relayGroupMode && (
          <div className='shrink-0 space-y-2'>
            {(() => {
              const existingGroups = new Map<string, number[]>()
              for (const n of savedNodes) {
                if (
                  n.relay_group_name &&
                  n.relay_group_node_ids?.length &&
                  n.id !== sourceNodeForExchange?.id
                ) {
                  if (!existingGroups.has(n.relay_group_name)) {
                    existingGroups.set(
                      n.relay_group_name,
                      n.relay_group_node_ids
                    )
                  }
                }
              }
              return existingGroups.size > 0 ? (
                <div className='flex flex-wrap gap-1'>
                  <span className='text-muted-foreground text-xs leading-6'>
                    已有中转组:
                  </span>
                  {Array.from(existingGroups.entries()).map(([name, ids]) => (
                    <Button
                      key={name}
                      variant={relayGroupName === name ? 'default' : 'outline'}
                      size='sm'
                      className='h-6 px-2 text-xs'
                      onClick={() => {
                        setRelayGroupName(name)
                        setRelayGroupSelectedIds(new Set(ids))
                      }}
                    >
                      {name} ({ids.length})
                    </Button>
                  ))}
                </div>
              ) : null
            })()}
            <Input
              placeholder='中转组名称'
              value={relayGroupName}
              onChange={(e) => setRelayGroupName(e.target.value)}
              className='text-sm'
            />
          </div>
        )}
        <div className='shrink-0 space-y-2'>
          <Input
            placeholder='搜索节点名称、协议或标签...'
            value={exchangeFilterText}
            onChange={(e) => setExchangeFilterText(e.target.value)}
            className='text-sm'
          />
          <p className='text-muted-foreground text-xs'>自动排除链式代理节点</p>
        </div>
        <div className='min-h-0 overflow-y-auto py-2'>
          {(() => {
            const filteredNodes = savedNodes
              .filter((node) => node.id !== sourceNodeForExchange?.id)
              .filter((node) => !node.protocol.includes('⇋'))
              .filter((node) => {
                if (!exchangeFilterText.trim()) return true
                const searchText = exchangeFilterText.toLowerCase()
                return (
                  node.node_name.toLowerCase().includes(searchText) ||
                  node.protocol.toLowerCase().includes(searchText) ||
                  node.tags?.some((t) =>
                    t.toLowerCase().includes(searchText)
                  ) ||
                  (node.tag && node.tag.toLowerCase().includes(searchText))
                )
              })

            return filteredNodes.length > 0 ? (
              <div className='space-y-2'>
                {filteredNodes.map((node) => (
                  <Button
                    key={node.id}
                    variant={
                      relayGroupMode && relayGroupSelectedIds.has(node.id)
                        ? 'default'
                        : 'outline'
                    }
                    className='h-auto w-full justify-start py-3 text-left'
                    onClick={() => {
                      if (relayGroupMode) {
                        setRelayGroupSelectedIds((prev) => {
                          const next = new Set(prev)
                          if (next.has(node.id)) {
                            next.delete(node.id)
                          } else {
                            next.add(node.id)
                          }
                          return next
                        })
                      } else if (sourceNodeForExchange) {
                        createRelayNodeMutation.mutate({
                          sourceNode: sourceNodeForExchange,
                          targetNode: node,
                        })
                      }
                    }}
                    disabled={
                      !relayGroupMode && createRelayNodeMutation.isPending
                    }
                  >
                    <div className='flex w-full flex-col items-start gap-2'>
                      <div className='flex w-full flex-wrap items-center gap-2'>
                        {relayGroupMode && (
                          <span
                            className={`flex size-4 shrink-0 items-center justify-center rounded-sm border ${relayGroupSelectedIds.has(node.id) ? 'bg-primary border-primary text-primary-foreground' : 'border-muted-foreground'}`}
                          >
                            {relayGroupSelectedIds.has(node.id) && '✓'}
                          </span>
                        )}
                        <span className='font-medium'>
                          <Twemoji>{node.node_name}</Twemoji>
                        </span>
                        <span className='text-muted-foreground text-xs'>
                          {node.protocol} - {node.original_server}
                        </span>
                      </div>
                      {(node.tags?.length
                        ? node.tags
                        : node.tag
                          ? [node.tag]
                          : []
                      ).map((t) => (
                        <Badge key={t} variant='secondary' className='text-xs'>
                          {t}
                        </Badge>
                      ))}
                    </div>
                  </Button>
                ))}
              </div>
            ) : (
              <div className='text-muted-foreground py-8 text-center text-sm'>
                {exchangeFilterText.trim()
                  ? '未找到匹配的节点'
                  : '暂无可用的节点'}
              </div>
            )
          })()}
        </div>
        {relayGroupMode && (
          <div className='shrink-0 border-t pt-2'>
            <Button
              className='w-full'
              disabled={
                relayGroupSelectedIds.size === 0 ||
                !relayGroupName.trim() ||
                createRelayGroupMutation.isPending
              }
              onClick={() => {
                if (sourceNodeForExchange) {
                  createRelayGroupMutation.mutate({
                    sourceNode: sourceNodeForExchange,
                    groupName: relayGroupName.trim(),
                    nodeIds: Array.from(relayGroupSelectedIds),
                  })
                }
              }}
            >
              {createRelayGroupMutation.isPending
                ? '创建中...'
                : `确认创建中转组 (${relayGroupSelectedIds.size})`}
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
