export interface AVCCFrame {
  avccData: Uint8Array;
  avcC: Uint8Array | null;
  codecStr: string;
}

/**
 * Parse Annex-B (00 00 00 01 / 00 00 01) into individual NALUs.
 */
export function splitAnnexBNALUs(bytes: Uint8Array): Uint8Array[] {
  const nalus: Uint8Array[] = [];
  const n = bytes.length;
  const findStart = (pos: number): [number, number] => {
    for (let j = pos; j + 2 < n; j++) {
      if (bytes[j] === 0 && bytes[j + 1] === 0) {
        if (bytes[j + 2] === 1) return [j, 3];
        if (j + 3 < n && bytes[j + 2] === 0 && bytes[j + 3] === 1) return [j, 4];
      }
    }
    return [-1, 0];
  };
  let [start, scLen] = findStart(0);
  while (start !== -1) {
    const bodyStart = start + scLen;
    const [nextStart, nextLen] = findStart(bodyStart);
    const bodyEnd = nextStart === -1 ? n : nextStart;
    if (bodyEnd > bodyStart) {
      nalus.push(bytes.subarray(bodyStart, bodyEnd));
    }
    start = nextStart;
    scLen = nextLen;
  }
  return nalus;
}

/**
 * Convert Annex-B frame to standard AVCC (4-byte length prefix) + extract avcC description on keyframes.
 * AVCC works universally on Safari / macOS WKWebView AND Chromium / Windows WebView2 hardware VideoDecoder.
 */
export function annexBToAVCC(payload: Uint8Array): AVCCFrame {
  const nalus = splitAnnexBNALUs(payload);
  let sps: Uint8Array | null = null;
  let pps: Uint8Array | null = null;
  const vcl: Uint8Array[] = [];
  let totalBytes = 0;

  for (const u of nalus) {
    const nt = u[0] & 0x1f;
    if (nt === 7) {
      sps = u;
      continue;
    }
    if (nt === 8) {
      pps = u;
      continue;
    }
    vcl.push(u);
    totalBytes += 4 + u.length;
  }

  let avcC: Uint8Array | null = null;
  let codecStr = '';
  if (sps && pps && sps.length >= 4) {
    avcC = new Uint8Array(11 + sps.length + pps.length);
    avcC[0] = 1;
    avcC[1] = sps[1];
    avcC[2] = sps[2];
    avcC[3] = sps[3];
    avcC[4] = 0xff;
    avcC[5] = 0xe1;
    avcC[6] = (sps.length >> 8) & 0xff;
    avcC[7] = sps.length & 0xff;
    avcC.set(sps, 8);
    const pOff = 8 + sps.length;
    avcC[pOff] = 1;
    avcC[pOff + 1] = (pps.length >> 8) & 0xff;
    avcC[pOff + 2] = pps.length & 0xff;
    avcC.set(pps, pOff + 3);
    const hx = (b: number) => b.toString(16).padStart(2, '0').toUpperCase();
    codecStr = 'avc1.' + hx(sps[1]) + hx(sps[2]) + hx(sps[3]);
  }

  const avccData = new Uint8Array(totalBytes);
  let off = 0;
  for (const u of vcl) {
    const len = u.length;
    avccData[off] = (len >>> 24) & 0xff;
    avccData[off + 1] = (len >>> 16) & 0xff;
    avccData[off + 2] = (len >>> 8) & 0xff;
    avccData[off + 3] = len & 0xff;
    avccData.set(u, off + 4);
    off += 4 + len;
  }
  return { avccData, avcC, codecStr };
}
