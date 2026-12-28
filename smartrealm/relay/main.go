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

type relayConfig struct {
	AccessKey   string
	ICEServers  []iceServerSpec
	MaxSessions int
}

type registeredHost struct {
	code    string
	secret  string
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
	cfg      relayConfig
	mu       sync.Mutex
	hosts    map[string]*registeredHost
	sessions map[string]*activeSession
}

func newRelayServer(cfg relayConfig) *relayServer {
	if cfg.MaxSessions <= 0 {
		cfg.MaxSessions = 128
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

func clientIPFromReq(r *http.Request) string {
	if xf := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); xf != "" {
		parts := strings.Split(xf, ",")
		if len(parts) > 0 && strings.TrimSpace(parts[0]) != "" {
			return strings.TrimSpace(parts[0])
		}
	}
	if xr := strings.TrimSpace(r.Header.Get("X-Real-IP")); xr != "" {
		return xr
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil && host != "" {
		return host
	}
	return r.RemoteAddr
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
	mux.HandleFunc("/health", s.handleHealth)
	mux.HandleFunc("/ws", s.handleWS)
	mux.HandleFunc("/relay", s.handleRelay)
	// Also accept prefixed paths (e.g. /remote-signal/ws) if user mounts under a subpath or directly.
	mux.HandleFunc("/remote-signal/health", s.handleHealth)
	mux.HandleFunc("/remote-signal/ws", s.handleWS)
	mux.HandleFunc("/remote-signal/relay", s.handleRelay)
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

	s.mu.Lock()
	if existing, ok := s.hosts[code]; ok && existing.secret != secret {
		s.mu.Unlock()
		http.Error(w, "device code already registered by another host", http.StatusForbidden)
		return
	}
	s.mu.Unlock()

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	conn.SetReadLimit(512 * 1024)
	defer conn.Close(websocket.StatusNormalClosure, "")

	h := &registeredHost{
		code:   code,
		secret: secret,
		conn:   conn,
		closed: make(chan struct{}),
	}

	s.mu.Lock()
	if prev, ok := s.hosts[code]; ok {
		_ = prev.conn.Close(websocket.StatusNormalClosure, "replaced")
	}
	s.hosts[code] = h
	s.mu.Unlock()

	defer func() {
		close(h.closed)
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
		ICEServers: s.cfg.ICEServers,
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
	tooMany := len(s.sessions) >= s.cfg.MaxSessions
	s.mu.Unlock()

	if host == nil {
		raw, _ := json.Marshal(signalMsg{Type: "error", Error: "目标设备离线或未开启公网远程被控"})
		_ = conn.Write(r.Context(), websocket.MessageText, raw)
		return
	}
	if tooMany {
		raw, _ := json.Marshal(signalMsg{Type: "error", Error: "中转服务器并发会话已满，请稍后再试"})
		_ = conn.Write(r.Context(), websocket.MessageText, raw)
		return
	}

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
	s.sessions[sid] = sess
	s.mu.Unlock()

	defer func() {
		_ = host.sendJSON(context.Background(), signalMsg{Type: "close", SessionID: sid})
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
		ViewerIP:   clientIPFromReq(r),
		ICEServers: s.cfg.ICEServers,
	}); err != nil {
		raw, _ := json.Marshal(signalMsg{Type: "error", Error: "通知目标设备失败，目标可能刚刚离线"})
		_ = conn.Write(r.Context(), websocket.MessageText, raw)
		return
	}

	if err := sess.sendViewer(r.Context(), signalMsg{
		Type:       "session_ready",
		SessionID:  sid,
		RelayToken: tok,
		ICEServers: s.cfg.ICEServers,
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
		mt, data, err := conn.Read(r.Context())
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

func parseICEServers(stunCSV, turnURL, turnUser, turnPass string) []iceServerSpec {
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
	if strings.TrimSpace(turnURL) != "" {
		out = append(out, iceServerSpec{
			URLs:       []string{strings.TrimSpace(turnURL)},
			Username:   strings.TrimSpace(turnUser),
			Credential: strings.TrimSpace(turnPass),
		})
	}
	return out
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
	flag.Parse()

	rs := newRelayServer(relayConfig{
		AccessKey:   strings.TrimSpace(*accessKey),
		ICEServers:  parseICEServers(*stunCSV, *turnURL, *turnUser, *turnPass),
		MaxSessions: *maxSess,
	})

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
	log.Println("cloudrealm-relay stopped cleanly")
}
