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
	"strconv"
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
	relayIdleTimeout   = 5 * time.Minute
	relayPairTimeout   = 20 * time.Second
	sessionTTL         = 2 * time.Minute
	webSessionMaxTTL   = 12 * time.Hour
	viewerReadTimeout  = 90 * time.Second

	defaultMaxPerIP      = 64 // 单 IP 同时在线主机数上限;会话取 1/2,中继取 1/4
	defaultBindingsPath  = "/var/lib/sr-signal/host-bindings.json"
	bindingTouchInterval = 10 * time.Minute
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
	turnOK bool // 设备密钥已验证,可下发 TURN 凭据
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
	release   func() // 归还创建者的单 IP 中继名额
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
	stunServers    []string
	turnURL        string
	turnSecret     string
	trustedProxies []*net.IPNet
	bindings       *bindingStore
	publicHosts    map[string]bool
	maxPerIP       int

	rates      ipRateLimiter
	hostSlots  ipConcurrency
	sessSlots  ipConcurrency
	relaySlots ipConcurrency

	mu           sync.Mutex
	hosts        map[string]*hostEntry
	sessions     map[string]*pendingSession
	relays       map[string]*relaySlot
	activeRelays int
}

func newSignalHub(stun []string, turnURL, turnSecret string) *signalHub {
	if len(stun) == 0 {
		stun = append([]string(nil), defaultSTUNServers...)
	}
	bindings, _ := newBindingStore("", "")
	return &signalHub{
		stunServers:    stun,
		turnURL:        strings.TrimSpace(turnURL),
		turnSecret:     strings.TrimSpace(turnSecret),
		trustedProxies: parseTrustedProxies(os.Getenv("SR_TRUSTED_PROXIES")),
		hosts:          map[string]*hostEntry{},
		sessions:       map[string]*pendingSession{},
		relays:         map[string]*relaySlot{},
		bindings:       bindings,
		maxPerIP:       defaultMaxPerIP,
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

func (h *signalHub) clientIP(r *http.Request) string {
	return clientIPFrom(r, h.trustedProxies)
}

// dropRelayLocked 移除中继槽并归还单 IP 名额,调用方需持有 h.mu。
func (h *signalHub) dropRelayLocked(sid string) {
	if slot := h.relays[sid]; slot != nil {
		delete(h.relays, sid)
		if slot.release != nil {
			slot.release()
		}
	}
}

// buildICEServers 仅在 withTURN=true(主机已通过密钥校验)时附带 TURN 凭据,
// 避免任何人匿名连接即可领取并盗用 TURN 流量。
func (h *signalHub) buildICEServers(tag string, withTURN bool) []iceServerConfig {
	out := []iceServerConfig{{URLs: append([]string(nil), h.stunServers...)}}
	if withTURN && h.turnURL != "" && h.turnSecret != "" {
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
		var touchedAt time.Time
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
						h.dropRelayLocked(sid)
					}
				}
				var online []string
				if now.Sub(touchedAt) >= bindingTouchInterval {
					touchedAt = now
					for code := range h.hosts {
						online = append(online, code)
					}
				}
				h.mu.Unlock()
				h.rates.prune()
				h.bindings.touch(online...)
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
	if !h.rates.allow(ip, 60, time.Minute) {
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
	pub, ok := hostKeyFromRequest(r)
	if !ok {
		http.Error(w, "invalid host key", http.StatusBadRequest)
		return
	}
	if _, err := h.bindings.claim(code, pub, secret, ipBucket(ip), false); err != nil {
		log.Printf("signal: host rejected code=%s ip=%s signed=%v: %v", code, ip, pub != nil, err)
		http.Error(w, err.Error(), http.StatusConflict)
		return
	}
	release := h.hostSlots.acquire(ip, h.maxPerIP)
	if release == nil {
		http.Error(w, "too many hosts from this address", http.StatusTooManyRequests)
		return
	}
	defer release()

	h.mu.Lock()
	if _, exists := h.hosts[code]; !exists && len(h.hosts) >= maxRegisteredHosts {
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

	if pub != nil {
		if err := challengeHost(r.Context(), conn, code, pub, h.publicHosts); err != nil {
			log.Printf("signal: host proof failed code=%s ip=%s: %v", code, ip, err)
			rejectHostWS(conn, errHostProofInvalid)
			return
		}
	}
	turnOK, err := h.bindings.claim(code, pub, secret, ipBucket(ip), true)
	if err != nil {
		rejectHostWS(conn, err)
		return
	}

	entry := &hostEntry{
		code:   code,
		turnOK: turnOK,
		conn:   conn,
		sendCh: make(chan []byte, 64),
		closed: make(chan struct{}),
	}

	h.mu.Lock()
	prev := h.hosts[code]
	if prev == nil && len(h.hosts) >= maxRegisteredHosts {
		h.mu.Unlock()
		_ = conn.Close(websocket.StatusTryAgainLater, "host capacity reached")
		return
	}
	h.hosts[code] = entry
	h.mu.Unlock()
	if prev != nil {
		// 关闭握手最长会等待数秒,绝不能在持有 h.mu 时执行
		go prev.close()
	}
	log.Printf("signal: host registered code=%s ip=%s signed=%v", code, ip, pub != nil)

	defer func() {
		entry.close()
		h.bindings.touch(code)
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
		ICEServers: h.buildICEServers(code, entry.turnOK),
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
				ICEServers: h.buildICEServers(code, entry.turnOK),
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

	release := h.sessSlots.acquire(ip, max(1, h.maxPerIP/2))
	if release == nil {
		wctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		errMsg, _ := json.Marshal(signalMsg{Type: "error", Error: "当前网络发起的远程连接过多，请稍后重试"})
		_ = conn.Write(wctx, websocket.MessageText, errMsg)
		cancel()
		_ = conn.Close(websocket.StatusTryAgainLater, "too many sessions")
		return
	}
	defer release()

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
	if len(h.sessions) >= maxPendingSessions {
		h.mu.Unlock()
		_ = conn.Close(websocket.StatusTryAgainLater, "signaling busy")
		return
	}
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

	incMsg, _ := json.Marshal(signalMsg{
		Type:       "incoming",
		Mode:       mode,
		SessionID:  sid,
		RelayToken: relayTok,
		ViewerIP:   ip,
		ICEServers: h.buildICEServers(sid, host.turnOK),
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
		ICEServers: h.buildICEServers(sid, false), // 观看端此时尚未通过主机鉴权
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
			_, exists := h.relays[sid]
			var relRelease func()
			if !exists && len(h.relays) < maxActiveRelays {
				relRelease = h.relaySlots.acquire(ip, max(1, h.maxPerIP/4))
			}
			if !exists && relRelease == nil {
				h.mu.Unlock()
				errMsg, _ := json.Marshal(signalMsg{Type: "error", SessionID: sid, Error: "国内中继通道当前繁忙，请稍后重试"})
				viewer.send(errMsg)
				continue
			}
			if !exists {
				h.relays[sid] = &relaySlot{
					sid:       sid,
					token:     relayTok,
					release:   relRelease,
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
	if !h.rates.allow(ip, 60, time.Minute) {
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
			h.dropRelayLocked(sid)
			h.mu.Unlock()
			return
		case <-r.Context().Done():
			slot.mu.Lock()
			slot.closed = true
			slot.mu.Unlock()
			h.mu.Lock()
			h.dropRelayLocked(sid)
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
		h.dropRelayLocked(sid)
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
	unbind := flag.String("unbind", "", "解除指定设备码的密钥绑定后退出(需先停止服务)")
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
	statePath := strings.TrimSpace(os.Getenv("SR_SIGNAL_STATE"))
	if statePath == "" {
		statePath = defaultBindingsPath
	}
	bindings, err := newBindingStore(statePath, os.Getenv("SR_DEVICE_REGISTRY"))
	if err != nil {
		log.Fatalf("sr-signal: %v", err)
	}
	if *unbind != "" {
		found, err := bindings.unbind(normalizeCode(*unbind))
		if err != nil {
			log.Fatalf("sr-signal: unbind failed: %v", err)
		}
		log.Printf("sr-signal: unbind code=%s found=%v", normalizeCode(*unbind), found)
		return
	}
	bindings.requireSigned = os.Getenv("SR_REQUIRE_SIGNED_HOSTS") == "1"
	bindings.allowUnsigned = os.Getenv("SR_REQUIRE_SIGNED_HOSTS") == "0"

	hub := newSignalHub(stunList, os.Getenv("SR_TURN_URL"), os.Getenv("SR_TURN_SECRET"))

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	hub.bindings = bindings
	hub.publicHosts = parsePublicHosts(os.Getenv("SR_SIGNAL_PUBLIC_HOST"))
	if len(hub.publicHosts) == 0 {
		log.Printf("sr-signal: SR_SIGNAL_PUBLIC_HOST not set, host proofs are not pinned to this server")
	}
	if n, err := strconv.Atoi(strings.TrimSpace(os.Getenv("SR_MAX_PER_IP"))); err == nil && n > 0 {
		hub.maxPerIP = n
	}
	bindingsSaved := bindings.run(ctx)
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
	stop()
	<-bindingsSaved
}
