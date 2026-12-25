package main

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"
)

const remoteDirectPort = 7444

type remoteAssistStatus struct {
	Supported         bool   `json:"supported"`
	Installed         bool   `json:"installed"`
	Running           bool   `json:"running"`
	Starting          bool   `json:"starting,omitempty"`
	Stopping          bool   `json:"stopping,omitempty"`
	Downloading       bool   `json:"downloading"`
	URL               string `json:"url,omitempty"`
	DeviceCode        string `json:"deviceCode,omitempty"`
	TempCode          string `json:"tempCode,omitempty"`
	TempRotatePolicy  string `json:"tempRotatePolicy,omitempty"` // manual | onstart | hourly
	PermEnabled       bool   `json:"permEnabled,omitempty"`
	HasPermPassword   bool   `json:"hasPermPassword,omitempty"`
	SameAccountNoCode bool   `json:"sameAccountNoCode,omitempty"`
	NeedsPerm         bool     `json:"needsPerm,omitempty"`
	NeedsScreenPerm   bool     `json:"needsScreenPerm,omitempty"`
	NeedsAccessPerm   bool     `json:"needsAccessPerm,omitempty"`
	PermHint          string   `json:"permHint,omitempty"`
	ActiveSessions    int      `json:"activeSessions,omitempty"`
	SessionPeers      []string `json:"sessionPeers,omitempty"`
	LastError         string   `json:"lastError,omitempty"`
}

type authFailureState struct {
	count       int
	lockedUntil time.Time
}

type RemoteManager struct {
	mu              sync.Mutex
	cfgPath         string
	cfg             *AgentConfig
	running         bool
	starting        bool
	stopping        bool
	downloading     bool
	remoteURL       string
	tempCode        string
	needsPerm       bool
	needsScreenPerm bool
	needsAccessPerm bool
	permHint        string
	lastErr         string
	hourlyStopCh    chan struct{}
	authFails       map[string]*authFailureState

	// Lightweight loopback probe cache for live "being controlled" host session detection
	sessMu           sync.Mutex
	sessClient       *http.Client
	sessAuthToken    string
	sessLastFetch    time.Time
	activeSessions   int
	activeSessionIDs []string
	sessionPeers     []string
}

func newRemoteManager(cfgPath string, cfg *AgentConfig) *RemoteManager {
	return &RemoteManager{
		cfgPath:   cfgPath,
		cfg:       cfg,
		authFails: map[string]*authFailureState{},
	}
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
	return (runtime.GOOS == "darwin" && runtime.GOARCH == "arm64") ||
		(runtime.GOOS == "windows" && runtime.GOARCH == "amd64")
}

func (r *RemoteManager) remoteDir() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return filepath.Join(".", "remote")
	}
	return filepath.Join(home, ".smartrealm-agent", "remote")
}

func (r *RemoteManager) binaryPath() string {
	if runtime.GOOS == "darwin" {
		return filepath.Join(r.remoteDir(), "TailRemote.app", "Contents", "MacOS", "TailRemote")
	}
	if runtime.GOOS == "windows" {
		nested := filepath.Join(r.remoteDir(), "TailRemote", "TailRemote.exe")
		if st, err := os.Stat(nested); err == nil && !st.IsDir() {
			return nested
		}
		flat := filepath.Join(r.remoteDir(), "TailRemote.exe")
		if st, err := os.Stat(flat); err == nil && !st.IsDir() {
			return flat
		}
		return nested
	}
	return ""
}

func (r *RemoteManager) cliBinaryPath() string {
	if runtime.GOOS == "windows" {
		// Windows TailRemote zip ships a console CLI wrapper (tailremote.com) that
		// properly prints stdout/stderr for subcommands (`direct`, `start`, `status`).
		for _, cand := range []string{
			filepath.Join(r.remoteDir(), "TailRemote", "tailremote.com"),
			filepath.Join(r.remoteDir(), "tailremote.com"),
		} {
			if st, err := os.Stat(cand); err == nil && !st.IsDir() && st.Size() > 1024 {
				return cand
			}
		}
	}
	return r.binaryPath()
}

func (r *RemoteManager) assetName() string {
	if runtime.GOOS == "darwin" && runtime.GOARCH == "arm64" {
		return "tailremote-darwin-arm64.zip"
	}
	if runtime.GOOS == "windows" && runtime.GOARCH == "amd64" {
		return "tailremote-windows-amd64.zip"
	}
	return ""
}

func (r *RemoteManager) IsInstalled() bool {
	p := r.binaryPath()
	if p == "" {
		return false
	}
	st, err := os.Stat(p)
	return err == nil && !st.IsDir() && st.Size() > 50*1024
}

func (r *RemoteManager) effectiveRotatePolicyLocked() string {
	p := strings.ToLower(strings.TrimSpace(r.cfg.RemoteTempRotatePolicy))
	if p == "onstart" || p == "hourly" || p == "manual" {
		return p
	}
	return "manual"
}

func (r *RemoteManager) Status() remoteAssistStatus {
	r.mu.Lock()
	running := r.running
	code := r.tempCode
	st := remoteAssistStatus{
		Supported:         r.IsSupported(),
		Installed:         r.IsInstalled(),
		Running:           r.running,
		Starting:          r.starting,
		Stopping:          r.stopping,
		Downloading:       r.downloading,
		URL:               r.remoteURL,
		DeviceCode:        formatDeviceCode(r.cfg.DeviceID),
		TempCode:          r.tempCode,
		TempRotatePolicy:  r.effectiveRotatePolicyLocked(),
		PermEnabled:       r.cfg.RemotePermEnabled && r.cfg.RemotePermHash != "",
		HasPermPassword:   r.cfg.RemotePermHash != "",
		SameAccountNoCode: r.cfg.RemoteSameAccountNoCode,
		NeedsPerm:         r.needsPerm,
		NeedsScreenPerm:   r.needsScreenPerm,
		NeedsAccessPerm:   r.needsAccessPerm,
		PermHint:          r.permHint,
		LastError:         r.lastErr,
	}
	r.mu.Unlock()

	if running && code != "" {
		cnt, peers := r.pollLocalSessions(code, false)
		st.ActiveSessions = cnt
		st.SessionPeers = peers
	}
	return st
}

func (r *RemoteManager) ensureLocalSessionClientLocked(token string) *http.Client {
	if r.sessClient == nil || r.sessAuthToken != token {
		jar, _ := cookiejar.New(nil)
		r.sessClient = &http.Client{
			Timeout: 1200 * time.Millisecond,
			Jar:     jar,
			Transport: &http.Transport{
				Proxy: nil,
			},
		}
		r.sessAuthToken = token
		// Authenticate once against local TailRemote Direct Network loopback
		authURL := fmt.Sprintf("http://127.0.0.1:%d/t/%s", remoteDirectPort, url.PathEscape(token))
		if resp, err := r.sessClient.Get(authURL); err == nil {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			_ = resp.Body.Close()
		}
	}
	return r.sessClient
}

func (r *RemoteManager) pollLocalSessions(token string, force bool) (int, []string) {
	r.sessMu.Lock()
	defer r.sessMu.Unlock()
	if !force && time.Since(r.sessLastFetch) < 2500*time.Millisecond && r.sessAuthToken == token {
		out := append([]string(nil), r.sessionPeers...)
		return r.activeSessions, out
	}
	r.sessLastFetch = time.Now()
	client := r.ensureLocalSessionClientLocked(token)
	statusURL := fmt.Sprintf("http://127.0.0.1:%d/api/status", remoteDirectPort)
	resp, err := client.Get(statusURL)
	if err != nil {
		return r.activeSessions, append([]string(nil), r.sessionPeers...)
	}
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	_ = resp.Body.Close()
	if resp.StatusCode == http.StatusUnauthorized {
		// Cookie expired or rotated — re-auth once
		r.sessAuthToken = ""
		client = r.ensureLocalSessionClientLocked(token)
		resp2, err2 := client.Get(statusURL)
		if err2 != nil {
			return 0, nil
		}
		raw, _ = io.ReadAll(io.LimitReader(resp2.Body, 256*1024))
		_ = resp2.Body.Close()
		if resp2.StatusCode != http.StatusOK {
			return 0, nil
		}
	} else if resp.StatusCode != http.StatusOK {
		return r.activeSessions, append([]string(nil), r.sessionPeers...)
	}

	var parsed struct {
		Connections     int   `json:"connections"`
		ScreenRecording *bool `json:"screenRecording"`
		Accessibility   *bool `json:"accessibility"`
		Sessions        []struct {
			ID          string `json:"id"`
			SessionID   string `json:"sessionID"`
			ClientID    string `json:"clientId"`
			Peer        string `json:"peer"`
			DisplayName string `json:"displayName"`
			RemoteAddr  string `json:"remoteAddr"`
		} `json:"sessions"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return 0, nil
	}
	if runtime.GOOS == "darwin" && (parsed.ScreenRecording != nil || parsed.Accessibility != nil) {
		ns := parsed.ScreenRecording != nil && !*parsed.ScreenRecording
		na := parsed.Accessibility != nil && !*parsed.Accessibility
		var hint string
		switch {
		case ns && na:
			hint = "请开启「屏幕录制」与「辅助功能」权限以允许远程查看与操作"
		case ns:
			hint = "请开启「屏幕录制」权限以允许对方查看本机屏幕"
		case na:
			hint = "请开启「辅助功能」权限以允许远程控制鼠标与键盘"
		}
		r.mu.Lock()
		r.needsScreenPerm = ns
		r.needsAccessPerm = na
		r.needsPerm = ns || na
		r.permHint = hint
		r.mu.Unlock()
	}
	var ids []string
	var peers []string
	for _, s := range parsed.Sessions {
		id := strings.TrimSpace(s.ID)
		if id == "" {
			id = strings.TrimSpace(s.SessionID)
		}
		if id != "" {
			ids = append(ids, id)
		}
		label := strings.TrimSpace(s.Peer)
		if label == "" {
			label = strings.TrimSpace(s.RemoteAddr)
		}
		if label == "" {
			label = strings.TrimSpace(s.DisplayName)
		}
		if label == "" {
			label = strings.TrimSpace(s.ClientID)
		}
		if label != "" {
			peers = append(peers, label)
		}
	}
	cnt := parsed.Connections
	if len(parsed.Sessions) > cnt {
		cnt = len(parsed.Sessions)
	}
	r.activeSessions = cnt
	r.activeSessionIDs = ids
	r.sessionPeers = peers
	return cnt, append([]string(nil), peers...)
}

// DisconnectAllSessions immediately disconnects all active incoming remote control sessions on this host.
func (r *RemoteManager) DisconnectAllSessions(ctx context.Context) error {
	r.mu.Lock()
	running := r.running
	code := r.tempCode
	r.mu.Unlock()
	if !running || code == "" {
		return nil
	}
	r.pollLocalSessions(code, true)
	r.sessMu.Lock()
	ids := append([]string(nil), r.activeSessionIDs...)
	client := r.ensureLocalSessionClientLocked(code)
	r.sessMu.Unlock()

	for _, id := range ids {
		delURL := fmt.Sprintf("http://127.0.0.1:%d/api/sessions/%s", remoteDirectPort, url.PathEscape(id))
		req, _ := http.NewRequestWithContext(ctx, http.MethodDelete, delURL, nil)
		if resp, err := client.Do(req); err == nil {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			_ = resp.Body.Close()
		}
	}
	r.pollLocalSessions(code, true)
	return nil
}

// PublicURLForServer returns what should be reported to the central server heartbeat:
// if SameAccountNoCode is OFF (default), only report the base host:port WITHOUT the secret token!
func (r *RemoteManager) PublicURLForServer(meshIP string) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.running {
		return ""
	}
	if r.cfg.RemoteSameAccountNoCode && r.remoteURL != "" {
		return r.remoteURL
	}
	if meshIP != "" {
		return fmt.Sprintf("http://%s:%d/", meshIP, remoteDirectPort)
	}
	return ""
}

// RequireCode returns true when remote connections must verify a temporary or permanent code.
func (r *RemoteManager) RequireCode() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return !r.cfg.RemoteSameAccountNoCode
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

func hashPermPassword(salt, plain string) string {
	sum := sha256.Sum256([]byte("sr-remote-perm:" + salt + ":" + plain))
	return hex.EncodeToString(sum[:])
}

// SetPermanentPassword updates the salted SHA-256 hash of the unattended permanent password.
func (r *RemoteManager) SetPermanentPassword(enabled bool, plain string) error {
	plain = strings.TrimSpace(plain)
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
	return saveConfig(r.cfgPath, r.cfg)
}

// SetSecurityPolicy saves same-account passwordless toggle and temporary code rotation policy.
func (r *RemoteManager) SetSecurityPolicy(sameAccountNoCode *bool, rotatePolicy string) error {
	r.mu.Lock()
	if sameAccountNoCode != nil {
		r.cfg.RemoteSameAccountNoCode = *sameAccountNoCode
	}
	if p := strings.ToLower(strings.TrimSpace(rotatePolicy)); p == "manual" || p == "onstart" || p == "hourly" {
		r.cfg.RemoteTempRotatePolicy = p
	}
	err := saveConfig(r.cfgPath, r.cfg)
	running := r.running
	r.mu.Unlock()
	if err == nil && running {
		r.restartHourlyRotatorIfNeeded()
	}
	return err
}

// VerifyAccessCode verifies a user-supplied code against the live 6-char TempCode OR
// the salted SHA-256 Permanent Password, with per-client brute-force rate limiting (5 fails -> 60s lock).
// usedTempCode is true ONLY when the temporary code matched (so callers can burn-after-use rotate it).
func (r *RemoteManager) VerifyAccessCode(clientKey, code string) (realToken string, usedTempCode bool, remaining int, lockedSecs int, ok bool) {
	code = strings.TrimSpace(code)
	if clientKey == "" {
		clientKey = "default"
	}

	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.running || r.tempCode == "" {
		return "", false, 0, 0, false
	}

	now := time.Now()
	st := r.authFails[clientKey]
	if st != nil && now.Before(st.lockedUntil) {
		secs := int(time.Until(st.lockedUntil).Seconds())
		if secs < 1 {
			secs = 1
		}
		return "", false, 0, secs, false
	}

	matched := false
	matchedTemp := false
	// 1. Check 6-char temporary code (case-insensitive)
	if len(code) > 0 && subtle.ConstantTimeCompare([]byte(strings.ToUpper(code)), []byte(strings.ToUpper(r.tempCode))) == 1 {
		matched = true
		matchedTemp = true
	}
	// 2. Check permanent password (case-sensitive salted SHA-256)
	if !matched && r.cfg.RemotePermEnabled && r.cfg.RemotePermHash != "" && len(code) > 0 {
		cand := hashPermPassword(r.cfg.RemotePermSalt, code)
		if subtle.ConstantTimeCompare([]byte(cand), []byte(r.cfg.RemotePermHash)) == 1 {
			matched = true
		}
	}

	if matched {
		delete(r.authFails, clientKey)
		return r.tempCode, matchedTemp, 5, 0, true
	}

	if st == nil {
		st = &authFailureState{}
		r.authFails[clientKey] = st
	}
	st.count++
	if st.count >= 5 {
		st.count = 0
		st.lockedUntil = now.Add(60 * time.Second)
		return "", false, 0, 60, false
	}
	return "", false, 5 - st.count, 0, false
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

// EnsureInstalled downloads and SHA256-verifies TailRemote (~700KB) from domestic mesh.smartrealm.net.
func (r *RemoteManager) EnsureInstalled(ctx context.Context) error {
	if !r.IsSupported() {
		return fmt.Errorf("当前平台 (%s/%s) 暂不支持内置远程协助", runtime.GOOS, runtime.GOARCH)
	}
	if r.IsInstalled() {
		return nil
	}
	r.mu.Lock()
	if r.downloading {
		r.mu.Unlock()
		return errors.New("正在下载远程协助组件，请稍候")
	}
	r.downloading = true
	r.lastErr = ""
	r.mu.Unlock()
	defer func() {
		r.mu.Lock()
		r.downloading = false
		r.mu.Unlock()
	}()

	bases := make([]string, 0, 2)
	if cn := strings.TrimRight(strings.TrimSpace(cnEntryOrigin), "/"); cn != "" {
		bases = append(bases, cn+"/agent/core/")
	}
	if sv := strings.TrimRight(strings.TrimSpace(r.cfg.Server), "/"); sv != "" {
		cand := sv + "/agent/core/"
		if len(bases) == 0 || bases[0] != cand {
			bases = append(bases, cand)
		}
	}
	asset := r.assetName()
	client := directCoreHTTPClient(60 * time.Second)

	var base string
	var sumBytes []byte
	var lastErr error
	for _, b := range bases {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, b+"SHA256SUMS.txt", nil)
		if err != nil {
			lastErr = err
			continue
		}
		resp, err := client.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
		resp.Body.Close()
		if resp.StatusCode == http.StatusOK && len(raw) > 0 {
			base = b
			sumBytes = raw
			lastErr = nil
			break
		}
		lastErr = fmt.Errorf("HTTP %d from %s", resp.StatusCode, b)
	}
	if lastErr != nil || base == "" {
		return fmt.Errorf("下载远程协助校验清单失败: %v", lastErr)
	}

	expectedHash := ""
	for _, line := range strings.Split(string(sumBytes), "\n") {
		fields := strings.Fields(line)
		if len(fields) >= 2 && (fields[1] == asset || filepath.Base(fields[1]) == asset) {
			expectedHash = strings.ToLower(fields[0])
			break
		}
	}
	if expectedHash == "" {
		return fmt.Errorf("校验清单中缺少 %s", asset)
	}

	log.Printf("remote: downloading %s%s ...", base, asset)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+asset, nil)
	if err != nil {
		return err
	}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("下载远程协助组件失败: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("下载远程协助组件返回 HTTP %d", resp.StatusCode)
	}
	zipBytes, err := io.ReadAll(io.LimitReader(resp.Body, 16<<20))
	if err != nil {
		return err
	}
	h := sha256.Sum256(zipBytes)
	actualHash := hex.EncodeToString(h[:])
	if actualHash != expectedHash {
		return fmt.Errorf("远程协助组件 SHA256 校验失败 (%s != %s)", actualHash[:12], expectedHash[:12])
	}

	destDir := r.remoteDir()
	_ = os.RemoveAll(destDir)
	if err := os.MkdirAll(destDir, 0o700); err != nil {
		return err
	}
	if err := extractZipSafe(zipBytes, destDir); err != nil {
		return fmt.Errorf("解压远程协助组件失败: %w", err)
	}
	if p := r.binaryPath(); p != "" {
		_ = os.Chmod(p, 0o755)
	}
	if p := r.cliBinaryPath(); p != "" {
		_ = os.Chmod(p, 0o755)
	}
	log.Printf("remote: installed verified TailRemote (%s) at %s", actualHash[:12], destDir)
	return nil
}

func extractZipSafe(data []byte, destDir string) error {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return err
	}
	cleanDest := filepath.Clean(destDir) + string(os.PathSeparator)
	for _, f := range zr.File {
		target := filepath.Join(destDir, f.Name)
		if !strings.HasPrefix(filepath.Clean(target)+string(os.PathSeparator), cleanDest) && filepath.Clean(target) != filepath.Clean(destDir) {
			continue
		}
		if f.FileInfo().IsDir() {
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		rc, err := f.Open()
		if err != nil {
			return err
		}
		mode := f.Mode()
		if mode == 0 {
			mode = 0o644
		}
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
		if err != nil {
			rc.Close()
			return err
		}
		_, copyErr := io.Copy(out, io.LimitReader(rc, 32<<20))
		rc.Close()
		out.Close()
		if copyErr != nil {
			return copyErr
		}
	}
	return nil
}

func (r *RemoteManager) runCLI(ctx context.Context, args ...string) (string, error) {
	p := r.cliBinaryPath()
	if p == "" {
		return "", errors.New("unsupported platform")
	}
	cctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	cmd := exec.CommandContext(cctx, p, args...)
	hideSubprocessWindow(cmd)
	out, err := cmd.CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

var urlExtractRe = regexp.MustCompile(`https?://[^\s"'<>]+`)

func parseTailRemoteTempCode(rawURL string) string {
	parsed, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return ""
	}
	if q := strings.TrimSpace(parsed.Query().Get("token")); q != "" {
		return q
	}
	parts := strings.Split(strings.Trim(parsed.Path, "/"), "/")
	if len(parts) >= 2 && parts[0] == "t" && parts[1] != "" {
		return parts[1]
	}
	return ""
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
				cctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				_ = r.RotateTempCode(cctx, "")
				cancel()
			}
		}
	}()
}

func isTailRemoteStatusRunning(statusOut string) bool {
	s := strings.TrimSpace(statusOut)
	if s == "" {
		return false
	}
	low := strings.ToLower(s)
	if strings.Contains(low, "not running") {
		return false
	}
	return strings.Contains(low, "status:") && (strings.Contains(low, "direct:") || strings.Contains(low, "ready") || strings.Contains(low, "action required"))
}

// AdoptIfRunning detects a live TailRemote host preserved across a hot-upgrade.
func (r *RemoteManager) AdoptIfRunning(ctx context.Context, meshIP string) {
	if !r.IsInstalled() {
		return
	}
	statusOut, err := r.runCLI(ctx, "status")
	if err != nil && statusOut == "" {
		return
	}
	if !isTailRemoteStatusRunning(statusOut) {
		return
	}
	directURL := parseTailRemoteURL(statusOut, meshIP)
	tempCode := parseTailRemoteTempCode(directURL)
	needsScreen, needsAccess, permHint := parseTailRemotePerms(statusOut)
	r.mu.Lock()
	r.running = true
	r.remoteURL = directURL
	r.tempCode = tempCode
	r.needsScreenPerm = needsScreen
	r.needsAccessPerm = needsAccess
	r.needsPerm = needsScreen || needsAccess
	r.permHint = permHint
	r.lastErr = ""
	r.mu.Unlock()
	r.restartHourlyRotatorIfNeeded()
	log.Printf("remote: adopted live TailRemote after hot-upgrade (codeLen=%d)", len(tempCode))
}

// Start launches TailRemote headlessly in Direct Network mode on port 7444 and reads its live 6-char TempCode.
func (r *RemoteManager) Start(ctx context.Context, meshIP string) error {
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

	if err := r.EnsureInstalled(ctx); err != nil {
		r.setErr(err)
		return err
	}
	if out, err := r.runCLI(ctx, "direct", "on", "--port", fmt.Sprintf("%d", remoteDirectPort)); err != nil {
		log.Printf("remote: direct on warning: %v (%s)", err, out)
	}

	// Check if TailRemote host is already running before launching so we never trigger
	// macOS applicationShouldHandleReopen (which pops up TailRemote's native English window).
	statusOut, _ := r.runCLI(ctx, "status")
	if !isTailRemoteStatusRunning(statusOut) {
		if runtime.GOOS == "darwin" {
			// Prevent TailRemote from silently registering itself as a macOS Login Item
			// (which causes macOS to later launch its English HubWindow without --headless).
			_ = exec.Command("/usr/bin/defaults", "write", "com.reddawn.tailremote", "ConfiguredLoginItem", "-bool", "true").Run()
			// Spawn binary directly with --headless (avoids `open -a` which can activate/show HubWindow).
			cmd := exec.Command(r.binaryPath(), "--headless")
			cmd.Stdout = nil
			cmd.Stderr = nil
			if err := cmd.Start(); err != nil {
				e := fmt.Errorf("启动远程协助失败: %v", err)
				r.setErr(e)
				return e
			}
			go func() { _ = cmd.Wait() }()
			// Quietly hide any stray TailRemote HubWindow if macOS surfaced it
			go func() {
				time.Sleep(900 * time.Millisecond)
				_ = exec.Command("/usr/bin/osascript", "-e", `tell application "System Events" to if exists process "TailRemote" then set visible of process "TailRemote" to false`).Run()
			}()
			deadline := time.Now().Add(7 * time.Second)
			for time.Now().Before(deadline) {
				time.Sleep(280 * time.Millisecond)
				statusOut, _ = r.runCLI(ctx, "status")
				if isTailRemoteStatusRunning(statusOut) {
					break
				}
			}
			if !isTailRemoteStatusRunning(statusOut) {
				e := errors.New("启动远程协助超时，请稍后重试")
				r.setErr(e)
				return e
			}
		} else {
			if out, err := r.runCLI(ctx, "start", "--headless"); err != nil {
				e := fmt.Errorf("启动远程协助失败: %s (%v)", out, err)
				r.setErr(e)
				return e
			}
			statusOut, _ = r.runCLI(ctx, "status")
		}
	}

	r.mu.Lock()
	rotOnStart := r.effectiveRotatePolicyLocked() == "onstart"
	r.mu.Unlock()
	if rotOnStart {
		_, _ = r.runCLI(ctx, "direct", "rotate-token")
		statusOut, _ = r.runCLI(ctx, "status")
	}

	directURL := parseTailRemoteURL(statusOut, meshIP)
	tempCode := parseTailRemoteTempCode(directURL)
	needsScreen, needsAccess, permHint := parseTailRemotePerms(statusOut)
	needsPerm := needsScreen || needsAccess

	r.mu.Lock()
	r.running = true
	r.remoteURL = directURL
	r.tempCode = tempCode
	r.needsPerm = needsPerm
	r.needsScreenPerm = needsScreen
	r.needsAccessPerm = needsAccess
	r.permHint = permHint
	r.lastErr = ""
	r.mu.Unlock()

	r.restartHourlyRotatorIfNeeded()
	if tempCode != "" {
		r.pollLocalSessions(tempCode, true)
	}
	r.mu.Lock()
	ns := r.needsScreenPerm
	na := r.needsAccessPerm
	r.mu.Unlock()
	if runtime.GOOS == "darwin" && (ns || na) {
		if ns {
			r.OpenPermissionPane("screen")
		} else {
			r.OpenPermissionPane("accessibility")
		}
	}
	log.Printf("remote: TailRemote started (codeLen=%d needsScreen=%v needsAccess=%v)", len(tempCode), ns, na)
	return nil
}

// RotateTempCode immediately rotates the real underlying TailRemote access token (old code is revoked immediately).
func (r *RemoteManager) RotateTempCode(ctx context.Context, meshIP string) error {
	if !r.IsInstalled() {
		return errors.New("远程桌面组件尚未就绪")
	}
	if out, err := r.runCLI(ctx, "direct", "rotate-token"); err != nil {
		return fmt.Errorf("刷新临时验证码失败: %s (%v)", out, err)
	}
	statusOut, _ := r.runCLI(ctx, "status")
	directURL := parseTailRemoteURL(statusOut, meshIP)
	tempCode := parseTailRemoteTempCode(directURL)
	r.mu.Lock()
	if directURL != "" {
		r.remoteURL = directURL
	}
	if tempCode != "" {
		r.tempCode = tempCode
	}
	r.mu.Unlock()
	log.Printf("remote: rotated temporary verification code")
	return nil
}

// RefreshPermissions re-checks macOS Screen Recording & Accessibility permissions headlessly.
func (r *RemoteManager) RefreshPermissions(ctx context.Context) {
	if !r.IsInstalled() {
		return
	}
	statusOut, err := r.runCLI(ctx, "status")
	if err != nil && statusOut == "" {
		return
	}
	needsScreen, needsAccess, permHint := parseTailRemotePerms(statusOut)
	r.mu.Lock()
	r.needsScreenPerm = needsScreen
	r.needsAccessPerm = needsAccess
	r.needsPerm = needsScreen || needsAccess
	r.permHint = permHint
	r.mu.Unlock()
}

func parseTailRemoteURL(statusOut, meshIP string) string {
	candidates := urlExtractRe.FindAllString(statusOut, -1)
	chosen := ""
	for _, u := range candidates {
		if strings.Contains(u, "/t/") || strings.Contains(u, "token=") {
			chosen = u
			break
		}
	}
	if chosen == "" && len(candidates) > 0 {
		chosen = candidates[0]
	}
	if chosen == "" {
		if meshIP != "" {
			return fmt.Sprintf("http://%s:%d/", meshIP, remoteDirectPort)
		}
		return fmt.Sprintf("http://127.0.0.1:%d/", remoteDirectPort)
	}
	if meshIP != "" {
		if parsed, err := url.Parse(chosen); err == nil {
			port := parsed.Port()
			if port == "" {
				port = fmt.Sprintf("%d", remoteDirectPort)
			}
			parsed.Scheme = "http"
			parsed.Host = fmt.Sprintf("%s:%s", meshIP, port)
			return parsed.String()
		}
	}
	return chosen
}

func parseTailRemotePerms(statusOut string) (needsScreen bool, needsAccess bool, hint string) {
	if runtime.GOOS != "darwin" {
		return false, false, ""
	}
	for _, line := range strings.Split(statusOut, "\n") {
		low := strings.ToLower(strings.TrimSpace(line))
		if strings.HasPrefix(low, "status:") && strings.Contains(low, "ready") {
			return false, false, ""
		}
		bad := strings.Contains(low, "denied") || strings.Contains(low, "missing") || strings.Contains(low, "grant") || strings.Contains(low, "required") || strings.Contains(low, "not granted") || strings.Contains(low, "no")
		if strings.Contains(low, "screen recording") && bad && !strings.Contains(low, "granted") {
			needsScreen = true
		}
		if strings.Contains(low, "accessibility") && bad && !strings.Contains(low, "granted") {
			needsAccess = true
		}
	}
	if !needsScreen && !needsAccess && strings.Contains(strings.ToLower(statusOut), "setup needed") {
		needsScreen = true
		needsAccess = true
	}
	switch {
	case needsScreen && needsAccess:
		hint = "请开启「屏幕录制」与「辅助功能」权限以允许远程查看与操作"
	case needsScreen:
		hint = "请开启「屏幕录制」权限以允许对方查看本机屏幕"
	case needsAccess:
		hint = "请开启「辅助功能」权限以允许远程控制鼠标与键盘"
	}
	return needsScreen, needsAccess, hint
}

func (r *RemoteManager) Stop() {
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

	if r.IsInstalled() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_, _ = r.runCLI(ctx, "stop")
		cancel()
	}
	r.mu.Lock()
	r.stopHourlyRotatorLocked()
	r.running = false
	r.remoteURL = ""
	r.tempCode = ""
	r.needsPerm = false
	r.needsScreenPerm = false
	r.needsAccessPerm = false
	r.permHint = ""
	r.mu.Unlock()
	log.Printf("remote: TailRemote stopped")
}

// OpenPermissionPane opens macOS System Settings AND reveals TailRemote.app in Finder side-by-side
// so the user can drag-and-drop it straight into the permission list in one click.
func (r *RemoteManager) OpenPermissionPane(pane string) {
	if runtime.GOOS != "darwin" {
		return
	}
	revealApp := func() {
		if r.IsInstalled() {
			appPath := filepath.Join(r.remoteDir(), "TailRemote.app")
			_ = exec.Command("open", "-R", appPath).Start()
		}
	}
	switch strings.ToLower(strings.TrimSpace(pane)) {
	case "accessibility", "access":
		_ = exec.Command("open", "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility").Start()
		go func() { time.Sleep(350 * time.Millisecond); revealApp() }()
	case "reveal", "finder":
		revealApp()
	default:
		_ = exec.Command("open", "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture").Start()
		go func() { time.Sleep(350 * time.Millisecond); revealApp() }()
	}
}

// OpenVirtualDriverInstaller launches TailRemote's native UI on Windows so the user can approve
// the one-time Microsoft-signed Virtual Display Driver (VDD) UAC installation.
func (r *RemoteManager) OpenVirtualDriverInstaller() error {
	if runtime.GOOS != "windows" {
		return nil
	}
	if !r.IsInstalled() {
		return errors.New("远程桌面组件尚未安装")
	}
	return exec.Command(r.binaryPath()).Start()
}
