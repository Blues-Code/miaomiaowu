import type { AgentState, PendingRemotePeer } from '../shared/types';

export const SELF_REMOTE_MESSAGE = '这是本机，请输入其他设备的 ID';

const ipv4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export function remoteTargetFromInput(value: string) {
  const dev = value.trim();
  const isURL = /^https?:\/\//i.test(dev);
  const isIP = ipv4.test(dev);
  return { deviceId: isIP || isURL ? '' : dev, ip: isIP ? dev : '', url: isURL ? dev : '' };
}

function compactID(id?: string) {
  return (id || '').replace(/[\s-]/g, '').toUpperCase();
}

// 与服务端一致：设备同名不代表同一台，已知 ID 冲突时也不能凭旧 IP 复用会话。
export function sameRemoteDevice(session: PendingRemotePeer, deviceId?: string, ip?: string) {
  if (session.deviceId && deviceId) return compactID(session.deviceId) === compactID(deviceId);
  return !!ip && session.ip === ip;
}

/** 只比较设备标识和实际目标地址。embedUrl 是本机转发桥，不能用来判断远端身份。 */
export function isSelfRemoteTarget(
  state: AgentState | null,
  target: PendingRemotePeer & { self?: boolean; remoteUrl?: string },
): boolean {
  if (target.self) return true;
  const id = compactID(target.deviceId);
  const short = compactID(state?.remote?.deviceCode);
  const full = compactID(state?.remote?.deviceId);
  if (id && (id === full || id === short || (!full && short.length === 8 && id.startsWith(short)))) return true;

  const selfIP = state?.mesh?.selfIP;
  const localHost = (host: string) =>
    (host !== '' && host === selfIP) || host === 'localhost' || host === '[::1]' || host === '::1' ||
    host === '0.0.0.0' || host === '[::]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  if (localHost((target.ip || '').trim()) || localHost((target.deviceId || '').trim().toLowerCase())) return true;
  // 已知设备 ID 时列表走后端重新解析，旧版缓存的 localhost 链接不能代表对方地址。
  const url = target.url || (!id && target.remoteUrl);
  if (!url) return false;
  try {
    return localHost(new URL(url).hostname.replace(/\.$/, ''));
  } catch {
    return false;
  }
}

export interface ParsedInvite {
  device: string;
  code: string;
  isInvite: boolean;
}

export function formatDeviceCode(raw?: string | null): string {
  const clean = (raw || '').replace(/[^a-fA-F0-9]/g, '').toUpperCase();
  if (clean.length === 8) return clean.slice(0, 4) + ' ' + clean.slice(4);
  return (raw || '').trim();
}

/**
 * Parse CloudRealm copied invite text, direct URLs, or "ID CODE" pairs.
 */
export function parseRemoteInvite(raw?: string | null): ParsedInvite | null {
  const text = String(raw || '').trim();
  if (!text) return null;
  let device = '';
  let code = '';
  let matchedInvite = false;

  // 1. Direct URL: http://100.64.x.x:7444/t/CODE
  const urlMatch = text.match(/https?:\/\/([0-9a-zA-Z._-]+)(?::\d+)?\/t\/([A-Za-z0-9]{4,24})/i);
  if (urlMatch) {
    return { device: urlMatch[1], code: urlMatch[2], isInvite: true };
  }

  // 2. Structured CloudRealm invite fields (multi-line or single-line)
  const idLabelMatch = text.match(
    /(?:设备\s*ID|Device\s*ID|设备码|ID)\s*[:：]\s*([0-9a-f]{4}[\s-]*[0-9a-f]{4}[0-9a-f-]*|\d{1,3}(?:\.\d{1,3}){3})/i,
  );
  if (idLabelMatch) {
    const v = idLabelMatch[1].trim();
    device = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(v) ? v : formatDeviceCode(v);
    matchedInvite = true;
  }
  const codeLabelMatch = text.match(
    /(?:临时验证码|安全密码|永久密码|验证码|密码|Code|Pass(?:word)?)\s*[:：]\s*([^\s\r\n]{4,24})/i,
  );
  if (codeLabelMatch) {
    code = codeLabelMatch[1].trim();
    matchedInvite = true;
  }
  if (matchedInvite && (device || code)) {
    return { device, code, isInvite: true };
  }

  // 3. Whitespace/newline pair: "E940 A61B G38ZZD" / "E940A61B G38ZZD" / "100.64.0.3 G38ZZD"
  const pairHex = text.match(
    /^([0-9a-fA-F]{4})[\s-]*([0-9a-fA-F]{4})[\s,;，；|/]+([A-Za-z0-9!@#$%^&*._-]{4,24})$/,
  );
  if (pairHex) {
    return { device: (pairHex[1] + ' ' + pairHex[2]).toUpperCase(), code: pairHex[3], isInvite: true };
  }
  const pairIP = text.match(
    /^(\d{1,3}(?:\.\d{1,3}){3})[\s,;，；|/]+([A-Za-z0-9!@#$%^&*._-]{4,24})$/,
  );
  if (pairIP) {
    return { device: pairIP[1], code: pairIP[2], isInvite: true };
  }
  return null;
}
