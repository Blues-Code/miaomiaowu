package main

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/hashicorp/yamux"
	"github.com/pion/webrtc/v4"
	"golang.org/x/crypto/chacha20poly1305"
)

const (
	publicP2PBudget     = 5500 * time.Millisecond
	publicChunkMaxBytes = 16384 // safe SCTP DataChannel chunk size
	maxHostPubSessions  = 8     // 已通过验证的公网会话上限

	maxHostUnauthSessions      = 8 // 尚未验证的公网连接总数上限
	maxHostUnauthSessionsPerIP = 3
	hostUnauthEvictAge         = 10 * time.Second // 名额用尽时,可被新连接挤掉的最短等待时间
	hostUnauthTimeout          = 45 * time.Second // 公网连接从建立到通过验证的最长时间
	hostSignalCloseGrace       = 10 * time.Second // 信令先断开时,留给数据通道完成建立的时间
)

type srViewerIPCtxKey struct{}

// srPubSessionCtxKey 携带请求所属的公网隧道(*hostActivePubSession)。
type srPubSessionCtxKey struct{}

var fallbackPublicSTUN = []webrtc.ICEServer{
	{URLs: []string{
		"stun:stun.miwifi.com:3478",
		"stun:stun.chat.bilibili.com:3478",
		"stun:stun.hitv.com:3478",
		"stun:stun.cloudflare.com:3478",
	}},
}

type pubSignalICEServer struct {
	URLs       []string `json:"urls"`
	Username   string   `json:"username,omitempty"`
	Credential string   `json:"credential,omitempty"`
}

type pubSignalMsg struct {
	Type       string               `json:"type"`
	Mode       string               `json:"mode,omitempty"`
	SessionID  string               `json:"sessionId,omitempty"`
	RelayToken string               `json:"relayToken,omitempty"`
	Code       string               `json:"code,omitempty"`
	Codec      string               `json:"codec,omitempty"`
	SDP        string               `json:"sdp,omitempty"`
	Candidate  string               `json:"candidate,omitempty"`
	ViewerIP   string               `json:"viewerIp,omitempty"`
	Error      string               `json:"error,omitempty"`
	Payload    json.RawMessage      `json:"payload,omitempty"`
	ICEServers []pubSignalICEServer `json:"iceServers,omitempty"`
	// 主机登记挑战(challenge / host_proof)
	Nonce     string `json:"nonce,omitempty"`
	Audience  string `json:"audience,omitempty"`
	Signature string `json:"signature,omitempty"`
}

func convertICEServers(in []pubSignalICEServer) []webrtc.ICEServer {
	if len(in) == 0 {
		return fallbackPublicSTUN
	}
	out := make([]webrtc.ICEServer, 0, len(in))
	for _, s := range in {
		if len(s.URLs) == 0 {
			continue
		}
		item := webrtc.ICEServer{URLs: s.URLs}
		if s.Username != "" {
			item.Username = s.Username
			item.Credential = s.Credential
			item.CredentialType = webrtc.ICECredentialTypePassword
		}
		out = append(out, item)
	}
	if len(out) == 0 {
		return fallbackPublicSTUN
	}
	return out
}

func newPublicWebRTCAPI() *webrtc.API {
	se := webrtc.SettingEngine{}
	se.DetachDataChannels()
	se.SetSCTPMaxReceiveBufferSize(4 * 1024 * 1024)
	return webrtc.NewAPI(webrtc.WithSettingEngine(se))
}

func newPublicYamuxConfig() *yamux.Config {
	cfg := yamux.DefaultConfig()
	cfg.EnableKeepAlive = true
	cfg.KeepAliveInterval = 10 * time.Second
	cfg.ConnectionWriteTimeout = 15 * time.Second
	cfg.MaxStreamWindowSize = 1024 * 1024
	cfg.LogOutput = io.Discard
	return cfg
}

// directWSHTTPClient returns an HTTP client that bypasses OS/environment HTTP proxies
// so domestic signaling and 443 relay WebSockets never detour through overseas proxies.
func directWSHTTPClient() *http.Client {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.Proxy = nil
	return &http.Client{Transport: tr}
}

// sanitizeDialErr strips query parameters / URL credentials before logging or surfacing errors.
func sanitizeDialErr(err error) string {
	if err == nil {
		return ""
	}
	var ue *url.Error
	if errors.As(err, &ue) {
		if ue.Err != nil {
			return ue.Err.Error()
		}
	}
	s := err.Error()
	if i := strings.Index(s, "?"); i > 0 {
		if j := strings.IndexAny(s[i:], " \":"); j > 0 {
			s = s[:i] + s[i+j:]
		} else {
			s = s[:i]
		}
	}
	return s
}

// hkdfSHA256Derive32 performs RFC 5869 HKDF-SHA256 (Extract + 1-block Expand) to derive a 32-byte key.
func hkdfSHA256Derive32(secret, salt, info []byte) []byte {
	ext := hmac.New(sha256.New, salt)
	ext.Write(secret)
	prk := ext.Sum(nil)

	exp := hmac.New(sha256.New, prk)
	exp.Write(info)
	exp.Write([]byte{0x01})
	return exp.Sum(nil)
}

// closeTunnel 关闭一条公网隧道。必须先关 PeerConnection:对端突然消失(断网、进程被杀)时,
// DataChannel 的读取只有在 PeerConnection 关闭后才会返回,而 yamux 的 Close(包括 http.Server
// 关闭其监听的 yamux 会话时)会一直等待读取结束。
func closeTunnel(pc *webrtc.PeerConnection, hs *http.Server, ym *yamux.Session) {
	if pc != nil {
		_ = pc.Close()
	}
	if hs != nil {
		_ = hs.Close()
	}
	if ym != nil {
		_ = ym.Close()
	}
}

// chunkedStreamConn adapts message-oriented pion/datachannel ReadWriteCloser to a byte stream
// suitable for yamux: buffers leftover bytes on Read (preventing io.ErrShortBuffer) and
// splits large Writes into <=16 KiB SCTP frames.
type chunkedStreamConn struct {
	rwc     io.ReadWriteCloser
	readMu  sync.Mutex
	readBuf []byte
	tmp     []byte
	writeMu sync.Mutex
}

func newChunkedStreamConn(rwc io.ReadWriteCloser) *chunkedStreamConn {
	return &chunkedStreamConn{
		rwc: rwc,
		tmp: make([]byte, 65536),
	}
}

func (c *chunkedStreamConn) Read(p []byte) (int, error) {
	c.readMu.Lock()
	defer c.readMu.Unlock()
	if len(c.readBuf) > 0 {
		n := copy(p, c.readBuf)
		c.readBuf = c.readBuf[n:]
		return n, nil
	}
	n, err := c.rwc.Read(c.tmp)
	if n > 0 {
		copied := copy(p, c.tmp[:n])
		if copied < n {
			c.readBuf = append(c.readBuf[:0], c.tmp[copied:n]...)
		}
		return copied, nil
	}
	return 0, err
}

func (c *chunkedStreamConn) Write(p []byte) (int, error) {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	total := 0
	for len(p) > 0 {
		chunk := p
		if len(chunk) > publicChunkMaxBytes {
			chunk = p[:publicChunkMaxBytes]
		}
		n, err := c.rwc.Write(chunk)
		total += n
		if err != nil {
			return total, err
		}
		p = p[n:]
	}
	return total, nil
}

func (c *chunkedStreamConn) Close() error {
	return c.rwc.Close()
}

// e2eeRelayConn wraps a paired 443 WSS relay connection with ephemeral X25519 + HKDF-SHA256
// transcript-bound ChaCha20-Poly1305 AEAD encryption (with explicit AAD and nonce-overflow guard).
type e2eeRelayConn struct {
	conn   *websocket.Conn
	ctx    context.Context
	cancel context.CancelFunc
	txAEAD interface {
		Seal(dst, nonce, plaintext, additionalData []byte) []byte
	}
	rxAEAD interface {
		Open(dst, nonce, ciphertext, additionalData []byte) ([]byte, error)
	}
	txAAD   []byte
	rxAAD   []byte
	binding []byte // 由握手 transcript 得出的通道绑定值,供两端身份签名使用
	txSeq   uint64
	rxSeq   uint64
	readMu  sync.Mutex
	readBuf []byte
	writeMu sync.Mutex
}

func newE2EERelayConn(parentCtx context.Context, conn *websocket.Conn, sid string, isViewer bool) (*e2eeRelayConn, error) {
	conn.SetReadLimit(4 << 20)
	curve := ecdh.X25519()
	priv, err := curve.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	myPub := priv.PublicKey().Bytes()

	hsCtx, hsCancel := context.WithTimeout(parentCtx, 15*time.Second)
	defer hsCancel()

	sendErrCh := make(chan error, 1)
	go func() {
		sendErrCh <- conn.Write(hsCtx, websocket.MessageBinary, myPub)
	}()
	mt, peerPubBytes, err := conn.Read(hsCtx)
	sendErr := <-sendErrCh
	if err != nil {
		return nil, fmt.Errorf("中继密钥协商失败: %w", err)
	}
	if sendErr != nil {
		return nil, fmt.Errorf("发送中继密钥失败: %w", sendErr)
	}
	if mt != websocket.MessageBinary || len(peerPubBytes) != 32 {
		return nil, errors.New("中继对端公钥格式无效")
	}
	peerPub, err := curve.NewPublicKey(peerPubBytes)
	if err != nil {
		return nil, fmt.Errorf("解析对端公钥失败: %w", err)
	}
	shared, err := priv.ECDH(peerPub)
	if err != nil {
		return nil, fmt.Errorf("ECDH 密钥派生失败: %w", err)
	}

	// Bind HKDF salt to the full ordered handshake transcript: sid || viewerPub || hostPub
	var viewerPub, hostPub []byte
	if isViewer {
		viewerPub, hostPub = myPub, peerPubBytes
	} else {
		viewerPub, hostPub = peerPubBytes, myPub
	}
	trHash := sha256.New()
	trHash.Write([]byte("sr-e2ee-v2:"))
	trHash.Write([]byte(sid))
	trHash.Write(viewerPub)
	trHash.Write(hostPub)
	salt := trHash.Sum(nil)

	v2hKey := hkdfSHA256Derive32(shared, salt, []byte("sr-e2ee-v2:v2h"))
	h2vKey := hkdfSHA256Derive32(shared, salt, []byte("sr-e2ee-v2:h2v"))

	var txKey, rxKey []byte
	var txAAD, rxAAD []byte
	if isViewer {
		txKey, rxKey = v2hKey, h2vKey
		txAAD = []byte("sr-e2ee-v2:v2h:" + sid)
		rxAAD = []byte("sr-e2ee-v2:h2v:" + sid)
	} else {
		txKey, rxKey = h2vKey, v2hKey
		txAAD = []byte("sr-e2ee-v2:h2v:" + sid)
		rxAAD = []byte("sr-e2ee-v2:v2h:" + sid)
	}
	txAEAD, err := chacha20poly1305.New(txKey)
	if err != nil {
		return nil, err
	}
	rxAEAD, err := chacha20poly1305.New(rxKey)
	if err != nil {
		return nil, err
	}

	cctx, cancel := context.WithCancel(context.Background())
	return &e2eeRelayConn{
		conn:   conn,
		ctx:    cctx,
		cancel: cancel,
		txAEAD: txAEAD,
		rxAEAD: rxAEAD,
		txAAD:  txAAD,
		rxAAD:  rxAAD,

		binding: relayChannelBinding(salt),
	}, nil
}

func makeRelayNonce(seq uint64) []byte {
	var nonce [chacha20poly1305.NonceSize]byte
	binary.BigEndian.PutUint64(nonce[4:], seq)
	return nonce[:]
}

func (c *e2eeRelayConn) Read(p []byte) (int, error) {
	c.readMu.Lock()
	defer c.readMu.Unlock()
	if len(c.readBuf) > 0 {
		n := copy(p, c.readBuf)
		c.readBuf = c.readBuf[n:]
		return n, nil
	}
	if c.rxSeq == math.MaxUint64 {
		_ = c.Close()
		return 0, errors.New("中继接收序号已达上限")
	}
	mt, ct, err := c.conn.Read(c.ctx)
	if err != nil {
		return 0, io.EOF
	}
	if mt != websocket.MessageBinary {
		return 0, io.EOF
	}
	c.rxSeq++
	plain, err := c.rxAEAD.Open(nil, makeRelayNonce(c.rxSeq), ct, c.rxAAD)
	if err != nil {
		return 0, fmt.Errorf("中继密文校验失败: %w", err)
	}
	n := copy(p, plain)
	if n < len(plain) {
		c.readBuf = append(c.readBuf[:0], plain[n:]...)
	}
	return n, nil
}

func (c *e2eeRelayConn) Write(p []byte) (int, error) {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	total := 0
	const maxChunk = 32768
	for len(p) > 0 {
		if c.txSeq == math.MaxUint64 {
			_ = c.Close()
			return total, errors.New("中继发送序号已达上限")
		}
		chunk := p
		if len(chunk) > maxChunk {
			chunk = p[:maxChunk]
		}
		c.txSeq++
		ct := c.txAEAD.Seal(nil, makeRelayNonce(c.txSeq), chunk, c.txAAD)
		wctx, wcancel := context.WithTimeout(c.ctx, 15*time.Second)
		err := c.conn.Write(wctx, websocket.MessageBinary, ct)
		wcancel()
		if err != nil {
			return total, err
		}
		total += len(chunk)
		p = p[len(chunk):]
	}
	return total, nil
}

func (c *e2eeRelayConn) Close() error {
	c.cancel()
	return c.conn.Close(websocket.StatusNormalClosure, "closed")
}

// isStrictBridgeOrigin validates that any browser-supplied Origin matches the exact loopback bridge host:port.
func isStrictBridgeOrigin(r *http.Request, localAddr string) bool {
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" {
		return false
	}
	return strings.EqualFold(u.Host, localAddr)
}

// newRemoteHostHTTPHandler builds the unified host-side HTTP/WS handler used by BOTH
// the Mesh (:7444) listener and Public WebRTC/443-Relay yamux listeners.
// Security invariants:
//   - Incoming X-SR-Viewer-IP / X-SR-Allow-Direct-Token headers are ALWAYS stripped so clients cannot spoof them.
//   - Viewer IP is sourced strictly from Go context (public) or r.RemoteAddr (mesh).
//   - Public transport ALWAYS enforces /sr-auth verification and one-time 256-bit tickets.
//   - /sr-host-op ALWAYS requires an authenticated session cookie (both Mesh and Public).
func newRemoteHostHTTPHandler(remoteMgr *RemoteManager, port int, isPublic bool, transportTag string) http.Handler {
	httpTarget, _ := url.Parse(fmt.Sprintf("http://127.0.0.1:%d", port))
	httpProxy := httputil.NewSingleHostReverseProxy(httpTarget)
	httpProxy.ErrorHandler = func(w http.ResponseWriter, r *http.Request, _ error) {
		http.Error(w, "灵域远程桌面未开启（请在目标设备开启「允许被远程控制」）", http.StatusServiceUnavailable)
	}

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Never trust client-supplied internal headers
		r.Header.Del("X-SR-Viewer-IP")
		r.Header.Del("X-SR-Allow-Direct-Token")

		if transportTag != "" {
			w.Header().Set("X-SR-Transport", transportTag)
		}

		// Determine authoritative client IP for rate limiting & peer display
		clientKey := ""
		if v, ok := r.Context().Value(srViewerIPCtxKey{}).(string); ok && strings.TrimSpace(v) != "" {
			clientKey = strings.TrimSpace(v)
		}
		if clientKey == "" {
			clientKey = r.RemoteAddr
			if host, _, herr := net.SplitHostPort(clientKey); herr == nil && host != "" {
				clientKey = host
			}
		}

		pubSess, _ := r.Context().Value(srPubSessionCtxKey{}).(*hostActivePubSession)

		if r.URL.Path == "/sr-meta" {
			w.Header().Set("Content-Type", "application/json")
			running := remoteMgr != nil && remoteMgr.IsRunning()
			sameAcctNoCode := remoteMgr != nil && !remoteMgr.RequireCode()
			reqCode := isPublic || !sameAcctNoCode
			meta := map[string]any{
				"running":           running,
				"requireCode":       reqCode,
				"sameAccountNoCode": sameAcctNoCode,
				"transport":         transportTag,
			}
			if running && remoteMgr != nil && remoteMgr.host != nil && remoteMgr.host.guard != nil {
				meta["unattended"] = remoteMgr.host.guard.mode() == "unattended"
			}
			// 公网通道只接受绑定通道的 v2 证明;旧版观看端不校验设备 ID,其签名可能被转发滥用,
			// 因此不向其返回随机数,旧版会自动改为提示输入验证码。
			wantV2 := r.Header.Get(remoteProofHeader) == "2"
			if running && remoteMgr != nil && (wantV2 || (!isPublic && sameAcctNoCode)) {
				if did := remoteMgr.DeviceID(); did != "" {
					meta["deviceId"] = did
					if nonce := remoteMgr.IssueAuthNonce(); nonce != "" {
						meta["nonce"] = nonce
					}
				}
			}
			if running && wantV2 && pubSess != nil {
				if proof := remoteMgr.signHostChannelProof(r.Header.Get(remoteViewerNonceHdr), pubSess.channelBinding()); proof != "" {
					meta["proofVersion"] = remoteProofVersion
					meta["hostProof"] = proof
				}
			}
			_ = json.NewEncoder(w).Encode(meta)
			return
		}
		if r.URL.Path == "/sr-pake" && isPublic && pubSess != nil {
			servePublicPAKE(w, r, remoteMgr, pubSess, clientKey, transportTag)
			return
		}
		if r.URL.Path == "/sr-auth" && r.Method == http.MethodPost {
			w.Header().Set("Content-Type", "application/json")
			if remoteMgr == nil || !remoteMgr.IsRunning() {
				w.WriteHeader(http.StatusServiceUnavailable)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "目标设备尚未开启远程被控"})
				return
			}
			var req struct {
				PasswordTicket      string `json:"passwordTicket"`
				Code                string `json:"code"`
				SameAccountDeviceID string `json:"sameAccountDeviceId"`
				Nonce               string `json:"nonce"`
				Signature           string `json:"signature"`
				ProofVersion        int    `json:"proofVersion"`
			}
			if err := json.NewDecoder(io.LimitReader(r.Body, 2048)).Decode(&req); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "请求格式无效"})
				return
			}
			// Path A: Cryptographic Ed25519 same-account challenge-response (works on Mesh AND Public P2P/443 Relay)
			if strings.TrimSpace(req.SameAccountDeviceID) != "" && strings.TrimSpace(req.Nonce) != "" && strings.TrimSpace(req.Signature) != "" {
				var ticket string
				ok := false
				if isPublic {
					if req.ProofVersion < remoteProofVersion {
						w.WriteHeader(http.StatusForbidden)
						_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "当前客户端版本过旧，无法在公网连接，请升级客户端"})
						return
					}
					ticket, ok = remoteMgr.VerifySameAccountProofV2(publicClientKey(clientKey), req.SameAccountDeviceID, req.Nonce, req.Signature, pubSess.channelBinding())
				} else {
					ticket, ok = remoteMgr.VerifySameAccountProof(clientKey, req.SameAccountDeviceID, req.Nonce, req.Signature)
				}
				if ok && remoteMgr.host != nil {
					g := remoteMgr.host.guard
					if g != nil && g.mode() == "unattended" {
						if !isPublic && req.Code != "" {
							req.PasswordTicket, _, _, _, _ = remoteMgr.VerifyAccessCode(clientKey, req.Code)
						}
						if !g.combine(ticket, req.PasswordTicket) {
							http.Error(w, "需要可信设备和永久密码", 403)
							return
						}
					}
				}
				if ok {
					pubSess.markAuthed()
					_ = json.NewEncoder(w).Encode(map[string]any{
						"ok":        true,
						"path":      "/t/" + ticket,
						"transport": transportTag,
						"authMode":  "same-account",
					})
					return
				}
				// If over private same-account Mesh and passwordless is enabled, still allow Mesh fallback
				if !isPublic && !remoteMgr.RequireCode() && strings.TrimSpace(req.Code) == "" {
					if ticket, ok := remoteMgr.IssueSameAccountMeshTicket(); ok {
						_ = json.NewEncoder(w).Encode(map[string]any{
							"ok":        true,
							"path":      "/t/" + ticket,
							"transport": transportTag,
							"authMode":  "mesh-same-account",
						})
						return
					}
				}
				w.WriteHeader(http.StatusForbidden)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ok":    false,
					"error": "同账号免密校验未通过，请输入验证码",
				})
				return
			}
			// Path B: Same-account private Mesh passwordless ticket issuance (never burns 6-char tempCode)
			if !isPublic && !remoteMgr.RequireCode() && strings.TrimSpace(req.Code) == "" {
				if ticket, ok := remoteMgr.IssueSameAccountMeshTicket(); ok {
					_ = json.NewEncoder(w).Encode(map[string]any{
						"ok":        true,
						"path":      "/t/" + ticket,
						"transport": transportTag,
						"authMode":  "mesh-same-account",
					})
					return
				}
			}
			// Path C: Temporary verification code or permanent password
			// 公网通道不接受验证码原文(只有旧版观看端会发,中转服务器看得到);新版使用 /sr-pake。
			var att accessAttempt
			if isPublic && strings.TrimSpace(req.Code) != "" {
				w.WriteHeader(http.StatusForbidden)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": errPlainCodeRefused})
				return
			}
			if isPublic {
				att = remoteMgr.verifyPublicAccess(r.Context(), clientKey, false, remoteMgr.plainCodeCheck(""))
			} else {
				att.ticket, _, att.remaining, att.lockedSecs, att.ok = remoteMgr.VerifyAccessCode(clientKey, req.Code)
			}
			if !att.ok {
				status := http.StatusForbidden
				if att.busy || att.lockedSecs > 0 {
					status = http.StatusTooManyRequests
				}
				w.WriteHeader(status)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": att.message()})
				return
			}
			ticket := att.ticket
			pubSess.markAuthed()
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":        true,
				"path":      "/t/" + ticket,
				"transport": transportTag,
			})
			return
		}

		// Only allow legacy direct /t/<6-char-code> on same-account Mesh when passwordless mode is explicitly enabled
		if !isPublic && remoteMgr != nil && (remoteMgr.host == nil || remoteMgr.host.guard == nil) && !remoteMgr.RequireCode() {
			r.Header.Set("X-SR-Allow-Direct-Token", "1")
		}
		// Prevent httputil.ReverseProxy from injecting "X-Forwarded-For: yamux" on public yamux streams
		r.Header["X-Forwarded-For"] = nil
		if clientKey != "" {
			r.Header.Set("X-Real-IP", clientKey)
		}

		// 携带有效会话重新建立隧道的观看端(断线重连)同样视为已验证
		if pubSess != nil && remoteMgr.IsRequestAuthed(r) {
			pubSess.markAuthed()
		}

		httpProxy.ServeHTTP(w, r)
	})
}

// servePublicPAKE 处理口令互相校验:hello 返回 offer,reply 返回登录票据与主机标签。
func servePublicPAKE(w http.ResponseWriter, r *http.Request, remoteMgr *RemoteManager, sess *hostActivePubSession, clientKey, transportTag string) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	fail := func(status int, msg string) {
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(map[string]any{"v": remotePAKEVersion, "ok": false, "error": msg})
	}
	binding := sess.channelBinding()
	switch {
	case r.Method != http.MethodPost:
		fail(http.StatusMethodNotAllowed, "请求格式无效")
		return
	case remoteMgr == nil || !remoteMgr.IsRunning() || len(binding) == 0:
		fail(http.StatusServiceUnavailable, "目标设备尚未开启远程被控")
		return
	}
	var req pakeMessage
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req); err != nil || req.Version != remotePAKEVersion {
		fail(http.StatusBadRequest, errPAKEInvalid.Error())
		return
	}
	if req.Nonce != "" {
		run, offer, err := remoteMgr.beginAccessPAKE(req.pakeHello, pakeChannelTunnel, binding)
		if err != nil {
			fail(http.StatusBadRequest, err.Error())
			return
		}
		sess.setPAKERun(run)
		_ = json.NewEncoder(w).Encode(offer)
		return
	}
	att, result, _ := remoteMgr.finishAccessPAKE(r.Context(), clientKey, sess.takePAKERun(), pakeReply{Version: req.Version, Temp: req.Temp, Perm: req.Perm})
	if !att.ok {
		status := http.StatusForbidden
		if att.busy || att.lockedSecs > 0 {
			status = http.StatusTooManyRequests
		}
		fail(status, att.message())
		return
	}
	sess.markAuthed()
	_ = json.NewEncoder(w).Encode(map[string]any{
		"v": remotePAKEVersion, "ok": true, "path": "/t/" + att.ticket, "transport": transportTag,
		"kind": result.Kind, "tag": result.Tag,
	})
}

type publicViewerBridge struct {
	targetCode string
	localAddr  string
	transport  string // "p2p" or "relay"
	binding    []byte // 加密通道绑定值,用于校验主机身份签名
	session    *yamux.Session
	pc         *webrtc.PeerConnection
	ln         net.Listener
	srv        *http.Server
	closeOnce  sync.Once
}

func (b *publicViewerBridge) Close() {
	b.closeOnce.Do(func() {
		if b.srv != nil {
			_ = b.srv.Close()
		}
		if b.ln != nil {
			_ = b.ln.Close()
		}
		closeTunnel(b.pc, nil, b.session)
	})
}

func (b *publicViewerBridge) Alive() bool {
	return b != nil && b.session != nil && !b.session.IsClosed()
}

type pubSessionMode int

const (
	pubModeNone pubSessionMode = iota
	pubModeP2P
	pubModeRelay
)

type hostActivePubSession struct {
	sid      string
	relayTok string
	viewerIP string
	sigSend  func(pubSignalMsg)
	onClose  func(sid string)

	mu            sync.Mutex
	closed        bool
	mode          pubSessionMode
	pc            *webrtc.PeerConnection
	remoteDescSet bool
	pendingICE    []webrtc.ICECandidateInit
	ymux          *yamux.Session
	httpSrv       *http.Server
	binding       []byte
	authed        bool
	pake          *pakeHostRun // 尚未使用的一次口令校验
	createdAt     time.Time
}

func (s *hostActivePubSession) setPAKERun(run *pakeHostRun) {
	s.mu.Lock()
	s.pake = run
	s.mu.Unlock()
}

// takePAKERun 取出后即失效,同一次 offer 不能重复尝试。
func (s *hostActivePubSession) takePAKERun() *pakeHostRun {
	s.mu.Lock()
	defer s.mu.Unlock()
	run := s.pake
	s.pake = nil
	return run
}

// markAuthed / channelBinding 允许在 nil 上调用(组网通道没有公网隧道对象)。
func (s *hostActivePubSession) markAuthed() {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.authed = true
	s.mu.Unlock()
}

func (s *hostActivePubSession) channelBinding() []byte {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.binding
}

// signalClosed 处理信令侧的 close。观看端建立 P2P / 中继后会主动断开信令,
// 已建立(或正在建立)的数据通道不受影响;确实没有建立成功的才回收。
func (s *hostActivePubSession) signalClosed(grace time.Duration) {
	time.AfterFunc(grace, func() {
		s.mu.Lock()
		unattached := !s.closed && s.mode == pubModeNone
		s.mu.Unlock()
		if unattached {
			s.close()
		}
	})
}

func (s *hostActivePubSession) close() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	hs := s.httpSrv
	ym := s.ymux
	pc := s.pc
	s.httpSrv = nil
	s.ymux = nil
	s.pc = nil
	cb := s.onClose
	s.mu.Unlock()

	closeTunnel(pc, hs, ym)
	if cb != nil {
		cb(s.sid)
	}
}

func (s *hostActivePubSession) addRemoteICE(init webrtc.ICECandidateInit) {
	s.mu.Lock()
	if s.closed || s.pc == nil {
		s.mu.Unlock()
		return
	}
	if !s.remoteDescSet {
		if len(s.pendingICE) < 64 {
			s.pendingICE = append(s.pendingICE, init)
		}
		s.mu.Unlock()
		return
	}
	pc := s.pc
	s.mu.Unlock()
	_ = pc.AddICECandidate(init)
}

// PublicRemoteManager manages standalone public WebRTC P2P + 443 E2EE Relay remote desktop transport,
// completely decoupled from Headscale/tsnet mesh networking.
type PublicRemoteManager struct {
	defaultSignalBaseURL string
	signalBaseURL        string
	relayKey             string
	customSTUN           string
	usingCustom          bool
	deviceCode           string // normalized 8-char code e.g. E940A61B
	hostSecret           string
	hostKey              ed25519.PrivateKey // 向信令服务器证明设备身份;配置无有效私钥时为空
	remoteMgr            *RemoteManager
	hostPort             int // 本机桌面服务端口；测试改成自己起的服务，不能连到正在运行的客户端
	pins                 *remotePeerPins
	unauthTimeout        time.Duration
	signalCloseGrace     time.Duration

	mu          sync.Mutex
	hostParent  context.Context
	hostCancel  context.CancelFunc
	hostReady   bool
	hostLastErr string
	iceServers  []pubSignalICEServer
	onICEUpdate func([]pubSignalICEServer)
	hostSess    map[string]*hostActivePubSession
	webSess     map[string]*hostWebDirectSession
	bridges     map[string]*publicViewerBridge
}

func (p *PublicRemoteManager) SetOnICEConfigUpdate(fn func([]pubSignalICEServer)) {
	if p == nil {
		return
	}
	p.mu.Lock()
	p.onICEUpdate = fn
	p.mu.Unlock()
}

func derivePublicHostSecret(cfg *AgentConfig) string {
	h := sha256.New()
	h.Write([]byte("sr-signal-host-v1:"))
	h.Write([]byte(strings.TrimSpace(cfg.PrivateKey)))
	h.Write([]byte(":"))
	h.Write([]byte(strings.TrimSpace(cfg.DeviceID)))
	return hex.EncodeToString(h.Sum(nil))[:32]
}

func normalizePublicDeviceCode(raw string) string {
	s := strings.ToUpper(strings.TrimSpace(raw))
	s = strings.ReplaceAll(s, " ", "")
	s = strings.ReplaceAll(s, "-", "")
	if len(s) > 8 {
		s = s[:8]
	}
	return s
}

func newPublicRemoteManager(signalBaseURL string, cfg *AgentConfig, remoteMgr *RemoteManager) *PublicRemoteManager {
	defaultBase := strings.TrimRight(strings.TrimSpace(signalBaseURL), "/")
	if defaultBase == "" {
		origin := strings.TrimRight(strings.TrimSpace(cnEntryOrigin), "/")
		if origin == "" && cfg != nil {
			origin = strings.TrimRight(strings.TrimSpace(cfg.Server), "/")
		}
		if origin != "" {
			defaultBase = origin + "/remote-signal"
		}
	}
	activeBase := defaultBase
	relayKey := ""
	customSTUN := ""
	usingCustom := false
	if cfg != nil && strings.TrimSpace(cfg.CustomRemoteRelayURL) != "" {
		activeBase = strings.TrimRight(strings.TrimSpace(cfg.CustomRemoteRelayURL), "/")
		relayKey = strings.TrimSpace(cfg.CustomRemoteRelayKey)
		customSTUN = strings.TrimSpace(cfg.CustomRemoteSTUN)
		usingCustom = true
	}
	code := normalizePublicDeviceCode(formatDeviceCode(cfg.DeviceID))
	hostKey, _ := cfg.privKey()
	return &PublicRemoteManager{
		hostKey:              hostKey,
		unauthTimeout:        hostUnauthTimeout,
		signalCloseGrace:     hostSignalCloseGrace,
		pins:                 newRemotePeerPins(remotePeerPinsPath(remoteMgr)),
		defaultSignalBaseURL: defaultBase,
		signalBaseURL:        activeBase,
		relayKey:             relayKey,
		customSTUN:           customSTUN,
		usingCustom:          usingCustom,
		deviceCode:           code,
		hostSecret:           derivePublicHostSecret(cfg),
		remoteMgr:            remoteMgr,
		hostPort:             remoteDirectPort,
		hostSess:             map[string]*hostActivePubSession{},
		webSess:              map[string]*hostWebDirectSession{},
		bridges:              map[string]*publicViewerBridge{},
	}
}

// ApplyRelayConfig switches PublicRemoteManager at runtime between user's self-hosted relay
// and the default official relay, cleanly reconnecting the host signaling socket if active.
func (p *PublicRemoteManager) ApplyRelayConfig(customURL, customKey, customSTUN string) {
	if p == nil {
		return
	}
	cleanURL := strings.TrimRight(strings.TrimSpace(customURL), "/")
	p.mu.Lock()
	wasRunning := p.hostCancel != nil
	parent := p.hostParent
	if cleanURL != "" {
		p.signalBaseURL = cleanURL
		p.relayKey = strings.TrimSpace(customKey)
		p.customSTUN = strings.TrimSpace(customSTUN)
		p.usingCustom = true
	} else {
		p.signalBaseURL = p.defaultSignalBaseURL
		p.relayKey = ""
		p.customSTUN = ""
		p.usingCustom = false
	}
	p.iceServers = nil
	p.hostReady = false
	p.hostLastErr = ""
	p.mu.Unlock()

	p.CloseAllViewerBridges()
	if wasRunning {
		p.StopHost()
		if parent != nil && parent.Err() == nil {
			p.StartHost(parent)
		}
	}
}

// TestCustomRelay validates reachability and optional X-CR-Relay-Key auth against a user-supplied relay server.
func TestCustomRelay(ctx context.Context, rawURL, key string) (latencyMs int, hosts int, err error) {
	base := strings.TrimRight(strings.TrimSpace(rawURL), "/")
	u, perr := url.Parse(base)
	if perr != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return 0, 0, errors.New("请输入有效的 http:// 或 https:// 中转服务器地址")
	}
	t0 := time.Now()
	req, rerr := http.NewRequestWithContext(ctx, http.MethodGet, base+"/health", nil)
	if rerr != nil {
		return 0, 0, rerr
	}
	if strings.TrimSpace(key) != "" {
		req.Header.Set("X-CR-Relay-Key", strings.TrimSpace(key))
	}
	cli := directWSHTTPClient()
	cli.Timeout = 8 * time.Second
	resp, derr := cli.Do(req)
	if derr != nil {
		return 0, 0, fmt.Errorf("无法连接自建中转服务器: %s", sanitizeDialErr(derr))
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 8192))
	latencyMs = int(time.Since(t0).Milliseconds())
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return latencyMs, 0, errors.New("中转服务器拒绝连接：请检查连接密钥（Key）是否正确")
	}
	if resp.StatusCode != http.StatusOK {
		return latencyMs, 0, fmt.Errorf("中转服务器健康检查返回 HTTP %d", resp.StatusCode)
	}
	var out struct {
		OK          bool   `json:"ok"`
		OnlineHosts int    `json:"onlineHosts"`
		Error       string `json:"error"`
	}
	if json.Unmarshal(body, &out) == nil {
		if !out.OK && out.Error != "" {
			return latencyMs, 0, errors.New(out.Error)
		}
		hosts = out.OnlineHosts
	}
	return latencyMs, hosts, nil
}

func (p *PublicRemoteManager) wsBaseURL() string {
	p.mu.Lock()
	base := strings.TrimRight(strings.TrimSpace(p.signalBaseURL), "/")
	p.mu.Unlock()
	if strings.HasPrefix(base, "https://") {
		return "wss://" + strings.TrimPrefix(base, "https://")
	}
	if strings.HasPrefix(base, "http://") {
		return "ws://" + strings.TrimPrefix(base, "http://")
	}
	return base
}

func (p *PublicRemoteManager) relayAuthHeaders(extra http.Header) http.Header {
	hdr := http.Header{}
	for k, vals := range extra {
		hdr[k] = append([]string(nil), vals...)
	}
	p.mu.Lock()
	rk := p.relayKey
	p.mu.Unlock()
	if rk != "" {
		hdr.Set("X-CR-Relay-Key", rk)
	}
	return hdr
}

func (p *PublicRemoteManager) PublicReady() (bool, string) {
	if p == nil {
		return false, ""
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.hostReady, p.hostLastErr
}

// CurrentICEServers returns the latest authenticated STUN/TURN ICE server list from sr-signal
// (falling back to domestic STUN servers if signaling has not registered yet).
func (p *PublicRemoteManager) CurrentICEServers() []pubSignalICEServer {
	var usingCustom bool
	var customSTUN string
	if p != nil {
		p.mu.Lock()
		cached := p.iceServers
		usingCustom = p.usingCustom
		customSTUN = p.customSTUN
		p.mu.Unlock()
		if len(cached) > 0 {
			out := make([]pubSignalICEServer, len(cached))
			copy(out, cached)
			return out
		}
	}
	var urls []string
	if usingCustom {
		for _, part := range strings.Split(customSTUN, ",") {
			if s := strings.TrimSpace(part); s != "" {
				urls = append(urls, s)
			}
		}
	} else if h := extractHostFromOrigin(cnEntryOrigin); h != "" {
		urls = append(urls, "stun:"+h+":3478")
	}
	for _, s := range fallbackPublicSTUN {
		urls = append(urls, s.URLs...)
	}
	return []pubSignalICEServer{{URLs: urls}}
}

func (p *PublicRemoteManager) StartHost(parentCtx context.Context) {
	if p == nil || p.deviceCode == "" {
		return
	}
	p.mu.Lock()
	if strings.TrimSpace(p.signalBaseURL) == "" {
		p.mu.Unlock()
		return
	}
	if p.hostCancel != nil {
		p.mu.Unlock()
		return
	}
	p.hostParent = parentCtx
	hctx, cancel := context.WithCancel(parentCtx)
	p.hostCancel = cancel
	p.mu.Unlock()

	go p.hostSignalLoop(hctx)
}

func (p *PublicRemoteManager) StopHost() {
	if p == nil {
		return
	}
	p.mu.Lock()
	cancel := p.hostCancel
	p.hostCancel = nil
	p.hostReady = false
	p.hostLastErr = ""
	sessions := make([]*hostActivePubSession, 0, len(p.hostSess))
	for _, s := range p.hostSess {
		sessions = append(sessions, s)
	}
	p.hostSess = map[string]*hostActivePubSession{}
	webSessions := make([]*hostWebDirectSession, 0, len(p.webSess))
	for _, ws := range p.webSess {
		webSessions = append(webSessions, ws)
	}
	p.webSess = map[string]*hostWebDirectSession{}
	p.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	for _, s := range sessions {
		s.close()
	}
	for _, ws := range webSessions {
		ws.closeWithNotify(true, "目标电脑已关闭远程协助")
	}
}

// CloseAllHostSessions drops all active incoming public WebRTC/Relay tunnels (used on Kick All).
func (p *PublicRemoteManager) CloseAllHostSessions() {
	if p == nil {
		return
	}
	p.mu.Lock()
	sessions := make([]*hostActivePubSession, 0, len(p.hostSess))
	for _, s := range p.hostSess {
		sessions = append(sessions, s)
	}
	p.hostSess = map[string]*hostActivePubSession{}
	webSessions := make([]*hostWebDirectSession, 0, len(p.webSess))
	for _, ws := range p.webSess {
		webSessions = append(webSessions, ws)
	}
	p.webSess = map[string]*hostWebDirectSession{}
	p.mu.Unlock()
	for _, s := range sessions {
		s.close()
	}
	for _, ws := range webSessions {
		ws.closeWithNotify(true, "目标电脑已关闭远程协助")
	}
}

// CloseViewerBridge closes and removes the cached public bridge for a specific device code.
func (p *PublicRemoteManager) CloseViewerBridge(targetCode string) {
	if p == nil {
		return
	}
	norm := normalizePublicDeviceCode(targetCode)
	if norm == "" {
		return
	}
	p.mu.Lock()
	b := p.bridges[norm]
	delete(p.bridges, norm)
	p.mu.Unlock()
	if b != nil {
		b.Close()
	}
}

func (p *PublicRemoteManager) CloseAllViewerBridges() {
	if p == nil {
		return
	}
	p.mu.Lock()
	bs := p.bridges
	p.bridges = map[string]*publicViewerBridge{}
	p.mu.Unlock()
	for _, b := range bs {
		b.Close()
	}
}

func (p *PublicRemoteManager) hostSignalLoop(ctx context.Context) {
	backoff := 2 * time.Second
	for ctx.Err() == nil {
		registered, err := p.runHostSignalOnce(ctx)
		if registered {
			backoff = 2 * time.Second
		}
		p.mu.Lock()
		p.hostReady = false
		if err != nil && ctx.Err() == nil {
			p.hostLastErr = sanitizeDialErr(err)
		}
		p.mu.Unlock()
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			log.Printf("public-remote: host signaling disconnected (%s), retrying in %v", sanitizeDialErr(err), backoff)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		if backoff < 15*time.Second {
			backoff *= 2
			if backoff > 15*time.Second {
				backoff = 15 * time.Second
			}
		}
	}
}

func (p *PublicRemoteManager) runHostSignalOnce(ctx context.Context) (bool, error) {
	base := p.wsBaseURL()
	wsURL := fmt.Sprintf("%s/ws?role=host&code=%s",
		base,
		url.QueryEscape(p.deviceCode),
	)
	hdr := p.relayAuthHeaders(http.Header{"X-SR-Secret": []string{p.hostSecret}})
	if p.hostKey != nil {
		hdr.Set("X-SR-Host-Key", base64.StdEncoding.EncodeToString(p.hostKey.Public().(ed25519.PublicKey)))
	}
	dctx, dcancel := context.WithTimeout(ctx, 12*time.Second)
	conn, resp, err := websocket.Dial(dctx, wsURL, &websocket.DialOptions{HTTPHeader: hdr, HTTPClient: directWSHTTPClient()})
	dcancel()
	if err != nil {
		if resp != nil && (resp.StatusCode == http.StatusConflict || resp.StatusCode == http.StatusForbidden) {
			return false, errors.New("设备 ID 已被另一台设备登记，暂时无法公网远程；如本机刚重装或重新配对，请联系管理员解除绑定")
		}
		if resp != nil && resp.StatusCode == http.StatusTooManyRequests {
			return false, errors.New("当前网络在线设备过多或连接过于频繁，稍后自动重试")
		}
		return false, fmt.Errorf("连接公网信令失败: %s", sanitizeDialErr(err))
	}
	defer conn.Close(websocket.StatusNormalClosure, "host stop")
	conn.SetReadLimit(128 << 10)

	sendCh := make(chan []byte, 64)
	wctx, wcancel := context.WithCancel(ctx)
	defer wcancel()

	sendMsg := func(m pubSignalMsg) {
		raw, err := json.Marshal(m)
		if err != nil {
			return
		}
		select {
		case <-wctx.Done():
		case sendCh <- raw:
		default:
		}
	}

	// Active WebSocket ping keeps Caddy reverse proxy alive and detects half-open TCP quickly;
	// periodic refresh_ice keeps time-limited Coturn UDP TURN credentials fresh for long sessions.
	go func() {
		tk := time.NewTicker(15 * time.Second)
		iceTk := time.NewTicker(45 * time.Minute)
		defer tk.Stop()
		defer iceTk.Stop()
		for {
			select {
			case <-wctx.Done():
				return
			case raw := <-sendCh:
				tctx, tc := context.WithTimeout(wctx, 8*time.Second)
				err := conn.Write(tctx, websocket.MessageText, raw)
				tc()
				if err != nil {
					wcancel()
					return
				}
			case <-iceTk.C:
				sendMsg(pubSignalMsg{Type: "refresh_ice"})
			case <-tk.C:
				pctx, pc := context.WithTimeout(wctx, 8*time.Second)
				err := conn.Ping(pctx)
				pc()
				if err != nil {
					wcancel()
					return
				}
			}
		}
	}()

	wasRegistered := false
	for {
		// Read with wctx (no per-read timeout): coder/websocket permanently closes the
		// underlying connection whenever any Read context expires. Dead TCP links are
		// caught promptly by the 15s Ping goroutine above, which cancels wctx on failure.
		_, raw, err := conn.Read(wctx)
		if err != nil {
			return wasRegistered, err
		}
		var m pubSignalMsg
		if json.Unmarshal(raw, &m) != nil {
			continue
		}
		switch m.Type {
		case "challenge":
			if wasRegistered || p.hostKey == nil {
				continue
			}
			proof, perr := signHostChallenge(p.hostKey, signalAudience(base), p.deviceCode, m.Nonce)
			if perr != nil {
				return false, perr
			}
			sendMsg(proof)
		case "error":
			if !wasRegistered && m.SessionID == "" && m.Error != "" {
				return false, errors.New(m.Error)
			}
		case "registered":
			wasRegistered = true
			var iceCopy []pubSignalICEServer
			p.mu.Lock()
			p.hostReady = true
			p.hostLastErr = ""
			if len(m.ICEServers) > 0 {
				p.iceServers = append([]pubSignalICEServer(nil), m.ICEServers...)
				iceCopy = append([]pubSignalICEServer(nil), m.ICEServers...)
			}
			iceCb := p.onICEUpdate
			p.mu.Unlock()
			if len(iceCopy) > 0 && iceCb != nil {
				go iceCb(iceCopy)
			}
			log.Printf("public-remote: host registered on public signaling (code=%s iceServers=%d)", p.deviceCode, len(m.ICEServers))
		case "ice_config":
			if len(m.ICEServers) > 0 {
				iceCopy := append([]pubSignalICEServer(nil), m.ICEServers...)
				p.mu.Lock()
				p.iceServers = iceCopy
				iceCb := p.onICEUpdate
				p.mu.Unlock()
				if iceCb != nil {
					go iceCb(append([]pubSignalICEServer(nil), iceCopy...))
				}
			}
		case "incoming":
			if m.SessionID != "" {
				if strings.EqualFold(m.Mode, "web") {
					p.registerHostWebDirectSession(ctx, m, sendMsg)
				} else {
					// Register synchronously so immediately following "offer" / "ice" messages NEVER miss p.hostSess[sid]
					p.registerHostIncomingSession(ctx, m, sendMsg)
				}
			}
		case "web_auth":
			p.mu.Lock()
			ws := p.webSess[m.SessionID]
			p.mu.Unlock()
			if ws != nil {
				go p.handleHostWebAuth(ctx, ws, m)
			} else if m.SessionID != "" {
				sendMsg(pubSignalMsg{Type: "error", SessionID: m.SessionID, Error: "会话已超时，请重新连接"})
			}
		case "offer":
			p.mu.Lock()
			s := p.hostSess[m.SessionID]
			ws := p.webSess[m.SessionID]
			p.mu.Unlock()
			if ws != nil {
				go p.handleHostWebOffer(ctx, ws, m.SDP, m.Codec, m.Payload)
			} else if s != nil {
				go p.handleHostOffer(s, m.SDP)
			}
		case "ice":
			p.mu.Lock()
			s := p.hostSess[m.SessionID]
			ws := p.webSess[m.SessionID]
			p.mu.Unlock()
			if ws != nil && m.Candidate != "" {
				var init webrtc.ICECandidateInit
				if json.Unmarshal([]byte(m.Candidate), &init) == nil {
					ws.addRemoteICE(init)
				}
			} else if s != nil && m.Candidate != "" {
				var init webrtc.ICECandidateInit
				if json.Unmarshal([]byte(m.Candidate), &init) == nil {
					s.addRemoteICE(init)
				}
			}
		case "relay_fallback":
			p.mu.Lock()
			s := p.hostSess[m.SessionID]
			ws := p.webSess[m.SessionID]
			p.mu.Unlock()
			if ws != nil {
				go p.startHostWebRelayFallback(ctx, ws)
			} else if s != nil {
				go p.startHostRelayFallback(ctx, s)
			}
		case "close":
			p.mu.Lock()
			s := p.hostSess[m.SessionID]
			ws := p.webSess[m.SessionID]
			if ws != nil {
				ws.mu.Lock()
				inRel := ws.inRelay
				ws.mu.Unlock()
				if !inRel {
					delete(p.webSess, m.SessionID)
				} else {
					ws = nil
				}
			}
			p.mu.Unlock()
			if s != nil {
				s.signalClosed(p.signalCloseGrace)
			}
			if ws != nil {
				ws.close()
			}
		}
	}
}

// admitHostSessionLocked 判断能否接纳新的公网连接,调用方需持有 p.mu。
// 已验证会话与未验证连接分开计数:匿名连接只能占用未验证名额,无法把机主挡在门外;
// 未验证名额用尽时,等待最久的连接会被新连接挤掉(返回其 close 函数,需在释放 p.mu 后调用)。
func (p *PublicRemoteManager) admitHostSessionLocked(viewerIP string) (evict func(), errMsg string) {
	key := publicClientKey(viewerIP)
	authed, unauthed, unauthedForIP := 0, 0, 0
	var oldest, oldestForIP time.Time
	var evictAny, evictForIP func()
	count := func(isAuthed bool, ip string, createdAt time.Time, closeFn func()) {
		if isAuthed {
			authed++
			return
		}
		unauthed++
		if evictAny == nil || createdAt.Before(oldest) {
			oldest, evictAny = createdAt, closeFn
		}
		if publicClientKey(ip) == key {
			unauthedForIP++
			if evictForIP == nil || createdAt.Before(oldestForIP) {
				oldestForIP, evictForIP = createdAt, closeFn
			}
		}
	}
	for _, s := range p.hostSess {
		s.mu.Lock()
		isAuthed := s.authed
		s.mu.Unlock()
		count(isAuthed, s.viewerIP, s.createdAt, s.close)
	}
	for _, ws := range p.webSess {
		ws.mu.Lock()
		isAuthed := ws.authed
		ws.mu.Unlock()
		count(isAuthed, ws.viewerIP, ws.createdAt, func() { ws.closeWithNotify(true, "等待验证超时，请重新连接") })
	}
	if authed >= maxHostPubSessions {
		return nil, "目标设备并发远控连接数已达上限，请稍后重试"
	}
	if unauthedForIP >= maxHostUnauthSessionsPerIP {
		if time.Since(oldestForIP) < hostUnauthEvictAge {
			return nil, "当前等待验证的连接过多，请稍后重试"
		}
		return evictForIP, ""
	}
	if unauthed >= maxHostUnauthSessions {
		if time.Since(oldest) < hostUnauthEvictAge {
			return nil, "当前等待验证的连接过多，请稍后重试"
		}
		return evictAny, ""
	}
	return nil, ""
}

func (p *PublicRemoteManager) registerHostIncomingSession(ctx context.Context, inc pubSignalMsg, sendMsg func(pubSignalMsg)) {
	p.mu.Lock()
	evict, errMsg := p.admitHostSessionLocked(inc.ViewerIP)
	p.mu.Unlock()
	if errMsg != "" {
		sendMsg(pubSignalMsg{Type: "error", SessionID: inc.SessionID, Error: errMsg})
		return
	}
	if evict != nil {
		evict()
	}

	api := newPublicWebRTCAPI()
	pc, err := api.NewPeerConnection(webrtc.Configuration{
		ICEServers: convertICEServers(inc.ICEServers),
	})
	if err != nil {
		sendMsg(pubSignalMsg{Type: "error", SessionID: inc.SessionID, Error: "创建 WebRTC 通道失败: " + err.Error()})
		return
	}

	var s *hostActivePubSession
	s = &hostActivePubSession{
		sid:      inc.SessionID,
		relayTok: inc.RelayToken,
		viewerIP: inc.ViewerIP,
		sigSend:  sendMsg,
		pc:       pc,

		createdAt: time.Now(),
		onClose: func(sid string) {
			p.mu.Lock()
			if cur, ok := p.hostSess[sid]; ok && cur == s {
				delete(p.hostSess, sid)
			}
			p.mu.Unlock()
		},
	}
	p.mu.Lock()
	p.hostSess[inc.SessionID] = s
	p.mu.Unlock()

	pc.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c == nil {
			return
		}
		raw, err := json.Marshal(c.ToJSON())
		if err == nil {
			sendMsg(pubSignalMsg{Type: "ice", SessionID: inc.SessionID, Candidate: string(raw)})
		}
	})

	pc.OnDataChannel(func(dc *webrtc.DataChannel) {
		if dc.Label() != "sr-mux" {
			return
		}
		dc.OnOpen(func() {
			s.mu.Lock()
			if s.closed || s.mode != pubModeNone {
				s.mu.Unlock()
				_ = dc.Close()
				return
			}
			s.mode = pubModeP2P
			s.mu.Unlock()

			rwc, derr := dc.Detach()
			if derr != nil {
				log.Printf("public-remote: host detach datachannel failed: %v", derr)
				s.close()
				return
			}
			binding, berr := p2pChannelBinding(pc, s.sid, false)
			if berr != nil {
				log.Printf("public-remote: host channel binding unavailable (sid=%s): %v", s.sid, berr)
			}
			s.mu.Lock()
			s.binding = binding
			s.mu.Unlock()
			log.Printf("public-remote: host P2P WebRTC DataChannel opened (sid=%s viewer=%s)", s.sid, s.viewerIP)
			p.serveHostYamux(s, newChunkedStreamConn(rwc), pubModeP2P, "p2p")
		})
	})

	pc.OnConnectionStateChange(func(st webrtc.PeerConnectionState) {
		if st == webrtc.PeerConnectionStateClosed || st == webrtc.PeerConnectionStateFailed {
			s.mu.Lock()
			shouldClose := !s.closed && s.mode == pubModeP2P && s.ymux != nil
			s.mu.Unlock()
			if shouldClose {
				s.close()
			}
		}
	})

	// Safety cleanup: neither P2P nor relay attached within 35s, or never authenticated within hostUnauthTimeout
	go func() {
		attach := time.NewTimer(35 * time.Second)
		auth := time.NewTimer(p.unauthTimeout)
		defer attach.Stop()
		defer auth.Stop()
		for {
			var stale bool
			select {
			case <-ctx.Done():
				s.close()
				return
			case <-attach.C:
				s.mu.Lock()
				stale = s.mode == pubModeNone
				s.mu.Unlock()
			case <-auth.C:
				s.mu.Lock()
				stale = !s.authed
				s.mu.Unlock()
				if !stale {
					return
				}
			}
			if stale {
				s.close()
				return
			}
		}
	}()
}

func (p *PublicRemoteManager) handleHostOffer(s *hostActivePubSession, sdpStr string) {
	if sdpStr == "" {
		return
	}
	s.mu.Lock()
	if s.closed || s.pc == nil {
		s.mu.Unlock()
		return
	}
	pc := s.pc
	s.mu.Unlock()

	if err := pc.SetRemoteDescription(webrtc.SessionDescription{
		Type: webrtc.SDPTypeOffer,
		SDP:  sdpStr,
	}); err != nil {
		s.sigSend(pubSignalMsg{Type: "error", SessionID: s.sid, Error: "处理 SDP Offer 失败: " + err.Error()})
		return
	}

	// Mark remoteDescSet and flush any Trickle ICE candidates that arrived before offer
	s.mu.Lock()
	s.remoteDescSet = true
	queued := s.pendingICE
	s.pendingICE = nil
	s.mu.Unlock()
	for _, c := range queued {
		_ = pc.AddICECandidate(c)
	}

	ans, err := pc.CreateAnswer(nil)
	if err != nil {
		s.sigSend(pubSignalMsg{Type: "error", SessionID: s.sid, Error: "生成 SDP Answer 失败: " + err.Error()})
		return
	}
	// Send Answer before SetLocalDescription triggers ICE gathering bursts so Viewer receives Answer first
	s.sigSend(pubSignalMsg{Type: "answer", SessionID: s.sid, SDP: ans.SDP})
	if err := pc.SetLocalDescription(ans); err != nil {
		s.sigSend(pubSignalMsg{Type: "error", SessionID: s.sid, Error: "设置 SDP Answer 失败: " + err.Error()})
		return
	}
}

func (p *PublicRemoteManager) startHostRelayFallback(ctx context.Context, s *hostActivePubSession) {
	// Allow relay_fallback to cleanly supersede pubModeNone OR a racing pubModeP2P whose viewer closed PC at budget edge
	s.mu.Lock()
	if s.closed || s.mode == pubModeRelay {
		s.mu.Unlock()
		return
	}
	oldPC := s.pc
	oldYM := s.ymux
	oldHS := s.httpSrv
	s.pc = nil
	s.ymux = nil
	s.httpSrv = nil
	s.binding = nil
	s.mode = pubModeRelay
	s.mu.Unlock()

	closeTunnel(oldPC, oldHS, oldYM)

	relayURL := fmt.Sprintf("%s/relay?sid=%s&role=host",
		p.wsBaseURL(),
		url.QueryEscape(s.sid),
	)
	hdr := p.relayAuthHeaders(http.Header{"X-SR-Relay-Token": []string{s.relayTok}})
	dctx, dcancel := context.WithTimeout(ctx, 15*time.Second)
	conn, _, err := websocket.Dial(dctx, relayURL, &websocket.DialOptions{HTTPHeader: hdr, HTTPClient: directWSHTTPClient()})
	dcancel()
	if err != nil {
		log.Printf("public-remote: host 443 relay dial failed (sid=%s): %s", s.sid, sanitizeDialErr(err))
		s.close()
		return
	}
	e2ee, err := newE2EERelayConn(ctx, conn, s.sid, false)
	if err != nil {
		_ = conn.Close(websocket.StatusInternalError, "e2ee failed")
		log.Printf("public-remote: host 443 relay e2ee handshake failed (sid=%s): %v", s.sid, err)
		s.close()
		return
	}
	s.mu.Lock()
	s.binding = e2ee.binding
	s.mu.Unlock()
	log.Printf("public-remote: host 443 E2EE relay established (sid=%s viewer=%s)", s.sid, s.viewerIP)
	p.serveHostYamux(s, e2ee, pubModeRelay, "relay")
}

func (p *PublicRemoteManager) serveHostYamux(s *hostActivePubSession, stream io.ReadWriteCloser, expectedMode pubSessionMode, transportTag string) {
	ym, err := yamux.Server(stream, newPublicYamuxConfig())
	if err != nil {
		_ = stream.Close()
		s.close()
		return
	}
	baseHandler := newRemoteHostHTTPHandler(p.remoteMgr, p.hostPort, true, transportTag)
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rctx := context.WithValue(r.Context(), srPubSessionCtxKey{}, s)
		if s.viewerIP != "" {
			rctx = context.WithValue(rctx, srViewerIPCtxKey{}, s.viewerIP)
		}
		r = r.WithContext(rctx)
		baseHandler.ServeHTTP(w, r)
	})
	httpSrv := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
	}

	s.mu.Lock()
	if s.closed || s.mode != expectedMode {
		s.mu.Unlock()
		_ = ym.Close()
		return
	}
	s.ymux = ym
	s.httpSrv = httpSrv
	s.mu.Unlock()

	go func() {
		defer func() {
			// Only close the whole session if we are still the active transport (not superseded by relay_fallback)
			s.mu.Lock()
			stillMine := s.ymux == ym
			s.mu.Unlock()
			if stillMine {
				s.close()
			}
		}()
		_ = httpSrv.Serve(ym)
	}()
}

type publicDialResult struct {
	session   *yamux.Session
	pc        *webrtc.PeerConnection // nil when transport == "relay"
	transport string                 // "p2p" or "relay"
	binding   []byte
}

// dialPublicSession establishes a WebRTC P2P DataChannel to targetCode, automatically falling back
// to an end-to-end encrypted 443 WSS relay if P2P fails or exceeds publicP2PBudget.
func (p *PublicRemoteManager) dialPublicSession(ctx context.Context, targetCode string) (*publicDialResult, error) {
	if p == nil || p.signalBaseURL == "" {
		return nil, errors.New("未配置公网远控信令入口")
	}
	code := normalizePublicDeviceCode(targetCode)
	if len(code) < 6 {
		return nil, errors.New("设备 ID 格式无效（请输入 8 位设备 ID）")
	}

	wsURL := fmt.Sprintf("%s/ws?role=viewer&target=%s", p.wsBaseURL(), url.QueryEscape(code))
	dctx, dcancel := context.WithTimeout(ctx, 10*time.Second)
	sigConn, _, err := websocket.Dial(dctx, wsURL, &websocket.DialOptions{HTTPHeader: p.relayAuthHeaders(nil), HTTPClient: directWSHTTPClient()})
	dcancel()
	if err != nil {
		return nil, fmt.Errorf("无法连接公网远控信令服务: %s", sanitizeDialErr(err))
	}
	defer sigConn.Close(websocket.StatusNormalClosure, "done")
	sigConn.SetReadLimit(128 << 10)

	// Step 1: Wait for session_ready (or immediate offline error)
	rctx, rcancel := context.WithTimeout(ctx, 8*time.Second)
	_, rawReady, err := sigConn.Read(rctx)
	rcancel()
	if err != nil {
		return nil, fmt.Errorf("信令握手超时: %w", err)
	}
	var ready pubSignalMsg
	if err := json.Unmarshal(rawReady, &ready); err != nil {
		return nil, errors.New("信令响应格式异常")
	}
	if ready.Type == "error" {
		if ready.Error != "" {
			return nil, errors.New(ready.Error)
		}
		return nil, errors.New("目标设备当前离线或未开启公网远程被控")
	}
	if ready.Type != "session_ready" || ready.SessionID == "" {
		return nil, errors.New("信令初始化失败")
	}

	var sigWriteMu sync.Mutex
	sendSig := func(m pubSignalMsg) error {
		m.SessionID = ready.SessionID
		raw, err := json.Marshal(m)
		if err != nil {
			return err
		}
		sigWriteMu.Lock()
		defer sigWriteMu.Unlock()
		wctx, wc := context.WithTimeout(ctx, 6*time.Second)
		defer wc()
		return sigConn.Write(wctx, websocket.MessageText, raw)
	}

	// Step 2: Create pion/webrtc PeerConnection + DataChannel "sr-mux"
	api := newPublicWebRTCAPI()
	pc, err := api.NewPeerConnection(webrtc.Configuration{
		ICEServers: convertICEServers(ready.ICEServers),
	})
	if err != nil {
		return nil, fmt.Errorf("初始化 WebRTC 失败: %w", err)
	}

	dcOpenCh := make(chan io.ReadWriteCloser, 1)
	p2pFailCh := make(chan error, 1)

	dc, err := pc.CreateDataChannel("sr-mux", nil)
	if err != nil {
		_ = pc.Close()
		return nil, fmt.Errorf("创建数据通道失败: %w", err)
	}
	dc.OnOpen(func() {
		rwc, derr := dc.Detach()
		if derr != nil {
			select {
			case p2pFailCh <- derr:
			default:
			}
			return
		}
		select {
		case dcOpenCh <- rwc:
		default:
			_ = rwc.Close()
		}
	})

	pc.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c == nil {
			return
		}
		raw, merr := json.Marshal(c.ToJSON())
		if merr == nil {
			_ = sendSig(pubSignalMsg{Type: "ice", Candidate: string(raw)})
		}
	})
	pc.OnICEConnectionStateChange(func(st webrtc.ICEConnectionState) {
		if st == webrtc.ICEConnectionStateFailed {
			select {
			case p2pFailCh <- errors.New("ice failed"):
			default:
			}
		}
	})

	// Background signaling reader with Trickle ICE buffering until SetRemoteDescription(answer)
	sigErrCh := make(chan error, 1)
	sigLoopCtx, sigLoopCancel := context.WithCancel(ctx)
	defer sigLoopCancel()

	var iceMu sync.Mutex
	var remoteDescSet bool
	var pendingICE []webrtc.ICECandidateInit

	go func() {
		for {
			_, raw, rerr := sigConn.Read(sigLoopCtx)
			if rerr != nil {
				return
			}
			var m pubSignalMsg
			if json.Unmarshal(raw, &m) != nil {
				continue
			}
			switch m.Type {
			case "answer":
				if m.SDP != "" {
					if serr := pc.SetRemoteDescription(webrtc.SessionDescription{
						Type: webrtc.SDPTypeAnswer,
						SDP:  m.SDP,
					}); serr == nil {
						iceMu.Lock()
						remoteDescSet = true
						queued := pendingICE
						pendingICE = nil
						iceMu.Unlock()
						for _, cand := range queued {
							_ = pc.AddICECandidate(cand)
						}
					}
				}
			case "ice":
				if m.Candidate != "" {
					var init webrtc.ICECandidateInit
					if json.Unmarshal([]byte(m.Candidate), &init) == nil {
						iceMu.Lock()
						if !remoteDescSet {
							if len(pendingICE) < 64 {
								pendingICE = append(pendingICE, init)
							}
							iceMu.Unlock()
						} else {
							iceMu.Unlock()
							_ = pc.AddICECandidate(init)
						}
					}
				}
			case "error":
				if m.Error != "" {
					select {
					case sigErrCh <- errors.New(m.Error):
					default:
					}
				}
			}
		}
	}()

	offer, err := pc.CreateOffer(nil)
	if err != nil {
		_ = pc.Close()
		return nil, fmt.Errorf("创建 SDP Offer 失败: %w", err)
	}
	if err := sendSig(pubSignalMsg{Type: "offer", SDP: offer.SDP}); err != nil {
		_ = pc.Close()
		return nil, fmt.Errorf("发送 SDP Offer 失败: %w", err)
	}
	if err := pc.SetLocalDescription(offer); err != nil {
		_ = pc.Close()
		return nil, fmt.Errorf("设置本地 SDP 失败: %w", err)
	}

	// Step 3: Race P2P WebRTC DataChannel against publicP2PBudget -> auto fallback to 443 E2EE Relay
	p2pTimer := time.NewTimer(publicP2PBudget)
	defer p2pTimer.Stop()

	finishP2P := func(rwc io.ReadWriteCloser) (*publicDialResult, error) {
		ym, yerr := yamux.Client(newChunkedStreamConn(rwc), newPublicYamuxConfig())
		if yerr != nil {
			_ = rwc.Close()
			_ = pc.Close()
			return nil, fmt.Errorf("建立 P2P 多路复用失败: %w", yerr)
		}
		binding, berr := p2pChannelBinding(pc, ready.SessionID, true)
		if berr != nil {
			log.Printf("public-remote: viewer channel binding unavailable: %v", berr)
		}
		log.Printf("public-remote: viewer connected to %s via WebRTC P2P Direct!", code)
		return &publicDialResult{session: ym, pc: pc, transport: "p2p", binding: binding}, nil
	}

	select {
	case rwc := <-dcOpenCh:
		return finishP2P(rwc)
	case serr := <-sigErrCh:
		_ = pc.Close()
		return nil, serr
	case <-ctx.Done():
		_ = pc.Close()
		return nil, ctx.Err()
	case <-p2pFailCh:
		log.Printf("public-remote: P2P ICE failed for %s — falling back to 443 E2EE relay", code)
	case <-p2pTimer.C:
		// Check non-blockingly in case DataChannel opened right at the deadline
		select {
		case rwc := <-dcOpenCh:
			return finishP2P(rwc)
		default:
		}
		log.Printf("public-remote: P2P timed out (%v) for %s — falling back to 443 E2EE relay", publicP2PBudget, code)
	}

	// Step 4: Seamless 443 TLS + X25519/HKDF/ChaCha20-Poly1305 E2EE Relay Fallback
	_ = pc.Close()
	select {
	case stale := <-dcOpenCh:
		_ = stale.Close()
	default:
	}
	if err := sendSig(pubSignalMsg{Type: "relay_fallback"}); err != nil {
		return nil, fmt.Errorf("切换 443 中继通道失败: %w", err)
	}
	relayURL := fmt.Sprintf("%s/relay?sid=%s&role=viewer",
		p.wsBaseURL(),
		url.QueryEscape(ready.SessionID),
	)
	hdr := p.relayAuthHeaders(http.Header{"X-SR-Relay-Token": []string{ready.RelayToken}})
	rdCtx, rdCancel := context.WithTimeout(ctx, 15*time.Second)
	rConn, _, rerr := websocket.Dial(rdCtx, relayURL, &websocket.DialOptions{HTTPHeader: hdr, HTTPClient: directWSHTTPClient()})
	rdCancel()
	if rerr != nil {
		return nil, fmt.Errorf("连接国内 443 中继失败: %s", sanitizeDialErr(rerr))
	}
	e2ee, err := newE2EERelayConn(ctx, rConn, ready.SessionID, true)
	if err != nil {
		_ = rConn.Close(websocket.StatusInternalError, "e2ee failed")
		return nil, err
	}
	ym, yerr := yamux.Client(e2ee, newPublicYamuxConfig())
	if yerr != nil {
		_ = e2ee.Close()
		return nil, fmt.Errorf("建立中继多路复用失败: %w", yerr)
	}
	log.Printf("public-remote: viewer connected to %s via 443 E2EE Relay", code)
	return &publicDialResult{session: ym, transport: "relay", binding: e2ee.binding}, nil
}

// PreparePublicEmbedURL connects to targetCode via standalone WebRTC P2P (with 443 E2EE relay fallback),
// authenticates via either Ed25519 same-account challenge-response (when target is a same-account peer with
// SameAccountNoCode enabled) or temporary/permanent code against /sr-auth, and returns a local loopback URL.
func (p *PublicRemoteManager) PreparePublicEmbedURL(ctx context.Context, targetCode, code string, sameAccount ...*sameAccountAuthSpec) (string, bool, string, error) {
	var opts publicAuthOptions
	if len(sameAccount) > 0 {
		opts.SameAccount = sameAccount[0]
	}
	return p.preparePublicEmbed(ctx, targetCode, code, opts)
}

type publicAuthOptions struct {
	SameAccount *sameAccountAuthSpec
	// AllowLegacyHost 表示用户已看过提示,同意把验证码原文发给无法核实身份的旧版主机。
	AllowLegacyHost bool
}

func (p *PublicRemoteManager) preparePublicEmbed(ctx context.Context, targetCode, code string, opts publicAuthOptions) (string, bool, string, error) {
	norm := normalizePublicDeviceCode(targetCode)
	if len(norm) < 6 {
		return "", false, "", errors.New("请输入有效的 8 位设备 ID")
	}
	if norm == p.deviceCode {
		return "", false, "", errRemoteSelf
	}
	sa := opts.SameAccount

	// Cross-account / unknown targets ALWAYS require a verification code — prompt BEFORE dialing P2P/Relay
	// so cancelling the modal never leaks an idle relay or WebRTC PeerConnection!
	code = strings.TrimSpace(code)
	if code == "" && sa == nil {
		return "", true, "", nil
	}

	p.mu.Lock()
	bridge := p.bridges[norm]
	if bridge != nil && !bridge.Alive() {
		bridge.Close()
		delete(p.bridges, norm)
		bridge = nil
	}
	p.mu.Unlock()

	if bridge == nil {
		dialed, err := p.dialPublicSession(ctx, norm)
		if err != nil {
			return "", false, "", err
		}
		ym, pc, transport := dialed.session, dialed.pc, dialed.transport
		ln, lerr := net.Listen("tcp", "127.0.0.1:0")
		if lerr != nil {
			closeTunnel(pc, nil, ym)
			return "", false, "", fmt.Errorf("启动本地远程通道失败: %w", lerr)
		}
		localAddr := ln.Addr().String()

		// Keep ReverseProxy ResponseHeaderTimeout disabled (0) so large 512MB file uploads
		// finishing Windows Defender scans or exFAT copies never abort with 502 Bad Gateway.
		tr := &http.Transport{
			DialContext: func(dctx context.Context, _, _ string) (net.Conn, error) {
				return ym.Open()
			},
		}
		targetOrigin := &url.URL{Scheme: "http", Host: "sr-public-host"}
		rp := httputil.NewSingleHostReverseProxy(targetOrigin)
		rp.Transport = tr
		rp.ErrorHandler = func(w http.ResponseWriter, r *http.Request, perr error) {
			log.Printf("public-remote: bridge -> %s error: %v", norm, perr)
			msg := fmt.Sprintf("公网远程连接已中断（%s）", friendlyDialErr(perr))
			if strings.Contains(r.Header.Get("Accept"), "text/html") || r.URL.Path == "/" || strings.HasPrefix(r.URL.Path, "/t/") {
				w.Header().Set("Content-Type", "text/html; charset=utf-8")
				w.WriteHeader(http.StatusBadGateway)
				msgJSON, _ := json.Marshal(msg)
				_, _ = fmt.Fprintf(w, `<!DOCTYPE html><html><body style="margin:0;background:#0B1622;color:#E2EDF4;font-family:sans-serif;"><script>try{window.parent&&window.parent.postMessage({type:'sr-bridge-error',error:%s},'*');}catch(_){}</script></body></html>`, string(msgJSON))
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadGateway)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": msg})
		}
		rp.ModifyResponse = func(resp *http.Response) error {
			resp.Header.Del("X-Frame-Options")
			resp.Header.Del("Content-Security-Policy")
			if po := localPanelOrigin(); po != "" {
				resp.Header.Set("Content-Security-Policy", "frame-ancestors "+po)
			}
			resp.Header.Set("X-SR-Transport", transport)
			return nil
		}
		// Enforce strict same-port Origin on the local loopback bridge to block cross-port 127.0.0.1 CSWSH/CSRF
		bridgeHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !isStrictBridgeOrigin(r, localAddr) {
				http.Error(w, "forbidden origin", http.StatusForbidden)
				return
			}
			rp.ServeHTTP(w, r)
		})
		srv := &http.Server{Handler: bridgeHandler, ReadHeaderTimeout: 10 * time.Second}
		go func() {
			_ = srv.Serve(ln)
		}()

		bridge = &publicViewerBridge{
			targetCode: norm,
			localAddr:  localAddr,
			transport:  transport,
			binding:    dialed.binding,
			session:    ym,
			pc:         pc,
			ln:         ln,
			srv:        srv,
		}
		p.mu.Lock()
		if old := p.bridges[norm]; old != nil {
			old.Close()
		}
		p.bridges[norm] = bridge
		p.mu.Unlock()
		log.Printf("public-remote: viewer bridge http://%s -> %s (%s)", bridge.localAddr, norm, transport)
	}

	return p.authenticateBridge(ctx, bridge, norm, code, opts)
}

func (p *PublicRemoteManager) authenticateBridge(ctx context.Context, bridge *publicViewerBridge, norm, code string, opts publicAuthOptions) (string, bool, string, error) {
	sa := opts.SameAccount
	evictBridge := func() {
		p.mu.Lock()
		if p.bridges[norm] == bridge {
			delete(p.bridges, norm)
		}
		p.mu.Unlock()
		bridge.Close()
	}

	cli := &http.Client{Timeout: 10 * time.Second}

	// 同账号设备:发送签名或验证码之前必须先确认对方身份(设备 ID + 绑定当前通道的主机签名)
	var peer *sameAccountAuthSpec
	var meta remoteHostMeta
	if sa != nil {
		var verr error
		peer, meta, verr = p.verifyBridgeHost(ctx, cli, bridge, norm, sa)
		if verr != nil {
			evictBridge()
			return "", false, bridge.transport, verr
		}
	}

	// Same-account passwordless challenge-response over Public WebRTC P2P / 443 Relay
	var passwordTicket string
	if meta.Unattended {
		if peer == nil || code == "" {
			return "", true, bridge.transport, nil
		}
		path, need, err := p.authenticateWithCode(ctx, cli, bridge, norm, code, false)
		if err != nil || need {
			return "", true, bridge.transport, err
		}
		passwordTicket = strings.TrimPrefix(path, "/t/")
	}
	if (code == "" || meta.Unattended) && sa != nil {
		if peer != nil && meta.SameAccountNoCode && meta.Nonce != "" {
			proof := map[string]any{"sameAccountDeviceId": peer.DeviceID, "nonce": meta.Nonce}
			var sig string
			var ok bool
			if meta.ProofVersion >= remoteProofVersion {
				proof["proofVersion"] = remoteProofVersion
				sig, ok = peer.SignV2(meta.DeviceID, meta.Nonce, bridge.binding)
			} else {
				sig, ok = peer.Sign(meta.DeviceID, meta.Nonce) // 旧版主机仅支持 v1;设备 ID 已在上面校验
			}
			if ok {
				proof["signature"] = sig
				if meta.Unattended {
					proof["passwordTicket"] = passwordTicket
				}
				status, raw, err := postBridgeJSON(ctx, cli, bridge, "/sr-auth", proof)
				if err != nil {
					return "", false, bridge.transport, err
				}
				var result struct {
					OK   bool   `json:"ok"`
					Path string `json:"path"`
				}
				if status == http.StatusOK && json.Unmarshal(raw, &result) == nil && result.OK && strings.HasPrefix(result.Path, "/t/") {
					return "http://" + bridge.localAddr + result.Path, false, bridge.transport, nil
				}
			}
		}
		if meta.Unattended {
			return "", true, bridge.transport, errors.New("请检查永久密码和设备信任")
		}
		// Host has SameAccountNoCode disabled or older version -> prompt user for verification code
		return "", true, bridge.transport, nil
	}

	// 主机身份已由设备密钥证明时,即使对方不支持 PAKE,发送验证码也是安全的
	hostVerified := sa != nil && len(sa.PeerPublicKey) == ed25519.PublicKeySize && meta.ProofVersion >= remoteProofVersion
	path, needCode, err := p.authenticateWithCode(ctx, cli, bridge, norm, code, hostVerified || opts.AllowLegacyHost)
	if err != nil {
		if !needCode {
			evictBridge()
		}
		return "", needCode, bridge.transport, err
	}
	return "http://" + bridge.localAddr + path, false, bridge.transport, nil
}

// postBridgeJSON 向隧道对端发送 JSON 请求。
func postBridgeJSON(ctx context.Context, cli *http.Client, bridge *publicViewerBridge, path string, body any) (int, []byte, error) {
	raw, err := json.Marshal(body)
	if err != nil {
		return 0, nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://"+bridge.localAddr+path, bytes.NewReader(raw))
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := cli.Do(req)
	if err != nil {
		return 0, nil, fmt.Errorf("验证码校验通信失败: %w", err)
	}
	defer resp.Body.Close()
	out, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	return resp.StatusCode, out, nil
}

// bridgeAuthError 解析登录失败响应。返回的 needCode 为 false 时说明隧道已不可用。
func bridgeAuthError(status int, raw []byte) (needCode bool, err error) {
	var body struct {
		Error string `json:"error"`
	}
	_ = json.Unmarshal(raw, &body)
	msg := strings.TrimSpace(body.Error)
	if status >= 500 {
		if msg == "" {
			msg = "远端主机通道已断开，请重试连接"
		}
		return false, errors.New(msg)
	}
	if msg == "" {
		msg = "验证码校验未通过"
	}
	return true, errors.New(msg)
}

// authenticateWithCode 用验证码或永久密码登录,返回登录路径。新版主机使用 PAKE;
// 对方不支持时,只有 allowPlain 才发送原文,否则返回 errRemoteLegacyHost。
func (p *PublicRemoteManager) authenticateWithCode(ctx context.Context, cli *http.Client, bridge *publicViewerBridge, deviceCode, code string, allowPlain bool) (path string, needCode bool, err error) {
	hello := newPAKEHello()
	status, raw, err := postBridgeJSON(ctx, cli, bridge, "/sr-pake", hello)
	if err != nil {
		return "", false, err
	}
	pinKey := remotePAKEPinKey(deviceCode)
	var offer pakeOffer
	if status >= 500 {
		needCode, err = bridgeAuthError(status, raw)
		return "", needCode, err
	}
	if json.Unmarshal(raw, &offer) != nil || offer.Version != remotePAKEVersion {
		if p.pins.pinned(pinKey) {
			return "", false, errRemotePeerDowngrade
		}
		if !allowPlain {
			return "", true, errRemoteLegacyHost
		}
		return p.authenticatePlainCode(ctx, cli, bridge, code)
	}
	if status != http.StatusOK {
		needCode, err = bridgeAuthError(status, raw)
		return "", needCode, err
	}

	run, reply, err := answerPAKEOffer(hello, offer, code, deviceCode, pakeChannelTunnel, bridge.binding)
	if err != nil {
		return "", false, err
	}
	status, raw, err = postBridgeJSON(ctx, cli, bridge, "/sr-pake", reply)
	if err != nil {
		return "", false, err
	}
	if status != http.StatusOK {
		needCode, err = bridgeAuthError(status, raw)
		return "", needCode, err
	}
	var res struct {
		pakeResult
		OK   bool   `json:"ok"`
		Path string `json:"path"`
	}
	if json.Unmarshal(raw, &res) != nil || !res.OK || !strings.HasPrefix(res.Path, "/t/") {
		return "", false, errRemotePeerUnproven
	}
	if _, ok := run.confirm(res.pakeResult); !ok {
		return "", false, errRemotePeerUnproven
	}
	p.pins.pin(pinKey)
	return res.Path, false, nil
}

func (p *PublicRemoteManager) authenticatePlainCode(ctx context.Context, cli *http.Client, bridge *publicViewerBridge, code string) (string, bool, error) {
	status, raw, err := postBridgeJSON(ctx, cli, bridge, "/sr-auth", map[string]string{"code": code})
	if err != nil {
		return "", false, err
	}
	var res struct {
		OK   bool   `json:"ok"`
		Path string `json:"path"`
	}
	if status == http.StatusOK && json.Unmarshal(raw, &res) == nil && res.OK && res.Path != "" {
		return res.Path, false, nil
	}
	needCode, err := bridgeAuthError(status, raw)
	return "", needCode, err
}
