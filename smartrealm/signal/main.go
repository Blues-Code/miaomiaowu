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
	"sync/atomic"
	"syscall"
	"time"

	"github.com/coder/websocket"
)

const (
	maxSignalMsgBytes  = 128 << 10 // 128 KiB (SDP + ICE)
	maxRelayMsgBytes   = 4 << 20   // 4 MiB per binary relay frame
	maxRegisteredHosts = 4096
	maxPendingSessions = 2048
	maxActiveRelays    = 256
	maxIPRateEntries   = 10000
	relayIdleTimeout   = 5 * time.Minute
	relayPairTimeout   = 20 * time.Second
	sessionTTL         = 2 * time.Minute
	webSessionMaxTTL   = 12 * time.Hour
	viewerReadTimeout  = 90 * time.Second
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
	Mode       string            `json:"mode,omitempty"`
	SessionID  string            `json:"sessionId,omitempty"`
	RelayToken string            `json:"relayToken,omitempty"`
	Code       string            `json:"code,omitempty"`
	Codec      string            `json:"codec,omitempty"`
	SDP        string            `json:"sdp,omitempty"`
	Candidate  string            `json:"candidate,omitempty"`
	ViewerIP   string            `json:"viewerIp,omitempty"`
	Error      string            `json:"error,omitempty"`
	Payload    json.RawMessage   `json:"payload,omitempty"`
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
	mode       string
	hostCode   string
	host       *hostEntry
	viewer     *viewerEntry
	relayToken string
	createdAt  time.Time
	lastActive atomic.Int64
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

type rateWindow struct {
	count int
	reset time.Time
}

type signalHub struct {
	stunServers    []string
	turnURL        string
	turnSecret     string
	trustedProxies []*net.IPNet

	mu           sync.Mutex
	hosts        map[string]*hostEntry
	sessions     map[string]*pendingSession
	relays       map[string]*relaySlot
	activeRelays int
	ipRates      map[string]*rateWindow
}

func parseTrustedProxies(raw string) []*net.IPNet {
	if strings.TrimSpace(raw) == "" {
		raw = "127.0.0.1/32,::1/128"
	}
	var out []*net.IPNet
	for _, tok := range strings.Split(raw, ",") {
		tok = strings.TrimSpace(tok)
		if tok == "" {
			continue
		}
		if !strings.Contains(tok, "/") {
			if ip := net.ParseIP(tok); ip != nil {
				if ip.To4() != nil {
					tok += "/32"
				} else {
					tok += "/128"
				}
			}
		}
		if _, cidr, err := net.ParseCIDR(tok); err == nil {
			out = append(out, cidr)
		}
	}
	return out
}

func newSignalHub(stun []string, turnURL, turnSecret string) *signalHub {
	if len(stun) == 0 {
		stun = append([]string(nil), defaultSTUNServers...)
	}
	return &signalHub{
		stunServers:    stun,
		turnURL:        strings.TrimSpace(turnURL),
		turnSecret:     strings.TrimSpace(turnSecret),
		trustedProxies: parseTrustedProxies(os.Getenv("SR_TRUSTED_PROXIES")),
		hosts:          map[string]*hostEntry{},
		sessions:       map[string]*pendingSession{},
		relays:         map[string]*relaySlot{},
		ipRates:        map[string]*rateWindow{},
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

func (h *signalHub) isTrustedProxy(remoteHost string) bool {
	ip := net.ParseIP(strings.TrimSpace(remoteHost))
	if ip == nil {
		return false
	}
	for _, cidr := range h.trustedProxies {
		if cidr.Contains(ip) {
			return true
		}
	}
	return false
}

// clientIP only trusts X-Real-IP / X-Forwarded-For when RemoteAddr is a configured
// trusted local reverse proxy (Caddy on loopback by default), preventing IP spoofing.
func (h *signalHub) clientIP(r *http.Request) string {
	peerHost := r.RemoteAddr
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil && host != "" {
		peerHost = host
	}
	if !h.isTrustedProxy(peerHost) {
		return peerHost
	}
	if x := strings.TrimSpace(r.Header.Get("X-Real-IP")); x != "" {
		if ip := net.ParseIP(x); ip != nil {
			return ip.String()
		}
	}
	if xff := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); xff != "" {
		parts := strings.Split(xff, ",")
		// Walk right-to-left to pick the rightmost untrusted client hop
		for i := len(parts) - 1; i >= 0; i-- {
			cand := strings.TrimSpace(parts[i])
			if ip := net.ParseIP(cand); ip != nil && !h.isTrustedProxy(ip.String()) {
				return ip.String()
			}
		}
	}
	return peerHost
}

func (h *signalHub) allowRate(ip string, limit int, window time.Duration) bool {
	now := time.Now()
	h.mu.Lock()
	defer h.mu.Unlock()
	rw := h.ipRates[ip]
	if rw == nil || now.After(rw.reset) {
		if len(h.ipRates) >= maxIPRateEntries {
			// Sweep expired entries first; if still full, evict a small batch
			for k, v := range h.ipRates {
				if now.After(v.reset) {
					delete(h.ipRates, k)
				}
			}
			if len(h.ipRates) >= maxIPRateEntries {
				dropped := 0
				for k := range h.ipRates {
					delete(h.ipRates, k)
					dropped++
					if dropped >= 512 {
						break
					}
				}
			}
		}
		h.ipRates[ip] = &rateWindow{count: 1, reset: now.Add(window)}
		return true
	}
	rw.count++
	return rw.count <= limit
}

func (h *signalHub) buildICEServers(tag string) []iceServerConfig {
	out := []iceServerConfig{{URLs: append([]string(nil), h.stunServers...)}}
	if h.turnURL != "" && h.turnSecret != "" {
		expiry := time.Now().Add(2 * time.Hour).Unix()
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
		tk := time.NewTicker(20 * time.Second)
		defer tk.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tk.C:
				now := time.Now()
				var staleViewers []*viewerEntry
				h.mu.Lock()
				for sid, s := range h.sessions {
					expired := false
					if s.mode == "web" {
						last := time.Unix(0, s.lastActive.Load())
						if now.Sub(last) > viewerReadTimeout+30*time.Second || now.Sub(s.createdAt) > webSessionMaxTTL {
							expired = true
						}
					} else if now.Sub(s.createdAt) > sessionTTL {
						expired = true
					}
					if expired {
						delete(h.sessions, sid)
						if s.viewer != nil {
							staleViewers = append(staleViewers, s.viewer)
						}
					}
				}
				for sid, rs := range h.relays {
					rs.mu.Lock()
					stale := !rs.paired && now.Sub(rs.createdAt) > relayPairTimeout+10*time.Second
					if stale {
						rs.closed = true
					}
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
				for _, v := range staleViewers {
					v.close()
				}
			}
		}
	}()
}

func (h *signalHub) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", h.handleHealth)
	mux.HandleFunc("/ws", h.handleWS)
	mux.HandleFunc("/relay", h.handleRelay)
	return mux
}

func (h *signalHub) handleHealth(w http.ResponseWriter, r *http.Request) {
	h.mu.Lock()
	hc := len(h.hosts)
	sc := len(h.sessions)
	rc := h.activeRelays
	pendingRelays := len(h.relays)
	h.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"ok":            true,
		"hosts":         hc,
		"sessions":      sc,
		"relays":        rc,
		"pendingRelays": pendingRelays,
		"stun":          h.stunServers,
	})
}

func (h *signalHub) handleWS(w http.ResponseWriter, r *http.Request) {
	ip := h.clientIP(r)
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

func readSecretFromRequest(r *http.Request, headerName, queryName string) string {
	if v := strings.TrimSpace(r.Header.Get(headerName)); v != "" {
		return v
	}
	if auth := strings.TrimSpace(r.Header.Get("Authorization")); strings.HasPrefix(auth, "Bearer ") {
		if v := strings.TrimSpace(strings.TrimPrefix(auth, "Bearer ")); v != "" {
			return v
		}
	}
	// Legacy query fallback for v2.0.0 clients during rolling upgrade
	return strings.TrimSpace(r.URL.Query().Get(queryName))
}

func (h *signalHub) handleHostWS(w http.ResponseWriter, r *http.Request, ip string) {
	code := normalizeCode(r.URL.Query().Get("code"))
	secret := readSecretFromRequest(r, "X-SR-Secret", "secret")
	if code == "" || len(secret) < 12 {
		http.Error(w, "invalid code or secret", http.StatusBadRequest)
		return
	}

	h.mu.Lock()
	if existing, ok := h.hosts[code]; ok {
		if subtle.ConstantTimeCompare([]byte(existing.secret), []byte(secret)) != 1 {
			h.mu.Unlock()
			http.Error(w, "device code conflict", http.StatusConflict)
			return
		}
	} else if len(h.hosts) >= maxRegisteredHosts {
		h.mu.Unlock()
		http.Error(w, "host capacity reached", http.StatusServiceUnavailable)
		return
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

	// Re-verify secret under lock after Accept to close TOCTOU overwrite race
	h.mu.Lock()
	if prev, ok := h.hosts[code]; ok {
		if subtle.ConstantTimeCompare([]byte(prev.secret), []byte(secret)) != 1 {
			h.mu.Unlock()
			_ = conn.Close(websocket.StatusPolicyViolation, "device code conflict")
			return
		}
		prev.close()
	} else if len(h.hosts) >= maxRegisteredHosts {
		h.mu.Unlock()
		_ = conn.Close(websocket.StatusTryAgainLater, "host capacity reached")
		return
	}
	h.hosts[code] = entry
	h.mu.Unlock()
	log.Printf("signal: host registered code=%s ip=%s", code, ip)

	defer func() {
		entry.close()
		var droppedViewers []*viewerEntry
		h.mu.Lock()
		if h.hosts[code] == entry {
			delete(h.hosts, code)
		}
		for sid, s := range h.sessions {
			if s.host == entry {
				delete(h.sessions, sid)
				if s.viewer != nil {
					droppedViewers = append(droppedViewers, s.viewer)
				}
			}
		}
		h.mu.Unlock()
		for _, v := range droppedViewers {
			cls, _ := json.Marshal(signalMsg{Type: "close", SessionID: v.sessionID, Error: "目标电脑已断开远程服务"})
			v.send(cls)
			go func(ve *viewerEntry) {
				time.Sleep(120 * time.Millisecond)
				ve.close()
			}(v)
		}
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
		if m.Type == "refresh_ice" {
			cfgMsg, _ := json.Marshal(signalMsg{
				Type:       "ice_config",
				Code:       code,
				ICEServers: h.buildICEServers(code),
			})
			entry.send(cfgMsg)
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
		case "answer", "ice", "relay_ready", "error", "close",
			"web_auth_ok", "web_auth_err", "hello", "renegotiate", "ice_config":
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
	mode := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("mode")))
	if mode != "web" {
		mode = ""
	}

	h.mu.Lock()
	if len(h.sessions) >= maxPendingSessions {
		h.mu.Unlock()
		http.Error(w, "signaling busy", http.StatusServiceUnavailable)
		return
	}
	host := h.hosts[target]
	h.mu.Unlock()

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	conn.SetReadLimit(maxSignalMsgBytes)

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
		mode:       mode,
		hostCode:   target,
		host:       host,
		viewer:     viewer,
		relayToken: relayTok,
		createdAt:  time.Now(),
	}
	sess.lastActive.Store(time.Now().UnixNano())

	h.mu.Lock()
	h.sessions[sid] = sess
	h.mu.Unlock()

	defer func() {
		viewer.close()
		h.mu.Lock()
		delete(h.sessions, sid)
		_, hasRelay := h.relays[sid]
		h.mu.Unlock()
		if mode == "web" && !hasRelay && host != nil {
			cls, _ := json.Marshal(signalMsg{Type: "close", SessionID: sid})
			host.send(cls)
		}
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
	incMsg, _ := json.Marshal(signalMsg{
		Type:       "incoming",
		Mode:       mode,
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
	readyMsg, _ := json.Marshal(signalMsg{
		Type:       "session_ready",
		SessionID:  sid,
		RelayToken: relayTok,
		ICEServers: iceCfg,
	})
	viewer.send(readyMsg)

	for {
		rctx, rcancel := context.WithTimeout(r.Context(), viewerReadTimeout)
		_, data, err := conn.Read(rctx)
		rcancel()
		if err != nil {
			return
		}
		sess.lastActive.Store(time.Now().UnixNano())
		var m signalMsg
		if json.Unmarshal(data, &m) != nil {
			continue
		}
		m.SessionID = sid
		switch m.Type {
		case "ping":
			pong, _ := json.Marshal(signalMsg{Type: "pong", SessionID: sid})
			viewer.send(pong)
		case "relay_fallback":
			// Lazily allocate a relay slot ONLY when viewer actually falls back from P2P,
			// preventing P2P handshakes from exhausting relay capacity.
			h.mu.Lock()
			if h.activeRelays >= maxActiveRelays {
				h.mu.Unlock()
				errMsg, _ := json.Marshal(signalMsg{Type: "error", SessionID: sid, Error: "国内中继通道当前繁忙，请稍后重试"})
				viewer.send(errMsg)
				continue
			}
			if _, exists := h.relays[sid]; !exists {
				h.relays[sid] = &relaySlot{
					sid:       sid,
					token:     relayTok,
					createdAt: time.Now(),
					ready:     make(chan struct{}),
					done:      make(chan struct{}),
				}
			}
			h.mu.Unlock()
			fwd, _ := json.Marshal(m)
			host.send(fwd)
			rdy, _ := json.Marshal(signalMsg{Type: "relay_ready", SessionID: sid})
			viewer.send(rdy)
		case "web_auth", "offer", "ice", "close":
			fwd, _ := json.Marshal(m)
			host.send(fwd)
		}
	}
}

func (h *signalHub) handleRelay(w http.ResponseWriter, r *http.Request) {
	ip := h.clientIP(r)
	if !h.allowRate(ip, 60, time.Minute) {
		http.Error(w, "rate limited", http.StatusTooManyRequests)
		return
	}
	sid := strings.TrimSpace(r.URL.Query().Get("sid"))
	role := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("role")))
	tok := readSecretFromRequest(r, "X-SR-Relay-Token", "tok")
	if sid == "" || tok == "" || (role != "host" && role != "viewer") {
		http.Error(w, "invalid relay params", http.StatusBadRequest)
		return
	}

	h.mu.Lock()
	if h.activeRelays >= maxActiveRelays {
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
		<-slot.done
		return
	}

	h.mu.Lock()
	h.activeRelays++
	h.mu.Unlock()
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
		if h.activeRelays > 0 {
			h.activeRelays--
		}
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
