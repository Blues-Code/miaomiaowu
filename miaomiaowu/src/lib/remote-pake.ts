/**
 * 网页远控的验证码互相校验(CPACE-RISTR255-SHA512,draft-irtf-cfrg-cpace-17)。
 *
 * 验证码不经过信令服务器;登录后用协商出的密钥校验 SDP(DTLS 指纹)并加密 443 中继内容。
 * 必须与 smartrealm/agent/remote_pake.go 保持一致,两端共用
 * smartrealm/agent/testdata/remote_pake_vectors.json(npm run test:pake)。
 */
import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { ed25519, ristretto255, ristretto255_hasher, x25519 } from '@noble/curves/ed25519.js'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256, sha512 } from '@noble/hashes/sha2.js'
import { bytesToHex, concatBytes } from '@noble/hashes/utils.js'

const VERSION = 1
const NONCE_LEN = 32
const DSI = 'CPaceRistretto255'
const Point = ristretto255.Point

export interface PakeHello {
  v: number
  nonce: string
}
export interface PakeOffer {
  v: number
  nonce: string
  salt: string
  temp: string
  perm: string
}
interface PakeShare {
  y: string
  tag: string
}
export interface PakeReply {
  v: number
  temp: PakeShare
  perm: PakeShare
}

const utf8 = (s: string) => new TextEncoder().encode(s)

function toB64(b: Uint8Array): string {
  let s = ''
  for (const x of b) s += String.fromCharCode(x)
  return btoa(s)
}

function fromB64(s: unknown, len: number): Uint8Array {
  const raw = atob(String(s))
  if (raw.length !== len) throw new Error('invalid length')
  return Uint8Array.from(raw, (c) => c.charCodeAt(0))
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

function prependLen(b: Uint8Array): Uint8Array {
  const len: number[] = []
  let n = b.length
  while (n >= 128) {
    len.push((n & 0x7f) | 0x80)
    n >>= 7
  }
  len.push(n)
  return concatBytes(Uint8Array.from(len), b)
}

const lvCat = (...parts: Uint8Array[]) => concatBytes(...parts.map(prependLen))

function generator(prs: Uint8Array, ci: Uint8Array, sid: Uint8Array) {
  const pad = Math.max(0, 128 - 1 - prependLen(prs).length - prependLen(utf8(DSI)).length)
  return ristretto255_hasher.deriveToCurve!(sha512(lvCat(utf8(DSI), prs, new Uint8Array(pad), ci, sid)))
}

function sampleScalar(): Uint8Array {
  const b = crypto.getRandomValues(new Uint8Array(32))
  b[31] &= 0x0f // 小于 2^252,草案推荐的取样方式
  return b
}

const scalarFrom = (b: Uint8Array) => BigInt(`0x${bytesToHex(Uint8Array.from(b).reverse())}`)

function isk(sid: Uint8Array, k: Uint8Array, ya: Uint8Array, yb: Uint8Array): Uint8Array {
  return sha512(concatBytes(lvCat(utf8(`${DSI}_ISK`), sid, k), lvCat(ya, utf8('host'), yb, utf8('viewer'))))
}

function confirmTag(key: Uint8Array, sid: Uint8Array, y: Uint8Array, ad: string): Uint8Array {
  return hmac(sha512, sha512(concatBytes(utf8('CPaceMac'), sid, key)), lvCat(y, utf8(ad)))
}

function share(prs: Uint8Array, ci: Uint8Array, sid: Uint8Array, ya: Uint8Array, scalar: Uint8Array) {
  const y = scalarFrom(scalar)
  // 编码无效时 fromBytes 抛出异常;结果为单位元时必须中止
  const k = Point.fromBytes(ya).multiply(y)
  if (k.is0()) throw new Error('invalid share')
  const yb = generator(prs, ci, sid).multiply(y).toBytes()
  const key = isk(sid, k.toBytes(), ya, yb)
  return { key, out: { y: toB64(yb), tag: toB64(confirmTag(key, sid, yb, 'viewer')) } }
}

export function newPakeHello(): PakeHello {
  return { v: VERSION, nonce: toB64(crypto.getRandomValues(new Uint8Array(NONCE_LEN))) }
}

export function isPakeOffer(v: unknown): v is PakeOffer {
  return !!v && typeof v === 'object' && (v as PakeOffer).v === VERSION
}

/**
 * 应答目标电脑的 offer。用户输入的可能是临时码或永久密码,两种都算,由目标电脑判断。
 * 数据无效时抛出异常。scalars 仅供测试。
 */
export function answerPakeOffer(
  hello: PakeHello,
  offer: PakeOffer,
  code: string,
  deviceCode: string,
  sessionId: string,
  scalars = { temp: sampleScalar(), perm: sampleScalar() },
) {
  const sid = concatBytes(fromB64(hello.nonce, NONCE_LEN), fromB64(offer.nonce, NONCE_LEN))
  const tempYa = fromB64(offer.temp, 32)
  const permYa = fromB64(offer.perm, 32)
  const ci = (kind: string) =>
    lvCat(utf8('sr-remote-pake-v1'), utf8(kind), utf8('web'), utf8(deviceCode), utf8(sessionId))
  const plain = code.trim()
  const permHash = bytesToHex(sha256(utf8(`sr-remote-perm:${offer.salt}:${plain}`)))
  const temp = share(utf8(`temp:${plain.toUpperCase()}`), ci('temp'), sid, tempYa, scalars.temp)
  const perm = share(utf8(`perm:${permHash}`), ci('perm'), sid, permYa, scalars.perm)
  const reply: PakeReply = { v: VERSION, temp: temp.out, perm: perm.out }

  return {
    reply,
    /** 核对目标电脑的标签。返回 null 说明应答方不知道验证码,连接的不是对方本人。 */
    confirm(result: unknown): PakeSession | null {
      const r = (result || {}) as { kind?: unknown; tag?: unknown }
      const pick = r.kind === 'temp' ? { ya: tempYa, key: temp.key } : r.kind === 'perm' ? { ya: permYa, key: perm.key } : null
      if (!pick) return null
      try {
        const ok = equalBytes(fromB64(r.tag, 64), confirmTag(pick.key, sid, pick.ya, 'host'))
        return ok ? new PakeSession(pick.key) : null
      } catch {
        return null
      }
    },
  }
}

/**
 * 同账号免密:一次性密钥,公钥交给面板写进票据。必须与 smartrealm/agent/remote_web_ticket.go 保持一致。
 * secret 仅供测试指定。
 */
export function newTicketKey(secret = x25519.utils.randomSecretKey()) {
  const viewerPub = x25519.getPublicKey(secret)
  return {
    publicKey: toB64(viewerPub),
    /** 用面板给出的设备公钥核对目标电脑的应答。返回 null 说明应答方不是所选的电脑。 */
    confirm(proof: unknown, hostKey: string, deviceId: string, sessionId: string, nonce: string): PakeSession | null {
      const p = (proof || {}) as { key?: unknown; sig?: unknown }
      try {
        const hostPub = fromB64(p.key, 32)
        const transcript = lvCat(
          utf8('sr-web-ticket-v2'), utf8(deviceId.toLowerCase()), utf8(sessionId), utf8(nonce), viewerPub, hostPub,
        )
        if (!ed25519.verify(fromB64(p.sig, 64), transcript, fromB64(hostKey, 32))) return null
        return new PakeSession(sha512(lvCat(utf8('sr-web-ticket-v2-key'), transcript, x25519.getSharedSecret(secret, hostPub))))
      } catch {
        return null
      }
    },
  }
}

const FRAME_TEXT = 1
const FRAME_BINARY = 2

/** 登录成功后的会话密钥。收发序号在整个会话内递增,同一密钥不会重复使用随机数。 */
export class PakeSession {
  private txSeq = 0
  private rxSeq = 0
  private readonly txKey: Uint8Array
  private readonly rxKey: Uint8Array
  private readonly isk: Uint8Array

  constructor(sessionKey: Uint8Array) {
    this.isk = sessionKey
    this.txKey = this.key('relay-v2h')
    this.rxKey = this.key('relay-h2v')
  }

  private key(label: string): Uint8Array {
    return hmac(sha512, this.isk, utf8(`sr-remote-web-v1:${label}`)).slice(0, 32)
  }

  private sdpMac(label: string, ...parts: string[]): string {
    return toB64(hmac(sha512, this.key(label), lvCat(...parts.map(utf8))))
  }

  offerMac(sdp: string, codec: string): string {
    return this.sdpMac('offer', sdp, codec)
  }

  verifyAnswer(offerSdp: string, sdp: string, codec: string, mac: unknown): boolean {
    return typeof mac === 'string' && equalBytes(utf8(mac), utf8(this.sdpMac('answer', offerSdp, sdp, codec)))
  }

  private static nonce(seq: number): Uint8Array<ArrayBuffer> {
    const n = new Uint8Array(12)
    new DataView(n.buffer).setBigUint64(4, BigInt(seq), false)
    return n
  }

  sealText(text: string): Uint8Array<ArrayBuffer> {
    this.txSeq++
    const sealed = chacha20poly1305(this.txKey, PakeSession.nonce(this.txSeq)).encrypt(
      concatBytes(Uint8Array.of(FRAME_TEXT), utf8(text)),
    )
    return new Uint8Array(sealed)
  }

  /** 解密中继数据;被改动、重放或未加密的数据会抛出异常。 */
  open(data: unknown): string | Uint8Array<ArrayBuffer> {
    if (!(data instanceof ArrayBuffer)) throw new Error('unencrypted relay data')
    this.rxSeq++
    const plain = chacha20poly1305(this.rxKey, PakeSession.nonce(this.rxSeq)).decrypt(new Uint8Array(data))
    if (plain[0] === FRAME_TEXT) return new TextDecoder().decode(plain.subarray(1))
    if (plain[0] === FRAME_BINARY) return new Uint8Array(plain.subarray(1))
    throw new Error('unknown relay frame')
  }
}
