package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	_ "embed"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/pion/webrtc/v4"
)

//go:embed ui_dist/remote_viewer.html
var nativeRemoteViewerHTML []byte

type nativeViewerSession struct {
	id             string
	peer           string
	remoteAddr     string
	conn           *websocket.Conn
	cancel         context.CancelFunc
	sendCh         chan []byte
	wantH264       bool
	needKeyFrame   atomic.Bool
	rtcVideoActive atomic.Bool
	closed         atomic.Bool

	rtcMu         sync.Mutex
	rtcPeer       *nativeWebRTCPeer
	pendingRTCICE []webrtc.ICECandidateInit
}

func (s *nativeViewerSession) getRTCPeer() *nativeWebRTCPeer {
	s.rtcMu.Lock()
	p := s.rtcPeer
	s.rtcMu.Unlock()
	return p
}

func (s *nativeViewerSession) queueOrAddRTCICE(init webrtc.ICECandidateInit) {
	s.rtcMu.Lock()
	p := s.rtcPeer
	if p == nil {
		if len(s.pendingRTCICE) < 64 {
			s.pendingRTCICE = append(s.pendingRTCICE, init)
		}
		s.rtcMu.Unlock()
		return
	}
	s.rtcMu.Unlock()
	p.AddRemoteICE(init)
}

func (s *nativeViewerSession) setRTCPeer(p *nativeWebRTCPeer) {
	s.rtcMu.Lock()
	if s.closed.Load() {
		s.rtcMu.Unlock()
		if p != nil {
			p.Close()
		}
		return
	}
	old := s.rtcPeer
	s.rtcPeer = p
	queued := s.pendingRTCICE
	s.pendingRTCICE = nil
	s.rtcMu.Unlock()
	if old != nil && old != p {
		old.Close()
	}
	for _, c := range queued {
		p.AddRemoteICE(c)
	}
}

func (s *nativeViewerSession) closeRTCPeer() {
	s.rtcVideoActive.Store(false)
	s.rtcMu.Lock()
	old := s.rtcPeer
	s.rtcPeer = nil
	s.pendingRTCICE = nil
	s.rtcMu.Unlock()
	if old != nil {
		old.Close()
	}
}

type nativeRemoteHost struct {
	driver nativeRemoteDriver

	mu            sync.Mutex
	running       bool
	ln            net.Listener
	srv           *http.Server
	accessToken   string               // current 6-char temporary code
	sessionKey    string               // random HttpOnly cookie value issued upon ticket redemption
	tickets       map[string]time.Time // single-use 256-bit redemption tickets issued after /sr-auth
	sessions      map[string]*nativeViewerSession
	capActive     bool
	audioActive   bool
	capCfg        nativeCaptureConfig
	activeDispID  string
	lastKeyFrame  []byte // cached latest H.264 IDR or full JPEG binary packet for instant join
	iceProvider   func() []pubSignalICEServer
	lastAdaptAt   time.Time
	lastAdaptKbps int
}

func newNativeRemoteHost() *nativeRemoteHost {
	return &nativeRemoteHost{
		driver:   newNativeRemoteDriver(),
		tickets:  map[string]time.Time{},
		sessions: map[string]*nativeViewerSession{},
		capCfg: nativeCaptureConfig{
			FPS:       60,
			MaxMbps:   10,
			Codec:     "h264",
			Quality:   72,
			MaxWidth:  3840,
			MaxHeight: 2160,
		},
	}
}

func randomHexToken(nBytes int) string {
	b := make([]byte, nBytes)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func randomTempCode6() string {
	const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	out := make([]byte, 6)
	for i := range out {
		out[i] = alphabet[int(b[i])%len(alphabet)]
	}
	return string(out)
}

func (h *nativeRemoteHost) Platform() string {
	return h.driver.Platform()
}

func (h *nativeRemoteHost) SetICEServerProvider(fn func() []pubSignalICEServer) {
	h.mu.Lock()
	h.iceProvider = fn
	h.mu.Unlock()
}

func (h *nativeRemoteHost) getICEServers() []pubSignalICEServer {
	h.mu.Lock()
	fn := h.iceProvider
	h.mu.Unlock()
	if fn != nil {
		if servers := fn(); len(servers) > 0 {
			return servers
		}
	}
	var urls []string
	if host := extractHostFromOrigin(cnEntryOrigin); host != "" {
		urls = append(urls, "stun:"+host+":3478")
	}
	for _, s := range fallbackPublicSTUN {
		urls = append(urls, s.URLs...)
	}
	return []pubSignalICEServer{{URLs: urls}}
}

// applyAdaptiveBitrateKbps smoothly adjusts encoder target bitrate based on the
// minimum GCC send-side bandwidth estimate across active WebRTC viewers (with hysteresis).
func (h *nativeRemoteHost) applyAdaptiveBitrateKbps() {
	h.mu.Lock()
	if !h.capActive || h.capCfg.Codec != "h264" {
		h.mu.Unlock()
		return
	}
	maxKbps := h.capCfg.MaxMbps * 1000
	if maxKbps <= 0 {
		maxKbps = 12000
	}
	minBWE := 0
	for _, s := range h.sessions {
		p := s.getRTCPeer()
		if p != nil && p.connected.Load() {
			k := p.CurrentBWEKbps()
			if k > 0 && (minBWE == 0 || k < minBWE) {
				minBWE = k
			}
		}
	}
	if minBWE <= 0 {
		h.mu.Unlock()
		return
	}
	target := minBWE
	if target < 1200 {
		target = 1200
	}
	if target > maxKbps {
		target = maxKbps
	}
	now := time.Now()
	prev := h.lastAdaptKbps
	if prev > 0 {
		diff := target - prev
		if diff < 0 {
			diff = -diff
		}
		if now.Sub(h.lastAdaptAt) < 600*time.Millisecond || (diff*100 < prev*12 && diff < 500) {
			h.mu.Unlock()
			return
		}
	}
	h.lastAdaptAt = now
	h.lastAdaptKbps = target
	h.mu.Unlock()

	h.driver.SetBitrateKbps(target)
}

func (h *nativeRemoteHost) CheckPermissions() nativePermStatus {
	return h.driver.CheckPermissions()
}

func (h *nativeRemoteHost) RequestPermission(kind string) {
	h.driver.RequestPermission(kind)
}

func (h *nativeRemoteHost) IsRunning() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.running
}

func (h *nativeRemoteHost) AccessToken() string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.accessToken
}

func (h *nativeRemoteHost) RotateToken() string {
	h.mu.Lock()
	old := h.accessToken
	var code string
	for i := 0; i < 8; i++ {
		code = randomTempCode6()
		if code != old {
			break
		}
	}
	h.accessToken = code
	h.mu.Unlock()
	return code
}

// IssueRedeemTicket mints a single-use 256-bit redemption ticket (30s TTL) for /t/<ticket>.
func (h *nativeRemoteHost) IssueRedeemTicket() string {
	tok := randomHexToken(32)
	now := time.Now()
	h.mu.Lock()
	if h.tickets == nil {
		h.tickets = map[string]time.Time{}
	}
	for k, exp := range h.tickets {
		if now.After(exp) {
			delete(h.tickets, k)
		}
	}
	if len(h.tickets) >= 64 {
		// Evict oldest / arbitrary expired-prone entries to bound memory
		for k := range h.tickets {
			delete(h.tickets, k)
			if len(h.tickets) < 48 {
				break
			}
		}
	}
	h.tickets[tok] = now.Add(30 * time.Second)
	h.mu.Unlock()
	return tok
}

func (h *nativeRemoteHost) consumeRedeemTicket(code string) bool {
	if len(code) < 32 {
		return false
	}
	now := time.Now()
	h.mu.Lock()
	defer h.mu.Unlock()
	exp, ok := h.tickets[code]
	if !ok {
		return false
	}
	delete(h.tickets, code)
	return now.Before(exp)
}

func (h *nativeRemoteHost) Start(port int) (string, error) {
	h.mu.Lock()
	if h.running {
		code := h.accessToken
		h.mu.Unlock()
		return code, nil
	}
	if port <= 0 {
		port = remoteDirectPort
	}
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		h.mu.Unlock()
		return "", fmt.Errorf("监听本地远程服务端口 %d 失败: %w", port, err)
	}
	code := randomTempCode6()
	h.accessToken = code
	h.sessionKey = randomHexToken(24)
	h.tickets = map[string]time.Time{}
	h.ln = ln
	h.running = true
	h.sessions = map[string]*nativeViewerSession{}
	h.lastKeyFrame = nil

	if displays := h.driver.ListDisplays(); len(displays) > 0 {
		h.activeDispID = displays[0].ID
		for _, d := range displays {
			if d.IsPrimary {
				h.activeDispID = d.ID
				break
			}
		}
		h.capCfg.DisplayID = h.activeDispID
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/t/", h.handleTokenRedeem)
	mux.HandleFunc("/api/status", h.handleStatus)
	mux.HandleFunc("/api/displays", h.handleDisplays)
	mux.HandleFunc("/api/displays/", h.handleDisplaySub)
	mux.HandleFunc("/api/sessions/", h.handleSessionDelete)
	mux.HandleFunc("/api/ws", h.handleWS)
	mux.HandleFunc("/display/", h.handleViewerPage)
	mux.HandleFunc("/", h.handleViewerPage)

	srv := &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
	}
	h.srv = srv
	h.mu.Unlock()

	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Printf("native-remote: server exited: %v", err)
		}
	}()
	log.Printf("native-remote: started built-in %s host on 127.0.0.1:%d (zero external deps)", h.driver.Platform(), port)
	return code, nil
}

func (h *nativeRemoteHost) Stop() {
	h.mu.Lock()
	if !h.running {
		h.mu.Unlock()
		return
	}
	h.running = false
	srv := h.srv
	ln := h.ln
	h.srv = nil
	h.ln = nil
	sessions := make([]*nativeViewerSession, 0, len(h.sessions))
	for _, s := range h.sessions {
		sessions = append(sessions, s)
	}
	h.sessions = map[string]*nativeViewerSession{}
	wasCap := h.capActive
	wasAudio := h.audioActive
	h.capActive = false
	h.audioActive = false
	h.lastKeyFrame = nil
	h.mu.Unlock()

	for _, s := range sessions {
		s.closed.Store(true)
		s.closeRTCPeer()
		if s.cancel != nil {
			s.cancel()
		}
		if s.conn != nil {
			_ = s.conn.Close(websocket.StatusGoingAway, "host stopped")
		}
	}
	if wasAudio {
		h.driver.StopAudio()
	}
	if wasCap {
		h.driver.StopCapture()
	}
	if srv != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = srv.Shutdown(ctx)
		cancel()
	}
	if ln != nil {
		_ = ln.Close()
	}
	log.Printf("native-remote: host stopped")
}

func (h *nativeRemoteHost) ActiveSessions() (int, []string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	peers := make([]string, 0, len(h.sessions))
	for _, s := range h.sessions {
		label := strings.TrimSpace(s.peer)
		if label == "" {
			label = s.remoteAddr
		}
		if label != "" {
			peers = append(peers, label)
		}
	}
	return len(h.sessions), peers
}

func (h *nativeRemoteHost) DisconnectAllSessions() {
	h.mu.Lock()
	// Rotate sessionKey and clear pending tickets so kicked sessions cannot reconnect with old cookies
	h.sessionKey = randomHexToken(24)
	h.tickets = map[string]time.Time{}
	sessions := make([]*nativeViewerSession, 0, len(h.sessions))
	for _, s := range h.sessions {
		sessions = append(sessions, s)
	}
	h.mu.Unlock()
	for _, s := range sessions {
		h.removeSession(s.id)
	}
}

func (h *nativeRemoteHost) isAuthed(r *http.Request) bool {
	h.mu.Lock()
	sessKey := h.sessionKey
	h.mu.Unlock()

	if c, err := r.Cookie("sr_rem_sess"); err == nil && sessKey != "" && subtle.ConstantTimeCompare([]byte(c.Value), []byte(sessKey)) == 1 {
		return true
	}
	return false
}

func (h *nativeRemoteHost) setSessionCookie(w http.ResponseWriter) {
	h.mu.Lock()
	sessKey := h.sessionKey
	h.mu.Unlock()
	http.SetCookie(w, &http.Cookie{
		Name:     "sr_rem_sess",
		Value:    sessKey,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
		MaxAge:   86400,
	})
}

func (h *nativeRemoteHost) handleTokenRedeem(w http.ResponseWriter, r *http.Request) {
	// If this viewer iframe ALREADY holds a valid active session cookie (and was not kicked),
	// redirect straight to "/" instead of failing reloads/retries of a consumed one-time ticket.
	if h.isAuthed(r) {
		h.setSessionCookie(w)
		http.Redirect(w, r, "/", http.StatusFound)
		return
	}
	code := strings.TrimSpace(strings.TrimPrefix(r.URL.Path, "/t/"))
	if idx := strings.IndexByte(code, '/'); idx != -1 {
		code = code[:idx]
	}
	ok := h.consumeRedeemTicket(code)
	if !ok && r.Header.Get("X-SR-Allow-Direct-Token") == "1" {
		h.mu.Lock()
		expected := h.accessToken
		h.mu.Unlock()
		if code != "" && expected != "" && subtle.ConstantTimeCompare([]byte(strings.ToUpper(code)), []byte(strings.ToUpper(expected))) == 1 {
			ok = true
		}
	}
	if !ok {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, `<!DOCTYPE html><html><body style="margin:0;background:#0B1622;color:#E2EDF4;font-family:sans-serif;"><script>try{window.parent&&window.parent.postMessage({type:'sr-bridge-error',error:'验证码已失效或已使用，请重新获取验证码'},'*');}catch(_){}</script></body></html>`)
		return
	}
	h.setSessionCookie(w)
	http.Redirect(w, r, "/", http.StatusFound)
}

func (h *nativeRemoteHost) handleViewerPage(w http.ResponseWriter, r *http.Request) {
	if !h.isAuthed(r) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, `<!DOCTYPE html><html><body style="margin:0;background:#0B1622;color:#E2EDF4;font-family:sans-serif;"><script>try{window.parent&&window.parent.postMessage({type:'sr-bridge-error',error:'远程会话未授权或已过期，请重新连接'},'*');}catch(_){}</script></body></html>`)
		return
	}
	h.setSessionCookie(w)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-SR-Native", "1")
	_, _ = w.Write(nativeRemoteViewerHTML)
}

func (h *nativeRemoteHost) handleStatus(w http.ResponseWriter, r *http.Request) {
	if !h.isAuthed(r) {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	perms := h.driver.CheckPermissions()
	displays := h.driver.ListDisplays()

	h.mu.Lock()
	activeDisp := h.activeDispID
	if activeDisp == "" && len(displays) > 0 {
		activeDisp = displays[0].ID
		h.activeDispID = activeDisp
	}
	sessList := make([]map[string]any, 0, len(h.sessions))
	for _, s := range h.sessions {
		sessList = append(sessList, map[string]any{
			"id":         s.id,
			"peer":       s.peer,
			"remoteAddr": s.remoteAddr,
		})
	}
	h.mu.Unlock()

	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"engine":          "smartrealm-native",
		"platform":        h.driver.Platform(),
		"connections":     len(sessList),
		"screenRecording": perms.ScreenRecording,
		"accessibility":   perms.Accessibility,
		"activeDisplayId": activeDisp,
		"displays":        displays,
		"sessions":        sessList,
	})
}

func (h *nativeRemoteHost) handleDisplays(w http.ResponseWriter, r *http.Request) {
	if !h.isAuthed(r) {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	if r.Method == http.MethodPost {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusNotImplemented)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":    false,
			"error": "原生引擎当前聚焦物理多屏切换，虚拟扩展屏将在下个版本支持",
		})
		return
	}
	displays := h.driver.ListDisplays()
	h.mu.Lock()
	activeDisp := h.activeDispID
	h.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"displays":        displays,
		"activeDisplayId": activeDisp,
	})
}

func (h *nativeRemoteHost) handleDisplaySub(w http.ResponseWriter, r *http.Request) {
	if !h.isAuthed(r) {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	rest := strings.TrimPrefix(r.URL.Path, "/api/displays/")
	parts := strings.Split(strings.Trim(rest, "/"), "/")
	if len(parts) < 1 || parts[0] == "" {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	dispID := parts[0]
	sub := ""
	if len(parts) >= 2 {
		sub = parts[1]
	}

	if sub == "modes" && r.Method == http.MethodGet {
		modes := h.driver.ListDisplayModes(dispID)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"modes": modes})
		return
	}
	if sub == "mode" && r.Method == http.MethodPost {
		var req struct {
			Width     int  `json:"width"`
			Height    int  `json:"height"`
			RefreshHz int  `json:"refreshHz"`
			HiDPI     bool `json:"hiDPI"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if err := h.driver.SetDisplayMode(dispID, req.Width, req.Height, req.RefreshHz, req.HiDPI); err != nil {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusInternalServerError)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		// Restart/update capture so new resolution takes effect immediately
		h.mu.Lock()
		capActive := h.capActive
		cfg := h.capCfg
		cfg.DisplayID = dispID
		h.capCfg = cfg
		h.activeDispID = dispID
		h.mu.Unlock()
		if capActive {
			_ = h.driver.StartCapture(cfg, h.onEncodedFrame)
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		return
	}
	w.WriteHeader(http.StatusNotFound)
}

func (h *nativeRemoteHost) handleSessionDelete(w http.ResponseWriter, r *http.Request) {
	if !h.isAuthed(r) {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	if r.Method != http.MethodDelete {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	sid := strings.TrimSpace(strings.TrimPrefix(r.URL.Path, "/api/sessions/"))
	h.removeSession(sid)
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
}

func isAllowedLocalWSOrigin(r *http.Request) bool {
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" {
		return false
	}
	oh := strings.ToLower(u.Hostname())
	if oh == "127.0.0.1" || oh == "localhost" || oh == "::1" {
		return true
	}
	rh := r.Host
	if h, _, herr := net.SplitHostPort(rh); herr == nil && h != "" {
		rh = h
	}
	return strings.EqualFold(oh, rh)
}

func (h *nativeRemoteHost) handleWS(w http.ResponseWriter, r *http.Request) {
	if !h.isAuthed(r) {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	if !isAllowedLocalWSOrigin(r) {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true, // Origin explicitly verified above against loopback/Host
		CompressionMode:    websocket.CompressionDisabled,
	})
	if err != nil {
		log.Printf("native-remote: ws accept failed: %v", err)
		return
	}
	conn.SetReadLimit(2 << 20)

	peer := strings.TrimSpace(r.Header.Get("X-Forwarded-For"))
	if peer == "" {
		peer = strings.TrimSpace(r.Header.Get("X-Real-IP"))
	}
	if peer == "" {
		host, _, _ := net.SplitHostPort(r.RemoteAddr)
		peer = host
	}

	sctx, cancel := context.WithCancel(r.Context())
	sess := &nativeViewerSession{
		id:         "ns-" + randomHexToken(6),
		peer:       peer,
		remoteAddr: r.RemoteAddr,
		conn:       conn,
		cancel:     cancel,
		sendCh:     make(chan []byte, 8),
		wantH264:   h.driver.SupportsH264(),
	}
	sess.needKeyFrame.Store(true)

	h.mu.Lock()
	h.sessions[sess.id] = sess
	firstViewer := !h.capActive
	activeDisp := h.activeDispID
	cfg := h.capCfg
	if activeDisp != "" {
		cfg.DisplayID = activeDisp
	}
	cachedKey := h.lastKeyFrame
	h.mu.Unlock()

	defer h.removeSession(sess.id)

	// Send initial hello with displays & permissions
	h.sendHello(sctx, sess)

	// Start writer goroutine
	go func() {
		for {
			select {
			case <-sctx.Done():
				return
			case pkt, ok := <-sess.sendCh:
				if !ok {
					return
				}
				wctx, wcancel := context.WithTimeout(sctx, 5*time.Second)
				err := conn.Write(wctx, websocket.MessageBinary, pkt)
				wcancel()
				if err != nil {
					cancel()
					return
				}
			}
		}
	}()

	if firstViewer {
		if err := h.ensureCaptureStarted(cfg); err != nil {
			h.sendJSON(sctx, conn, map[string]any{"type": "error", "error": err.Error()})
			return
		}
	} else {
		// Only flush cached keyframe if its codec matches what this viewer expects; otherwise wait for hello/ForceKeyFrame.
		if len(cachedKey) > 0 && ((cachedKey[0] == remoteCodecH264) == sess.wantH264) {
			select {
			case sess.sendCh <- cachedKey:
				sess.needKeyFrame.Store(false)
			default:
			}
		}
		h.driver.ForceKeyFrame()
	}

	// Read control & input events from viewer
	for {
		mt, data, err := conn.Read(sctx)
		if err != nil {
			return
		}
		if mt != websocket.MessageText {
			continue
		}
		h.handleViewerMessage(sctx, sess, data)
	}
}

func (h *nativeRemoteHost) ensureCaptureStarted(cfg nativeCaptureConfig) error {
	h.mu.Lock()
	if h.capActive {
		h.mu.Unlock()
		return nil
	}
	h.capActive = true
	h.capCfg = cfg
	h.mu.Unlock()

	if err := h.driver.StartCapture(cfg, h.onEncodedFrame); err != nil {
		h.mu.Lock()
		h.capActive = false
		h.mu.Unlock()
		return err
	}
	// Re-check after StartCapture in case the last viewer disconnected while StartCapture was in flight
	h.mu.Lock()
	if len(h.sessions) == 0 || !h.capActive {
		h.capActive = false
		h.mu.Unlock()
		h.driver.StopCapture()
		return nil
	}
	h.mu.Unlock()

	if err := h.driver.StartAudio(h.onAudioFrame); err == nil {
		h.mu.Lock()
		if len(h.sessions) == 0 || !h.capActive {
			h.audioActive = false
			h.mu.Unlock()
			h.driver.StopAudio()
			return nil
		}
		h.audioActive = true
		h.mu.Unlock()
	} else {
		log.Printf("native-remote: system audio loopback unavailable (%v) — continuing video-only", err)
	}
	return nil
}

func (h *nativeRemoteHost) onAudioFrame(a nativeAudioFrame) {
	if len(a.Data) == 0 {
		return
	}
	h.mu.Lock()
	targets := make([]*nativeViewerSession, 0, len(h.sessions))
	for _, s := range h.sessions {
		if !s.closed.Load() {
			targets = append(targets, s)
		}
	}
	h.mu.Unlock()
	for _, s := range targets {
		if p := s.getRTCPeer(); p != nil && p.connected.Load() {
			p.EnqueueAudio(a)
		}
	}
}

func (h *nativeRemoteHost) removeSession(sid string) {
	h.mu.Lock()
	sess, ok := h.sessions[sid]
	if ok {
		delete(h.sessions, sid)
	}
	stopCap := len(h.sessions) == 0 && h.capActive
	stopAudio := len(h.sessions) == 0 && h.audioActive
	if stopCap {
		h.capActive = false
		h.lastKeyFrame = nil
		h.lastAdaptKbps = 0
	}
	if stopAudio {
		h.audioActive = false
	}
	h.mu.Unlock()

	if ok && sess != nil {
		sess.closed.Store(true)
		sess.closeRTCPeer()
		if sess.cancel != nil {
			sess.cancel()
		}
		if sess.conn != nil {
			_ = sess.conn.Close(websocket.StatusNormalClosure, "closed")
		}
	}
	if stopAudio {
		h.driver.StopAudio()
	}
	if stopCap {
		h.driver.StopCapture()
		log.Printf("native-remote: last viewer disconnected — capture & audio stopped (0%% idle CPU)")
	}
}

func (h *nativeRemoteHost) sendJSON(ctx context.Context, conn *websocket.Conn, v any) {
	b, err := json.Marshal(v)
	if err != nil {
		return
	}
	wctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	_ = conn.Write(wctx, websocket.MessageText, b)
}

func (h *nativeRemoteHost) sendHello(ctx context.Context, sess *nativeViewerSession) {
	perms := h.driver.CheckPermissions()
	displays := h.driver.ListDisplays()
	h.mu.Lock()
	activeDisp := h.activeDispID
	if activeDisp == "" && len(displays) > 0 {
		activeDisp = displays[0].ID
		h.activeDispID = activeDisp
	}
	codec := h.capCfg.Codec
	if !h.driver.SupportsH264() {
		codec = "jpeg"
	}
	h.mu.Unlock()
	h.sendJSON(ctx, sess.conn, map[string]any{
		"type":            "hello",
		"engine":          "smartrealm-native",
		"platform":        h.driver.Platform(),
		"displays":        displays,
		"activeDisplayId": activeDisp,
		"accessibility":   perms.Accessibility,
		"screenRecording": perms.ScreenRecording,
		"codec":           codec,
		"webrtc":          h.driver.SupportsH264(),
		"audio":           true,
		"iceServers":      h.getICEServers(),
	})
}

func (h *nativeRemoteHost) onEncodedFrame(f nativeFrame) {
	if len(f.Data) == 0 {
		return
	}
	pkt := make([]byte, 16+len(f.Data))
	pkt[0] = f.Codec
	if f.IsKey {
		pkt[1] = 1
	}
	binary.BigEndian.PutUint16(pkt[2:4], uint16(f.Width))
	binary.BigEndian.PutUint16(pkt[4:6], uint16(f.Height))
	binary.BigEndian.PutUint16(pkt[6:8], f.TileCount)
	binary.BigEndian.PutUint64(pkt[8:16], f.TimestampUs)
	copy(pkt[16:], f.Data)

	h.mu.Lock()
	if f.IsKey && (f.Codec == remoteCodecH264 || f.Codec == remoteCodecJPEG) {
		h.lastKeyFrame = pkt
	}
	targets := make([]*nativeViewerSession, 0, len(h.sessions))
	for _, s := range h.sessions {
		if !s.closed.Load() {
			targets = append(targets, s)
		}
	}
	h.mu.Unlock()

	needForceKey := false
	for _, s := range targets {
		if f.Codec == remoteCodecH264 {
			if p := s.getRTCPeer(); p != nil && p.connected.Load() {
				p.EnqueueFrame(f)
				// Once the browser confirms WebRTC <video> playback, stop sending duplicate WS frames
				if s.rtcVideoActive.Load() {
					continue
				}
			}
			if f.IsKey {
				// Keyframe clears any previous P-frame drop gap cleanly
				for len(s.sendCh) > 0 {
					select {
					case <-s.sendCh:
					default:
					}
				}
				select {
				case s.sendCh <- pkt:
					s.needKeyFrame.Store(false)
				default:
				}
				continue
			}
			if s.needKeyFrame.Load() {
				// Skip orphan P-frames until a fresh IDR keyframe arrives so VideoDecoder never corrupts
				continue
			}
			select {
			case s.sendCh <- pkt:
			default:
				// Buffer full: mark session as needing a clean IDR keyframe instead of sending broken P-frames
				s.needKeyFrame.Store(true)
				needForceKey = true
			}
			continue
		}
		// JPEG / Tile mode: keep at most 1 frame in flight to prevent TCP bufferbloat.
		// If a Tile delta batch (codec=3) is dropped, require a clean full JPEG keyframe so dirty rects never stick.
		if len(s.sendCh) > 0 && !f.IsKey {
			if f.Codec == remoteCodecTileJPEG {
				s.needKeyFrame.Store(true)
				needForceKey = true
			}
			continue
		}
		if f.Codec == remoteCodecTileJPEG && !f.IsKey && s.needKeyFrame.Load() {
			continue
		}
		select {
		case s.sendCh <- pkt:
			if f.IsKey {
				s.needKeyFrame.Store(false)
			}
		default:
			if f.IsKey {
				select {
				case <-s.sendCh:
				default:
				}
				select {
				case s.sendCh <- pkt:
					s.needKeyFrame.Store(false)
				default:
				}
			} else if f.Codec == remoteCodecTileJPEG {
				s.needKeyFrame.Store(true)
				needForceKey = true
			}
		}
	}
	if needForceKey {
		h.driver.ForceKeyFrame()
	}
}

func (h *nativeRemoteHost) handleViewerMessage(ctx context.Context, sess *nativeViewerSession, raw []byte) {
	replyWS := func(v any) {
		h.sendJSON(ctx, sess.conn, v)
	}
	h.handleControlMessage(ctx, sess, raw, replyWS)
}

func (h *nativeRemoteHost) handleControlMessage(ctx context.Context, sess *nativeViewerSession, raw []byte, reply func(any)) {
	var msg struct {
		Type      string   `json:"type"`
		T         int64    `json:"t"`
		Codecs    []string `json:"codecs"`
		DisplayID string   `json:"displayId"`
		FPS       int      `json:"fps"`
		MaxMbps   int      `json:"maxMbps"`
		Codec     string   `json:"codec"`
		Quality   int      `json:"quality"`
		MaxWidth  int      `json:"maxWidth"`
		MaxHeight int      `json:"maxHeight"`
		// WebRTC signaling over authenticated WS
		SDP       string          `json:"sdp"`
		Candidate json.RawMessage `json:"candidate"`
		Active    bool            `json:"active"`
		Enabled   bool            `json:"enabled"`
		// Mouse / Wheel / Key / Text / Clipboard
		Ev     string  `json:"ev"`
		NX     float64 `json:"nx"`
		NY     float64 `json:"ny"`
		Button int     `json:"btn"`
		DX     float64 `json:"dx"`
		DY     float64 `json:"dy"`
		Code   string  `json:"code"`
		Key    string  `json:"key"`
		Shift  bool    `json:"shift"`
		Ctrl   bool    `json:"ctrl"`
		Alt    bool    `json:"alt"`
		Meta   bool    `json:"meta"`
		Text   string  `json:"text"`
	}
	if err := json.Unmarshal(raw, &msg); err != nil {
		return
	}

	switch msg.Type {
	case "ping":
		reply(map[string]any{"type": "pong", "t": msg.T})
	case "rtc_offer":
		go func(sdp string) {
			ansSDP, err := h.startWebRTCPeer(ctx, sess, sdp)
			if err != nil {
				log.Printf("native-remote: rtc_offer failed (sid=%s): %v", sess.id, err)
				h.sendJSON(ctx, sess.conn, map[string]any{"type": "rtc_error", "error": err.Error()})
				return
			}
			h.sendJSON(ctx, sess.conn, map[string]any{"type": "rtc_answer", "sdp": ansSDP})
		}(msg.SDP)
	case "rtc_ice":
		if len(msg.Candidate) > 0 {
			var init webrtc.ICECandidateInit
			if json.Unmarshal(msg.Candidate, &init) == nil {
				sess.queueOrAddRTCICE(init)
			}
		}
	case "rtc_active":
		sess.rtcVideoActive.Store(msg.Active)
		if !msg.Active {
			sess.needKeyFrame.Store(true)
			h.driver.ForceKeyFrame()
		}
	case "audio":
		if p := sess.getRTCPeer(); p != nil {
			p.audioEnabled.Store(msg.Enabled)
		}
	case "hello":
		supportsH264 := false
		for _, c := range msg.Codecs {
			if strings.EqualFold(c, "h264") {
				supportsH264 = true
				break
			}
		}
		sess.wantH264 = supportsH264 && h.driver.SupportsH264()
		h.mu.Lock()
		cfg := h.capCfg
		if msg.FPS > 0 {
			cfg.FPS = msg.FPS
		}
		if msg.MaxMbps > 0 {
			cfg.MaxMbps = msg.MaxMbps
		}
		if h.driver.SupportsH264() {
			wantCodec := "jpeg"
			if supportsH264 {
				wantCodec = "h264"
			}
			if cfg.Codec != wantCodec {
				cfg.Codec = wantCodec
				h.lastKeyFrame = nil
			}
		}
		if msg.MaxWidth > 0 && msg.MaxHeight > 0 {
			cfg.MaxWidth = msg.MaxWidth
			cfg.MaxHeight = msg.MaxHeight
		}
		h.capCfg = cfg
		h.lastAdaptKbps = 0
		h.mu.Unlock()
		_ = h.driver.UpdateCapture(cfg)
		h.driver.ForceKeyFrame()
	case "config":
		h.mu.Lock()
		cfg := h.capCfg
		needRestart := false
		if msg.DisplayID != "" && msg.DisplayID != h.activeDispID {
			h.activeDispID = msg.DisplayID
			cfg.DisplayID = msg.DisplayID
			needRestart = true
		}
		if msg.FPS > 0 && msg.FPS <= 120 {
			cfg.FPS = msg.FPS
		}
		if msg.MaxMbps > 0 && msg.MaxMbps <= 60 {
			cfg.MaxMbps = msg.MaxMbps
		}
		if msg.Quality >= 45 && msg.Quality <= 95 {
			cfg.Quality = msg.Quality
		}
		if msg.Codec == "h264" || msg.Codec == "jpeg" {
			if h.driver.SupportsH264() && cfg.Codec != msg.Codec {
				cfg.Codec = msg.Codec
				h.lastKeyFrame = nil
			}
			if msg.Codec == "jpeg" {
				sess.rtcVideoActive.Store(false)
			}
		}
		h.capCfg = cfg
		h.lastAdaptKbps = 0
		h.mu.Unlock()
		if needRestart {
			_ = h.driver.StartCapture(cfg, h.onEncodedFrame)
			h.sendHello(ctx, sess)
		} else {
			_ = h.driver.UpdateCapture(cfg)
			h.driver.ForceKeyFrame()
		}
	case "keyframe":
		h.driver.ForceKeyFrame()
	case "mouse":
		h.mu.Lock()
		dispID := h.activeDispID
		h.mu.Unlock()
		h.driver.InjectMouse(dispID, nativeMouseEvent{
			Kind:   msg.Ev,
			NX:     msg.NX,
			NY:     msg.NY,
			Button: msg.Button,
		})
	case "wheel":
		h.mu.Lock()
		dispID := h.activeDispID
		h.mu.Unlock()
		h.driver.InjectWheel(dispID, nativeWheelEvent{
			NX: msg.NX,
			NY: msg.NY,
			DX: msg.DX,
			DY: msg.DY,
		})
	case "key":
		h.driver.InjectKey(nativeKeyEvent{
			Kind:  msg.Ev,
			Code:  msg.Code,
			Key:   msg.Key,
			Shift: msg.Shift,
			Ctrl:  msg.Ctrl,
			Alt:   msg.Alt,
			Meta:  msg.Meta,
		})
	case "text":
		h.driver.InjectText(msg.Text)
	case "clipboard":
		if msg.Text != "" {
			h.driver.SetClipboard(msg.Text)
		} else {
			txt := h.driver.GetClipboard()
			reply(map[string]any{"type": "clipboard", "text": txt})
		}
	}
}
