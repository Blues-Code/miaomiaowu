import { useState, type FormEvent } from 'react'
import { useQuery, useQueryClient, useMutation } from '@tanstack/react-query'
import { Smartphone, History } from 'lucide-react'
import { api } from '@/lib/api'
import s from './mobile-follow.module.css'
import { Switch } from './ui/switch'

type Phone = {
  id: string
  fid: number
  user: string
  label: string
  enabled: boolean
  pin: string
  revision: number
  ip: string
  seen: number
  client: string
}
type Event = {
  seq: number
  time: number
  actor: string
  before: Phone
  after: Phone
  reason: string
  target: string
  sample: {
    probe?: string
    node?: string
    ms?: number
    source?: string
    stamp?: number
  }
}
type State = { devices: Phone[]; events: Event[] }
const at = (time: number) =>
  new Date(time * 1000).toLocaleString('zh-CN', { hour12: false })
const key = ['admin', 'network-follow']
function useFollow(before?: number) {
  return useQuery({
    queryKey: [...key, before ?? 0],
    queryFn: async ({ signal }) =>
      (
        await api.get<State>('/api/admin/network-follow', {
          params: { before },
          signal,
        })
      ).data,
    refetchInterval: (q) => (before || q.state.error ? false : 20000),
    gcTime: 0,
    retry: false,
  })
}
function isNotFound(err: unknown) {
  return (err as { response?: { status?: number } })?.response?.status === 404
}
function CreateLink() {
  const [notice, setNotice] = useState('')
  async function copy(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const data = new FormData(form)
    const label = String(data.get('label')).trim()
    const pin = String(data.get('pin')).trim()
    let url: URL
    try {
      url = new URL(String(data.get('url')).trim())
    } catch {
      setNotice('请输入完整的 HTTPS 订阅链接。')
      return
    }
    if (
      url.protocol !== 'https:' ||
      url.host !== location.host ||
      url.username ||
      url.password ||
      url.searchParams.has('sr_device')
    ) {
      setNotice('请使用本站原始 HTTPS 订阅链接，不要使用另一台手机的专属链接。')
      return
    }
    if (!label || !/^(JMS-|WgetCloud-)/.test(pin)) {
      setNotice('填写设备备注和完整节点名称，包括 JMS- 或 WgetCloud- 前缀。')
      return
    }
    url.searchParams.set('sr_device', crypto.randomUUID())
    url.searchParams.set('sr_label', label)
    url.searchParams.set('sr_pin', pin)
    if (!url.searchParams.has('t')) url.searchParams.set('t', 'auto')
    try {
      await navigator.clipboard.writeText(url.href)
      form.reset()
      setNotice(
        '已复制。请在这台手机导入并更新订阅，首次成功后设备会出现在下方。'
      )
    } catch {
      setNotice('复制失败，请允许浏览器写入剪贴板后重试。')
    }
  }
  return (
    <details className={s.create}>
      <summary>生成手机专属链接</summary>
      <p>
        每台手机只用一条专属链接。原链接仅在本页处理，复制后请勿共享。首次使用需指定当前节点。
      </p>
      <form onSubmit={copy} autoComplete='off'>
        <label>
          本站原订阅链接
          <input
            required
            name='url'
            type='password'
            placeholder='https://…'
            autoComplete='off'
          />
        </label>
        <label>
          设备备注
          <input
            required
            name='label'
            maxLength={40}
            placeholder='例如：我的 iPhone'
          />
        </label>
        <label>
          当前节点全名
          <input
            required
            name='pin'
            maxLength={128}
            placeholder='例如：JMS-HK03'
          />
        </label>
        <button>复制专属链接</button>
      </form>
      <p role='status'>{notice}</p>
    </details>
  )
}
function PhoneSwitch({ device: d }: { device: Phone }) {
  const cache = useQueryClient()
  const change = useMutation({
    mutationFn: (enabled: boolean) =>
      api.post('/api/admin/network-follow', {
        id: d.id,
        revision: d.revision,
        enabled,
      }),
    onSettled: () => cache.invalidateQueries({ queryKey: key }),
  })
  return (
    <div className={s.phone}>
      <div>
        <strong>{d.label}</strong> · {d.client} · {d.user} · {d.id.slice(0, 8)}
        <p>
          {d.ip || '来源未知'} · {at(d.seen)} 更新
        </p>
        <p>
          {d.enabled ? '上次下发' : '固定'}：{d.pin}
        </p>
      </div>
      <label>
        {d.enabled ? '跟随同入口' : '固定节点'}
        <Switch
          aria-label={d.label + ' 同入口跟随'}
          checked={d.enabled}
          disabled={change.isPending}
          onCheckedChange={(v) => change.mutate(v)}
        />
      </label>
      {change.isError && <p role='alert'>设置未保存，请核对最新状态后重试。</p>}
    </div>
  )
}
export function MobileFollow({
  rows,
}: {
  rows: { id: number; name: string }[]
}) {
  const query = useFollow()
  if (query.isError && isNotFound(query.error)) return null
  const groups = new Map<number, Phone[]>()
  for (const d of query.data?.devices ?? []) {
    if (!groups.has(d.fid)) groups.set(d.fid, [])
    groups.get(d.fid)!.push(d)
  }
  return (
    <section className={s.panel}>
      <h3>
        <Smartphone size={17} />
        手机同入口跟随
      </h3>
      <p>
        手机更新订阅时，跟随同一订阅、同一公网入口的电脑推荐。关闭或无有效探测时固定上次下发节点。无需安装
        Agent。
      </p>
      <CreateLink />
      {query.isError ? (
        <p role='alert'>
          无法读取手机设置。
          <button onClick={() => query.refetch()}>重试</button>
        </p>
      ) : !query.data ? (
        <p>正在读取…</p>
      ) : !groups.size ? (
        <p>暂无专属链接更新记录。</p>
      ) : (
        Array.from(groups, ([fid, phones]) => (
          <div key={fid}>
            <strong>
              {rows.find((r) => r.id === fid)?.name ?? '订阅 #' + fid}
            </strong>
            {phones.map((d) => (
              <PhoneSwitch key={d.id} device={d} />
            ))}
          </div>
        ))
      )}
    </section>
  )
}
export function FollowHistory({
  compact = false,
  onOpen,
}: {
  compact?: boolean
  onOpen?: () => void
}) {
  const [pages, setPages] = useState<number[]>([])
  const q = useFollow(pages[pages.length - 1])
  if (q.isError && isNotFound(q.error)) return null
  const events = q.data?.events ?? []
  if (compact && !events.length) return null
  return (
    <section className={s.panel}>
      <h3>
        <History size={17} />
        决策时间轴 · 手机同步
        {compact && <button onClick={onOpen}>全部快照</button>}
      </h3>
      {!compact && (
        <p>
          时间为服务端记录时间。已下发只代表返回了配置，手机实际节点需客户端确认。
        </p>
      )}
      {q.isError ? (
        <p role='alert'>
          快照读取失败。<button onClick={() => q.refetch()}>重试</button>
        </p>
      ) : !events.length ? (
        <p>{q.isPending ? '读取中…' : '暂无调度快照'}</p>
      ) : null}
      {events.slice(0, compact ? 3 : 50).map((e) => (
        <details key={e.seq}>
          <summary>
            {at(e.time)} · <strong>{e.after.label}</strong> · {e.reason} ·{' '}
            {e.target}
          </summary>
          <p>
            订阅 #{e.after.fid} · {e.after.user} · {e.after.client} · 设备{' '}
            {e.after.id.slice(0, 8)} · 操作人 {e.actor}
          </p>
          <p>
            {e.before.revision
              ? (e.before.enabled ? '跟随' : '固定') + ' · ' + e.before.pin
              : '首次接入'}{' '}
            → {e.after.enabled ? '跟随' : '固定'} · {e.after.pin}
          </p>
          <p>
            手机入口 {e.after.ip} · 最近请求 {at(e.after.seen)}
          </p>
          {e.sample.probe && (
            <p>
              电脑 {e.sample.probe} · {e.sample.source} · {e.sample.node} ·{' '}
              {e.sample.ms} ms · {at(e.sample.stamp!)}
            </p>
          )}
        </details>
      ))}
      {!compact && (
        <div className={s.pages}>
          {pages.length > 0 && (
            <button onClick={() => setPages(pages.slice(0, -1))}>
              较新快照
            </button>
          )}
          {events.length === 50 && (
            <button onClick={() => setPages([...pages, events[49].seq])}>
              更早快照
            </button>
          )}
        </div>
      )}
    </section>
  )
}
