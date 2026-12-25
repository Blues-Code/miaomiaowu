package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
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

const (
	managedControllerAddr = "127.0.0.1:28932"
	managedMixedPort      = 28933
	managedControllerURL  = "http://" + managedControllerAddr
)

type coreEngineStatus struct {
	Mode          string `json:"mode"`          // "builtin" | "external" | "stopped"
	CoreInstalled bool   `json:"coreInstalled"` // mihomo binary exists
	CoreRunning   bool   `json:"coreRunning"`   // managed mihomo subprocess alive
	Downloading   bool   `json:"downloading"`   // currently downloading mihomo
	SystemProxy   bool   `json:"systemProxy"`   // OS HTTP/SOCKS system proxy enabled
	TunEnabled    bool   `json:"tunEnabled"`    // mihomo TUN virtual NIC enabled
	MixedPort     int    `json:"mixedPort"`
	LastError     string `json:"lastError,omitempty"`
}

type CoreManager struct {
	mu          sync.Mutex
	cfgPath     string
	cfg         *AgentConfig
	cmd         *exec.Cmd
	running     bool
	downloading bool
	sysProxyOn  bool
	tunOn       bool
	lastErr     string
	secret      string
	stopCh      chan struct{}
}

func newCoreManager(cfgPath string, cfg *AgentConfig) *CoreManager {
	secret := strings.TrimSpace(cfg.ManagedSecret)
	if secret == "" {
		var b [12]byte
		_, _ = rand.Read(b[:])
		secret = "sr-" + hex.EncodeToString(b[:])
		cfg.ManagedSecret = secret
		_ = saveConfig(cfgPath, cfg)
	}
	return &CoreManager{
		cfgPath: cfgPath,
		cfg:     cfg,
		secret:  secret,
		tunOn:   cfg.ManagedTUN,
	}
}

func (m *CoreManager) coreDir() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return filepath.Join(".", "core")
	}
	return filepath.Join(home, ".smartrealm-agent", "core")
}

func (m *CoreManager) binaryPath() string {
	name := "mihomo"
	if runtime.GOOS == "windows" {
		name = "mihomo.exe"
	}
	return filepath.Join(m.coreDir(), name)
}

func (m *CoreManager) configYAMLPath() string {
	return filepath.Join(m.coreDir(), "config.yaml")
}

func (m *CoreManager) logFilePath() string {
	return filepath.Join(m.coreDir(), "mihomo.log")
}

func (m *CoreManager) coreAssetName() string {
	return fmt.Sprintf("mihomo-%s-%s.gz", runtime.GOOS, runtime.GOARCH)
}

func (m *CoreManager) ControllerURL() string {
	return managedControllerURL
}

func (m *CoreManager) ControllerSecret() string {
	return m.secret
}

func (m *CoreManager) IsInstalled() bool {
	st, err := os.Stat(m.binaryPath())
	return err == nil && !st.IsDir() && st.Size() > 1<<20
}

func (m *CoreManager) IsRunning() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.running
}

func (m *CoreManager) Status(externalActive bool) coreEngineStatus {
	m.mu.Lock()
	defer m.mu.Unlock()
	mode := "stopped"
	if m.running {
		mode = "builtin"
	} else if externalActive {
		mode = "external"
	}
	return coreEngineStatus{
		Mode:          mode,
		CoreInstalled: m.IsInstalled(),
		CoreRunning:   m.running,
		Downloading:   m.downloading,
		SystemProxy:   m.sysProxyOn,
		TunEnabled:    m.tunOn,
		MixedPort:     managedMixedPort,
		LastError:     m.lastErr,
	}
}

func (m *CoreManager) setError(err error) {
	m.mu.Lock()
	if err != nil {
		m.lastErr = err.Error()
	} else {
		m.lastErr = ""
	}
	m.mu.Unlock()
}

// directCoreHTTPClient bypasses any system proxy so core downloads & subscription fetches
// work cleanly via domestic mesh.smartrealm.net even before any VPN is running.
func directCoreHTTPClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Timeout: timeout,
		Transport: &http.Transport{
			Proxy:                 nil,
			DialContext:           (&net.Dialer{Timeout: 8 * time.Second}).DialContext,
			TLSHandshakeTimeout:   8 * time.Second,
			ResponseHeaderTimeout: 15 * time.Second,
			DisableKeepAlives:     true,
		},
	}
}

// EnsureBinary downloads and SHA256-verifies the managed mihomo binary if not already present.
func (m *CoreManager) EnsureBinary(ctx context.Context) error {
	if m.IsInstalled() {
		return nil
	}
	m.mu.Lock()
	if m.downloading {
		m.mu.Unlock()
		return errors.New("正在下载内置代理内核，请稍候")
	}
	m.downloading = true
	m.lastErr = ""
	m.mu.Unlock()
	defer func() {
		m.mu.Lock()
		m.downloading = false
		m.mu.Unlock()
	}()

	if err := os.MkdirAll(m.coreDir(), 0o700); err != nil {
		return err
	}

	base := strings.TrimRight(strings.TrimSpace(m.cfg.Server), "/") + "/agent/core/"
	assetName := m.coreAssetName()
	client := directCoreHTTPClient(120 * time.Second)

	log.Printf("core: downloading %sSHA256SUMS.txt ...", base)
	sumReq, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"SHA256SUMS.txt", nil)
	if err != nil {
		return err
	}
	sumResp, err := client.Do(sumReq)
	if err != nil {
		return fmt.Errorf("下载内核校验清单失败: %w", err)
	}
	sumBytes, _ := io.ReadAll(io.LimitReader(sumResp.Body, 64*1024))
	sumResp.Body.Close()
	if sumResp.StatusCode != http.StatusOK {
		return fmt.Errorf("内核校验清单返回 HTTP %d", sumResp.StatusCode)
	}

	expectedHash := ""
	for _, line := range strings.Split(string(sumBytes), "\n") {
		fields := strings.Fields(line)
		if len(fields) >= 2 && (fields[1] == assetName || filepath.Base(fields[1]) == assetName) {
			expectedHash = strings.ToLower(fields[0])
			break
		}
	}
	if expectedHash == "" {
		return fmt.Errorf("校验清单中缺少 %s", assetName)
	}

	log.Printf("core: downloading %s%s ...", base, assetName)
	binReq, err := http.NewRequestWithContext(ctx, http.MethodGet, base+assetName, nil)
	if err != nil {
		return err
	}
	binResp, err := client.Do(binReq)
	if err != nil {
		return fmt.Errorf("下载内置内核失败: %w", err)
	}
	defer binResp.Body.Close()
	if binResp.StatusCode != http.StatusOK {
		return fmt.Errorf("下载内置内核返回 HTTP %d", binResp.StatusCode)
	}

	gzBytes, err := io.ReadAll(io.LimitReader(binResp.Body, 64<<20))
	if err != nil {
		return fmt.Errorf("读取内核数据失败: %w", err)
	}
	h := sha256.Sum256(gzBytes)
	actualHash := hex.EncodeToString(h[:])
	if actualHash != expectedHash {
		return fmt.Errorf("内置内核 SHA256 校验失败 (expected %s, got %s)", expectedHash[:12], actualHash[:12])
	}

	gzr, err := gzip.NewReader(bytes.NewReader(gzBytes))
	if err != nil {
		return fmt.Errorf("解压内置内核失败: %w", err)
	}
	defer gzr.Close()

	target := m.binaryPath()
	tmp := target + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return err
	}
	if _, err := io.Copy(f, io.LimitReader(gzr, 96<<20)); err != nil {
		f.Close()
		_ = os.Remove(tmp)
		return fmt.Errorf("写入内置内核失败: %w", err)
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Chmod(tmp, 0o755); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, target); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	log.Printf("core: installed verified mihomo binary at %s (%s)", target, actualHash[:12])
	return nil
}

// FetchSubscriptionURL asks the SmartRealm overview server (using Ed25519-signed direct POST)
// for this device's personal subscription URL if not yet cached.
func (m *CoreManager) FetchSubscriptionURL(ctx context.Context) (string, error) {
	if u := strings.TrimSpace(m.cfg.SubURL); u != "" {
		return u, nil
	}
	host := detectComputerName()
	if host == "" {
		host = runtime.GOOS + "-" + runtime.GOARCH
	}
	msg := map[string]any{
		"kind":         "access",
		"computer":     host,
		"agentVersion": "v" + agentVersion,
	}
	body, code, err := m.cfg.signedPost(ctx, msg, 10*time.Second)
	if err != nil || code != http.StatusOK {
		return "", fmt.Errorf("获取设备订阅地址失败 (HTTP %d, err=%v)", code, err)
	}
	var ack struct {
		SubURL string `json:"subUrl"`
	}
	if err := jsonUnmarshalHelper(body, &ack); err != nil || strings.TrimSpace(ack.SubURL) == "" {
		return "", errors.New("服务端未返回设备订阅地址，请在管理后台确认设备已绑定订阅")
	}
	m.cfg.SubURL = strings.TrimSpace(ack.SubURL)
	_ = saveConfig(m.cfgPath, m.cfg)
	return m.cfg.SubURL, nil
}

// SyncSubscription downloads the Clash/Mihomo YAML and writes config.yaml with managed controller/port/TUN settings.
func (m *CoreManager) SyncSubscription(ctx context.Context, overrideURL string) error {
	subURL := strings.TrimSpace(overrideURL)
	if subURL == "" {
		var err error
		subURL, err = m.FetchSubscriptionURL(ctx)
		if err != nil {
			return err
		}
	} else if subURL != m.cfg.SubURL {
		m.cfg.SubURL = subURL
		_ = saveConfig(m.cfgPath, m.cfg)
	}

	client := directCoreHTTPClient(20 * time.Second)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, subURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "ClashMeta/1.18 SmartRealm-Agent/"+agentVersion)
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("拉取订阅配置失败: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("拉取订阅配置返回 HTTP %d", resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return err
	}
	text := string(raw)
	if len(raw) < 128 || !strings.Contains(text, "proxies:") || !strings.Contains(text, "rules:") {
		return errors.New("订阅内容格式无效，缺少 proxies 或 rules")
	}

	m.mu.Lock()
	tunEnabled := m.tunOn
	m.mu.Unlock()

	merged := buildManagedMihomoYAML(text, managedControllerAddr, m.secret, managedMixedPort, tunEnabled)
	if err := os.MkdirAll(m.coreDir(), 0o700); err != nil {
		return err
	}
	tmp := m.configYAMLPath() + ".tmp"
	if err := os.WriteFile(tmp, []byte(merged), 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, m.configYAMLPath()); err != nil {
		return err
	}
	log.Printf("core: synced subscription profile (%d bytes, tun=%v)", len(merged), tunEnabled)
	return nil
}

// buildManagedMihomoYAML strips conflicting top-level keys from upstream Clash YAML
// and prepends SmartRealm's deterministic ports, controller, secret, and TUN block.
func buildManagedMihomoYAML(raw, ctrlAddr, secret string, mixedPort int, tunEnable bool) string {
	lines := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	filtered := make([]string, 0, len(lines))
	skipIndented := false
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		isTopLevel := len(line) > 0 && line[0] != ' ' && line[0] != '\t' && !strings.HasPrefix(trimmed, "#")
		if isTopLevel {
			skipIndented = false
			lower := strings.ToLower(trimmed)
			if strings.HasPrefix(lower, "mixed-port:") ||
				strings.HasPrefix(lower, "port:") ||
				strings.HasPrefix(lower, "socks-port:") ||
				strings.HasPrefix(lower, "external-controller:") ||
				strings.HasPrefix(lower, "secret:") ||
				strings.HasPrefix(lower, "allow-lan:") {
				continue
			}
			if strings.HasPrefix(lower, "tun:") {
				skipIndented = true
				continue
			}
		} else if skipIndented {
			if trimmed == "" || line[0] == ' ' || line[0] == '\t' {
				continue
			}
			skipIndented = false
		}
		filtered = append(filtered, line)
	}

	var b strings.Builder
	fmt.Fprintf(&b, "mixed-port: %d\n", mixedPort)
	b.WriteString("allow-lan: false\n")
	fmt.Fprintf(&b, "external-controller: %s\n", ctrlAddr)
	if secret != "" {
		fmt.Fprintf(&b, "secret: %s\n", secret)
	}
	if tunEnable {
		b.WriteString("tun:\n")
		b.WriteString("  enable: true\n")
		b.WriteString("  stack: gVisor\n")
		b.WriteString("  auto-route: true\n")
		b.WriteString("  auto-detect-interface: true\n")
		b.WriteString("  dns-hijack:\n")
		b.WriteString("    - any:53\n")
		b.WriteString("  route-exclude-address:\n")
		b.WriteString("    - 100.64.0.0/10\n")
		b.WriteString("    - fd7a:115c:a1e0::/48\n")
	} else {
		b.WriteString("tun:\n")
		b.WriteString("  enable: false\n")
	}
	b.WriteString(strings.Join(filtered, "\n"))
	return b.String()
}

// Start launches the managed mihomo subprocess and enables OS system proxy (unless TUN is active or disabled).
func (m *CoreManager) Start(ctx context.Context) error {
	m.setError(nil)
	if err := m.EnsureBinary(ctx); err != nil {
		m.setError(err)
		return err
	}
	if _, err := os.Stat(m.configYAMLPath()); err != nil {
		if err := m.SyncSubscription(ctx, ""); err != nil {
			m.setError(err)
			return err
		}
	}

	m.mu.Lock()
	if m.running {
		m.mu.Unlock()
		return nil
	}
	tunEnabled := m.tunOn
	m.mu.Unlock()

	if tunEnabled {
		if err := ensureTUNPrivilege(m.binaryPath()); err != nil {
			log.Printf("core: TUN privilege unavailable (%v) — falling back to System Proxy mode", err)
			m.mu.Lock()
			m.tunOn = false
			m.cfg.ManagedTUN = false
			m.mu.Unlock()
			_ = saveConfig(m.cfgPath, m.cfg)
			_ = m.rewriteTUNInYAML(false)
			tunEnabled = false
		}
	}

	if err := m.spawnProcess(); err != nil {
		m.setError(err)
		return err
	}

	// Wait up to 6s for managed controller to respond
	deadline := time.Now().Add(6 * time.Second)
	ready := false
	for time.Now().Before(deadline) {
		if clashControllerAlive(ctx, managedControllerURL, m.secret) {
			ready = true
			break
		}
		time.Sleep(200 * time.Millisecond)
	}
	if !ready {
		m.Stop()
		err := errors.New("内置代理内核启动超时，请查看运行日志")
		m.setError(err)
		return err
	}

	// Enable System Proxy by default (even alongside TUN, or when TUN is off)
	wantSysProxy := !m.cfg.DisableManagedSysProxy
	if wantSysProxy {
		if err := setSystemProxy(true, "127.0.0.1", managedMixedPort); err != nil {
			log.Printf("core: setSystemProxy(true) warning: %v", err)
		} else {
			m.mu.Lock()
			m.sysProxyOn = true
			m.mu.Unlock()
		}
	}

	m.cfg.ManagedEnabled = true
	_ = saveConfig(m.cfgPath, m.cfg)
	log.Printf("core: built-in mihomo started (controller=%s mixed=%d sysProxy=%v tun=%v)",
		managedControllerAddr, managedMixedPort, m.sysProxyOn, tunEnabled)
	return nil
}

func (m *CoreManager) spawnProcess() error {
	m.mu.Lock()
	defer m.mu.Unlock()

	if err := os.MkdirAll(m.coreDir(), 0o700); err != nil {
		return err
	}
	logF, err := os.OpenFile(m.logFilePath(), os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}

	cmd := exec.Command(m.binaryPath(), "-d", m.coreDir(), "-f", m.configYAMLPath())
	cmd.Stdout = logF
	cmd.Stderr = logF
	hideSubprocessWindow(cmd)

	if err := cmd.Start(); err != nil {
		logF.Close()
		return fmt.Errorf("启动内置内核进程失败: %w", err)
	}

	stopCh := make(chan struct{})
	m.cmd = cmd
	m.running = true
	m.stopCh = stopCh

	go func() {
		err := cmd.Wait()
		logF.Close()
		m.mu.Lock()
		wasExpected := false
		select {
		case <-stopCh:
			wasExpected = true
		default:
		}
		if m.cmd == cmd {
			m.cmd = nil
			m.running = false
		}
		m.mu.Unlock()
		if !wasExpected {
			log.Printf("core: managed mihomo exited unexpectedly: %v", err)
		}
	}()
	return nil
}

// Stop terminates the managed mihomo process and cleanly restores OS system proxy settings.
func (m *CoreManager) Stop() {
	m.mu.Lock()
	cmd := m.cmd
	stopCh := m.stopCh
	wasSysProxy := m.sysProxyOn
	m.cmd = nil
	m.running = false
	m.sysProxyOn = false
	m.stopCh = nil
	m.mu.Unlock()

	if stopCh != nil {
		select {
		case <-stopCh:
		default:
			close(stopCh)
		}
	}
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
	if wasSysProxy {
		if err := setSystemProxy(false, "", 0); err != nil {
			log.Printf("core: restore system proxy warning: %v", err)
		}
	}
	log.Printf("core: built-in mihomo stopped (sysProxy restored=%v)", wasSysProxy)
}

func (m *CoreManager) DisableAndStop() {
	m.cfg.ManagedEnabled = false
	_ = saveConfig(m.cfgPath, m.cfg)
	m.Stop()
}

func (m *CoreManager) SetSystemProxy(enable bool) error {
	if enable {
		if err := setSystemProxy(true, "127.0.0.1", managedMixedPort); err != nil {
			return err
		}
		m.mu.Lock()
		m.sysProxyOn = true
		m.cfg.DisableManagedSysProxy = false
		m.mu.Unlock()
	} else {
		if err := setSystemProxy(false, "", 0); err != nil {
			return err
		}
		m.mu.Lock()
		m.sysProxyOn = false
		m.cfg.DisableManagedSysProxy = true
		m.mu.Unlock()
	}
	_ = saveConfig(m.cfgPath, m.cfg)
	return nil
}

func (m *CoreManager) rewriteTUNInYAML(enable bool) error {
	raw, err := os.ReadFile(m.configYAMLPath())
	if err != nil {
		return err
	}
	merged := buildManagedMihomoYAML(string(raw), managedControllerAddr, m.secret, managedMixedPort, enable)
	return os.WriteFile(m.configYAMLPath(), []byte(merged), 0o600)
}

func (m *CoreManager) SetTUN(ctx context.Context, enable bool) error {
	if enable {
		if err := m.EnsureBinary(ctx); err != nil {
			return err
		}
		if err := ensureTUNPrivilege(m.binaryPath()); err != nil {
			return fmt.Errorf("TUN 授权未完成: %w", err)
		}
	}
	m.mu.Lock()
	m.tunOn = enable
	m.cfg.ManagedTUN = enable
	wasRunning := m.running
	m.mu.Unlock()
	_ = saveConfig(m.cfgPath, m.cfg)

	if err := m.rewriteTUNInYAML(enable); err != nil {
		return err
	}
	if wasRunning {
		// Restart mihomo cleanly so TUN interface is created/destroyed properly
		m.Stop()
		return m.Start(ctx)
	}
	return nil
}

func (m *CoreManager) ReloadSubscription(ctx context.Context, overrideURL string) error {
	if err := m.SyncSubscription(ctx, overrideURL); err != nil {
		return err
	}
	if !m.IsRunning() {
		return nil
	}
	raw, err := os.ReadFile(m.configYAMLPath())
	if err != nil {
		return err
	}
	respBody, sc, err := clashRequest(ctx, managedControllerURL, m.secret, http.MethodPut, "/configs?force=true", map[string]string{
		"payload": string(raw),
	}, 10*time.Second)
	if err != nil || sc < 200 || sc >= 300 {
		return fmt.Errorf("热重载内置内核配置失败 (HTTP %d): %s %v", sc, strings.TrimSpace(string(respBody)), err)
	}
	log.Printf("core: hot-reloaded built-in mihomo profile (%d bytes)", len(raw))
	return nil
}
