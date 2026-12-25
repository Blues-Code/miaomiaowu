import { createContext, useContext, useEffect, useState, useMemo } from 'react'
import { getCookie, setCookie, removeCookie } from '@/lib/cookies'

export type Palette = 'glacier' | 'deeptide' | 'basalt'
type Theme = 'dark' | 'light' | 'system'
type ResolvedTheme = Exclude<Theme, 'system'>

const DEFAULT_PALETTE: Palette = 'glacier'
const PALETTE_COOKIE_NAME = 'sr-ui-palette'
const THEME_COOKIE_NAME = 'vite-ui-theme'
const COOKIE_MAX_AGE = 60 * 60 * 24 * 365 // 1 year

function isValidPalette(v: string | undefined): v is Palette {
  return v === 'glacier' || v === 'deeptide' || v === 'basalt'
}

function paletteToMode(p: Palette): ResolvedTheme {
  return p === 'glacier' ? 'light' : 'dark'
}

type ThemeProviderProps = {
  children: React.ReactNode
  defaultTheme?: Theme
  storageKey?: string
}

type ThemeProviderState = {
  defaultTheme: Theme
  resolvedTheme: ResolvedTheme
  theme: Theme
  palette: Palette
  setTheme: (theme: Theme) => void
  setPalette: (palette: Palette) => void
  resetTheme: () => void
}

const initialState: ThemeProviderState = {
  defaultTheme: 'light',
  resolvedTheme: 'light',
  theme: 'light',
  palette: DEFAULT_PALETTE,
  setTheme: () => null,
  setPalette: () => null,
  resetTheme: () => null,
}

const ThemeContext = createContext<ThemeProviderState>(initialState)

export function ThemeProvider({
  children,
  defaultTheme = 'light',
  storageKey = THEME_COOKIE_NAME,
  ...props
}: ThemeProviderProps) {
  const [palette, _setPalette] = useState<Palette>(() => {
    const saved = getCookie(PALETTE_COOKIE_NAME)
    if (isValidPalette(saved)) return saved
    const legacy = getCookie(storageKey)
    if (legacy === 'dark') return 'deeptide'
    return DEFAULT_PALETTE
  })

  const resolvedTheme = useMemo<ResolvedTheme>(() => paletteToMode(palette), [palette])
  const theme: Theme = resolvedTheme

  useEffect(() => {
    const root = window.document.documentElement
    root.classList.remove('light', 'dark')
    root.classList.add(resolvedTheme)
    root.setAttribute('data-palette', palette)
  }, [palette, resolvedTheme])

  const setPalette = (next: Palette) => {
    const safe: Palette = isValidPalette(next) ? next : DEFAULT_PALETTE
    const mode = paletteToMode(safe)
    setCookie(PALETTE_COOKIE_NAME, safe, COOKIE_MAX_AGE)
    setCookie(storageKey, mode, COOKIE_MAX_AGE)
    _setPalette(safe)
  }

  const setTheme = (next: Theme) => {
    if (next === 'dark') {
      setPalette(palette === 'basalt' ? 'basalt' : 'deeptide')
    } else if (next === 'light') {
      setPalette('glacier')
    } else {
      const dark = window.matchMedia('(prefers-color-scheme: dark)').matches
      setPalette(dark ? 'deeptide' : 'glacier')
    }
  }

  const resetTheme = () => {
    removeCookie(PALETTE_COOKIE_NAME)
    removeCookie(storageKey)
    _setPalette(DEFAULT_PALETTE)
  }

  const contextValue: ThemeProviderState = {
    defaultTheme,
    resolvedTheme,
    theme,
    palette,
    setTheme,
    setPalette,
    resetTheme,
  }

  return (
    <ThemeContext value={contextValue} {...props}>
      {children}
    </ThemeContext>
  )
}

// eslint-disable-next-line react-refresh/only-export-components
export const useTheme = () => {
  const context = useContext(ThemeContext)
  if (!context) throw new Error('useTheme must be used within a ThemeProvider')
  return context
}
