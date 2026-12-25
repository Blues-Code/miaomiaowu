package main

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/hashicorp/yamux"
	"github.com/pion/webrtc/v4"
	"golang.org/x/crypto/chacha20poly1305"
)

const (
	publicP2PBudget     = 5500 * time.Millisecond
	publicChunkMaxBytes = 16384 // safe SCTP DataChannel chunk size
)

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
	SessionID  string               `json:"sessionId,omitempty"`
	RelayToken string               `json:"relayToken,omitempty"`
	Code       string               `json:"code,omitempty"`
	SDP        string               `json:"sdp,omitempty"`
	Candidate  string               `json:"candidate,omitempty"`
	ViewerIP   string               `json:"viewerIp,omitempty"`
	Error      string               `json:"error,omitempty"`
	ICEServers []pubSignalICEServer `json:"iceServers,omitempty"`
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

// e2eeRelayConn wraps a paired 443 WSS relay connection with ephemeral X25519 + ChaCha20-Poly1305
// end-to-end encryption so the relay server only ever sees opaque ciphertext bytes.
type e2eeRelayConn struct {
	conn    *websocket.Conn
	ctx     context.Context
	cancel  context.CancelFunc
	txAEAD  interface {
		Seal(dst, nonce, plaintext, additionalData []byte) []byte
	}
	rxAEAD interface {
		Open(dst, nonce, ciphertext, additionalData []byte) ([]byte, error)
	}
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

	// Send and receive ephemeral X25519 public keys concurrently so neither side blocks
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

	deriveKey := func(label string) []byte {
		h := sha256.New()
		h.Write([]byte(label))
		h.Write([]byte(sid))
		h.Write(shared)
		return h.Sum(nil)
	}
	v2hKey := deriveKey("sr-e2ee-v1:v2h:")
	h2vKey := deriveKey("sr-e2ee-v1:h2v:")

	var txKey, rxKey []byte
	if isViewer {
		txKey, rxKey = v2hKey, h2vKey
	} else {
		txKey, rxKey = h2vKey, v2hKey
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
	mt, ct, err := c.conn.Read(c.ctx)
	if err != nil {
		return 0, io.EOF
	}
	if mt != websocket.MessageBinary {
		return 0, io.EOF
	}
	c.rxSeq++
	plain, err := c.rxAEAD.Open(nil, makeRelayNonce(c.rxSeq), ct, nil)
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
		chunk := p
		if len(chunk) > maxChunk {
			chunk = p[:maxChunk]
		}
		c.txSeq++
		ct := c.txAEAD.Seal(nil, makeRelayNonce(c.txSeq), chunk, nil)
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

// newRemoteHostHTTPHandler builds the unified host-side HTTP/WS handler used by BOTH
// the Mesh (:7444) listener and Public WebRTC/443-Relay yamux listeners.
// When isPublic is true, verification code is ALWAYS enforced and /sr-host-op requires an active session cookie.
func newRemoteHostHTTPHandler(remoteMgr *RemoteManager, port int, isPublic bool, transportTag string) http.Handler {
	httpsTarget, _ := url.Parse(fmt.Sprintf("https://127.0.0.1:%d", port))
	httpsProxy := httputil.NewSingleHostReverseProxy(httpsTarget)
	httpsProxy.Transport = &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
	}
	httpTarget, _ := url.Parse(fmt.Sprintf("http://127.0.0.1:%d", port))
	httpProxy := httputil.NewSingleHostReverseProxy(httpTarget)

	// Track temporary tokens redeemed via /sr-auth so each temp code is strictly burn-after-use
	var burnMu sync.Mutex
	burnTokens := map[string]bool{}
	triggerBurn := func(tok string) {
		if tok == "" || remoteMgr == nil {
			return
		}
		burnMu.Lock()
		shouldBurn := burnTokens[tok]
		if shouldBurn {
			delete(burnTokens, tok)
		}
		burnMu.Unlock()
		if shouldBurn {
			go func() {
				bctx, bcancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer bcancel()
				_ = remoteMgr.RotateTempCode(bctx, "")
				log.Printf("remote: burned temporary code after single use (transport=%s)", transportTag)
			}()
		}
	}

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if transportTag != "" {
			w.Header().Set("X-SR-Transport", transportTag)
		}
		if r.URL.Path == "/sr-meta" {
			w.Header().Set("Content-Type", "application/json")
			running := remoteMgr != nil && remoteMgr.IsRunning()
			reqCode := isPublic || remoteMgr == nil || remoteMgr.RequireCode()
			_ = json.NewEncoder(w).Encode(map[string]any{
				"running":     running,
				"requireCode": reqCode,
				"transport":   transportTag,
			})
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
				Code string `json:"code"`
			}
			if err := json.NewDecoder(io.LimitReader(r.Body, 1024)).Decode(&req); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "请求格式无效"})
				return
			}
			clientKey := r.Header.Get("X-SR-Viewer-IP")
			if clientKey == "" {
				clientKey = r.RemoteAddr
				if host, _, herr := net.SplitHostPort(clientKey); herr == nil && host != "" {
					clientKey = host
				}
			}
			realTok, usedTemp, remaining, lockedSecs, ok := remoteMgr.VerifyAccessCode(clientKey, req.Code)
			if !ok {
				if lockedSecs > 0 {
					w.WriteHeader(http.StatusTooManyRequests)
					_ = json.NewEncoder(w).Encode(map[string]any{
						"ok":    false,
						"error": fmt.Sprintf("验证码连续错误过多，请 %d 秒后重试", lockedSecs),
					})
					return
				}
				w.WriteHeader(http.StatusForbidden)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ok":    false,
					"error": fmt.Sprintf("验证码错误，还可尝试 %d 次", remaining),
				})
				return
			}
			if usedTemp && realTok != "" {
				burnMu.Lock()
				burnTokens[realTok] = true
				burnMu.Unlock()
				time.AfterFunc(4*time.Second, func() { triggerBurn(realTok) })
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":        true,
				"path":      "/t/" + realTok,
				"transport": transportTag,
			})
			return
		}
		if r.URL.Path == "/sr-host-op" && r.Method == http.MethodPost {
			w.Header().Set("Content-Type", "application/json")
			if isPublic && (remoteMgr == nil || !remoteMgr.IsRequestAuthed(r)) {
				w.WriteHeader(http.StatusUnauthorized)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "未授权操作"})
				return
			}
			var req struct {
				Op string `json:"op"`
			}
			if err := json.NewDecoder(io.LimitReader(r.Body, 1024)).Decode(&req); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "invalid request"})
				return
			}
			if err := runLocalHostOp(req.Op, remoteMgr); err != nil {
				w.WriteHeader(http.StatusInternalServerError)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
			return
		}

		// Quick check: probe if local native remote host listens on port
		conn, derr := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", port), 800*time.Millisecond)
		if derr != nil {
			http.Error(w, "灵域远程桌面未开启（请在目标设备开启「允许被远程控制」）", http.StatusServiceUnavailable)
			return
		}
		_ = conn.Close()

		redeemTok := ""
		if strings.HasPrefix(r.URL.Path, "/t/") {
			redeemTok = strings.Trim(strings.TrimPrefix(r.URL.Path, "/t/"), "/")
		}

		if remoteIP := strings.TrimSpace(r.Header.Get("X-SR-Viewer-IP")); remoteIP != "" {
			r.Header.Set("X-Real-IP", remoteIP)
		} else if remoteIP, _, herr := net.SplitHostPort(r.RemoteAddr); herr == nil && remoteIP != "" {
			r.Header.Set("X-Real-IP", remoteIP)
		}

		if remoteMgr != nil && remoteMgr.IsNativeHost() {
			httpProxy.ServeHTTP(w, r)
		} else {
			tConn, terr := tls.DialWithDialer(&net.Dialer{Timeout: 800 * time.Millisecond}, "tcp", fmt.Sprintf("127.0.0.1:%d", port), &tls.Config{InsecureSkipVerify: true})
			if terr == nil {
				_ = tConn.Close()
				httpsProxy.ServeHTTP(w, r)
			} else {
				httpProxy.ServeHTTP(w, r)
			}
		}
		if redeemTok != "" {
			triggerBurn(redeemTok)
		}
	})
}

type publicViewerBridge struct {
	targetCode string
	localAddr  string
	transport  string // "p2p" or "relay"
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
		if b.session != nil {
			_ = b.session.Close()
		}
		if b.pc != nil {
			_ = b.pc.Close()
		}
	})
}

func (b *publicViewerBridge) Alive() bool {
	return b != nil && b.session != nil && !b.session.IsClosed()
}

type hostActivePubSession struct {
	sid       string
	pc        *webrtc.PeerConnection
	sigSend   func(pubSignalMsg)
	relayTok  string
	viewerIP  string
	started   atomic.Bool
	closeOnce sync.Once
	mu        sync.Mutex
	ymux      *yamux.Session
	httpSrv   *http.Server
}

func (s *hostActivePubSession) close() {
	s.closeOnce.Do(func() {
		s.mu.Lock()
		hs := s.httpSrv
		ym := s.ymux
		s.mu.Unlock()
		if hs != nil {
			_ = hs.Close()
		}
		if ym != nil {
			_ = ym.Close()
		}
		if s.pc != nil {
			_ = s.pc.Close()
		}
	})
}

// PublicRemoteManager manages standalone public WebRTC P2P + 443 E2EE Relay remote desktop transport,
// completely decoupled from Headscale/tsnet mesh networking.
type PublicRemoteManager struct {
	signalBaseURL string // e.g. https://mesh.smartrealm.net/remote-signal
	deviceCode    string // normalized 8-char code e.g. E940A61B
	hostSecret    string
	remoteMgr     *RemoteManager

	mu          sync.Mutex
	hostCancel  context.CancelFunc
	hostReady   bool
	hostLastErr string
	hostSess    map[string]*hostActivePubSession
	bridges     map[string]*publicViewerBridge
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
	base := strings.TrimRight(strings.TrimSpace(signalBaseURL), "/")
	if base == "" {
		origin := strings.TrimRight(strings.TrimSpace(cnEntryOrigin), "/")
		if origin != "" {
			base = origin + "/remote-signal"
		}
	}
	code := normalizePublicDeviceCode(formatDeviceCode(cfg.DeviceID))
	return &PublicRemoteManager{
		signalBaseURL: base,
		deviceCode:    code,
		hostSecret:    derivePublicHostSecret(cfg),
		remoteMgr:     remoteMgr,
		hostSess:      map[string]*hostActivePubSession{},
		bridges:       map[string]*publicViewerBridge{},
	}
}

func (p *PublicRemoteManager) wsBaseURL() string {
	base := strings.TrimRight(strings.TrimSpace(p.signalBaseURL), "/")
	if strings.HasPrefix(base, "https://") {
		return "wss://" + strings.TrimPrefix(base, "https://")
	}
	if strings.HasPrefix(base, "http://") {
		return "ws://" + strings.TrimPrefix(base, "http://")
	}
	return base
}

func (p *PublicRemoteManager) PublicReady() (bool, string) {
	if p == nil {
		return false, ""
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.hostReady, p.hostLastErr
}

// StartHost registers this device's 8-char code with the public signaling server
// so viewers can connect over WebRTC P2P or 443 E2EE relay even when Mesh is OFF.
func (p *PublicRemoteManager) StartHost(parentCtx context.Context) {
	if p == nil || p.signalBaseURL == "" || p.deviceCode == "" {
		return
	}
	p.mu.Lock()
	if p.hostCancel != nil {
		p.mu.Unlock()
		return
	}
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
	sessions := p.hostSess
	p.hostSess = map[string]*hostActivePubSession{}
	p.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	for _, s := range sessions {
		s.close()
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
		err := p.runHostSignalOnce(ctx)
		p.mu.Lock()
		p.hostReady = false
		if err != nil && ctx.Err() == nil {
			p.hostLastErr = err.Error()
		}
		p.mu.Unlock()
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			log.Printf("public-remote: host signaling disconnected (%v), retrying in %v", err, backoff)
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

func (p *PublicRemoteManager) runHostSignalOnce(ctx context.Context) error {
	wsURL := fmt.Sprintf("%s/ws?role=host&code=%s&secret=%s",
		p.wsBaseURL(),
		url.QueryEscape(p.deviceCode),
		url.QueryEscape(p.hostSecret),
	)
	dctx, dcancel := context.WithTimeout(ctx, 12*time.Second)
	conn, _, err := websocket.Dial(dctx, wsURL, nil)
	dcancel()
	if err != nil {
		return fmt.Errorf("连接公网信令失败: %w", err)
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

	go func() {
		tk := time.NewTicker(25 * time.Second)
		defer tk.Stop()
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
			case <-tk.C:
				sendMsg(pubSignalMsg{Type: "ping"})
			}
		}
	}()

	for {
		_, raw, err := conn.Read(wctx)
		if err != nil {
			return err
		}
		var m pubSignalMsg
		if json.Unmarshal(raw, &m) != nil {
			continue
		}
		switch m.Type {
		case "registered":
			p.mu.Lock()
			p.hostReady = true
			p.hostLastErr = ""
			p.mu.Unlock()
			log.Printf("public-remote: host registered on public signaling (code=%s)", p.deviceCode)
		case "incoming":
			if m.SessionID != "" {
				go p.startHostIncomingSession(ctx, m, sendMsg)
			}
		case "offer":
			p.mu.Lock()
			s := p.hostSess[m.SessionID]
			p.mu.Unlock()
			if s != nil {
				go p.handleHostOffer(s, m.SDP)
			}
		case "ice":
			p.mu.Lock()
			s := p.hostSess[m.SessionID]
			p.mu.Unlock()
			if s != nil && s.pc != nil && m.Candidate != "" {
				var init webrtc.ICECandidateInit
				if json.Unmarshal([]byte(m.Candidate), &init) == nil {
					_ = s.pc.AddICECandidate(init)
				}
			}
		case "relay_fallback":
			p.mu.Lock()
			s := p.hostSess[m.SessionID]
			p.mu.Unlock()
			if s != nil {
				go p.startHostRelayFallback(ctx, s)
			}
		case "close":
			p.mu.Lock()
			s := p.hostSess[m.SessionID]
			delete(p.hostSess, m.SessionID)
			p.mu.Unlock()
			if s != nil {
				s.close()
			}
		}
	}
}

func (p *PublicRemoteManager) startHostIncomingSession(ctx context.Context, inc pubSignalMsg, sendMsg func(pubSignalMsg)) {
	api := newPublicWebRTCAPI()
	pc, err := api.NewPeerConnection(webrtc.Configuration{
		ICEServers: convertICEServers(inc.ICEServers),
	})
	if err != nil {
		sendMsg(pubSignalMsg{Type: "error", SessionID: inc.SessionID, Error: "创建 WebRTC 通道失败: " + err.Error()})
		return
	}

	s := &hostActivePubSession{
		sid:      inc.SessionID,
		pc:       pc,
		sigSend:  sendMsg,
		relayTok: inc.RelayToken,
		viewerIP: inc.ViewerIP,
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
			if !s.started.CompareAndSwap(false, true) {
				_ = dc.Close()
				return
			}
			rwc, derr := dc.Detach()
			if derr != nil {
				log.Printf("public-remote: host detach datachannel failed: %v", derr)
				s.close()
				return
			}
			log.Printf("public-remote: host P2P WebRTC DataChannel opened (sid=%s viewer=%s)", s.sid, s.viewerIP)
			p.serveHostYamux(s, newChunkedStreamConn(rwc), "p2p")
		})
	})

	pc.OnConnectionStateChange(func(st webrtc.PeerConnectionState) {
		if st == webrtc.PeerConnectionStateClosed || st == webrtc.PeerConnectionStateFailed {
			// Only tear down if relay fallback wasn't started
			if s.started.Load() {
				s.mu.Lock()
				hasMux := s.ymux != nil
				s.mu.Unlock()
				if hasMux && st == webrtc.PeerConnectionStateFailed {
					s.close()
				}
			}
		}
	})

	// Safety cleanup if neither P2P nor relay attaches within 35s
	go func() {
		select {
		case <-ctx.Done():
			s.close()
		case <-time.After(35 * time.Second):
			if !s.started.Load() {
				p.mu.Lock()
				delete(p.hostSess, s.sid)
				p.mu.Unlock()
				s.close()
			}
		}
	}()
}

func (p *PublicRemoteManager) handleHostOffer(s *hostActivePubSession, sdpStr string) {
	if s.pc == nil || sdpStr == "" {
		return
	}
	if err := s.pc.SetRemoteDescription(webrtc.SessionDescription{
		Type: webrtc.SDPTypeOffer,
		SDP:  sdpStr,
	}); err != nil {
		s.sigSend(pubSignalMsg{Type: "error", SessionID: s.sid, Error: "处理 SDP Offer 失败: " + err.Error()})
		return
	}
	ans, err := s.pc.CreateAnswer(nil)
	if err != nil {
		s.sigSend(pubSignalMsg{Type: "error", SessionID: s.sid, Error: "生成 SDP Answer 失败: " + err.Error()})
		return
	}
	if err := s.pc.SetLocalDescription(ans); err != nil {
		s.sigSend(pubSignalMsg{Type: "error", SessionID: s.sid, Error: "设置 SDP Answer 失败: " + err.Error()})
		return
	}
	s.sigSend(pubSignalMsg{Type: "answer", SessionID: s.sid, SDP: ans.SDP})
}

func (p *PublicRemoteManager) startHostRelayFallback(ctx context.Context, s *hostActivePubSession) {
	if !s.started.CompareAndSwap(false, true) {
		return
	}
	if s.pc != nil {
		_ = s.pc.Close()
	}
	relayURL := fmt.Sprintf("%s/relay?sid=%s&role=host&tok=%s",
		p.wsBaseURL(),
		url.QueryEscape(s.sid),
		url.QueryEscape(s.relayTok),
	)
	dctx, dcancel := context.WithTimeout(ctx, 15*time.Second)
	conn, _, err := websocket.Dial(dctx, relayURL, nil)
	dcancel()
	if err != nil {
		log.Printf("public-remote: host 443 relay dial failed (sid=%s): %v", s.sid, err)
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
	log.Printf("public-remote: host 443 E2EE relay established (sid=%s viewer=%s)", s.sid, s.viewerIP)
	p.serveHostYamux(s, e2ee, "relay")
}

func (p *PublicRemoteManager) serveHostYamux(s *hostActivePubSession, stream io.ReadWriteCloser, transportTag string) {
	ym, err := yamux.Server(stream, newPublicYamuxConfig())
	if err != nil {
		_ = stream.Close()
		s.close()
		return
	}
	baseHandler := newRemoteHostHTTPHandler(p.remoteMgr, remoteDirectPort, true, transportTag)
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.viewerIP != "" {
			r.Header.Set("X-SR-Viewer-IP", s.viewerIP)
		}
		baseHandler.ServeHTTP(w, r)
	})
	httpSrv := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
	}
	s.mu.Lock()
	s.ymux = ym
	s.httpSrv = httpSrv
	s.mu.Unlock()

	go func() {
		defer func() {
			p.mu.Lock()
			delete(p.hostSess, s.sid)
			p.mu.Unlock()
			s.close()
		}()
		_ = httpSrv.Serve(ym)
	}()
}

// dialPublicSession establishes a WebRTC P2P DataChannel to targetCode, automatically falling back
// to an end-to-end encrypted 443 WSS relay if P2P fails or exceeds publicP2PBudget.
func (p *PublicRemoteManager) dialPublicSession(ctx context.Context, targetCode string) (*yamux.Session, *webrtc.PeerConnection, string, error) {
	if p == nil || p.signalBaseURL == "" {
		return nil, nil, "", errors.New("未配置公网远控信令入口")
	}
	code := normalizePublicDeviceCode(targetCode)
	if len(code) < 6 {
		return nil, nil, "", errors.New("设备 ID 格式无效（请输入 8 位设备 ID）")
	}

	wsURL := fmt.Sprintf("%s/ws?role=viewer&target=%s", p.wsBaseURL(), url.QueryEscape(code))
	dctx, dcancel := context.WithTimeout(ctx, 10*time.Second)
	sigConn, _, err := websocket.Dial(dctx, wsURL, nil)
	dcancel()
	if err != nil {
		return nil, nil, "", fmt.Errorf("无法连接公网远控信令服务: %w", err)
	}
	defer sigConn.Close(websocket.StatusNormalClosure, "done")
	sigConn.SetReadLimit(128 << 10)

	// Step 1: Wait for session_ready (or immediate offline error)
	rctx, rcancel := context.WithTimeout(ctx, 8*time.Second)
	_, rawReady, err := sigConn.Read(rctx)
	rcancel()
	if err != nil {
		return nil, nil, "", fmt.Errorf("信令握手超时: %w", err)
	}
	var ready pubSignalMsg
	if err := json.Unmarshal(rawReady, &ready); err != nil {
		return nil, nil, "", errors.New("信令响应格式异常")
	}
	if ready.Type == "error" {
		if ready.Error != "" {
			return nil, nil, "", errors.New(ready.Error)
		}
		return nil, nil, "", errors.New("目标设备当前离线或未开启公网远程被控")
	}
	if ready.Type != "session_ready" || ready.SessionID == "" {
		return nil, nil, "", errors.New("信令初始化失败")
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
		return nil, nil, "", fmt.Errorf("初始化 WebRTC 失败: %w", err)
	}

	dcOpenCh := make(chan io.ReadWriteCloser, 1)
	p2pFailCh := make(chan error, 1)

	dc, err := pc.CreateDataChannel("sr-mux", nil)
	if err != nil {
		_ = pc.Close()
		return nil, nil, "", fmt.Errorf("创建数据通道失败: %w", err)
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

	// Background signaling reader for answer & remote ICE candidates
	sigErrCh := make(chan error, 1)
	sigLoopCtx, sigLoopCancel := context.WithCancel(ctx)
	defer sigLoopCancel()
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
					_ = pc.SetRemoteDescription(webrtc.SessionDescription{
						Type: webrtc.SDPTypeAnswer,
						SDP:  m.SDP,
					})
				}
			case "ice":
				if m.Candidate != "" {
					var init webrtc.ICECandidateInit
					if json.Unmarshal([]byte(m.Candidate), &init) == nil {
						_ = pc.AddICECandidate(init)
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
		return nil, nil, "", fmt.Errorf("创建 SDP Offer 失败: %w", err)
	}
	if err := pc.SetLocalDescription(offer); err != nil {
		_ = pc.Close()
		return nil, nil, "", fmt.Errorf("设置本地 SDP 失败: %w", err)
	}
	if err := sendSig(pubSignalMsg{Type: "offer", SDP: offer.SDP}); err != nil {
		_ = pc.Close()
		return nil, nil, "", fmt.Errorf("发送 SDP Offer 失败: %w", err)
	}

	// Step 3: Race P2P WebRTC DataChannel against publicP2PBudget -> auto fallback to 443 E2EE Relay
	p2pTimer := time.NewTimer(publicP2PBudget)
	defer p2pTimer.Stop()

	select {
	case rwc := <-dcOpenCh:
		ym, yerr := yamux.Client(newChunkedStreamConn(rwc), newPublicYamuxConfig())
		if yerr != nil {
			_ = rwc.Close()
			_ = pc.Close()
			return nil, nil, "", fmt.Errorf("建立 P2P 多路复用失败: %w", yerr)
		}
		log.Printf("public-remote: viewer connected to %s via WebRTC P2P Direct!", code)
		return ym, pc, "p2p", nil
	case serr := <-sigErrCh:
		_ = pc.Close()
		return nil, nil, "", serr
	case <-ctx.Done():
		_ = pc.Close()
		return nil, nil, "", ctx.Err()
	case <-p2pFailCh:
		log.Printf("public-remote: P2P ICE failed for %s — falling back to 443 E2EE relay", code)
	case <-p2pTimer.C:
		log.Printf("public-remote: P2P timed out (%v) for %s — falling back to 443 E2EE relay", publicP2PBudget, code)
	}

	// Step 4: Seamless 443 TLS + X25519/ChaCha20-Poly1305 E2EE Relay Fallback
	_ = pc.Close()
	if err := sendSig(pubSignalMsg{Type: "relay_fallback"}); err != nil {
		return nil, nil, "", fmt.Errorf("切换 443 中继通道失败: %w", err)
	}
	relayURL := fmt.Sprintf("%s/relay?sid=%s&role=viewer&tok=%s",
		p.wsBaseURL(),
		url.QueryEscape(ready.SessionID),
		url.QueryEscape(ready.RelayToken),
	)
	rdCtx, rdCancel := context.WithTimeout(ctx, 15*time.Second)
	rConn, _, rerr := websocket.Dial(rdCtx, relayURL, nil)
	rdCancel()
	if rerr != nil {
		return nil, nil, "", fmt.Errorf("连接国内 443 中继失败: %w", rerr)
	}
	e2ee, err := newE2EERelayConn(ctx, rConn, ready.SessionID, true)
	if err != nil {
		_ = rConn.Close(websocket.StatusInternalError, "e2ee failed")
		return nil, nil, "", err
	}
	ym, yerr := yamux.Client(e2ee, newPublicYamuxConfig())
	if yerr != nil {
		_ = e2ee.Close()
		return nil, nil, "", fmt.Errorf("建立中继多路复用失败: %w", yerr)
	}
	log.Printf("public-remote: viewer connected to %s via 443 E2EE Relay", code)
	return ym, nil, "relay", nil
}

// PreparePublicEmbedURL connects to targetCode via standalone WebRTC P2P (with 443 E2EE relay fallback),
// verifies the temporary/permanent code against the host's /sr-auth, and returns a local loopback URL
// ready to load in the native remote desktop window.
func (p *PublicRemoteManager) PreparePublicEmbedURL(ctx context.Context, targetCode, code string) (string, bool, string, error) {
	norm := normalizePublicDeviceCode(targetCode)
	if len(norm) < 6 {
		return "", false, "", errors.New("请输入有效的 8 位设备 ID")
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
		ym, pc, transport, err := p.dialPublicSession(ctx, norm)
		if err != nil {
			return "", false, "", err
		}
		ln, lerr := net.Listen("tcp", "127.0.0.1:0")
		if lerr != nil {
			_ = ym.Close()
			if pc != nil {
				_ = pc.Close()
			}
			return "", false, "", fmt.Errorf("启动本地远程通道失败: %w", lerr)
		}

		tr := &http.Transport{
			DialContext: func(dctx context.Context, _, _ string) (net.Conn, error) {
				return ym.Open()
			},
			ResponseHeaderTimeout: 15 * time.Second,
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
			resp.Header.Set("X-SR-Transport", transport)
			return nil
		}
		srv := &http.Server{Handler: rp, ReadHeaderTimeout: 10 * time.Second}
		go func() {
			_ = srv.Serve(ln)
		}()

		bridge = &publicViewerBridge{
			targetCode: norm,
			localAddr:  ln.Addr().String(),
			transport:  transport,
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

	// Authenticate over the already-established P2P/Relay loopback bridge
	code = strings.TrimSpace(code)
	if code == "" {
		return "", true, bridge.transport, nil
	}

	cli := &http.Client{Timeout: 10 * time.Second}
	bodyBytes, _ := json.Marshal(map[string]string{"code": code})
	authReq, _ := http.NewRequestWithContext(ctx, http.MethodPost, "http://"+bridge.localAddr+"/sr-auth", bytes.NewReader(bodyBytes))
	authReq.Header.Set("Content-Type", "application/json")
	resp, err := cli.Do(authReq)
	if err != nil {
		// Stale bridge — clean up so next retry reconnects fresh
		p.mu.Lock()
		if p.bridges[norm] == bridge {
			delete(p.bridges, norm)
		}
		p.mu.Unlock()
		bridge.Close()
		return "", false, bridge.transport, fmt.Errorf("验证码校验通信失败: %w", err)
	}
	rawResp, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	resp.Body.Close()

	if resp.StatusCode == http.StatusOK {
		var authRes struct {
			OK   bool   `json:"ok"`
			Path string `json:"path"`
		}
		if json.Unmarshal(rawResp, &authRes) == nil && authRes.OK && authRes.Path != "" {
			return "http://" + bridge.localAddr + authRes.Path, false, bridge.transport, nil
		}
	}
	var authErr struct {
		Error string `json:"error"`
	}
	_ = json.Unmarshal(rawResp, &authErr)
	msg := strings.TrimSpace(authErr.Error)
	if msg == "" {
		msg = "验证码校验未通过"
	}
	return "", true, bridge.transport, errors.New(msg)
}
