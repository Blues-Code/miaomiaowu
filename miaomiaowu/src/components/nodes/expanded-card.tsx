import {
  Check,
  X,
  Activity,
  Eye,
  Copy,
  Pencil,
  Loader2,
  Zap,
  Link2,
} from 'lucide-react'
import ExchangeIcon from '@/assets/icons/exchange.svg'
import {
  AlertDialog,
  AlertDialogTrigger,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { CardContent } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
} from '@/components/ui/tooltip'
import { FlagEmojiPicker } from '@/components/flag-emoji-picker'
import { PROTOCOL_COLORS, type DisplayNode } from '@/components/nodes/model'
import { SortableCard, DragHandle } from '@/components/nodes/sortable'
import { type NodesPage } from '@/components/nodes/use-nodes-page'
import { Twemoji } from '@/components/twemoji'

export function ExpandedCard({
  page,
  node,
}: {
  page: NodesPage
  node: DisplayNode
}) {
  const {
    batchDraggingIds,
    selectedNodeIds,
    handleNodeSelect,
    setSelectedNodeIds,
    editingNode,
    handleNameEditChange,
    handleNameEditSubmit,
    handleNameEditCancel,
    isUpdatingNodeName,
    nodeIdToName,
    unbindRelayGroupMutation,
    hiddenBadge,
    setTagManageNodeId,
    setTagManageSelectedTag,
    setTagManageInput,
    setTagManageDialogOpen,
    handleEditClashConfig,
    setClashDialogOpen,
    handleCopyUri,
    isDeletingNode,
    handleDelete,
    handleDeleteTemp,
  } = page
  return (
    <SortableCard
      id={node.id}
      isSaved={node.isSaved}
      isBatchDragging={Boolean(node.dbId && batchDraggingIds.has(node.dbId))}
      isSelected={
        node.isSaved && node.dbId ? selectedNodeIds.has(node.dbId) : false
      }
      onClick={
        node.isSaved && node.dbId
          ? () => handleNodeSelect(node.dbId!)
          : undefined
      }
    >
      <CardContent className='space-y-2 p-3'>
        {/* 头部：协议、节点名称、已保存标签 */}
        <div>
          <div className='mb-1 flex items-center justify-between gap-2'>
            <div className='flex items-center gap-2'>
              {node.isSaved && <DragHandle id={node.id} size='large' />}
              {node.isSaved && node.dbId && (
                <Checkbox
                  className='hidden sm:flex'
                  checked={selectedNodeIds.has(node.dbId)}
                  onCheckedChange={(checked) => {
                    const newSet = new Set(selectedNodeIds)
                    if (checked) {
                      newSet.add(node.dbId!)
                    } else {
                      newSet.delete(node.dbId!)
                    }
                    setSelectedNodeIds(newSet)
                  }}
                />
              )}
              {node.parsed ? (
                <Badge
                  variant='outline'
                  className={
                    node.dbNode?.protocol?.includes('⇋')
                      ? 'border-pink-200 bg-pink-500/10 text-pink-700 dark:border-pink-800 dark:text-pink-300'
                      : PROTOCOL_COLORS[node.parsed.type] || 'bg-gray-500/10'
                  }
                >
                  {node.dbNode?.protocol?.includes('⇋')
                    ? node.dbNode.protocol.toUpperCase()
                    : node.parsed.type.toUpperCase()}
                </Badge>
              ) : (
                <Badge variant='destructive'>解析失败</Badge>
              )}
              {node.isSaved && <Check className='size-4 text-green-600' />}
            </div>
            {/* 编辑、交换和探针绑定按钮 */}
            {editingNode?.id !== node.id && (
              <ExpandedCardActions page={page} node={node} />
            )}
          </div>
          {/* 节点名称 */}
          {editingNode?.id === node.id ? (
            <div
              className='flex items-center gap-1'
              onClick={(e) => e.stopPropagation()}
            >
              <Input
                value={editingNode.value}
                onChange={(event) => handleNameEditChange(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    handleNameEditSubmit(node)
                  } else if (event.key === 'Escape') {
                    event.preventDefault()
                    handleNameEditCancel()
                  }
                }}
                className='h-7 min-w-0 flex-1'
                autoFocus
              />
              <Button
                variant='ghost'
                size='icon'
                className='size-7 shrink-0 text-emerald-600'
                onClick={() => handleNameEditSubmit(node)}
                disabled={node.isSaved ? isUpdatingNodeName : false}
              >
                <Check className='size-3.5' />
              </Button>
              <Button
                variant='ghost'
                size='icon'
                className='text-muted-foreground size-7 shrink-0'
                onClick={handleNameEditCancel}
              >
                <X className='size-3.5' />
              </Button>
            </div>
          ) : (
            <>
              {(() => {
                const chainName = node.dbNode?.chain_proxy_node_id
                  ? nodeIdToName.get(node.dbNode.chain_proxy_node_id)
                  : undefined
                const relayName = node.dbNode?.relay_group_name
                const label = relayName || chainName
                if (!label) return null
                const tip =
                  relayName && node.dbNode?.relay_group_node_ids
                    ? node.dbNode.relay_group_node_ids
                        .map((id) => nodeIdToName.get(id))
                        .filter(Boolean)
                        .join('\n')
                    : (chainName ?? '')
                return (
                  <div
                    className='text-muted-foreground flex max-w-full min-w-0 items-center gap-0.5 overflow-hidden text-[10px] leading-tight'
                    title={tip}
                  >
                    <span className='min-w-0 truncate'>
                      ⬐ {label}
                      {relayName
                        ? ` (${node.dbNode?.relay_group_node_ids?.length ?? 0})`
                        : ''}
                    </span>
                    {relayName && (
                      <button
                        type='button'
                        className='hover:text-destructive shrink-0'
                        title='解除中转组'
                        onClick={(e) => {
                          e.stopPropagation()
                          unbindRelayGroupMutation.mutate(node.dbNode!.id)
                        }}
                      >
                        <X className='size-3' />
                      </button>
                    )}
                  </div>
                )
              })()}
              <div className='truncate text-sm font-medium'>
                <Twemoji>{node.name || '未知'}</Twemoji>
                {hiddenBadge(node)}
              </div>
            </>
          )}
        </div>

        {/* 服务器地址和标签 */}
        <div className='space-y-1.5'>
          {node.parsed && (
            <div className='flex flex-wrap items-center gap-2 text-xs'>
              <span className='text-muted-foreground shrink-0'>地址:</span>
              <span className='font-mono break-all'>
                {node.parsed.server}:{node.parsed.port}
              </span>
              {node.parsed.network && node.parsed.network !== 'tcp' && (
                <Badge variant='outline' className='text-xs'>
                  {node.parsed.network}
                </Badge>
              )}
              {node.parsed.network === 'xhttp' && node.parsed.mode && (
                <Badge variant='outline' className='text-xs'>
                  {node.parsed.mode}
                </Badge>
              )}
            </div>
          )}
          <div className='flex flex-wrap items-center gap-2 text-xs'>
            <span className='text-muted-foreground shrink-0'>标签:</span>
            {(node.isSaved && node.dbNode?.tags?.length
              ? node.dbNode.tags
              : [node.dbNode?.tag || node.tag || '手动输入']
            ).map((t) => (
              <Badge
                key={t}
                variant='secondary'
                className='hover:bg-primary/20 cursor-pointer text-xs transition-colors'
                onClick={(e) => {
                  e.stopPropagation()
                  if (node.isSaved && node.dbNode) {
                    setTagManageNodeId(node.dbNode.id)
                    setTagManageSelectedTag(t)
                    setTagManageInput(t)
                    setTagManageDialogOpen(true)
                  }
                }}
              >
                {t}
              </Badge>
            ))}
            {node.isSaved && node.dbNode?.probe_server && (
              <Badge
                variant='secondary'
                className='flex items-center gap-1 text-xs'
              >
                <Activity className='size-3' />
                {node.dbNode.probe_server}
              </Badge>
            )}
          </div>
        </div>

        {/* 操作按钮组 */}
        <div
          className='flex items-center justify-center gap-2 border-t pt-2'
          onClick={(e) => e.stopPropagation()}
        >
          {node.clash && (
            <Button
              variant='outline'
              size='sm'
              className='flex-1'
              onClick={(e) => {
                e.stopPropagation()
                if (node.isSaved && node.dbNode) {
                  handleEditClashConfig(node.dbNode)
                } else if (!node.isSaved) {
                  handleEditClashConfig(node)
                }
                setClashDialogOpen(true)
              }}
            >
              <Eye className='mr-1 size-4' />
              配置
            </Button>
          )}
          {node.clash && node.isSaved && (
            <Button
              variant='outline'
              size='sm'
              className='flex-1'
              onClick={() => node.isSaved && handleCopyUri(node.dbNode!)}
            >
              <Copy className='mr-1 size-4' />
              复制
            </Button>
          )}
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button
                variant='outline'
                size='sm'
                className='text-destructive hover:text-destructive hover:bg-destructive/10 flex-1'
                disabled={node.isSaved && isDeletingNode}
              >
                删除
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>确认删除</AlertDialogTitle>
                <AlertDialogDescription>
                  确定要删除节点 "{node.name || '未知'}" 吗？
                  {node.isSaved && '此操作不可撤销。'}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>取消</AlertDialogCancel>
                <AlertDialogAction
                  onClick={() =>
                    node.isSaved
                      ? handleDelete(node.dbId)
                      : handleDeleteTemp(node.id)
                  }
                >
                  删除
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </CardContent>
    </SortableCard>
  )
}

function ExpandedCardActions({
  page,
  node,
}: {
  page: NodesPage
  node: DisplayNode
}) {
  const {
    handleNameEditStart,
    isUpdatingNodeName,
    setSourceNodeForExchange,
    setExchangeDialogOpen,
    userConfig,
    setSelectedNodeForProbe,
    setProbeBindingDialogOpen,
    refetchProbeConfig,
    tcpingResults,
    tcpingNodeId,
    handleTcping,
    handleSetNodeFlag,
    handleAddSingleNodeEmoji,
    addingEmojiForNode,
    setTempSubSingleNodeId,
    setTempSubUrl,
    setTempSubDialogOpen,
  } = page
  return (
    <div
      className='flex shrink-0 items-center gap-1'
      onClick={(e) => e.stopPropagation()}
    >
      <Button
        variant='ghost'
        size='icon'
        className='size-7 text-[#d97757] hover:text-[#c66647]'
        onClick={() => handleNameEditStart(node)}
        disabled={node.isSaved ? isUpdatingNodeName : false}
      >
        <Pencil className='size-4' />
      </Button>
      {node.isSaved && node.dbNode && !node.dbNode.protocol.includes('⇋') && (
        <Button
          variant='ghost'
          size='icon'
          className='size-7 text-[#d97757] hover:text-[#c66647]'
          onClick={() => {
            setSourceNodeForExchange(node.dbNode ?? null)
            setExchangeDialogOpen(true)
          }}
        >
          <img
            src={ExchangeIcon}
            alt='交换'
            className='size-4 [filter:invert(63%)_sepia(45%)_saturate(1068%)_hue-rotate(327deg)_brightness(95%)_contrast(88%)]'
          />
        </Button>
      )}
      {userConfig?.enable_probe_binding && node.isSaved && node.dbNode && (
        <Button
          variant='ghost'
          size='icon'
          className='size-7 text-[#d97757] hover:text-[#c66647]'
          onClick={() => {
            setSelectedNodeForProbe(node.dbNode!)
            setProbeBindingDialogOpen(true)
            refetchProbeConfig()
          }}
        >
          <Activity
            className={`size-4 ${node.dbNode.probe_server ? 'text-green-600' : ''}`}
          />
        </Button>
      )}
      {/* TCPing 测试按钮 - 平板视图 */}
      {node.parsed &&
        (() => {
          const nodeKey = node.isSaved ? String(node.dbId) : node.id
          const tcpingResult = tcpingResults[nodeKey]
          const isLoading = tcpingNodeId === nodeKey || tcpingResult?.loading

          // 测试成功后显示延迟数字
          if (tcpingResult?.success && !isLoading) {
            const latencyColor =
              tcpingResult.latency < 100
                ? 'text-green-600 hover:text-green-700'
                : tcpingResult.latency < 200
                  ? 'text-yellow-500 hover:text-yellow-600'
                  : 'text-red-500 hover:text-red-600'
            return (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant='ghost'
                    size='sm'
                    className={`h-7 px-1.5 font-mono text-xs ${latencyColor}`}
                    onClick={() => handleTcping(node)}
                  >
                    {tcpingResult.latency < 1000
                      ? `${Math.round(tcpingResult.latency)}ms`
                      : `${(tcpingResult.latency / 1000).toFixed(1)}s`}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>点击重新测试</TooltipContent>
              </Tooltip>
            )
          }

          // 测试失败显示超时
          if (tcpingResult && !tcpingResult.success && !isLoading) {
            return (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant='ghost'
                    size='sm'
                    className='h-7 px-1.5 font-mono text-xs text-red-500 hover:text-red-600'
                    onClick={() => handleTcping(node)}
                  >
                    超时
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  {tcpingResult.error || '连接失败，点击重试'}
                </TooltipContent>
              </Tooltip>
            )
          }

          // 默认状态或加载中
          return (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant='ghost'
                  size='icon'
                  className='size-7 text-[#d97757] hover:text-[#c66647]'
                  disabled={isLoading}
                  onClick={() => handleTcping(node)}
                >
                  {isLoading ? (
                    <Loader2 className='size-4 animate-spin' />
                  ) : (
                    <Zap className='size-4' />
                  )}
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                {isLoading ? '测试中...' : 'TCPing 测试'}
              </TooltipContent>
            </Tooltip>
          )
        })()}
      {node.isSaved && node.dbNode && (
        <FlagEmojiPicker
          onSelect={(flag) => handleSetNodeFlag(node.dbNode!.id, flag)}
          onAutoDetect={() => handleAddSingleNodeEmoji(node.dbNode!.id)}
          disabled={addingEmojiForNode === node.dbNode!.id}
          loading={addingEmojiForNode === node.dbNode!.id}
        />
      )}
      {node.isSaved && node.dbId && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant='ghost'
              size='icon'
              className='size-7 text-[#d97757] hover:text-[#c66647]'
              onClick={() => {
                setTempSubSingleNodeId(node.dbId!)
                setTempSubUrl('')
                setTempSubDialogOpen(true)
              }}
            >
              <Link2 className='size-4' />
            </Button>
          </TooltipTrigger>
          <TooltipContent>生成临时订阅</TooltipContent>
        </Tooltip>
      )}
    </div>
  )
}
