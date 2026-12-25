package main

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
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

const (
	maxSignalMsgBytes = 128 << 10 // 128 KiB (SDP + ICE)
	maxRelayMsgBytes  = 4 << 20   // 4 MiB per binary relay frame
	maxActiveRelays   = 256
	relayIdleTimeout  = 5 * time.Minute
	relayPairTimeout  = 20 * time.Second
	sessionTTL        = 2 * time.Minute
)

var defaultSTUNServers = []string{
	"stun:stun.miwifi.com:3478",
	"stun:stun.chat.bilibili.com:3478",
	"stun:stun.hitv.com:3478",
	"stun:stun.cloudflare.com:3478",
}

type iceServerConfig struct {
	URLs       []string `json:"urls"`
	Username   string   `json:"username,omitempty"`
	Credential string   `json:"credential,omitempty"`
}

type signalMsg struct {
	Type       string            `json:"type"`
	SessionID  string            `json:"sessionId,omitempty"`
	RelayToken string            `json:"relayToken,omitempty"`
	Code       string            `json:"code,omitempty"`
	SDP        string            `json:"sdp,omitempty"`
	Candidate  string            `json:"candidate,omitempty"`
	ViewerIP   string            `json:"viewerIp,omitempty"`
	Error      string            `json:"error,omitempty"`
	ICEServers []iceServerConfig `json:"iceServers,omitempty"`
}

type hostEntry struct {
	code   string
	secret string
	conn   *websocket.Conn
	sendCh chan []byte
	closed chan struct{}
	once   sync.Once
}

func (h *hostEntry) send(data []byte) bool {
	select {
	case <-h.closed:
		return false
	case h.sendCh <- data:
		return true
	default:
		return false
	}
}

func (h *hostEntry) close() {
	h.once.Do(func() {
		close(h.closed)
		_ = h.conn.Close(websocket.StatusNormalClosure, "closed")
	})
}

type viewerEntry struct {
	sessionID string
	conn      *websocket.Conn
	sendCh    chan []byte
	closed    chan struct{}
	once      sync.Once
}

func (v *viewerEntry) send(data []byte) bool {
	select {
	case <-v.closed:
		return false
	case v.sendCh <- data:
		return true
	default:
		return false
	}
}

func (v *viewerEntry) close() {
	v.once.Do(func() {
		close(v.closed)
		_ = v.conn.Close(websocket.StatusNormalClosure, "closed")
	})
}

type pendingSession struct {
	id         string
	hostCode   string
	host       *hostEntry
	viewer     *viewerEntry
	relayToken string
	createdAt  time.Time
}

type relaySlot struct {
	sid       string
	token     string
	createdAt time.Time
	mu        sync.Mutex
	host      *websocket.Conn
	viewer    *websocket.Conn
	ready     chan struct{}
	done      chan struct{}
	paired    bool
	closed    bool
}

type signalHub struct {
	stunServers []string
	turnURL     string
	turnSecret  string

	mu       sync.Mutex
	hosts    map[string]*hostEntry
	sessions map[string]*pendingSession
	relays   map[string]*relaySlot
	ipRates  map[string]*rateWindow
}

type rateWindow struct {
	count int
	reset time.Time
}

func newSignalHub(stun []string, turnURL, turnSecret string) *signalHub {
	if len(stun) == 0 {
		stun = append([]string(nil), defaultSTUNServers...)
	}
	return &signalHub{
		stunServers: stun,
		turnURL:     strings.TrimSpace(turnURL),
		turnSecret:  strings.TrimSpace(turnSecret),
		hosts:       map[string]*hostEntry{},
		sessions:    map[string]*pendingSession{},
		relays:      map[string]*relaySlot{},
		ipRates:     map[string]*rateWindow{},
	}
}

func normalizeCode(raw string) string {
	s := strings.ToUpper(strings.TrimSpace(raw))
	s = strings.ReplaceAll(s, " ", "")
	s = strings.ReplaceAll(s, "-", "")
	if len(s) < 6 || len(s) > 32 {
		return ""
	}
	for _, r := range s {
		if !((r >= '0' && r <= '9') || (r >= 'A' && r <= 'Z')) {
			return ""
		}
	}
	return s
}

func randomHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func clientIP(r *http.Request) string {
	if x := strings.TrimSpace(r.Header.Get("X-Real-IP")); x != "" {
		return x
	}
	if x := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); x != "" {
		if i := strings.IndexByte(x, ','); i > 0 {
			return strings.TrimSpace(x[:i])
		}
		return x
	}
	if h, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		return h
	}
	return r.RemoteAddr
}

func (h *signalHub) allowRate(ip string, limit int, window time.Duration) bool {
	now := time.Now()
	h.mu.Lock()
	defer h.mu.Unlock()
	rw := h.ipRates[ip]
	if rw == nil || now.After(rw.reset) {
		h.ipRates[ip] = &rateWindow{count: 1, reset: now.Add(window)}
		return true
	}
	rw.count++
	return rw.count <= limit
}

func (h *signalHub) buildICEServers(tag string) []iceServerConfig {
	out := []iceServerConfig{{URLs: append([]string(nil), h.stunServers...)}}
	if h.turnURL != "" && h.turnSecret != "" {
		expiry := time.Now().Add(10 * time.Minute).Unix()
		user := fmt.Sprintf("%d:%s", expiry, tag)
		mac := hmac.New(sha1.New, []byte(h.turnSecret))
		_, _ = mac.Write([]byte(user))
		cred := base64.StdEncoding.EncodeToString(mac.Sum(nil))
		out = append(out, iceServerConfig{
			URLs:       strings.Split(h.turnURL, ","),
			Username:   user,
			Credential: cred,
		})
	}
	return out
}

func (h *signalHub) startJanitor(ctx context.Context) {
	go func() {
		tk := time.NewTicker(30 * time.Second)
		defer tk.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tk.C:
				now := time.Now()
				h.mu.Lock()
				for sid, s := range h.sessions {
					if now.Sub(s.createdAt) > sessionTTL {
						delete(h.sessions, sid)
					}
				}
				for sid, rs := range h.relays {
					rs.mu.Lock()
					stale := !rs.paired && now.Sub(rs.createdAt) > sessionTTL
					rs.mu.Unlock()
					if stale {
						delete(h.relays, sid)
					}
				}
				for ip, rw := range h.ipRates {
					if now.After(rw.reset) {
						delete(h.ipRates, ip)
					}
				}
				h.mu.Unlock()
			}
		}
	}()
}

func (h *signalHub) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", h.handleHealth)
	mux.HandleFunc("/ice", h.handleICE)
	mux.HandleFunc("/ws", h.handleWS)
	mux.HandleFunc("/relay", h.handleRelay)
	return mux
}

func (h *signalHub) handleHealth(w http.ResponseWriter, r *http.Request) {
	h.mu.Lock()
	hc := len(h.hosts)
	sc := len(h.sessions)
	rc := len(h.relays)
	h.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"ok":       true,
		"hosts":    hc,
		"sessions": sc,
		"relays":   rc,
		"stun":     h.stunServers,
	})
}

func (h *signalHub) handleICE(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"ok":         true,
		"iceServers": h.buildICEServers("sr"),
	})
}

func (h *signalHub) handleWS(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r)
	if !h.allowRate(ip, 60, time.Minute) {
		http.Error(w, "rate limited", http.StatusTooManyRequests)
		return
	}
	role := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("role")))
	switch role {
	case "host":
		h.handleHostWS(w, r, ip)
	case "viewer":
		h.handleViewerWS(w, r, ip)
	default:
		http.Error(w, "invalid role", http.StatusBadRequest)
	}
}

func (h *signalHub) handleHostWS(w http.ResponseWriter, r *http.Request, ip string) {
	code := normalizeCode(r.URL.Query().Get("code"))
	secret := strings.TrimSpace(r.URL.Query().Get("secret"))
	if code == "" || len(secret) < 12 {
		http.Error(w, "invalid code or secret", http.StatusBadRequest)
		return
	}

	// Prevent an unrelated client from hijacking an already online host code with a different secret
	h.mu.Lock()
	if existing, ok := h.hosts[code]; ok {
		if subtle.ConstantTimeCompare([]byte(existing.secret), []byte(secret)) != 1 {
			h.mu.Unlock()
			http.Error(w, "device code conflict", http.StatusConflict)
			return
		}
	}
	h.mu.Unlock()

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	conn.SetReadLimit(maxSignalMsgBytes)

	entry := &hostEntry{
		code:   code,
		secret: secret,
		conn:   conn,
		sendCh: make(chan []byte, 64),
		closed: make(chan struct{}),
	}

	h.mu.Lock()
	if prev, ok := h.hosts[code]; ok {
		prev.close()
	}
	h.hosts[code] = entry
	h.mu.Unlock()
	log.Printf("signal: host registered code=%s ip=%s", code, ip)

	defer func() {
		entry.close()
		h.mu.Lock()
		if h.hosts[code] == entry {
			delete(h.hosts, code)
		}
		h.mu.Unlock()
		log.Printf("signal: host disconnected code=%s", code)
	}()

	// Writer + keepalive ping goroutine
	go func() {
		pingTk := time.NewTicker(25 * time.Second)
		defer pingTk.Stop()
		for {
			select {
			case <-entry.closed:
				return
			case msg := <-entry.sendCh:
				wctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
				err := conn.Write(wctx, websocket.MessageText, msg)
				cancel()
				if err != nil {
					entry.close()
					return
				}
			case <-pingTk.C:
				pctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
				err := conn.Ping(pctx)
				cancel()
				if err != nil {
					entry.close()
					return
				}
			}
		}
	}()

	// Send registered ack
	ack, _ := json.Marshal(signalMsg{
		Type:       "registered",
		Code:       code,
		ICEServers: h.buildICEServers(code),
	})
	entry.send(ack)

	for {
		_, data, err := conn.Read(r.Context())
		if err != nil {
			return
		}
		var m signalMsg
		if json.Unmarshal(data, &m) != nil {
			continue
		}
		if m.Type == "ping" {
			pong, _ := json.Marshal(signalMsg{Type: "pong"})
			entry.send(pong)
			continue
		}
		if m.SessionID == "" {
			continue
		}
		h.mu.Lock()
		sess := h.sessions[m.SessionID]
		h.mu.Unlock()
		if sess == nil || sess.host != entry || sess.viewer == nil {
			continue
		}
		switch m.Type {
		case "answer", "ice", "relay_ready", "error", "close":
			fwd, _ := json.Marshal(m)
			sess.viewer.send(fwd)
		}
	}
}

func (h *signalHub) handleViewerWS(w http.ResponseWriter, r *http.Request, ip string) {
	target := normalizeCode(r.URL.Query().Get("target"))
	if target == "" {
		http.Error(w, "invalid target code", http.StatusBadRequest)
		return
	}

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	conn.SetReadLimit(maxSignalMsgBytes)

	h.mu.Lock()
	host := h.hosts[target]
	h.mu.Unlock()
	if host == nil {
		errMsg, _ := json.Marshal(signalMsg{
			Type:  "error",
			Error: "目标设备未开启公网远程被控或当前离线，请确认对方已开启「允许被远程控制」",
		})
		wctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		_ = conn.Write(wctx, websocket.MessageText, errMsg)
		cancel()
		_ = conn.Close(websocket.StatusNormalClosure, "host offline")
		return
	}

	sid := randomHex(12)
	relayTok := randomHex(18)
	viewer := &viewerEntry{
		sessionID: sid,
		conn:      conn,
		sendCh:    make(chan []byte, 64),
		closed:    make(chan struct{}),
	}
	sess := &pendingSession{
		id:         sid,
		hostCode:   target,
		host:       host,
		viewer:     viewer,
		relayToken: relayTok,
		createdAt:  time.Now(),
	}
	rs := &relaySlot{
		sid:       sid,
		token:     relayTok,
		createdAt: time.Now(),
		ready:     make(chan struct{}),
		done:      make(chan struct{}),
	}

	h.mu.Lock()
	h.sessions[sid] = sess
	h.relays[sid] = rs
	h.mu.Unlock()

	defer func() {
		viewer.close()
		h.mu.Lock()
		delete(h.sessions, sid)
		h.mu.Unlock()
	}()

	go func() {
		for {
			select {
			case <-viewer.closed:
				return
			case msg := <-viewer.sendCh:
				wctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
				err := conn.Write(wctx, websocket.MessageText, msg)
				cancel()
				if err != nil {
					viewer.close()
					return
				}
			}
		}
	}()

	iceCfg := h.buildICEServers(sid)
	// Notify host of incoming session
	incMsg, _ := json.Marshal(signalMsg{
		Type:       "incoming",
		SessionID:  sid,
		RelayToken: relayTok,
		ViewerIP:   ip,
		ICEServers: iceCfg,
	})
	if !host.send(incMsg) {
		errMsg, _ := json.Marshal(signalMsg{Type: "error", Error: "目标设备信令通道繁忙，请重试"})
		viewer.send(errMsg)
		time.Sleep(150 * time.Millisecond)
		return
	}
	// Notify viewer that session is ready to send SDP offer
	readyMsg, _ := json.Marshal(signalMsg{
		Type:       "session_ready",
		SessionID:  sid,
		RelayToken: relayTok,
		ICEServers: iceCfg,
	})
	viewer.send(readyMsg)

	for {
		_, data, err := conn.Read(r.Context())
		if err != nil {
			return
		}
		var m signalMsg
		if json.Unmarshal(data, &m) != nil {
			continue
		}
		m.SessionID = sid
		switch m.Type {
		case "offer", "ice", "relay_fallback", "close":
			fwd, _ := json.Marshal(m)
			host.send(fwd)
		}
	}
}

func (h *signalHub) handleRelay(w http.ResponseWriter, r *http.Request) {
	sid := strings.TrimSpace(r.URL.Query().Get("sid"))
	role := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("role")))
	tok := strings.TrimSpace(r.URL.Query().Get("tok"))
	if sid == "" || tok == "" || (role != "host" && role != "viewer") {
		http.Error(w, "invalid relay params", http.StatusBadRequest)
		return
	}

	h.mu.Lock()
	if len(h.relays) > maxActiveRelays {
		h.mu.Unlock()
		http.Error(w, "relay capacity reached", http.StatusServiceUnavailable)
		return
	}
	slot := h.relays[sid]
	h.mu.Unlock()

	if slot == nil || subtle.ConstantTimeCompare([]byte(slot.token), []byte(tok)) != 1 {
		http.Error(w, "unauthorized relay session", http.StatusForbidden)
		return
	}

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	conn.SetReadLimit(maxRelayMsgBytes)

	var isSecond bool
	slot.mu.Lock()
	if slot.closed {
		slot.mu.Unlock()
		_ = conn.Close(websocket.StatusPolicyViolation, "closed")
		return
	}
	if role == "host" {
		if slot.host != nil {
			slot.mu.Unlock()
			_ = conn.Close(websocket.StatusPolicyViolation, "duplicate host")
			return
		}
		slot.host = conn
	} else {
		if slot.viewer != nil {
			slot.mu.Unlock()
			_ = conn.Close(websocket.StatusPolicyViolation, "duplicate viewer")
			return
		}
		slot.viewer = conn
	}
	if slot.host != nil && slot.viewer != nil && !slot.paired {
		slot.paired = true
		isSecond = true
		close(slot.ready)
	}
	slot.mu.Unlock()

	if !isSecond {
		select {
		case <-slot.ready:
		case <-time.After(relayPairTimeout):
			slot.mu.Lock()
			slot.closed = true
			slot.mu.Unlock()
			_ = conn.Close(websocket.StatusNormalClosure, "pair timeout")
			h.mu.Lock()
			delete(h.relays, sid)
			h.mu.Unlock()
			return
		case <-r.Context().Done():
			slot.mu.Lock()
			slot.closed = true
			slot.mu.Unlock()
			h.mu.Lock()
			delete(h.relays, sid)
			h.mu.Unlock()
			return
		}
		// Wait until the pump goroutine finishes so the HTTP handler keeps the hijacked conn alive cleanly
		<-slot.done
		return
	}

	// Second peer joined: pump binary frames bidirectionally between host & viewer
	log.Printf("signal: relay paired sid=%s", sid)
	defer func() {
		slot.mu.Lock()
		slot.closed = true
		hc, vc := slot.host, slot.viewer
		slot.mu.Unlock()
		if hc != nil {
			_ = hc.Close(websocket.StatusNormalClosure, "relay ended")
		}
		if vc != nil {
			_ = vc.Close(websocket.StatusNormalClosure, "relay ended")
		}
		close(slot.done)
		h.mu.Lock()
		delete(h.relays, sid)
		h.mu.Unlock()
		log.Printf("signal: relay ended sid=%s", sid)
	}()

	pumpCtx, cancel := context.WithCancel(context.Background())
	defer cancel()

	pump := func(src, dst *websocket.Conn) {
		defer cancel()
		for {
			rctx, rcancel := context.WithTimeout(pumpCtx, relayIdleTimeout)
			mt, data, err := src.Read(rctx)
			rcancel()
			if err != nil {
				return
			}
			wctx, wcancel := context.WithTimeout(pumpCtx, 15*time.Second)
			werr := dst.Write(wctx, mt, data)
			wcancel()
			if werr != nil {
				return
			}
		}
	}

	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); pump(slot.host, slot.viewer) }()
	go func() { defer wg.Done(); pump(slot.viewer, slot.host) }()
	wg.Wait()
}

func main() {
	listenAddr := flag.String("listen", "127.0.0.1:18985", "HTTP listen address")
	flag.Parse()

	if v := strings.TrimSpace(os.Getenv("SR_SIGNAL_LISTEN")); v != "" {
		*listenAddr = v
	}
	var stunList []string
	if v := strings.TrimSpace(os.Getenv("SR_STUN_SERVERS")); v != "" {
		for _, s := range strings.Split(v, ",") {
			if s = strings.TrimSpace(s); s != "" {
				stunList = append(stunList, s)
			}
		}
	}
	hub := newSignalHub(stunList, os.Getenv("SR_TURN_URL"), os.Getenv("SR_TURN_SECRET"))

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	hub.startJanitor(ctx)

	srv := &http.Server{
		Addr:              *listenAddr,
		Handler:           hub.routes(),
		ReadHeaderTimeout: 10 * time.Second,
	}
	go func() {
		<-ctx.Done()
		shCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = srv.Shutdown(shCtx)
	}()

	log.Printf("sr-signal listening on %s (stun=%d)", *listenAddr, len(hub.stunServers))
	if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatalf("sr-signal fatal: %v", err)
	}
}
