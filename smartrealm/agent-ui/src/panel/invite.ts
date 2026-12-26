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
  const urlMatch = text.match(/https?:\/\/([0-9a-zA-Z._-]+)(?::\d+)?\/t\/([A-Za-z0-9]{4,24})/);
  if (urlMatch) {
    return { device: urlMatch[1], code: urlMatch[2], isInvite: true };
  }

  // 2. Structured CloudRealm invite fields (multi-line or single-line)
  const idLabelMatch = text.match(
    /(?:设备\s*ID|Device\s*ID|设备码|ID)\s*[:：]\s*([0-9a-fA-F]{4}\s*[0-9a-fA-F]{4}|\d{1,3}(?:\.\d{1,3}){3})/i,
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
    /^([0-9a-fA-F]{4})\s*([0-9a-fA-F]{4})[\s,;，；|/]+([A-Za-z0-9!@#$%^&*._-]{4,24})$/,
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
