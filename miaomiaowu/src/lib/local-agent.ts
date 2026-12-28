import { useEffect, useState } from 'react'

export interface LocalAgentProbe {
  version: string
  deviceId?: string
  computer?: string
  model?: string
  osUser?: string
  os?: string
  arch?: string
  label?: string
  proxyActive?: boolean
  autoUpgrade?: boolean
  canTrigger?: boolean
}

let cachedProbe: LocalAgentProbe | null = null
let cachedAt = 0
let inflight: Promise<LocalAgentProbe | null> | null = null

export async function probeLocalLoopbackAgent(
  force = false
): Promise<LocalAgentProbe | null> {
  if (typeof window === 'undefined') return null
  const now = Date.now()
  if (!force && cachedProbe && now - cachedAt < 4000) {
    return cachedProbe
  }
  if (inflight) return inflight

  inflight = (async () => {
    const ctrl = new AbortController()
    const timer = window.setTimeout(() => ctrl.abort(), 1500)
    try {
      const res = await fetch(`http://127.0.0.1:28931/version?t=${Date.now()}`, {
        method: 'GET',
        mode: 'cors',
        signal: ctrl.signal,
      })
      if (!res.ok) return null
      const data = (await res.json()) as LocalAgentProbe
      if (!data || typeof data.version !== 'string') return null
      cachedProbe = data
      cachedAt = Date.now()
      return data
    } catch {
      return null
    } finally {
      window.clearTimeout(timer)
      inflight = null
    }
  })()

  return inflight
}

export function useLocalAgentDeviceId(enabled = true): string | null {
  const [deviceId, setDeviceId] = useState<string | null>(
    () => cachedProbe?.deviceId ?? null
  )

  useEffect(() => {
    if (!enabled) return
    let alive = true
    const run = () => {
      void probeLocalLoopbackAgent().then((hit) => {
        if (alive && hit?.deviceId) {
          setDeviceId(hit.deviceId)
        }
      })
    }
    run()
    const onFocus = () => run()
    window.addEventListener('focus', onFocus)
    return () => {
      alive = false
      window.removeEventListener('focus', onFocus)
    }
  }, [enabled])

  return deviceId
}
