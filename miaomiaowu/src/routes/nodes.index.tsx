import { createFileRoute, redirect } from '@tanstack/react-router'
import { DndContext, closestCenter, DragOverlay } from '@dnd-kit/core'
import { Loader2, Gauge } from 'lucide-react'
import { createPortal } from 'react-dom'
import { toast } from 'sonner'
import { useAuthStore } from '@/stores/auth-store'
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog'
import { ExternalSyncNodeDialog } from '@/components/external-sync-node-dialog'
import { HideNodesDialog } from '@/components/hide-nodes-dialog'
import { NodeProbeDialog } from '@/components/node-probe-dialog'
import { BatchRenameDialog } from '@/components/nodes/batch-rename-dialog'
import { ExpandedCardList, VirtualCardList } from '@/components/nodes/card-list'
import { ClashConfigDialog } from '@/components/nodes/clash-config-dialog'
import {
  ExpandedDesktopTable,
  VirtualDesktopTable,
} from '@/components/nodes/desktop-tables'
import { DuplicateDialog } from '@/components/nodes/duplicate-dialog'
import { ExchangeDialog } from '@/components/nodes/exchange-dialog'
import { ImportCard } from '@/components/nodes/import-card'
import { NodeListFilters } from '@/components/nodes/list-filters'
import { NodeListHeader } from '@/components/nodes/list-header'
import { PROTOCOL_COLORS } from '@/components/nodes/model'
import { NodeListPagination } from '@/components/nodes/pagination'
import { ProbeBindingDialog } from '@/components/nodes/probe-binding-dialog'
import { RealityOptionsDialog } from '@/components/nodes/reality-options-dialog'
import { SortBar } from '@/components/nodes/sort-bar'
import { DragOverlayContent } from '@/components/nodes/sortable'
import {
  ExpandedTabletTable,
  VirtualTabletTable,
} from '@/components/nodes/tablet-tables'
import { TagManageDialog, BatchTagDialog } from '@/components/nodes/tag-dialogs'
import { TempSubscriptionDialog } from '@/components/nodes/temp-subscription-dialog'
import { useNodesPage } from '@/components/nodes/use-nodes-page'
import { SpeedTestDialog } from '@/components/speedtest-dialog'

// @ts-ignore - retained simple route definition
export const Route = createFileRoute('/nodes/')({
  validateSearch: (search: Record<string, unknown>) => ({
    action: search.action as string | undefined,
  }),
  beforeLoad: () => {
    if (!useAuthStore.getState().auth.signedIn) {
      throw redirect({ to: '/' })
    }
  },
  component: NodesPage,
})

function NodesPage() {
  const page = useNodesPage()
  const {
    displayNodes,
    isReorderingByTag,
    totalFilteredNodes,
    nodePage,
    nodePageSize,
    totalNodePages,
    setNodePage,
    setNodePageSize,
    isTablet,
    renderMode,
    sensors,
    handleDragStart,
    handleDragEnd,
    handleDragCancel,
    isDesktop,
    activeId,
    dragOverlayNodes,
    isClashDraftRecoveryOpen,
    setIsClashDraftRecoveryOpen,
    handleDiscardClashDraft,
    handleRecoverClashDraft,
    uriDialogOpen,
    setUriDialogOpen,
    uriContent,
    sortMode,
    selectedNodeIds,
    nodeProbeOpen,
    setNodeProbeOpen,
    hideDialogOpen,
    setHideDialogOpen,
    hiddenNodeIds,
    saveHiddenNodes,
    speedDialogOpen,
    speedDialogMin,
    setSpeedDialogMin,
    setSpeedDialogOpen,
    savedNodes,
    externalSyncSelection,
  } = page

  return (
    <div className='bg-background min-h-svh'>
      <main className='mx-auto w-full max-w-7xl px-4 py-8 pt-24 sm:px-6'>
        <section className='space-y-4'>
          <div>
            <h1 className='text-3xl font-semibold tracking-tight'>节点管理</h1>
            <p className='text-muted-foreground mt-2'>
              输入代理节点信息，每行一个节点，支持
              VMess、VLESS、Trojan、Shadowsocks、Hysteria、Socks、TUIC、AnyTLS、WireGuard、Snell
              协议。
            </p>
          </div>

          <ImportCard page={page} />

          {displayNodes.length > 0 && (
            <Card>
              <NodeListHeader page={page} />
              <CardContent className='space-y-4'>
                {/* 协议筛选按钮 */}
                <NodeListFilters page={page} />

                {/* 节点列表区域 - 包含Loading overlay */}
                <div className='relative'>
                  {/* Loading Overlay */}
                  {isReorderingByTag && (
                    <div className='bg-background/80 absolute inset-0 z-50 flex items-start justify-center rounded-md pt-8 backdrop-blur-sm'>
                      <div className='bg-background/95 flex items-center gap-2 rounded-md border px-4 py-2 shadow-lg'>
                        <Loader2 className='text-primary size-5 animate-spin' />
                        <span className='text-muted-foreground text-sm'>
                          正在重新排序节点...
                        </span>
                      </div>
                    </div>
                  )}

                  <NodeListPagination
                    position='top'
                    total={totalFilteredNodes}
                    page={nodePage}
                    pageSize={nodePageSize}
                    totalPages={totalNodePages}
                    onPageChange={setNodePage}
                    onPageSizeChange={(size) => {
                      setNodePageSize(size)
                      setNodePage(1)
                    }}
                  />

                  {/* 移动端卡片视图 (<768px) */}
                  {!isTablet && renderMode === 'expanded' && (
                    <ExpandedCardList page={page} />
                  )}

                  {/* 移动端虚拟滚动模式 (<768px) */}
                  {!isTablet && renderMode === 'virtual' && (
                    <VirtualCardList page={page} />
                  )}

                  {/* 平板端和桌面端共享 DndContext */}
                  <DndContext
                    sensors={sensors}
                    collisionDetection={closestCenter}
                    onDragStart={handleDragStart}
                    onDragEnd={handleDragEnd}
                    onDragCancel={handleDragCancel}
                  >
                    {/* 平板端表格视图 - 展开模式 (768-1024px) */}
                    {isTablet && !isDesktop && renderMode === 'expanded' && (
                      <ExpandedTabletTable page={page} />
                    )}

                    {/* 平板端表格视图 - 虚拟滚动模式 (768-1024px) */}
                    {isTablet && !isDesktop && renderMode === 'virtual' && (
                      <VirtualTabletTable page={page} />
                    )}

                    {/* 桌面端表格视图 - 展开模式 (>=1024px) */}
                    {isDesktop && renderMode === 'expanded' && (
                      <ExpandedDesktopTable page={page} />
                    )}

                    {/* 桌面端表格视图 - 虚拟滚动模式 (>=1024px) */}
                    {isDesktop && renderMode === 'virtual' && (
                      <VirtualDesktopTable page={page} />
                    )}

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

                  <NodeListPagination
                    position='bottom'
                    total={totalFilteredNodes}
                    page={nodePage}
                    pageSize={nodePageSize}
                    totalPages={totalNodePages}
                    onPageChange={setNodePage}
                    onPageSizeChange={(size) => {
                      setNodePageSize(size)
                      setNodePage(1)
                    }}
                  />
                </div>
              </CardContent>
            </Card>
          )}
        </section>
      </main>

      {/* Clash 配置对话框 - 独立于表格，供移动端和平板端使用 */}
      <ClashConfigDialog page={page} />

      {/* Clash 配置草稿恢复对话框 */}
      <AlertDialog
        open={isClashDraftRecoveryOpen}
        onOpenChange={setIsClashDraftRecoveryOpen}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>恢复本地缓存</AlertDialogTitle>
            <AlertDialogDescription>
              检测到未保存的本地缓存，是否恢复？
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={handleDiscardClashDraft}>
              放弃
            </AlertDialogCancel>
            <AlertDialogAction onClick={handleRecoverClashDraft}>
              恢复
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 探针绑定对话框 */}
      <ProbeBindingDialog page={page} />

      {/* URI 手动复制对话框 */}
      <Dialog open={uriDialogOpen} onOpenChange={setUriDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>手动复制 URI</DialogTitle>
            <DialogDescription>
              自动复制失败，请手动复制下方的 URI
            </DialogDescription>
          </DialogHeader>
          <div className='space-y-4 py-4'>
            <div className='bg-muted rounded-md p-3'>
              <code className='text-xs break-all'>{uriContent}</code>
            </div>
            <div className='flex justify-end gap-2'>
              <Button variant='outline' onClick={() => setUriDialogOpen(false)}>
                关闭
              </Button>
              <Button
                onClick={() => {
                  navigator.clipboard
                    .writeText(uriContent)
                    .then(() => {
                      toast.success('URI 已复制到剪贴板')
                      setUriDialogOpen(false)
                    })
                    .catch(() => {
                      toast.error('复制失败，请手动选择文本复制')
                    })
                }}
              >
                再试一次
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* 节点交换对话框 */}
      <ExchangeDialog page={page} />

      {/* 单节点标签管理对话框 */}
      <TagManageDialog page={page} />

      {/* 批量管理标签对话框 */}
      <BatchTagDialog page={page} />

      {/* VLESS REALITY 节点参数批量配置 */}
      <RealityOptionsDialog page={page} />

      {/* 批量修改名称对话框 */}
      <BatchRenameDialog page={page} />

      {/* 删除重复节点对话框 */}
      <DuplicateDialog page={page} />

      {/* 临时订阅对话框 */}
      <TempSubscriptionDialog page={page} />

      {/* 底部悬浮批量排序栏 */}
      {sortMode && selectedNodeIds.size > 0 && <SortBar page={page} />}

      <NodeProbeDialog open={nodeProbeOpen} onOpenChange={setNodeProbeOpen} />
      <HideNodesDialog
        open={hideDialogOpen}
        onOpenChange={setHideDialogOpen}
        hiddenIds={hiddenNodeIds}
        onSave={saveHiddenNodes}
        nodes={displayNodes
          .filter((n) => n.isSaved && n.dbId)
          .map((n) => ({
            id: n.dbId!,
            name: n.name || '',
            protocol: n.parsed?.type || n.dbNode?.protocol || '',
            group: (n.dbNode?.tags?.length ? n.dbNode.tags[0] : n.tag) || '',
            server: n.parsed?.server || '',
          }))}
      />
      {/* 节点测速 */}
      <SpeedTestDialog
        open={speedDialogOpen && !speedDialogMin}
        onMinimize={() => setSpeedDialogMin(true)}
        onClose={() => {
          setSpeedDialogOpen(false)
          setSpeedDialogMin(false)
        }}
        nodes={savedNodes}
      />
      <ExternalSyncNodeDialog
        selection={externalSyncSelection.selection}
        saving={externalSyncSelection.confirming}
        onSelectionChange={externalSyncSelection.setSelectedIds}
        onCancel={externalSyncSelection.cancel}
        onConfirm={externalSyncSelection.confirm}
      />
      {speedDialogMin && (
        <button
          className='bg-primary text-primary-foreground fixed right-6 bottom-6 z-50 flex items-center gap-1.5 rounded-full px-4 py-2 text-sm shadow-lg transition-opacity hover:opacity-90'
          onClick={() => setSpeedDialogMin(false)}
        >
          <Gauge className='size-4' />
          测速中
        </button>
      )}
    </div>
  )
}
