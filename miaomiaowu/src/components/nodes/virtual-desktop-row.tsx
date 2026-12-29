import { type VirtualItem } from '@tanstack/react-virtual'
import {
  X,
  Check,
  Pencil,
  Eye,
  Copy,
  Link2,
  Undo2,
  Activity,
  Loader2,
  Zap,
} from 'lucide-react'
import ExchangeIcon from '@/assets/icons/exchange.svg'
import IpIcon from '@/assets/icons/ip.svg'
import { cn } from '@/lib/utils'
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
import { Checkbox } from '@/components/ui/checkbox'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '@/components/ui/dropdown-menu'
import {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
} from '@/components/ui/tooltip'
import { FlagEmojiPicker } from '@/components/flag-emoji-picker'
import {
  PROTOCOL_COLORS,
  isIpAddress,
  type DisplayNode,
} from '@/components/nodes/model'
import { type NodesPage } from '@/components/nodes/use-nodes-page'
import { Twemoji } from '@/components/twemoji'

export function VirtualDesktopRow({
  page,
  virtualRow,
  node,
}: {
  page: NodesPage
  virtualRow: VirtualItem
  node: DisplayNode
}) {
  const {
    tableVirtualizer,
    selectedNodeIds,
    handleNodeSelect,
    setSelectedNodeIds,
    nodeIdToName,
    unbindRelayGroupMutation,
    hiddenBadge,
    handleNameEditStart,
    setSourceNodeForExchange,
    setExchangeDialogOpen,
    handleSetNodeFlag,
    handleAddSingleNodeEmoji,
    addingEmojiForNode,
    setTagManageNodeId,
    setTagManageSelectedTag,
    setTagManageInput,
    setTagManageDialogOpen,
    handleEditClashConfig,
    setClashDialogOpen,
    handleCopyUri,
    setTempSubSingleNodeId,
    setTempSubUrl,
    setTempSubDialogOpen,
    isDeletingNode,
    handleDelete,
    handleDeleteTemp,
  } = page
  const { measureElement } = tableVirtualizer
  return (
    <div
      data-index={virtualRow.index}
      ref={measureElement}
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        width: '100%',
        transform: `translateY(${virtualRow.start}px)`,
      }}
      className={cn(
        'hover:bg-muted/50 flex cursor-pointer items-center border-b px-2 py-2',
        node.isSaved &&
          node.dbId &&
          selectedNodeIds.has(node.dbId) &&
          'bg-primary/5'
      )}
      onClick={
        node.isSaved && node.dbId
          ? () => handleNodeSelect(node.dbId!)
          : undefined
      }
    >
      {/* 占位列 */}
      <div style={{ width: '36px' }} className='shrink-0'>
        {node.isSaved && node.dbId && (
          <Checkbox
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
            onClick={(e) => e.stopPropagation()}
          />
        )}
      </div>
      {/* 协议 */}
      <div style={{ width: '90px' }} className='shrink-0'>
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
      </div>
      {/* 节点名称 */}
      <div className='min-w-0 flex-1 px-2'>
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
        <div className='flex min-w-0 items-center gap-2'>
          <span
            className='min-w-0 flex-1 truncate text-sm font-medium'
            title={node.name || '未知'}
          >
            <Twemoji>{node.name || '未知'}</Twemoji>
          </span>
          {node.isSaved && <Check className='size-4 shrink-0 text-green-600' />}
          {hiddenBadge(node)}
          <Button
            variant='ghost'
            size='icon'
            className='size-7 shrink-0 text-[#d97757] hover:text-[#c66647]'
            onClick={(e) => {
              e.stopPropagation()
              handleNameEditStart(node)
            }}
          >
            <Pencil className='size-4' />
          </Button>
          {node.isSaved &&
            node.dbNode &&
            !node.dbNode.protocol.includes('⇋') && (
              <Button
                variant='ghost'
                size='icon'
                className='size-7 shrink-0 text-[#d97757] hover:text-[#c66647]'
                onClick={(e) => {
                  e.stopPropagation()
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
          {node.isSaved && node.dbNode && (
            <FlagEmojiPicker
              onSelect={(flag) => handleSetNodeFlag(node.dbNode!.id, flag)}
              onAutoDetect={() => handleAddSingleNodeEmoji(node.dbNode!.id)}
              disabled={addingEmojiForNode === node.dbNode!.id}
              loading={addingEmojiForNode === node.dbNode!.id}
              className='size-7 shrink-0 text-[#d97757] hover:text-[#c66647]'
              stopPropagation
            />
          )}
        </div>
      </div>
      {/* 标签 */}
      <div
        style={{ width: '120px' }}
        className='flex shrink-0 flex-wrap gap-0.5 px-2'
      >
        {(node.isSaved && node.dbNode?.tags?.length
          ? node.dbNode.tags
          : [node.dbNode?.tag || node.tag || '手动输入']
        ).map((t) => (
          <Badge
            key={t}
            variant='secondary'
            className='hover:bg-primary/20 max-w-full cursor-pointer truncate text-xs transition-colors'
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
      </div>
      {/* 服务器地址 */}
      <div
        style={{
          width: '280px',
          maxWidth: '280px',
        }}
        className='shrink-0 px-2'
        onClick={(e) => e.stopPropagation()}
      >
        {node.parsed ? <VirtualDesktopServer page={page} node={node} /> : '-'}
      </div>
      {/* 配置按钮 */}
      <div
        style={{ width: '80px' }}
        className='shrink-0 text-center'
        onClick={(e) => e.stopPropagation()}
      >
        {node.clash && (
          <div className='flex justify-center gap-1'>
            <Button
              variant='ghost'
              size='icon'
              className='h-7 w-7'
              onClick={() => {
                if (node.isSaved && node.dbNode) {
                  handleEditClashConfig(node.dbNode)
                } else if (!node.isSaved) {
                  handleEditClashConfig(node)
                }
                setClashDialogOpen(true)
              }}
            >
              <Eye className='h-3.5 w-3.5' />
            </Button>
            {node.isSaved && (
              <>
                <Button
                  variant='ghost'
                  size='icon'
                  className='h-7 w-7'
                  onClick={() => handleCopyUri(node.dbNode!)}
                >
                  <Copy className='h-3.5 w-3.5' />
                </Button>
                <Button
                  variant='ghost'
                  size='icon'
                  className='h-7 w-7'
                  title='生成临时订阅'
                  onClick={() => {
                    setTempSubSingleNodeId(node.dbId!)
                    setTempSubUrl('')
                    setTempSubDialogOpen(true)
                  }}
                >
                  <Link2 className='h-3.5 w-3.5' />
                </Button>
              </>
            )}
          </div>
        )}
      </div>
      {/* 操作按钮 */}
      <div
        style={{ width: '80px' }}
        className='shrink-0 text-center'
        onClick={(e) => e.stopPropagation()}
      >
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button
              variant='ghost'
              size='sm'
              className='h-7 text-xs'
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
    </div>
  )
}

/** 服务器地址、解析 IP 和探针 */
function VirtualDesktopServer({
  page,
  node,
}: {
  page: NodesPage
  node: DisplayNode
}) {
  const {
    restoreTempNodeServer,
    ipMenuState,
    setIpMenuState,
    updateNodeServerMutation,
    updateTempNodeServer,
    resolvingIpFor,
    handleResolveIp,
    restoreNodeServerMutation,
    userConfig,
    setSelectedNodeForProbe,
    setProbeBindingDialogOpen,
    refetchProbeConfig,
    tcpingResults,
    tcpingNodeId,
    handleTcping,
  } = page
  if (!node.parsed) return null
  return (
    <div className='flex items-center gap-1'>
      <span className='min-w-0 flex-1 truncate font-mono text-xs'>
        {node.parsed.server}:{node.parsed.port}
      </span>
      {/* IP解析按钮 */}
      {node.parsed?.server &&
        (() => {
          const nodeKey = node.isSaved ? String(node.dbId) : node.id
          const serverIsIp = isIpAddress(node.parsed.server)
          const hasOriginalServer = !node.isSaved && node.originalServer
          if (node.isSaved && serverIsIp) return null
          if (hasOriginalServer) {
            return (
              <Button
                variant='ghost'
                size='sm'
                className='size-6 shrink-0 border border-orange-500/50 p-0 hover:border-orange-500'
                title='恢复原始域名'
                onClick={() => restoreTempNodeServer(node.id)}
              >
                <Undo2 className='size-3 text-orange-500' />
              </Button>
            )
          }
          return ipMenuState?.nodeId === nodeKey ? (
            <DropdownMenu
              open={true}
              onOpenChange={(open) => !open && setIpMenuState(null)}
            >
              <DropdownMenuTrigger asChild>
                <Button
                  variant='ghost'
                  size='sm'
                  className='border-primary/50 hover:border-primary size-6 shrink-0 border p-0'
                  title='选择IP地址'
                >
                  <img
                    src={IpIcon}
                    alt='IP'
                    className='size-3 [filter:invert(63%)_sepia(45%)_saturate(1068%)_hue-rotate(327deg)_brightness(95%)_contrast(88%)]'
                  />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align='start'>
                {ipMenuState.ips.map((ip) => (
                  <DropdownMenuItem
                    key={ip}
                    onClick={() => {
                      if (node.isSaved && node.dbId) {
                        updateNodeServerMutation.mutate({
                          nodeId: node.dbId,
                          server: ip,
                        })
                      } else {
                        updateTempNodeServer(node.id, ip)
                        setIpMenuState(null)
                      }
                    }}
                  >
                    <span className='font-mono'>{ip}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <Button
              variant='ghost'
              size='sm'
              className='border-primary/50 hover:border-primary size-6 shrink-0 border p-0'
              title='解析IP地址'
              disabled={resolvingIpFor === nodeKey}
              onClick={() => handleResolveIp(node)}
            >
              <img
                src={IpIcon}
                alt='IP'
                className='size-3 [filter:invert(63%)_sepia(45%)_saturate(1068%)_hue-rotate(327deg)_brightness(95%)_contrast(88%)]'
              />
            </Button>
          )
        })()}
      {/* 恢复原始域名 */}
      {node.isSaved && node.dbNode?.original_server && (
        <Button
          variant='ghost'
          size='sm'
          className='border-primary/50 hover:border-primary size-6 shrink-0 border p-0'
          title='恢复原始域名'
          disabled={restoreNodeServerMutation.isPending}
          onClick={() => restoreNodeServerMutation.mutate(node.dbId)}
        >
          <Undo2 className='size-3' />
        </Button>
      )}
      {/* 探针绑定 */}
      {userConfig?.enable_probe_binding && node.isSaved && node.dbNode && (
        <Button
          variant='ghost'
          size='sm'
          className='border-primary/50 hover:border-primary size-6 shrink-0 border p-0'
          title={
            node.dbNode.probe_server
              ? `当前绑定: ${node.dbNode.probe_server}`
              : '绑定探针服务器'
          }
          onClick={() => {
            setSelectedNodeForProbe(node.dbNode!)
            setProbeBindingDialogOpen(true)
            refetchProbeConfig()
          }}
        >
          <Activity
            className={`size-3 ${node.dbNode.probe_server ? 'text-green-600' : 'text-[#d97757]'}`}
          />
        </Button>
      )}
      {/* TCPing */}
      {node.parsed &&
        (() => {
          const nodeKey = node.isSaved ? String(node.dbId) : node.id
          const tcpingResult = tcpingResults[nodeKey]
          const isLoading = tcpingNodeId === nodeKey || tcpingResult?.loading
          if (tcpingResult?.success && !isLoading) {
            const latencyColor =
              tcpingResult.latency < 100
                ? 'border-green-500/50 text-green-600'
                : tcpingResult.latency < 200
                  ? 'border-yellow-500/50 text-yellow-500'
                  : 'border-red-500/50 text-red-500'
            return (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant='ghost'
                    size='sm'
                    className={`h-5 shrink-0 border px-1 font-mono text-xs ${latencyColor}`}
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
          if (tcpingResult && !tcpingResult.success && !isLoading) {
            return (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant='ghost'
                    size='sm'
                    className='h-5 shrink-0 border border-red-500/50 px-1 font-mono text-xs text-red-500'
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
          return (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant='ghost'
                  size='sm'
                  className='border-primary/50 hover:border-primary size-6 shrink-0 border p-0'
                  disabled={isLoading}
                  onClick={() => handleTcping(node)}
                >
                  {isLoading ? (
                    <Loader2 className='text-primary size-3 animate-spin' />
                  ) : (
                    <Zap className='size-3 text-[#d97757]' />
                  )}
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                {isLoading ? '测试中...' : 'TCPing 测试'}
              </TooltipContent>
            </Tooltip>
          )
        })()}
    </div>
  )
}
