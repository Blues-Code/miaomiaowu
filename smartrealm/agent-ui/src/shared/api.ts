export const urlParams = new URLSearchParams(window.location.search);
export const authToken = urlParams.get('t') || '';
export const isMiniMode = urlParams.get('mode') === 'mini';
export const isRemoteWindowMode = urlParams.get('mode') === 'remote';
export const isWindowsOS = /win/i.test(navigator.platform || navigator.userAgent || '');
export const isMacOS = /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || '');

export async function apiGet<T>(path: string): Promise<T> {
  const sep = path.includes('?') ? '&' : '?';
  const res = await fetch(`${path}${sep}t=${encodeURIComponent(authToken)}`, {
    cache: 'no-store',
  });
  if (!res.ok) {
    throw new Error(`请求失败 (${res.status})`);
  }
  return (await res.json()) as T;
}

/** 对方客户端版本旧,需用户确认后才会把验证码原文发给它(以 allowLegacyHost 重试)。 */
export class LegacyHostError extends Error {}

/** 请求失败时保留后端返回的完整内容，供界面判断下一步。 */
export class ApiError extends Error {
  constructor(message: string, readonly data: Record<string, unknown>) {
    super(message);
  }
}

export async function apiPost<T extends Record<string, unknown> = Record<string, unknown>>(
  path: string,
  body?: Record<string, unknown>,
): Promise<T> {
  const sep = path.includes('?') ? '&' : '?';
  const res = await fetch(`${path}${sep}t=${encodeURIComponent(authToken)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  let data: Record<string, unknown> = {};
  let rawText = '';
  try {
    rawText = await res.text();
    if (rawText) {
      data = JSON.parse(rawText) as Record<string, unknown>;
    }
  } catch {
    // non-JSON body on error or empty 200
  }
  if (!res.ok || data.ok === false) {
    const errMsg =
      typeof data.error === 'string' && data.error
        ? data.error
        : rawText.trim() && rawText.trim().length < 200
          ? rawText.trim()
          : `请求失败 (${res.status})`;
    throw data.legacyHost === true ? new LegacyHostError(errMsg) : new ApiError(errMsg, data);
  }
  return data as T;
}

export function postNativeMac(msg: Record<string, unknown>): void {
  try {
    window.webkit?.messageHandlers?.srNative?.postMessage(msg);
  } catch {
    // non-WKWebView environment
  }
}
