package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"flag"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/coder/websocket"
)

type iceServerSpec struct {
	URLs       []string `json:"urls"`
	Username   string   `json:"username,omitempty"`
	Credential string   `json:"credential,omitempty"`
}

type signalMsg struct {
	Type       string          `json:"type"`
	Mode       string          `json:"mode,omitempty"`
	SessionID  string          `json:"sessionId,omitempty"`
	RelayToken string          `json:"relayToken,omitempty"`
	Code       string          `json:"code,omitempty"`
	Codec      string          `json:"codec,omitempty"`
	SDP        string          `json:"sdp,omitempty"`
	Candidate  string          `json:"candidate,omitempty"`
	ViewerIP   string          `json:"viewerIp,omitempty"`
	Error      string          `json:"error,omitempty"`
	Payload    json.RawMessage `json:"payload,omitempty"`
	ICEServers []iceServerSpec `json:"iceServers,omitempty"`
}

const (
	defaultMaxPerIP      = 64 // 单 IP 同时在线主机数上限;会话取 1/2
	ratePerMinute        = 120
	viewerSessionTTL     = 2 * time.Minute // 信令只用于建立连接,之后走 P2P 或 /relay
	relayIdleTimeout     = 5 * time.Minute
	bindingTouchInterval = 10 * time.Minute
)

type relayConfig struct {
	AccessKey      string
	ICEServers     []iceServerSpec // STUN,可直接下发给观看端
	TURNServers    []iceServerSpec // TURN 凭据,仅下发给已通过密钥校验的主机
	MaxSessions    int
	MaxPerIP       int
	TrustedProxies []*net.IPNet
	PublicHosts    map[string]bool
	Bindings       *bindingStore
}

type registeredHost struct {
	code    string
	turnOK  bool // 设备密钥已验证,可下发 TURN 凭据
	conn    *websocket.Conn
	writeMu sync.Mutex
	closed  chan struct{}
}

func (h *registeredHost) sendJSON(ctx context.Context, msg signalMsg) error {
	raw, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	h.writeMu.Lock()
	defer h.writeMu.Unlock()
	wctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	return h.conn.Write(wctx, websocket.MessageText, raw)
}

type activeSession struct {
	sid        string
	token      string
	hostCode   string
	host       *registeredHost
	viewerConn *websocket.Conn
	viewerMu   sync.Mutex
	relayMu    sync.Mutex
	hostRelay  *websocket.Conn
	viewRelay  *websocket.Conn
	relayReady chan struct{}
	createdAt  time.Time
}

func (s *activeSession) sendViewer(ctx context.Context, msg signalMsg) error {
	raw, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	s.viewerMu.Lock()
	defer s.viewerMu.Unlock()
	if s.viewerConn == nil {
		return http.ErrServerClosed
	}
	wctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	return s.viewerConn.Write(wctx, websocket.MessageText, raw)
}

type relayServer struct {
	cfg       relayConfig
	rates     ipRateLimiter
	hostSlots ipConcurrency
	sessSlots ipConcurrency

	mu       sync.Mutex
	hosts    map[string]*registeredHost
	sessions map[string]*activeSession
}

func newRelayServer(cfg relayConfig) *relayServer {
	if cfg.MaxSessions <= 0 {
		cfg.MaxSessions = 128
	}
	if cfg.MaxPerIP <= 0 {
		cfg.MaxPerIP = defaultMaxPerIP
	}
	if cfg.TrustedProxies == nil {
		cfg.TrustedProxies = parseTrustedProxies("")
	}
	if cfg.Bindings == nil {
		cfg.Bindings, _ = newBindingStore("", "")
	}
	return &relayServer{
		cfg:      cfg,
		hosts:    map[string]*registeredHost{},
		sessions: map[string]*activeSession{},
	}
}

func normalizeCode(raw string) string {
	s := strings.ToUpper(strings.TrimSpace(raw))
	s = strings.ReplaceAll(s, " ", "")
	s = strings.ReplaceAll(s, "-", "")
	for _, r := range s {
		if !((r >= '0' && r <= '9') || (r >= 'A' && r <= 'Z')) {
			return ""
		}
	}
	if len(s) > 12 {
		s = s[:12]
	}
	return s
}

func randomHex(nBytes int) string {
	b := make([]byte, nBytes)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func (s *relayServer) clientIP(r *http.Request) string {
	return clientIPFrom(r, s.cfg.TrustedProxies)
}

// iceServersFor 仅对已通过密钥校验的主机附带 TURN 凭据。
func (s *relayServer) iceServersFor(h *registeredHost) []iceServerSpec {
	out := append([]iceServerSpec(nil), s.cfg.ICEServers...)
	if h != nil && h.turnOK {
		out = append(out, s.cfg.TURNServers...)
	}
	return out
}

// limited 按来源 IP 限速,避免接入 Key 与设备码被高速枚举。
func (s *relayServer) limited(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.rates.allow(s.clientIP(r), ratePerMinute, time.Minute) {
			http.Error(w, "rate limited", http.StatusTooManyRequests)
			return
		}
		next(w, r)
	}
}

// runMaintenance 清理过期限速记录,并刷新在线主机的绑定活跃时间。
func (s *relayServer) runMaintenance(ctx context.Context) {
	tk := time.NewTicker(bindingTouchInterval)
	defer tk.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tk.C:
			s.mu.Lock()
			codes := make([]string, 0, len(s.hosts))
			for code := range s.hosts {
				codes = append(codes, code)
			}
			s.mu.Unlock()
			s.cfg.Bindings.touch(codes...)
			s.rates.prune()
		}
	}
}

func (s *relayServer) checkAccessKey(r *http.Request) bool {
	want := strings.TrimSpace(s.cfg.AccessKey)
	if want == "" {
		return true
	}
	got := strings.TrimSpace(r.Header.Get("X-CR-Relay-Key"))
	return len(got) == len(want) && subtle.ConstantTimeCompare([]byte(got), []byte(want)) == 1
}

func (s *relayServer) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", s.limited(s.handleHealth))
	mux.HandleFunc("/ws", s.limited(s.handleWS))
	mux.HandleFunc("/relay", s.limited(s.handleRelay))
	// Also accept prefixed paths (e.g. /remote-signal/ws) if user mounts under a subpath or directly.
	mux.HandleFunc("/remote-signal/health", s.limited(s.handleHealth))
	mux.HandleFunc("/remote-signal/ws", s.limited(s.handleWS))
	mux.HandleFunc("/remote-signal/relay", s.limited(s.handleRelay))
	return mux
}

func (s *relayServer) handleHealth(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	authReq := strings.TrimSpace(s.cfg.AccessKey) != ""
	authValid := s.checkAccessKey(r)
	if authReq && !authValid {
		w.WriteHeader(http.StatusUnauthorized)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":           false,
			"service":      "cloudrealm-relay",
			"authRequired": true,
			"authValid":    false,
			"error":        "中转密钥（Key）错误或未填写",
		})
		return
	}
	s.mu.Lock()
	hCnt := len(s.hosts)
	sCnt := len(s.sessions)
	s.mu.Unlock()
	_ = json.NewEncoder(w).Encode(map[string]any{
		"ok":             true,
		"service":        "cloudrealm-relay",
		"authRequired":   authReq,
		"authValid":      authValid,
		"onlineHosts":    hCnt,
		"activeSessions": sCnt,
	})
}

func (s *relayServer) handleWS(w http.ResponseWriter, r *http.Request) {
	if !s.checkAccessKey(r) {
		http.Error(w, "unauthorized relay key", http.StatusUnauthorized)
		return
	}
	role := strings.TrimSpace(r.URL.Query().Get("role"))
	switch role {
	case "host":
		s.serveHostWS(w, r)
	case "viewer":
		s.serveViewerWS(w, r)
	default:
		http.Error(w, "invalid role", http.StatusBadRequest)
	}
}

func (s *relayServer) serveHostWS(w http.ResponseWriter, r *http.Request) {
	code := normalizeCode(r.URL.Query().Get("code"))
	secret := strings.TrimSpace(r.Header.Get("X-SR-Secret"))
	if len(code) < 6 || len(secret) < 8 {
		http.Error(w, "invalid host code or secret", http.StatusBadRequest)
		return
	}

	pub, ok := hostKeyFromRequest(r)
	if !ok {
		http.Error(w, "invalid host key", http.StatusBadRequest)
		return
	}
	ip := s.clientIP(r)
	if _, err := s.cfg.Bindings.claim(code, pub, secret, ipBucket(ip), false); err != nil {
		log.Printf("relay: host rejected code=%s ip=%s signed=%v: %v", code, ip, pub != nil, err)
		http.Error(w, err.Error(), http.StatusForbidden)
		return
	}
	release := s.hostSlots.acquire(ip, s.cfg.MaxPerIP)
	if release == nil {
		http.Error(w, "too many hosts from this address", http.StatusTooManyRequests)
		return
	}
	defer release()

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	conn.SetReadLimit(512 * 1024)
	defer conn.Close(websocket.StatusNormalClosure, "")

	if pub != nil {
		if err := challengeHost(r.Context(), conn, code, pub, s.cfg.PublicHosts); err != nil {
			log.Printf("relay: host proof failed code=%s ip=%s: %v", code, ip, err)
			rejectHostWS(conn, errHostProofInvalid)
			return
		}
	}
	turnOK, err := s.cfg.Bindings.claim(code, pub, secret, ipBucket(ip), true)
	if err != nil {
		rejectHostWS(conn, err)
		return
	}

	h := &registeredHost{
		code:   code,
		turnOK: turnOK,
		conn:   conn,
		closed: make(chan struct{}),
	}

	s.mu.Lock()
	prev := s.hosts[code]
	s.hosts[code] = h
	s.mu.Unlock()
	if prev != nil {
		// 关闭握手最长会等待数秒,绝不能在持有 s.mu 时执行
		go prev.conn.Close(websocket.StatusNormalClosure, "replaced")
	}

	defer func() {
		close(h.closed)
		s.cfg.Bindings.touch(code)
		s.mu.Lock()
		if s.hosts[code] == h {
			delete(s.hosts, code)
		}
		var orphaned []*activeSession
		for sid, sess := range s.sessions {
			if sess.host == h {
				orphaned = append(orphaned, sess)
				delete(s.sessions, sid)
			}
		}
		s.mu.Unlock()
		for _, sess := range orphaned {
			_ = sess.sendViewer(context.Background(), signalMsg{Type: "error", Error: "目标设备已离线"})
			sess.viewerMu.Lock()
			if sess.viewerConn != nil {
				_ = sess.viewerConn.Close(websocket.StatusNormalClosure, "host offline")
			}
			sess.viewerMu.Unlock()
		}
	}()

	if err := h.sendJSON(r.Context(), signalMsg{
		Type:       "registered",
		Code:       code,
		ICEServers: s.iceServersFor(h),
	}); err != nil {
		return
	}

	for {
		_, data, err := conn.Read(r.Context())
		if err != nil {
			return
		}
		var msg signalMsg
		if json.Unmarshal(data, &msg) != nil {
			continue
		}
		if msg.Type == "ping" {
			_ = h.sendJSON(r.Context(), signalMsg{Type: "pong"})
			continue
		}
		if msg.Type == "refresh_ice" {
			_ = h.sendJSON(r.Context(), signalMsg{Type: "ice_config", Code: code, ICEServers: s.iceServersFor(h)})
			continue
		}
		sid := strings.TrimSpace(msg.SessionID)
		if sid == "" {
			continue
		}
		s.mu.Lock()
		sess := s.sessions[sid]
		s.mu.Unlock()
		if sess == nil || sess.host != h {
			continue
		}
		_ = sess.sendViewer(r.Context(), msg)
	}
}

func (s *relayServer) serveViewerWS(w http.ResponseWriter, r *http.Request) {
	target := normalizeCode(r.URL.Query().Get("target"))
	if len(target) < 6 {
		http.Error(w, "invalid target code", http.StatusBadRequest)
		return
	}

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	conn.SetReadLimit(512 * 1024)
	defer conn.Close(websocket.StatusNormalClosure, "")

	s.mu.Lock()
	host := s.hosts[target]
	s.mu.Unlock()

	if host == nil {
		raw, _ := json.Marshal(signalMsg{Type: "error", Error: "目标设备离线或未开启公网远程被控"})
		_ = conn.Write(r.Context(), websocket.MessageText, raw)
		return
	}
	ip := s.clientIP(r)
	release := s.sessSlots.acquire(ip, max(1, s.cfg.MaxPerIP/2))
	if release == nil {
		raw, _ := json.Marshal(signalMsg{Type: "error", Error: "当前网络发起的远程连接过多，请稍后重试"})
		_ = conn.Write(r.Context(), websocket.MessageText, raw)
		return
	}
	defer release()

	sid := "cr-" + randomHex(12)
	tok := randomHex(32)
	sess := &activeSession{
		sid:        sid,
		token:      tok,
		hostCode:   target,
		host:       host,
		viewerConn: conn,
		relayReady: make(chan struct{}),
		createdAt:  time.Now(),
	}

	s.mu.Lock()
	tooMany := len(s.sessions) >= s.cfg.MaxSessions
	if !tooMany {
		s.sessions[sid] = sess
	}
	s.mu.Unlock()
	if tooMany {
		raw, _ := json.Marshal(signalMsg{Type: "error", Error: "中转服务器并发会话已满，请稍后再试"})
		_ = conn.Write(r.Context(), websocket.MessageText, raw)
		return
	}

	defer func() {
		// 观看端建立 P2P / 中继后会主动断开信令,这里不能通知主机 close,否则会误杀刚建立的会话;
		// 未建立成功的会话由主机侧超时回收。
		s.mu.Lock()
		if cur, ok := s.sessions[sid]; ok && cur == sess {
			// Keep session entry briefly (10s) ONLY if relay is still active; otherwise clean up immediately.
			sess.relayMu.Lock()
			inRelay := sess.hostRelay != nil || sess.viewRelay != nil
			sess.relayMu.Unlock()
			if !inRelay {
				delete(s.sessions, sid)
			}
		}
		s.mu.Unlock()
	}()

	if err := host.sendJSON(r.Context(), signalMsg{
		Type:       "incoming",
		SessionID:  sid,
		RelayToken: tok,
		ViewerIP:   ip,
		ICEServers: s.iceServersFor(host),
	}); err != nil {
		raw, _ := json.Marshal(signalMsg{Type: "error", Error: "通知目标设备失败，目标可能刚刚离线"})
		_ = conn.Write(r.Context(), websocket.MessageText, raw)
		return
	}

	if err := sess.sendViewer(r.Context(), signalMsg{
		Type:       "session_ready",
		SessionID:  sid,
		RelayToken: tok,
		ICEServers: s.iceServersFor(nil), // 观看端此时尚未通过主机鉴权
	}); err != nil {
		return
	}

	vctx, vcancel := context.WithTimeout(r.Context(), viewerSessionTTL)
	defer vcancel()
	for {
		_, data, err := conn.Read(vctx)
		if err != nil {
			return
		}
		var msg signalMsg
		if json.Unmarshal(data, &msg) != nil {
			continue
		}
		if msg.Type == "ping" {
			_ = sess.sendViewer(r.Context(), signalMsg{Type: "pong"})
			continue
		}
		msg.SessionID = sid
		if err := host.sendJSON(r.Context(), msg); err != nil {
			return
		}
	}
}

func (s *relayServer) handleRelay(w http.ResponseWriter, r *http.Request) {
	if !s.checkAccessKey(r) {
		http.Error(w, "unauthorized relay key", http.StatusUnauthorized)
		return
	}
	sid := strings.TrimSpace(r.URL.Query().Get("sid"))
	role := strings.TrimSpace(r.URL.Query().Get("role"))
	tok := strings.TrimSpace(r.Header.Get("X-SR-Relay-Token"))
	if sid == "" || (role != "host" && role != "viewer") || tok == "" {
		http.Error(w, "invalid relay params", http.StatusBadRequest)
		return
	}

	s.mu.Lock()
	sess := s.sessions[sid]
	s.mu.Unlock()
	if sess == nil || len(tok) != len(sess.token) || subtle.ConstantTimeCompare([]byte(tok), []byte(sess.token)) != 1 {
		http.Error(w, "invalid relay token", http.StatusForbidden)
		return
	}

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	conn.SetReadLimit(2 * 1024 * 1024)

	var peer *websocket.Conn
	var leader bool
	sess.relayMu.Lock()
	if role == "host" {
		if sess.hostRelay != nil {
			sess.relayMu.Unlock()
			_ = conn.Close(websocket.StatusPolicyViolation, "duplicate host relay")
			return
		}
		sess.hostRelay = conn
		if sess.viewRelay != nil {
			peer = sess.viewRelay
			leader = true
			close(sess.relayReady)
		}
	} else {
		if sess.viewRelay != nil {
			sess.relayMu.Unlock()
			_ = conn.Close(websocket.StatusPolicyViolation, "duplicate viewer relay")
			return
		}
		sess.viewRelay = conn
		if sess.hostRelay != nil {
			peer = sess.hostRelay
			leader = true
			close(sess.relayReady)
		}
	}
	sess.relayMu.Unlock()

	if !leader {
		select {
		case <-sess.relayReady:
			sess.relayMu.Lock()
			if role == "host" {
				peer = sess.viewRelay
			} else {
				peer = sess.hostRelay
			}
			sess.relayMu.Unlock()
		case <-time.After(15 * time.Second):
			_ = conn.Close(websocket.StatusGoingAway, "relay pair timeout")
			s.cleanupSession(sid)
			return
		case <-r.Context().Done():
			_ = conn.Close(websocket.StatusNormalClosure, "")
			s.cleanupSession(sid)
			return
		}
	}

	if peer == nil {
		_ = conn.Close(websocket.StatusInternalError, "missing peer")
		s.cleanupSession(sid)
		return
	}

	defer func() {
		_ = conn.Close(websocket.StatusNormalClosure, "")
		_ = peer.Close(websocket.StatusNormalClosure, "")
		s.cleanupSession(sid)
	}()

	for {
		rctx, rcancel := context.WithTimeout(r.Context(), relayIdleTimeout)
		mt, data, err := conn.Read(rctx)
		rcancel()
		if err != nil {
			return
		}
		wctx, wcancel := context.WithTimeout(r.Context(), 15*time.Second)
		werr := peer.Write(wctx, mt, data)
		wcancel()
		if werr != nil {
			return
		}
	}
}

func (s *relayServer) cleanupSession(sid string) {
	s.mu.Lock()
	delete(s.sessions, sid)
	s.mu.Unlock()
}

func parseSTUNServers(stunCSV string) []iceServerSpec {
	var out []iceServerSpec
	var stunURLs []string
	for _, part := range strings.Split(stunCSV, ",") {
		p := strings.TrimSpace(part)
		if p != "" {
			stunURLs = append(stunURLs, p)
		}
	}
	if len(stunURLs) > 0 {
		out = append(out, iceServerSpec{URLs: stunURLs})
	}
	return out
}

func parseTURNServers(turnURL, turnUser, turnPass string) []iceServerSpec {
	if strings.TrimSpace(turnURL) == "" {
		return nil
	}
	return []iceServerSpec{{
		URLs:       []string{strings.TrimSpace(turnURL)},
		Username:   strings.TrimSpace(turnUser),
		Credential: strings.TrimSpace(turnPass),
	}}
}

func envOr(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

func main() {
	listen := flag.String("listen", envOr("RELAY_LISTEN", ":8090"), "HTTP/WebSocket listen address (e.g. :8090)")
	accessKey := flag.String("key", envOr("RELAY_KEY", ""), "Optional shared access key required via X-CR-Relay-Key header")
	stunCSV := flag.String("stun", envOr("RELAY_STUN", "stun:stun.miwifi.com:3478,stun:stun.chat.bilibili.com:3478"), "Comma-separated STUN URLs pushed to clients")
	turnURL := flag.String("turn", envOr("RELAY_TURN", ""), "Optional TURN URL (e.g. turn:relay.example.com:3478)")
	turnUser := flag.String("turn-user", envOr("RELAY_TURN_USER", ""), "Optional TURN username")
	turnPass := flag.String("turn-pass", envOr("RELAY_TURN_PASS", ""), "Optional TURN credential")
	maxSess := flag.Int("max-sessions", 128, "Maximum concurrent relay sessions")
	maxPerIP := flag.Int("max-per-ip", defaultMaxPerIP, "Maximum concurrent hosts per client IP (sessions: half of this)")
	statePath := flag.String("state", envOr("RELAY_STATE", "relay-host-bindings.json"), "File persisting device code -> device key bindings")
	proxies := flag.String("trusted-proxies", envOr("RELAY_TRUSTED_PROXIES", ""), "Comma-separated reverse proxy IPs/CIDRs whose X-Forwarded-For is trusted (default: loopback)")
	publicHost := flag.String("public-host", envOr("RELAY_PUBLIC_HOST", ""), "Comma-separated host[:port] clients use to reach this relay; host proofs for other addresses are rejected")
	requireSigned := flag.Bool("require-signed-hosts", envOr("RELAY_REQUIRE_SIGNED_HOSTS", "") == "1", "Reject legacy clients that cannot prove their device key right away; otherwise this happens once none was online for 14 days (RELAY_REQUIRE_SIGNED_HOSTS=0: never)")
	unbind := flag.String("unbind", "", "Remove the key binding of a device code and exit (stop the relay first)")
	flag.Parse()

	bindings, err := newBindingStore(*statePath, "")
	if err != nil {
		log.Fatalf("cloudrealm-relay: %v", err)
	}
	if *unbind != "" {
		found, err := bindings.unbind(normalizeCode(*unbind))
		if err != nil {
			log.Fatalf("unbind failed: %v", err)
		}
		log.Printf("unbind code=%s found=%v", normalizeCode(*unbind), found)
		return
	}
	bindings.requireSigned = *requireSigned
	bindings.allowUnsigned = os.Getenv("RELAY_REQUIRE_SIGNED_HOSTS") == "0"

	rs := newRelayServer(relayConfig{
		AccessKey:   strings.TrimSpace(*accessKey),
		ICEServers:  parseSTUNServers(*stunCSV),
		TURNServers: parseTURNServers(*turnURL, *turnUser, *turnPass),
		MaxSessions: *maxSess,
		MaxPerIP:    *maxPerIP,

		TrustedProxies: parseTrustedProxies(*proxies),
		PublicHosts:    parsePublicHosts(*publicHost),
		Bindings:       bindings,
	})
	if strings.TrimSpace(*publicHost) == "" {
		log.Printf("cloudrealm-relay: RELAY_PUBLIC_HOST not set, host proofs are not pinned to this server")
	}
	bgCtx, bgCancel := context.WithCancel(context.Background())
	defer bgCancel()
	bindingsSaved := bindings.run(bgCtx)
	go rs.runMaintenance(bgCtx)

	srv := &http.Server{
		Addr:              *listen,
		Handler:           rs.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	go func() {
		log.Printf("cloudrealm-relay listening on %s (authKey=%v, maxSessions=%d)", *listen, strings.TrimSpace(*accessKey) != "", *maxSess)
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("listen failed: %v", err)
		}
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	<-sigCh
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Shutdown(ctx)
	bgCancel()
	<-bindingsSaved
	log.Println("cloudrealm-relay stopped cleanly")
}
