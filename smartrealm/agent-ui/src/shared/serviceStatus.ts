import type { AgentState, ProfilesSnapshot } from './types';

export function isServicesAllowed(profiles?: ProfilesSnapshot): boolean {
  if (!profiles) return true;
  if (typeof profiles.servicesAllowed === 'boolean') return profiles.servicesAllowed;
  return !profiles.localOnly && profiles.activeKind !== 'custom';
}

/** 分流、应用锁定、熔断页面是否可用；老后端没有这个字段时退回 servicesAllowed。 */
export function isProtectionAllowed(profiles?: ProfilesSnapshot): boolean {
  if (!profiles) return true;
  if (typeof profiles.protectionAllowed === 'boolean') return profiles.protectionAllowed;
  return isServicesAllowed(profiles);
}

export function isRemoteAllowed(profiles?: ProfilesSnapshot): boolean {
  if (!profiles) return true;
  if (typeof profiles.remoteAllowed === 'boolean') return profiles.remoteAllowed;
  return isServicesAllowed(profiles);
}

export function isMeshAllowed(profiles?: ProfilesSnapshot): boolean {
  if (!profiles) return true;
  if (typeof profiles.meshAllowed === 'boolean') return profiles.meshAllowed;
  return isServicesAllowed(profiles);
}

export function remoteStatus(r: AgentState['remote'], active = r?.activeSessions) {
  if (!r?.running) return '本机被控未开启';
  if (r.needsPerm) return '等待系统授权';
  if (active) return '本机正在被控';
  return r.publicReady ? '中转已连接' : r.publicLastError ? '中转未连接' : '正在连接中转';
}

export function shortHostOfURL(raw?: string): string {
  if (!raw) return '';
  try {
    return new URL(raw).host || raw;
  } catch {
    return raw;
  }
}

export function accountStatus(p?: ProfilesSnapshot, compact = false) {
  if (!p || p.localOnly) return '本地模式';
  if (p.smartRealmState === 'syncing') return compact ? '同步中' : '账号订阅同步中';
  if (p.smartRealmState === 'error') return compact ? '同步失败' : '账号订阅同步失败';
  if (compact) return p.smartRealmReady ? '可用' : '暂无订阅';
  return p.smartRealmReady ? '账号订阅可用' : '账号暂无可用订阅';
}

// 完整自建部署不一定自动签发组网密钥；在组网页保留自动接入选项。
export function needsMeshSetup(s: AgentState) {
  return !!s.profiles?.selfHosted && !s.profiles.meshUsingCustom && !s.mesh?.running && !s.mesh?.connecting;
}

// 与当前 tsnet 使用的 ipn.DefaultControlURL 一致。只有用户主动提交才会连接。
export const TAILSCALE_CONTROL = 'https://controlplane.tailscale.com';

export function isTailscale(url?: string) {
  return url?.trim().replace(/\/+$/, '').toLowerCase() === TAILSCALE_CONTROL;
}
