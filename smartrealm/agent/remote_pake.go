package main

import (
	"context"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/sha512"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/gtank/ristretto255"
	"golang.org/x/crypto/chacha20poly1305"
)

// 验证码 / 永久密码登录使用 PAKE(CPACE-RISTR255-SHA512,draft-irtf-cfrg-cpace-17,initiator-responder 模式):
// 双方互相证明知道同一个口令,口令本身不出现在线路上。运算绑定到当前加密通道,信令 / 中转服务器
// 居中时两侧通道不同,校验必然失败,且无法离线穷举 6 位验证码。
//
//	观看端 → 主机  hello:  随机数
//	主机   → 观看端 offer:  随机数、永久密码盐、Ya(临时码)、Ya(永久密码)
//	观看端 → 主机  reply:  两组 Yb 与校验标签
//	主机   → 观看端 结果:   命中的那组口令的校验标签
//
// 主机在验证观看端标签之前不返回任何可用来检验口令的数据:中途放弃的一方得不到信息,
// 因此只有提交 reply 才计为一次尝试;每次 offer 只能使用一次。
//
// 浏览器端实现在 miaomiaowu/src/lib/remote-pake.ts,两者共用 testdata/remote_pake_vectors.json。

const (
	remotePAKEVersion  = 1
	remotePAKERunTTL   = time.Minute
	remotePAKENonceLen = 32

	pakeKindTemp = "temp"
	pakeKindPerm = "perm"

	pakeChannelTunnel = "tunnel" // 灵域客户端:channel 为隧道的通道绑定值
	pakeChannelWeb    = "web"    // 浏览器:channel 为信令会话 ID,登录后再用会话密钥保护 SDP 与中继
)

var (
	errPAKEInvalid = errors.New("验证码校验数据无效，请重试")
	// errRemoteLegacyHost 表示对方不支持口令互相校验,继续连接就要把验证码交给无法核实身份的一端。
	errRemoteLegacyHost = errors.New("对方的灵域客户端版本较旧，无法确认验证码只会交给对方本人（中转服务器可能截获）。建议先让对方升级；确认中转服务器可信时，也可以选择继续连接")
)

// ---- CPace ----

func cpacePrependLen(b []byte) []byte {
	n := len(b)
	out := make([]byte, 0, n+2)
	for n >= 128 {
		out = append(out, byte(n&0x7f)|0x80)
		n >>= 7
	}
	return append(append(out, byte(n)), b...)
}

func cpaceLVCat(parts ...[]byte) []byte {
	var out []byte
	for _, p := range parts {
		out = append(out, cpacePrependLen(p)...)
	}
	return out
}

const cpaceDSI = "CPaceRistretto255"

func cpaceGeneratorString(prs, ci, sid []byte) []byte {
	pad := max(0, sha512.BlockSize-1-len(cpacePrependLen(prs))-len(cpacePrependLen([]byte(cpaceDSI))))
	return cpaceLVCat([]byte(cpaceDSI), prs, make([]byte, pad), ci, sid)
}

func cpaceGenerator(prs, ci, sid []byte) *ristretto255.Element {
	h := sha512.Sum512(cpaceGeneratorString(prs, ci, sid))
	g, err := ristretto255.NewElement().SetUniformBytes(h[:])
	if err != nil {
		panic(err) // 仅当输入不是 64 字节
	}
	return g
}

func cpaceSampleScalar() (*ristretto255.Scalar, error) {
	var b [64]byte
	if _, err := rand.Read(b[:]); err != nil {
		return nil, err
	}
	return ristretto255.NewScalar().SetUniformBytes(b[:])
}

// cpaceMulVfy 即 G.scalar_mult_vfy:编码无效或结果为单位元时必须中止。
func cpaceMulVfy(y *ristretto255.Scalar, encoded []byte) ([]byte, error) {
	x, err := ristretto255.NewElement().SetCanonicalBytes(encoded)
	if err != nil {
		return nil, errPAKEInvalid
	}
	k := ristretto255.NewElement().ScalarMult(y, x)
	if k.Equal(ristretto255.NewIdentityElement()) == 1 {
		return nil, errPAKEInvalid
	}
	return k.Bytes(), nil
}

func cpaceISK(sid, k, ya, ada, yb, adb []byte) []byte {
	h := sha512.New()
	h.Write(cpaceLVCat([]byte(cpaceDSI+"_ISK"), sid, k))
	h.Write(cpaceLVCat(ya, ada, yb, adb))
	return h.Sum(nil)
}

// cpaceTag 是草案 9.4 节的密钥确认标签。
func cpaceTag(isk, sid, y, ad []byte) []byte {
	mk := sha512.New()
	mk.Write([]byte("CPaceMac"))
	mk.Write(sid)
	mk.Write(isk)
	mac := hmac.New(sha512.New, mk.Sum(nil))
	mac.Write(cpaceLVCat(y, ad))
	return mac.Sum(nil)
}

// ---- 协议参数 ----

var (
	pakeHostAD   = []byte("host")
	pakeViewerAD = []byte("viewer")
)

func pakeCI(kind, channelType, deviceCode string, channel []byte) []byte {
	return cpaceLVCat([]byte("sr-remote-pake-v1"), []byte(kind), []byte(channelType), []byte(deviceCode), channel)
}

func pakeTempPRS(code string) []byte {
	return []byte("temp:" + strings.ToUpper(strings.TrimSpace(code)))
}

// pakePermPRS 使用主机保存的加盐散列,主机因此无需保存永久密码原文。
func pakePermPRS(hash string) []byte { return []byte("perm:" + hash) }

type pakeHello struct {
	Version int    `json:"v"`
	Nonce   string `json:"nonce"`
}

type pakeOffer struct {
	Version int    `json:"v"`
	Nonce   string `json:"nonce"`
	Salt    string `json:"salt"`
	Temp    string `json:"temp"`
	Perm    string `json:"perm"`
}

type pakeShare struct {
	Y   string `json:"y"`
	Tag string `json:"tag"`
}

type pakeReply struct {
	Version int       `json:"v"`
	Temp    pakeShare `json:"temp"`
	Perm    pakeShare `json:"perm"`
}

type pakeResult struct {
	Kind string `json:"kind"`
	Tag  string `json:"tag"`
}

// pakeMessage 是一次请求:带 nonce 的是 hello,否则是 reply。
type pakeMessage struct {
	pakeHello
	Temp pakeShare `json:"temp"`
	Perm pakeShare `json:"perm"`
}

func pakeEncode(b []byte) string { return base64.StdEncoding.EncodeToString(b) }

func pakeDecode(s string, n int) ([]byte, error) {
	b, err := base64.StdEncoding.DecodeString(s)
	if err != nil || len(b) != n {
		return nil, errPAKEInvalid
	}
	return b, nil
}

// ---- 主机侧 ----

type pakeHostSide struct {
	y  *ristretto255.Scalar
	ya []byte
}

func newPAKEHostSide(prs, ci, sid []byte) (pakeHostSide, error) {
	y, err := cpaceSampleScalar()
	if err != nil {
		return pakeHostSide{}, err
	}
	ya := ristretto255.NewElement().ScalarMult(y, cpaceGenerator(prs, ci, sid)).Bytes()
	return pakeHostSide{y: y, ya: ya}, nil
}

// check 验证观看端标签,通过时返回 ISK。
func (h pakeHostSide) check(sid []byte, share pakeShare) ([]byte, bool) {
	yb, err := pakeDecode(share.Y, 32)
	if err != nil {
		return nil, false
	}
	tag, err := pakeDecode(share.Tag, sha512.Size)
	if err != nil {
		return nil, false
	}
	k, err := cpaceMulVfy(h.y, yb)
	if err != nil {
		return nil, false
	}
	isk := cpaceISK(sid, k, h.ya, pakeHostAD, yb, pakeViewerAD)
	return isk, hmac.Equal(tag, cpaceTag(isk, sid, yb, pakeViewerAD))
}

// pakeHostRun 是主机发出的一次 offer,只能使用一次。
type pakeHostRun struct {
	sid        []byte
	temp, perm pakeHostSide
	tempCode   string
	permHash   string // 为空表示未启用永久密码,perm 为无法命中的占位数据
	expires    time.Time
}

// beginAccessPAKE 用当前的临时码与永久密码生成 offer。
func (r *RemoteManager) beginAccessPAKE(hello pakeHello, channelType string, channel []byte) (*pakeHostRun, pakeOffer, error) {
	nv, err := pakeDecode(hello.Nonce, remotePAKENonceLen)
	if err != nil || hello.Version != remotePAKEVersion || len(channel) == 0 {
		return nil, pakeOffer{}, errPAKEInvalid
	}
	r.mu.Lock()
	running := r.running && r.tempCode != ""
	tempCode := r.tempCode
	deviceID, seed := "", ""
	permHash, salt := "", ""
	if r.cfg != nil {
		deviceID = r.cfg.DeviceID
		seed = derivePublicHostSecret(r.cfg)
		if r.cfg.RemotePermEnabled && r.cfg.RemotePermHash != "" {
			permHash, salt = r.cfg.RemotePermHash, r.cfg.RemotePermSalt
		}
	}
	r.mu.Unlock()
	if !running {
		return nil, pakeOffer{}, errors.New("目标设备尚未开启远程被控")
	}
	permPRS := pakePermPRS(permHash)
	if permHash == "" {
		// 未设置永久密码时返回固定的假盐,不让陌生人看出是否启用了无人值守。
		sum := sha256.Sum256([]byte("sr-remote-perm-decoy:" + seed))
		salt = hex.EncodeToString(sum[:16])
		permPRS = []byte("none:" + randomHexToken(32))
	}

	nh := make([]byte, remotePAKENonceLen)
	if _, err := rand.Read(nh); err != nil {
		return nil, pakeOffer{}, err
	}
	code := normalizePublicDeviceCode(formatDeviceCode(deviceID))
	run := &pakeHostRun{sid: append(nv, nh...), tempCode: tempCode, permHash: permHash, expires: time.Now().Add(remotePAKERunTTL)}
	if run.temp, err = newPAKEHostSide(pakeTempPRS(tempCode), pakeCI(pakeKindTemp, channelType, code, channel), run.sid); err != nil {
		return nil, pakeOffer{}, err
	}
	if run.perm, err = newPAKEHostSide(permPRS, pakeCI(pakeKindPerm, channelType, code, channel), run.sid); err != nil {
		return nil, pakeOffer{}, err
	}
	return run, pakeOffer{
		Version: remotePAKEVersion, Nonce: pakeEncode(nh), Salt: salt,
		Temp: pakeEncode(run.temp.ya), Perm: pakeEncode(run.perm.ya),
	}, nil
}

// finishAccessPAKE 校验观看端的 reply。限流、锁定、全局减速与验证码轮换规则和明文验证码入口完全一致。
func (r *RemoteManager) finishAccessPAKE(ctx context.Context, viewerIP string, run *pakeHostRun, reply pakeReply) (att accessAttempt, result pakeResult, isk []byte) {
	if run == nil || time.Now().After(run.expires) {
		return accessAttempt{expired: true}, pakeResult{}, nil
	}
	att = r.verifyPublicAccess(ctx, viewerIP, true, func() (tempOK, permOK bool) {
		tempISK, tOK := run.temp.check(run.sid, reply.Temp)
		permISK, pOK := run.perm.check(run.sid, reply.Perm)
		// offer 发出后口令可能已轮换或修改,旧口令不再有效
		tempOK = tOK && subtle.ConstantTimeCompare([]byte(run.tempCode), []byte(r.tempCode)) == 1
		permOK = pOK && run.permHash != "" && r.cfg.RemotePermEnabled &&
			subtle.ConstantTimeCompare([]byte(run.permHash), []byte(r.cfg.RemotePermHash)) == 1
		switch {
		case tempOK:
			isk = tempISK
			result = pakeResult{Kind: pakeKindTemp, Tag: pakeEncode(cpaceTag(tempISK, run.sid, run.temp.ya, pakeHostAD))}
		case permOK:
			isk = permISK
			result = pakeResult{Kind: pakeKindPerm, Tag: pakeEncode(cpaceTag(permISK, run.sid, run.perm.ya, pakeHostAD))}
		}
		return tempOK, permOK
	})
	if !att.ok {
		return att, pakeResult{}, nil
	}
	return att, result, isk
}

// ---- 观看端 ----

type pakeViewerRun struct {
	sid              []byte
	tempYa, permYa   []byte
	tempISK, permISK []byte
}

func newPAKEHello() pakeHello {
	n := make([]byte, remotePAKENonceLen)
	_, _ = rand.Read(n)
	return pakeHello{Version: remotePAKEVersion, Nonce: pakeEncode(n)}
}

func pakeViewerShare(prs, ci, sid, ya []byte, y *ristretto255.Scalar) (pakeShare, []byte, error) {
	k, err := cpaceMulVfy(y, ya)
	if err != nil {
		return pakeShare{}, nil, err
	}
	yb := ristretto255.NewElement().ScalarMult(y, cpaceGenerator(prs, ci, sid)).Bytes()
	isk := cpaceISK(sid, k, ya, pakeHostAD, yb, pakeViewerAD)
	return pakeShare{Y: pakeEncode(yb), Tag: pakeEncode(cpaceTag(isk, sid, yb, pakeViewerAD))}, isk, nil
}

// answerPAKEOffer 由观看端调用。用户输入的可能是临时码或永久密码,两种都算,由主机判断命中哪一种。
func answerPAKEOffer(hello pakeHello, offer pakeOffer, code, deviceCode, channelType string, channel []byte) (*pakeViewerRun, pakeReply, error) {
	yt, err := cpaceSampleScalar()
	if err != nil {
		return nil, pakeReply{}, err
	}
	yp, err := cpaceSampleScalar()
	if err != nil {
		return nil, pakeReply{}, err
	}
	return answerPAKEOfferWith(hello, offer, code, deviceCode, channelType, channel, yt, yp)
}

func answerPAKEOfferWith(hello pakeHello, offer pakeOffer, code, deviceCode, channelType string, channel []byte, yt, yp *ristretto255.Scalar) (*pakeViewerRun, pakeReply, error) {
	nv, err1 := pakeDecode(hello.Nonce, remotePAKENonceLen)
	nh, err2 := pakeDecode(offer.Nonce, remotePAKENonceLen)
	tempYa, err3 := pakeDecode(offer.Temp, 32)
	permYa, err4 := pakeDecode(offer.Perm, 32)
	if err := errors.Join(err1, err2, err3, err4); err != nil || offer.Version != remotePAKEVersion || len(channel) == 0 {
		return nil, pakeReply{}, errPAKEInvalid
	}
	run := &pakeViewerRun{sid: append(nv, nh...), tempYa: tempYa, permYa: permYa}
	reply := pakeReply{Version: remotePAKEVersion}
	deviceCode = normalizePublicDeviceCode(deviceCode)
	var err error
	if reply.Temp, run.tempISK, err = pakeViewerShare(pakeTempPRS(code), pakeCI(pakeKindTemp, channelType, deviceCode, channel), run.sid, tempYa, yt); err != nil {
		return nil, pakeReply{}, err
	}
	permPRS := pakePermPRS(hashPermPassword(offer.Salt, strings.TrimSpace(code)))
	if reply.Perm, run.permISK, err = pakeViewerShare(permPRS, pakeCI(pakeKindPerm, channelType, deviceCode, channel), run.sid, permYa, yp); err != nil {
		return nil, pakeReply{}, err
	}
	return run, reply, nil
}

// confirm 核对主机标签。不通过说明应答方并不知道口令,即连接的不是对方本人。
func (v *pakeViewerRun) confirm(res pakeResult) ([]byte, bool) {
	isk, ya := v.tempISK, v.tempYa
	switch res.Kind {
	case pakeKindTemp:
	case pakeKindPerm:
		isk, ya = v.permISK, v.permYa
	default:
		return nil, false
	}
	tag, err := pakeDecode(res.Tag, sha512.Size)
	if err != nil || !hmac.Equal(tag, cpaceTag(isk, v.sid, ya, pakeHostAD)) {
		return nil, false
	}
	return isk, true
}

// ---- 浏览器会话:登录后用 ISK 派生的密钥保护 SDP 与 443 中继 ----

// pakeWebSecure 保存浏览器会话的派生密钥。信令服务器能转发消息,但无法替换 SDP(DTLS 指纹)或查看中继内容。
type pakeWebSecure struct {
	isk    []byte
	sealer *relaySealer
}

func newPAKEWebSecure(isk []byte) (*pakeWebSecure, error) {
	s := &pakeWebSecure{isk: isk}
	tx, err := chacha20poly1305.New(s.key("relay-h2v"))
	if err != nil {
		return nil, err
	}
	rx, err := chacha20poly1305.New(s.key("relay-v2h"))
	if err != nil {
		return nil, err
	}
	s.sealer = &relaySealer{tx: tx, rx: rx}
	return s, nil
}

func (s *pakeWebSecure) key(label string) []byte {
	mac := hmac.New(sha512.New, s.isk)
	mac.Write([]byte("sr-remote-web-v1:" + label))
	return mac.Sum(nil)[:32]
}

func (s *pakeWebSecure) sdpMAC(label string, parts ...string) string {
	mac := hmac.New(sha512.New, s.key(label))
	for _, p := range parts {
		mac.Write(cpacePrependLen([]byte(p)))
	}
	return pakeEncode(mac.Sum(nil))
}

func (s *pakeWebSecure) offerMAC(sdp, codec string) string { return s.sdpMAC("offer", sdp, codec) }

// answerMAC 同时绑定所应答的 offer,旧应答不能重放。
func (s *pakeWebSecure) answerMAC(offerSDP, sdp, codec string) string {
	return s.sdpMAC("answer", offerSDP, sdp, codec)
}

func (s *pakeWebSecure) verifyOffer(sdp, codec, mac string) bool {
	return hmac.Equal([]byte(mac), []byte(s.offerMAC(sdp, codec)))
}

const (
	relayFrameText   byte = 1
	relayFrameBinary byte = 2
)

// relaySealer 的收发序号在整个浏览器会话内递增,不会重复使用随机数。
type relaySealer struct {
	txMu, rxMu   sync.Mutex
	tx, rx       cipher.AEAD
	txSeq, rxSeq uint64
}

func (s *relaySealer) sealLocked(kind byte, p []byte) []byte {
	s.txSeq++
	plain := make([]byte, 0, len(p)+1+s.tx.Overhead())
	plain = append(append(plain, kind), p...)
	return s.tx.Seal(plain[:0], makeRelayNonce(s.txSeq), plain, nil)
}

func (s *relaySealer) open(ct []byte) (kind byte, p []byte, err error) {
	s.rxMu.Lock()
	defer s.rxMu.Unlock()
	s.rxSeq++
	plain, err := s.rx.Open(ct[:0], makeRelayNonce(s.rxSeq), ct, nil)
	if err != nil || len(plain) == 0 {
		return 0, nil, errors.New("中继密文校验失败")
	}
	return plain[0], plain[1:], nil
}

// viewerWSConn 是主机与观看端之间的 WebSocket;sealedRelayWS 在其上增加端到端加密。
type viewerWSConn interface {
	Read(ctx context.Context) (websocket.MessageType, []byte, error)
	Write(ctx context.Context, typ websocket.MessageType, p []byte) error
	Close(code websocket.StatusCode, reason string) error
	SetReadLimit(n int64)
}

type sealedRelayWS struct {
	*websocket.Conn
	s *relaySealer
}

func (c *sealedRelayWS) Write(ctx context.Context, typ websocket.MessageType, p []byte) error {
	kind := relayFrameBinary
	if typ == websocket.MessageText {
		kind = relayFrameText
	}
	// 发送顺序必须与序号一致,因此写完才释放锁
	c.s.txMu.Lock()
	defer c.s.txMu.Unlock()
	return c.Conn.Write(ctx, websocket.MessageBinary, c.s.sealLocked(kind, p))
}

func (c *sealedRelayWS) Read(ctx context.Context) (websocket.MessageType, []byte, error) {
	mt, ct, err := c.Conn.Read(ctx)
	if err != nil {
		return 0, nil, err
	}
	if mt != websocket.MessageBinary {
		return 0, nil, errors.New("中继收到未加密的数据")
	}
	kind, p, err := c.s.open(ct)
	if err != nil {
		return 0, nil, err
	}
	if kind == relayFrameText {
		return websocket.MessageText, p, nil
	}
	return websocket.MessageBinary, p, nil
}
