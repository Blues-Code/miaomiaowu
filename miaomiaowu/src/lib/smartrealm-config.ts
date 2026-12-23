export const SR_TARGET_IP =
  (import.meta.env.VITE_SR_TARGET_IP ?? '192.0.2.10').trim() || '192.0.2.10'

export const SR_SITE_HOST =
  (import.meta.env.VITE_SR_SITE_HOST ?? 'sub.example.com').trim() ||
  'sub.example.com'

export const SR_CN_ENTRY_ORIGIN = (
  import.meta.env.VITE_SR_CN_ENTRY_ORIGIN ?? 'https://mesh.smartrealm.net'
)
  .trim()
  .replace(/\/+$/, '')
