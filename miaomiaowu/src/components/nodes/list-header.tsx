import {
  Pencil,
  Activity,
  Zap,
  Flag,
  Undo2,
  Eye,
  Copy,
  Link2,
  Gauge,
  Loader2,
} from 'lucide-react'
import { toast } from 'sonner'
import ExchangeIcon from '@/assets/icons/exchange.svg'
import IpIcon from '@/assets/icons/ip.svg'
import { api } from '@/lib/api'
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
import { Button } from '@/components/ui/button'
import { CardHeader, CardTitle } from '@/components/ui/card'
import { type NodesPage } from '@/components/nodes/use-nodes-page'

/** 列表标题栏和批量操作按钮 */
export function NodeListHeader({ page }: { page: NodesPage }) {
  const {
    deferredFilteredNodes,
    totalFilteredNodes,
    pageRangeLabel,
    setSpeedDialogOpen,
    setSpeedDialogMin,
    setNodeProbeOpen,
    queryClient,
    externalSyncSelection,
    selectedNodeIds,
    handleAddRegionEmoji,
    addingRegionEmoji,
    displayNodes,
    setBatchRenameText,
    setBatchRenameDialogOpen,
    setBatchTagDialogOpen,
    batchDisableSkipCertMutation,
    realityCandidates,
    setRealityMlkemEnabled,
    setRealityOptionsDialogOpen,
    handleBatchTcping,
    batchTcpingLoading,
    setTempSubSingleNodeId,
    setTempSubUrl,
    setTempSubDialogOpen,
    setSelectedNodeIds,
    savedNodes,
    clearAllMutation,
    handleClearAll,
  } = page
  return (
    <CardHeader>
      <div className='flex flex-col gap-4 md:flex-row md:items-center md:justify-between'>
        <div>
          <CardTitle>
            节点列表 ({deferredFilteredNodes.length})
            {totalFilteredNodes > 0 && (
              <span className='text-muted-foreground ml-2 text-sm font-normal'>
                显示 {pageRangeLabel}
              </span>
            )}
          </CardTitle>
          <p className='text-destructive mt-2 text-sm font-semibold'>
            注意!!! 节点的修改与删除均会同步更新所有订阅{' '}
          </p>
          <p className='text-primary mt-2 flex flex-wrap items-center gap-1 text-xs'>
            <Pencil className='inline h-4 w-4' /> 编辑节点名称，
            <img
              src={ExchangeIcon}
              alt='链式代理'
              className='inline h-4 w-4 [filter:invert(63%)_sepia(45%)_saturate(1068%)_hue-rotate(327deg)_brightness(95%)_contrast(88%)]'
            />{' '}
            创建链式代理，
            <Activity className='inline h-4 w-4' /> 绑定探针，
            <Zap className='inline h-4 w-4' /> TCPing延迟测试，
            <Flag className='inline h-4 w-4' /> 添加地区emoji，
            <img
              src={IpIcon}
              alt='解析IP地址'
              className='inline h-4 w-4 [filter:invert(63%)_sepia(45%)_saturate(1068%)_hue-rotate(327deg)_brightness(95%)_contrast(88%)]'
            />{' '}
            解析IP地址，
            <Undo2 className='inline h-4 w-4' /> 恢复原始域名，
            <Eye className='inline h-4 w-4' /> 查看修改配置，
            <Copy className='inline h-4 w-4' /> 复制URI，
            <Link2 className='inline h-4 w-4' /> 生成临时订阅
          </p>
        </div>
        <div className='flex flex-wrap justify-end gap-2'>
          <Button
            variant='outline'
            size='sm'
            onClick={() => {
              setSpeedDialogOpen(true)
              setSpeedDialogMin(false)
            }}
          >
            <Gauge className='mr-1 size-4' />
            节点测速
          </Button>
          <Button
            variant='outline'
            size='sm'
            onClick={() => setNodeProbeOpen(true)}
          >
            <Activity className='mr-1 size-4' />
            节点探测
          </Button>
          <Button
            variant='outline'
            size='sm'
            onClick={() => {
              toast.promise(
                api.post('/api/admin/sync-external-subscriptions'),
                {
                  loading: '正在同步外部订阅...',
                  success: (response) => {
                    queryClient.invalidateQueries({
                      queryKey: ['nodes'],
                    })
                    return externalSyncSelection.present(response.data)
                      ? '已有节点已更新，请选择新增节点'
                      : response.data.message || '外部订阅同步成功'
                  },
                  error: (error) => error.response?.data?.error || '同步失败',
                }
              )
            }}
          >
            同步外部订阅
          </Button>
          {selectedNodeIds.size > 0 && (
            <>
              <Button
                variant='default'
                size='sm'
                onClick={handleAddRegionEmoji}
                disabled={addingRegionEmoji}
              >
                {addingRegionEmoji
                  ? '添加中...'
                  : `添加emoji (${selectedNodeIds.size})`}
              </Button>
              <Button
                variant='default'
                size='sm'
                onClick={() => {
                  // 按 displayNodes 顺序获取选中节点名称
                  const selectedNodes = displayNodes.filter(
                    (n) => n.isSaved && n.dbId && selectedNodeIds.has(n.dbId)
                  )
                  const names = selectedNodes.map((n) => n.name).join('\n')
                  setBatchRenameText(names)
                  setBatchRenameDialogOpen(true)
                }}
              >
                修改名称 ({selectedNodeIds.size})
              </Button>
              <Button
                variant='default'
                size='sm'
                onClick={() => setBatchTagDialogOpen(true)}
              >
                管理标签 ({selectedNodeIds.size})
              </Button>
              <Button
                variant='outline'
                size='sm'
                disabled={batchDisableSkipCertMutation.isPending}
                onClick={() =>
                  batchDisableSkipCertMutation.mutate(
                    Array.from(selectedNodeIds)
                  )
                }
              >
                关闭证书跳过 ({selectedNodeIds.size})
              </Button>
              <Button
                variant='outline'
                size='sm'
                onClick={() => {
                  if (realityCandidates.length === 0) {
                    toast.info('选中的节点里没有 VLESS REALITY 节点')
                    return
                  }
                  setRealityMlkemEnabled(true)
                  setRealityOptionsDialogOpen(true)
                }}
              >
                REALITY 参数 ({realityCandidates.length})
              </Button>
              <Button
                variant='outline'
                size='sm'
                onClick={handleBatchTcping}
                disabled={batchTcpingLoading}
              >
                {batchTcpingLoading ? (
                  <>
                    <Loader2 className='mr-1 size-4 animate-spin' />
                    测试中...
                  </>
                ) : (
                  <>
                    <Zap className='mr-1 size-4' />
                    TCPing ({selectedNodeIds.size})
                  </>
                )}
              </Button>
              <Button
                variant='secondary'
                size='sm'
                onClick={() => {
                  setTempSubSingleNodeId(null) // 批量模式
                  setTempSubUrl('')
                  setTempSubDialogOpen(true)
                }}
              >
                生成临时订阅 ({selectedNodeIds.size})
              </Button>
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button variant='destructive' size='sm'>
                    批量删除 ({selectedNodeIds.size})
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>确认批量删除节点</AlertDialogTitle>
                    <AlertDialogDescription>
                      确定要删除选中的 {selectedNodeIds.size}{' '}
                      个节点吗？此操作不可撤销。
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>取消</AlertDialogCancel>
                    <AlertDialogAction
                      onClick={() => {
                        // 使用批量删除 API
                        const ids = Array.from(selectedNodeIds)
                        api
                          .post('/api/admin/nodes/batch-delete', {
                            node_ids: ids,
                          })
                          .then((response) => {
                            queryClient.invalidateQueries({
                              queryKey: ['nodes'],
                            })
                            setSelectedNodeIds(new Set())
                            const { deleted, total } = response.data
                            if (deleted === total) {
                              toast.success(`成功删除 ${deleted} 个节点`)
                            } else {
                              toast.success(
                                `成功删除 ${deleted}/${total} 个节点`
                              )
                            }
                          })
                          .catch((error) => {
                            toast.error(
                              error.response?.data?.error || '批量删除失败'
                            )
                          })
                      }}
                    >
                      确认删除
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </>
          )}
          {savedNodes.length > 0 && (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button
                  variant='destructive'
                  size='sm'
                  disabled={clearAllMutation.isPending}
                >
                  {clearAllMutation.isPending ? '清空中...' : '清空所有'}
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>确认清空所有节点</AlertDialogTitle>
                  <AlertDialogDescription>
                    确定要清空所有已保存的节点吗？此操作不可撤销，将删除{' '}
                    {savedNodes.length} 个节点。
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>取消</AlertDialogCancel>
                  <AlertDialogAction onClick={handleClearAll}>
                    清空所有
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          )}
          {/* {savedNodes.length > 0 && (
                      <Button
                        variant='outline'
                        size='sm'
                        onClick={findDuplicateNodes}
                      >
                        删除重复
                      </Button>
                    )} */}
        </div>
      </div>
    </CardHeader>
  )
}
