import type { ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '@/lib/api'
import s from './operations.module.css'

type Visit = {
  id: number
  fid: number
  name: string
  username: string
  client: string
  ip: string
  visited: number
}
const names: Record<string, string> = {
  shadowrocket: 'Shadowrocket',
  clash: 'Clash / Mihomo',
  surgemac: 'Surge Mac',
  surge: 'Surge',
  qx: 'Quantumult X',
  stash: 'Stash',
  loon: 'Loon',
  v2ray: 'V2Ray',
}

export function SubscriptionGroups<T extends { fid: string }>({
  admin,
  rows,
  devices,
  children,
}: {
  admin: boolean
  rows: { id: number; name: string }[]
  devices: T[]
  children: (device: T) => ReactNode
}) {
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
        <strong>{admin ? '订阅访问与设备' : '已登记设备'}</strong>
        {admin && (
          <span>
            每条订阅保留最近 30 次更新。来源 IP
            可能是代理出口，访问次数不代表设备数。
          </span>
        )}
      </div>
      {admin && query.isError && !visitsUnsupported && (
        <span role='alert'>
          访问记录加载失败。
          <button onClick={() => query.refetch()}>重试</button>
        </span>
      )}
      {admin && query.isPending && <span>正在读取访问记录…</span>}
      {Array.from(groups, ([fid, g]) => (
        <section key={fid} className={s.fleetCard}>
          <div className={s.fleetSectionHead}>
            <strong>{g.name}</strong>
            <span>
              {admin && query.isSuccess ? g.visits.length + ' 次更新 · ' : ''}
              {g.devices.length} 台 Agent
            </span>
          </div>
          {g.visits.length > 0 && (
            <details className={s.visitHistory}>
              <summary>
                最近更新 · {names[g.visits[0].client] ?? g.visits[0].client} ·{' '}
                {g.visits[0].ip || '未知 IP'} ·{' '}
                {new Date(g.visits[0].visited * 1000).toLocaleString('zh-CN')}
              </summary>
              <table>
                <thead>
                  <tr>
                    <th>访问时间</th>
                    <th>客户端</th>
                    <th>来源 IP</th>
                    <th>订阅账号</th>
                  </tr>
                </thead>
                <tbody>
                  {g.visits.map((v) => (
                    <tr key={v.id}>
                      <td>
                        {new Date(v.visited * 1000).toLocaleString('zh-CN')}
                      </td>
                      <td>{names[v.client] ?? v.client}</td>
                      <td>{v.ip || '未知'}</td>
                      <td>{v.username || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
          )}
          {g.devices.length > 0 && (
            <div className={s.fleetGrid}>{g.devices.map(children)}</div>
          )}
        </section>
      ))}
    </>
  )
}
