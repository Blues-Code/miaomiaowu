import { LayoutGrid, List } from 'lucide-react'
import { toast } from 'sonner'
import { confirmDialog } from '@/lib/confirm-dialog'
import { SR_CN_ENTRY_ORIGIN } from '@/lib/smartrealm-config'
import { ProviderGroupMatrix } from '@/components/provider-group-matrix'
import { MembersTable } from '@/components/subscribe-files/members-table'
import s from '@/components/subscribe-files/page.module.css'
import { type FilesPage } from '@/components/subscribe-files/use-files-page'

/** 成员管理 */
export function MembersPanel({ page }: { page: FilesPage }) {
  const {
    memberViewMode,
    setMemberViewMode,
    userToken,
    files,
    handleEditMetadata,
    handleEditConfig,
    handleDelete,
    isLoading,
  } = page
  return (
    <section className={s.studioPanel}>
      <div className='mb-3 flex items-center justify-end'>
        <div className={s.viewSwitch} role='group' aria-label='成员管理视图'>
          <button
            type='button'
            aria-pressed={memberViewMode === 'cards'}
            onClick={() => setMemberViewMode('cards')}
          >
            <LayoutGrid className='h-3.5 w-3.5' />
            <span>一体化成员视图</span>
          </button>
          <button
            type='button'
            aria-pressed={memberViewMode === 'classic'}
            onClick={() => setMemberViewMode('classic')}
          >
            <List className='h-3.5 w-3.5' />
            <span>高级文件表格</span>
          </button>
        </div>
      </div>

      {memberViewMode === 'cards' ? (
        <ProviderGroupMatrix
          mode='members'
          onCopyLink={(f) => {
            const origin =
              SR_CN_ENTRY_ORIGIN ||
              (typeof window !== 'undefined' ? window.location.origin : '')
            const url = `${origin}/api/clash/subscribe?filename=${encodeURIComponent(f.filename)}&token=${encodeURIComponent(userToken)}`
            void navigator.clipboard
              .writeText(url)
              .then(() => toast.success(`已复制「${f.name}」订阅链接`))
              .catch(() => toast.error('复制失败，请前往「订阅与接入」复制'))
          }}
          onEditInfo={(f) => {
            const full = files.find((x) => x.id === f.id)
            if (full) handleEditMetadata(full)
          }}
          onEditYaml={(f) => {
            const full = files.find((x) => x.id === f.id)
            if (full) handleEditConfig(full)
          }}
          onDeleteMember={(f) => {
            void confirmDialog({
              title: `删除成员订阅「${f.name}」？`,
              description: '删除后该成员的订阅链接将立即失效，此操作无法撤销。',
              confirmText: '确认删除',
              destructive: true,
            }).then((ok) => {
              if (ok) handleDelete(f.id)
            })
          }}
        />
      ) : isLoading ? (
        <div className='text-muted-foreground py-12 text-center'>加载中...</div>
      ) : files.length === 0 ? (
        <div className='text-muted-foreground py-12 text-center'>
          暂无订阅，点击右上角按钮添加
        </div>
      ) : (
        <div className={s.classicWrap}>
          <MembersTable page={page} />
        </div>
      )}
    </section>
  )
}
