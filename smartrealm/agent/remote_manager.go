package main

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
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
	Supported       bool   `json:"supported"`
	Installed       bool   `json:"installed"`
	Running         bool   `json:"running"`
	Downloading     bool   `json:"downloading"`
	URL             string `json:"url,omitempty"`
	NeedsPerm       bool   `json:"needsPerm,omitempty"`
	NeedsScreenPerm bool   `json:"needsScreenPerm,omitempty"`
	NeedsAccessPerm bool   `json:"needsAccessPerm,omitempty"`
	PermHint        string `json:"permHint,omitempty"`
	LastError       string `json:"lastError,omitempty"`
}

type RemoteManager struct {
	mu              sync.Mutex
	cfg             *AgentConfig
	running         bool
	downloading     bool
	remoteURL       string
	needsPerm       bool
	needsScreenPerm bool
	needsAccessPerm bool
	permHint        string
	lastErr         string
}

func newRemoteManager(cfg *AgentConfig) *RemoteManager {
	return &RemoteManager{cfg: cfg}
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
		return filepath.Join(r.remoteDir(), "TailRemote.exe")
	}
	return ""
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

func (r *RemoteManager) Status() remoteAssistStatus {
	r.mu.Lock()
	defer r.mu.Unlock()
	return remoteAssistStatus{
		Supported:       r.IsSupported(),
		Installed:       r.IsInstalled(),
		Running:         r.running,
		Downloading:     r.downloading,
		URL:             r.remoteURL,
		NeedsPerm:       r.needsPerm,
		NeedsScreenPerm: r.needsScreenPerm,
		NeedsAccessPerm: r.needsAccessPerm,
		PermHint:        r.permHint,
		LastError:       r.lastErr,
	}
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
	p := r.binaryPath()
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

// Start launches TailRemote in Direct Network mode on port 7444 and returns the browser-ready URL.
func (r *RemoteManager) Start(ctx context.Context, meshIP string) error {
	r.setErr(nil)
	if err := r.EnsureInstalled(ctx); err != nil {
		r.setErr(err)
		return err
	}
	// Enable Direct Network mode on deterministic port 7444
	if out, err := r.runCLI(ctx, "direct", "on", "--port", fmt.Sprintf("%d", remoteDirectPort)); err != nil {
		log.Printf("remote: direct on warning: %v (%s)", err, out)
	}
	if out, err := r.runCLI(ctx, "start", "--headless"); err != nil {
		e := fmt.Errorf("启动远程协助失败: %s (%v)", out, err)
		r.setErr(e)
		return e
	}

	statusOut, _ := r.runCLI(ctx, "status")
	directURL := parseTailRemoteURL(statusOut, meshIP)
	needsScreen, needsAccess, permHint := parseTailRemotePerms(statusOut)
	needsPerm := needsScreen || needsAccess

	r.mu.Lock()
	r.running = true
	r.remoteURL = directURL
	r.needsPerm = needsPerm
	r.needsScreenPerm = needsScreen
	r.needsAccessPerm = needsAccess
	r.permHint = permHint
	r.lastErr = ""
	r.mu.Unlock()

	log.Printf("remote: TailRemote started (url=%s needsScreen=%v needsAccess=%v)", directURL, needsScreen, needsAccess)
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
		if strings.Contains(u, "token=") {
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
			// Our embedded tsnet listener accepts plain HTTP and proxies to TailRemote's local listener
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
	if r.IsInstalled() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_, _ = r.runCLI(ctx, "stop")
		cancel()
	}
	r.mu.Lock()
	r.running = false
	r.remoteURL = ""
	r.needsPerm = false
	r.needsScreenPerm = false
	r.needsAccessPerm = false
	r.permHint = ""
	r.mu.Unlock()
	log.Printf("remote: TailRemote stopped")
}

// OpenPermissionPane opens macOS System Settings directly (never launches TailRemote's English GUI).
func (r *RemoteManager) OpenPermissionPane(pane string) {
	if runtime.GOOS != "darwin" {
		return
	}
	switch strings.ToLower(strings.TrimSpace(pane)) {
	case "accessibility", "access":
		_ = exec.Command("open", "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility").Start()
	case "reveal", "finder":
		if r.IsInstalled() {
			appPath := filepath.Join(r.remoteDir(), "TailRemote.app")
			_ = exec.Command("open", "-R", appPath).Start()
		}
	default:
		_ = exec.Command("open", "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture").Start()
	}
}
