import {
  ExternalLink,
  KeyRound,
  Plus,
  RefreshCw,
  LayoutGrid,
  List,
  Edit,
} from 'lucide-react'
import { AirportCards } from '@/components/subscribe-files/airport-cards'
import { ExternalTable } from '@/components/subscribe-files/external-table'
import s from '@/components/subscribe-files/page.module.css'
import { type FilesPage } from '@/components/subscribe-files/use-files-page'

/** 外部机场源 */
export function ExternalPanel({ page }: { page: FilesPage }) {
  const {
    realAirports,
    openVaultManageDialog,
    vaultConfigured,
    navigate,
    syncExternalSubsMutation,
    externalSubs,
    extViewMode,
    setExtViewMode,
    isExternalSubsLoading,
    internalExits,
    nodesByTag,
    allNodesData,
    syncingSingleId,
    syncSingleExternalSubMutation,
    setEditingExternalSub,
    setEditExternalSubForm,
    setEditExternalSubDialogOpen,
  } = page
  return (
    <section className={s.studioPanel}>
      <div className={s.panelHead}>
        <div className={s.panelHeadTitle}>
          <ExternalLink className='h-4 w-4' />
          <span>外部机场源 ({realAirports.length})</span>
          <span className={s.panelHeadSub}>
            管理第三方机场订阅，同步后自动以机场名作为分组授权标签
          </span>
        </div>
        <div className='flex flex-wrap items-center gap-2'>
          <button
            type='button'
            className={s.actBtn}
            onClick={openVaultManageDialog}
          >
            <KeyRound className='h-3.5 w-3.5' />
            <span>{vaultConfigured ? '密保密码' : '设置密保'}</span>
          </button>
          <button
            type='button'
            className={s.actPrimary}
            onClick={() =>
              navigate({
                to: '/nodes',
                search: { action: 'import-subscription' },
              })
            }
          >
            <Plus className='h-3.5 w-3.5' />
            <span>导入机场</span>
          </button>
          <button
            type='button'
            className={s.actBtn}
            onClick={() => syncExternalSubsMutation.mutate()}
            disabled={
              syncExternalSubsMutation.isPending || externalSubs.length === 0
            }
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${syncExternalSubsMutation.isPending ? 'animate-spin' : ''}`}
            />
            <span>
              {syncExternalSubsMutation.isPending ? '同步中...' : '同步全部'}
            </span>
          </button>
          <div className={s.viewSwitch} role='group' aria-label='外部机场视图'>
            <button
              type='button'
              aria-pressed={extViewMode === 'cards'}
              onClick={() => setExtViewMode('cards')}
            >
              <LayoutGrid className='h-3.5 w-3.5' />
              <span>卡片视图</span>
            </button>
            <button
              type='button'
              aria-pressed={extViewMode === 'classic'}
              onClick={() => setExtViewMode('classic')}
            >
              <List className='h-3.5 w-3.5' />
              <span>经典表格</span>
            </button>
          </div>
        </div>
      </div>

      {isExternalSubsLoading ? (
        <div className='text-muted-foreground py-12 text-center'>加载中...</div>
      ) : externalSubs.length === 0 ? (
        <div className='text-muted-foreground py-12 text-center'>
          暂无外部订阅，点击右上角“导入机场”添加
        </div>
      ) : extViewMode === 'cards' ? (
        <>
          <AirportCards page={page} />

          {internalExits.length > 0 && (
            <details className={s.internalDrawer}>
              <summary>
                <span>
                  系统固定出口源（SmartRealm · {internalExits.length}{' '}
                  个，默认自动托管）
                </span>
                <span className='text-[11px] font-normal'>点击展开 / 收起</span>
              </summary>
              <div className={s.internalList}>
                {internalExits.map((sub) => {
                  const nodes = nodesByTag[sub.name] ?? []
                  const nodeCount = allNodesData ? nodes.length : sub.node_count
                  return (
                    <div key={sub.id} className={s.internalItem}>
                      <div className='min-w-0'>
                        <strong className='block truncate'>{sub.name}</strong>
                        <span className='text-muted-foreground font-mono text-[11px]'>
                          {nodeCount} 节点
                        </span>
                      </div>
                      <div className='flex shrink-0 items-center gap-1'>
                        <button
                          type='button'
                          className={s.miniActBtn}
                          disabled={
                            syncingSingleId === sub.id ||
                            syncExternalSubsMutation.isPending
                          }
                          onClick={() =>
                            syncSingleExternalSubMutation.mutate(sub.id)
                          }
                        >
                          <RefreshCw
                            className={`h-3 w-3 ${syncingSingleId === sub.id ? 'animate-spin' : ''}`}
                          />
                        </button>
                        <button
                          type='button'
                          className={s.miniActBtn}
                          onClick={() => {
                            setEditingExternalSub(sub)
                            setEditExternalSubForm({
                              name: sub.name,
                              url: '',
                              user_agent: sub.user_agent,
                              traffic_mode: sub.traffic_mode || 'both',
                              auto_update: Boolean(sub.auto_update),
                              update_interval_minutes:
                                sub.update_interval_minutes > 0
                                  ? sub.update_interval_minutes
                                  : 60,
                              skip_cert_verify: Boolean(sub.skip_cert_verify),
                              name_prefix: sub.name_prefix || '',
                            })
                            setEditExternalSubDialogOpen(true)
                          }}
                        >
                          <Edit className='h-3 w-3' />
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            </details>
          )}
        </>
      ) : (
        <div className={s.classicWrap}>
          <ExternalTable page={page} />
        </div>
      )}
    </section>
  )
}
