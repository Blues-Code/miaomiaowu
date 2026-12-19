import { useState } from 'react'
import { ChevronDown, Cpu } from 'lucide-react'

/**
 * 电脑硬件清单:Agent v0.4.1+ 随心跳上报(smartrealm/agent/inventory.go),
 * 服务端白名单清洗后挂在设备的 access.hw 上(smartrealm/ops/server/computer_hw.py)。
 * 三处字段名必须一致;所有字段可选——不同系统、台式机/笔记本能拿到的不一样,旧版 Agent 整个为空。
 */
export interface ComputerInventory {
  serial?: string
  manufacturer?: string
  modelId?: string
  productName?: string
  partNumber?: string
  chip?: string
  cpuCores?: number
  cpuDetail?: string
  gpu?: string
  memoryGB?: number
  diskTotalGB?: number
  diskFreeGB?: number
  osName?: string
  arch?: string
  bootTime?: number
  batteryPercent?: number
  charging?: boolean
  batteryCycles?: number
  batteryHealth?: number
  displays?: string[]
  lanIp?: string
  mac?: string
  timezone?: string
  language?: string
  collectedAt?: number
}

function fmtDate(ts?: number): string {
  return ts ? new Date(ts * 1000).toLocaleString('zh-CN', { hour12: false }) : ''
}

/** 开机时长:超过一天显示天数,便于发现“几周没重启”的机器 */
function uptime(boot?: number): string {
  if (!boot) return ''
  const sec = Math.max(0, Date.now() / 1000 - boot)
  const days = Math.floor(sec / 86400)
  const hours = Math.floor((sec % 86400) / 3600)
  return `${fmtDate(boot)}（已运行 ${days > 0 ? `${days} 天 ` : ''}${hours} 小时）`
}

/**
 * 字段表(表驱动):每行 [标签, 取值函数],空值行自动隐藏;调整顺序或增删字段只改这里。
 * 序列号排在最前:资产盘点、报修时最常用。
 */
const HW_FIELDS: Array<[string, (h: ComputerInventory) => string]> = [
  ['序列号', (h) => h.serial ?? ''],
  ['产品', (h) => [h.manufacturer && !h.productName?.startsWith(h.manufacturer) ? h.manufacturer : '', h.productName].filter(Boolean).join(' ')],
  ['型号标识', (h) => [h.modelId, h.partNumber].filter(Boolean).join(' · ')],
  ['芯片 / CPU', (h) =>
    [h.chip, h.cpuCores ? `${h.cpuCores} 线程` : '', h.cpuDetail].filter(Boolean).join(' · ')],
  ['GPU', (h) => h.gpu ?? ''],
  ['内存', (h) => (h.memoryGB ? `${h.memoryGB} GB` : '')],
  ['磁盘', (h) =>
    h.diskTotalGB
      ? `共 ${h.diskTotalGB} GB${h.diskFreeGB !== undefined ? ` · 剩余 ${h.diskFreeGB} GB（${Math.round((h.diskFreeGB / h.diskTotalGB) * 100)}%）` : ''}`
      : ''],
  ['系统', (h) => [h.osName, h.arch].filter(Boolean).join(' · ')],
  ['开机时间', (h) => uptime(h.bootTime)],
  ['电池', (h) =>
    h.batteryPercent === undefined
      ? ''
      : [
          `${h.batteryPercent}%${h.charging ? ' · 接通电源' : h.charging === false ? ' · 使用电池' : ''}`,
          h.batteryHealth ? `健康度 ${h.batteryHealth}%` : '',
          h.batteryCycles ? `循环 ${h.batteryCycles} 次` : '',
        ].filter(Boolean).join(' · ')],
  ['显示器', (h) => (h.displays ?? []).join('；')],
  ['局域网', (h) => [h.lanIp, h.mac ? `MAC ${h.mac}` : ''].filter(Boolean).join(' · ')],
  ['时区 / 语言', (h) => [h.timezone, h.language].filter(Boolean).join(' · ')],
  ['采集时间', (h) => fmtDate(h.collectedAt)],
]

/** 设备详情里的“硬件详情”折叠块;没有清单(旧版 Agent)时给出升级提示而不是空白 */
export function ComputerHardwarePanel({ hw, agentVersion }: { hw?: ComputerInventory; agentVersion?: string }) {
  const [open, setOpen] = useState(false)
  const rows = hw ? HW_FIELDS.map(([label, get]) => [label, get(hw)] as const).filter(([, v]) => v) : []
  const summary = hw ? [hw.productName, hw.chip, hw.memoryGB ? `${hw.memoryGB} GB` : ''].filter(Boolean).join(' · ') : ''

  return (
    <div className='mb-3 rounded-xl border border-border bg-muted/25 px-3 py-2 text-xs'>
      <button
        type='button'
        disabled={rows.length === 0}
        onClick={() => setOpen((v) => !v)}
        className='flex w-full items-center gap-2 text-left disabled:cursor-default'
      >
        <Cpu className='size-3.5 shrink-0 text-muted-foreground' />
        <span className='font-medium text-foreground'>硬件详情</span>
        <span className='min-w-0 flex-1 truncate text-muted-foreground'>
          {rows.length > 0
            ? summary
            : `Agent ${agentVersion || ''} 未上报硬件信息，升级到 v0.4.1 及以上后自动出现`}
        </span>
        {rows.length > 0 && (
          <ChevronDown className={`size-3.5 shrink-0 text-muted-foreground transition-transform ${open ? 'rotate-180' : ''}`} />
        )}
      </button>
      {open && rows.length > 0 && (
        <dl className='mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 sm:grid-cols-[auto_1fr_auto_1fr]'>
          {rows.map(([label, value]) => (
            <div key={label} className='contents'>
              <dt className='whitespace-nowrap text-muted-foreground'>{label}</dt>
              <dd className='break-all text-foreground'>{value}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  )
}
