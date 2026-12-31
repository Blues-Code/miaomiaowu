import { create } from 'zustand'
import { removeCookie } from '@/lib/cookies'

// 登录令牌在 HttpOnly Cookie 里,页面脚本读不到。这里只记「登录过」,用来决定显示登录页还是控制台;
// 会话是否真的有效由服务端判断,失效时接口返回 401 再清掉。
const SIGNED_IN_KEY = 'mmw-signed-in'
const SWITCHED_KEY = 'mmw-account-switched'

// 会话 Cookie 由同站点标签页共享。换号后让其余控制台重新取身份及数据，
// 避免它们用新账号的权限操作旧账号页面。只传时间，不存用户名或令牌。
export function announceAccountSwitch() {
  try {
    localStorage.setItem(SWITCHED_KEY, String(Date.now()))
  } catch {
    // 禁用本地存储的浏览器仍可在当前标签页继续。
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === SWITCHED_KEY && useAuthStore.getState().auth.signedIn && window.location.pathname !== '/login') {
      window.location.replace('/')
    }
  })
}

interface AuthState {
  auth: {
    signedIn: boolean
    setSignedIn: () => void
    reset: () => void
  }
}

function remember(signedIn: boolean) {
  try {
    if (signedIn) localStorage.setItem(SIGNED_IN_KEY, '1')
    else localStorage.removeItem(SIGNED_IN_KEY)
  } catch {
    // 存储被禁用时,刷新页面后需要重新登录
  }
}

function wasSignedIn(): boolean {
  try {
    return localStorage.getItem(SIGNED_IN_KEY) === '1'
  } catch {
    return false
  }
}

export const useAuthStore = create<AuthState>()((set) => {
  removeCookie('traffic_info_access_token') // 旧版本把令牌存在脚本能读到的 Cookie 里

  const update = (signedIn: boolean) => {
    remember(signedIn)
    set((state) => ({ auth: { ...state.auth, signedIn } }))
  }
  return {
    auth: {
      signedIn: wasSignedIn(),
      setSignedIn: () => update(true),
      reset: () => update(false),
    },
  }
})
