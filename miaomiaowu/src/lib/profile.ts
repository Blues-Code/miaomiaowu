import { api } from '@/lib/api'

export interface ProfileResponse {
  username: string
  email: string
  nickname: string
  avatar_url: string
  role: string
  is_admin: boolean
  two_factor_enabled?: boolean
  passkey_count?: number
  mandatory_2fa?: boolean
  require_2fa_setup?: boolean
}

export const profileQueryFn = async (): Promise<ProfileResponse> => {
  const response = await api.get('/api/user/profile')
  return response.data as ProfileResponse
}
