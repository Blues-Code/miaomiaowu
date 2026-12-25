import { useEffect } from 'react'
import { Check, Palette as PaletteIcon } from 'lucide-react'
import { useTheme, type Palette } from '@/context/theme-provider'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'

const PALETTES: Array<{
  id: Palette
  name: string
  desc: string
  swatches: [string, string, string, string]
  metaColor: string
}> = [
  {
    id: 'glacier',
    name: '冰川板岩',
    desc: '浅色 · 清透 AAA',
    swatches: ['#F2F6F9', '#E1EAF0', '#1F6F8B', '#142A36'],
    metaColor: '#F2F6F9',
  },
  {
    id: 'deeptide',
    name: '深海潮汐',
    desc: '深色 · 专业 AAA',
    swatches: ['#0B1622', '#132434', '#4FB3D9', '#E2EDF4'],
    metaColor: '#0B1622',
  },
  {
    id: 'basalt',
    name: '火山玄武岩',
    desc: '深色 · 监控 AAA',
    swatches: ['#15171A', '#1F2328', '#F0915A', '#E8EAED'],
    metaColor: '#15171A',
  },
]

export function ThemeSwitch() {
  const { palette, setPalette } = useTheme()
  const active = PALETTES.find((p) => p.id === palette) ?? PALETTES[0]

  useEffect(() => {
    const metaThemeColor = document.querySelector("meta[name='theme-color']")
    if (metaThemeColor) metaThemeColor.setAttribute('content', active.metaColor)
  }, [active.metaColor])

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant='outline'
          size='sm'
          aria-label={`切换配色：当前 ${active.name}`}
          title={`当前配色：${active.name}`}
          className='h-9 gap-2 px-2.5'
        >
          <span
            className='inline-block h-3.5 w-3.5 rounded-full border border-black/15 dark:border-white/20'
            style={{
              background: `linear-gradient(135deg, ${active.swatches[0]} 48%, ${active.swatches[2]} 52%)`,
            }}
          />
          <PaletteIcon className='size-4 opacity-80' />
          <span className='hidden text-xs font-medium sm:inline'>{active.name}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align='end' className='w-56'>
        <DropdownMenuLabel className='text-xs text-muted-foreground'>
          主题配色（与客户端同步）
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        {PALETTES.map((p) => {
          const isSelected = p.id === palette
          return (
            <DropdownMenuItem
              key={p.id}
              onClick={() => setPalette(p.id)}
              className='flex items-center justify-between gap-2.5 py-2'
            >
              <div className='flex items-center gap-2.5'>
                <div className='flex h-5 w-11 overflow-hidden rounded-md border border-black/10 dark:border-white/15'>
                  {p.swatches.map((hex, i) => (
                    <span key={i} className='flex-1' style={{ backgroundColor: hex }} />
                  ))}
                </div>
                <div className='flex flex-col'>
                  <span className='text-xs font-semibold leading-tight'>{p.name}</span>
                  <span className='text-[10.5px] text-muted-foreground'>{p.desc}</span>
                </div>
              </div>
              {isSelected && <Check className='size-4 text-primary' />}
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
