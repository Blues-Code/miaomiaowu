import { ArrowUpRight, ArrowDownLeft } from 'lucide-react'

export function personalUsage(description?: string) {
  const match = description?.match(/^【个人流量】上传 ([\d.]+) GiB · 下载 ([\d.]+) GiB · 累计 ([\d.]+) GiB（([^）]+)） ｜ (.*)$/s)
  if (!match) return null
  const [, up, down, total, timestamp, note] = match
  return { up, down, total, timestamp, note }
}

export function PersonalUsage({data, compact = false}: {
  data: NonNullable<ReturnType<typeof personalUsage>>
  compact?: boolean
}) {
  const {up, down, total, timestamp} = data
  const sum = Number(up) + Number(down)
  return (
    <div className="tabular-nums text-left" title={'3X-UI · ' + timestamp}>
      <div className="flex items-baseline gap-2">
        <span className="text-xs font-medium text-muted-foreground">累计</span>
        <strong className={compact ? 'font-mono text-base font-semibold' : 'font-mono text-3xl font-semibold tracking-tight'}>{total}</strong>
        <span className="text-xs font-medium text-muted-foreground">GiB</span>
      </div>
      {!compact && <div className="my-3 flex h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
        {sum > 0 && <>
          <div className="bg-blue-500" style={{width: (100 * Number(up) / sum) + '%'}} />
          <div className="flex-1 bg-teal-500" />
        </>}
      </div>}
      <div className={compact ? 'grid gap-y-0.5 font-mono text-xs' : 'flex flex-wrap justify-between gap-2 font-mono text-xs text-muted-foreground'}>
        <span className="inline-flex items-center gap-1"><ArrowUpRight className="size-3.5 text-blue-500" />上传 {up} GiB</span>
        <span className="inline-flex items-center gap-1"><ArrowDownLeft className="size-3.5 text-teal-500" />下载 {down} GiB</span>
      </div>
    </div>
  )
}
