import { ShieldCheck, Trash2, Settings } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { defaultOverrideForm } from '@/components/subscribe-files/model'
import s from '@/components/subscribe-files/page.module.css'
import { ProvidersTable } from '@/components/subscribe-files/providers-table'
import { type FilesPage } from '@/components/subscribe-files/use-files-page'

/** 代理集合 */
export function ProvidersPanel({ page }: { page: FilesPage }) {
  const {
    proxyProviderConfigs,
    selectedProxyProviderIds,
    setBatchDeleteDialogOpen,
    setProSelectedExternalSub,
    setProCreationResults,
    setProxyProviderProDialogOpen,
    setEditingProxyProvider,
    setSelectedExternalSub,
    setProxyProviderForm,
    setProxyProviderDialogOpen,
    externalSubs,
    proxyProviderFilterSubId,
    setProxyProviderFilterSubId,
    setSelectedProxyProviderIds,
    isProxyProviderConfigsLoading,
    filteredProxyProviderConfigs,
  } = page
  return (
    <section className={s.studioPanel}>
      <div className={s.panelHead}>
        <div className={s.panelHeadTitle}>
          <ShieldCheck className='h-4 w-4' />
          <span>代理集合配置 ({proxyProviderConfigs.length})</span>
          <span className={s.panelHeadSub}>
            管理 Clash Meta proxy-providers 配置，用于按需加载代理节点
          </span>
        </div>
      </div>
      <div className={s.classicWrap}>
        {/* 操作栏 */}
        <div className='mb-4 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between'>
          {/* 左侧：选中状态 */}
          <div className='flex items-center gap-2'>
            {selectedProxyProviderIds.size > 0 && (
              <>
                <Badge variant='secondary'>
                  {selectedProxyProviderIds.size} 项已选
                </Badge>
                <Button
                  size='sm'
                  variant='destructive'
                  onClick={() => setBatchDeleteDialogOpen(true)}
                >
                  <Trash2 className='mr-1 h-4 w-4' />
                  批量删除
                </Button>
              </>
            )}
          </div>
          {/* 右侧：创建按钮 */}
          <div className='flex flex-col gap-2 sm:flex-row'>
            <Button
              size='sm'
              variant='outline'
              className='w-full sm:w-auto'
              onClick={() => {
                setProSelectedExternalSub(null)
                setProCreationResults([])
                setProxyProviderProDialogOpen(true)
              }}
            >
              <Settings className='mr-2 h-4 w-4' />
              创建代理集合(初级)
            </Button>
            <Button
              size='sm'
              className='w-full sm:w-auto'
              onClick={() => {
                setEditingProxyProvider(null)
                setSelectedExternalSub(null)
                setProxyProviderForm({
                  name: '',
                  type: 'http',
                  interval: 3600,
                  proxy: 'DIRECT',
                  size_limit: 0,
                  header_user_agent: 'Clash/v1.18.0',
                  header_authorization: '',
                  health_check_enabled: true,
                  health_check_url: 'https://www.gstatic.com/generate_204',
                  health_check_interval: 300,
                  health_check_timeout: 5000,
                  health_check_lazy: true,
                  health_check_expected_status: 204,
                  filter: '',
                  exclude_filter: '',
                  exclude_type: [],
                  override: { ...defaultOverrideForm },
                  process_mode: 'client',
                })
                setProxyProviderDialogOpen(true)
              }}
            >
              <Settings className='mr-2 h-4 w-4' />
              创建代理集合(高级)
            </Button>
          </div>
        </div>
        {/* 订阅筛选按钮 - 点击自动选中/反选该订阅下的所有代理集合 */}
        {externalSubs.length > 0 && (
          <div className='mb-4 flex flex-wrap gap-2'>
            <Button
              size='sm'
              variant={
                proxyProviderFilterSubId === 'all' ? 'default' : 'outline'
              }
              onClick={() => {
                setProxyProviderFilterSubId('all')
                // 切换逻辑：如果已全选则取消，否则选中所有
                const allIds = new Set(proxyProviderConfigs.map((c) => c.id))
                const isAllSelected =
                  proxyProviderConfigs.length > 0 &&
                  proxyProviderConfigs.every((c) =>
                    selectedProxyProviderIds.has(c.id)
                  )
                if (isAllSelected) {
                  setSelectedProxyProviderIds(new Set())
                } else {
                  setSelectedProxyProviderIds(allIds)
                }
              }}
            >
              全部 ({proxyProviderConfigs.length})
            </Button>
            {externalSubs.map((sub) => {
              const subConfigs = proxyProviderConfigs.filter(
                (c) => c.external_subscription_id === sub.id
              )
              if (subConfigs.length === 0) return null
              const subConfigIds = new Set(subConfigs.map((c) => c.id))
              // 检查是否已全选该订阅下的配置
              const isAllSelected =
                subConfigs.length > 0 &&
                subConfigs.every((c) => selectedProxyProviderIds.has(c.id))
              return (
                <Button
                  key={sub.id}
                  size='sm'
                  variant={
                    proxyProviderFilterSubId === sub.id ? 'default' : 'outline'
                  }
                  onClick={() => {
                    setProxyProviderFilterSubId(sub.id)
                    if (isAllSelected) {
                      // 已全选，则取消选中
                      setSelectedProxyProviderIds(new Set())
                    } else {
                      // 未全选，则选中该订阅下的所有配置
                      setSelectedProxyProviderIds(subConfigIds)
                    }
                  }}
                >
                  {sub.name} ({subConfigs.length})
                </Button>
              )
            })}
          </div>
        )}
        {isProxyProviderConfigsLoading ? (
          <div className='text-muted-foreground py-4 text-center'>
            加载中...
          </div>
        ) : filteredProxyProviderConfigs.length === 0 ? (
          <div className='text-muted-foreground py-8 text-center'>
            <p>暂无代理集合配置</p>
            <p className='mt-1 text-sm'>点击上方按钮创建你的第一个代理集合</p>
          </div>
        ) : (
          <ProvidersTable page={page} />
        )}
      </div>
    </section>
  )
}
