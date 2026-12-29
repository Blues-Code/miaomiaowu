import { createFileRoute, redirect } from '@tanstack/react-router'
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
import { EditNodesDialog } from '@/components/edit-nodes-dialog'
import { ExternalSyncNodeDialog } from '@/components/external-sync-node-dialog'
import { MobileEditNodesDialog } from '@/components/mobile-edit-nodes-dialog'
import { ProviderGroupMatrix } from '@/components/provider-group-matrix'
import { AggregateDialog } from '@/components/subscribe-files/aggregate-dialog'
import {
  RulesEditorDialog,
  ConfigEditorDialog,
} from '@/components/subscribe-files/editor-dialogs'
import { ExternalPanel } from '@/components/subscribe-files/external-panel'
import { ExternalSubDialog } from '@/components/subscribe-files/external-sub-dialog'
import { MembersPanel } from '@/components/subscribe-files/members-panel'
import { MetadataDialog } from '@/components/subscribe-files/metadata-dialog'
import { MissingNodesDialog } from '@/components/subscribe-files/missing-nodes-dialog'
import { PageHeader } from '@/components/subscribe-files/page-header'
import s from '@/components/subscribe-files/page.module.css'
import { ProviderBatchDialog } from '@/components/subscribe-files/provider-batch-dialog'
import { ProviderDialog } from '@/components/subscribe-files/provider-dialog'
import { ProviderPreviewDialog } from '@/components/subscribe-files/provider-preview-dialog'
import { ProvidersPanel } from '@/components/subscribe-files/providers-panel'
import { QuickMemberDialog } from '@/components/subscribe-files/quick-member-dialog'
import { UploadDialog } from '@/components/subscribe-files/upload-dialog'
import { useFilesPage } from '@/components/subscribe-files/use-files-page'
import { VaultDialog } from '@/components/subscribe-files/vault-dialog'

export const Route = createFileRoute('/subscribe-files/')({
  beforeLoad: () => {
    if (!useAuthStore.getState().auth.signedIn) {
      throw redirect({ to: '/' })
    }
  },
  component: SubscribeFilesPage,
})

function SubscribeFilesPage() {
  const page = useFilesPage()
  const {
    studioTab,
    enableProxyProvider,
    isMobile,
    editNodesDialogOpen,
    handleEditNodesDialogOpenChange,
    editingNodesFile,
    proxyGroups,
    availableNodes,
    nodesQuery,
    setProxyGroups,
    handleSaveNodes,
    saveConfigMutation,
    showAllNodes,
    setShowAllNodes,
    handleRemoveNodeFromGroup,
    handleRemoveGroup,
    handleRenameGroup,
    proxyProviderConfigs,
    isNodesDraftRecoveryOpen,
    setIsNodesDraftRecoveryOpen,
    handleDiscardNodesDraft,
    handleRecoverNodesDraft,
    batchDeleteDialogOpen,
    setBatchDeleteDialogOpen,
    selectedProxyProviderIds,
    batchDeleteProxyProviderMutation,
    externalSyncSelection,
  } = page

  return (
    <main className={s.page}>
      {/* 顶部磨砂指挥台 */}
      <PageHeader page={page} />

      {/* 一键新建成员订阅弹窗 */}
      <QuickMemberDialog page={page} />

      {/* 上传文件弹窗（全局挂载，任意标签页均可触发） */}
      <UploadDialog page={page} />
      {/* 聚合订阅弹窗（全局挂载，任意标签页均可触发） */}
      <AggregateDialog page={page} />

      {/* Tab 2: 独立分组模板管理 */}
      {studioTab === 'groups' && (
        <section className={s.studioPanel}>
          <ProviderGroupMatrix mode='groups' />
        </section>
      )}

      {/* Tab 1: 统一成员管理（告别 .yaml 割裂感：同行完成出口 + 机场 + 分组 + 链接 + 高级操作） */}
      {studioTab === 'members' && <MembersPanel page={page} />}

      {/* Tab 3: 外部机场源（第三方机场与系统固定出口源分离） */}
      {studioTab === 'external' && <ExternalPanel page={page} />}

      {/* Tab 4: 代理集合配置 - 仅在启用且选中该标签页时显示 */}
      {enableProxyProvider && studioTab === 'providers' && (
        <ProvidersPanel page={page} />
      )}

      {/* 编辑文件 Dialog */}
      <RulesEditorDialog page={page} />

      {/* 编辑订阅信息 Dialog */}
      <MetadataDialog page={page} />

      {/* 编辑配置对话框 */}
      <ConfigEditorDialog page={page} />

      {/* 编辑节点对话框 */}
      {!isMobile ? (
        <EditNodesDialog
          open={editNodesDialogOpen}
          onOpenChange={handleEditNodesDialogOpenChange}
          title={`编辑节点 - ${editingNodesFile?.name}`}
          proxyGroups={proxyGroups}
          availableNodes={availableNodes}
          allNodes={nodesQuery.data?.nodes || []}
          onProxyGroupsChange={setProxyGroups}
          onSave={handleSaveNodes}
          isSaving={saveConfigMutation.isPending}
          showAllNodes={showAllNodes}
          onShowAllNodesChange={setShowAllNodes}
          onRemoveNodeFromGroup={handleRemoveNodeFromGroup}
          onRemoveGroup={handleRemoveGroup}
          onRenameGroup={handleRenameGroup}
          saveButtonText='应用并保存'
          showSpecialNodesAtBottom={true}
          proxyProviderConfigs={enableProxyProvider ? proxyProviderConfigs : []}
        />
      ) : (
        <MobileEditNodesDialog
          open={editNodesDialogOpen}
          onOpenChange={handleEditNodesDialogOpenChange}
          proxyGroups={proxyGroups}
          availableNodes={availableNodes}
          allNodes={nodesQuery.data?.nodes || []}
          onProxyGroupsChange={setProxyGroups}
          onSave={handleSaveNodes}
          onRemoveNodeFromGroup={handleRemoveNodeFromGroup}
          onRemoveGroup={handleRemoveGroup}
          onRenameGroup={handleRenameGroup}
          showSpecialNodesAtBottom={true}
          proxyProviderConfigs={enableProxyProvider ? proxyProviderConfigs : []}
        />
      )}

      {/* 编辑节点草稿恢复对话框 */}
      <AlertDialog
        open={isNodesDraftRecoveryOpen}
        onOpenChange={setIsNodesDraftRecoveryOpen}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>恢复本地缓存</AlertDialogTitle>
            <AlertDialogDescription>
              检测到未保存的节点编辑缓存，是否恢复？
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={handleDiscardNodesDraft}>
              放弃
            </AlertDialogCancel>
            <AlertDialogAction onClick={handleRecoverNodesDraft}>
              恢复
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 批量删除代理集合确认对话框 */}
      <AlertDialog
        open={batchDeleteDialogOpen}
        onOpenChange={setBatchDeleteDialogOpen}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认批量删除</AlertDialogTitle>
            <AlertDialogDescription>
              确定要删除选中的 {selectedProxyProviderIds.size}{' '}
              个代理集合配置吗？此操作无法撤销。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={() =>
                batchDeleteProxyProviderMutation.mutate(
                  Array.from(selectedProxyProviderIds)
                )
              }
              disabled={batchDeleteProxyProviderMutation.isPending}
            >
              {batchDeleteProxyProviderMutation.isPending
                ? '删除中...'
                : '确认删除'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 代理集合配置对话框 */}
      <ProviderDialog page={page} />

      {/* 缺失节点替换对话框 */}
      <MissingNodesDialog page={page} />

      {/* 代理集合Pro对话框 */}
      <ProviderBatchDialog page={page} />

      {/* 代理集合预览对话框（MMW 模式） */}
      <ProviderPreviewDialog page={page} />

      {/* 编辑外部订阅对话框 */}
      <ExternalSubDialog page={page} />

      {/* 管理员密保密码验证 / 设置对话框 */}
      <VaultDialog page={page} />
      <ExternalSyncNodeDialog
        selection={externalSyncSelection.selection}
        saving={externalSyncSelection.confirming}
        onSelectionChange={externalSyncSelection.setSelectedIds}
        onCancel={externalSyncSelection.cancel}
        onConfirm={externalSyncSelection.confirm}
      />
    </main>
  )
}
