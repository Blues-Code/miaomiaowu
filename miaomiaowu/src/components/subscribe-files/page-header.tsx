import {
  Layers,
  FolderKanban,
  ExternalLink,
  ShieldCheck,
  Plus,
  Gauge,
  RefreshCw,
  Upload,
} from 'lucide-react'
import s from '@/components/subscribe-files/page.module.css'
import { type FilesPage } from '@/components/subscribe-files/use-files-page'

/** 标题、标签页和主要操作 */
export function PageHeader({ page }: { page: FilesPage }) {
  const {
    files,
    realAirports,
    internalExits,
    studioTab,
    setStudioTab,
    providerGroupsData,
    enableProxyProvider,
    proxyProviderConfigs,
    openQuickMemberDialog,
    setAggregateDialogOpen,
    navigate,
    syncExternalSubsMutation,
    externalSubs,
    setUploadDialogOpen,
  } = page
  return (
    <header className={s.deck}>
      <div className={s.deckLeft}>
        <span className={s.beacon} aria-hidden='true' />
        <div className={s.deckTitleWrap}>
          <h1>订阅编排工作台</h1>
          <div className={s.deckSub}>
            <span>
              <b>{files.length}</b> 成员订阅
            </span>
            <span>·</span>
            <span>
              <b>{realAirports.length}</b> 外部机场
            </span>
            {internalExits.length > 0 && (
              <>
                <span>·</span>
                <span>
                  <b>{internalExits.length}</b> 固定出口源
                </span>
              </>
            )}
          </div>
        </div>
      </div>

      <nav
        className={s.deckTabs}
        role='tablist'
        aria-label='订阅编排工作台导航'
      >
        <button
          type='button'
          role='tab'
          aria-selected={studioTab === 'members'}
          onClick={() => setStudioTab('members')}
        >
          <Layers className='h-3.5 w-3.5' />
          <span>成员管理</span>
          <span className={s.tabBadge}>{files.length}</span>
        </button>
        <button
          type='button'
          role='tab'
          aria-selected={studioTab === 'groups'}
          onClick={() => setStudioTab('groups')}
        >
          <FolderKanban className='h-3.5 w-3.5' />
          <span>分组模板</span>
          <span className={s.tabBadge}>
            {providerGroupsData.length || (realAirports.length > 0 ? 1 : 0)}
          </span>
        </button>
        <button
          type='button'
          role='tab'
          aria-selected={studioTab === 'external'}
          onClick={() => setStudioTab('external')}
        >
          <ExternalLink className='h-3.5 w-3.5' />
          <span>外部机场源</span>
          <span className={s.tabBadge}>{realAirports.length}</span>
        </button>
        {enableProxyProvider && (
          <button
            type='button'
            role='tab'
            aria-selected={studioTab === 'providers'}
            onClick={() => setStudioTab('providers')}
          >
            <ShieldCheck className='h-3.5 w-3.5' />
            <span>代理集合</span>
            <span className={s.tabBadge}>{proxyProviderConfigs.length}</span>
          </button>
        )}
      </nav>

      <div className={s.deckActions}>
        <button
          type='button'
          className={s.actPrimary}
          onClick={openQuickMemberDialog}
        >
          <Plus className='h-3.5 w-3.5' />
          <span>新建成员</span>
        </button>
        <button
          type='button'
          className={s.actBtn}
          onClick={() => setAggregateDialogOpen(true)}
          title='叠加多个订阅源 / 机场节点生成一个聚合订阅'
        >
          <Layers className='h-3.5 w-3.5' />
          <span>聚合订阅</span>
        </button>
        <button
          type='button'
          className={s.actBtn}
          onClick={() =>
            navigate({ to: '/nodes', search: { action: undefined } })
          }
          title='前往节点管理进行管理端批量测速与节点探测'
        >
          <Gauge className='h-3.5 w-3.5' />
          <span>节点测速</span>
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
            {syncExternalSubsMutation.isPending ? '同步中' : '同步外部'}
          </span>
        </button>
        <button
          type='button'
          className={s.actBtn}
          onClick={() => setUploadDialogOpen(true)}
        >
          <Upload className='h-3.5 w-3.5' />
          <span>上传</span>
        </button>
      </div>
    </header>
  )
}
