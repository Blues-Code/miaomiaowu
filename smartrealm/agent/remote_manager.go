package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

const remoteDirectPort = 7444

func sameAccountAuthMessage(targetDeviceID, viewerDeviceID, nonce string) string {
	return "sr-same-acct-v1:" + strings.TrimSpace(targetDeviceID) + ":" + strings.TrimSpace(viewerDeviceID) + ":" + strings.TrimSpace(nonce)
}

type remoteAssistStatus struct {
	Supported         bool     `json:"supported"`
	Installed         bool     `json:"installed"`
	Running           bool     `json:"running"`
	Starting          bool     `json:"starting,omitempty"`
	Stopping          bool     `json:"stopping,omitempty"`
	Downloading       bool     `json:"downloading"`
	URL               string   `json:"url,omitempty"`
	DeviceID          string   `json:"deviceId,omitempty"`
	DeviceCode        string   `json:"deviceCode,omitempty"`
	TempCode          string   `json:"tempCode,omitempty"`
	TempRotatePolicy  string   `json:"tempRotatePolicy,omitempty"` // manual | onstart | hourly
	PermEnabled       bool     `json:"permEnabled,omitempty"`
	HasPermPassword   bool     `json:"hasPermPassword,omitempty"`
	SameAccountNoCode bool     `json:"sameAccountNoCode,omitempty"`
	NeedsPerm         bool     `json:"needsPerm,omitempty"`
	NeedsScreenPerm   bool     `json:"needsScreenPerm,omitempty"`
	NeedsAccessPerm   bool     `json:"needsAccessPerm,omitempty"`
	PermHint          string   `json:"permHint,omitempty"`
	ActiveSessions    int      `json:"activeSessions,omitempty"`
	SessionPeers      []string `json:"sessionPeers,omitempty"`
	PublicReady       bool     `json:"publicReady,omitempty"`
	PublicLastError   string   `json:"publicLastError,omitempty"`
	LastError         string   `json:"lastError,omitempty"`
}

type authFailureState struct {
	count       int
	lockedUntil time.Time
	lastSeen    time.Time
}

type RemoteManager struct {
	mu              sync.Mutex
	cfgPath         string
	cfg             *AgentConfig
	host            *nativeRemoteHost
	running         bool
	starting        bool
	stopping        bool
	remoteURL       string
	tempCode        string
	needsPerm       bool
	needsScreenPerm bool
	needsAccessPerm bool
	permHint        string
	lastErr         string
	hourlyStopCh    chan struct{}
	authFails       map[string]*authFailureState
	authNonces      map[string]time.Time
	webRemotePubKey ed25519.PublicKey
	webRemoteNonces map[string]time.Time
	codeGuard       publicCodeGuard
	peerPubKeyFn    func(deviceID string) (ed25519.PublicKey, bool)
	onStateChange   func()
}

func newRemoteManager(cfgPath string, cfg *AgentConfig) *RemoteManager {
	rm := &RemoteManager{
		cfgPath:         cfgPath,
		cfg:             cfg,
		host:            newNativeRemoteHost(),
		authFails:       map[string]*authFailureState{},
		authNonces:      map[string]time.Time{},
		webRemoteNonces: map[string]time.Time{},
	}
	if cfg != nil && strings.TrimSpace(cfg.WebRemotePubKey) != "" {
		rm.SetWebRemotePubKey(cfg.WebRemotePubKey)
	}
	return rm
}

func (r *RemoteManager) SetWebRemotePubKey(b64 string) {
	b64 = strings.TrimSpace(b64)
	if b64 == "" {
		return
	}
	raw, err := base64.StdEncoding.DecodeString(b64)
	if err != nil || len(raw) != ed25519.PublicKeySize {
		return
	}
	r.mu.Lock()
	r.webRemotePubKey = ed25519.PublicKey(raw)
	r.mu.Unlock()
}

// VerifyWebRemoteTicket verifies a short-lived Ed25519-signed ticket issued by the SmartRealm Web Console
// for an authenticated same-account user, enabling zero-password phone/browser direct WebRTC sessions.
//
// The ticket passes through the signal server, so on its own it would let that server log in. It is therefore
// bound to a key only the browser has (ViewerKey, see newWebTicketSession); unbound tickets of older consoles
// are refused and the person is asked for a code instead.
func (r *RemoteManager) VerifyWebRemoteTicket(clientKey string, t webRemoteTicket) bool {
	deviceID := strings.TrimSpace(t.DeviceID)
	user := strings.TrimSpace(t.User)
	nonce := strings.TrimSpace(t.Nonce)
	sigB64 := strings.TrimSpace(t.Sig)
	exp := t.Exp
	if _, err := pakeDecode(t.ViewerKey, 32); err != nil {
		return false
	}
	if clientKey == "" {
		clientKey = "web"
	}
	if deviceID == "" || user == "" || nonce == "" || sigB64 == "" || exp <= 0 {
		return false
	}

	nowSec := time.Now().Unix()
	if nowSec > exp || exp > nowSec+240 {
		return false
	}

	r.mu.Lock()
	if !r.running || !r.effectiveSameAccountNoCodeLocked() || r.cfg == nil || strings.TrimSpace(r.cfg.DeviceID) == "" {
		r.mu.Unlock()
		return false
	}
	now := time.Now()
	if st := r.authFails[clientKey]; st != nil && now.Before(st.lockedUntil) {
		r.mu.Unlock()
		return false
	}
	pub := r.webRemotePubKey
	hostDeviceID := strings.TrimSpace(r.cfg.DeviceID)
	if len(pub) != ed25519.PublicKeySize || !strings.EqualFold(deviceID, hostDeviceID) {
		r.mu.Unlock()
		return false
	}
	if r.webRemoteNonces == nil {
		r.webRemoteNonces = map[string]time.Time{}
	}
	for k, t := range r.webRemoteNonces {
		if now.After(t) {
			delete(r.webRemoteNonces, k)
		}
	}
	if _, seen := r.webRemoteNonces[nonce]; seen {
		r.mu.Unlock()
		return false
	}
	r.mu.Unlock()

	sig, err := base64.StdEncoding.DecodeString(sigB64)
	if err != nil {
		sig, err = base64.RawURLEncoding.DecodeString(sigB64)
	}
	if err != nil || len(sig) != ed25519.SignatureSize {
		return false
	}
	msg := webRemoteTicketMessage(hostDeviceID, user, exp, nonce, t.ViewerKey)
	if !ed25519.Verify(pub, []byte(msg), sig) {
		r.mu.Lock()
		st := r.authFails[clientKey]
		if st == nil {
			st = &authFailureState{}
			r.authFails[clientKey] = st
		}
		st.count++
		st.lastSeen = time.Now()
		if st.count >= 5 {
			st.lockedUntil = st.lastSeen.Add(60 * time.Second)
			st.count = 0
		}
		r.mu.Unlock()
		return false
	}

	r.mu.Lock()
	if _, seen := r.webRemoteNonces[nonce]; seen {
		r.mu.Unlock()
		return false
	}
	if len(r.webRemoteNonces) >= 512 {
		nowCheck := time.Now()
		for k, t := range r.webRemoteNonces {
			if nowCheck.After(t) {
				delete(r.webRemoteNonces, k)
			}
		}
		if len(r.webRemoteNonces) >= 512 {
			r.mu.Unlock()
			return false
		}
	}
	r.webRemoteNonces[nonce] = time.Unix(exp, 0).Add(30 * time.Second)
	delete(r.authFails, clientKey)
	r.mu.Unlock()
	log.Printf("remote: same-account web Ed25519 ticket verified (user=%s viewer=%s)", user, clientKey)
	return true
}

func (r *RemoteManager) SetSameAccountPeerKeyLookup(fn func(deviceID string) (ed25519.PublicKey, bool)) {
	r.mu.Lock()
	r.peerPubKeyFn = fn
	r.mu.Unlock()
}

func (r *RemoteManager) SetOnStateChange(fn func()) {
	r.mu.Lock()
	r.onStateChange = fn
	r.mu.Unlock()
}

func (r *RemoteManager) notifyStateChange() {
	r.mu.Lock()
	fn := r.onStateChange
	r.mu.Unlock()
	if fn != nil {
		go fn()
	}
}

func (r *RemoteManager) DeviceID() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.cfg == nil {
		return ""
	}
	return strings.TrimSpace(r.cfg.DeviceID)
}

func formatDeviceCode(deviceID string) string {
	id := strings.ToUpper(strings.TrimSpace(deviceID))
	if len(id) > 8 {
		id = id[:8]
	}
	if len(id) == 8 {
		return id[:4] + " " + id[4:]
	}
	return id
}

func (r *RemoteManager) IsSupported() bool {
	return runtime.GOOS == "darwin" || (runtime.GOOS == "windows" && runtime.GOARCH == "amd64")
}

// IsInstalled is always true on supported platforms because the remote engine is built natively into 灵域.
func (r *RemoteManager) IsInstalled() bool {
	return r.IsSupported()
}

func (r *RemoteManager) IsNativeHost() bool {
	return true
}

func (r *RemoteManager) SetICEServerProvider(fn func() []pubSignalICEServer) {
	if r != nil && r.host != nil {
		r.host.SetICEServerProvider(fn)
	}
}

func (r *RemoteManager) BroadcastICEServers(servers []pubSignalICEServer) {
	if r != nil && r.host != nil {
		r.host.BroadcastICEServers(servers)
	}
}

func (r *RemoteManager) legacyRemoteDir() string {
	return filepath.Join(agentDataDir(), "remote")
}

// cleanupLegacyTailRemote stops and removes any leftover third-party TailRemote binary
// from pre-v1.9.0 installations so it can never pop up its English window or tray icon again.
func (r *RemoteManager) cleanupLegacyTailRemote() {
	dir := r.legacyRemoteDir()
	if runtime.GOOS == "darwin" {
		_ = exec.Command("/usr/bin/defaults", "write", "com.reddawn.tailremote", "ConfiguredLoginItem", "-bool", "true").Run()
		_ = exec.Command("/usr/bin/pkill", "-x", "TailRemote").Run()
		if dir != "" {
			legacyApp := filepath.Join(dir, "TailRemote.app")
			if _, err := os.Stat(legacyApp); err == nil {
				_ = os.RemoveAll(legacyApp)
				log.Printf("remote: removed legacy TailRemote.app (%s) — migrated to built-in native engine", legacyApp)
			}
		}
	} else if runtime.GOOS == "windows" {
		cmd := exec.Command("taskkill.exe", "/F", "/IM", "TailRemote.exe")
		hideSubprocessWindow(cmd)
		_ = cmd.Run()
		if dir != "" {
			if _, err := os.Stat(dir); err == nil {
				_ = os.RemoveAll(dir)
				log.Printf("remote: removed legacy Windows TailRemote dir (%s) — migrated to built-in native engine", dir)
			}
		}
	}
}

func (r *RemoteManager) effectiveSameAccountNoCodeLocked() bool {
	if r.host != nil && r.host.guard != nil {
		return r.host.guard.mode() != "off"
	}
	if r.cfg == nil {
		return true
	}
	return r.cfg.effectiveSameAccountNoCode()
}

func (r *RemoteManager) effectiveRotatePolicyLocked() string {
	if r.cfg == nil {
		return "afteruse"
	}
	p := strings.ToLower(strings.TrimSpace(r.cfg.RemoteTempRotatePolicy))
	if p == "afteruse" || p == "onstart" || p == "hourly" || p == "manual" {
		return p
	}
	return "afteruse"
}

func (r *RemoteManager) refreshPermStateLocked() {
	if runtime.GOOS != "darwin" || r.host == nil {
		r.needsScreenPerm = false
		r.needsAccessPerm = false
		r.needsPerm = false
		r.permHint = ""
		return
	}
	p := r.host.CheckPermissions()
	ns := !p.ScreenRecording
	na := !p.Accessibility
	var hint string
	switch {
	case ns && na:
		hint = "请在系统设置中勾选「灵域」的屏幕录制与辅助功能权限"
	case ns:
		hint = "请在系统设置中勾选「灵域」的屏幕录制权限以允许查看画面"
	case na:
		hint = "请在系统设置中勾选「灵域」的辅助功能权限以允许鼠标键盘控制"
	}
	r.needsScreenPerm = ns
	r.needsAccessPerm = na
	r.needsPerm = ns || na
	r.permHint = hint
}

func (r *RemoteManager) Status() remoteAssistStatus {
	r.mu.Lock()
	if r.running {
		r.refreshPermStateLocked()
	}
	st := remoteAssistStatus{
		Supported:         r.IsSupported(),
		Installed:         r.IsInstalled(),
		Running:           r.running,
		Starting:          r.starting,
		Stopping:          r.stopping,
		Downloading:       false,
		URL:               r.remoteURL,
		DeviceID:          r.cfg.DeviceID,
		DeviceCode:        formatDeviceCode(r.cfg.DeviceID),
		TempCode:          r.tempCode,
		TempRotatePolicy:  r.effectiveRotatePolicyLocked(),
		PermEnabled:       r.cfg.RemotePermEnabled && r.cfg.RemotePermHash != "",
		HasPermPassword:   r.cfg.RemotePermHash != "",
		SameAccountNoCode: r.effectiveSameAccountNoCodeLocked(),
		NeedsPerm:         r.needsPerm,
		NeedsScreenPerm:   r.needsScreenPerm,
		NeedsAccessPerm:   r.needsAccessPerm,
		PermHint:          r.permHint,
		LastError:         r.lastErr,
	}
	if r.host != nil && r.host.guard != nil {
		st.SameAccountNoCode = false // 签名挑战只证明设备身份，不等同于已批准。
		if r.host.guard.mode() != "assist" {
			st.TempCode = ""
			st.URL = ""
		}
	}
	r.mu.Unlock()

	if st.Running && r.host != nil {
		cnt, peers := r.host.ActiveSessions()
		st.ActiveSessions = cnt
		st.SessionPeers = peers
	}
	return st
}

// DisconnectAllSessions immediately disconnects all active incoming remote control sessions on this host.
func (r *RemoteManager) DisconnectAllSessions(_ context.Context) error {
	if r.host != nil {
		r.host.DisconnectAllSessions()
	}
	return nil
}

// PublicURLForServer returns what should be reported to the central server heartbeat:
// NEVER reports 127.0.0.1/localhost (prevents cross-device loopback bug when Remote starts before Mesh!).
func (r *RemoteManager) PublicURLForServer(meshIP string) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.running {
		return ""
	}
	ip := strings.TrimSpace(meshIP)
	if ip == "" || ip == "127.0.0.1" || strings.EqualFold(ip, "localhost") {
		return ""
	}
	if (r.host == nil || r.host.guard == nil) && r.effectiveSameAccountNoCodeLocked() && r.tempCode != "" {
		r.remoteURL = buildNativeRemoteURL(ip, r.tempCode)
		return r.remoteURL
	}
	return fmt.Sprintf("http://%s:%d/", ip, remoteDirectPort)
}

// RequireCode returns true when remote connections must verify a temporary or permanent code.
func (r *RemoteManager) RequireCode() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return !r.effectiveSameAccountNoCodeLocked()
}

// IssueAuthNonce mints a single-use 128-bit challenge nonce (30s TTL) for Ed25519 same-account auth.
func (r *RemoteManager) IssueAuthNonce() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.running || !r.effectiveSameAccountNoCodeLocked() {
		return ""
	}
	now := time.Now()
	if r.authNonces == nil {
		r.authNonces = map[string]time.Time{}
	}
	for k, exp := range r.authNonces {
		if now.After(exp) {
			delete(r.authNonces, k)
		}
	}
	if len(r.authNonces) >= 64 {
		for k := range r.authNonces {
			delete(r.authNonces, k)
			if len(r.authNonces) < 48 {
				break
			}
		}
	}
	nonce := randomHexToken(16)
	r.authNonces[nonce] = now.Add(30 * time.Second)
	return nonce
}

// IssueSameAccountMeshTicket issues a single-use 256-bit ticket for an authenticated private Mesh peer
// without touching or burning the 6-char temporary code.
func (r *RemoteManager) IssueSameAccountMeshTicket() (string, bool) {
	if r.host != nil && r.host.guard != nil {
		return "", false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.running || !r.effectiveSameAccountNoCodeLocked() {
		return "", false
	}
	if r.host != nil {
		return r.host.IssueRedeemTicket(), true
	}
	return randomHexToken(32), true
}

// VerifySameAccountProof verifies an Ed25519 challenge-response signature from a peer device
// belonging to the same SmartRealm account (works over both Mesh AND Public WebRTC P2P/443 Relay)
// without touching or burning the 6-char temporary verification code.
func (r *RemoteManager) VerifySameAccountProof(clientKey, viewerDeviceID, nonce, sigB64 string) (string, bool) {
	return r.verifySameAccountProof(clientKey, viewerDeviceID, nonce, sigB64, func(hostDeviceID string) []byte {
		return []byte(sameAccountAuthMessage(hostDeviceID, strings.TrimSpace(viewerDeviceID), strings.TrimSpace(nonce)))
	})
}

// VerifySameAccountProofV2 与 v1 相同,但签名必须绑定到当前加密通道(公网通道只接受此版本)。
func (r *RemoteManager) VerifySameAccountProofV2(clientKey, viewerDeviceID, nonce, sigB64 string, binding []byte) (string, bool) {
	if len(binding) == 0 {
		return "", false
	}
	return r.verifySameAccountProof(clientKey, viewerDeviceID, nonce, sigB64, func(hostDeviceID string) []byte {
		return sameAccountAuthMessageV2(hostDeviceID, viewerDeviceID, nonce, binding)
	})
}

func (r *RemoteManager) verifySameAccountProof(clientKey, viewerDeviceID, nonce, sigB64 string, message func(hostDeviceID string) []byte) (string, bool) {
	viewerDeviceID = strings.TrimSpace(viewerDeviceID)
	nonce = strings.TrimSpace(nonce)
	sigB64 = strings.TrimSpace(sigB64)
	if clientKey == "" {
		clientKey = "default"
	}
	if viewerDeviceID == "" || nonce == "" || sigB64 == "" {
		return "", false
	}

	r.mu.Lock()
	if !r.running || !r.effectiveSameAccountNoCodeLocked() || r.cfg == nil || strings.TrimSpace(r.cfg.DeviceID) == "" {
		r.mu.Unlock()
		return "", false
	}
	now := time.Now()
	if st := r.authFails[clientKey]; st != nil && now.Before(st.lockedUntil) {
		r.mu.Unlock()
		return "", false
	}
	exp, ok := r.authNonces[nonce]
	if !ok || now.After(exp) {
		delete(r.authNonces, nonce)
		r.mu.Unlock()
		return "", false
	}
	// Atomically consume nonce before signature check to prevent any replay
	delete(r.authNonces, nonce)
	hostDeviceID := strings.TrimSpace(r.cfg.DeviceID)
	lookup := r.peerPubKeyFn
	r.mu.Unlock()

	if lookup == nil {
		return "", false
	}
	pub, found := lookup(viewerDeviceID)
	if !found || len(pub) != ed25519.PublicKeySize {
		return "", false
	}
	sig, err := base64.StdEncoding.DecodeString(sigB64)
	if err != nil {
		sig, err = base64.RawURLEncoding.DecodeString(sigB64)
	}
	if err != nil || len(sig) != ed25519.SignatureSize {
		return "", false
	}
	if !ed25519.Verify(pub, message(hostDeviceID), sig) {
		r.mu.Lock()
		st := r.authFails[clientKey]
		if st == nil {
			st = &authFailureState{}
			r.authFails[clientKey] = st
		}
		st.lastSeen = time.Now()
		st.count++
		if st.count >= 5 {
			st.count = 0
			st.lockedUntil = st.lastSeen.Add(60 * time.Second)
		}
		r.mu.Unlock()
		return "", false
	}

	r.mu.Lock()
	delete(r.authFails, clientKey)
	var ticket string
	if r.host != nil {
		ticket = r.host.IssueRedeemTicket()
		r.host.guard.bind(ticket, remoteProof{Device: viewerDeviceID, Key: base64.StdEncoding.EncodeToString(pub), Method: "设备签名"})
	} else {
		ticket = randomHexToken(32)
	}
	r.mu.Unlock()
	log.Printf("remote: same-account Ed25519 passwordless auth succeeded (viewer=%s)", formatDeviceCode(viewerDeviceID))
	return ticket, true
}

func (r *RemoteManager) CurrentTempCode() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.tempCode
}

func (r *RemoteManager) IsRunning() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.running
}

func (r *RemoteManager) IsRequestAuthed(req *http.Request) bool {
	if r == nil || r.host == nil || req == nil {
		return false
	}
	return r.host.isAuthed(req)
}

func hashPermPassword(salt, plain string) string {
	sum := sha256.Sum256([]byte("sr-remote-perm:" + salt + ":" + plain))
	return hex.EncodeToString(sum[:])
}

// SetPermanentPassword updates the salted SHA-256 hash of the unattended permanent password.
func (r *RemoteManager) SetPermanentPassword(enabled bool, plain string) error {
	plain = strings.TrimSpace(plain)
	changed := false
	defer func() {
		if changed && r.host != nil && r.host.guard != nil {
			r.host.guard.disconnect("永久密码已变更")
		}
	}()
	r.mu.Lock()
	defer r.mu.Unlock()
	if plain != "" {
		if len([]rune(plain)) < 6 || len([]rune(plain)) > 24 {
			return errors.New("永久安全密码长度需为 6～24 位")
		}
		var saltRaw [16]byte
		if _, err := rand.Read(saltRaw[:]); err != nil {
			return err
		}
		salt := hex.EncodeToString(saltRaw[:])
		r.cfg.RemotePermSalt = salt
		r.cfg.RemotePermHash = hashPermPassword(salt, plain)
		r.cfg.RemotePermEnabled = enabled
	} else {
		if enabled && r.cfg.RemotePermHash == "" {
			return errors.New("请先设置 6～24 位永久安全密码")
		}
		r.cfg.RemotePermEnabled = enabled
	}
	changed = true
	err := saveConfig(r.cfgPath, r.cfg)
	if r.host != nil {
		r.host.RevokeViewerAccess()
	}
	return err
}

// SetSecurityPolicy saves same-account passwordless toggle and temporary code rotation policy.
func (r *RemoteManager) SetSecurityPolicy(sameAccountNoCode *bool, rotatePolicy string) error {
	r.mu.Lock()
	accessChanged := false
	if sameAccountNoCode != nil {
		v := *sameAccountNoCode
		accessChanged = v != r.effectiveSameAccountNoCodeLocked()
		r.cfg.RemoteSameAccountNoCode = &v
	}
	if p := strings.ToLower(strings.TrimSpace(rotatePolicy)); p == "afteruse" || p == "manual" || p == "onstart" || p == "hourly" {
		r.cfg.RemoteTempRotatePolicy = p
	}
	err := saveConfig(r.cfgPath, r.cfg)
	running := r.running
	if accessChanged && r.host != nil {
		r.host.RevokeViewerAccess()
	}
	r.mu.Unlock()
	if err == nil {
		if running {
			r.restartHourlyRotatorIfNeeded()
		}
		r.notifyStateChange()
	}
	return err
}

// VerifyAccessCode verifies a user-supplied code against the live 6-char TempCode OR
// the salted SHA-256 Permanent Password, with per-client brute-force rate limiting (5 fails -> 60s lock).
// When the temporary code matches, it is atomically rotated immediately (strict burn-after-use),
// and a single-use 256-bit redemption ticket is returned for /t/<ticket>.
func (r *RemoteManager) VerifyAccessCode(clientKey, code string) (redeemTicket string, usedTempCode bool, remaining int, lockedSecs int, ok bool) {
	return r.verifyAccess(clientKey, r.plainCodeCheck(code))
}

// accessCheck 判断观看端是否知道临时码或永久密码,调用时已持有 r.mu。
type accessCheck func() (tempOK, permOK bool)

func (r *RemoteManager) plainCodeCheck(code string) accessCheck {
	code = strings.TrimSpace(code)
	return func() (tempOK, permOK bool) {
		if code == "" {
			return false, false
		}
		// 1. Check 6-char temporary code (case-insensitive)
		if subtle.ConstantTimeCompare([]byte(strings.ToUpper(code)), []byte(strings.ToUpper(r.tempCode))) == 1 {
			return true, false
		}
		// 2. Check permanent password (case-sensitive salted SHA-256)
		if r.cfg.RemotePermEnabled && r.cfg.RemotePermHash != "" {
			cand := hashPermPassword(r.cfg.RemotePermSalt, code)
			permOK = subtle.ConstantTimeCompare([]byte(cand), []byte(r.cfg.RemotePermHash)) == 1
		}
		return false, permOK
	}
}

// verifyAccess 对一次口令校验执行限流、锁定、验证码轮换与发放票据,明文验证码与 PAKE 共用。
func (r *RemoteManager) verifyAccess(clientKey string, check accessCheck) (redeemTicket string, usedTempCode bool, remaining int, lockedSecs int, ok bool) {
	if clientKey == "" {
		clientKey = "default"
	}

	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.running || r.tempCode == "" {
		return "", false, 0, 0, false
	}

	now := time.Now()
	// Periodically prune stale authFails entries and bound map size against key-rotation DoS
	if len(r.authFails) > 64 {
		for k, v := range r.authFails {
			if now.After(v.lockedUntil) && now.Sub(v.lastSeen) > 10*time.Minute {
				delete(r.authFails, k)
			}
		}
		if len(r.authFails) > 512 {
			for k := range r.authFails {
				if k != clientKey {
					delete(r.authFails, k)
					if len(r.authFails) <= 256 {
						break
					}
				}
			}
		}
	}

	st := r.authFails[clientKey]
	if st != nil && now.Before(st.lockedUntil) {
		secs := int(time.Until(st.lockedUntil).Seconds())
		if secs < 1 {
			secs = 1
		}
		return "", false, 0, secs, false
	}

	matchedTemp, matchedPerm := check()
	if r.host != nil && r.host.guard != nil {
		switch r.host.guard.mode() {
		case "assist":
		case "unattended":
			matchedTemp = false
		default:
			return "", false, 0, 0, false
		}
	}
	matched := matchedTemp || matchedPerm

	if matched {
		delete(r.authFails, clientKey)
		rotated := false
		// When rotate policy is "afteruse" (default), immediately burn & reset tempCode to a brand-new 6-char code.
		// When user explicitly chose manual/onstart/hourly, honor their setting instead of silently destroying the code.
		if matchedTemp && r.effectiveRotatePolicyLocked() == "afteruse" {
			oldCode := r.tempCode
			var newCode string
			if r.host != nil {
				newCode = r.host.RotateToken()
			} else {
				for i := 0; i < 8; i++ {
					newCode = randomTempCode6()
					if newCode != oldCode {
						break
					}
				}
			}
			r.tempCode = newCode
			if r.remoteURL != "" {
				if idx := strings.Index(r.remoteURL, "/t/"); idx > 0 {
					r.remoteURL = r.remoteURL[:idx] + "/t/" + newCode
				}
			}
			rotated = true
			log.Printf("remote: temporary code atomically rotated to a new code after verification")
		}
		ticket := ""
		if r.host != nil {
			ticket = r.host.IssueRedeemTicket()
			method := "临时验证码"
			if !matchedTemp {
				method = "永久密码"
			}
			r.host.guard.bind(ticket, remoteProof{Method: method, Password: matchedPerm && !matchedTemp})
		} else {
			ticket = randomHexToken(32)
		}
		if rotated {
			if fn := r.onStateChange; fn != nil {
				go fn()
			}
		}
		return ticket, matchedTemp, 5, 0, true
	}

	if st == nil {
		st = &authFailureState{}
		r.authFails[clientKey] = st
	}
	st.lastSeen = now
	st.count++
	if st.count >= 5 {
		st.count = 0
		st.lockedUntil = now.Add(60 * time.Second)
		return "", false, 0, 60, false
	}
	return "", false, 5 - st.count, 0, false
}

const (
	publicCodeFreeFails  = 10               // 低于此累计失败数不减速
	publicCodeFailDecay  = 30 * time.Second // 每 30 秒消退一次失败计数
	publicCodeMaxTracked = 80
)

// publicCodeMaxDelay 必须小于观看端 /sr-auth 的 10 秒请求超时;测试中会缩短。
var publicCodeMaxDelay = 6 * time.Second

// publicCodeGuard 对来自公网的验证码尝试做全局减速。攻击者更换 IP 可以绕过单 IP 锁定,
// 因此按全局失败次数逐步增加每次校验的等待时间,并限制同一来源同时只能有一次校验。
// 只减速、从不拒绝:机主输入正确验证码最多多等几秒,不会被他人锁在门外;同账号免密不受影响。
type publicCodeGuard struct {
	mu       sync.Mutex
	fails    int
	decayAt  time.Time
	inFlight map[string]bool
}

func (g *publicCodeGuard) decayLocked(now time.Time) {
	if n := int(now.Sub(g.decayAt) / publicCodeFailDecay); n > 0 {
		g.fails = max(0, g.fails-n)
		g.decayAt = g.decayAt.Add(time.Duration(n) * publicCodeFailDecay)
	}
}

func (g *publicCodeGuard) delayLocked() time.Duration {
	over := g.fails - publicCodeFreeFails
	if over <= 0 {
		return 0
	}
	return min(publicCodeMaxDelay, publicCodeMaxDelay*time.Duration(over)/20)
}

func (g *publicCodeGuard) recordFailure() {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := time.Now()
	if g.fails == 0 {
		g.decayAt = now
	}
	g.decayLocked(now)
	g.fails = min(g.fails+1, publicCodeMaxTracked)
}

// publicClientKey 归一化公网来源,IPv6 按 /64 归并,避免用户自行更换后缀绕过锁定。
func publicClientKey(viewerIP string) string {
	viewerIP = strings.TrimSpace(viewerIP)
	ip := net.ParseIP(viewerIP)
	if ip == nil || ip.To4() != nil {
		return viewerIP
	}
	return ip.Mask(net.CIDRMask(64, 128)).String() + "/64"
}

const errPlainCodeRefused = "您使用的灵域版本过旧，已不支持验证码登录，请更新客户端或刷新网页后重试"

// accessAttempt 是一次公网口令校验的结果。
type accessAttempt struct {
	ticket     string
	remaining  int
	lockedSecs int
	busy       bool // 同一来源已有一次校验正在进行,本次未比对
	expired    bool // PAKE 会话不存在或已过期,本次未比对
	ok         bool
}

func (a accessAttempt) message() string {
	switch {
	case a.expired:
		return "验证已超时，请重试"
	case a.busy:
		return "上一次验证尚未完成，请稍候再试"
	case a.lockedSecs > 0:
		return fmt.Sprintf("验证码连续错误过多，请 %d 秒后重试", a.lockedSecs)
	}
	return fmt.Sprintf("验证码错误，还可尝试 %d 次", a.remaining)
}

func (r *RemoteManager) verifyPublicAccess(ctx context.Context, viewerIP string, hasInput bool, check accessCheck) accessAttempt {
	key := publicClientKey(viewerIP)
	g := &r.codeGuard
	g.mu.Lock()
	if g.inFlight[key] {
		g.mu.Unlock()
		return accessAttempt{busy: true}
	}
	if g.inFlight == nil {
		g.inFlight = map[string]bool{}
	}
	g.inFlight[key] = true
	g.decayLocked(time.Now())
	delay := g.delayLocked()
	g.mu.Unlock()
	defer func() {
		g.mu.Lock()
		delete(g.inFlight, key)
		g.mu.Unlock()
	}()

	if delay > 0 {
		t := time.NewTimer(delay)
		defer t.Stop()
		select {
		case <-t.C:
		case <-ctx.Done():
			return accessAttempt{busy: true}
		}
	}
	ticket, _, remaining, lockedSecs, ok := r.verifyAccess(key, check)
	// 已处于锁定期的重试没有真正比对验证码,不计入全局失败
	if !ok && hasInput && (lockedSecs == 0 || lockedSecs == 60) {
		g.recordFailure()
	}
	return accessAttempt{ticket: ticket, remaining: remaining, lockedSecs: lockedSecs, ok: ok}
}

func (r *RemoteManager) setErr(err error) {
	r.mu.Lock()
	if err != nil {
		r.lastErr = err.Error()
	} else {
		r.lastErr = ""
	}
	r.mu.Unlock()
}

func (r *RemoteManager) EnsureInstalled(_ context.Context) error {
	if !r.IsSupported() {
		return fmt.Errorf("当前平台 (%s/%s) 暂不支持内置远程被控", runtime.GOOS, runtime.GOARCH)
	}
	return nil
}

func (r *RemoteManager) stopHourlyRotatorLocked() {
	if r.hourlyStopCh != nil {
		close(r.hourlyStopCh)
		r.hourlyStopCh = nil
	}
}

func (r *RemoteManager) restartHourlyRotatorIfNeeded() {
	r.mu.Lock()
	r.stopHourlyRotatorLocked()
	if !r.running || r.effectiveRotatePolicyLocked() != "hourly" {
		r.mu.Unlock()
		return
	}
	ch := make(chan struct{})
	r.hourlyStopCh = ch
	r.mu.Unlock()

	go func() {
		tk := time.NewTicker(1 * time.Hour)
		defer tk.Stop()
		for {
			select {
			case <-ch:
				return
			case <-tk.C:
				cctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				_ = r.RotateTempCode(cctx, "")
				cancel()
			}
		}
	}()
}

// AdoptIfRunning runs at startup to remove any legacy TailRemote.app leftover from older versions.
func (r *RemoteManager) AdoptIfRunning(_ context.Context, _ string) {
	r.cleanupLegacyTailRemote()
}

func buildNativeRemoteURL(meshIP, code string) string {
	host := strings.TrimSpace(meshIP)
	if host == "" {
		host = "127.0.0.1"
	}
	return fmt.Sprintf("http://%s:%d/t/%s", host, remoteDirectPort, code)
}

// Start launches the built-in native remote desktop host in-process on 127.0.0.1:7444.
func (r *RemoteManager) Start(_ context.Context, meshIP string) error {
	if r.host != nil && r.host.guard != nil && r.host.guard.mode() == "off" {
		return errors.New("本机未开启远控")
	}
	if !r.IsSupported() {
		err := fmt.Errorf("当前平台 (%s/%s) 暂不支持内置远程被控", runtime.GOOS, runtime.GOARCH)
		r.setErr(err)
		return err
	}
	r.mu.Lock()
	if r.starting {
		r.mu.Unlock()
		return nil
	}
	r.starting = true
	r.lastErr = ""
	r.mu.Unlock()
	defer func() {
		r.mu.Lock()
		r.starting = false
		r.mu.Unlock()
	}()

	// Stop any old pre-v1.9.0 TailRemote that might still hold port 7444
	r.cleanupLegacyTailRemote()

	code, err := r.host.Start(remoteDirectPort)
	if err != nil {
		r.setErr(err)
		return err
	}
	directURL := buildNativeRemoteURL(meshIP, code)

	r.mu.Lock()
	r.running = true
	r.tempCode = code
	r.remoteURL = directURL
	r.lastErr = ""
	r.refreshPermStateLocked()
	ns := r.needsScreenPerm
	na := r.needsAccessPerm
	needSave := r.cfg != nil && !r.cfg.RemoteEnabled
	if needSave {
		r.cfg.RemoteEnabled = true
	}
	r.mu.Unlock()

	if needSave && r.cfgPath != "" {
		_ = saveConfig(r.cfgPath, r.cfg)
	}

	r.restartHourlyRotatorIfNeeded()
	r.notifyStateChange()
	log.Printf("remote: native %s remote host ready (port=%d needsScreen=%v needsAccess=%v)", r.host.Platform(), remoteDirectPort, ns, na)
	return nil
}

// RotateTempCode immediately rotates the in-process 6-char temporary verification code.
func (r *RemoteManager) RotateTempCode(_ context.Context, meshIP string) error {
	if r.host != nil && r.host.guard != nil && r.host.guard.mode() != "assist" {
		return errors.New("仅临时协助可刷新验证码")
	}
	if r.host == nil || !r.host.IsRunning() {
		return errors.New("远程桌面服务尚未开启")
	}
	code := r.host.RotateToken()
	r.mu.Lock()
	r.tempCode = code
	ip := strings.TrimSpace(meshIP)
	if ip != "" && ip != "127.0.0.1" && !strings.EqualFold(ip, "localhost") {
		r.remoteURL = buildNativeRemoteURL(ip, code)
	} else if r.remoteURL != "" {
		if idx := strings.Index(r.remoteURL, "/t/"); idx > 0 {
			r.remoteURL = r.remoteURL[:idx] + "/t/" + code
		}
	}
	r.mu.Unlock()
	r.notifyStateChange()
	log.Printf("remote: rotated native temporary verification code")
	return nil
}

// RefreshPermissions re-checks macOS Screen Recording & Accessibility permissions directly under 灵域.app.
func (r *RemoteManager) RefreshPermissions(_ context.Context) {
	r.mu.Lock()
	r.refreshPermStateLocked()
	r.mu.Unlock()
}

func (r *RemoteManager) DisableAndStop() {
	r.mu.Lock()
	needSave := r.cfg != nil && r.cfg.RemoteEnabled
	if needSave {
		r.cfg.RemoteEnabled = false
	}
	r.mu.Unlock()
	if needSave && r.cfgPath != "" {
		_ = saveConfig(r.cfgPath, r.cfg)
	}
	r.StopDeliberately()
}

// Stop 用于更新、重启、退出：对方会收到通知并自动重连。
func (r *RemoteManager) Stop() { r.stopHost((*nativeRemoteHost).Stop) }

// StopDeliberately 用于主动关闭远程协助：对方会看到「已主动断开」，不会自动重连。
func (r *RemoteManager) StopDeliberately() { r.stopHost((*nativeRemoteHost).StopDeliberately) }

func (r *RemoteManager) stopHost(stop func(*nativeRemoteHost)) {
	if r.host != nil && r.host.guard != nil {
		g := r.host.guard
		g.mu.Lock()
		g.invalidate()
		g.mu.Unlock()
	}
	r.mu.Lock()
	if r.stopping {
		r.mu.Unlock()
		return
	}
	r.stopping = true
	r.mu.Unlock()
	defer func() {
		r.mu.Lock()
		r.stopping = false
		r.mu.Unlock()
	}()

	if r.host != nil {
		stop(r.host)
	}
	r.mu.Lock()
	r.stopHourlyRotatorLocked()
	r.running = false
	r.remoteURL = ""
	r.tempCode = ""
	r.authNonces = map[string]time.Time{}
	r.needsPerm = false
	r.needsScreenPerm = false
	r.needsAccessPerm = false
	r.permHint = ""
	r.mu.Unlock()
	r.notifyStateChange()
	log.Printf("remote: native remote host stopped")
}

// detectMacAppBundle returns the enclosing .app directory if exePath lives under <App>.app/Contents/MacOS/<Bin>.
func detectMacAppBundle(exePath string) string {
	clean := filepath.Clean(exePath)
	macOSDir := filepath.Dir(clean)
	if filepath.Base(macOSDir) != "MacOS" {
		return ""
	}
	contentsDir := filepath.Dir(macOSDir)
	if filepath.Base(contentsDir) != "Contents" {
		return ""
	}
	appDir := filepath.Dir(contentsDir)
	if strings.HasSuffix(strings.ToLower(appDir), ".app") {
		return appDir
	}
	return ""
}

// OpenPermissionPane opens the exact macOS System Settings Privacy pane AND floats
// a native draggable 「灵域」 card directly over System Settings so the user can
// drag 「灵域」 straight into the permission list in 1 second (zero Finder window!).
func (r *RemoteManager) OpenPermissionPane(pane string) {
	if runtime.GOOS != "darwin" {
		return
	}
	findSelfApp := func() string {
		if exe, err := os.Executable(); err == nil {
			if resolved, err2 := filepath.EvalSymlinks(exe); err2 == nil && resolved != "" {
				exe = resolved
			}
			if appDir := detectMacAppBundle(exe); appDir != "" {
				return appDir
			}
		}
		return ""
	}
	appDir := findSelfApp()
	switch strings.ToLower(strings.TrimSpace(pane)) {
	case "accessibility", "access":
		if r.host != nil {
			go r.host.RequestPermission("accessibility")
		}
		_ = exec.Command("open", "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility").Start()
		if appDir != "" {
			showMacPermDragHelper("accessibility", appDir)
		}
	case "reveal", "finder":
		if appDir != "" {
			_ = exec.Command("open", "-R", appDir).Start()
		}
	default:
		if r.host != nil {
			go r.host.RequestPermission("screen")
		}
		_ = exec.Command("open", "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture").Start()
		if appDir != "" {
			showMacPermDragHelper("screen", appDir)
		}
	}
}

func (r *RemoteManager) OpenVirtualDriverInstaller() error {
	return errors.New("当前使用灵域原生内置远程引擎，暂无需第三方虚拟屏驱动")
}
