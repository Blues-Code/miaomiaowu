import { useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { useNowSec } from '@/hooks/use-now-sec'
import s from './operations.module.css'

type Visit = {
  id: number
  fid: number
  name: string
  username: string
  client: string
  ip: string
  visited: number
  authKind?: string
  deviceId?: string
  deviceLabel?: string
  status?: string
  reason?: string
}

const names: Record<string, string> = {
  cloudrealm: '灵域客户端',
  shadowrocket: 'Shadowrocket',
  clash: 'Clash / Mihomo',
  surgemac: 'Surge Mac',
  surge: 'Surge',
  qx: 'Quantumult X',
  stash: 'Stash',
  loon: 'Loon',
  v2ray: 'V2Ray',
}

const authLabels: Record<string, { label: string; cls: string }> = {
  desktop_device: {
    label: '灵域桌面',
    cls: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
  },
  mobile_device: {
    label: '已登记手机',
    cls: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
  },
  user_token: {
    label: '裸订阅链',
    cls: 'bg-amber-500/12 text-amber-700 dark:text-amber-300',
  },
  short_link: {
    label: '短链拉取',
    cls: 'bg-amber-500/12 text-amber-700 dark:text-amber-300',
  },
  session: {
    label: '控制台会话',
    cls: 'bg-sky-500/12 text-sky-700 dark:text-sky-300',
  },
}

function isRiskVisit(v: Visit): boolean {
  const st = v.status ?? 'ok'
  return st.startsWith('blocked_') || st === 'alert_multi_ip'
}

export function SubscriptionGroups<T extends { fid: string }>({
  admin,
  rows,
  devices,
  startWithRisk = false,
  children,
}: {
  admin: boolean
  rows: { id: number; name: string }[]
  devices: T[]
  /** 打开时就只看异常与拦截，供安全通知直达使用。 */
  startWithRisk?: boolean
  children: (device: T) => ReactNode
}) {
  const [onlyRisk, setOnlyRisk] = useState(startWithRisk)
  const nowSec = useNowSec()
  const query = useQuery({
    queryKey: ['admin', 'subscription-visits'],
    queryFn: async ({ signal }) =>
      (await api.get<Visit[]>('/api/admin/subscription-visits', { signal }))
        .data,
    enabled: admin,
    refetchInterval: (q) => (q.state.error ? false : 30000),
    gcTime: 0,
    retry: false,
  })
  const visitsUnsupported =
    query.isError &&
    (query.error as { response?: { status?: number } })?.response?.status ===
      404
  const visits = admin && !query.isError ? (query.data ?? []) : []
  const totalRiskCount = visits.filter(isRiskVisit).length
  const groups = new Map<
    string,
    { name: string; devices: T[]; visits: Visit[] }
  >()
  function group(fid: string, name: string) {
    const item = groups.get(fid) ?? { name, devices: [], visits: [] }
    groups.set(fid, item)
    return item
  }
  for (const row of rows) group(String(row.id), row.name)
  for (const v of visits) group(String(v.fid), v.name).visits.push(v)
  for (const d of devices) group(d.fid, '订阅 #' + d.fid).devices.push(d)
  return (
    <>
      <div className={s.fleetSectionHead}>
        <strong>{admin ? '订阅访问审计与设备' : '已登记设备'}</strong>
        {admin && (
          <div className='flex flex-wrap items-center gap-2 text-xs'>
            <span>
              实时记录真实来源 IP、授权方式与异常拦截（策略可在「用户管理 → 设备与防共享」配置）。
            </span>
            {totalRiskCount > 0 && (
              <button
                type='button'
                onClick={() => setOnlyRisk((v) => !v)}
                className={
                  'rounded-full border px-2.5 py-0.5 font-medium transition ' +
                  (onlyRisk
                    ? 'border-rose-500 bg-rose-500/15 text-rose-700 dark:text-rose-300'
                    : 'border-rose-500/40 bg-rose-500/10 text-rose-700 hover:bg-rose-500/15 dark:text-rose-300')
                }
              >
                {onlyRisk
                  ? `显示全部访问`
                  : `仅看异常与拦截 (${totalRiskCount})`}
              </button>
            )}
          </div>
        )}
      </div>
      {admin && query.isError && !visitsUnsupported && (
        <span role='alert'>
          访问记录加载失败。
          <button onClick={() => query.refetch()}>重试</button>
        </span>
      )}
      {admin && query.isPending && <span>正在读取访问记录…</span>}
      {Array.from(groups, ([fid, g]) => {
        const shownVisits = onlyRisk ? g.visits.filter(isRiskVisit) : g.visits
        const riskCnt = g.visits.filter(isRiskVisit).length
        const cutoff = nowSec - 86400
        const ipSet24h = new Set(
          g.visits
            .filter(
              (v) =>
                v.visited >= cutoff &&
                !(v.status ?? 'ok').startsWith('blocked_') &&
                v.ip &&
                !v.ip.startsWith('172.') &&
                !v.ip.startsWith('127.') &&
                !v.ip.startsWith('10.')
            )
            .map((v) => v.ip)
        )
        return (
          <section key={fid} className={s.fleetCard}>
            <div className={s.fleetSectionHead}>
              <strong>{g.name}</strong>
              <span className='flex flex-wrap items-center gap-2'>
                {admin && query.isSuccess && (
                  <>
                    <span>{g.visits.length} 次记录</span>
                    {ipSet24h.size > 0 && (
                      <span>· 24h {ipSet24h.size} 个公网 IP</span>
                    )}
                    {riskCnt > 0 && (
                      <span className='rounded-full bg-rose-500/15 px-2 py-0.5 text-[11px] font-semibold text-rose-700 dark:text-rose-300'>
                        {riskCnt} 次异常/拦截
                      </span>
                    )}
                    <span>·</span>
                  </>
                )}
                <span>{g.devices.length} 台 Agent</span>
              </span>
            </div>
            {shownVisits.length > 0 && (
              <details className={s.visitHistory} open={onlyRisk && riskCnt > 0}>
                <summary>
                  最近访问 · {names[shownVisits[0].client] ?? shownVisits[0].client} ·{' '}
                  {shownVisits[0].ip || '未知 IP'}
                  {shownVisits[0].deviceLabel
                    ? ` · ${shownVisits[0].deviceLabel}`
                    : ''}{' '}
                  ·{' '}
                  {new Date(shownVisits[0].visited * 1000).toLocaleString(
                    'zh-CN'
                  )}
                </summary>
                <table>
                  <thead>
                    <tr>
                      <th>访问时间</th>
                      <th>授权方式</th>
                      <th>客户端 / 设备</th>
                      <th>来源 IP</th>
                      <th>状态</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shownVisits.map((v) => {
                      const am =
                        authLabels[v.authKind ?? 'user_token'] ??
                        authLabels.user_token
                      const st = v.status ?? 'ok'
                      const isBlocked = st.startsWith('blocked_')
                      const isAlert = st === 'alert_multi_ip'
                      return (
                        <tr key={v.id}>
                          <td>
                            {new Date(v.visited * 1000).toLocaleString('zh-CN')}
                          </td>
                          <td>
                            <span
                              className={
                                'inline-block rounded px-1.5 py-0.5 text-[11px] font-medium ' +
                                am.cls
                              }
                            >
                              {am.label}
                            </span>
                          </td>
                          <td>
                            {v.deviceLabel
                              ? `${v.deviceLabel} (${names[v.client] ?? v.client})`
                              : (names[v.client] ?? v.client)}
                          </td>
                          <td className='font-mono text-xs'>
                            {v.ip || '未知'}
                          </td>
                          <td>
                            {isBlocked ? (
                              <span
                                className='inline-block rounded bg-rose-500/15 px-1.5 py-0.5 text-[11px] font-semibold text-rose-700 dark:text-rose-300'
                                title={v.reason}
                              >
                                已拦截{v.reason ? ` · ${v.reason}` : ''}
                              </span>
                            ) : isAlert ? (
                              <span
                                className='inline-block rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300'
                                title={v.reason}
                              >
                                预警{v.reason ? ` · ${v.reason}` : ''}
                              </span>
                            ) : (
                              <span className='text-xs text-emerald-700 dark:text-emerald-300'>
                                放行{v.reason ? ` · ${v.reason}` : ''}
                              </span>
                            )}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </details>
            )}
            {g.devices.length > 0 && (
              <div className={s.fleetGrid}>{g.devices.map(children)}</div>
            )}
          </section>
        )
      })}
    </>
  )
}
