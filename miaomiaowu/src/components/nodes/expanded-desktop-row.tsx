import {
  Check,
  X,
  Pencil,
  Activity,
  Undo2,
  Loader2,
  Zap,
  Eye,
  Copy,
  Link2,
} from 'lucide-react'
import ExchangeIcon from '@/assets/icons/exchange.svg'
import IpIcon from '@/assets/icons/ip.svg'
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
import {
  Dialog,
  DialogTrigger,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { TableCell } from '@/components/ui/table'
import { Textarea } from '@/components/ui/textarea'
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
import { SortableTableRow, DragHandle } from '@/components/nodes/sortable'
import { type NodesPage } from '@/components/nodes/use-nodes-page'
import { Twemoji } from '@/components/twemoji'

export function ExpandedDesktopRow({
  page,
  node,
}: {
  page: NodesPage
  node: DisplayNode
}) {
  const {
    batchDraggingIds,
    selectedNodeIds,
    handleRowClick,
    editingNode,
    handleNameEditChange,
    handleNameEditSubmit,
    handleNameEditCancel,
    isUpdatingNodeName,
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
    isDeletingNode,
    handleDelete,
    handleDeleteTemp,
  } = page
  return (
    <SortableTableRow
      id={node.id}
      isSaved={node.isSaved}
      isBatchDragging={Boolean(node.dbId && batchDraggingIds.has(node.dbId))}
      isSelected={
        node.isSaved && node.dbId ? selectedNodeIds.has(node.dbId) : false
      }
      onClick={
        node.isSaved && node.dbId
          ? (e) => handleRowClick(e, node.dbId)
          : undefined
      }
    >
      <TableCell className='w-9 px-2'>
        {node.isSaved && <DragHandle id={node.id} />}
      </TableCell>
      <TableCell>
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
      </TableCell>
      <TableCell className='max-w-[300px] min-w-[200px] font-medium'>
        {editingNode?.id === node.id ? (
          <div className='flex items-center gap-1'>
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
          <div className='min-w-0'>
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
                className='min-w-0 flex-1 truncate'
                title={node.name || '未知'}
              >
                <Twemoji>{node.name || '未知'}</Twemoji>
              </span>
              {node.isSaved && (
                <Check className='size-4 shrink-0 text-green-600' />
              )}
              {hiddenBadge(node)}
              <Button
                variant='ghost'
                size='icon'
                className='size-7 shrink-0 text-[#d97757] hover:text-[#c66647]'
                onClick={() => handleNameEditStart(node)}
                disabled={node.isSaved ? isUpdatingNodeName : false}
              >
                <Pencil className='size-4' />
              </Button>
              {node.isSaved &&
                node.dbNode &&
                !node.dbNode.protocol.includes('⇋') && (
                  <Button
                    variant='ghost'
                    size='icon'
                    className='text-muted-foreground hover:text-foreground size-7 shrink-0'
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
              {node.isSaved && node.dbNode && (
                <FlagEmojiPicker
                  onSelect={(flag) => handleSetNodeFlag(node.dbNode!.id, flag)}
                  onAutoDetect={() => handleAddSingleNodeEmoji(node.dbNode!.id)}
                  disabled={addingEmojiForNode === node.dbNode!.id}
                  loading={addingEmojiForNode === node.dbNode!.id}
                  className='size-7 shrink-0 text-[#d97757] hover:text-[#c66647]'
                />
              )}
            </div>
          </div>
        )}
      </TableCell>
      <TableCell>
        <div className='flex flex-wrap gap-1'>
          {(node.isSaved && node.dbNode?.tags?.length
            ? node.dbNode.tags
            : [node.dbNode?.tag || node.tag || '手动输入']
          ).map((t) => (
            <Badge
              key={t}
              variant='secondary'
              className='hover:bg-primary/20 max-w-[120px] cursor-pointer truncate text-xs transition-colors'
              title={t}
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
      </TableCell>
      <TableCell style={{ maxWidth: '280px' }}>
        <ExpandedDesktopServer page={page} node={node} />
      </TableCell>
      <TableCell className='text-center'>
        {node.clash ? (
          <ExpandedDesktopActions page={page} node={node} />
        ) : (
          <span className='text-muted-foreground text-xs'>-</span>
        )}
      </TableCell>
      <TableCell className='text-center'>
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button
              variant='ghost'
              size='sm'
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
      </TableCell>
    </SortableTableRow>
  )
}

/** 服务器地址、解析 IP 和探针 */
function ExpandedDesktopServer({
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
    <div className='text-muted-foreground text-sm'>
      {node.parsed ? (
        <div className='flex min-w-0 items-center gap-2'>
          <div className='min-w-0 flex-1'>
            <div
              className='truncate font-mono'
              title={`${node.parsed.server}:${node.parsed.port}`}
            >
              {node.parsed.server}:{node.parsed.port}
            </div>
            {node.parsed.network && node.parsed.network !== 'tcp' && (
              <div className='mt-1 flex items-center gap-1 text-xs'>
                <Badge variant='outline' className='text-xs'>
                  {node.parsed.network}
                </Badge>
                {node.parsed.network === 'xhttp' && node.parsed.mode && (
                  <Badge variant='outline' className='text-xs'>
                    {node.parsed.mode}
                  </Badge>
                )}
              </div>
            )}
          </div>
          {node.parsed?.server &&
            (() => {
              const nodeKey = node.isSaved ? String(node.dbId) : node.id
              const serverIsIp = isIpAddress(node.parsed.server)
              const hasOriginalServer = !node.isSaved && node.originalServer

              // 已保存的节点且服务器地址已经是IP，不显示按钮
              if (node.isSaved && serverIsIp) {
                return null
              }

              // 未保存的节点且有原始服务器地址，显示回退按钮
              if (hasOriginalServer) {
                return (
                  <Button
                    variant='ghost'
                    size='sm'
                    className='size-6 shrink-0 border border-orange-500/50 p-0 hover:border-orange-500'
                    title='恢复原始域名'
                    onClick={() => restoreTempNodeServer(node.id)}
                  >
                    <Undo2 className='size-4 text-orange-500' />
                  </Button>
                )
              }

              // 显示IP解析菜单或按钮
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
                        className='size-4 [filter:invert(63%)_sepia(45%)_saturate(1068%)_hue-rotate(327deg)_brightness(95%)_contrast(88%)]'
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
                    className='size-4 [filter:invert(63%)_sepia(45%)_saturate(1068%)_hue-rotate(327deg)_brightness(95%)_contrast(88%)]'
                  />
                </Button>
              )
            })()}
          {node.isSaved && node.dbNode?.original_server && (
            <Button
              variant='ghost'
              size='sm'
              className='border-primary/50 hover:border-primary ml-1 size-6 shrink-0 border p-0'
              title='恢复原始域名'
              disabled={restoreNodeServerMutation.isPending}
              onClick={() => restoreNodeServerMutation.mutate(node.dbId)}
            >
              <Undo2 className='size-3' />
            </Button>
          )}
          {userConfig?.enable_probe_binding && node.isSaved && node.dbNode && (
            <Button
              variant='ghost'
              size='sm'
              className='border-primary/50 hover:border-primary ml-1 size-6 shrink-0 border p-0'
              title={
                node.dbNode.probe_server
                  ? `当前绑定: ${node.dbNode.probe_server}`
                  : '绑定探针服务器'
              }
              onClick={() => {
                setSelectedNodeForProbe(node.dbNode!)
                setProbeBindingDialogOpen(true)
                refetchProbeConfig() // 打开对话框时查询探针配置
              }}
            >
              <Activity
                className={`size-4 ${node.dbNode.probe_server ? 'text-green-600' : 'text-[#d97757]'}`}
              />
            </Button>
          )}
          {/* TCPing 测试按钮 */}
          {node.parsed &&
            (() => {
              const nodeKey = node.isSaved ? String(node.dbId) : node.id
              const tcpingResult = tcpingResults[nodeKey]
              const isLoading =
                tcpingNodeId === nodeKey || tcpingResult?.loading

              // 测试成功后显示延迟数字
              if (tcpingResult?.success && !isLoading) {
                const latencyColor =
                  tcpingResult.latency < 100
                    ? 'border-green-500/50 hover:border-green-500 text-green-600'
                    : tcpingResult.latency < 200
                      ? 'border-orange-500/50 hover:border-orange-500 text-orange-500'
                      : 'border-red-500/50 hover:border-red-500 text-red-500'
                return (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        variant='ghost'
                        size='sm'
                        className={`ml-1 h-6 shrink-0 border px-1.5 font-mono text-xs ${latencyColor}`}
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
                        className='ml-1 h-6 shrink-0 border border-red-500/50 px-1.5 font-mono text-xs text-red-500 hover:border-red-500'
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
                      size='sm'
                      className='border-primary/50 hover:border-primary ml-1 size-6 shrink-0 border p-0'
                      disabled={isLoading}
                      onClick={() => handleTcping(node)}
                    >
                      {isLoading ? (
                        <Loader2 className='text-primary size-3.5 animate-spin' />
                      ) : (
                        <Zap className='size-3.5 text-[#d97757]' />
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
      ) : (
        '-'
      )}
    </div>
  )
}

function ExpandedDesktopActions({
  page,
  node,
}: {
  page: NodesPage
  node: DisplayNode
}) {
  const {
    clashDialogOpen,
    editingClashConfig,
    setClashDialogOpen,
    setEditingClashConfig,
    setClashConfigError,
    setJsonErrorLines,
    handleEditClashConfig,
    configFormat,
    handleConfigFormatChange,
    jsonErrorLines,
    handleClashConfigChange,
    clashConfigError,
    handleSaveClashConfig,
    updateClashConfigMutation,
    handleCopyUri,
    setTempSubSingleNodeId,
    setTempSubUrl,
    setTempSubDialogOpen,
  } = page
  return (
    <div className='flex justify-center gap-1'>
      <Dialog
        open={
          clashDialogOpen &&
          ((node.isSaved && editingClashConfig?.nodeId === node.dbNode?.id) ||
            (!node.isSaved && editingClashConfig?.nodeId === -1))
        }
        onOpenChange={(open) => {
          setClashDialogOpen(open)
          if (!open) {
            // Dialog关闭后清理状态
            setTimeout(() => {
              setEditingClashConfig(null)
              setClashConfigError('')
              setJsonErrorLines([])
            }, 150) // 等待关闭动画完成
          }
        }}
      >
        <DialogTrigger asChild>
          <Button
            variant='ghost'
            size='icon'
            className='h-8 w-8'
            onClick={() => {
              if (node.isSaved && node.dbNode) {
                handleEditClashConfig(node.dbNode)
              } else if (!node.isSaved) {
                handleEditClashConfig(node)
              }
            }}
          >
            <Eye className='h-4 w-4' />
          </Button>
        </DialogTrigger>
        <DialogContent className='flex max-h-[80vh] max-w-4xl flex-col sm:max-w-4xl'>
          <DialogHeader>
            <DialogTitle>
              Clash 配置详情
              {editingClashConfig?.nodeId === -1 ? '（仅查看）' : ''}
            </DialogTitle>
            <DialogDescription>
              <Twemoji>{node.name || '未知'}</Twemoji>
              {editingClashConfig?.nodeId === -1 && ' - 保存节点后可编辑配置'}
            </DialogDescription>
          </DialogHeader>
          <div className='mt-4 flex min-h-0 flex-1 flex-col gap-3'>
            <div className='flex gap-1'>
              <Button
                variant={configFormat === 'json' ? 'default' : 'outline'}
                size='sm'
                className='h-7 px-3 text-xs'
                onClick={() => handleConfigFormatChange('json')}
              >
                JSON
              </Button>
              <Button
                variant={configFormat === 'yaml' ? 'default' : 'outline'}
                size='sm'
                className='h-7 px-3 text-xs'
                onClick={() => handleConfigFormatChange('yaml')}
              >
                YAML
              </Button>
            </div>
            <div className='bg-muted flex flex-1 overflow-auto rounded border'>
              {/* 行号列 */}
              <div className='bg-muted-foreground/10 text-muted-foreground flex flex-col px-2 py-3 text-right font-mono text-xs select-none'>
                {editingClashConfig?.config.split('\n').map((_, i) => {
                  const lineNum = i + 1
                  const isErrorLine = jsonErrorLines.includes(lineNum)
                  return (
                    <div
                      key={i}
                      className={`h-5 leading-5 ${isErrorLine ? 'bg-destructive/20 text-destructive font-bold' : ''}`}
                    >
                      {lineNum}
                    </div>
                  )
                })}
              </div>
              {/* 文本编辑区 */}
              <Textarea
                value={editingClashConfig?.config || ''}
                onChange={(e) => handleClashConfigChange(e.target.value)}
                className='min-h-[400px] flex-1 resize-none rounded-none border-0 font-mono text-xs leading-5 focus-visible:ring-0'
                placeholder={
                  configFormat === 'yaml'
                    ? '输入 YAML 配置...'
                    : '输入 JSON 配置...'
                }
                readOnly={editingClashConfig?.nodeId === -1}
              />
            </div>
            {clashConfigError && (
              <div className='text-destructive bg-destructive/10 rounded p-2 text-xs'>
                {clashConfigError}
              </div>
            )}
            <div className='flex justify-end gap-2'>
              <Button
                variant='outline'
                size='sm'
                onClick={() => setClashDialogOpen(false)}
              >
                {editingClashConfig?.nodeId === -1 ? '关闭' : '取消'}
              </Button>
              {editingClashConfig?.nodeId !== -1 && (
                <Button
                  size='sm'
                  onClick={handleSaveClashConfig}
                  disabled={
                    !!clashConfigError || updateClashConfigMutation.isPending
                  }
                >
                  {updateClashConfigMutation.isPending ? '保存中...' : '保存'}
                </Button>
              )}
            </div>
          </div>
        </DialogContent>
      </Dialog>
      <Button
        variant='ghost'
        size='icon'
        className='h-8 w-8'
        title='复制 URI'
        onClick={() => node.isSaved && handleCopyUri(node.dbNode!)}
      >
        <Copy className='h-4 w-4' />
      </Button>
      <Button
        variant='ghost'
        size='icon'
        className='h-8 w-8'
        title='生成临时订阅'
        onClick={() => {
          if (node.isSaved && node.dbId) {
            setTempSubSingleNodeId(node.dbId)
            setTempSubUrl('')
            setTempSubDialogOpen(true)
          }
        }}
      >
        <Link2 className='h-4 w-4' />
      </Button>
    </div>
  )
}
