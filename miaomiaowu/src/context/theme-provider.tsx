import { createContext, useContext, useEffect, useState, useMemo } from 'react'
import { getCookie, setCookie, removeCookie } from '@/lib/cookies'

export type Palette = 'system' | 'glacier' | 'deeptide' | 'basalt'
export type ResolvedPalette = Exclude<Palette, 'system'>
type Theme = 'dark' | 'light' | 'system'
type ResolvedTheme = Exclude<Theme, 'system'>

const DEFAULT_PALETTE: Palette = 'system'
const PALETTE_COOKIE_NAME = 'sr-ui-palette'
const THEME_COOKIE_NAME = 'vite-ui-theme'
const COOKIE_MAX_AGE = 60 * 60 * 24 * 365 // 1 year

function isValidPalette(v: string | undefined): v is Palette {
  return v === 'system' || v === 'glacier' || v === 'deeptide' || v === 'basalt'
}

function getSystemDark(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false
  return window.matchMedia('(prefers-color-scheme: dark)').matches
}

type ThemeProviderProps = {
  children: React.ReactNode
  defaultTheme?: Theme
  storageKey?: string
}

type ThemeProviderState = {
  defaultTheme: Theme
  resolvedTheme: ResolvedTheme
  resolvedPalette: ResolvedPalette
  theme: Theme
  palette: Palette
  setTheme: (theme: Theme) => void
  setPalette: (palette: Palette) => void
  resetTheme: () => void
}

const initialState: ThemeProviderState = {
  defaultTheme: 'system',
  resolvedTheme: 'light',
  resolvedPalette: 'glacier',
  theme: 'system',
  palette: DEFAULT_PALETTE,
  setTheme: () => null,
  setPalette: () => null,
  resetTheme: () => null,
}

const ThemeContext = createContext<ThemeProviderState>(initialState)

export function ThemeProvider({
  children,
  defaultTheme = 'system',
  storageKey = THEME_COOKIE_NAME,
  ...props
}: ThemeProviderProps) {
  const [palette, _setPalette] = useState<Palette>(() => {
    const saved = getCookie(PALETTE_COOKIE_NAME)
    if (isValidPalette(saved)) return saved
    const legacy = getCookie(storageKey)
    if (legacy === 'dark') return 'deeptide'
    if (legacy === 'light') return 'glacier'
    return DEFAULT_PALETTE
  })
  const [systemDark, setSystemDark] = useState<boolean>(() => getSystemDark())

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches)
    setSystemDark(mq.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  const resolvedPalette = useMemo<ResolvedPalette>(() => {
    if (palette === 'system') return systemDark ? 'deeptide' : 'glacier'
    return palette
  }, [palette, systemDark])

  const resolvedTheme: ResolvedTheme = resolvedPalette === 'glacier' ? 'light' : 'dark'
  const theme: Theme = palette === 'system' ? 'system' : resolvedTheme

  useEffect(() => {
    const root = window.document.documentElement
    root.classList.remove('light', 'dark')
    root.classList.add(resolvedTheme)
    root.setAttribute('data-palette', resolvedPalette)
  }, [resolvedPalette, resolvedTheme])

  const setPalette = (next: Palette) => {
    const safe: Palette = isValidPalette(next) ? next : DEFAULT_PALETTE
    const mode: Theme = safe === 'system' ? 'system' : (safe === 'glacier' ? 'light' : 'dark')
    setCookie(PALETTE_COOKIE_NAME, safe, COOKIE_MAX_AGE)
    setCookie(storageKey, mode, COOKIE_MAX_AGE)
    _setPalette(safe)
  }

  const setTheme = (next: Theme) => {
    if (next === 'system') setPalette('system')
    else if (next === 'dark') setPalette(palette === 'basalt' ? 'basalt' : 'deeptide')
    else setPalette('glacier')
  }

  const resetTheme = () => {
    removeCookie(PALETTE_COOKIE_NAME)
    removeCookie(storageKey)
    _setPalette(DEFAULT_PALETTE)
  }

  const contextValue = {
    defaultTheme,
    resolvedTheme,
    resolvedPalette,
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
