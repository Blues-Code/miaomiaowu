import { useEffect, useRef } from 'react'

type Turnstile = {
  render: (element: HTMLElement, options: {
    sitekey: string
    callback: (token: string) => void
    'expired-callback': () => void
    'error-callback': () => void
  }) => string
  remove: (id: string) => void
}

export function TurnstileWidget({ siteKey, onToken }: { siteKey: string; onToken: (token: string) => void }) {
  const containerRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const page = window as Window & { turnstile?: Turnstile }
    let widget: string | undefined
    const render = () => {
      const { turnstile } = page
      if (turnstile && containerRef.current) {
        widget = turnstile.render(containerRef.current, {
          sitekey: siteKey,
          callback: onToken,
          'expired-callback': () => onToken(''),
          'error-callback': () => onToken(''),
        })
      }
    }
    let script = document.querySelector<HTMLScriptElement>('script[data-turnstile]')
    if (!script) {
      script = document.createElement('script')
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
      script.async = true
      script.defer = true
      script.dataset.turnstile = 'true'
      document.head.appendChild(script)
    }
    if (page.turnstile) render()
    else script.addEventListener('load', render, { once: true })
    return () => {
      script.removeEventListener('load', render)
      if (widget !== undefined) page.turnstile?.remove(widget)
      onToken('')
    }
  }, [siteKey, onToken])
  return <div ref={containerRef} className='flex min-h-[65px] justify-center' />
}
