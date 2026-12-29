// 用 Go 端生成的数据检查网页端的验证码互相校验实现。运行:npm run test:pake
import assert from 'node:assert/strict'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('..', import.meta.url))
const v = JSON.parse(await readFile(join(root, '../smartrealm/agent/testdata/remote_pake_vectors.json'), 'utf8'))
const dir = await mkdtemp(join(root, 'node_modules/.pake-test-'))
const outfile = join(dir, 'pake.mjs')
await build({ entryPoints: [join(root, 'src/lib/remote-pake.ts')], bundle: true, format: 'esm', outfile, logLevel: 'error' })
const { answerPakeOffer, isPakeOffer, newPakeHello, newTicketKey } = await import(pathToFileURL(outfile))
await rm(dir, { recursive: true })

const hex = (s) => Uint8Array.from(Buffer.from(s, 'hex'))
const buf = (b64) => Uint8Array.from(Buffer.from(b64, 'base64')).buffer
const scalars = () => ({ temp: hex(v.scalarTemp), perm: hex(v.scalarPerm) })
const run = () => answerPakeOffer(v.hello, v.offer, v.code, v.deviceCode, v.channel, scalars())

test('matches the Go implementation', () => {
  assert.ok(isPakeOffer(v.offer))
  assert.deepEqual(run().reply, v.reply)
  assert.ok(run().confirm(v.resultPerm))
  const s = run().confirm(v.resultTemp)
  assert.ok(s)
  assert.equal(s.offerMac('offer-sdp', 'auto'), v.offerMac)
  assert.ok(s.verifyAnswer('offer-sdp', 'answer-sdp', 'h264', v.answerMac))
  assert.ok(!s.verifyAnswer('offer-sdp', 'answer-sdX', 'h264', v.answerMac))
  assert.ok(!s.verifyAnswer('offer-old', 'answer-sdp', 'h264', v.answerMac))
  assert.ok(!s.verifyAnswer('offer-sdp', 'answer-sdp', 'h264', undefined))
  assert.equal(s.open(buf(v.hostFrames[0])), '{"type":"hello"}')
  assert.deepEqual([...s.open(buf(v.hostFrames[1]))], [2, 1, 0, 255])
  assert.throws(() => s.open(buf(v.hostFrames[1])), 'replayed frame')
  assert.throws(() => s.open('{"type":"hello"}'), 'plain text frame')
  assert.equal(Buffer.from(s.sealText('{"type":"ping"}')).toString('base64'), v.viewerFrame)
})

test('refuses a host that does not know the code', () => {
  const bad = Buffer.alloc(64).toString('base64')
  for (const res of [undefined, {}, { kind: 'temp' }, { kind: 'temp', tag: bad }, { kind: 'perm', tag: v.resultTemp.tag }]) {
    assert.equal(run().confirm(res), null)
  }
  // 会话 ID、设备码或验证码不同,结果必须不同
  for (const [code, device, sid] of [['ABC235', v.deviceCode, v.channel], [v.code, 'E940A61C', v.channel], [v.code, v.deviceCode, 'other']]) {
    assert.equal(answerPakeOffer(v.hello, v.offer, code, device, sid, scalars()).confirm(v.resultTemp), null)
  }
})

test('refuses invalid shares and uses fresh randomness', () => {
  for (const temp of [Buffer.alloc(32).toString('base64'), Buffer.alloc(32, 0xff).toString('base64'), 'AAAA', undefined]) {
    assert.throws(() => answerPakeOffer(v.hello, { ...v.offer, temp }, v.code, v.deviceCode, v.channel))
  }
  assert.notEqual(newPakeHello().nonce, newPakeHello().nonce)
  const a = answerPakeOffer(v.hello, v.offer, v.code, v.deviceCode, v.channel)
  const b = answerPakeOffer(v.hello, v.offer, v.code, v.deviceCode, v.channel)
  assert.notEqual(a.reply.temp.y, b.reply.temp.y)
})

test('same-account ticket: matches Go and refuses another computer', () => {
  const t = v.ticket
  const key = newTicketKey(hex(t.viewerSecret))
  assert.equal(key.publicKey, t.viewerKey)
  assert.equal(key.confirm(t.proof, t.hostKey, t.deviceId, v.channel, t.nonce).offerMac('offer-sdp', 'auto'), t.offerMac)
  assert.equal(key.confirm(undefined, t.hostKey, t.deviceId, v.channel, t.nonce), null)
  assert.equal(key.confirm(t.proof, v.offer.nonce, t.deviceId, v.channel, t.nonce), null)
  assert.equal(key.confirm(t.proof, t.hostKey, t.deviceId, 'other', t.nonce), null)
  assert.equal(key.confirm({ ...t.proof, key: t.viewerKey }, t.hostKey, t.deviceId, v.channel, t.nonce), null)
  assert.equal(newTicketKey(hex('0a'.repeat(32))).confirm(t.proof, t.hostKey, t.deviceId, v.channel, t.nonce), null)
})
