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
	grant                remoteGrant
	restorePrivacy       func()
	id                   string
	peer                 string
	remoteAddr           string
	conn                 viewerWSConn
	extSendJSON          func(any)
	onClose              func()
	ctx                  context.Context
	cancel               context.CancelFunc
	sendCh               chan []byte
	wantH264             bool
	needKeyFrame         atomic.Bool
	rtcVideoActive       atomic.Bool
	autoLockOnDisconnect atomic.Bool
	localCursor          atomic.Bool // 控制端声明能自己画鼠标箭头
	closed               atomic.Bool
	offerSeq             atomic.Uint64

	viewerToken string // 所属的访问令牌(仅经 /api/ws 接入的会话)

	// 本会话当前按住的键与鼠标按钮,由 nativeRemoteHost.inputMu 保护
	heldKeys    map[string]nativeKeyEvent
	heldButtons map[int]nativeMouseEvent

	rtcMu         sync.Mutex
	rtcPeer       *nativeWebRTCPeer
	pendingRTCICE []webrtc.ICECandidateInit
}

func (s *nativeViewerSession) hasSignalChannel() bool {
	return s != nil && (s.conn != nil || s.extSendJSON != nil)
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

func (s *nativeViewerSession) setRTCPeerIfSeq(p *nativeWebRTCPeer, expectedSeq uint64) bool {
	s.rtcMu.Lock()
	if s.closed.Load() || (expectedSeq != 0 && s.offerSeq.Load() != expectedSeq) {
		s.rtcMu.Unlock()
		if p != nil {
			p.Close()
		}
		return false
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
	return true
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

func (s *nativeViewerSession) clearRTCPeerIf(target *nativeWebRTCPeer) bool {
	s.rtcMu.Lock()
	if s.rtcPeer != target {
		s.rtcMu.Unlock()
		return false
	}
	s.rtcPeer = nil
	s.pendingRTCICE = nil
	s.rtcMu.Unlock()
	return true
}

type cachedDisplayModes struct {
	at    time.Time
	modes [][3]int
}

type nativeRemoteHost struct {
	guard                *remoteGuard
	lockOnLastDisconnect bool
	privacyActive        bool
	retiring             bool
	driver               nativeRemoteDriver

	mu               sync.Mutex
	running          bool
	ln               net.Listener
	srv              *http.Server
	accessToken      string                        // current 6-char temporary code
	sessionCookie    string                        // per-host unique cookie name (avoids multi-tab 127.0.0.1 collision)
	viewerTokens     map[string]*remoteViewerToken // per-viewer HttpOnly cookie value -> server-side state
	tickets          map[string]time.Time          // single-use 256-bit redemption tickets issued after /sr-auth
	viewerTokenGrace time.Duration
	sessions         map[string]*nativeViewerSession
	capActive        bool
	capOpMu          sync.Mutex // serializes StartCapture / StopCapture / display switch lifecycle
	audioActive      bool
	hostMuteMu       sync.Mutex // serializes speaker mute/unmute with disconnect auto-restore
	hostMuted        bool
	displayOpMu      sync.Mutex // serializes resolution / virtual display changes with disconnect auto-restore
	inputMu          sync.Mutex // serializes input injection with per-session key release
	clipMu           sync.Mutex // serializes OS clipboard IPC & lastClipText without ever holding h.mu
	clipStopCh       chan struct{}
	clipCancel       context.CancelFunc
	lastClipText     string
	origDisplayModes map[string]nativeDisplayMode
	modesCache       map[string]cachedDisplayModes
	capCfg           nativeCaptureConfig
	codecSwitchedAt  time.Time
	activeDispID     string
	lastKeyFrame     []byte // cached latest H.264 IDR or full JPEG binary packet for instant join
	iceProvider      func() []pubSignalICEServer
	lastAdaptAt      time.Time
	lastAdaptKbps    int
	adaptPending     bool      // 已有一次延后的码率下发在排队
	capStartedAt     time.Time // 最近一次采集启动时刻，用于判断是否还在等 WebRTC 建连

	cursorModeMu  sync.Mutex // 串行切换「箭头由谁画」
	cursorMu      sync.Mutex // 保护下面两个待发送字段
	cursorPending *nativeCursorState
	cursorSending bool
}

func newNativeRemoteHost() *nativeRemoteHost {
	return &nativeRemoteHost{
		driver:           newNativeRemoteDriver(),
		tickets:          map[string]time.Time{},
		viewerTokens:     map[string]*remoteViewerToken{},
		viewerTokenGrace: remoteViewerTokenGrace,
		sessions:         map[string]*nativeViewerSession{},
		origDisplayModes: map[string]nativeDisplayMode{},
		modesCache:       map[string]cachedDisplayModes{},
		capCfg: nativeCaptureConfig{
			FPS:       60,
			MaxMbps:   28,
			Codec:     "h264",
			Quality:   82,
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

// BroadcastICEServers pushes freshly refreshed STUN/TURN credentials to all active viewers
// so sessions exceeding the 2-hour Coturn TTL keep working seamlessly on renegotiation or reconnect.
func (h *nativeRemoteHost) BroadcastICEServers(servers []pubSignalICEServer) {
	if len(servers) == 0 {
		return
	}
	h.mu.Lock()
	targets := make([]*nativeViewerSession, 0, len(h.sessions))
	for _, s := range h.sessions {
		if !s.closed.Load() && s.hasSignalChannel() {
			targets = append(targets, s)
		}
	}
	h.mu.Unlock()
	if len(targets) == 0 {
		return
	}
	payload := map[string]any{
		"type":       "ice_config",
		"iceServers": servers,
	}
	for _, s := range targets {
		go h.sendSessionJSON(context.Background(), s, payload)
	}
}

func (h *nativeRemoteHost) Addr() string {
	h.mu.Lock()
	ln := h.ln
	h.mu.Unlock()
	if ln == nil {
		return ""
	}
	return ln.Addr().String()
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
// startDriverCapture 是启动采集的唯一入口。驱动每次启动都回到起步码率，而 GCC 只在估计值变化时
// 才回调；若不在这里主动补一次，切换显示器或分辨率后码率会一直停在起步值。
func (h *nativeRemoteHost) startDriverCapture(cfg nativeCaptureConfig) error {
	if err := h.driver.StartCapture(cfg, h.onEncodedFrame); err != nil {
		return err
	}
	h.mu.Lock()
	h.capStartedAt = time.Now()
	h.mu.Unlock()
	h.reapplyBitrate()
	// 等待期结束后再算一次，让纯 WebSocket 会话离开起步码率；采集已停时 apply 会直接返回。
	time.AfterFunc(remoteRTCGrace+100*time.Millisecond, h.applyAdaptiveBitrateKbps)
	return nil
}

// updateDriverCapture 更新采集参数并重算码率：用户调高上限时 GCC 估计可能早已稳定、不会再回调；
// macOS 驱动更新参数时还可能在内部重启采集。
func (h *nativeRemoteHost) updateDriverCapture(cfg nativeCaptureConfig) error {
	err := h.driver.UpdateCapture(cfg)
	h.reapplyBitrate()
	return err
}

// reapplyBitrate 跳过防抖，按当前会话状态立即重新下发一次编码码率。
// 这次补发也不占用防抖窗口：否则紧随其后的 GCC 降速会被丢弃，刚建连时正好最需要它。
func (h *nativeRemoteHost) reapplyBitrate() {
	h.mu.Lock()
	h.lastAdaptKbps = 0
	h.mu.Unlock()
	h.applyAdaptiveBitrateKbps()
	h.mu.Lock()
	h.lastAdaptAt = time.Time{}
	h.mu.Unlock()
}

func (h *nativeRemoteHost) applyAdaptiveBitrateKbps() {
	h.mu.Lock()
	if !h.capActive || (h.capCfg.Codec != "h264" && h.capCfg.Codec != "h265") {
		h.mu.Unlock()
		return
	}
	maxKbps := h.capCfg.MaxMbps * 1000
	if maxKbps <= 0 {
		maxKbps = 12000
	}
	minBWE := 0
	hasPeer := false
	for _, s := range h.sessions {
		p := s.getRTCPeer()
		hasPeer = hasPeer || p != nil
		if p != nil && p.connected.Load() {
			k := p.CurrentBWEKbps()
			if k > 0 && (minBWE == 0 || k < minBWE) {
				minBWE = k
			}
		}
	}
	if minBWE <= 0 {
		// 还有 WebRTC 在协商或短暂断开，或采集刚启动、尚在等建连：保持当前码率。
		// 等待期过后仍没有任何 peer，说明画面走 WebSocket，它没有带宽估计，按用户上限出流。
		if hasPeer || time.Since(h.capStartedAt) < remoteRTCGrace {
			h.mu.Unlock()
			return
		}
		minBWE = maxKbps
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
		small := diff*100 < prev*12 && diff < 500
		wait := remoteAdaptDebounce - now.Sub(h.lastAdaptAt)
		if small || wait > 0 {
			// 窗口内的变化延后再算，不能丢：GCC 估计稳定后不会再回调，丢掉的若是一次降速，
			// 编码器会按旧码率一直超发。多次变化只排一个定时器，届时读取最新估计值。
			if !small && !h.adaptPending {
				h.adaptPending = true
				time.AfterFunc(wait, func() {
					h.mu.Lock()
					h.adaptPending = false
					h.mu.Unlock()
					h.applyAdaptiveBitrateKbps()
				})
			}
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
	if port < 0 {
		port = remoteDirectPort
	}
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		h.mu.Unlock()
		return "", fmt.Errorf("监听本地远程服务端口 %d 失败: %w", port, err)
	}
	code := randomTempCode6()
	h.accessToken = code
	h.sessionCookie = "sr_rem_sess_" + randomHexToken(4)
	h.viewerTokens = map[string]*remoteViewerToken{}
	h.tickets = map[string]time.Time{}
	h.origDisplayModes = map[string]nativeDisplayMode{}
	h.modesCache = map[string]cachedDisplayModes{}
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
	mux.HandleFunc("/api/files/upload", h.handleFileUpload)
	mux.HandleFunc("/api/files/list", h.handleFileList)
	mux.HandleFunc("/api/files/download", h.handleFileDownload)
	mux.HandleFunc("/sr-host-op", h.handleHostOp)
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
	go cleanupStaleRemoteUploadTemps()
	log.Printf("native-remote: started built-in %s host on %s (zero external deps)", h.driver.Platform(), ln.Addr().String())
	return code, nil
}

// Stop 停止远程服务并通知对方「稍后会恢复」（1001），对方会自动重连。用于更新、重启、退出。
func (h *nativeRemoteHost) Stop() { h.stopWithNotice(websocket.StatusGoingAway, "host stopped") }

// StopDeliberately 用于有人主动关掉远程协助：告诉对方是主动断开（4001），对方不会自动重连。
func (h *nativeRemoteHost) StopDeliberately() { h.stopWithNotice(4001, "remote disabled") }

func (h *nativeRemoteHost) stopWithNotice(code websocket.StatusCode, reason string) {
	h.mu.Lock()
	if !h.running {
		h.mu.Unlock()
		return
	}
	h.running = false
	lock := h.lockOnLastDisconnect
	h.lockOnLastDisconnect = false
	srv := h.srv
	ln := h.ln
	h.srv = nil
	h.ln = nil
	sessions := make([]*nativeViewerSession, 0, len(h.sessions))
	for _, s := range h.sessions {
		s.closed.Store(true)
		sessions = append(sessions, s)
	}
	h.sessions = map[string]*nativeViewerSession{}
	wasCap := h.capActive
	wasAudio := h.audioActive
	clipStop := h.clipStopCh
	clipCancel := h.clipCancel
	h.capActive = false
	h.audioActive = false
	h.clipStopCh = nil
	h.clipCancel = nil
	h.viewerTokens = map[string]*remoteViewerToken{}
	h.tickets = map[string]time.Time{}
	h.lastKeyFrame = nil
	h.mu.Unlock()

	if clipCancel != nil {
		clipCancel()
	}
	if clipStop != nil {
		close(clipStop)
	}
	for _, s := range sessions {
		h.releaseSessionInputs(s)
		if s.onClose != nil {
			go s.onClose()
		}
	}
	h.driver.ReleaseAllInputs()
	h.restoreHostMuteIfNeeded()
	h.restoreOrigDisplayModes()

	if lock {
		h.lockScreenOnExit()
	}
	for _, s := range sessions {
		h.endGrant(s)
	}
	h.notifyAndCloseSessions(sessions, code, reason)
	h.capOpMu.Lock()
	if wasAudio {
		h.driver.StopAudio()
	}
	if wasCap {
		h.driver.StopCapture()
	}
	h.capOpMu.Unlock()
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

// stopNoticeTimeout 是停止远程服务时，等「即将断开」通知送到对方的最长时间。
const stopNoticeTimeout = 800 * time.Millisecond

// notifyAndCloseSessions 同时通知所有正在看画面的人本机要停了，再断开。
// 必须先发通知再取消会话：先取消的话连接直接被掐断，通知发不出去。
func (h *nativeRemoteHost) notifyAndCloseSessions(sessions []*nativeViewerSession, code websocket.StatusCode, reason string) {
	var wg sync.WaitGroup
	for _, s := range sessions {
		if s.conn == nil {
			continue
		}
		wg.Add(1)
		go func(c viewerWSConn) {
			defer wg.Done()
			_ = c.Close(code, reason)
		}(s.conn)
	}
	sent := make(chan struct{})
	go func() { wg.Wait(); close(sent) }()
	select {
	case <-sent:
	case <-time.After(stopNoticeTimeout): // 对方网络不通时不能拖住更新和退出
	}
	for _, s := range sessions {
		s.closeRTCPeer()
		if s.cancel != nil {
			s.cancel()
		}
	}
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

var errNoLiveViewer = errors.New("远程会话已断开，操作未执行")

func (h *nativeRemoteHost) hasLiveViewer() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.running && len(h.sessions) > 0
}

// setHostMuted 静音必须在仍有观看端在线时进行,否则断开时的自动恢复已经执行过,本机会一直静音。
func (h *nativeRemoteHost) setHostMuted(muted bool) error {
	h.hostMuteMu.Lock()
	defer h.hostMuteMu.Unlock()
	if muted && !h.hasLiveViewer() {
		return errNoLiveViewer
	}
	if err := h.driver.SetHostMuted(muted); err != nil {
		return err
	}
	h.mu.Lock()
	h.hostMuted = muted
	h.mu.Unlock()
	return nil
}

// restoreHostMuteIfNeeded 在没有观看端时恢复外放;恢复失败会保留标记,下次断开或停止时重试。
func (h *nativeRemoteHost) restoreHostMuteIfNeeded() {
	h.hostMuteMu.Lock()
	defer h.hostMuteMu.Unlock()
	h.mu.Lock()
	muted := h.hostMuted && !(h.running && len(h.sessions) > 0)
	h.mu.Unlock()
	if !muted {
		return
	}
	if err := h.driver.RestoreHostMute(); err != nil {
		log.Printf("native-remote: restore host mute failed: %v", err)
		return
	}
	h.mu.Lock()
	h.hostMuted = false
	h.mu.Unlock()
}

// restoreOrigDisplayModes 在没有观看端时还原分辨率并移除超级屏。与分辨率 / 超级屏操作共用
// displayOpMu:进行中的切换先完成再还原,之后到达的切换会因没有观看端而被拒绝。
func (h *nativeRemoteHost) restoreOrigDisplayModes() {
	h.displayOpMu.Lock()
	defer h.displayOpMu.Unlock()
	if h.hasLiveViewer() {
		return // 期间已有新的观看端接入,由其断开时还原
	}
	_ = h.driver.DestroyVirtualDisplay()
	h.mu.Lock()
	origModes := h.origDisplayModes
	h.origDisplayModes = map[string]nativeDisplayMode{}
	h.modesCache = map[string]cachedDisplayModes{}
	h.mu.Unlock()
	for dispID, orig := range origModes {
		if orig.Width <= 0 || orig.Height <= 0 {
			continue
		}
		if err := h.driver.SetDisplayMode(dispID, orig.Width, orig.Height, orig.RefreshHz, orig.HiDPI); err != nil {
			log.Printf("native-remote: restore display mode failed (display=%s): %v", dispID, err)
			h.mu.Lock()
			h.origDisplayModes[dispID] = orig // 保留原始分辨率,下次断开时重试
			h.mu.Unlock()
		}
	}
	h.resetMissingActiveDisplay()
}

// resetMissingActiveDisplay 当前显示器已不存在(超级屏被移除)时切回主显示器,避免下次连接采集不到画面。
func (h *nativeRemoteHost) resetMissingActiveDisplay() {
	displays := h.driver.ListDisplays()
	if len(displays) == 0 {
		return
	}
	next := displays[0].ID
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, d := range displays {
		if d.ID == h.activeDispID {
			return
		}
		if d.IsPrimary {
			next = d.ID
		}
	}
	h.activeDispID = next
	h.capCfg.DisplayID = next
}

// injectMouse / injectKey 记录每个会话按住的键,会话结束后逐一释放并拒绝迟到的输入。
func (h *nativeRemoteHost) injectMouse(sess *nativeViewerSession, dispID string, ev nativeMouseEvent) {
	h.inputMu.Lock()
	defer h.inputMu.Unlock()
	if !h.live(sess) {
		return
	}
	switch ev.Kind {
	case "down":
		if sess.heldButtons == nil {
			sess.heldButtons = map[int]nativeMouseEvent{}
		}
		sess.heldButtons[ev.Button] = ev
	case "up":
		delete(sess.heldButtons, ev.Button)
	default:
		for b, held := range sess.heldButtons {
			held.NX, held.NY = ev.NX, ev.NY
			sess.heldButtons[b] = held
		}
	}
	h.driver.InjectMouse(dispID, ev)
}

func (h *nativeRemoteHost) injectKey(sess *nativeViewerSession, ev nativeKeyEvent) {
	h.inputMu.Lock()
	defer h.inputMu.Unlock()
	if !h.live(sess) {
		return
	}
	if ev.Kind == "up" {
		delete(sess.heldKeys, ev.Code)
	} else if ev.Code != "" && len(sess.heldKeys) < 256 {
		if sess.heldKeys == nil {
			sess.heldKeys = map[string]nativeKeyEvent{}
		}
		sess.heldKeys[ev.Code] = ev
	}
	h.driver.InjectKey(ev)
}

// releaseSessionInputs 需在 sess.closed 置位后调用。
func (h *nativeRemoteHost) releaseSessionInputs(sess *nativeViewerSession) {
	h.mu.Lock()
	dispID := h.activeDispID
	h.mu.Unlock()
	h.inputMu.Lock()
	defer h.inputMu.Unlock()
	for _, ev := range sess.heldButtons {
		ev.Kind = "up"
		h.driver.InjectMouse(dispID, ev)
	}
	for code, ev := range sess.heldKeys {
		h.driver.InjectKey(nativeKeyEvent{Kind: "up", Code: code, Key: ev.Key})
	}
	sess.heldButtons, sess.heldKeys = nil, nil
}

func (h *nativeRemoteHost) DisconnectAllSessions() {
	h.mu.Lock()
	// Revoke every viewer token and pending ticket so kicked sessions cannot reconnect with old cookies
	h.viewerTokens = map[string]*remoteViewerToken{}
	h.tickets = map[string]time.Time{}
	sessions := make([]*nativeViewerSession, 0, len(h.sessions))
	for _, s := range h.sessions {
		sessions = append(sessions, s)
	}
	h.mu.Unlock()
	for _, s := range sessions {
		h.removeSessionWithClose(s.id, websocket.StatusCode(4001), "session kicked")
	}
	h.restoreHostMuteIfNeeded()
}

const (
	remoteViewerTokenMaxAge = 24 * time.Hour  // 令牌可用于新连接的最长时间
	remoteViewerTokenGrace  = 3 * time.Minute // 签发后等待首次连接、以及断线后允许重连的时间
	maxRemoteViewerTokens   = 64
)

// remoteViewerToken 是单个观看端的访问令牌状态,由 nativeRemoteHost.mu 保护。
type remoteViewerToken struct {
	issuedAt time.Time
	idleFrom time.Time // 签发时间或最近一次断开的时间
	live     int       // 使用该令牌的在线会话数
	revoked  bool      // 访问策略已变更:仅在现有会话在线期间有效,不可再建立新会话
}

func (h *nativeRemoteHost) tokenExpired(t *remoteViewerToken, now time.Time) bool {
	return t.live == 0 && (t.revoked || now.Sub(t.idleFrom) > h.viewerTokenGrace)
}

func (h *nativeRemoteHost) tokenCanConnect(t *remoteViewerToken, now time.Time) bool {
	return !t.revoked && !h.tokenExpired(t, now) && now.Sub(t.issuedAt) < remoteViewerTokenMaxAge
}

func (h *nativeRemoteHost) issueViewerToken() string {
	tok := randomHexToken(24)
	now := time.Now()
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.viewerTokens == nil {
		h.viewerTokens = map[string]*remoteViewerToken{}
	}
	oldest := ""
	for k, t := range h.viewerTokens {
		if h.tokenExpired(t, now) {
			delete(h.viewerTokens, k)
		} else if t.live == 0 && (oldest == "" || t.idleFrom.Before(h.viewerTokens[oldest].idleFrom)) {
			oldest = k
		}
	}
	if len(h.viewerTokens) >= maxRemoteViewerTokens && oldest != "" {
		delete(h.viewerTokens, oldest)
	}
	h.viewerTokens[tok] = &remoteViewerToken{issuedAt: now, idleFrom: now}
	return tok
}

// requestViewerToken 返回请求携带的有效令牌;forConnect 要求该令牌仍可用于建立新会话。
func (h *nativeRemoteHost) requestViewerToken(r *http.Request, forConnect bool) string {
	now := time.Now()
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, name := range []string{h.sessionCookie, "sr_rem_sess"} {
		if name == "" {
			continue
		}
		c, err := r.Cookie(name)
		if err != nil || c.Value == "" {
			continue
		}
		t, ok := h.viewerTokens[c.Value]
		if !ok {
			continue
		}
		if h.tokenExpired(t, now) {
			delete(h.viewerTokens, c.Value)
			continue
		}
		if forConnect && !h.tokenCanConnect(t, now) {
			continue
		}
		return c.Value
	}
	return ""
}

func (h *nativeRemoteHost) isAuthed(r *http.Request) bool {
	return h.requestViewerToken(r, false) != ""
}

// RevokeViewerAccess 在访问密码或免密策略变更后调用:作废未使用的票据与全部令牌。
// 正在进行的会话不会中断,但断开后必须重新验证。
func (h *nativeRemoteHost) RevokeViewerAccess() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.tickets = map[string]time.Time{}
	for k, t := range h.viewerTokens {
		if t.live == 0 {
			delete(h.viewerTokens, k)
		} else {
			t.revoked = true
		}
	}
}

func (h *nativeRemoteHost) setSessionCookie(w http.ResponseWriter, tok string) {
	h.mu.Lock()
	cookieName := h.sessionCookie
	h.mu.Unlock()
	if cookieName == "" {
		cookieName = "sr_rem_sess"
	}
	http.SetCookie(w, &http.Cookie{
		Name:     cookieName,
		Value:    tok,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
		MaxAge:   int(remoteViewerTokenMaxAge / time.Second),
	})
}

func (h *nativeRemoteHost) handleTokenRedeem(w http.ResponseWriter, r *http.Request) {
	// 新票据绑定这次认证的设备身份，不能被浏览器里的旧 cookie 抢先使用。
	// 只有未挂载策略的旧主机保留已使用票据的页面刷新行为。
	if h.guard == nil {
		if tok := h.requestViewerToken(r, true); tok != "" {
			h.setSessionCookie(w, tok)
			http.Redirect(w, r, "/", http.StatusFound)
			return
		}
	}
	code := strings.TrimSpace(strings.TrimPrefix(r.URL.Path, "/t/"))
	if idx := strings.IndexByte(code, '/'); idx != -1 {
		code = code[:idx]
	}
	ok := h.consumeRedeemTicket(code)
	if !ok && h.guard == nil && r.Header.Get("X-SR-Allow-Direct-Token") == "1" {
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
	tok := h.issueViewerToken()
	if h.guard != nil {
		h.guard.redeem(code, tok)
	}
	h.setSessionCookie(w, tok)
	http.Redirect(w, r, "/", http.StatusFound)
}

func (h *nativeRemoteHost) handleViewerPage(w http.ResponseWriter, r *http.Request) {
	tok := h.requestViewerToken(r, true)
	if tok == "" {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, `<!DOCTYPE html><html><body style="margin:0;background:#0B1622;color:#E2EDF4;font-family:sans-serif;"><script>try{window.parent&&window.parent.postMessage({type:'sr-bridge-error',error:'远程会话未授权或已过期，请重新连接'},'*');}catch(_){}</script></body></html>`)
		return
	}
	h.setSessionCookie(w, tok)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-SR-Native", "1")
	_, _ = w.Write(nativeRemoteViewerHTML)
}

func (h *nativeRemoteHost) cachedModesForDisplay(dispID string) [][3]int {
	now := time.Now()
	h.mu.Lock()
	if c, ok := h.modesCache[dispID]; ok && now.Sub(c.at) < 5*time.Second {
		modes := c.modes
		h.mu.Unlock()
		return modes
	}
	h.mu.Unlock()

	rawModes := h.driver.ListDisplayModes(dispID)
	var modes [][3]int
	if len(rawModes) > 0 {
		modes = make([][3]int, 0, len(rawModes))
		seen := make(map[string]bool, len(rawModes))
		for _, m := range rawModes {
			if m.Width <= 0 || m.Height <= 0 {
				continue
			}
			scale := 1
			if m.HiDPI {
				scale = 2
			}
			k := fmt.Sprintf("%dx%d:%d", m.Width, m.Height, scale)
			if seen[k] {
				continue
			}
			seen[k] = true
			modes = append(modes, [3]int{m.Width, m.Height, scale})
		}
	}
	h.mu.Lock()
	if h.modesCache == nil {
		h.modesCache = map[string]cachedDisplayModes{}
	}
	h.modesCache[dispID] = cachedDisplayModes{at: now, modes: modes}
	h.mu.Unlock()
	return modes
}

func (h *nativeRemoteHost) enrichDisplays(raw []nativeDisplay) []nativeDisplay {
	h.mu.Lock()
	origSnapshot := make(map[string]nativeDisplayMode, len(h.origDisplayModes))
	for k, v := range h.origDisplayModes {
		origSnapshot[k] = v
	}
	h.mu.Unlock()
	out := make([]nativeDisplay, len(raw))
	for i, d := range raw {
		pixW, pixH := d.Width, d.Height
		logW, logH := d.LogWidth, d.LogHeight
		if logW <= 0 || logH <= 0 {
			logW, logH = pixW, pixH
		}
		d.PixelWidth = pixW
		d.PixelHeight = pixH
		if h.driver.Platform() == "windows" {
			// On Windows ChangeDisplaySettingsExW operates on physical pixel modes
			d.Width = pixW
			d.Height = pixH
		} else {
			d.Width = logW
			d.Height = logH
		}
		if orig, ok := origSnapshot[d.ID]; ok && orig.Width > 0 && orig.Height > 0 {
			d.OrigWidth = orig.Width
			d.OrigHeight = orig.Height
		}
		if d.RefreshRate <= 0 {
			d.RefreshRate = d.RefreshHz
		}
		if d.RefreshRate <= 0 {
			d.RefreshRate = 60
		}
		d.Modes = h.cachedModesForDisplay(d.ID)
		out[i] = d
	}
	return out
}

func (h *nativeRemoteHost) handleStatus(w http.ResponseWriter, r *http.Request) {
	viewer, ok := h.requireViewer(w, r, "view")
	if !ok {
		return
	}
	perms := h.driver.CheckPermissions()
	displays := h.enrichDisplays(h.driver.ListDisplays())

	h.mu.Lock()
	activeDisp := h.activeDispID
	if activeDisp == "" && len(displays) > 0 {
		activeDisp = displays[0].ID
		h.activeDispID = activeDisp
	}
	codec := h.capCfg.Codec
	hostMuted := h.hostMuted
	sessList := make([]map[string]any, 0, len(h.sessions))
	for _, s := range h.sessions {
		if h.guard != nil && !viewer.grant.Perms.System && s.viewerToken != viewer.viewerToken {
			continue
		}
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
		"codec":           codec,
		"h265":            h.driver.SupportsH265(),
		"hostMuted":       hostMuted,
		"fileTransfer":    h.guard == nil || viewer.grant.Perms.Files,
		"sessions":        sessList,
	})
}

func (h *nativeRemoteHost) handleHostOp(w http.ResponseWriter, r *http.Request) {
	viewer, ok := h.requireViewer(w, r, "host_op")
	if !ok {
		return
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if !isSameOriginMutatingRequest(r) {
		writeRemoteJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "跨源指令被拒绝"})
		return
	}
	if ct := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type"))); ct != "" && !strings.HasPrefix(ct, "application/json") {
		writeRemoteJSON(w, http.StatusUnsupportedMediaType, map[string]any{"ok": false, "error": "invalid content-type"})
		return
	}
	var req struct {
		Op string `json:"op"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 2048)).Decode(&req); err != nil {
		writeRemoteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "无效的指令格式"})
		return
	}
	if h.guard != nil && !h.permits(viewer, "host_op") {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	switch strings.ToLower(strings.TrimSpace(req.Op)) {
	case "lock":
		if err := h.driver.LockScreen(); err != nil {
			writeRemoteJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeRemoteJSON(w, http.StatusOK, map[string]any{"ok": true, "op": "lock"})
	case "mute":
		if err := h.setHostMuted(true); err != nil {
			status := http.StatusInternalServerError
			if errors.Is(err, errNoLiveViewer) {
				status = http.StatusConflict
			}
			writeRemoteJSON(w, status, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeRemoteJSON(w, http.StatusOK, map[string]any{"ok": true, "op": "mute"})
	case "unmute":
		if err := h.setHostMuted(false); err != nil {
			writeRemoteJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeRemoteJSON(w, http.StatusOK, map[string]any{"ok": true, "op": "unmute"})
	default:
		writeRemoteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "不支持的主机指令"})
	}
}

func (h *nativeRemoteHost) handleDisplays(w http.ResponseWriter, r *http.Request) {
	if !h.requireDisplayViewer(w, r) {
		return
	}
	if r.Method == http.MethodPost {
		if !isSameOriginMutatingRequest(r) {
			writeRemoteJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "跨源请求被拒绝"})
			return
		}
		var req struct {
			Width     int  `json:"width"`
			Height    int  `json:"height"`
			RefreshHz int  `json:"refreshHz"`
			HiDPI     bool `json:"hiDPI"`
			Mirror    bool `json:"mirror"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req); err != nil {
			writeRemoteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "参数格式错误"})
			return
		}
		if req.Width <= 0 || req.Height <= 0 {
			req.Width, req.Height = 1512, 944
		}
		if req.RefreshHz <= 0 {
			req.RefreshHz = 60
		}

		h.displayOpMu.Lock()
		defer h.displayOpMu.Unlock()
		if h.guard != nil && !h.requireDisplayViewer(w, r) {
			return
		}
		if !h.hasLiveViewer() {
			writeRemoteJSON(w, http.StatusConflict, map[string]any{"ok": false, "error": errNoLiveViewer.Error()})
			return
		}
		h.mu.Lock()
		origDisp := h.activeDispID
		h.mu.Unlock()

		vid, err := h.driver.CreateVirtualDisplay(req.Width, req.Height, req.RefreshHz, req.HiDPI, req.Mirror, origDisp)
		if err != nil {
			writeRemoteJSON(w, http.StatusNotImplemented, map[string]any{"ok": false, "error": err.Error()})
			return
		}

		h.mu.Lock()
		h.modesCache = map[string]cachedDisplayModes{}
		h.activeDispID = vid
		capActive := h.capActive
		cfg := h.capCfg
		cfg.DisplayID = vid
		if cfg.MaxWidth < 3840 {
			cfg.MaxWidth = 3840
		}
		if cfg.MaxHeight < 2160 {
			cfg.MaxHeight = 2160
		}
		h.capCfg = cfg
		sessions := make([]*nativeViewerSession, 0, len(h.sessions))
		for _, s := range h.sessions {
			if !s.closed.Load() && s.hasSignalChannel() {
				sessions = append(sessions, s)
			}
		}
		h.mu.Unlock()

		if capActive {
			h.capOpMu.Lock()
			if serr := h.startDriverCapture(cfg); serr != nil {
				h.mu.Lock()
				h.capActive = false
				h.mu.Unlock()
			} else {
				h.mu.Lock()
				orphan := len(h.sessions) == 0 || !h.capActive
				h.mu.Unlock()
				if orphan {
					h.driver.StopCapture()
				}
			}
			h.capOpMu.Unlock()
		}
		for _, s := range sessions {
			go h.sendHello(context.Background(), s)
		}
		scaleTxt := "1x"
		if req.HiDPI {
			scaleTxt = "2x Retina"
		}
		writeRemoteJSON(w, http.StatusOK, map[string]any{
			"ok":        true,
			"displayId": vid,
			"msg":       fmt.Sprintf("已启用 %s 超级屏（%d×%d），断开后自动还原", scaleTxt, req.Width, req.Height),
		})
		return
	}
	if r.Method == http.MethodDelete {
		if !isSameOriginMutatingRequest(r) {
			writeRemoteJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "跨源请求被拒绝"})
			return
		}
		h.displayOpMu.Lock()
		defer h.displayOpMu.Unlock()
		if h.guard != nil && !h.requireDisplayViewer(w, r) {
			return
		}
		if !h.hasLiveViewer() {
			writeRemoteJSON(w, http.StatusConflict, map[string]any{"ok": false, "error": errNoLiveViewer.Error()})
			return
		}
		_ = h.driver.DestroyVirtualDisplay()
		displays := h.driver.ListDisplays()
		nextDisp := ""
		if len(displays) > 0 {
			nextDisp = displays[0].ID
			for _, d := range displays {
				if d.IsPrimary {
					nextDisp = d.ID
					break
				}
			}
		}
		h.mu.Lock()
		h.modesCache = map[string]cachedDisplayModes{}
		h.activeDispID = nextDisp
		capActive := h.capActive
		cfg := h.capCfg
		cfg.DisplayID = nextDisp
		h.capCfg = cfg
		sessions := make([]*nativeViewerSession, 0, len(h.sessions))
		for _, s := range h.sessions {
			if !s.closed.Load() && s.hasSignalChannel() {
				sessions = append(sessions, s)
			}
		}
		h.mu.Unlock()

		if capActive && nextDisp != "" {
			h.capOpMu.Lock()
			if serr := h.startDriverCapture(cfg); serr != nil {
				h.mu.Lock()
				h.capActive = false
				h.mu.Unlock()
			} else {
				h.mu.Lock()
				orphan := len(h.sessions) == 0 || !h.capActive
				h.mu.Unlock()
				if orphan {
					h.driver.StopCapture()
				}
			}
			h.capOpMu.Unlock()
		}
		for _, s := range sessions {
			go h.sendHello(context.Background(), s)
		}
		writeRemoteJSON(w, http.StatusOK, map[string]any{
			"ok":  true,
			"msg": "已关闭超级屏并恢复原始显示",
		})
		return
	}
	displays := h.enrichDisplays(h.driver.ListDisplays())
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
	if !h.requireDisplayViewer(w, r) {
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
		if !isSameOriginMutatingRequest(r) {
			writeRemoteJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "跨源请求被拒绝"})
			return
		}
		var req struct {
			Width     int  `json:"width"`
			Height    int  `json:"height"`
			RefreshHz int  `json:"refreshHz"`
			HiDPI     bool `json:"hiDPI"`
			Restore   bool `json:"restore"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		h.displayOpMu.Lock()
		defer h.displayOpMu.Unlock()
		if h.guard != nil && !h.requireDisplayViewer(w, r) {
			return
		}
		if !h.hasLiveViewer() {
			writeRemoteJSON(w, http.StatusConflict, map[string]any{"ok": false, "error": errNoLiveViewer.Error()})
			return
		}
		var pendingOrig *nativeDisplayMode
		if req.Restore {
			h.mu.Lock()
			orig, ok := h.origDisplayModes[dispID]
			h.mu.Unlock()
			if !ok || orig.Width <= 0 || orig.Height <= 0 {
				writeRemoteJSON(w, http.StatusOK, map[string]any{"ok": true, "msg": "当前已是原始分辨率"})
				return
			}
			req.Width = orig.Width
			req.Height = orig.Height
			req.RefreshHz = orig.RefreshHz
			req.HiDPI = orig.HiDPI
		} else {
			if req.Width < 640 || req.Height < 480 || req.Width > 16384 || req.Height > 16384 {
				writeRemoteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "分辨率参数超出有效范围"})
				return
			}
			// Snapshot original display mode (committed ONLY after SetDisplayMode succeeds)
			h.mu.Lock()
			_, hasOrig := h.origDisplayModes[dispID]
			h.mu.Unlock()
			if !hasOrig {
				for _, d := range h.driver.ListDisplays() {
					if d.ID == dispID {
						snapW, snapH := d.Width, d.Height
						hi := false
						if h.driver.Platform() != "windows" && d.LogWidth > 0 && d.LogHeight > 0 {
							snapW, snapH = d.LogWidth, d.LogHeight
							hi = d.Width > d.LogWidth
						}
						pendingOrig = &nativeDisplayMode{
							Width:     snapW,
							Height:    snapH,
							RefreshHz: d.RefreshHz,
							HiDPI:     hi,
						}
						break
					}
				}
			}
		}
		if err := h.driver.SetDisplayMode(dispID, req.Width, req.Height, req.RefreshHz, req.HiDPI); err != nil {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusInternalServerError)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		h.mu.Lock()
		delete(h.modesCache, dispID)
		if req.Restore {
			delete(h.origDisplayModes, dispID)
		} else if pendingOrig != nil {
			if h.origDisplayModes == nil {
				h.origDisplayModes = map[string]nativeDisplayMode{}
			}
			if _, exists := h.origDisplayModes[dispID]; !exists {
				h.origDisplayModes[dispID] = *pendingOrig
			}
		}
		capActive := h.capActive
		cfg := h.capCfg
		cfg.DisplayID = dispID
		h.capCfg = cfg
		h.activeDispID = dispID
		h.mu.Unlock()
		if capActive {
			h.capOpMu.Lock()
			if err := h.startDriverCapture(cfg); err != nil {
				h.mu.Lock()
				h.capActive = false
				h.mu.Unlock()
			} else {
				h.mu.Lock()
				orphan := len(h.sessions) == 0 || !h.capActive
				h.mu.Unlock()
				if orphan {
					h.driver.StopCapture()
				}
			}
			h.capOpMu.Unlock()
		}
		msg := fmt.Sprintf("已切换分辨率至 %d×%d", req.Width, req.Height)
		if req.Restore {
			msg = fmt.Sprintf("已恢复原始分辨率 %d×%d", req.Width, req.Height)
		}
		writeRemoteJSON(w, http.StatusOK, map[string]any{"ok": true, "msg": msg})
		return
	}
	w.WriteHeader(http.StatusNotFound)
}

func (h *nativeRemoteHost) handleSessionDelete(w http.ResponseWriter, r *http.Request) {
	if _, ok := h.requireViewer(w, r, "host_op"); !ok {
		return
	}
	if r.Method != http.MethodDelete {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if !isSameOriginMutatingRequest(r) {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	sid := strings.TrimSpace(strings.TrimPrefix(r.URL.Path, "/api/sessions/"))
	h.kickSession(sid)
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
}

// kickSession 断开指定会话,并作废其令牌,同一令牌的其他会话一并断开。
func (h *nativeRemoteHost) kickSession(sid string) {
	ids := []string{sid}
	h.mu.Lock()
	if target := h.sessions[sid]; target != nil && target.viewerToken != "" {
		delete(h.viewerTokens, target.viewerToken)
		for id, s := range h.sessions {
			if id != sid && s.viewerToken == target.viewerToken {
				ids = append(ids, id)
			}
		}
	}
	h.mu.Unlock()
	for _, id := range ids {
		h.removeSessionWithClose(id, websocket.StatusCode(4001), "session kicked")
	}
}

// attachSession 登记会话。令牌在升级 WebSocket 期间可能已被作废,需在同一把锁内复核。
func (h *nativeRemoteHost) attachSession(sess *nativeViewerSession) (attached bool) {
	if h.guard != nil {
		// 遮罩中的确认框无法由本机安全操作，不向现有控制方展示新的批准请求。
		h.mu.Lock()
		blocked := h.privacyActive || h.retiring || !h.running
		h.mu.Unlock()
		if blocked || !h.guard.authorize(sess) {
			return false
		}
		defer func() {
			if !attached {
				h.endGrant(sess)
			}
		}()
	}
	if sess.grant.Lock && !h.driver.CanLockScreen() {
		log.Print("native-remote: refusing session: mandatory screen lock unavailable")
		return false
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.running || h.retiring || h.privacyActive || !h.live(sess) {
		return false
	}
	// 黑屏期间只允许一个会话，先占位，再在锁外切换主屏窗口。失败时必须回收。
	if h.guard != nil && sess.grant.Privacy {
		if len(h.sessions) > 0 || !remotePrivacySupported() {
			return false
		}
		h.privacyActive = true
		h.mu.Unlock()
		restore, err := beginRemotePrivacy(h.guard.emergency)
		h.mu.Lock()
		if err != nil {
			h.privacyActive = false
			return false
		}
		sess.restorePrivacy = restore
	}
	if !h.running || !h.live(sess) || (sess.ctx != nil && sess.ctx.Err() != nil) {
		return false
	}
	if sess.viewerToken != "" {
		t := h.viewerTokens[sess.viewerToken]
		if t == nil || !h.tokenCanConnect(t, time.Now()) {
			return false
		}
		t.live++
	}
	h.lockOnLastDisconnect = h.lockOnLastDisconnect || sess.grant.Lock
	h.sessions[sess.id] = sess
	return true
}

func (h *nativeRemoteHost) endGrant(sess *nativeViewerSession) {
	if sess.restorePrivacy != nil {
		sess.restorePrivacy()
		h.mu.Lock()
		h.privacyActive = false
		h.mu.Unlock()
	}
	if h.guard != nil {
		h.guard.ended(sess)
	}
}

func (h *nativeRemoteHost) lockScreenOnExit() {
	if err := h.driver.LockScreen(); err != nil {
		log.Printf("native-remote: disconnect lock failed: %v", err)
	}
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
	return strings.EqualFold(u.Host, r.Host)
}

// 浏览器从 WS 建连时就开始检测断线。审批期间仅发送等待状态，不发送桌面信息。
func (h *nativeRemoteHost) attachWSSession(sess *nativeViewerSession) bool {
	if h.guard == nil {
		return h.attachSession(sess)
	}
	const interval = 2 * time.Second
	pending := func() bool {
		ctx, cancel := context.WithTimeout(sess.ctx, interval)
		defer cancel()
		if err := sess.conn.Write(ctx, websocket.MessageText, []byte(`{"type":"approval_pending"}`)); err != nil {
			sess.cancel()
			return false
		}
		return true
	}
	if !pending() {
		return false
	}
	stop, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-stop:
				return
			case <-sess.ctx.Done():
				return
			case <-ticker.C:
				if !pending() {
					return
				}
			}
		}
	}()
	attached := h.attachSession(sess)
	close(stop)
	<-done
	if attached && sess.ctx.Err() != nil {
		h.removeSession(sess.id)
		return false
	}
	return attached
}

func (h *nativeRemoteHost) handleWS(w http.ResponseWriter, r *http.Request) {
	tok := h.requestViewerToken(r, true)
	if tok == "" {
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

	// Prefer authoritative X-Real-IP set by newRemoteHostHTTPHandler before X-Forwarded-For
	// (prevents httputil.ReverseProxy injecting "yamux" from clobbering the viewer's real IP).
	peer := strings.TrimSpace(r.Header.Get("X-Real-IP"))
	if peer == "" {
		peer = strings.TrimSpace(r.Header.Get("X-Forwarded-For"))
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
		ctx:        sctx,
		cancel:     cancel,
		sendCh:     make(chan []byte, 8),
		wantH264:   h.driver.SupportsH264(),

		viewerToken: tok,
	}
	sess.needKeyFrame.Store(true)

	if !h.attachWSSession(sess) {
		cancel()
		_ = conn.Close(websocket.StatusCode(4001), "session revoked")
		return
	}
	h.mu.Lock()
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
				if !ok || !h.live(sess) {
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
		// Re-ensure capture is running in case a previous viewer's StartCapture failed while we joined
		if err := h.ensureCaptureStarted(cfg); err != nil {
			h.sendJSON(sctx, conn, map[string]any{"type": "error", "error": err.Error()})
			return
		}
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

// AddExternalWebSession registers a direct browser WebRTC session signaled over sr-signal
// (no local loopback WS required; signaling callbacks flow through extSendJSON).
func (h *nativeRemoteHost) AddExternalWebSession(parentCtx context.Context, peer string, extSendJSON func(any), onClose func()) (*nativeViewerSession, error) {
	sctx, cancel := context.WithCancel(parentCtx)
	sess := &nativeViewerSession{
		id:          "web-" + randomHexToken(6),
		peer:        peer,
		remoteAddr:  peer,
		extSendJSON: extSendJSON,
		onClose:     onClose,
		ctx:         sctx,
		cancel:      cancel,
		sendCh:      nil, // WebRTC-only external session; never queue WS binary frames
		wantH264:    h.driver.SupportsH264(),
	}
	sess.needKeyFrame.Store(true)

	if !h.attachSession(sess) {
		cancel()
		return nil, errors.New("远程服务未开启")
	}
	h.mu.Lock()
	activeDisp := h.activeDispID
	cfg := h.capCfg
	if activeDisp != "" {
		cfg.DisplayID = activeDisp
	}
	h.mu.Unlock()

	if err := h.ensureCaptureStarted(cfg); err != nil {
		h.removeSession(sess.id)
		return nil, err
	}
	h.driver.ForceKeyFrame()
	return sess, nil
}

// ServeAuthenticatedRelayWS binds an already-authenticated 443 WSS relay connection directly
// into the native remote host capture/input loop for mobile browsers behind strict symmetric NATs.
func (h *nativeRemoteHost) ServeAuthenticatedRelayWS(parentCtx context.Context, conn viewerWSConn, peer string) {
	conn.SetReadLimit(2 << 20)
	sctx, cancel := context.WithCancel(parentCtx)
	sess := &nativeViewerSession{
		id:         "rws-" + randomHexToken(6),
		peer:       peer,
		remoteAddr: peer,
		conn:       conn,
		ctx:        sctx,
		cancel:     cancel,
		sendCh:     make(chan []byte, 8),
		wantH264:   false, // 443 WSS mobile fallback uses adaptive JPEG/Tile frames for instant decode on iOS/Android
	}
	sess.needKeyFrame.Store(true)

	if !h.attachSession(sess) {
		cancel()
		_ = conn.Close(websocket.StatusGoingAway, "host stopped")
		return
	}
	h.mu.Lock()
	activeDisp := h.activeDispID
	// If no other WebRTC H.264/H.265 viewer is connected, start directly in JPEG 30fps for low-overhead 443 relay
	hasOtherRTC := false
	for id, other := range h.sessions {
		if id == sess.id || other.closed.Load() {
			continue
		}
		if p := other.getRTCPeer(); p != nil && p.connected.Load() {
			hasOtherRTC = true
			break
		}
	}
	if !hasOtherRTC {
		h.capCfg.Codec = "jpeg"
		if h.capCfg.FPS > 30 || h.capCfg.FPS <= 0 {
			h.capCfg.FPS = 30
		}
		h.lastKeyFrame = nil
	}
	cfg := h.capCfg
	if activeDisp != "" {
		cfg.DisplayID = activeDisp
	}
	h.mu.Unlock()

	defer h.removeSession(sess.id)

	h.sendHello(sctx, sess)

	go func() {
		for {
			select {
			case <-sctx.Done():
				return
			case pkt, ok := <-sess.sendCh:
				if !ok || !h.live(sess) {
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

	if err := h.ensureCaptureStarted(cfg); err != nil {
		h.sendJSON(sctx, conn, map[string]any{"type": "error", "error": err.Error()})
		return
	}
	h.driver.ForceKeyFrame()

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
	h.capOpMu.Lock()
	defer h.capOpMu.Unlock()

	h.mu.Lock()
	if len(h.sessions) == 0 {
		h.mu.Unlock()
		return nil
	}
	startAudio := !h.audioActive && h.anyPermittedLocked("audio")
	startCapture := !h.capActive
	if startCapture {
		h.capActive = true
		h.capCfg = cfg
	} else {
		cfg = h.capCfg
	}
	h.mu.Unlock()

	// ScreenCaptureKit 在创建采集流时确定是否采集音频。
	if startAudio {
		if err := h.driver.StartAudio(h.onAudioFrame); err != nil {
			log.Printf("native-remote: system audio unavailable (%v) — continuing video-only", err)
		} else {
			h.mu.Lock()
			h.audioActive = h.capActive && h.anyPermittedLocked("audio")
			active := h.audioActive
			h.mu.Unlock()
			if !active {
				h.driver.StopAudio()
			} else if h.driver.Platform() == "macos" {
				startCapture = true
			}
		}
	}
	if startCapture {
		if err := h.startDriverCapture(cfg); err != nil {
			h.mu.Lock()
			h.capActive = false
			h.mu.Unlock()
			return err
		}
		h.mu.Lock()
		orphan := len(h.sessions) == 0 || !h.capActive
		h.mu.Unlock()
		if orphan {
			h.driver.StopCapture()
			return nil
		}
	}
	h.startClipboardWatcher()
	return nil
}

func (h *nativeRemoteHost) startClipboardWatcher() {
	h.mu.Lock()
	if h.clipStopCh != nil || !h.anyPermittedLocked("clipboard") {
		h.mu.Unlock()
		return
	}
	ch := make(chan struct{})
	cctx, ccancel := context.WithCancel(context.Background())
	h.clipStopCh = ch
	h.clipCancel = ccancel
	h.mu.Unlock()

	go func(stopCh <-chan struct{}, clipCtx context.Context) {
		// Initialize baseline clipboard outside h.mu under dedicated clipMu
		h.clipMu.Lock()
		h.lastClipText = h.driver.GetClipboard()
		h.clipMu.Unlock()

		ticker := time.NewTicker(450 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-stopCh:
				return
			case <-ticker.C:
			}
			h.clipMu.Lock()
			cur := h.driver.GetClipboard()
			if cur == "" || len(cur) > 256*1024 || cur == h.lastClipText {
				h.clipMu.Unlock()
				continue
			}
			h.lastClipText = cur
			h.clipMu.Unlock()

			h.mu.Lock()
			targets := make([]*nativeViewerSession, 0, len(h.sessions))
			for _, s := range h.sessions {
				if h.permits(s, "clipboard") {
					targets = append(targets, s)
				}
			}
			h.mu.Unlock()
			if len(targets) == 0 {
				continue
			}

			payload := map[string]any{"type": "clipboard", "text": cur}
			for _, s := range targets {
				if !h.permits(s, "clipboard") {
					continue
				}
				if p := s.getRTCPeer(); p != nil && p.SendCtrlJSON(payload) {
					continue
				}
				if s.hasSignalChannel() {
					h.sendSessionJSON(clipCtx, s, payload)
				}
			}
		}
	}(ch, cctx)
}

func (h *nativeRemoteHost) hasOtherNonH265Session(excludeSID string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	for id, s := range h.sessions {
		if id == excludeSID || s.closed.Load() {
			continue
		}
		p := s.getRTCPeer()
		if p == nil || !p.connected.Load() || p.videoCodec != remoteCodecH265 {
			return true
		}
	}
	return false
}

// reconcileCaptureCodec keeps the host's hardware encoder aligned with active CONNECTED WebRTC peers
// (H.265 only when every active session has a connected H.265 peer, otherwise H.264 unless explicitly JPEG).
func (h *nativeRemoteHost) reconcileCaptureCodec() {
	h.mu.Lock()
	if !h.capActive {
		h.mu.Unlock()
		return
	}
	h265Peers := 0
	h264Peers := 0
	nonRTCPeers := 0
	var downgradeH265 []*nativeViewerSession
	for _, s := range h.sessions {
		if s.closed.Load() {
			continue
		}
		if p := s.getRTCPeer(); p != nil && p.connected.Load() {
			if p.videoCodec == remoteCodecH265 {
				h265Peers++
				downgradeH265 = append(downgradeH265, s)
			} else {
				h264Peers++
			}
		} else {
			nonRTCPeers++
		}
	}
	// If explicitly in JPEG mode with no connected WebRTC video peers, stay in JPEG;
	// if all active sessions connected over WebRTC, automatically promote back out of JPEG.
	if h.capCfg.Codec == "jpeg" && (h265Peers+h264Peers == 0 || nonRTCPeers > 0) {
		h.mu.Unlock()
		return
	}
	wantCodec := h.capCfg.Codec
	if h265Peers > 0 && h264Peers == 0 && nonRTCPeers == 0 && h.driver.SupportsH265() {
		wantCodec = "h265"
	} else if h.driver.SupportsH264() {
		wantCodec = "h264"
	}
	changed := wantCodec != h.capCfg.Codec
	if changed {
		h.capCfg.Codec = wantCodec
		h.codecSwitchedAt = time.Now()
		h.lastKeyFrame = nil
		h.lastAdaptKbps = 0
	}
	cfg := h.capCfg
	h.mu.Unlock()

	if changed {
		log.Printf("native-remote: switching host encoder to %s (h265Peers=%d h264Peers=%d nonRTC=%d)", wantCodec, h265Peers, h264Peers, nonRTCPeers)
		_ = h.updateDriverCapture(cfg)
		h.driver.ForceKeyFrame()
		// If multi-viewer or capability change forced downgrade H.265 -> H.264, notify connected H.265 peers cleanly
		if wantCodec == "h264" && len(downgradeH265) > 0 {
			iceServers := h.getICEServers()
			for _, s := range downgradeH265 {
				if p := s.getRTCPeer(); p != nil && p.videoCodec == remoteCodecH265 && p.renegotSent.CompareAndSwap(false, true) && s.hasSignalChannel() {
					go h.sendSessionJSON(context.Background(), s, map[string]any{
						"type":       "rtc_renegotiate",
						"codec":      "h264",
						"iceServers": iceServers,
					})
				}
			}
		}
	}
}

func (h *nativeRemoteHost) onAudioFrame(a nativeAudioFrame) {
	if len(a.Data) == 0 {
		return
	}
	h.mu.Lock()
	targets := make([]*nativeViewerSession, 0, len(h.sessions))
	for _, s := range h.sessions {
		if h.permits(s, "audio") {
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
	h.removeSessionWithClose(sid, websocket.StatusNormalClosure, "closed")
}

func (h *nativeRemoteHost) removeSessionWithClose(sid string, closeCode websocket.StatusCode, closeReason string) {
	h.mu.Lock()
	sess, ok := h.sessions[sid]
	if !ok {
		h.mu.Unlock()
		return
	}
	sess.closed.Store(true)
	delete(h.sessions, sid)
	if t := h.viewerTokens[sess.viewerToken]; t != nil {
		t.live--
		t.idleFrom = time.Now()
		if h.tokenExpired(t, t.idleFrom) {
			delete(h.viewerTokens, sess.viewerToken)
		}
	}
	stopCap := len(h.sessions) == 0 && h.capActive
	stopAudio := h.audioActive && !h.anyPermittedLocked("audio")
	noMoreSessions := len(h.sessions) == 0
	autoLock := noMoreSessions && (h.lockOnLastDisconnect || sess.autoLockOnDisconnect.Load())
	if noMoreSessions {
		h.lockOnLastDisconnect = false
		h.retiring = true
	}
	var clipStop chan struct{}
	var clipCancel context.CancelFunc
	if h.clipStopCh != nil && !h.anyPermittedLocked("clipboard") {
		clipStop = h.clipStopCh
		clipCancel = h.clipCancel
		h.clipStopCh = nil
		h.clipCancel = nil
	}
	if noMoreSessions {
		h.capActive = false
		h.capCfg.Codec = "h264"
		h.lastKeyFrame = nil
		h.lastAdaptKbps = 0
	}
	if stopAudio {
		h.audioActive = false
	}
	h.mu.Unlock()

	if clipCancel != nil {
		clipCancel()
	}
	if clipStop != nil {
		close(clipStop)
	}
	h.releaseSessionInputs(sess)
	sess.closeRTCPeer()
	if sess.onClose != nil {
		go sess.onClose()
	}
	// Flush RFC 6455 close frame BEFORE canceling sctx (otherwise coder/websocket aborts TCP
	// before writing 4001), and do it asynchronously so a blackholed peer cannot block DisconnectAllSessions.
	go func(c viewerWSConn, cancel context.CancelFunc) {
		if c != nil {
			_ = c.Close(closeCode, closeReason)
		}
		if cancel != nil {
			cancel()
		}
	}(sess.conn, sess.cancel)
	if noMoreSessions {
		h.driver.ReleaseAllInputs()
		h.restoreHostMuteIfNeeded()
		h.restoreOrigDisplayModes()
	}
	if autoLock {
		h.lockScreenOnExit()
	}
	h.endGrant(sess)
	if stopAudio || stopCap {
		h.capOpMu.Lock()
		if stopAudio {
			h.mu.Lock()
			restarted := h.audioActive
			h.mu.Unlock()
			if !restarted {
				h.driver.StopAudio()
			}
		}
		if stopCap {
			h.driver.StopCapture()
			log.Printf("native-remote: last viewer disconnected — capture & audio stopped (0%% idle CPU)")
		}
		h.capOpMu.Unlock()
	} else {
		h.reconcileCaptureCodec()
	}
	h.reconcileCursorMode()
	if noMoreSessions {
		h.mu.Lock()
		h.retiring = false
		h.mu.Unlock()
	}
}

func (h *nativeRemoteHost) sendJSON(ctx context.Context, conn viewerWSConn, v any) {
	if conn == nil {
		return
	}
	b, err := json.Marshal(v)
	if err != nil {
		return
	}
	wctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	_ = conn.Write(wctx, websocket.MessageText, b)
}

func (h *nativeRemoteHost) sendSessionJSON(ctx context.Context, sess *nativeViewerSession, v any) {
	if !h.live(sess) {
		return
	}
	if sess.extSendJSON != nil {
		sess.extSendJSON(v)
		return
	}
	if sess.conn != nil {
		h.sendJSON(ctx, sess.conn, v)
	}
}

func (h *nativeRemoteHost) buildHelloPayload(sess *nativeViewerSession) map[string]any {
	perms := h.driver.CheckPermissions()
	displays := h.enrichDisplays(h.driver.ListDisplays())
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
	hostMuted := h.hostMuted
	h.mu.Unlock()
	return map[string]any{
		"type":            "hello",
		"engine":          "smartrealm-native",
		"platform":        h.driver.Platform(),
		"displays":        displays,
		"activeDisplayId": activeDisp,
		"accessibility":   perms.Accessibility,
		"screenRecording": perms.ScreenRecording,
		"codec":           codec,
		"webrtc":          h.driver.SupportsH264(),
		"h265":            h.driver.SupportsH265(),
		"audio":           h.permits(sess, "audio"),
		"hostMuted":       hostMuted,
		"fileTransfer":    h.permits(sess, "files"),
		"iceServers":      h.getICEServers(),
	}
}

func (h *nativeRemoteHost) sendHello(ctx context.Context, sess *nativeViewerSession) {
	h.sendSessionJSON(ctx, sess, h.buildHelloPayload(sess))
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
	if h.guard != nil && !h.anyPermittedLocked("view") {
		h.mu.Unlock()
		return
	}
	if f.IsKey && (f.Codec == remoteCodecH264 || f.Codec == remoteCodecJPEG) {
		h.lastKeyFrame = pkt
	}
	capCodec := h.capCfg.Codec
	switchedAt := h.codecSwitchedAt
	targets := make([]*nativeViewerSession, 0, len(h.sessions))
	for _, s := range h.sessions {
		if h.live(s) {
			targets = append(targets, s)
		}
	}
	h.mu.Unlock()

	needForceKey := false
	for _, s := range targets {
		if f.Codec == remoteCodecH264 || f.Codec == remoteCodecH265 {
			if p := s.getRTCPeer(); p != nil && p.connected.Load() {
				if p.videoCodec == f.Codec {
					p.EnqueueFrame(f)
					// Once the browser confirms WebRTC <video> playback, stop sending duplicate WS frames
					if s.rtcVideoActive.Load() {
						continue
					}
				} else if p.videoCodec == remoteCodecH265 && f.Codec == remoteCodecH264 {
					// Ignore brief in-flight H.264 frames during async H.264 -> H.265 encoder switchover;
					// only trigger H.264 renegotiation if hardware HEVC actually became unavailable or switch grace elapsed.
					gracePassed := switchedAt.IsZero() || time.Since(switchedAt) > 900*time.Millisecond
					if (!h.driver.SupportsH265() || capCodec == "h264" || gracePassed) && p.renegotSent.CompareAndSwap(false, true) && s.hasSignalChannel() {
						iceServers := h.getICEServers()
						go h.sendSessionJSON(context.Background(), s, map[string]any{
							"type":       "rtc_renegotiate",
							"codec":      "h264",
							"iceServers": iceServers,
						})
					}
				}
			}
			// External WebRTC-only sessions (conn == nil, sendCh == nil) never consume WS binary frames;
			// skip sendCh so we never trigger an artificial keyframe storm!
			if s.conn == nil || s.sendCh == nil {
				continue
			}
			// Legacy WebCodecs WS fallback only accepts H.264 when the session wants H.264
			if f.Codec == remoteCodecH265 || !s.wantH264 {
				continue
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
		if s.conn == nil || s.sendCh == nil {
			continue
		}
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
		h.sendSessionJSON(ctx, sess, v)
	}
	h.handleControlMessage(ctx, sess, raw, replyWS)
}

func (h *nativeRemoteHost) handleControlMessage(ctx context.Context, sess *nativeViewerSession, raw []byte, reply func(any)) {
	if !h.live(sess) {
		return
	}
	var msg struct {
		Type      string   `json:"type"`
		T         float64  `json:"t"`
		Codecs    []string `json:"codecs"`
		DisplayID string   `json:"displayId"`
		FPS       int      `json:"fps"`
		MaxMbps   int      `json:"maxMbps"`
		Codec     string   `json:"codec"`
		Quality   int      `json:"quality"`
		MaxWidth  int      `json:"maxWidth"`
		MaxHeight int      `json:"maxHeight"`
		// WebRTC signaling over authenticated WS
		SDP                  string          `json:"sdp"`
		Candidate            json.RawMessage `json:"candidate"`
		Active               bool            `json:"active"`
		Enabled              bool            `json:"enabled"`
		AutoLockOnDisconnect *bool           `json:"autoLockOnDisconnect"`
		LocalCursor          bool            `json:"localCursor"`
		// 查看端每 10 秒回传的会话质量，见 native_remote_quality.go
		Q *viewerQualityReport `json:"q"`
		// Mouse / Wheel / Key / Text / Clipboard / HostOp
		Ev     string  `json:"ev"`
		Op     string  `json:"op"`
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

	if !h.permits(sess, msg.Type) {
		return
	}
	switch msg.Type {
	case "quality":
		if p := sess.getRTCPeer(); p != nil && msg.Q != nil {
			p.quality.viewer.add(*msg.Q)
		}
		return
	case "ping":
		reply(map[string]any{"type": "pong", "t": msg.T})
	case "rtc_offer":
		seq := sess.offerSeq.Add(1)
		// Immediately close any previous RTCPeer so incoming trickle ICE for the new offer buffers in pendingRTCICE
		sess.closeRTCPeer()
		sessCtx := ctx
		if sess.ctx != nil {
			sessCtx = sess.ctx
		}
		go func(sdp string, codecPref string, offerSeq uint64) {
			ansSDP, negCodec, err := h.startWebRTCPeer(sessCtx, sess, sdp, codecPref, offerSeq)
			if err != nil {
				if errors.Is(err, errStaleRTCOffer) {
					return
				}
				log.Printf("native-remote: rtc_offer failed (sid=%s): %v", sess.id, err)
				h.sendSessionJSON(ctx, sess, map[string]any{"type": "rtc_error", "error": err.Error()})
				return
			}
			if sess.offerSeq.Load() != offerSeq {
				return
			}
			h.sendSessionJSON(ctx, sess, map[string]any{"type": "rtc_answer", "sdp": ansSDP, "codec": negCodec})
		}(msg.SDP, msg.Codec, seq)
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
		sess.localCursor.Store(msg.LocalCursor)
		h.mu.Lock()
		cfg := h.capCfg
		if msg.FPS > 0 {
			cfg.FPS = msg.FPS
		}
		if msg.MaxMbps > 0 {
			cfg.MaxMbps = msg.MaxMbps
		}
		if h.driver.SupportsH264() {
			// Preserve active H.265 stream for multi-viewer / reconnect until WebRTC negotiation reconciles codec
			if !supportsH264 {
				if cfg.Codec != "jpeg" {
					cfg.Codec = "jpeg"
					h.lastKeyFrame = nil
				}
			} else if cfg.Codec == "jpeg" || cfg.Codec == "" {
				cfg.Codec = "h264"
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
		_ = h.updateDriverCapture(cfg)
		h.reconcileCursorMode()
		h.driver.ForceKeyFrame()
	case "config":
		h.mu.Lock()
		cfg := h.capCfg
		needRestart := false
		if msg.DisplayID != "" && msg.DisplayID != h.activeDispID && h.permits(sess, "host_op") {
			h.activeDispID = msg.DisplayID
			cfg.DisplayID = msg.DisplayID
			needRestart = true
		}
		if msg.FPS > 0 {
			fps := msg.FPS
			if fps > 120 {
				fps = 120
			}
			cfg.FPS = fps
		}
		if msg.MaxMbps > 0 && msg.MaxMbps <= 60 {
			cfg.MaxMbps = msg.MaxMbps
		}
		if msg.Quality >= 45 && msg.Quality <= 95 {
			cfg.Quality = msg.Quality
		}
		if msg.AutoLockOnDisconnect != nil && h.permits(sess, "host_op") {
			sess.autoLockOnDisconnect.Store(*msg.AutoLockOnDisconnect)
		}
		if msg.Codec == "h265" || msg.Codec == "h264" || msg.Codec == "jpeg" {
			want := msg.Codec
			if want == "h265" && !h.driver.SupportsH265() {
				want = "h264"
			}
			if (want == "h264" || want == "h265") && !h.driver.SupportsH264() {
				want = "jpeg"
			}
			if cfg.Codec != want {
				cfg.Codec = want
				h.codecSwitchedAt = time.Now()
				h.lastKeyFrame = nil
			}
			if want == "jpeg" {
				sess.rtcVideoActive.Store(false)
			}
		}
		h.capCfg = cfg
		h.lastAdaptKbps = 0
		h.mu.Unlock()
		if needRestart {
			h.capOpMu.Lock()
			if err := h.startDriverCapture(cfg); err != nil {
				h.mu.Lock()
				h.capActive = false
				h.mu.Unlock()
			} else {
				h.mu.Lock()
				orphan := len(h.sessions) == 0 || !h.capActive
				h.mu.Unlock()
				if orphan {
					h.driver.StopCapture()
				}
			}
			h.capOpMu.Unlock()
			h.sendHello(ctx, sess)
		} else {
			_ = h.updateDriverCapture(cfg)
			h.driver.ForceKeyFrame()
		}
	case "keyframe":
		h.driver.ForceKeyFrame()
	case "mouse":
		h.mu.Lock()
		dispID := h.activeDispID
		h.mu.Unlock()
		h.injectMouse(sess, dispID, nativeMouseEvent{
			Kind:   msg.Ev,
			NX:     msg.NX,
			NY:     msg.NY,
			Button: msg.Button,
		})
	case "wheel":
		h.mu.Lock()
		dispID := h.activeDispID
		h.mu.Unlock()
		h.inputMu.Lock()
		defer h.inputMu.Unlock()
		if !h.live(sess) {
			return
		}
		h.driver.InjectWheel(dispID, nativeWheelEvent{
			NX: msg.NX,
			NY: msg.NY,
			DX: msg.DX,
			DY: msg.DY,
		})
	case "key":
		h.injectKey(sess, nativeKeyEvent{
			Kind:  msg.Ev,
			Code:  msg.Code,
			Key:   msg.Key,
			Shift: msg.Shift,
			Ctrl:  msg.Ctrl,
			Alt:   msg.Alt,
			Meta:  msg.Meta,
		})
	case "text":
		h.inputMu.Lock()
		defer h.inputMu.Unlock()
		if h.live(sess) {
			h.driver.InjectText(msg.Text)
		}
	case "clipboard":
		if msg.Text != "" {
			if len(msg.Text) <= 256*1024 {
				h.clipMu.Lock()
				if !h.live(sess) {
					h.clipMu.Unlock()
					return
				}
				h.driver.SetClipboard(msg.Text)
				// Re-read after SetClipboard to capture OS newline normalization and prevent echo loop
				if actual := h.driver.GetClipboard(); actual != "" {
					h.lastClipText = actual
				} else {
					h.lastClipText = msg.Text
				}
				h.clipMu.Unlock()
			}
		} else {
			h.clipMu.Lock()
			txt := h.driver.GetClipboard()
			h.clipMu.Unlock()
			if h.live(sess) {
				reply(map[string]any{"type": "clipboard", "text": txt})
			}
		}
	case "host_op":
		switch strings.ToLower(strings.TrimSpace(msg.Op)) {
		case "lock":
			err := h.driver.LockScreen()
			reply(map[string]any{"type": "host_op_ack", "op": "lock", "ok": err == nil})
		case "mute":
			err := h.setHostMuted(true)
			reply(map[string]any{"type": "host_op_ack", "op": "mute", "ok": err == nil})
		case "unmute":
			err := h.setHostMuted(false)
			reply(map[string]any{"type": "host_op_ack", "op": "unmute", "ok": err == nil})
		}
	}
}
