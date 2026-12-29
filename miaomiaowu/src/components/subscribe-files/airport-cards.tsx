import { Lock, Copy, EyeOff, Eye, RefreshCw, Edit, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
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
import { formatTrafficGB } from '@/components/subscribe-files/model'
import s from '@/components/subscribe-files/page.module.css'
import { type FilesPage } from '@/components/subscribe-files/use-files-page'

/** 机场卡片 */
export function AirportCards({ page }: { page: FilesPage }) {
  const {
    realAirports,
    nodesByTag,
    allNodesData,
    revealedUrls,
    hideRevealedUrl,
    openVaultRevealDialog,
    dateFormatter,
    syncingSingleId,
    syncExternalSubsMutation,
    syncSingleExternalSubMutation,
    setEditingExternalSub,
    setEditExternalSubForm,
    setEditExternalSubDialogOpen,
    deleteExternalSubMutation,
  } = page
  return (
    <div className={s.airportGrid}>
      {realAirports.map((sub) => {
        const nodes = nodesByTag[sub.name] ?? []
        const nodeCount = allNodesData ? nodes.length : sub.node_count
        const mode = sub.traffic_mode || 'both'
        const usedBytes =
          mode === 'download'
            ? sub.download
            : mode === 'upload'
              ? sub.upload
              : mode === 'none'
                ? 0
                : sub.upload + sub.download
        const pct =
          sub.total > 0
            ? Math.min(100, Math.round((usedBytes / sub.total) * 100))
            : 0
        return (
          <article key={sub.id} className={s.airportCard}>
            <div className={s.airportTop}>
              <div className={s.airportName}>
                <span>{sub.name}</span>
                <span className={s.nodeCountPill}>{nodeCount} 节点</span>
              </div>
              {sub.auto_update && (
                <Badge variant='secondary' className='text-[10.5px]'>
                  定时{' '}
                  {sub.update_interval_minutes >= 60
                    ? `${Math.round(sub.update_interval_minutes / 60)}h`
                    : `${sub.update_interval_minutes}m`}
                </Badge>
              )}
            </div>

            <div className={s.airportUrlBar}>
              <Lock className={`h-3 w-3 ${s.urlLockIcon}`} />
              <span
                className={s.airportUrl}
                data-revealed={Boolean(revealedUrls[sub.id])}
                title={
                  revealedUrls[sub.id]
                    ? revealedUrls[sub.id]
                    : '已脱敏，需验证管理员密保密码查看'
                }
              >
                {revealedUrls[sub.id] || sub.url}
              </span>
              {revealedUrls[sub.id] ? (
                <>
                  <button
                    type='button'
                    className={s.urlActBtn}
                    onClick={() => {
                      navigator.clipboard.writeText(revealedUrls[sub.id])
                      toast.success('原订阅地址已复制')
                    }}
                  >
                    <Copy className='h-3 w-3' />
                    <span>复制</span>
                  </button>
                  <button
                    type='button'
                    className={s.urlActBtn}
                    onClick={() => hideRevealedUrl(sub.id)}
                  >
                    <EyeOff className='h-3 w-3' />
                    <span>隐藏</span>
                  </button>
                </>
              ) : (
                <button
                  type='button'
                  className={s.urlActBtn}
                  onClick={() =>
                    openVaultRevealDialog({ id: sub.id, name: sub.name })
                  }
                >
                  <Eye className='h-3 w-3' />
                  <span>查看</span>
                </button>
              )}
            </div>

            {sub.total > 0 && mode !== 'none' && (
              <div className={s.airportUsageRow}>
                <div className={s.airportUsageText}>
                  <span>
                    已用 {formatTrafficGB(usedBytes)} /{' '}
                    {formatTrafficGB(sub.total)}
                  </span>
                  <span>
                    {pct}%
                    {sub.expire
                      ? ` · 到期 ${dateFormatter.format(new Date(sub.expire))}`
                      : ''}
                  </span>
                </div>
                <div className={s.airportBar}>
                  <i style={{ width: `${pct}%` }} />
                </div>
              </div>
            )}

            <div className={s.memberFoot}>
              <span className={s.memberMeta}>
                同步{' '}
                {sub.last_sync_at
                  ? dateFormatter.format(new Date(sub.last_sync_at))
                  : '从未'}
              </span>
              <div className={s.memberActions}>
                <button
                  type='button'
                  className={s.miniActBtn}
                  disabled={
                    syncingSingleId === sub.id ||
                    syncExternalSubsMutation.isPending
                  }
                  onClick={() => syncSingleExternalSubMutation.mutate(sub.id)}
                >
                  <RefreshCw
                    className={`h-3 w-3 ${syncingSingleId === sub.id ? 'animate-spin' : ''}`}
                  />
                  <span>同步</span>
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
                  <span>编辑</span>
                </button>
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <button
                      type='button'
                      className={s.miniActBtn}
                      data-danger='true'
                      disabled={deleteExternalSubMutation.isPending}
                    >
                      <Trash2 className='h-3 w-3' />
                      <span>删除</span>
                    </button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>确认删除</AlertDialogTitle>
                      <AlertDialogDescription>
                        确定要删除外部订阅 "{sub.name}"
                        吗？此操作不会删除已同步的节点，但会停止后续同步。
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel>取消</AlertDialogCancel>
                      <AlertDialogAction
                        onClick={() => deleteExternalSubMutation.mutate(sub.id)}
                      >
                        删除
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              </div>
            </div>
          </article>
        )
      })}
    </div>
  )
}
