package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"os/user"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const (
	agentVersion          = "2.7.15"
	localStatusListenAddr = "127.0.0.1:28931"
	probeEndpoint         = "https://www.gstatic.com/generate_204"
	routeSuffix           = " → SmartRealm"
	maxLogBytes           = 1 << 20 // 1 MiB hard cap for local log file
)

// releaseVerifyPubKeyHex is overridable at build time via -ldflags "-X main.releaseVerifyPubKeyHex=..."
var releaseVerifyPubKeyHex = "8a29616a39a96386a8339eae37fb1a408c6d15fe87cead5a2426530f3616be1d"

func truncateRunes(s string, max int, ellipsis bool) string {
	if max <= 0 {
		return ""
	}
	rs := []rune(s)
	if len(rs) <= max {
		return s
	}
	if ellipsis {
		return string(rs[:max]) + "…"
	}
	return string(rs[:max])
}

func detectOSUser() string {
	name := ""
	if u, err := user.Current(); err == nil && u != nil {
		name = strings.TrimSpace(u.Username)
	}
	if name == "" {
		for _, k := range []string{"USER", "USERNAME", "LOGNAME"} {
			if v := strings.TrimSpace(os.Getenv(k)); v != "" {
				name = v
				break
			}
		}
	}
	// Strip Windows DOMAIN\ prefix if present
	if idx := strings.LastIndex(name, "\\"); idx >= 0 && idx+1 < len(name) {
		name = name[idx+1:]
	}
	return truncateRunes(name, 64, false)
}

// detectMachineID returns a privacy-preserving 16-hex SHA-256 fingerprint of the
// hardware/OS machine UUID so re-enrolling on the same computer updates the existing
// device slot in-place instead of creating offline zombie duplicates.
func detectMachineID() string {
	raw := ""
	switch runtime.GOOS {
	case "darwin":
		if out, err := exec.Command("ioreg", "-rd1", "-c", "IOPlatformExpertDevice").Output(); err == nil {
			for _, line := range strings.Split(string(out), "\n") {
				if strings.Contains(line, "IOPlatformUUID") {
					if parts := strings.Split(line, `"`); len(parts) >= 4 {
						raw = strings.TrimSpace(parts[3])
						break
					}
				}
			}
		}
	case "linux":
		for _, p := range []string{"/etc/machine-id", "/var/lib/dbus/machine-id"} {
			if b, err := os.ReadFile(p); err == nil {
				if s := strings.TrimSpace(string(b)); s != "" {
					raw = s
					break
				}
			}
		}
	case "windows":
		if out, err := exec.Command("powershell", "-NoProfile", "-Command",
			"(Get-ItemProperty -Path 'HKLM:\\SOFTWARE\\Microsoft\\Cryptography' -Name MachineGuid).MachineGuid").Output(); err == nil {
			raw = strings.TrimSpace(string(out))
		}
	}
	if raw == "" {
		return ""
	}
	sum := sha256.Sum256([]byte("smartrealm-machine:" + raw))
	return hex.EncodeToString(sum[:8])
}

func isIPString(s string) bool {
	return net.ParseIP(strings.TrimSpace(s)) != nil
}

// detectComputerName returns a human-friendly device name rather than a DHCP-assigned LAN IP like "192.168.1.252".
func detectComputerName() string {
	if runtime.GOOS == "darwin" {
		for _, key := range []string{"ComputerName", "LocalHostName"} {
			if out, err := exec.Command("scutil", "--get", key).Output(); err == nil {
				name := strings.TrimSpace(string(out))
				if name != "" && !isIPString(name) {
					return name
				}
			}
		}
	}
	if h, err := os.Hostname(); err == nil {
		h = strings.TrimSpace(strings.TrimSuffix(h, ".local"))
		if h != "" && !isIPString(h) {
			return h
		}
	}
	return runtime.GOOS + "-" + runtime.GOARCH
}

var ipv4ExtractRe = regexp.MustCompile(`\b(\d{1,3}(?:\.\d{1,3}){3})\b`)

func isValidPublicFirstHopIP(raw string) string {
	parsed := net.ParseIP(strings.TrimSpace(raw))
	if parsed == nil || parsed.To4() == nil || parsed.IsPrivate() || parsed.IsLoopback() || parsed.IsMulticast() {
		return ""
	}
	s := parsed.String()
	if expectedExit != "" && s == expectedExit {
		return ""
	}
	return s
}

func makeDirectHTTPClient(bindPhysical bool) *http.Client {
	dialer := &net.Dialer{Timeout: 3 * time.Second}
	if bindPhysical {
		dialer.Control = directDialControl()
	}
	return &http.Client{
		Timeout: 4 * time.Second,
		Transport: &http.Transport{
			Proxy:                 nil, // explicitly bypass system/Clash HTTP proxy
			DialContext:           func(ctx context.Context, network, addr string) (net.Conn, error) { return dialer.DialContext(ctx, "tcp4", addr) },
			DisableKeepAlives:     true,
			TLSHandshakeTimeout:   3 * time.Second,
			ResponseHeaderTimeout: 3 * time.Second,
		},
	}
}

// probeDirectPublicIP detects the device's TRUE first-hop broadband public IP & region.
// On macOS it first binds the socket to the physical default interface (IP_BOUND_IF) to bypass
// Clash/Mihomo TUN at the kernel level even in Global mode; falls back to multiple CN-direct endpoints.
func probeDirectPublicIP(ctx context.Context) (ip, region, isp string) {
	tryIPIP := func(client *http.Client) (string, string, string) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://myip.ipip.net/json", nil)
		if err != nil {
			return "", "", ""
		}
		req.Header.Set("User-Agent", "SmartRealm-Agent/"+agentVersion)
		resp, err := client.Do(req)
		if err != nil {
			return "", "", ""
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return "", "", ""
		}
		raw, err := io.ReadAll(io.LimitReader(resp.Body, 4096))
		if err != nil {
			return "", "", ""
		}
		var res struct {
			Ret  string `json:"ret"`
			Data struct {
				IP       string   `json:"ip"`
				Location []string `json:"location"`
			} `json:"data"`
		}
		if err := json.Unmarshal(raw, &res); err != nil || res.Ret != "ok" {
			return "", "", ""
		}
		validIP := isValidPublicFirstHopIP(res.Data.IP)
		if validIP == "" {
			return "", "", ""
		}
		var locParts []string
		if len(res.Data.Location) >= 1 && strings.TrimSpace(res.Data.Location[0]) != "" {
			locParts = append(locParts, strings.TrimSpace(res.Data.Location[0]))
		}
		if len(res.Data.Location) >= 2 && strings.TrimSpace(res.Data.Location[1]) != "" {
			locParts = append(locParts, strings.TrimSpace(res.Data.Location[1]))
		}
		if len(res.Data.Location) >= 3 && strings.TrimSpace(res.Data.Location[2]) != "" {
			c := strings.TrimSpace(res.Data.Location[2])
			if len(locParts) == 0 || locParts[len(locParts)-1] != c {
				locParts = append(locParts, c)
			}
		}
		ispStr := ""
		if len(res.Data.Location) >= 5 {
			ispStr = strings.TrimSpace(res.Data.Location[4])
		}
		return validIP, strings.Join(locParts, " · "), ispStr
	}

	tryPlainIP := func(client *http.Client, endpoint string) string {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
		if err != nil {
			return ""
		}
		req.Header.Set("User-Agent", "SmartRealm-Agent/"+agentVersion)
		resp, err := client.Do(req)
		if err != nil {
			return ""
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return ""
		}
		raw, err := io.ReadAll(io.LimitReader(resp.Body, 4096))
		if err != nil {
			return ""
		}
		if m := ipv4ExtractRe.FindString(string(raw)); m != "" {
			return isValidPublicFirstHopIP(m)
		}
		return ""
	}

	// Pass 1: physical interface bound (bypasses TUN on macOS even in Global mode!)
	// Pass 2: normal proxy-free transport (for Linux/Windows or non-TUN setups)
	for _, bindPhys := range []bool{true, false} {
		client := makeDirectHTTPClient(bindPhys)
		if gotIP, gotReg, gotISP := tryIPIP(client); gotIP != "" {
			return gotIP, gotReg, gotISP
		}
		if gotIP := tryPlainIP(client, "https://whois.pconline.com.cn/ipJson.jsp?json=true"); gotIP != "" {
			return gotIP, "", ""
		}
		if gotIP := tryPlainIP(client, "https://ip.3322.net"); gotIP != "" {
			return gotIP, "", ""
		}
	}
	return "", "", ""
}

func detectHardwareModel() string {
	switch runtime.GOOS {
	case "darwin":
		ver := ""
		if out, err := exec.Command("sw_vers", "-productVersion").Output(); err == nil {
			ver = strings.TrimSpace(string(out))
		}
		chip := ""
		if out, err := exec.Command("sysctl", "-n", "machdep.cpu.brand_string").Output(); err == nil {
			chip = strings.TrimSpace(string(out))
			// Trim verbose Intel marketing suffixes if present
			if idx := strings.Index(chip, " @"); idx > 0 {
				chip = strings.TrimSpace(chip[:idx])
			}
			chip = strings.ReplaceAll(chip, "(R)", "")
			chip = strings.ReplaceAll(chip, "(TM)", "")
			chip = strings.Join(strings.Fields(chip), " ")
		}
		hw := ""
		if out, err := exec.Command("sysctl", "-n", "hw.model").Output(); err == nil {
			hw = strings.TrimSpace(string(out))
		}
		parts := []string{}
		if ver != "" {
			parts = append(parts, "macOS "+ver)
		} else {
			parts = append(parts, "macOS")
		}
		if chip != "" {
			parts = append(parts, chip)
		} else if hw != "" {
			parts = append(parts, hw)
		}
		return truncateRunes(strings.Join(parts, " · "), 64, false)
	case "linux":
		distro := ""
		if b, err := os.ReadFile("/etc/os-release"); err == nil {
			for _, line := range strings.Split(string(b), "\n") {
				if strings.HasPrefix(line, "PRETTY_NAME=") {
					distro = strings.Trim(strings.TrimPrefix(line, "PRETTY_NAME="), "\"'")
					break
				}
			}
		}
		hw := ""
		for _, p := range []string{
			"/sys/devices/virtual/dmi/id/product_name",
			"/proc/device-tree/model",
		} {
			if b, err := os.ReadFile(p); err == nil {
				if m := strings.TrimSpace(strings.TrimRight(string(b), "\x00")); m != "" {
					hw = m
					break
				}
			}
		}
		parts := []string{}
		if distro != "" {
			parts = append(parts, distro)
		}
		if hw != "" && !strings.EqualFold(hw, distro) {
			parts = append(parts, hw)
		}
		return truncateRunes(strings.Join(parts, " · "), 64, false)
	case "windows":
		if out, err := exec.Command("powershell", "-NoProfile", "-Command",
			"[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $os=(Get-CimInstance Win32_OperatingSystem).Caption -replace '^Microsoft\\s+',''; $m=(Get-CimInstance Win32_ComputerSystem).Model; if($m){ \"$os · $m\" } else { $os }").Output(); err == nil {
			return truncateRunes(strings.TrimSpace(string(out)), 64, false)
		}
	}
	return ""
}

func trimLogIfOversized(cfgPath string) {
	logPath := filepath.Join(filepath.Dir(cfgPath), "agent.log")
	info, err := os.Stat(logPath)
	if err != nil || info.Size() <= maxLogBytes {
		return
	}
	f, err := os.OpenFile(logPath, os.O_RDWR, 0o600)
	if err != nil {
		return
	}
	defer f.Close()
	const keepBytes = 64 * 1024
	offset := info.Size() - keepBytes
	if offset < 0 {
		offset = 0
	}
	tail := make([]byte, info.Size()-offset)
	if _, err := f.ReadAt(tail, offset); err != nil {
		return
	}
	_ = f.Truncate(0)
	_, _ = f.WriteAt(tail, 0)
}

var (
	agentLogMu   sync.Mutex
	agentLogFile *os.File
	agentLogPath string
)

type lockedLogWriter struct{}

func (lockedLogWriter) Write(p []byte) (int, error) {
	_, _ = os.Stderr.Write(p)
	agentLogMu.Lock()
	defer agentLogMu.Unlock()
	if agentLogFile != nil {
		_, _ = agentLogFile.Write(p)
	}
	return len(p), nil
}

func setupAgentLogFile(cfgPath string) func() {
	logPath := filepath.Join(filepath.Dir(cfgPath), "agent.log")
	if err := os.MkdirAll(filepath.Dir(logPath), 0o700); err != nil {
		return func() {}
	}
	f, err := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return func() {}
	}
	// If stderr is already redirected to this exact file (e.g. macOS LaunchAgent),
	// keep stderr as-is to avoid duplicate log lines.
	if stErr, e1 := os.Stderr.Stat(); e1 == nil {
		if stLog, e2 := f.Stat(); e2 == nil && os.SameFile(stErr, stLog) {
			_ = f.Close()
			agentLogMu.Lock()
			agentLogPath = logPath
			agentLogMu.Unlock()
			return func() {}
		}
	}
	agentLogMu.Lock()
	agentLogFile = f
	agentLogPath = logPath
	agentLogMu.Unlock()
	log.SetOutput(lockedLogWriter{})
	return func() {
		log.SetOutput(os.Stderr)
		agentLogMu.Lock()
		if agentLogFile == f {
			agentLogFile = nil
		}
		agentLogMu.Unlock()
		_ = f.Close()
	}
}

type AgentConfig struct {
	ReportInterval         int `json:"reportInterval,omitempty"`
	transport              *http.Transport
	runtimeSecret          string
	LocalOnly              bool   `json:"localOnly,omitempty"` // 本地使用：不登记、不连我们的服务器，见 local_mode.go
	SelfHosted             bool   `json:"selfHosted,omitempty"` // 登记在用户自建的服务器上，见 local_mode.go。老配置没有这一项，按官方处理
	SelfExitIP             string `json:"selfExitIp,omitempty"`   // 自建订阅：本机记下的固定出口，见 self_exit.go
	ServerExitIP           string `json:"serverExitIp,omitempty"` // 自建订阅：服务端下发的固定出口，优先于本机记下的
	Server                 string `json:"server"`
	DeviceID               string `json:"deviceId"`
	FID                    string `json:"fid"`
	Label                  string `json:"label"`
	PrivateKey             string `json:"privateKey"` // base64 raw 64-byte ed25519 private key
	ClashAPI               string `json:"clashApi"`
	ClashSecret            string `json:"clashSecret,omitempty"`
	ProxyGroup             string `json:"proxyGroup,omitempty"`
	ProxyURL               string                `json:"proxyUrl,omitempty"`
	SubURL                 string                `json:"subUrl,omitempty"`
	SubRevision            string                `json:"subRevision,omitempty"` // 上次从服务器听说的订阅版本
	// 内置内核真正换上的订阅版本。旧版客户端没有这一项，升级后会因此重新同步一次，补上以前漏掉的更新。
	SubLoadedRevision      string                `json:"subLoadedRevision,omitempty"`
	ActiveProfileID        string                `json:"activeProfileId,omitempty"`
	CustomProfiles         []SubscriptionProfile `json:"customProfiles,omitempty"`
	ManagedEnabled         bool                  `json:"managedEnabled,omitempty"`
	ManagedSecret          string `json:"managedSecret,omitempty"`
	ManagedTUN             bool   `json:"managedTun,omitempty"`
	ManagedAllowLAN        bool   `json:"managedAllowLan,omitempty"`
	SSFPMode               bool           `json:"ssfpMode,omitempty"`
	SplitMode              string         `json:"splitMode,omitempty"` // "smart" | "global"
	CustomExitDomains      []string       `json:"customExitDomains,omitempty"`
	ExemptFastDomains      []string       `json:"exemptFastDomains,omitempty"`
	DirectDomains          []string       `json:"directDomains,omitempty"`       // 直连白名单
	CustomDomainOrigins    map[string]DomainOrigin `json:"customDomainOrigins,omitempty"` // 固定出口名单各域名的来源
	DisableDomesticDirect  bool           `json:"disableDomesticDirect,omitempty"` // 反向保存：旧配置没有此项时即为默认开启
	AppRules               []AppRouteRule `json:"appRules,omitempty"`
	LocalNodes             []proxyNode    `json:"localNodes,omitempty"`     // 用户自己添加的节点，见 local_nodes.go
	LocalRules             []LocalRule    `json:"localRules,omitempty"`     // 用户自己写的分流规则，见 local_rules.go
	DisabledGroups         []string       `json:"disabledGroups,omitempty"` // 用户关闭的内置名单
	DisableManagedSysProxy bool           `json:"disableManagedSysProxy,omitempty"`
	MeshEnabled             bool             `json:"meshEnabled,omitempty"`
	MeshMode                string           `json:"meshMode,omitempty"` // off | builtin | external
	MeshSharedPorts         []meshSharedPort `json:"meshSharedPorts,omitempty"`
	MeshDropDir             string           `json:"meshDropDir,omitempty"`
	MeshTerminalDisabled    bool             `json:"meshTerminalDisabled,omitempty"`    // passwordless mesh terminal off
	MeshTrustSelfHostedUser bool             `json:"meshTrustSelfHostedUser,omitempty"` // self-hosted Headscale: trust same-user peers
	DisableAutoUpgrade      bool   `json:"disableAutoUpgrade,omitempty"`
	DisableDesktopNotify    bool   `json:"disableDesktopNotify,omitempty"`
	AutoCoreUpdate          bool   `json:"autoCoreUpdate,omitempty"`      // switch engines at a normal start without asking
	CoreUpdateScheduled     string `json:"coreUpdateScheduled,omitempty"` // the user agreed to this one for the next start
	CoreUpdateNotified      string `json:"coreUpdateNotified,omitempty"`  // the user has been told about this one
	Theme                   string `json:"theme,omitempty"`
	RemoteEnabled           bool   `json:"remoteEnabled,omitempty"`
	RemotePermEnabled       bool   `json:"remotePermEnabled,omitempty"`
	RemotePermSalt          string `json:"remotePermSalt,omitempty"`
	RemotePermHash          string `json:"remotePermHash,omitempty"`
	RemoteSameAccountNoCode *bool  `json:"remoteSameAccountNoCode,omitempty"`
	RemoteTempRotatePolicy  string `json:"remoteTempRotatePolicy,omitempty"` // afteruse | manual | onstart | hourly
	WebRemotePubKey         string `json:"webRemotePubKey,omitempty"`
	CustomRemoteRelayURL    string `json:"customRemoteRelayUrl,omitempty"`
	CustomRemoteRelayKey    string `json:"customRemoteRelayKey,omitempty"`
	CustomRemoteSTUN        string `json:"customRemoteStun,omitempty"`
	CustomMeshControlURL    string `json:"customMeshControlUrl,omitempty"`
	CustomMeshAuthKey       string `json:"customMeshAuthKey,omitempty"`
}

func boolPtr(v bool) *bool { return &v }

func (c *AgentConfig) effectiveSameAccountNoCode() bool {
	if c == nil || c.RemoteSameAccountNoCode == nil {
		return true
	}
	return *c.RemoteSameAccountNoCode
}

func sanitizePeerRemoteURL(rawURL, meshIP string) string {
	rawURL = strings.TrimSpace(rawURL)
	if rawURL == "" {
		return ""
	}
	u, err := url.Parse(rawURL)
	if err != nil || u.Host == "" {
		return rawURL
	}
	host := u.Hostname()
	if host == "127.0.0.1" || strings.EqualFold(host, "localhost") || host == "::1" {
		ip := strings.TrimSpace(meshIP)
		if ip == "" || ip == "127.0.0.1" || strings.EqualFold(ip, "localhost") {
			return ""
		}
		port := u.Port()
		if port == "" {
			port = fmt.Sprintf("%d", remoteDirectPort)
		}
		u.Host = net.JoinHostPort(ip, port)
		return u.String()
	}
	return rawURL
}

func (c *AgentConfig) effectiveMeshMode() string {
	if strings.EqualFold(strings.TrimSpace(c.MeshMode), "off") {
		return "off"
	}
	return "builtin"
}

func (c *AgentConfig) effectiveClashSecret() string {
	if c.runtimeSecret != "" {
		return c.runtimeSecret
	}
	return c.ClashSecret
}

func jsonUnmarshalHelper(data []byte, v any) error {
	return json.Unmarshal(data, v)
}

var (
	agentDataDirOnce sync.Once
	agentDataDirPath string
)

func copyFileSimple(src, dst string, mode os.FileMode) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
		return err
	}
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	_, cerr := io.Copy(out, in)
	serr := out.Close()
	if cerr != nil {
		return cerr
	}
	return serr
}

func migrateLegacyDataDir(home string) string {
	newDir := filepath.Join(home, ".cloudrealm")
	oldDir := filepath.Join(home, ".smartrealm-agent")
	if _, err := os.Stat(filepath.Join(newDir, "config.json")); err == nil {
		return newDir
	}
	st, err := os.Lstat(oldDir)
	if err != nil || !st.IsDir() {
		return newDir
	}
	// If newDir doesn't exist yet, try instant atomic rename first.
	if _, nerr := os.Stat(newDir); os.IsNotExist(nerr) {
		if rerr := os.Rename(oldDir, newDir); rerr == nil {
			return newDir
		}
	}
	// Fallback (e.g. Windows hot-upgrade while mihomo.exe holds a handle in oldDir/core):
	// copy files into ~/.cloudrealm so all config, keys, tsnet state, and core binaries carry over seamlessly.
	_ = os.MkdirAll(newDir, 0o700)
	_ = filepath.Walk(oldDir, func(p string, info os.FileInfo, werr error) error {
		if werr != nil || info == nil {
			return nil
		}
		rel, rerr := filepath.Rel(oldDir, p)
		if rerr != nil || rel == "." {
			return nil
		}
		dst := filepath.Join(newDir, rel)
		if info.IsDir() {
			_ = os.MkdirAll(dst, info.Mode().Perm())
			return nil
		}
		if _, exists := os.Stat(dst); exists == nil {
			return nil
		}
		if err := copyFileSimple(p, dst, info.Mode().Perm()); err != nil {
			log.Printf("data-dir: copy %s -> %s warning: %v", rel, dst, err)
		}
		return nil
	})
	return newDir
}

func agentDataDir() string {
	agentDataDirOnce.Do(func() {
		home, err := os.UserHomeDir()
		if err != nil || strings.TrimSpace(home) == "" {
			agentDataDirPath = filepath.Join(".", ".cloudrealm")
			return
		}
		want, others := dataDirPlaces(home)
		agentDataDirPath = pickDataDir(want, others, createPrivateDir)
	})
	return agentDataDirPath
}

func defaultConfigPath() string {
	return filepath.Join(agentDataDir(), "config.json")
}

func loadConfig(path string) (*AgentConfig, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var cfg AgentConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return nil, err
	}
	if (cfg.Server == "" && !cfg.LocalOnly) || cfg.DeviceID == "" || cfg.PrivateKey == "" {
		return nil, errors.New("incomplete agent config; run `smartrealm-agent enroll` first")
	}
	if cfg.ProxyGroup == "" {
		cfg.ProxyGroup = "SmartRealm"
	}
	return &cfg, nil
}

var configSaveMu sync.Mutex

func saveConfig(path string, cfg *AgentConfig) error {
	configSaveMu.Lock()
	defer configSaveMu.Unlock()
	if accountWiped.Load() {
		return errAccountWiped
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		// On Windows, os.Rename may fail if destination exists and is temporarily locked; retry once after remove.
		if runtime.GOOS == "windows" {
			_ = os.Remove(path)
			if err2 := os.Rename(tmp, path); err2 == nil {
				return nil
			}
		}
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func (c *AgentConfig) privKey() (ed25519.PrivateKey, error) {
	b, err := base64.StdEncoding.DecodeString(c.PrivateKey)
	if err != nil || len(b) != ed25519.PrivateKeySize {
		return nil, errors.New("invalid Ed25519 private key in config")
	}
	return ed25519.PrivateKey(b), nil
}

// Set at build time via -ldflags "-X main.cnEntryOrigin=https://... -X main.siteOrigin=https://..."
var (
	cnEntryOrigin string
	siteOrigin    string
)

func (c *AgentConfig) overviewURL() string {
	return strings.TrimRight(c.Server, "/") + "/api/smartrealm/overview"
}

func (c *AgentConfig) signedPost(ctx context.Context, payload map[string]any, timeout time.Duration) ([]byte, int, error) {
	if c.LocalOnly {
		return nil, 0, errLocalOnly
	}
	priv, err := c.privKey()
	if err != nil {
		return nil, 0, err
	}
	payload["device"] = c.DeviceID
	payload["time"] = time.Now().Unix()
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, 0, err
	}
	sig := ed25519.Sign(priv, raw)
	sigB64 := base64.StdEncoding.EncodeToString(sig)

	doPost := func(targetURL string, tr http.RoundTripper) ([]byte, int, error) {
		req, rerr := http.NewRequestWithContext(ctx, http.MethodPost, targetURL, bytes.NewReader(raw))
		if rerr != nil {
			return nil, 0, rerr
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-SR-Control", "1")
		req.Header.Set("X-SR-Signature", sigB64)
		client := &http.Client{Timeout: timeout, CheckRedirect: noRedirect, Transport: tr}
		resp, derr := client.Do(req)
		if derr != nil {
			return nil, 0, derr
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		return body, resp.StatusCode, nil
	}

	if payload["kind"] == "access" || payload["kind"] == "networkBest" || payload["kind"] == "meshKey" || payload["kind"] == "peersRemote" || payload["kind"] == "peerStartRemote" || payload["kind"] == "securitySync" {
		// Observe the direct connection, not the configured HTTP proxy.
		directTr := &http.Transport{Proxy: nil, DisableKeepAlives: true}
		body, code, err := doPost(c.overviewURL(), directTr)
		if (err != nil || code != http.StatusOK) && payload["kind"] != "networkBest" {
			cnBase := strings.TrimRight(strings.TrimSpace(cnEntryOrigin), "/")
			if cnBase != "" && cnBase != strings.TrimRight(strings.TrimSpace(c.Server), "/") {
				if b2, c2, e2 := doPost(cnBase+"/api/smartrealm/overview", directTr); e2 == nil && c2 == http.StatusOK {
					return b2, c2, nil
				}
			}
		}
		return body, code, err
	}
	if c.transport == nil {
		return nil, 0, errors.New("proxy not initialized")
	}
	if primary := strings.TrimRight(strings.TrimSpace(siteOrigin), "/"); primary != "" && primary != strings.TrimRight(strings.TrimSpace(c.Server), "/") {
		b2, c2, e2 := doPost(primary+"/api/smartrealm/overview", c.transport)
		if e2 == nil && c2 < 500 {
			return b2, c2, nil
		}
	}
	return doPost(c.overviewURL(), c.transport)
}

// --- Clash / Mihomo External Controller helpers ---

type clashHistoryItem struct {
	Time  time.Time `json:"time"`
	Delay int       `json:"delay"`
}

type clashProxy struct {
	History []clashHistoryItem `json:"history"`
	Extra   map[string]struct {
		History []clashHistoryItem `json:"history"`
	} `json:"extra"`
	Type  string   `json:"type"`
	Now   string   `json:"now"`
	Fixed string   `json:"fixed"`
	All   []string `json:"all"`
}

type groupState struct {
	groupName  string
	nowClean   string
	nowRaw     string
	fixedClean string
	routes     []string
	rawByClean map[string]string
	history    map[string][][2]int64
}

func stripRouteSuffix(name string) string {
	s := strings.TrimSpace(name)
	for _, suf := range []string{routeSuffix, " → SSFP·Apple", " → SSFP·Windows", " → SSFP"} {
		if strings.HasSuffix(s, suf) {
			return strings.TrimSpace(strings.TrimSuffix(s, suf))
		}
	}
	return s
}

func proxyHistoryItems(p clashProxy) []clashHistoryItem {
	if extra, ok := p.Extra[probeEndpoint]; ok && len(extra.History) > 0 {
		return extra.History
	}
	return p.History
}

func discoverClashAPI(configured, secret string) string {
	candidates := []string{}
	if configured != "" {
		candidates = append(candidates, strings.TrimRight(configured, "/"))
	}
	candidates = append(candidates,
		"http://127.0.0.1:10814",
		"http://127.0.0.1:9090",
		"http://127.0.0.1:9097",
	)
	client := &http.Client{Timeout: 2 * time.Second}
	for _, base := range candidates {
		req, _ := http.NewRequest(http.MethodGet, base+"/version", nil)
		if secret != "" {
			req.Header.Set("Authorization", "Bearer "+secret)
		}
		resp, err := client.Do(req)
		if err == nil {
			resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return base
			}
		}
	}
	if configured != "" {
		return strings.TrimRight(configured, "/")
	}
	return "http://127.0.0.1:9090"
}

func clashRequest(ctx context.Context, base, secret, method, path string, body any, timeout time.Duration) ([]byte, int, error) {
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return nil, 0, err
		}
		r = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(base, "/")+path, r)
	if err != nil {
		return nil, 0, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if secret != "" {
		req.Header.Set("Authorization", "Bearer "+secret)
	}
	client := &http.Client{Timeout: timeout}
	resp, err := client.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	return data, resp.StatusCode, nil
}

// Use the controller's own completed URL-test round; a manual selector
// or a single successful ping is not evidence of the best route.
// group is the group actually carrying traffic (the live SSFP group when anti-fingerprint is on).
func bestMeasured(ctx context.Context, cfg *AgentConfig, base, group, current string) bool {
	proxies, err := fetchClashProxies(ctx, base, cfg.effectiveClashSecret())
	if err != nil {
		return false
	}
	if strings.TrimSpace(group) == "" {
		group = cfg.ProxyGroup
	}
	g := proxies[group]
	if !strings.EqualFold(g.Type, "URLTest") || g.Now != current || len(g.All) < 2 {
		return false
	}
	best := ""
	minDelay := 60001
	for _, name := range g.All {
		history := proxyHistoryItems(proxies[name])
		if len(history) == 0 {
			return false
		}
		last := history[len(history)-1]
		if age := time.Since(last.Time); age < 0 || age > 100*time.Second {
			return false
		}
		if last.Delay > 0 && last.Delay < minDelay {
			best = name
			minDelay = last.Delay
		}
	}
	return best == current
}

func readGroupState(ctx context.Context, apiBase, secret, groupName string) (*groupState, error) {
	raw, code, err := clashRequest(ctx, apiBase, secret, http.MethodGet, "/proxies", nil, 4*time.Second)
	if err != nil || code != 200 {
		return nil, fmt.Errorf("clash /proxies failed (code=%d err=%v)", code, err)
	}
	var parsed struct {
		Proxies map[string]clashProxy `json:"proxies"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, err
	}
	g, ok := parsed.Proxies[groupName]
	effectiveGroup := groupName
	// When Anti-Fingerprint SSFP is active (SR-EXIT-GUARD -> SSFP · Apple / SSFP · Windows),
	// read the live SSFP group so Overview, Nodes, speedtests, and Web telemetry reflect the exact active hop.
	if groupName == "SmartRealm" {
		if eg, hasEG := parsed.Proxies[exitGuardGroupName]; hasEG {
			egNow := strings.TrimSpace(eg.Now)
			if strings.HasPrefix(egNow, "SSFP") {
				if sg, hasSG := parsed.Proxies[egNow]; hasSG && len(sg.All) > 0 {
					g = sg
					ok = true
					effectiveGroup = egNow
				}
			}
		}
	}
	if !ok {
		return nil, fmt.Errorf("proxy group %q not found in Clash controller", groupName)
	}
	st := &groupState{
		groupName:  effectiveGroup,
		rawByClean: make(map[string]string, len(g.All)),
		history:    make(map[string][][2]int64, len(g.All)),
	}
	for _, rawName := range g.All {
		if rawName == "DIRECT" || rawName == "REJECT" || rawName == "COMPATIBLE" || rawName == "PASS" {
			continue
		}
		if !strings.HasSuffix(rawName, routeSuffix) && !strings.Contains(rawName, " → SSFP") && !strings.HasPrefix(rawName, "JMS-") && !strings.HasPrefix(rawName, "WgetCloud-") {
			continue
		}
		clean := stripRouteSuffix(rawName)
		if _, dup := st.rawByClean[clean]; dup {
			continue
		}
		st.routes = append(st.routes, clean)
		st.rawByClean[clean] = rawName

		items := proxyHistoryItems(parsed.Proxies[rawName])
		if len(items) > 10 {
			items = items[len(items)-10:]
		}
		if len(items) > 0 {
			pairs := make([][2]int64, 0, len(items))
			for _, it := range items {
				if it.Time.IsZero() || it.Delay < 0 || it.Delay > 60000 {
					continue
				}
				pairs = append(pairs, [2]int64{it.Time.Unix(), int64(it.Delay)})
			}
			if len(pairs) > 0 {
				st.history[clean] = pairs
			}
		}
	}
	if len(st.routes) == 0 {
		return nil, errors.New("no SmartRealm routes found in proxy group")
	}
	st.nowRaw = g.Now
	if st.nowRaw == "" || st.rawByClean[stripRouteSuffix(st.nowRaw)] != st.nowRaw {
		return nil, errors.New("current route is not in group")
	}
	st.nowClean = stripRouteSuffix(st.nowRaw)
	if g.Fixed != "" {
		st.fixedClean = stripRouteSuffix(g.Fixed)
	}
	return st, nil
}

func stripFastHopPrefix(raw string) string {
	s := strings.TrimSpace(raw)
	for _, pref := range []string{"Hop · ", "Hop·", "HOP · "} {
		if strings.HasPrefix(s, pref) {
			return strings.TrimSpace(strings.TrimPrefix(s, pref))
		}
	}
	return s
}

func readFastGroupState(ctx context.Context, apiBase, secret string) (*groupState, []trayRouteItem, error) {
	raw, code, err := clashRequest(ctx, apiBase, secret, http.MethodGet, "/proxies", nil, 4*time.Second)
	if err != nil || code != 200 {
		return nil, nil, fmt.Errorf("clash /proxies failed (code=%d err=%v)", code, err)
	}
	var parsed struct {
		Proxies map[string]clashProxy `json:"proxies"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, nil, err
	}
	g, ok := parsed.Proxies[fastTrackGroupName]
	if !ok {
		return nil, nil, fmt.Errorf("proxy group %q not found", fastTrackGroupName)
	}
	st := &groupState{
		rawByClean: make(map[string]string, len(g.All)),
		history:    make(map[string][][2]int64, len(g.All)),
	}
	nowClean := stripFastHopPrefix(g.Now)
	items := make([]trayRouteItem, 0, len(g.All))
	for _, rawName := range g.All {
		if rawName == "DIRECT" || rawName == "REJECT" || rawName == "COMPATIBLE" || rawName == "PASS" {
			continue
		}
		clean := stripFastHopPrefix(rawName)
		if clean == "" {
			continue
		}
		if _, dup := st.rawByClean[clean]; dup {
			continue
		}
		st.routes = append(st.routes, clean)
		st.rawByClean[clean] = rawName
		delayMs := 0
		if h := proxyHistoryItems(parsed.Proxies[rawName]); len(h) > 0 {
			last := h[len(h)-1]
			if last.Delay > 0 && last.Delay < 60000 {
				delayMs = last.Delay
			}
		}
		items = append(items, trayRouteItem{
			Name:    clean,
			DelayMs: delayMs,
			Active:  clean == nowClean,
		})
	}
	if len(st.routes) == 0 {
		return nil, nil, errors.New("no single-hop routes found in SR-FAST")
	}
	st.nowRaw = g.Now
	st.nowClean = nowClean
	if g.Fixed != "" {
		st.fixedClean = stripFastHopPrefix(g.Fixed)
	}
	return st, items, nil
}

func readFastAndUpdateTray(ctx context.Context, apiBase, secret string) error {
	fst, items, err := readFastGroupState(ctx, apiBase, secret)
	if err != nil {
		return err
	}
	updateTrayFastState(fst.nowClean, fst.fixedClean, items)
	return nil
}

func fetchClashProxies(ctx context.Context, apiBase, secret string) (map[string]clashProxy, error) {
	raw, code, err := clashRequest(ctx, apiBase, secret, http.MethodGet, "/proxies", nil, 4*time.Second)
	if err != nil || code != 200 {
		return nil, fmt.Errorf("clash /proxies failed (code=%d err=%v)", code, err)
	}
	var parsed struct {
		Proxies map[string]clashProxy `json:"proxies"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, err
	}
	return parsed.Proxies, nil
}

var (
	guardPinMu     sync.RWMutex
	guardPinOnce   sync.Once
	guardPinSource string // "" | "smart" | "manual"
	guardPinNode   string
)

func guardPinFilePath() string {
	return filepath.Join(agentDataDir(), "guard_pin.json")
}

func loadGuardPinSourceOnce() {
	guardPinOnce.Do(func() {
		raw, err := os.ReadFile(guardPinFilePath())
		if err != nil || len(raw) == 0 {
			return
		}
		var saved struct {
			Source string `json:"source"`
			Node   string `json:"node"`
		}
		if json.Unmarshal(raw, &saved) == nil {
			guardPinMu.Lock()
			guardPinSource = strings.TrimSpace(saved.Source)
			guardPinNode = strings.TrimSpace(saved.Node)
			guardPinMu.Unlock()
		}
	})
}

func setGuardPinSource(source, node string) {
	loadGuardPinSourceOnce()
	src := strings.TrimSpace(source)
	nd := strings.TrimSpace(node)
	guardPinMu.Lock()
	guardPinSource = src
	guardPinNode = nd
	guardPinMu.Unlock()
	if src == "" {
		_ = os.Remove(guardPinFilePath())
		return
	}
	if b, err := json.Marshal(map[string]string{"source": src, "node": nd}); err == nil {
		_ = os.WriteFile(guardPinFilePath(), b, 0o600)
	}
}

func resolveGuardFixedSource(fixed string) string {
	loadGuardPinSourceOnce()
	fixed = strings.TrimSpace(fixed)
	if fixed == "" {
		return ""
	}
	guardPinMu.RLock()
	src, node := guardPinSource, guardPinNode
	guardPinMu.RUnlock()
	if src == "smart" && node == fixed {
		return "smart"
	}
	return "manual"
}

// guardSyncGroups returns the group currently carrying guarded traffic (the live SSFP group when
// anti-fingerprint is on, otherwise defaultGroup) followed by companion groups that must mirror it
// so toggling SSFP never lands on a different node.
func guardSyncGroups(proxies map[string]clashProxy, defaultGroup string) (active string, companions []string) {
	active = defaultGroup
	if eg, ok := proxies[exitGuardGroupName]; ok {
		if now := strings.TrimSpace(eg.Now); strings.HasPrefix(now, "SSFP") {
			if _, exists := proxies[now]; exists {
				active = now
			}
		}
	}
	seen := map[string]bool{active: true}
	for _, gn := range []string{defaultGroup, ssfpTargetGroupForOS()} {
		if _, exists := proxies[gn]; exists && gn != "" && !seen[gn] {
			seen[gn] = true
			companions = append(companions, gn)
		}
	}
	return active, companions
}

// applyGuardSelection pins cleanNode on the group carrying guarded traffic and mirrors it into the
// companion groups. Failing on the active group is an error; companion failures are logged.
func applyGuardSelection(ctx context.Context, apiBase, secret, defaultGroup, cleanNode string) error {
	proxies, err := fetchClashProxies(ctx, apiBase, secret)
	if err != nil {
		return err
	}
	active, companions := guardSyncGroups(proxies, defaultGroup)
	pin := func(gn string) (bool, error) {
		for _, candidate := range proxies[gn].All {
			if stripRouteSuffix(candidate) != cleanNode && candidate != cleanNode {
				continue
			}
			_, sc, err := clashRequest(ctx, apiBase, secret, http.MethodPut, "/proxies/"+url.PathEscape(gn), map[string]string{"name": candidate}, 5*time.Second)
			if err == nil && (sc < 200 || sc >= 300) {
				err = fmt.Errorf("HTTP %d", sc)
			}
			return true, err
		}
		return false, nil
	}
	found, err := pin(active)
	if err != nil {
		return fmt.Errorf("切换 %s 失败: %w", active, err)
	}
	if !found {
		return fmt.Errorf("分组 %s 中不存在节点 %s", active, cleanNode)
	}
	for _, gn := range companions {
		if _, err := pin(gn); err != nil {
			log.Printf("guard select: mirror %q to %s failed: %v", cleanNode, gn, err)
		}
	}
	return nil
}

// applyGuardAuto clears manual pins on the active guarded group and its companions.
func applyGuardAuto(ctx context.Context, apiBase, secret, defaultGroup string) error {
	proxies, err := fetchClashProxies(ctx, apiBase, secret)
	if err != nil {
		return err
	}
	active, companions := guardSyncGroups(proxies, defaultGroup)
	unpin := func(gn string) error {
		_, sc, err := clashRequest(ctx, apiBase, secret, http.MethodDelete, "/proxies/"+url.PathEscape(gn), nil, 5*time.Second)
		if err == nil && (sc < 200 || sc >= 300) {
			err = fmt.Errorf("HTTP %d", sc)
		}
		return err
	}
	if err := unpin(active); err != nil {
		return fmt.Errorf("恢复 %s 自动择优失败: %w", active, err)
	}
	for _, gn := range companions {
		if err := unpin(gn); err != nil {
			log.Printf("guard auto: reset companion %s failed: %v", gn, err)
		}
	}
	return nil
}

func probeNodeDelay(ctx context.Context, apiBase, secret, node string) int {
	p := "/proxies/" + url.PathEscape(node) + "/delay?url=https%3A%2F%2Fwww.gstatic.com%2Fgenerate_204&timeout=5000"
	raw, code, err := clashRequest(ctx, apiBase, secret, http.MethodGet, p, nil, 6*time.Second)
	if err != nil || code != 200 {
		return 0
	}
	var res struct {
		Delay int `json:"delay"`
	}
	if err := json.Unmarshal(raw, &res); err != nil {
		return 0
	}
	return res.Delay
}

// --- Commands ---

func cmdEnroll(args []string) error {
	fs := flag.NewFlagSet("enroll", flag.ExitOnError)
	server := fs.String("server", "", "SmartRealm server URL (e.g. https://sub.example.com)")
	token := fs.String("token", "", "One-time pairing token from SmartRealm console (SR-...)")
	label := fs.String("name", "", "Human-friendly device name (optional)")
	clashAPI := fs.String("clash-api", "", "Clash/Mihomo external controller URL (auto-discovered if empty)")
	clashSecret := fs.String("clash-secret", "", "Clash/Mihomo controller secret (optional)")
	proxyURL := fs.String("proxy", "", "Local proxy URL for exit IP check (e.g. http://127.0.0.1:7890)")
	proxyGroup := fs.String("group", "SmartRealm", "Clash proxy group name")
	cfgPath := fs.String("config", defaultConfigPath(), "Config file path")
	_ = fs.Parse(args)

	if *server == "" || *token == "" {
		return errors.New("usage: smartrealm-agent enroll --server https://... --token SR-...")
	}
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return err
	}
	host := detectComputerName()
	model := detectHardwareModel()
	osUser := detectOSUser()
	machineID := detectMachineID()
	payload := map[string]any{
		"token":        strings.TrimSpace(*token),
		"public":       base64.StdEncoding.EncodeToString(pub),
		"hostname":     host,
		"model":        model,
		"osUser":       osUser,
		"machineId":    machineID,
		"agentVersion": "v" + agentVersion,
		"os":           runtime.GOOS,
		"arch":         runtime.GOARCH,
		"label":        strings.TrimSpace(*label),
	}
	raw, _ := json.Marshal(payload)
	endpoint := strings.TrimRight(*server, "/") + "/api/smartrealm/overview"
	req, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-SR-Enroll", "1")

	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("request failed: %w", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<16))
	var out struct {
		OK     bool   `json:"ok"`
		Detail string `json:"detail"`
		Data   struct {
			Install struct{ Interval, Controller, Proxy int } `json:"install"`
			Device  string                                    `json:"device"`
			ShortID string                                    `json:"shortId"`
			FID     string                                    `json:"fid"`
			Label   string                                    `json:"label"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		return fmt.Errorf("invalid server response (HTTP %d): %s", resp.StatusCode, string(body))
	}
	if !out.OK {
		return fmt.Errorf("enrollment rejected (HTTP %d): %s", resp.StatusCode, out.Detail)
	}

	opts := out.Data.Install
	if *clashAPI == "" && opts.Controller > 0 && opts.Controller <= 65535 {
		*clashAPI = fmt.Sprintf("http://127.0.0.1:%d", opts.Controller)
	}
	if *proxyURL == "" && opts.Proxy > 0 && opts.Proxy <= 65535 {
		*proxyURL = fmt.Sprintf("socks5h://127.0.0.1:%d", opts.Proxy)
	}
	detectedAPI := discoverClashAPI(*clashAPI, *clashSecret)
	hasExternal := findActiveClashAPI(context.Background(), *clashAPI, *clashSecret) != ""
	cfg := &AgentConfig{
		ReportInterval: opts.Interval,
		Server:         strings.TrimRight(*server, "/"),
		SelfHosted:     !builtInOrigins().owns(*server),
		DeviceID:       out.Data.Device,
		FID:            out.Data.FID,
		Label:          out.Data.Label,
		PrivateKey:     base64.StdEncoding.EncodeToString(priv),
		ClashAPI:       detectedAPI,
		ClashSecret:    *clashSecret,
		ProxyGroup:     *proxyGroup,
		ProxyURL:       *proxyURL,
		ManagedEnabled: !hasExternal,
	}
	if err := saveConfig(*cfgPath, cfg); err != nil {
		return err
	}
	fmt.Printf("Enrolled successfully!\n  Device ID : %s (%s)\n  Label     : %s\n  Sub FID   : %s\n  Clash API : %s\n  Config    : %s\n\nStart reporting with:\n  smartrealm-agent run\n",
		out.Data.ShortID, out.Data.Device, out.Data.Label, out.Data.FID, detectedAPI, *cfgPath)
	return nil
}

var (
	throughputMu     sync.Mutex
	throughputNode   string
	throughputAt     time.Time
	throughputMbps   float64
)

// measureBurst runs count short-interval HTTP 204 probes over the active proxy
// transport to measure real-time packet loss %, RFC-style jitter, and tail RTT.
func measureBurst(ctx context.Context, tr *http.Transport, targetURL string, count int) (lossPct int, jitterMs int, p95Ms int, medianMs int) {
	if count <= 0 || tr == nil {
		return 0, 0, 0, 0
	}
	client := &http.Client{Transport: tr, Timeout: 3 * time.Second}
	rtts := make([]int, 0, count)
	for i := 0; i < count; i++ {
		if ctx.Err() != nil {
			break
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
		if err != nil {
			continue
		}
		t0 := time.Now()
		resp, err := client.Do(req)
		if err == nil {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 512))
			resp.Body.Close()
			if resp.StatusCode >= 200 && resp.StatusCode < 400 {
				ms := int(time.Since(t0).Milliseconds())
				if ms <= 0 {
					ms = 1
				}
				rtts = append(rtts, ms)
			}
		}
		if i+1 < count {
			select {
			case <-ctx.Done():
				break
			case <-time.After(120 * time.Millisecond):
			}
		}
	}
	lossPct = (count - len(rtts)) * 100 / count
	if len(rtts) == 0 {
		return lossPct, 0, 0, 0
	}
	if len(rtts) > 1 {
		sumDiff := 0
		for i := 1; i < len(rtts); i++ {
			d := rtts[i] - rtts[i-1]
			if d < 0 {
				d = -d
			}
			sumDiff += d
		}
		jitterMs = sumDiff / (len(rtts) - 1)
	}
	sorted := make([]int, len(rtts))
	copy(sorted, rtts)
	sort.Ints(sorted)
	medianMs = sorted[len(sorted)/2]
	p95Ms = sorted[len(sorted)-1]
	return lossPct, jitterMs, p95Ms, medianMs
}

// measureThroughput downloads a lightweight 128KB burst through the full double-hop
// proxy path (cached 30m per node, or refreshed on manual measure) to catch bandwidth-throttled nodes.
func measureThroughput(ctx context.Context, tr *http.Transport, serverURL, node string, force bool) float64 {
	if tr == nil || strings.TrimSpace(serverURL) == "" {
		return 0
	}
	throughputMu.Lock()
	if !force && throughputNode == node && throughputMbps > 0 && time.Since(throughputAt) < 30*time.Minute {
		v := throughputMbps
		throughputMu.Unlock()
		return v
	}
	throughputMu.Unlock()

	u := strings.TrimRight(strings.TrimSpace(serverURL), "/") + "/api/smartrealm/mobile-enroll?burst=262144"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return 0
	}
	client := &http.Client{Transport: tr, Timeout: 8 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return 0
	}
	// Measure body streaming time AFTER TCP+TLS handshake & response headers
	// so double-hop handshake RTT (~1s) doesn't distort real bandwidth Mbps.
	t0 := time.Now()
	n, _ := io.Copy(io.Discard, io.LimitReader(resp.Body, 262144))
	resp.Body.Close()
	elapsed := time.Since(t0).Seconds()
	if resp.StatusCode != http.StatusOK || n < 65536 || elapsed <= 0.002 {
		return 0
	}
	mbps := float64(int((float64(n)*8.0/elapsed/1_000_000.0)*10+0.5)) / 10.0
	if mbps < 0.1 {
		mbps = 0.1
	}
	throughputMu.Lock()
	throughputNode = node
	throughputAt = time.Now()
	throughputMbps = mbps
	throughputMu.Unlock()
	return mbps
}

var (
	trafficMu      sync.Mutex
	trafficUpTotal int64
	trafficDnTotal int64
	trafficUpRate  int64
	trafficDnRate  int64
	trafficLoaded  bool
	trafficSaveAt  time.Time
)

func trafficFilePath() string {
	return filepath.Join(agentDataDir(), "traffic.json")
}

func loadTrafficTotals() {
	trafficMu.Lock()
	defer trafficMu.Unlock()
	if trafficLoaded {
		return
	}
	trafficLoaded = true
	p := trafficFilePath()
	if p == "" {
		return
	}
	raw, err := os.ReadFile(p)
	if err != nil || len(raw) == 0 {
		return
	}
	var st struct {
		Up   int64 `json:"up"`
		Down int64 `json:"down"`
	}
	if json.Unmarshal(raw, &st) == nil {
		if st.Up > 0 {
			trafficUpTotal = st.Up
		}
		if st.Down > 0 {
			trafficDnTotal = st.Down
		}
	}
}

func saveTrafficTotalsLocked() {
	p := trafficFilePath()
	if p == "" || accountWiped.Load() {
		return
	}
	_ = os.MkdirAll(filepath.Dir(p), 0o700)
	raw, err := json.Marshal(map[string]int64{
		"up":   trafficUpTotal,
		"down": trafficDnTotal,
	})
	if err != nil {
		return
	}
	tmp := p + ".tmp"
	if os.WriteFile(tmp, raw, 0o600) == nil {
		_ = os.Rename(tmp, p)
	}
}

func flushTrafficTotals() {
	trafficMu.Lock()
	if trafficLoaded {
		trafficSaveAt = time.Now()
		saveTrafficTotalsLocked()
	}
	trafficMu.Unlock()
}

func recordTrafficSample(up, down int64) {
	if up < 0 {
		up = 0
	}
	if down < 0 {
		down = 0
	}
	trafficMu.Lock()
	trafficUpRate = up
	trafficDnRate = down
	trafficUpTotal += up
	trafficDnTotal += down
	shouldSave := time.Since(trafficSaveAt) >= 30*time.Second
	if shouldSave {
		trafficSaveAt = time.Now()
		go func() {
			trafficMu.Lock()
			saveTrafficTotalsLocked()
			trafficMu.Unlock()
		}()
	}
	trafficMu.Unlock()
}

func snapshotTrafficTotals() (upTotal, downTotal, upRate, downRate int64) {
	trafficMu.Lock()
	defer trafficMu.Unlock()
	return trafficUpTotal, trafficDnTotal, trafficUpRate, trafficDnRate
}

// errRouteChanged：测速途中自动选路换了线路，这次的数据对不上任何一条线路，要重测。
var errRouteChanged = errors.New("测速期间线路自动切换")

func pushStatus(ctx context.Context, cfg *AgentConfig, apiBase, jobID, action string) error {
	secret := cfg.effectiveClashSecret()
	st, err := readGroupState(ctx, apiBase, secret, cfg.ProxyGroup)
	if err != nil {
		return err
	}
	// Immediately publish live Online + Routes to local desktop UI so the panel NEVER stays stuck
	// at "代理未开启 / 0 节点" if exitIP/speedtest is slow or url-test switches route mid-measurement.
	trayRoutesInit := make([]trayRouteItem, 0, len(st.routes))
	for _, cn := range st.routes {
		trayRoutesInit = append(trayRoutesInit, trayRouteItem{
			Name:   cn,
			Active: cn == st.nowClean,
		})
	}
	initDelay := 0
	if rows := st.history[st.nowClean]; len(rows) > 0 {
		initDelay = int(rows[len(rows)-1][1])
	}
	curSnap := snapshotTrayState()
	updateTrayState(trayState{
		Online:      true,
		Node:        st.nowClean,
		Fixed:       st.fixedClean,
		FixedSource: resolveGuardFixedSource(st.fixedClean),
		DelayMs:     func() int { if initDelay > 0 { return initDelay }; return curSnap.DelayMs }(),
		LossPct:     curSnap.LossPct,
		JitterMs:    curSnap.JitterMs,
		DownMbps:    curSnap.DownMbps,
		ExitIP:      curSnap.ExitIP,
		ServerURL:   cfg.Server,
		Routes:      trayRoutesInit,
	})
	if err := readFastAndUpdateTray(ctx, apiBase, secret); err != nil {
		// SR-FAST only exists in smart-split SmartRealm subscriptions; clear stale fast-track state otherwise.
		updateTrayFastState("", "", nil)
	}
	var allVals map[string]int
	if action == "all" {
		allVals, _ = runTraySpeedtest(ctx, speedTrackGuard, st.routes, 8, func(cn string) int {
			return probeNodeDelay(ctx, apiBase, secret, st.rawByClean[cn])
		})
	}
	exitIP, err := cfg.exitIP(ctx)
	if err != nil {
		return err
	}
	if expectedExit != "" && exitIP != expectedExit {
		return errors.New("unexpected proxy exit")
	}
	cold, warm, err := measurePair(ctx, cfg.transport, latencyURL)
	if err != nil {
		if action == "measure" && cold == 0 {
			return err
		}
		log.Printf("incomplete latency pair: %v", err)
	}
	lossPct, jitterMs, p95Ms, burstMed := measureBurst(ctx, cfg.transport, latencyURL, 5)
	if warm <= 0 && burstMed > 0 {
		warm = burstMed
	}
	downMbps := measureThroughput(ctx, cfg.transport, cfg.Server, st.nowClean, action == "measure")
	after, err := readGroupState(ctx, apiBase, secret, cfg.ProxyGroup)
	if err != nil || after.nowRaw != st.nowRaw || after.fixedClean != st.fixedClean {
		// Even if url-test switched routes during measurement, refresh tray immediately with the new active node
		if err == nil && after != nil && len(after.routes) > 0 {
			nextRoutes := make([]trayRouteItem, 0, len(after.routes))
			for _, cn := range after.routes {
				nextRoutes = append(nextRoutes, trayRouteItem{Name: cn, Active: cn == after.nowClean})
			}
			updateTrayState(trayState{
				Online:      true,
				Node:        after.nowClean,
				Fixed:       after.fixedClean,
				FixedSource: resolveGuardFixedSource(after.fixedClean),
				DelayMs:     warm,
				LossPct:     lossPct,
				JitterMs:    jitterMs,
				DownMbps:    downMbps,
				ExitIP:      exitIP,
				ServerURL:   cfg.Server,
				Routes:      nextRoutes,
			})
		}
		return errRouteChanged
	}
	effectiveFixed := st.fixedClean
	fixedSrc := resolveGuardFixedSource(effectiveFixed)
	delay := cold
	if rows := st.history[st.nowClean]; len(rows) > 0 {
		delay = int(rows[len(rows)-1][1])
	}
	tUp, tDown, uRate, dRate := snapshotTrafficTotals()
	payload := map[string]any{
		"kind":        "status",
		"routes":      st.routes,
		"node":        st.nowClean,
		"fixed":       effectiveFixed,
		"fixedSource": fixedSrc,
		"delay":       delay,
		"cold":        cold,
		"warm":        warm,
		"lossPct":     lossPct,
		"jitterMs":    jitterMs,
		"p95Ms":       p95Ms,
		"downMbps":    downMbps,
		"trafficUp":   tUp,
		"trafficDown": tDown,
		"upRate":      uRate,
		"downRate":    dRate,
		"ip":          exitIP,
		"strategy":    "native",
	}
	if len(st.history) > 0 {
		payload["history"] = st.history
	}
	if effectiveFixed != "" {
		if fixedSrc == "smart" {
			payload["strategy"] = "scored"
		} else {
			payload["strategy"] = "manual"
		}
	}
	trayDelay := warm
	if trayDelay <= 0 {
		trayDelay = delay
	}
	trayRoutes := make([]trayRouteItem, 0, len(st.routes))
	for _, cn := range st.routes {
		trayRoutes = append(trayRoutes, trayRouteItem{
			Name:   cn,
			Active: cn == st.nowClean,
		})
	}
	updateTrayState(trayState{
		Online:      true,
		Node:        st.nowClean,
		Fixed:       effectiveFixed,
		FixedSource: fixedSrc,
		DelayMs:     trayDelay,
		LossPct:     lossPct,
		JitterMs:    jitterMs,
		DownMbps:    downMbps,
		ExitIP:      exitIP,
		ServerURL:   cfg.Server,
		Routes:      trayRoutes,
	})
	if jobID != "" {
		payload["id"] = jobID
	}
	if action == "all" && len(allVals) > 0 {
		payload["values"] = allVals
		updateTrayNodeDelays(allVals)
	}
	_, code, err := cfg.signedPost(ctx, payload, 15*time.Second)
	if err != nil {
		return err
	}
	if code != 200 {
		return fmt.Errorf("status post returned HTTP %d", code)
	}
	if effectiveFixed == "" && delay > 0 && jobID == "" && bestMeasured(ctx, cfg, apiBase, st.groupName, st.nowRaw) {
		_, code, err = cfg.signedPost(ctx, map[string]any{"kind": "networkBest", "node": st.nowClean, "ms": delay}, 5*time.Second)
		if err != nil || (code != 200 && code != 400) {
			log.Printf("network recommendation unavailable (HTTP %d)", code)
		}
	}
	return nil
}

func clashControllerAlive(ctx context.Context, apiBase, secret string) bool {
	if strings.TrimSpace(apiBase) == "" {
		return false
	}
	_, sc, err := clashRequest(ctx, apiBase, secret, http.MethodGet, "/version", nil, 1500*time.Millisecond)
	return err == nil && sc == http.StatusOK
}

// findActiveClashAPI returns the first reachable local Clash/Mihomo controller URL,
// or "" if v2rayN/Mihomo is currently closed/stopped.
func findActiveClashAPI(ctx context.Context, configured, secret string) string {
	seen := map[string]bool{}
	candidates := []string{}
	add := func(u string) {
		u = strings.TrimRight(strings.TrimSpace(u), "/")
		if u != "" && !seen[u] {
			seen[u] = true
			candidates = append(candidates, u)
		}
	}
	add(configured)
	for _, u := range []string{
		"http://127.0.0.1:10814",
		"http://127.0.0.1:10813",
		"http://127.0.0.1:10812",
		"http://127.0.0.1:9090",
		"http://127.0.0.1:9097",
		"http://127.0.0.1:10815",
		"http://127.0.0.1:10816",
		"http://127.0.0.1:9091",
	} {
		add(u)
	}
	for _, base := range candidates {
		if ctx.Err() != nil {
			return ""
		}
		if clashControllerAlive(ctx, base, secret) {
			return base
		}
	}
	return ""
}

func parseSemverTuple(v string) ([3]int, bool) {
	v = strings.TrimSpace(strings.TrimPrefix(strings.TrimPrefix(v, "v"), "V"))
	parts := strings.Split(v, ".")
	if len(parts) != 3 {
		return [3]int{}, false
	}
	var out [3]int
	for i := 0; i < 3; i++ {
		n, err := strconv.Atoi(parts[i])
		if err != nil || n < 0 {
			return [3]int{}, false
		}
		out[i] = n
	}
	return out, true
}

// compareSemver returns 1 if a > b, -1 if a < b, 0 if equal or invalid.
func compareSemver(a, b string) int {
	pa, okA := parseSemverTuple(a)
	pb, okB := parseSemverTuple(b)
	if !okA || !okB {
		return 0
	}
	for i := 0; i < 3; i++ {
		if pa[i] != pb[i] {
			if pa[i] > pb[i] {
				return 1
			}
			return -1
		}
	}
	return 0
}

type stagedUpgrade struct {
	Version   string
	Kind      string // "binary" | "mac_app"
	ExePath   string
	TmpPath   string // for "binary"
	AppDir    string // for "mac_app"
	StageDir  string // for "mac_app"
	NewAppDir string // for "mac_app"
	TotalSize int64
	Origin    string
	Server    string // where the installer comes from, see program_install_windows.go
	Sums      []byte // signed manifest, for "binary"
	Sig       string
}

var (
	upgradeStateMu   sync.RWMutex
	upgradeState     trayUpgradeState
	stagedUpgradeMu  sync.Mutex
	stagedUpgradeVal *stagedUpgrade
	upgradeCancelMu  sync.Mutex
	upgradeCancelFn  context.CancelFunc
)

func setUpgradeProgress(st trayUpgradeState) {
	upgradeStateMu.Lock()
	upgradeState = st
	upgradeStateMu.Unlock()
}

func getUpgradeProgress() trayUpgradeState {
	upgradeStateMu.RLock()
	defer upgradeStateMu.RUnlock()
	return upgradeState
}

func setStagedUpgrade(st *stagedUpgrade) {
	stagedUpgradeMu.Lock()
	stagedUpgradeVal = st
	stagedUpgradeMu.Unlock()
}

func getStagedUpgrade() *stagedUpgrade {
	stagedUpgradeMu.Lock()
	defer stagedUpgradeMu.Unlock()
	return stagedUpgradeVal
}

func stagedUpgradeIntact(st *stagedUpgrade) bool {
	if st == nil || st.Version == "" {
		return false
	}
	if st.Kind == "mac_app" {
		if st.NewAppDir == "" {
			return false
		}
		_, err := os.Stat(filepath.Join(st.NewAppDir, "Contents", "MacOS", "SmartRealm"))
		return err == nil
	}
	if st.TmpPath == "" {
		return false
	}
	info, err := os.Stat(st.TmpPath)
	return err == nil && !info.IsDir() && info.Size() > 1<<20
}

func preserveConfigArgs(args []string) []string {
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--config" || a == "-config" {
			if i+1 < len(args) {
				return []string{"--config", args[i+1]}
			}
		} else if strings.HasPrefix(a, "--config=") || strings.HasPrefix(a, "-config=") {
			return []string{a}
		}
	}
	return nil
}

func releaseDownloadOrigins(server string) []string {
	out := make([]string, 0, 2)
	add := func(raw string) {
		u := strings.TrimRight(strings.TrimSpace(raw), "/")
		if u == "" {
			return
		}
		for _, ex := range out {
			if strings.EqualFold(ex, u) {
				return
			}
		}
		out = append(out, u)
	}
	// Prefer fast domestic mirror first, then primary origin as fallback.
	add(cnEntryOrigin)
	add(server)
	return out
}

func downloadVerifiedReleaseBinary(ctx context.Context, origins []string, targetVersion string) (asset releaseAsset, binName string, err error) {
	ext := ""
	if runtime.GOOS == "windows" {
		ext = ".exe"
	}
	binName = fmt.Sprintf("smartrealm-agent-%s-%s%s", runtime.GOOS, runtime.GOARCH, ext)
	asset, err = downloadVerifiedReleaseAsset(ctx, origins, targetVersion, binName)
	return asset, binName, err
}

// releaseAsset is a verified release file together with the signed manifest that proves it.
type releaseAsset struct {
	Data, Sums []byte
	Sig        string
	Host       string
}

// checkOriginVersion 用签名清单核对 release-notes.json，并确认其中最新版本就是要安装的版本。
func checkOriginVersion(sums []byte, sig string, notes []byte, want string) error {
	if err := verifyReleaseArtifactWithPubKey(releaseVerifyPubKeyHex, sums, sig, "release-notes.json", notes); err != nil {
		return err
	}
	list, err := parseReleaseNotesJSON(notes)
	if err != nil {
		return err
	}
	if len(list) == 0 || list[0].Version != want {
		got := "未知"
		if len(list) > 0 {
			got = list[0].Version
		}
		return fmt.Errorf("该来源当前是 %s，不是 %s", got, want)
	}
	return nil
}

func downloadVerifiedReleaseAsset(ctx context.Context, origins []string, targetVersion string, assetName string) (releaseAsset, error) {
	if len(origins) == 0 {
		return releaseAsset{}, errors.New("未配置发布服务器地址")
	}

	var lastErr error
	cnHost := extractHostFromOrigin(cnEntryOrigin)

	for _, origin := range origins {
		if ctx.Err() != nil {
			return releaseAsset{}, ctx.Err()
		}
		base := strings.TrimRight(strings.TrimSpace(origin), "/") + "/agent/"
		srcHost := extractHostFromOrigin(origin)
		var client *http.Client
		if cnHost != "" && strings.EqualFold(srcHost, cnHost) {
			client = directCoreHTTPClient(120 * time.Second)
		} else {
			client = &http.Client{Timeout: 120 * time.Second}
		}

		fetch := func(urlStr string, limit int64, reportProgress bool) ([]byte, error) {
			req, rerr := http.NewRequestWithContext(ctx, http.MethodGet, urlStr, nil)
			if rerr != nil {
				return nil, rerr
			}
			resp, derr := client.Do(req)
			if derr != nil {
				return nil, derr
			}
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				return nil, fmt.Errorf("HTTP %d from %s", resp.StatusCode, urlStr)
			}
			if !reportProgress {
				return io.ReadAll(io.LimitReader(resp.Body, limit))
			}
			total := resp.ContentLength
			var buf bytes.Buffer
			if total > 0 && total < limit {
				buf.Grow(int(total))
			}
			chunk := make([]byte, 32*1024)
			var done int64
			startTime := time.Now()
			lastReport := time.Time{}
			sampleAt := startTime
			var sampleBytes int64
			var smoothSpeed float64
			lr := io.LimitReader(resp.Body, limit)
			for {
				if ctx.Err() != nil {
					return nil, ctx.Err()
				}
				n, rerr := lr.Read(chunk)
				if n > 0 {
					buf.Write(chunk[:n])
					done += int64(n)
					now := time.Now()
					if dt := now.Sub(sampleAt).Seconds(); dt >= 0.35 {
						inst := float64(done-sampleBytes) / dt
						if smoothSpeed == 0 {
							smoothSpeed = inst
						} else {
							smoothSpeed = smoothSpeed*0.6 + inst*0.4
						}
						sampleAt = now
						sampleBytes = done
					}
					if now.Sub(lastReport) >= 100*time.Millisecond || rerr == io.EOF {
						lastReport = now
						pct := 12
						msg := fmt.Sprintf("正在下载 %s…", targetVersion)
						if total > 0 {
							frac := float64(done) / float64(total)
							pct = 8 + int(frac*78.0)
							if pct > 86 {
								pct = 86
							}
							msg = fmt.Sprintf("正在下载 %s 安装包 (%d%%)", targetVersion, int(frac*100.0))
						}
						spd := int64(smoothSpeed)
						if spd <= 0 {
							if elapsed := now.Sub(startTime).Seconds(); elapsed > 0.05 {
								spd = int64(float64(done) / elapsed)
							}
						}
						setUpgradeProgress(trayUpgradeState{
							Active:         true,
							TargetVersion:  targetVersion,
							Stage:          "downloading",
							Message:        msg,
							BytesDone:      done,
							BytesTotal:     total,
							SpeedBytesPerS: spd,
							Percent:        pct,
							CanCancel:      true,
							SourceOrigin:   srcHost,
						})
					}
				}
				if rerr == io.EOF {
					break
				}
				if rerr != nil {
					return nil, rerr
				}
			}
			return buf.Bytes(), nil
		}

		setUpgradeProgress(trayUpgradeState{
			Active:        true,
			TargetVersion: targetVersion,
			Stage:         "manifest",
			Message:       "正在获取校验清单与 Ed25519 签名…",
			Percent:       4,
			CanCancel:     true,
			SourceOrigin:  srcHost,
		})
		sumRaw, err := fetch(base+"SHA256SUMS.txt", 1<<16, false)
		if err != nil {
			lastErr = fmt.Errorf("download SHA256SUMS.txt (%s): %w", srcHost, err)
			continue
		}
		sigRaw, err := fetch(base+"SHA256SUMS.txt.sig", 4096, false)
		if err != nil {
			lastErr = fmt.Errorf("download SHA256SUMS.txt.sig (%s): %w", srcHost, err)
			continue
		}
		if err := verifyReleaseSignatureWithPubKey(releaseVerifyPubKeyHex, sumRaw, string(sigRaw)); err != nil {
			lastErr = err
			continue
		}
		// 清单里签过名的更新日志写着这个来源当前的版本。发布期间各镜像可能不同步，
		// 版本不符就换下一个来源，避免下载完几十 MB 才在自检时发现是旧包、再等十分钟重试。
		if bytes.Contains(sumRaw, []byte("release-notes.json")) {
			notes, err := fetch(base+"release-notes.json", maxReleaseNotesBytes, false)
			if err == nil {
				err = checkOriginVersion(sumRaw, string(sigRaw), notes, targetVersion)
			}
			if err != nil {
				lastErr = fmt.Errorf("%s: %w", srcHost, err)
				log.Printf("hot-upgrade: skip origin %v", lastErr)
				continue
			}
		}
		binBytes, err := fetch(base+assetName, 64<<20, true)
		if err != nil {
			if ctx.Err() != nil {
				return releaseAsset{Host: srcHost}, ctx.Err()
			}
			lastErr = fmt.Errorf("download %s (%s): %w", assetName, srcHost, err)
			continue
		}
		setUpgradeProgress(trayUpgradeState{
			Active:        true,
			TargetVersion: targetVersion,
			Stage:         "verifying",
			Message:       "正在校验 Ed25519 离线签名与 SHA256…",
			BytesDone:     int64(len(binBytes)),
			BytesTotal:    int64(len(binBytes)),
			Percent:       90,
			SourceOrigin:  srcHost,
		})
		if err := verifyReleaseArtifactWithPubKey(releaseVerifyPubKeyHex, sumRaw, string(sigRaw), assetName, binBytes); err != nil {
			lastErr = err
			continue
		}
		return releaseAsset{Data: binBytes, Sums: sumRaw, Sig: string(sigRaw), Host: srcHost}, nil
	}
	if lastErr == nil {
		lastErr = errors.New("下载发布包失败")
	}
	return releaseAsset{}, lastErr
}

// stageHotUpgrade downloads, Ed25519-verifies, and smoke-tests targetVersion on disk,
// stopping cleanly at Stage="ready" so the user can explicitly confirm installation.
func stageHotUpgrade(ctx context.Context, cfg *AgentConfig, targetVersion string) (*stagedUpgrade, error) {
	if compareSemver(targetVersion, "v"+agentVersion) <= 0 {
		return nil, fmt.Errorf("当前已是最新版本 v%s", agentVersion)
	}
	// Reuse already-verified staged package on disk if intact.
	if existing := getStagedUpgrade(); existing != nil && existing.Version == targetVersion && stagedUpgradeIntact(existing) {
		setUpgradeProgress(trayUpgradeState{
			Active:         false,
			ReadyToInstall: true,
			TargetVersion:  targetVersion,
			Stage:          "ready",
			Message:        fmt.Sprintf("%s 已下载并通过 Ed25519 验签与自检，等待你确认安装", targetVersion),
			BytesDone:      existing.TotalSize,
			BytesTotal:     existing.TotalSize,
			Percent:        100,
			SourceOrigin:   existing.Origin,
		})
		return existing, nil
	}
	failUpgrade := func(err error) (*stagedUpgrade, error) {
		if errors.Is(err, context.Canceled) {
			setUpgradeProgress(trayUpgradeState{})
			return nil, err
		}
		setUpgradeProgress(trayUpgradeState{
			Active:        false,
			TargetVersion: targetVersion,
			Stage:         "error",
			Message:       "更新失败：" + err.Error(),
			Error:         err.Error(),
		})
		return nil, err
	}
	exePath, err := os.Executable()
	if err != nil {
		return failUpgrade(fmt.Errorf("resolve executable: %w", err))
	}
	if resolved, rerr := filepath.EvalSymlinks(exePath); rerr == nil && resolved != "" {
		exePath = resolved
	}
	origins := releaseDownloadOrigins(cfg.Server)
	log.Printf("hot-upgrade: staging release %s (current v%s, origins=%v) ...", targetVersion, agentVersion, origins)

	if st, herr := stagePlatformSignedApp(ctx, origins, targetVersion, exePath); st != nil && herr == nil {
		setStagedUpgrade(st)
		setUpgradeProgress(trayUpgradeState{
			Active:         false,
			ReadyToInstall: true,
			TargetVersion:  targetVersion,
			Stage:          "ready",
			Message:        fmt.Sprintf("%s 已下载并通过 Ed25519 验签与自检，等待你确认安装", targetVersion),
			BytesDone:      st.TotalSize,
			BytesTotal:     st.TotalSize,
			Percent:        100,
			SourceOrigin:   st.Origin,
		})
		log.Printf("hot-upgrade: macOS signed .app %s staged & ready for install confirmation", targetVersion)
		return st, nil
	} else if herr != nil {
		if errors.Is(herr, context.Canceled) {
			return failUpgrade(herr)
		}
		log.Printf("hot-upgrade: signed .app staging skipped/failed (%v), falling back to binary staging", herr)
	}

	asset, binName, err := downloadVerifiedReleaseBinary(ctx, origins, targetVersion)
	if err != nil {
		return failUpgrade(err)
	}
	binBytes, srcHost := asset.Data, asset.Host
	tmpPath, err := upgradeStagingPath(exePath)
	if err != nil {
		return failUpgrade(err)
	}
	if err := os.WriteFile(tmpPath, binBytes, 0o755); err != nil {
		return failUpgrade(fmt.Errorf("stage %s: %w", tmpPath, err))
	}
	setUpgradeProgress(trayUpgradeState{
		Active:        true,
		TargetVersion: targetVersion,
		Stage:         "testing",
		Message:       "正在运行新版本冒烟自检…",
		BytesDone:     int64(len(binBytes)),
		BytesTotal:    int64(len(binBytes)),
		Percent:       95,
		SourceOrigin:  srcHost,
	})
	smokeCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	out, err := exec.CommandContext(smokeCtx, tmpPath, "version").CombinedOutput()
	cancel()
	if err != nil || !strings.Contains(string(out), "smartrealm-agent "+targetVersion) {
		_ = os.Remove(tmpPath)
		return failUpgrade(fmt.Errorf("pre-flight check failed for %s (err=%v, out=%q)", binName, err, strings.TrimSpace(string(out))))
	}
	st := &stagedUpgrade{
		Version:   targetVersion,
		Kind:      "binary",
		ExePath:   exePath,
		TmpPath:   tmpPath,
		TotalSize: int64(len(binBytes)),
		Origin:    srcHost,
		Server:    cfg.Server,
		Sums:      asset.Sums,
		Sig:       asset.Sig,
	}
	setStagedUpgrade(st)
	setUpgradeProgress(trayUpgradeState{
		Active:         false,
		ReadyToInstall: true,
		TargetVersion:  targetVersion,
		Stage:          "ready",
		Message:        fmt.Sprintf("%s 已下载并通过 Ed25519 验签与自检，等待你确认安装", targetVersion),
		BytesDone:      st.TotalSize,
		BytesTotal:     st.TotalSize,
		Percent:        100,
		SourceOrigin:   srcHost,
	})
	log.Printf("hot-upgrade: Ed25519 + SHA256 + smoke test OK (%s) — staged & ready for install confirmation", strings.TrimSpace(string(out)))
	return st, nil
}

// commitStagedUpgrade atomically swaps the verified staged artifact into place and restarts into the new version.
func commitStagedUpgrade(st *stagedUpgrade, beforeExec func(), reopenWindow bool) error {
	if !stagedUpgradeIntact(st) {
		err := errors.New("安装包文件已失效，请重新下载更新")
		setUpgradeProgress(trayUpgradeState{
			Active:        false,
			TargetVersion: "",
			Stage:         "error",
			Message:       "安装失败：" + err.Error(),
			Error:         err.Error(),
		})
		return err
	}
	setUpgradeProgress(trayUpgradeState{
		Active:        true,
		TargetVersion: st.Version,
		Stage:         "restarting",
		Message:       fmt.Sprintf("正在安装 %s 并自动重启…", st.Version),
		BytesDone:     st.TotalSize,
		BytesTotal:    st.TotalSize,
		Percent:       100,
		SourceOrigin:  st.Origin,
	})
	log.Printf("hot-upgrade: committing staged %s (%s, reopenWindow=%v) ...", st.Version, st.Kind, reopenWindow)
	var err error
	if st.Kind == "mac_app" {
		err = commitStagedSignedApp(st, beforeExec, reopenWindow)
	} else {
		err = commitBinaryUpgrade(st, beforeExec, reopenWindow)
	}
	if err != nil {
		setUpgradeProgress(trayUpgradeState{
			Active:        false,
			TargetVersion: st.Version,
			Stage:         "error",
			Message:       "安装失败：" + err.Error(),
			Error:         err.Error(),
		})
	}
	return err
}

// performHotUpgrade runs stage + immediate silent commit (for unattended auto-upgrade / remote /upgrade).
func performHotUpgrade(ctx context.Context, cfg *AgentConfig, targetVersion string, force bool, beforeExec func()) error {
	if !force && cfg.DisableAutoUpgrade {
		return nil
	}
	if compareSemver(targetVersion, "v"+agentVersion) <= 0 {
		return nil
	}
	st, err := stageHotUpgrade(ctx, cfg, targetVersion)
	if err != nil {
		return err
	}
	return commitStagedUpgrade(st, beforeExec, false)
}

func cleanupUpgradeResidue() {
	exePath, err := os.Executable()
	if err != nil {
		return
	}
	if resolved, rerr := filepath.EvalSymlinks(exePath); rerr == nil && resolved != "" {
		exePath = resolved
	}
	_ = os.Remove(exePath + ".old")
	_ = os.Remove(exePath + ".new")
	if appDir := detectMacAppBundle(exePath); appDir != "" {
		_ = os.RemoveAll(appDir + ".old")
		_ = os.RemoveAll(filepath.Join(filepath.Dir(appDir), ".smartrealm-upgrade-stage"))
	}
}

func cmdRun(args []string) error {
	return cmdRunWithMode(args, false)
}

func tryFocusOrTakeoverRunningInstance(interactiveLaunch bool) bool {
	client := &http.Client{Timeout: 800 * time.Millisecond}
	resp, err := client.Get("http://" + localStatusListenAddr + "/version")
	if err != nil || resp == nil {
		return false
	}
	var info struct {
		Exe string `json:"exe"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&info)
	resp.Body.Close()

	myExe, _ := os.Executable()
	if r, err := filepath.EvalSymlinks(myExe); err == nil && r != "" {
		myExe = r
	}
	// If the user opened SmartRealm.app while an old CLI ~/.local/bin/smartrealm-agent is running,
	// cleanly ask the old CLI daemon to quit and hand over to SmartRealm.app!
	if strings.Contains(myExe, ".app/") && info.Exe != "" && !strings.Contains(info.Exe, ".app/") {
		log.Printf("single-instance: SmartRealm.app taking over from legacy CLI agent (%s) ...", info.Exe)
		registerLoginAutostart()
		if req, e1 := newLocalControlRequest("/shutdown"); e1 == nil {
			if r2, e2 := client.Do(req); e2 == nil && r2 != nil {
				r2.Body.Close()
			}
		}
		if runtime.GOOS == "darwin" {
			home, _ := os.UserHomeDir()
			plist := filepath.Join(home, "Library", "LaunchAgents", "ai.smartrealm.agent.plist")
			_ = exec.Command("launchctl", "bootout", fmt.Sprintf("gui/%d/ai.smartrealm.agent", os.Getuid())).Run()
			_ = exec.Command("pkill", "-f", ".local/bin/smartrealm-agent").Run()
			_ = plist
		}
		time.Sleep(800 * time.Millisecond)
		return false
	}

	// Same app already running: ONLY pop main window to front on explicit user double-click
	// (interactiveLaunch == true). Background `run` spawns (e.g. launchd/schtasks) must exit silently
	// without ever un-minimizing or stealing focus from the user!
	if interactiveLaunch {
		if req, e1 := newLocalControlRequest("/show"); e1 == nil {
			if r2, e2 := client.Do(req); e2 == nil && r2 != nil {
				r2.Body.Close()
			}
		}
	}
	return true
}

// disableDarwinLaunchKeepAlive migrates legacy KeepAlive=true LaunchAgent plists to KeepAlive=false
// and purges any lingering in-memory launchd KeepAlive zombie job (when not running under launchd itself)
// so macOS launchd NEVER resurrects or pops up SmartRealm on a 10s timer!
func disableDarwinLaunchKeepAlive() {
	if runtime.GOOS != "darwin" {
		return
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return
	}
	plistPath := filepath.Join(home, "Library", "LaunchAgents", "ai.smartrealm.agent.plist")
	raw, err := os.ReadFile(plistPath)
	if err == nil {
		txt := string(raw)
		updated := strings.ReplaceAll(txt, "<key>KeepAlive</key>\n  <true/>", "<key>KeepAlive</key>\n  <false/>")
		updated = strings.ReplaceAll(updated, "<key>KeepAlive</key><true/>", "<key>KeepAlive</key><false/>")
		updated = strings.ReplaceAll(updated, "<key>KeepAlive</key>\n\t<true/>", "<key>KeepAlive</key>\n\t<false/>")
		if updated != txt {
			_ = os.WriteFile(plistPath, []byte(updated), 0o644)
		}
	}
	if os.Getenv("XPC_SERVICE_NAME") != "ai.smartrealm.agent" {
		_ = exec.Command("/bin/launchctl", "remove", "ai.smartrealm.agent").Run()
	}
}

func cmdRunWithMode(args []string, interactiveLaunch bool) error {
	fs := flag.NewFlagSet("run", flag.ExitOnError)
	cfgPath := fs.String("config", defaultConfigPath(), "Config file path")
	interval := fs.Duration("interval", 0, "Telemetry report interval")
	headless := fs.Bool("headless", false, "Run without desktop system tray icon")
	showPanel := fs.Bool("show", false, "Open main desktop panel window on startup")
	waitPID := fs.Int("wait-pid", 0, "Wait for previous process PID to exit before startup")
	local := fs.Bool("local", false, "First run: use this computer locally without signing in or contacting any server")
	_ = fs.Parse(args)

	if *waitPID > 0 {
		waitForPIDExit(*waitPID, 15*time.Second)
	}

	if handOverToProtectedProgram() {
		return nil
	}

	effectiveShow := interactiveLaunch || *showPanel

	// Single-instance guard: never spawn duplicate tray icons or competing mihomo processes!
	if !*headless && tryFocusOrTakeoverRunningInstance(effectiveShow) {
		return nil
	}
	// Only the surviving instance may clean up: another running instance could be mid-upgrade and still need
	// its staged download or the .old rollback copy.
	if !*headless || !isLocalInstanceAnswering() {
		cleanupUpgradeResidue()
		if usual := defaultConfigPath(); *cfgPath == usual {
			adoptDataDir()
			*cfgPath = defaultConfigPath()
		}
		go adoptProtectedProgram()
	}

	cfg, err := loadConfig(*cfgPath)
	if err != nil && *local {
		if err := createLocalConfig(*cfgPath); err != nil {
			return err
		}
		cfg, err = loadConfig(*cfgPath)
	}
	if err != nil {
		if *headless {
			return err
		}
		// Brand-new desktop double-click launch: open GUI activation wizard instead of exiting!
		return cmdRunWithOnboarding(*cfgPath, *interval, *headless)
	}
	return runActiveAgent(cfg, *cfgPath, *interval, *headless, effectiveShow)
}

func cmdRunWithOnboarding(cfgPath string, interval time.Duration, headless bool) error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	var enrolledMu sync.Mutex
	var enrolledCfg *AgentConfig
	enrolledCh := make(chan *AgentConfig, 1)
	localCh := make(chan struct{}, 1)

	webSrv := builtInOrigins().webOrigin()

	// 账号登录和手动输入激活码，最后都走这一个激活函数。
	enroll := func(token, label, server string) error {
		newCfg, err := enrollInProcess(ctx, builtInOrigins(), server, token, label, cfgPath)
		if err != nil {
			return err
		}
		enrolledMu.Lock()
		enrolledCfg = newCfg
		enrolledMu.Unlock()
		select {
		case enrolledCh <- newCfg:
		default:
		}
		return nil
	}
	loginer := newLoginEnroller(siteOrigin, enroll)

	runWithTray(ctx, stop, headless, webSrv, trayCallbacks{
		AutoOpenPanel: true,
		NeedsEnroll: func() bool {
			enrolledMu.Lock()
			defer enrolledMu.Unlock()
			return enrolledCfg == nil
		},
		OnEnroll: enroll,
		OnUseLocal: func() error {
			if err := createLocalConfig(cfgPath); err != nil {
				return err
			}
			registerLoginAutostart()
			select {
			case localCh <- struct{}{}:
			default:
			}
			return nil
		},
		OnLoginEnroll: func(req loginEnrollRequest) (loginEnrollResult, error) {
			return loginer.submit(ctx, req)
		},
	}, func() {
		select {
		case <-ctx.Done():
			return
		case <-localCh:
			time.Sleep(localModeRestartDelay)
			restartSelf(cfgPath, "--show") // 本地模式接下来要导入订阅，直接打开主窗口
			stop()
		case <-enrolledCh:
			// Spawn fresh active SmartRealm process cleanly (macOS Cocoa NSApp cannot be run twice in one PID)
			time.Sleep(300 * time.Millisecond)
			if exe, err := os.Executable(); err == nil && exe != "" {
				c := exec.Command(exe, "run", "--config", cfgPath)
				hideSubprocessWindow(c)
				_ = c.Start()
			}
			stop()
		}
	})
	return nil
}

func runActiveAgent(cfg *AgentConfig, cfgPathVal string, intervalVal time.Duration, headlessVal bool, interactiveLaunch bool) error {
	cfgPath := &cfgPathVal
	interval := &intervalVal
	headless := &headlessVal
	if *interval == 0 {
		*interval = 30 * time.Second
		if cfg.ReportInterval == 60 || cfg.ReportInterval == 120 {
			*interval = time.Duration(cfg.ReportInterval) * time.Second
		}
	}
	if *interval < time.Second {
		return errors.New("invalid interval")
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	model := detectHardwareModel()
	osUser := detectOSUser()
	machineID := detectMachineID()
	trimLogIfOversized(*cfgPath)
	closeLogFile := setupAgentLogFile(*cfgPath)
	defer closeLogFile()
	loadTrafficTotals()

	var proxyActive atomic.Bool
	var activeClashMu sync.RWMutex
	var activeClashBase string
	var usingBuiltin atomic.Bool
	getActiveClashBase := func() string {
		activeClashMu.RLock()
		defer activeClashMu.RUnlock()
		return activeClashBase
	}
	setActiveClashBase := func(v string) {
		activeClashMu.Lock()
		activeClashBase = v
		activeClashMu.Unlock()
	}

	official := cfg.detachOfficial()
	if cfg.LocalOnly {
		log.Printf("local-mode: 本地使用，不连接服务器")
	} else if cfg.SelfHosted {
		log.Printf("self-hosted: 只连接自建服务器 %s", cfg.Server)
	}
	coreMgr := newCoreManager(*cfgPath, cfg)
	coreMgr.AdoptIfRunning(ctx)
	coreMgr.StartExitGuardLoop(ctx)
	coreMgr.StartLocalDNSWatchLoop(ctx)
	coreMgr.StartCoreLogLoop(ctx)
	coreMgr.StartCoreUpdateLoop(ctx)
	var subRevisions subRevisionSync
	coreMgr.StartTrafficMonitorLoop(ctx)
	coreMgr.StartSecuritySyncLoop(ctx)
	healStaleSystemTUNDNS(coreMgr.IsRunning() && cfg.ManagedTUN)
	healStaleLoopbackSystemProxy(cfg.ManagedEnabled)
	defer coreMgr.Stop()

	heartbeatPokeCh := make(chan struct{}, 1)
	pokeHeartbeat := func() {
		select {
		case heartbeatPokeCh <- struct{}{}:
		default:
		}
	}

	meshMgr := newMeshManager(*cfgPath, cfg)
	meshMgr.SetOnStateChange(func(active bool) {
		coreMgr.SetMeshRouting(ctx, active)
		pokeHeartbeat()
	})
	defer meshMgr.Stop()

	var cfgMu sync.RWMutex
	remoteMgr := newRemoteManager(*cfgPath, cfg)
	remoteMgr.SetOnStateChange(pokeHeartbeat)
	defer remoteMgr.Stop()
	pubRemoteMgr := newPublicRemoteManager("", cfg, remoteMgr)
	remoteMgr.SetICEServerProvider(pubRemoteMgr.CurrentICEServers)
	pubRemoteMgr.SetOnICEConfigUpdate(remoteMgr.BroadcastICEServers)
	defer pubRemoteMgr.StopHost()
	defer pubRemoteMgr.CloseAllViewerBridges()
	meshMgr.SetRemoteManager(remoteMgr)
	if remOK, remCustom, _ := coreMgr.RemoteServiceAllowed(); remOK {
		if cfg.RemoteEnabled {
			go func() {
				if err := remoteMgr.Start(ctx, meshMgr.SelfIP()); err != nil {
					log.Printf("remote: auto-start failed: %v", err)
				} else {
					pubRemoteMgr.StartHost(ctx)
				}
			}()
		} else {
			go remoteMgr.AdoptIfRunning(ctx, "")
		}
		if remCustom {
			log.Printf("profiles: remote control enabled via user self-hosted relay (%s)", cfg.CustomRemoteRelayURL)
		}
	} else {
		log.Printf("profiles: Remote Control held offline (external/unsubscribed profile without self-hosted relay)")
	}

	if meshOK, meshCustom, _ := coreMgr.MeshServiceAllowed(); meshOK {
		if cfg.effectiveMeshMode() == "builtin" {
			go func() {
				if err := meshMgr.Start(ctx); err != nil {
					log.Printf("tsnet: %s：%v", meshStartFailText, err)
				}
			}()
		}
		if meshCustom {
			log.Printf("profiles: mesh enabled via user self-hosted Headscale (%s)", cfg.CustomMeshControlURL)
		}
	} else {
		log.Printf("profiles: Mesh held offline (external/unsubscribed profile without self-hosted Headscale)")
	}
	go meshMgr.keepAlive(ctx, func() bool {
		cfgMu.RLock()
		want := cfg.effectiveMeshMode() == "builtin"
		cfgMu.RUnlock()
		allowed, _, _ := coreMgr.MeshServiceAllowed()
		return want && allowed
	})

	var triggerUpgradeMu sync.Mutex
	var triggerUpgradeFn func(string)
	closeLocalServer := startLocalVersionServer(ctx, stop, cfg, model, osUser, &proxyActive, getActiveClashBase, coreMgr, func(target string) {
		triggerUpgradeMu.Lock()
		fn := triggerUpgradeFn
		triggerUpgradeMu.Unlock()
		if fn != nil {
			go fn(target)
		}
	})
	defer closeLocalServer()

	log.Printf("smartrealm-agent v%s started (device=%s os=%s/%s autoUpgrade=%v) — following v2rayN/Mihomo state",
		agentVersion, cfg.DeviceID[:8], runtime.GOOS, runtime.GOARCH, !cfg.DisableAutoUpgrade)
	setDesktopNotifyEnabled(!cfg.DisableDesktopNotify)
	if runtime.GOOS == "darwin" {
		disableDarwinLaunchKeepAlive()
	}

	var upgradeMu sync.Mutex
	var latestVerMu sync.RWMutex
	var cachedLatestVer string
	var latestVerCheckedAt int64 // 最近一次成功问到服务器的时间；失败不更新，界面不能把失败说成"刚检查过"
	markLatestVerChecked := func() {
		latestVerMu.Lock()
		latestVerCheckedAt = time.Now().Unix()
		latestVerMu.Unlock()
	}
	setCachedLatestVer := func(v string) {
		v = strings.TrimSpace(v)
		if v == "" {
			return
		}
		latestVerMu.Lock()
		cachedLatestVer = v
		latestVerMu.Unlock()
	}
	getCachedLatestVer := func() string {
		latestVerMu.RLock()
		defer latestVerMu.RUnlock()
		return cachedLatestVer
	}
	checkLatestVerNow := func(cctx context.Context) (string, bool, error) {
		if cfg.LocalOnly {
			return "v" + agentVersion, false, errors.New("本地使用模式不联网检查更新，新版本请到你下载安装包的地方获取")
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
		body, code, err := cfg.signedPost(cctx, msg, 8*time.Second)
		if err != nil || code != http.StatusOK {
			return getCachedLatestVer(), false, fmt.Errorf("检查更新失败 (HTTP %d, %v)", code, err)
		}
		var ack struct {
			LatestVersion string `json:"latestVersion"`
		}
		if err := json.Unmarshal(body, &ack); err != nil {
			return getCachedLatestVer(), false, err
		}
		markLatestVerChecked()
		lv := strings.TrimSpace(ack.LatestVersion)
		if lv != "" {
			setCachedLatestVer(lv)
		} else {
			lv = "v" + agentVersion
		}
		return lv, compareSemver(lv, "v"+agentVersion) > 0, nil
	}
	go func() {
		select {
		case <-ctx.Done():
			return
		case <-time.After(4 * time.Second):
			cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
			_, _, _ = checkLatestVerNow(cctx)
			cancel()
		}
	}()
	buildUpgradeBeforeExec := func(cancelActive context.CancelFunc) func() {
		return func() {
			if cancelActive != nil {
				cancelActive()
			}
			// Run cleanup with a hard 3s ceiling so Windows systray.Quit() or subprocess
			// teardown can NEVER block atomicSwapAndRestart from spawning the new exe.
			// Detach built-in Mihomo (instead of killing it) so proxy traffic does NOT drop
			// during hot-upgrade; the new process adopts it immediately on boot.
			cleanDone := make(chan struct{})
			go func() {
				processHandover.Store(true)
				// 先告诉正在远程控制本机的人「要重启了」，再停组网和公网通道。
				// 顺序反过来的话通知发不出去，对方只会看到一直黑屏。
				remoteDone := make(chan struct{})
				go func() {
					defer close(remoteDone)
					remoteMgr.Stop()
					pubRemoteMgr.StopHost()
					pubRemoteMgr.CloseAllViewerBridges()
				}()
				coreMgr.DetachForHotUpgrade()
				select {
				case <-remoteDone:
				case <-time.After(1500 * time.Millisecond):
				}
				meshMgr.StopForHotUpgrade()
				flushTrafficTotals()
				closeLocalServer()
				if cfg.transport != nil {
					cfg.transport.CloseIdleConnections()
				}
				close(cleanDone)
			}()
			select {
			case <-cleanDone:
			case <-time.After(3 * time.Second):
				log.Printf("hot-upgrade: cleanup timed out after 3s — proceeding with restart")
			}
			// On Windows, fyne.io/systray.Quit() can block or race main(); only fire non-blockingly.
			trayDone := make(chan struct{})
			go func() {
				stopTray()
				close(trayDone)
			}()
			select {
			case <-trayDone:
			case <-time.After(300 * time.Millisecond):
			}
		}
	}
	lastUpgradeAttempt := map[string]time.Time{}
	tryHotUpgrade := func(latestVer string, cancelActive context.CancelFunc, force bool) {
		latestVer = strings.TrimSpace(latestVer)
		if (!force && cfg.DisableAutoUpgrade) || compareSemver(latestVer, "v"+agentVersion) <= 0 {
			return
		}
		upgradeMu.Lock()
		if !force {
			if prev, ok := lastUpgradeAttempt[latestVer]; ok && time.Since(prev) < 10*time.Minute {
				upgradeMu.Unlock()
				return
			}
		}
		lastUpgradeAttempt[latestVer] = time.Now()
		upgradeMu.Unlock()

		if err := performHotUpgrade(ctx, cfg, latestVer, force, buildUpgradeBeforeExec(cancelActive)); err != nil {
			log.Printf("hot-upgrade to %s skipped/failed (will retry later): %v", latestVer, err)
		}
	}
	triggerUpgradeMu.Lock()
	triggerUpgradeFn = func(target string) {
		tryHotUpgrade(target, nil, true)
	}
	triggerUpgradeMu.Unlock()

	var trayActionMu sync.RWMutex
	var trayMeasureFn func()
	var trayAllFn func()
	var traySelectFn func(node string)
	var trayAutoFn func()
	var trayAllFastFn func()
	var traySelectFastFn func(node string)
	var trayAutoFastFn func()
	var sessionCancelMu sync.Mutex
	var activeSessionCancel context.CancelFunc
	cancelCurrentSession := func() {
		sessionCancelMu.Lock()
		fn := activeSessionCancel
		sessionCancelMu.Unlock()
		if fn != nil {
			fn()
		}
	}

	// Immediately enforce resource isolation on every profile switch (custom <-> SmartRealm):
	// switching to a custom external subscription tears down Mesh/Remote so zero SmartRealm
	// server resources are consumed; switching back resumes them if previously enabled.
	coreMgr.SetOnProfileChange(func(activeID string) {
		cancelCurrentSession()
		if coreMgr.IsCustomProfileActive() {
			if !cfg.HasCustomRemoteRelay() {
				remoteMgr.StopDeliberately() // 先通知对方，再断公网通道
				pubRemoteMgr.StopHost()
				pubRemoteMgr.CloseAllViewerBridges()
			}
			if !cfg.HasCustomMesh() {
				meshMgr.Stop()
			}
			log.Printf("profiles: enforced resource isolation on custom profile %s (customRelay=%v customMesh=%v)", activeID, cfg.HasCustomRemoteRelay(), cfg.HasCustomMesh())
			return
		}
		cfgMu.RLock()
		wantMesh := cfg.effectiveMeshMode() == "builtin"
		wantRemote := cfg.RemoteEnabled
		cfgMu.RUnlock()
		if meshOK, _, _ := coreMgr.MeshServiceAllowed(); meshOK && wantMesh && !meshMgr.IsRunning() && !meshMgr.IsConnecting() {
			go func() {
				if err := meshMgr.Start(ctx); err != nil {
					log.Printf("profiles: resume mesh on SmartRealm switch failed: %v", err)
				}
			}()
		}
		if remOK, _, _ := coreMgr.RemoteServiceAllowed(); remOK && wantRemote {
			go func() {
				if err := remoteMgr.Start(ctx, meshMgr.SelfIP()); err != nil {
					log.Printf("profiles: resume remote on SmartRealm switch failed: %v", err)
				} else {
					pubRemoteMgr.StartHost(ctx)
				}
			}()
		}
	})

	type serverPeerRemote struct {
		DeviceID      string `json:"deviceId"`
		Computer      string `json:"computer"`
		OS            string `json:"os"`
		MeshIP        string `json:"meshIp"`
		RemoteRunning bool   `json:"remoteRunning"`
		RemoteURL     string `json:"remoteUrl"`
		PublicKey     string `json:"publicKey,omitempty"`
	}
	var peersRemoteMu sync.Mutex
	var peersRemoteCache []serverPeerRemote
	var peersRemoteAt time.Time
	var peersRemoteInFlight bool
	var peersKeyForceAt time.Time
	doPeersRemoteQuery := func() []serverPeerRemote {
		if allowed, _ := coreMgr.SmartRealmServicesAllowed(); !allowed {
			return nil
		}
		raw, code, err := cfg.signedPost(ctx, map[string]any{"kind": "peersRemote"}, 8*time.Second)
		if err != nil || code != http.StatusOK {
			return nil
		}
		var resp struct {
			Peers           []serverPeerRemote `json:"peers"`
			WebRemotePubKey string             `json:"webRemotePubKey"`
		}
		if json.Unmarshal(raw, &resp) != nil {
			return nil
		}
		if pk := strings.TrimSpace(resp.WebRemotePubKey); pk != "" {
			remoteMgr.SetWebRemotePubKey(pk)
			if cfg.WebRemotePubKey != pk {
				cfg.WebRemotePubKey = pk
				_ = saveConfig(*cfgPath, cfg)
			}
		}
		peersRemoteMu.Lock()
		peersRemoteCache = resp.Peers
		peersRemoteAt = time.Now()
		cp := append([]serverPeerRemote(nil), peersRemoteCache...)
		peersRemoteMu.Unlock()
		return cp
	}
	// Stale-while-revalidate: non-forced calls return cached peers in <1us and refresh asynchronously (30s TTL)
	// so local /api/state never blocks on overseas network RTT.
	fetchPeersRemote := func(force bool) []serverPeerRemote {
		if force {
			return doPeersRemoteQuery()
		}
		peersRemoteMu.Lock()
		cp := append([]serverPeerRemote(nil), peersRemoteCache...)
		stale := peersRemoteAt.IsZero() || time.Since(peersRemoteAt) >= 30*time.Second
		if stale && !peersRemoteInFlight {
			peersRemoteInFlight = true
			peersRemoteMu.Unlock()
			go func() {
				defer func() {
					peersRemoteMu.Lock()
					peersRemoteInFlight = false
					peersRemoteMu.Unlock()
				}()
				_ = doPeersRemoteQuery()
			}()
			return cp
		}
		peersRemoteMu.Unlock()
		return cp
	}

	// Wire cryptographic same-account peer public key lookup for Ed25519 passwordless auth
	// (works across both Mesh and Public WebRTC P2P / 443 Relay, rate-limited against miss storms).
	samePeerKey := func(viewerDeviceID string) (ed25519.PublicKey, bool) {
		target := strings.ToLower(strings.TrimSpace(viewerDeviceID))
		if target == "" {
			return nil, false
		}
		findIn := func(list []serverPeerRemote) (ed25519.PublicKey, bool) {
			for _, sp := range list {
				if strings.EqualFold(strings.TrimSpace(sp.DeviceID), target) && strings.TrimSpace(sp.PublicKey) != "" {
					raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(sp.PublicKey))
					if err == nil && len(raw) == ed25519.PublicKeySize {
						return ed25519.PublicKey(raw), true
					}
				}
			}
			return nil, false
		}
		if pub, ok := findIn(fetchPeersRemote(false)); ok {
			return pub, true
		}
		peersRemoteMu.Lock()
		canForce := time.Since(peersKeyForceAt) >= 15*time.Second
		if canForce {
			peersKeyForceAt = time.Now()
		}
		peersRemoteMu.Unlock()
		if !canForce {
			return nil, false
		}
		return findIn(fetchPeersRemote(true))
	}
	remoteMgr.SetSameAccountPeerKeyLookup(samePeerKey)
	meshMgr.SetPeerKeyLookup(samePeerKey)

	// Cmd-Q, Dock quit, logout and SIGTERM end the macOS app through NSApp terminate, which never returns to Go:
	// the same cleanup is registered as terminate hook so proxy/TUN/DNS never outlive the app.
	quitCleanup := sync.OnceFunc(func() {
		flushTrafficTotals()
		coreMgr.Stop()
		remoteMgr.Stop() // 先通知对方，再断公网通道，理由同热更新
		pubRemoteMgr.StopHost()
		pubRemoteMgr.CloseAllViewerBridges()
		meshMgr.Stop()
	})
	setAppTerminateHook(quitCleanup)

	// 本地模式下用户主动登录：登记成功后换上新身份并重启，自己导入的订阅和规则都保留。
	var localEnroll func(token, label, server string) error
	var localLogin func(req loginEnrollRequest) (loginEnrollResult, error)
	var localWebOrigin string
	if cfg.LocalOnly {
		// 仅在用户点击网页入口时使用，不写回 cfg.Server 或后台服务地址。
		localWebOrigin = official.webOrigin()
		localEnroll = func(token, label, server string) error {
			next, err := enrollInProcess(ctx, official, server, token, label, *cfgPath)
			if err != nil {
				return err
			}
			// 退出过程中还会保存设置，内存里也要换成新身份，否则会把刚登记的覆盖掉。
			coreMgr.mu.Lock()
			*cfg = *next
			coreMgr.mu.Unlock()
			disableDarwinLaunchKeepAlive() // 否则系统会把旧进程再拉起来，与新进程抢
			restartSelf(*cfgPath, "--show")
			time.AfterFunc(localModeRestartDelay, stop)
			return nil
		}
		loginer := newLoginEnroller(official.site, localEnroll)
		localLogin = func(req loginEnrollRequest) (loginEnrollResult, error) { return loginer.submit(ctx, req) }
	}

	runWithTray(ctx, stop, *headless, cfg.Server, trayCallbacks{
		AutoOpenPanel:  interactiveLaunch,
		LocalWebOrigin: localWebOrigin,
		OnEnroll:       localEnroll,
		OnLoginEnroll:  localLogin,
		OnMeasure: func() {
			trayActionMu.RLock()
			fn := trayMeasureFn
			trayActionMu.RUnlock()
			if fn != nil {
				fn()
			} else {
				tid := "local-measure-" + time.Now().Format("150405.000")
				trayTaskStart(tid, "本机", "measure", "")
				trayTaskFinish(tid, "", errors.New("代理内核尚未就绪，请先启动内置内核"))
			}
		},
		OnAll: func() {
			trayActionMu.RLock()
			fn := trayAllFn
			trayActionMu.RUnlock()
			if fn != nil {
				fn()
			} else {
				tid := "local-all-" + time.Now().Format("150405.000")
				trayTaskStart(tid, "本机", "all", "")
				trayTaskFinish(tid, "", errors.New("代理内核尚未就绪，请先启动内置内核"))
			}
		},
		OnSelect: func(node string) {
			trayActionMu.RLock()
			fn := traySelectFn
			trayActionMu.RUnlock()
			if fn != nil {
				fn(node)
			} else {
				tid := "local-select-" + time.Now().Format("150405.000")
				trayTaskStart(tid, "本机", "select", node)
				trayTaskFinish(tid, node, errors.New("代理内核尚未就绪，请先启动内置内核"))
			}
		},
		OnAuto: func() {
			trayActionMu.RLock()
			fn := trayAutoFn
			trayActionMu.RUnlock()
			if fn != nil {
				fn()
			} else {
				tid := "local-auto-" + time.Now().Format("150405.000")
				trayTaskStart(tid, "本机", "auto", "")
				trayTaskFinish(tid, "", errors.New("代理内核尚未就绪，请先启动内置内核"))
			}
		},
		OnAllFast: func() {
			trayActionMu.RLock()
			fn := trayAllFastFn
			trayActionMu.RUnlock()
			if fn != nil {
				fn()
			} else {
				tid := "local-fast-all-" + time.Now().Format("150405.000")
				trayTaskStart(tid, "本机", "allFast", "")
				trayTaskFinish(tid, "", errors.New("当前订阅或内核状态不支持极速单跳测速"))
			}
		},
		OnSelectFast: func(node string) {
			trayActionMu.RLock()
			fn := traySelectFastFn
			trayActionMu.RUnlock()
			if fn != nil {
				fn(node)
			} else {
				tid := "local-fast-select-" + time.Now().Format("150405.000")
				trayTaskStart(tid, "本机", "selectFast", node)
				trayTaskFinish(tid, node, errors.New("当前订阅或内核状态不支持极速单跳切换"))
			}
		},
		OnAutoFast: func() {
			trayActionMu.RLock()
			fn := trayAutoFastFn
			trayActionMu.RUnlock()
			if fn != nil {
				fn()
			} else {
				tid := "local-fast-auto-" + time.Now().Format("150405.000")
				trayTaskStart(tid, "本机", "autoFast", "")
				trayTaskFinish(tid, "", errors.New("当前订阅或内核状态不支持极速单跳择优"))
			}
		},
		OnCheckConflicts: func() ProxyConflictReport {
			return coreMgr.DetectProxyConflicts(true)
		},
		OnRepairSysProxy: func() (ProxyConflictReport, error) {
			return coreMgr.RepairSystemProxy()
		},
		OnKillCompetingProcs: func(pid int) (KillCompetingResult, error) {
			return coreMgr.KillCompetingProxyProcs(pid)
		},
		OnQuit: func() {
			quitCleanup()
			// On macOS, ensure an older KeepAlive=true LaunchAgent registration never resurrects the app after user quits.
			if runtime.GOOS == "darwin" {
				disableDarwinLaunchKeepAlive()
				_ = exec.Command("launchctl", "remove", "ai.smartrealm.agent").Start()
			}
		},
		OnRelaunch: func() {
			processHandover.Store(true)
			flushTrafficTotals()
			coreMgr.DetachForHotUpgrade()
			remoteMgr.Stop() // 先通知对方，再断公网通道，理由同热更新
			pubRemoteMgr.StopHost()
			pubRemoteMgr.CloseAllViewerBridges()
			meshMgr.StopForHotUpgrade()
			exePath, err := os.Executable()
			if err == nil && exePath != "" {
				if resolved, err2 := filepath.EvalSymlinks(exePath); err2 == nil && resolved != "" {
					exePath = resolved
				}
				switch runtime.GOOS {
				case "darwin":
					if appDir := detectMacAppBundle(exePath); appDir != "" {
						_ = exec.Command("/bin/sh", "-c", `sleep 0.45; /usr/bin/open -n "$1" >/dev/null 2>&1 &`, "_", appDir).Start()
					} else {
						_ = exec.Command("/bin/sh", "-c", `sleep 0.45; "$1" run >/dev/null 2>&1 &`, "_", exePath).Start()
					}
				case "windows":
					cmd := exec.Command("cmd.exe", "/C", `ping 127.0.0.1 -n 2 >NUL && start "" "`+exePath+`"`)
					hideSubprocessWindow(cmd)
					_ = cmd.Start()
				default:
					_ = exec.Command("/bin/sh", "-c", `sleep 0.45; "$1" run >/dev/null 2>&1 &`, "_", exePath).Start()
				}
			}
			os.Exit(0)
		},
		OnProbeExitGuard: func() {
			if allowed, _ := coreMgr.ProtectionAllowed(); !allowed {
				return
			}
			pCtx, cancel := context.WithTimeout(ctx, exitProbeTimeout+5*time.Second)
			defer cancel()
			coreMgr.TriggerExitGuardProbeManual(pCtx)
		},
		OnSetSSFPMode: func(enable bool) error {
			// 本机配置里没有抗指纹通道时会先同步一次订阅，网络差时要多等一会
			sCtx, cancel := context.WithTimeout(ctx, 45*time.Second)
			defer cancel()
			if err := coreMgr.SetSSFPMode(sCtx, enable); err != nil {
				log.Printf("core: SetSSFPMode(%v) failed: %v", enable, err)
				return err
			}
			return nil
		},
		OnSeverGuardConns: func() int {
			sCtx, cancel := context.WithTimeout(ctx, 6*time.Second)
			defer cancel()
			return coreMgr.SeverGuardConnections(sCtx)
		},
		GetSecurityEvents: func() []securityEventItem {
			return coreMgr.SecurityEvents()
		},
		OnClearSecurityEvents: func() {
			coreMgr.ClearSecurityEvents()
		},
		GetRoutingSplit: func(reqCtx context.Context) (RoutingSplitConfig, []AppCandidate, bool, string) {
			rCtx, cancel := context.WithTimeout(reqCtx, 6*time.Second)
			defer cancel()
			cfg := coreMgr.GetRoutingSplitConfig()
			apps := coreMgr.ListAppCandidates(rCtx)
			st := coreMgr.Status(false)
			return cfg, apps, st.FastAvailable, st.FastActiveNode
		},
		GetRoutingDomestic: func() (bool, []string) {
			return coreMgr.DomesticDirectEnabled(), coreMgr.DomesticGuardDomains()
		},
		OnAddLocalNodes: func(reqCtx context.Context, text string) (int, error) {
			rCtx, cancel := context.WithTimeout(reqCtx, 30*time.Second)
			defer cancel()
			return coreMgr.AddLocalNodes(rCtx, text)
		},
		OnExportSettings: func(private bool) (string, error) {
			content, err := coreMgr.ExportSettings(private)
			if err != nil {
				return "", err
			}
			home, err := os.UserHomeDir()
			if err != nil {
				return "", err
			}
			path, err := saveSettingsFile(filepath.Join(home, "Downloads"), content, time.Now())
			if err == nil {
				_ = revealLocalPath(path)
			}
			return path, err
		},
		OnImportSettings: func(reqCtx context.Context, raw []byte) (SettingsImportResult, error) {
			rCtx, cancel := context.WithTimeout(reqCtx, 90*time.Second)
			defer cancel()
			res, prefs, err := coreMgr.ImportSettings(rCtx, raw)
			if err != nil {
				return res, err
			}
			cfgMu.Lock()
			defer cfgMu.Unlock()
			prefs.applyTo(cfg)
			return res, saveConfig(*cfgPath, cfg)
		},
		OnDeleteLocalNode: func(reqCtx context.Context, name string) error {
			rCtx, cancel := context.WithTimeout(reqCtx, 20*time.Second)
			defer cancel()
			return coreMgr.DeleteLocalNode(rCtx, name)
		},
		OnSetLocalRules: func(reqCtx context.Context, rules []LocalRule, off []string) error {
			rCtx, cancel := context.WithTimeout(reqCtx, 20*time.Second)
			defer cancel()
			return coreMgr.SetLocalRules(rCtx, rules, off)
		},
		OnSetRoutingSplit: func(reqCtx context.Context, next RoutingSplitConfig) error {
			rCtx, cancel := context.WithTimeout(reqCtx, 15*time.Second)
			defer cancel()
			err := coreMgr.SetRoutingSplitConfig(rCtx, next)
			if err == nil && coreMgr.IsRunning() {
				if fst, items, ferr := readFastGroupState(rCtx, managedControllerURL, cfg.effectiveClashSecret()); ferr == nil && fst != nil {
					updateTrayFastState(fst.nowClean, fst.fixedClean, items)
				} else {
					updateTrayFastState("", "", nil)
				}
			}
			return err
		},
		OnFetchIPPure: func(reqCtx context.Context, refresh bool) IPPureResult {
			if allowed, why := coreMgr.ProtectionAllowed(); !allowed {
				return IPPureResult{OK: false, Error: why}
			}
			if !refresh {
				if cached := snapshotCachedIPPure(); cached != nil && cached.OK && time.Now().Unix()-cached.CheckedAt < 300 {
					return *cached
				}
			}
			rCtx, cancel := context.WithTimeout(reqCtx, 15*time.Second)
			defer cancel()
			return coreMgr.FetchLocalIPPure(rCtx)
		},
		GetCheckupStore: func() CheckupStoreResponse {
			return coreMgr.CheckupStoreSnapshot()
		},
		OnRunCheckup: func(reqCtx context.Context) LocalCheckupReport {
			if allowed, why := coreMgr.ProtectionAllowed(); !allowed {
				return LocalCheckupReport{
					IPPure:    IPPureResult{OK: false, Error: why},
					CheckedAt: time.Now().Unix(),
				}
			}
			rCtx, cancel := context.WithTimeout(reqCtx, 28*time.Second)
			defer cancel()
			return coreMgr.RunLocalCheckup(rCtx)
		},
		GetTrafficMonitor: func(reqCtx context.Context) TrafficMonitorSnapshot {
			rCtx, cancel := context.WithTimeout(reqCtx, 4*time.Second)
			defer cancel()
			return coreMgr.TrafficMonitorSnapshot(rCtx)
		},
		OnControlMonitor: func(reqCtx context.Context, action string) TrafficMonitorSnapshot {
			rCtx, cancel := context.WithTimeout(reqCtx, 4*time.Second)
			defer cancel()
			return coreMgr.ControlTrafficMonitor(rCtx, action)
		},
		GetProfiles: func() ProfilesSnapshot {
			return coreMgr.ProfilesSnapshot()
		},
		OnImportProfile: func(reqCtx context.Context, name, subURL, rawYAML string, activate bool) (SubscriptionProfile, error) {
			iCtx, cancel := context.WithTimeout(reqCtx, 25*time.Second)
			defer cancel()
			return coreMgr.ImportCustomProfile(iCtx, name, subURL, rawYAML, activate)
		},
		OnSetLocalExit: func(reqCtx context.Context, in LocalExitConfig) error {
			sCtx, cancel := context.WithTimeout(reqCtx, 25*time.Second)
			defer cancel()
			return coreMgr.SetLocalExit(sCtx, in)
		},
		OnSetSelfExit: func(reqCtx context.Context, ip string) error {
			sCtx, cancel := context.WithTimeout(reqCtx, setSelfExitTimeout)
			defer cancel()
			return coreMgr.SetSelfExitIP(sCtx, ip)
		},
		OnSwitchProfile: func(reqCtx context.Context, id string) error {
			sCtx, cancel := context.WithTimeout(reqCtx, 25*time.Second)
			defer cancel()
			return coreMgr.SwitchProfile(sCtx, id)
		},
		OnRefreshProfile: func(reqCtx context.Context, id string) (SubscriptionProfile, error) {
			rCtx, cancel := context.WithTimeout(reqCtx, 25*time.Second)
			defer cancel()
			if strings.TrimSpace(id) == "" || strings.TrimSpace(id) == smartRealmProfileID {
				err := coreMgr.ReloadSubscription(rCtx, "")
				snap := coreMgr.ProfilesSnapshot()
				if len(snap.Profiles) > 0 {
					return snap.Profiles[0], err
				}
				return SubscriptionProfile{ID: smartRealmProfileID, Name: smartRealmProfileName, Kind: "smartrealm"}, err
			}
			return coreMgr.RefreshCustomProfile(rCtx, id)
		},
		OnDeleteProfile: func(reqCtx context.Context, id string) error {
			dCtx, cancel := context.WithTimeout(reqCtx, 15*time.Second)
			defer cancel()
			return coreMgr.DeleteCustomProfile(dCtx, id)
		},
		OnSelectProfileGroup: func(group string) {
			coreMgr.SetCustomGroupSelection(group)
			trayActionMu.RLock()
			fn := trayMeasureFn
			trayActionMu.RUnlock()
			if fn != nil {
				go fn()
			}
		},
		OnConfigSelfHostedRem: func(reqCtx context.Context, relayURL, relayKey, stun string, keepKey, testOnly bool) (int, int, error) {
			cleanURL := strings.TrimRight(strings.TrimSpace(relayURL), "/")
			cleanSTUN := strings.TrimSpace(stun)
			cfgMu.RLock()
			existingKey := cfg.CustomRemoteRelayKey
			cfgMu.RUnlock()
			effKey := strings.TrimSpace(relayKey)
			if keepKey && effKey == "" {
				effKey = existingKey
			}
			if cleanURL != "" {
				tCtx, cancel := context.WithTimeout(reqCtx, 10*time.Second)
				ms, hosts, err := TestCustomRelay(tCtx, cleanURL, effKey)
				cancel()
				if err != nil {
					return ms, hosts, err
				}
				if testOnly {
					return ms, hosts, nil
				}
				cfgMu.Lock()
				cfg.CustomRemoteRelayURL = cleanURL
				cfg.CustomRemoteRelayKey = effKey
				cfg.CustomRemoteSTUN = cleanSTUN
				_ = saveConfig(*cfgPath, cfg)
				wantRemote := cfg.RemoteEnabled
				cfgMu.Unlock()
				pubRemoteMgr.ApplyRelayConfig(cleanURL, effKey, cleanSTUN)
				if wantRemote && !remoteMgr.IsRunning() {
					go func() {
						if err := remoteMgr.Start(ctx, meshMgr.SelfIP()); err == nil {
							pubRemoteMgr.StartHost(ctx)
						}
					}()
				}
				return ms, hosts, nil
			}
			if testOnly {
				return 0, 0, errors.New("请先填写自建远程中转服务器地址")
			}
			// Clearing custom relay: revert to official SmartRealm relay (or stop if not allowed)
			cfgMu.Lock()
			cfg.CustomRemoteRelayURL = ""
			cfg.CustomRemoteRelayKey = ""
			cfg.CustomRemoteSTUN = ""
			_ = saveConfig(*cfgPath, cfg)
			cfgMu.Unlock()
			pubRemoteMgr.ApplyRelayConfig("", "", "")
			if remOK, _, _ := coreMgr.RemoteServiceAllowed(); !remOK {
				remoteMgr.StopDeliberately() // 先通知对方，再断公网通道
				pubRemoteMgr.StopHost()
				pubRemoteMgr.CloseAllViewerBridges()
			}
			return 0, 0, nil
		},
		OnConfigSelfHostedMesh: func(reqCtx context.Context, controlURL, authKey string, keepKey, testOnly, resetState bool) (int, error) {
			cleanURL := strings.TrimRight(strings.TrimSpace(controlURL), "/")
			cfgMu.RLock()
			prevURL := strings.TrimRight(strings.TrimSpace(cfg.CustomMeshControlURL), "/")
			existingKey := cfg.CustomMeshAuthKey
			cfgMu.RUnlock()
			effKey := strings.TrimSpace(authKey)
			if keepKey && effKey == "" {
				effKey = existingKey
			}
			if cleanURL != "" {
				tCtx, cancel := context.WithTimeout(reqCtx, 10*time.Second)
				ms, err := TestCustomMeshControl(tCtx, cleanURL)
				cancel()
				if err != nil {
					return ms, err
				}
				if testOnly {
					return ms, nil
				}
				urlChanged := prevURL != "" && !strings.EqualFold(prevURL, cleanURL)
				if resetState || urlChanged {
					meshMgr.ResetCustomMeshState()
				} else {
					meshMgr.Stop()
				}
				cfgMu.Lock()
				cfg.CustomMeshControlURL = cleanURL
				cfg.CustomMeshAuthKey = effKey
				cfg.MeshMode = "builtin"
				cfg.MeshEnabled = true
				_ = saveConfig(*cfgPath, cfg)
				cfgMu.Unlock()
				go func() {
					if err := meshMgr.Start(ctx); err != nil {
						log.Printf("selfhosted-mesh: start failed: %v", err)
					}
				}()
				return ms, nil
			}
			if testOnly {
				return 0, errors.New("请先填写自建 Headscale 控制服务器地址")
			}
			// Clearing custom Headscale: stop custom tsnet; if SmartRealm official mesh is allowed & enabled, resume official tsnet.
			meshMgr.Stop()
			cfgMu.Lock()
			cfg.CustomMeshControlURL = ""
			cfg.CustomMeshAuthKey = ""
			wantMesh := cfg.effectiveMeshMode() == "builtin"
			_ = saveConfig(*cfgPath, cfg)
			cfgMu.Unlock()
			if meshOK, _, _ := coreMgr.MeshServiceAllowed(); meshOK && wantMesh {
				go func() {
					_ = meshMgr.Start(ctx)
				}()
			}
			return 0, nil
		},
		OnStartCore: func() {
			tid := "local-startcore-" + time.Now().Format("150405.000")
			trayTaskStart(tid, "本机", "startCore", "内置内核")
			err := coreMgr.Start(ctx)
			if err != nil {
				log.Printf("tray startCore failed: %v", err)
			} else {
				cancelCurrentSession()
			}
			trayTaskFinish(tid, "", err)
		},
		OnStopCore: func() {
			tid := "local-stopcore-" + time.Now().Format("150405.000")
			trayTaskStart(tid, "本机", "stopCore", "")
			coreMgr.DisableAndStop()
			cancelCurrentSession()
			trayTaskFinish(tid, "", nil)
		},
		OnCheckCoreUpdate: func() error {
			tid := "local-corecheck-" + time.Now().Format("150405.000")
			trayTaskStart(tid, "本机", "checkCoreUpdate", "")
			err := coreMgr.PrepareCoreUpdate(ctx, true)
			detail := "已是最新"
			if u := coreMgr.Status(false).Update; u.Available != "" {
				detail = "新版 " + u.Available + " 已准备好"
			} else if u.DataOnly {
				detail = "新的分流数据已准备好"
			}
			trayTaskFinish(tid, detail, err)
			return err
		},
		OnApplyCoreUpdate: func() {
			tid := "local-coreupdate-" + time.Now().Format("150405.000")
			trayTaskStart(tid, "本机", "applyCoreUpdate", "")
			v, err := coreMgr.ApplyCoreUpdate(ctx)
			if err != nil {
				log.Printf("core: update not applied: %v", err)
				if !errors.Is(err, errCoreUpdateBusy) {
					coreMgr.setCoreUpdateError(err.Error())
				}
			}
			if v == "" {
				v = "已是最新"
			}
			trayTaskFinish(tid, v, err)
		},
		OnApplyDataUpdate: func() {
			tid := "local-dataupdate-" + time.Now().Format("150405.000")
			trayTaskStart(tid, "本机", "applyDataUpdate", "")
			res, err := coreMgr.ApplyDataUpdate(ctx)
			if err != nil {
				log.Printf("core: 分流数据没有更新: %v", err)
			}
			if res == "" {
				res = "已是最新"
			}
			trayTaskFinish(tid, res, err)
		},
		OnSetAutoCoreUpdate:  coreMgr.SetAutoCoreUpdate,
		OnSetDomesticDirect:  coreMgr.SetDomesticDirect,
		OnScheduleCoreUpdate: coreMgr.ScheduleCoreUpdate,
		OnMigrateCore: func() {
			tid := "local-migrate-" + time.Now().Format("150405.000")
			trayTaskStart(tid, "本机", "migrateCore", "v2rayN → 内置内核")
			err := coreMgr.MigrateFromExternal(ctx)
			if err != nil {
				log.Printf("tray migrateCore failed: %v", err)
			} else {
				cancelCurrentSession()
				go notifyOS("SmartRealm 已切换至内置内核", "已平滑脱离 v2rayN，后续开机自动连接，无需再打开 v2rayN。")
			}
			trayTaskFinish(tid, "", err)
		},
		OnToggleSysProxy: func() {
			st := coreMgr.Status(!usingBuiltin.Load() && proxyActive.Load())
			next := !st.SystemProxy
			tid := "local-sysproxy-" + time.Now().Format("150405.000")
			lbl := "关闭"
			if next {
				lbl = "开启"
			}
			trayTaskStart(tid, "本机", "toggleSysProxy", lbl)
			err := coreMgr.SetSystemProxy(next)
			if err != nil {
				log.Printf("tray toggleSysProxy(%v) failed: %v", next, err)
			}
			trayTaskFinish(tid, lbl, err)
		},
		OnToggleTUN: func() {
			st := coreMgr.Status(!usingBuiltin.Load() && proxyActive.Load())
			next := !st.TunEnabled
			tid := "local-tun-" + time.Now().Format("150405.000")
			lbl := "关闭"
			if next {
				lbl = "开启"
			}
			if next && coreMgr.tunNeedsConfirmation() {
				trayTaskStart(tid, "本机", "toggleTun", "等待管理员确认，请在这台电脑的弹窗里点“是”")
			} else {
				trayTaskStart(tid, "本机", "toggleTun", lbl)
			}
			err := coreMgr.SetTUN(ctx, next)
			if err != nil {
				log.Printf("tray toggleTun(%v) failed: %v", next, err)
			}
			trayTaskFinish(tid, lbl, err)
		},
		OnToggleAllowLAN: func() {
			st := coreMgr.Status(!usingBuiltin.Load() && proxyActive.Load())
			next := !st.AllowLAN
			tid := "local-allowlan-" + time.Now().Format("150405.000")
			lbl := "关闭"
			if next {
				lbl = "开启"
			}
			trayTaskStart(tid, "本机", "toggleAllowLan", lbl)
			err := coreMgr.SetAllowLAN(ctx, next)
			if err != nil {
				log.Printf("tray toggleAllowLan failed: %v", err)
			}
			trayTaskFinish(tid, lbl, err)
		},
		GetConnections: func() ([]byte, error) {
			apiBase := ""
			secret := ""
			if coreMgr.IsRunning() {
				apiBase = coreMgr.ControllerURL()
				secret = coreMgr.ControllerSecret()
			} else {
				apiBase = findActiveClashAPI(ctx, cfg.ClashAPI, cfg.ClashSecret)
				secret = cfg.effectiveClashSecret()
			}
			if apiBase == "" {
				return []byte(`{"connections":[]}`), nil
			}
			req, _ := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(apiBase, "/")+"/connections", nil)
			if secret != "" {
				req.Header.Set("Authorization", "Bearer "+secret)
			}
			resp, err := (&http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{Proxy: nil}}).Do(req)
			if err != nil {
				return nil, err
			}
			defer resp.Body.Close()
			return io.ReadAll(io.LimitReader(resp.Body, 2<<20))
		},
		OnCloseAllConns: func() error {
			apiBase := ""
			secret := ""
			if coreMgr.IsRunning() {
				apiBase = coreMgr.ControllerURL()
				secret = coreMgr.ControllerSecret()
			} else {
				apiBase = findActiveClashAPI(ctx, cfg.ClashAPI, cfg.ClashSecret)
				secret = cfg.effectiveClashSecret()
			}
			if apiBase == "" {
				return nil
			}
			req, _ := http.NewRequestWithContext(ctx, http.MethodDelete, strings.TrimRight(apiBase, "/")+"/connections", nil)
			if secret != "" {
				req.Header.Set("Authorization", "Bearer "+secret)
			}
			resp, err := (&http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{Proxy: nil}}).Do(req)
			if err != nil {
				return err
			}
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			_ = resp.Body.Close()
			return nil
		},
		OnRefreshSub: func() {
			tid := "local-refreshsub-" + time.Now().Format("150405.000")
			trayTaskStart(tid, "本机", "refreshSub", "")
			var err error
			var customName string
			var customNodes int
			if coreMgr.IsCustomProfileActive() {
				if cp := cfg.ActiveCustomProfile(); cp != nil {
					customName = cp.Name
					updated, rerr := coreMgr.RefreshCustomProfile(ctx, cp.ID)
					err = rerr
					if rerr == nil {
						customName = updated.Name
						customNodes = updated.NodeCount
					}
				} else {
					err = errors.New("当前外部订阅不存在")
				}
			} else if coreMgr.IsRunning() {
				err = coreMgr.ReloadSubscription(ctx, "")
			} else if base := getActiveClashBase(); base != "" {
				var subURL string
				subURL, err = coreMgr.FetchSubscriptionURL(ctx)
				if err == nil {
					err = refreshLocalSubscription(ctx, base, cfg.effectiveClashSecret(), subURL)
				}
			} else {
				err = coreMgr.SyncSubscription(ctx, "")
			}
			if err != nil {
				log.Printf("tray refreshSub failed: %v", err)
			}
			detail := ""
			if err == nil {
				detail = summarizeTraySubResult(customName, customNodes)
			}
			trayTaskFinish(tid, detail, err)
		},
		GetCoreStatus: func() coreEngineStatus {
			return coreMgr.Status(!usingBuiltin.Load() && proxyActive.Load())
		},
		OnStartMesh: func() {
			tid := "local-startmesh-" + time.Now().Format("150405.000")
			trayTaskStart(tid, "本机", "startMesh", "内置 tsnet")
			if allowed, _, why := coreMgr.MeshServiceAllowed(); !allowed {
				trayTaskFinish(tid, "", errors.New(why))
				return
			}
			err := meshMgr.Start(ctx)
			if err != nil {
				log.Printf("tray startMesh failed: %v", err)
			}
			trayTaskFinish(tid, meshMgr.SelfIP(), err)
		},
		OnStopMesh: func() {
			tid := "local-stopmesh-" + time.Now().Format("150405.000")
			trayTaskStart(tid, "本机", "stopMesh", "")
			meshMgr.DisableAndStop()
			trayTaskFinish(tid, "", nil)
		},
		GetBuiltinMeshState: func() (trayMeshState, bool) {
			return meshMgr.QueryMeshState()
		},
		GetQuickMeshState: func() (bool, string) {
			return meshMgr.QuickStatus()
		},
		OnMeshPing: func(peerIP string) (any, error) {
			if allowed, _, why := coreMgr.MeshServiceAllowed(); !allowed {
				return nil, errors.New(why)
			}
			if strings.TrimSpace(peerIP) == "" {
				return meshMgr.PingAllPeers(ctx), nil
			}
			return meshMgr.PingPeer(ctx, peerIP)
		},
		OnMeshLocalPorts: func() ([]meshLocalPortCandidate, []meshSharedPort) {
			return meshMgr.DiscoverLocalPorts(), meshMgr.GetSharedPorts()
		},
		OnMeshSetSharedPorts: func(ports []meshSharedPort) []meshSharedPort {
			return meshMgr.SetSharedPorts(ports)
		},
		OnMeshStartForward: func(peerIP, peerName string, remotePort int, label, proto string, openBrowser bool) (meshPortForwardInfo, error) {
			if allowed, _, why := coreMgr.MeshServiceAllowed(); !allowed {
				return meshPortForwardInfo{}, errors.New(why)
			}
			return meshMgr.StartPortForward(peerIP, peerName, remotePort, label, proto, openBrowser)
		},
		OnMeshStopForward: func(id string) bool {
			return meshMgr.StopPortForward(id)
		},
		OnMeshOpenTerminal: func(peerIP, peerName, peerOS string) (string, int, bool, error) {
			if allowed, _, why := coreMgr.MeshServiceAllowed(); !allowed {
				return "", 0, false, errors.New(why)
			}
			return meshMgr.OpenPeerTerminal(ctx, peerIP, peerName, peerOS)
		},
		OnMeshSendFile: func(reqCtx context.Context, peerIP, peerName, fileName, dest string, totalSize int64, body io.Reader) (meshFileTransferInfo, error) {
			if allowed, _, why := coreMgr.MeshServiceAllowed(); !allowed {
				return meshFileTransferInfo{}, errors.New(why)
			}
			return meshMgr.SendFileStream(reqCtx, peerIP, peerName, fileName, dest, totalSize, body)
		},
		OnMeshSetDropDir: func(dir string) (string, error) {
			return meshMgr.SetDropDir(dir)
		},
		OnMeshSettings: meshMgr.ApplySettings,
		OnMeshCancelTransfer: func(id string) bool {
			return meshMgr.CancelTransfer(id)
		},
		OnMeshClearTransfers: func() {
			meshMgr.ClearFinishedTransfers()
		},
		OnMeshRevealPath: func(p string) error {
			if strings.TrimSpace(p) == "" {
				p = meshMgr.EffectiveDropDir()
				_ = os.MkdirAll(p, 0o755)
			}
			return revealLocalPath(p)
		},
		OnStartRemote: func() {
			tid := "local-startremote-" + time.Now().Format("150405.000")
			trayTaskStart(tid, "本机", "startRemote", "灵域原生远程")
			if allowed, _, why := coreMgr.RemoteServiceAllowed(); !allowed {
				trayTaskFinish(tid, "", errors.New(why))
				return
			}
			meshIP := meshMgr.SelfIP()
			if meshIP == "" && cfg.effectiveMeshMode() == "external" {
				if ext := readLocalMeshState(); ext.Running && ext.SelfIP != "" {
					meshIP = ext.SelfIP
				}
			}
			err := remoteMgr.Start(ctx, meshIP)
			if err != nil {
				log.Printf("tray startRemote failed: %v", err)
			} else {
				pubRemoteMgr.StartHost(ctx)
			}
			trayTaskFinish(tid, "", err)
		},
		OnStopRemote: func() {
			tid := "local-stopremote-" + time.Now().Format("150405.000")
			trayTaskStart(tid, "本机", "stopRemote", "")
			remoteMgr.DisableAndStop() // 先通知对方，再断公网通道
			pubRemoteMgr.StopHost()
			trayTaskFinish(tid, "", nil)
		},
		OnGrantRemote: func(pane string) {
			remoteMgr.OpenPermissionPane(pane)
		},
		OnCheckRemotePerm: func() {
			remoteMgr.RefreshPermissions(ctx)
		},
		OnRotateRemoteCode: func() error {
			meshIP := meshMgr.SelfIP()
			if meshIP == "" && cfg.effectiveMeshMode() == "external" {
				if ext := readLocalMeshState(); ext.Running && ext.SelfIP != "" {
					meshIP = ext.SelfIP
				}
			}
			return remoteMgr.RotateTempCode(ctx, meshIP)
		},
		OnSetRemotePermPass: func(enabled bool, password string) error {
			return remoteMgr.SetPermanentPassword(enabled, password)
		},
		OnSetRemotePolicy: func(sameAccountNoCode *bool, rotatePolicy string) error {
			return remoteMgr.SetSecurityPolicy(sameAccountNoCode, rotatePolicy)
		},
		OnKickRemoteSessions: func() error {
			pubRemoteMgr.CloseAllHostSessions()
			return remoteMgr.DisconnectAllSessions(ctx)
		},
		OnCloseRemoteSession: func(target string) {
			key := strings.TrimSpace(target)
			if key == "" {
				pubRemoteMgr.CloseAllViewerBridges()
				meshMgr.CloseAllViewerBridges()
			} else {
				pubRemoteMgr.CloseViewerBridge(key)
				meshMgr.CloseViewerBridge(key)
			}
		},
		GetRemoteIdentity: func() (string, string) {
			return remoteMgr.DeviceID(), meshMgr.SelfIP()
		},
		GetRemoteStatus: func() remoteAssistStatus {
			st := remoteMgr.Status()
			st.PublicReady, st.PublicLastError = pubRemoteMgr.PublicReady()
			return st
		},
		OnSetMeshMode: func(mode string) {
			m := strings.ToLower(strings.TrimSpace(mode))
			if m != "off" && m != "builtin" && m != "external" {
				return
			}
			cfgMu.Lock()
			cfg.MeshMode = m
			cfg.MeshEnabled = (m == "builtin")
			_ = saveConfig(*cfgPath, cfg)
			cfgMu.Unlock()
			if m == "builtin" {
				if allowed, _, why := coreMgr.MeshServiceAllowed(); !allowed {
					log.Printf("setMeshMode(builtin) blocked: %s", why)
					return
				}
				if !meshMgr.IsRunning() && !meshMgr.IsConnecting() {
					if err := meshMgr.Start(ctx); err != nil {
						log.Printf("setMeshMode(builtin) failed: %v", err)
					}
				}
			} else {
				meshMgr.Stop()
			}
		},
		GetMeshMode: func() string {
			cfgMu.RLock()
			m := cfg.effectiveMeshMode()
			cfgMu.RUnlock()
			return m
		},
		OnSetAutoUpgrade: func(enabled bool) {
			cfgMu.Lock()
			cfg.DisableAutoUpgrade = !enabled
			_ = saveConfig(*cfgPath, cfg)
			cfgMu.Unlock()
			log.Printf("settings: autoUpgrade=%v", enabled)
		},
		GetAutoUpgrade: func() bool {
			cfgMu.RLock()
			v := !cfg.DisableAutoUpgrade
			cfgMu.RUnlock()
			return v
		},
		OnSetDesktopNotify: func(enabled bool) {
			cfgMu.Lock()
			cfg.DisableDesktopNotify = !enabled
			_ = saveConfig(*cfgPath, cfg)
			cfgMu.Unlock()
			setDesktopNotifyEnabled(enabled)
			log.Printf("settings: desktopNotify=%v", enabled)
		},
		GetDesktopNotify: func() bool {
			cfgMu.RLock()
			v := !cfg.DisableDesktopNotify
			cfgMu.RUnlock()
			return v
		},
		GetAutoStart: func() bool {
			return isLoginAutostartEnabled()
		},
		OnSetAutoStart: func(enabled bool) error {
			return setLoginAutostartEnabled(enabled)
		},
		GetLatestVersion: func() string {
			return getCachedLatestVer()
		},
		GetUpdateCheckedAt: func() int64 {
			latestVerMu.RLock()
			defer latestVerMu.RUnlock()
			return latestVerCheckedAt
		},
		GetUpgradeState: func() trayUpgradeState {
			return getUpgradeProgress()
		},
		GetReleaseNotes: func(forceRefresh bool) ([]releaseNoteEntry, string) {
			return getReleaseNotesSnapshot(ctx, cfg.Server, forceRefresh)
		},
		OnCheckUpdate: func() (string, bool, error) {
			cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
			defer cancel()
			go getReleaseNotesSnapshot(ctx, cfg.Server, true)
			return checkLatestVerNow(cctx)
		},
		OnApplyUpdate: func() error {
			cur := getUpgradeProgress()
			if cur.Active {
				return nil
			}
			lv := getCachedLatestVer()
			if lv == "" || compareSemver(lv, "v"+agentVersion) <= 0 {
				cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
				nlv, hasUp, err := checkLatestVerNow(cctx)
				cancel()
				if err != nil {
					return err
				}
				if !hasUp {
					return errors.New("当前已是最新版本 v" + agentVersion)
				}
				lv = nlv
			}
			if cur.ReadyToInstall && cur.TargetVersion == lv && stagedUpgradeIntact(getStagedUpgrade()) {
				return nil
			}
			setUpgradeProgress(trayUpgradeState{
				Active:        true,
				TargetVersion: lv,
				Stage:         "manifest",
				Message:       "正在连接发布服务器并获取校验清单…",
				Percent:       2,
				CanCancel:     true,
			})
			dlCtx, cancelDl := context.WithCancel(ctx)
			upgradeCancelMu.Lock()
			if upgradeCancelFn != nil {
				upgradeCancelFn()
			}
			upgradeCancelFn = cancelDl
			upgradeCancelMu.Unlock()
			go func() {
				defer func() {
					cancelDl()
					upgradeCancelMu.Lock()
					upgradeCancelFn = nil
					upgradeCancelMu.Unlock()
				}()
				if _, err := stageHotUpgrade(dlCtx, cfg, lv); err != nil && !errors.Is(err, context.Canceled) {
					log.Printf("hot-upgrade staging to %s failed: %v", lv, err)
				}
			}()
			return nil
		},
		OnConfirmInstallUpdate: func() error {
			st := getStagedUpgrade()
			if !stagedUpgradeIntact(st) {
				setStagedUpgrade(nil)
				return errors.New("暂存安装包不存在或已过期，请重新下载")
			}
			setUpgradeProgress(trayUpgradeState{
				Active:         true,
				ReadyToInstall: false,
				CanCancel:      false,
				TargetVersion:  st.Version,
				Stage:          "restarting",
				Message:        fmt.Sprintf("正在安装 %s 并自动重启…", st.Version),
				BytesDone:      st.TotalSize,
				BytesTotal:     st.TotalSize,
				Percent:        100,
				SourceOrigin:   st.Origin,
			})
			sessionCancelMu.Lock()
			cs := activeSessionCancel
			sessionCancelMu.Unlock()
			go func() {
				// Let the HTTP 200 response flush to the UI cleanly before swapping & exiting.
				time.Sleep(180 * time.Millisecond)
				if err := commitStagedUpgrade(st, buildUpgradeBeforeExec(cs), true); err != nil {
					log.Printf("hot-upgrade commit %s failed: %v — self-healing live proxy handover", st.Version, err)
					// Closed-loop self-healing: re-adopt the untouched Mihomo process & restore mesh so
					// a failed binary swap NEVER leaves the agent detached or breaks exit IP protection!
					rCtx, rCancel := context.WithTimeout(context.Background(), 8*time.Second)
					coreMgr.AdoptIfRunning(rCtx)
					rCancel()
					if cfg.effectiveMeshMode() == "builtin" {
						go func() {
							_ = meshMgr.Start(ctx)
						}()
					}
				}
			}()
			return nil
		},
		OnCancelUpdate: func() error {
			upgradeCancelMu.Lock()
			fn := upgradeCancelFn
			upgradeCancelFn = nil
			upgradeCancelMu.Unlock()
			if fn != nil {
				fn()
			}
			cur := getUpgradeProgress()
			if cur.Active || cur.Stage == "error" {
				setUpgradeProgress(trayUpgradeState{})
			}
			return nil
		},
		OnUnbindAccount: func() error {
			log.Printf("account: unbinding device %s and switching to activation mode ...", cfg.DeviceID[:8])
			// Best-effort final sync of pending telemetry before wiping local account state.
			sCtx, sCancel := context.WithTimeout(context.Background(), 2*time.Second)
			_ = coreMgr.SyncSecurityToCloud(sCtx)
			sCancel()
			flushTrafficTotals()
			remoteMgr.Stop() // 先通知对方，再断公网通道，理由同热更新
			pubRemoteMgr.StopHost()
			pubRemoteMgr.CloseAllViewerBridges()
			meshMgr.Stop()
			coreMgr.Stop()
			coreMgr.BlockAccountPersistence()
			cleanupAccountDataOnUnbind(*cfgPath)
			processHandover.Store(true)
			if runtime.GOOS == "darwin" {
				disableDarwinLaunchKeepAlive()
			}
			if exe, err := os.Executable(); err == nil && exe != "" {
				if runtime.GOOS == "darwin" {
					c := exec.Command("/bin/sh", "-c", `sleep 0.45; exec "$1" run --config "$2" >/dev/null 2>&1`, "_", exe, *cfgPath)
					_ = c.Start()
				} else {
					c := exec.Command(exe, "run", "--config", *cfgPath)
					hideSubprocessWindow(c)
					_ = c.Start()
				}
			}
			stop()
			time.Sleep(250 * time.Millisecond)
			os.Exit(0)
			return nil
		},
		OnSetTheme: func(theme string) {
			t := strings.ToLower(strings.TrimSpace(theme))
			if t != "system" && t != "glacier" && t != "deeptide" && t != "basalt" {
				t = "system"
			}
			cfgMu.Lock()
			cfg.Theme = t
			_ = saveConfig(*cfgPath, cfg)
			cfgMu.Unlock()
		},
		GetTheme: func() string {
			cfgMu.RLock()
			t := strings.ToLower(strings.TrimSpace(cfg.Theme))
			cfgMu.RUnlock()
			if t == "system" || t == "glacier" || t == "deeptide" || t == "basalt" {
				return t
			}
			return "system"
		},
		EnrichMeshPeers: func(peers []trayMeshPeer) []trayMeshPeer {
			srvPeers := fetchPeersRemote(false)
			if len(srvPeers) == 0 {
				return peers
			}
			byIP := map[string]serverPeerRemote{}
			byHost := map[string]serverPeerRemote{}
			for _, sp := range srvPeers {
				if sp.MeshIP != "" {
					byIP[sp.MeshIP] = sp
				}
				if h := sanitizeMeshHostname(sp.Computer); h != "" {
					byHost[h] = sp
				}
			}
			out := make([]trayMeshPeer, len(peers))
			copy(out, peers)
			for i := range out {
				var m serverPeerRemote
				var ok bool
				if out[i].IP != "" {
					m, ok = byIP[out[i].IP]
				}
				if !ok && out[i].Name != "" {
					m, ok = byHost[sanitizeMeshHostname(out[i].Name)]
				}
				if ok {
					out[i].DeviceID = m.DeviceID
					out[i].RemoteRunning = m.RemoteRunning
					out[i].RemoteURL = m.RemoteURL
				}
			}
			return out
		},
		OnConnectRemote: func(deviceID, meshIP, rawURL, deviceName, code string, allowLegacyHost, quiet bool) (string, bool, error) {
			selfID := remoteMgr.DeviceID()
			if isSelfRemoteTarget(selfID, meshMgr.SelfIP(), deviceID, meshIP, rawURL) {
				return "", false, errRemoteSelf
			}
			if allowed, _, why := coreMgr.RemoteServiceAllowed(); !allowed {
				return "", false, errors.New(why)
			}
			did := strings.TrimSpace(deviceID)
			origCode := normalizePublicDeviceCode(did)
			ip := strings.TrimSpace(meshIP)
			targetURL := strings.TrimSpace(rawURL)
			cleanCode := strings.TrimSpace(code)

			// 1. Always check fresh same-account peer metadata (matches by DeviceID prefix OR Mesh IP)
			// so stale UI remoteUrl or legacy 127.0.0.1 URLs can NEVER hijack the connection.
			inAccountPeer := false
			normDid := compactRemoteID(did)
			if normDid != "" || ip != "" {
				for _, sp := range fetchPeersRemote(true) {
					spNorm := compactRemoteID(sp.DeviceID)
					matched := ip != "" && sp.MeshIP == ip
					if normDid != "" && spNorm != "" {
						matched = strings.HasPrefix(spNorm, normDid)
					}
					if matched {
						inAccountPeer = true
						did = sp.DeviceID
						origCode = normalizePublicDeviceCode(formatDeviceCode(sp.DeviceID))
						if sp.MeshIP != "" {
							ip = sp.MeshIP
						}
						if sp.RemoteRunning && sp.RemoteURL != "" {
							targetURL = sanitizePeerRemoteURL(sp.RemoteURL, ip)
						} else {
							targetURL = ""
						}
						if deviceName == "" {
							deviceName = sp.Computer
						}
						break
					}
				}
			}
			// Never allow connecting to local 127.0.0.1/localhost via a stale remoteUrl
			targetURL = sanitizePeerRemoteURL(targetURL, ip)
			// 刷新后的设备、地址可能和列表快照不同，必须在免密查询或唤醒前再次判断。
			if isSelfRemoteTarget(selfID, meshMgr.SelfIP(), did, ip, targetURL) {
				return "", false, errRemoteSelf
			}

			var sameAcctAuth *sameAccountAuthSpec
			if inAccountPeer {
				if priv, perr := cfg.privKey(); perr == nil && cfg.DeviceID != "" {
					sameAcctAuth = &sameAccountAuthSpec{
						DeviceID:   cfg.DeviceID,
						PrivateKey: priv,

						PeerDeviceID:  did,
						PeerPublicKey: remoteMgr.peerPublicKey(did),
					}
				}
			}

			if targetURL == "" && did == "" && ip == "" {
				return "", false, errors.New("请输入有效的设备 ID 或专网 IP")
			}

			tid := "local-connect-" + time.Now().Format("150405.000")
			detail := deviceName
			if detail == "" {
				detail = ip
			}
			if detail == "" {
				detail = did
			}
			trayTaskStart(tid, "本机", "connectRemote", detail)

			// Tier 1: Same-account Mesh direct connect (fastest, supports Ed25519 + Mesh passwordless auth)
			meshAvailable := meshMgr.IsRunning()
			if meshAvailable && inAccountPeer {
				// 断线自动重连（quiet）不去唤醒：对方可能是主动关掉了远程协助，不能替对方重新打开
				if targetURL == "" && did != "" && !quiet {
					// Auto-wake native remote host on same-account peer and wait up to 8s
					_, statusCode, err := cfg.signedPost(ctx, map[string]any{
						"kind":         "peerStartRemote",
						"targetDevice": did,
					}, 8*time.Second)
					if err == nil && statusCode == http.StatusOK {
						deadline := time.Now().Add(8 * time.Second)
						for time.Now().Before(deadline) {
							time.Sleep(1000 * time.Millisecond)
							for _, sp := range fetchPeersRemote(true) {
								if sp.DeviceID == did && sp.RemoteRunning {
									if sp.MeshIP != "" {
										ip = sp.MeshIP
									}
									targetURL = sanitizePeerRemoteURL(sp.RemoteURL, ip)
									if targetURL == "" && ip != "" {
										targetURL = fmt.Sprintf("http://%s:%d/", ip, remoteDirectPort)
									}
									break
								}
							}
							if targetURL != "" {
								break
							}
						}
					}
				}
				if targetURL == "" && ip != "" {
					targetURL = fmt.Sprintf("http://%s:%d/", ip, remoteDirectPort)
				}
				if targetURL != "" {
					embedURL, needCode, merr := meshMgr.PrepareEmbedRemoteURL(ctx, targetURL, cleanCode, sameAcctAuth)
					if merr == nil {
						if needCode {
							trayTaskFinish(tid, detail+"（等待验证）", nil)
							return "", true, nil
						}
						trayTaskFinish(tid, detail+"（组网直连）", nil)
						return embedURL, false, nil
					}
					// If verification code itself was wrong/locked, surface immediately without switching transport
					if needCode || errors.Is(merr, errRemoteSelf) {
						trayTaskFinish(tid, detail, merr)
						return "", needCode, merr
					}
					log.Printf("remote: mesh direct to %s failed (%v) — falling back to standalone public WebRTC P2P/Relay", detail, merr)
				}
			}

			// Tier 2 & 3: Standalone Public WebRTC P2P (STUN ICE) -> automatic 443 E2EE Relay fallback
			// Supports BOTH Ed25519 same-account passwordless (no Mesh required!) AND cross-account code verification!
			pubTarget := origCode
			if pubTarget == "" {
				pubTarget = normalizePublicDeviceCode(did)
			}
			if len(pubTarget) < 6 {
				if targetURL != "" {
					embedURL, needCode, err := meshMgr.PrepareEmbedRemoteURL(ctx, targetURL, cleanCode, sameAcctAuth)
					trayTaskFinish(tid, detail, err)
					return embedURL, needCode, err
				}
				err := errors.New("未找到对应设备：跨网或未开启组网时请输入对方 8 位设备 ID")
				trayTaskFinish(tid, detail, err)
				return "", false, err
			}

			if pubTarget == pubRemoteMgr.deviceCode {
				trayTaskFinish(tid, detail, errRemoteSelf)
				return "", false, errRemoteSelf
			}
			// If same-account peer hasn't started remote yet, send a best-effort wake-up first
			wokePeer := false
			if inAccountPeer && did != "" && !quiet {
				if _, sc, werr := cfg.signedPost(ctx, map[string]any{
					"kind":         "peerStartRemote",
					"targetDevice": did,
				}, 5*time.Second); werr == nil && sc == http.StatusOK {
					wokePeer = true
				}
			}

			publicOpts := publicAuthOptions{SameAccount: sameAcctAuth, AllowLegacyHost: allowLegacyHost}
			embedURL, needCode, transport, perr := pubRemoteMgr.preparePublicEmbed(ctx, pubTarget, cleanCode, publicOpts)
			if perr != nil && !needCode && wokePeer && strings.Contains(perr.Error(), "离线") {
				// Peer was just woken by peerStartRemote — retry for up to 7s until it registers on sr-signal
				deadline := time.Now().Add(7 * time.Second)
				for time.Now().Before(deadline) && ctx.Err() == nil {
					time.Sleep(1100 * time.Millisecond)
					embedURL, needCode, transport, perr = pubRemoteMgr.preparePublicEmbed(ctx, pubTarget, cleanCode, publicOpts)
					if perr == nil || needCode || !strings.Contains(perr.Error(), "离线") {
						break
					}
				}
			}
			if needCode && perr == nil {
				trayTaskFinish(tid, detail+"（等待公网验证）", nil)
				return "", true, nil
			}
			if perr == nil {
				label := "公网 P2P"
				if transport == "relay" {
					if cfg.HasCustomRemoteRelay() {
						label = "自建中转"
					} else {
						label = "国内 443 中继"
					}
				}
				trayTaskFinish(tid, detail+"（"+label+"）", nil)
				return embedURL, false, nil
			}
			trayTaskFinish(tid, detail, perr)
			return "", needCode, perr
		},
	}, func() {
		loggedStandby := false
		var lastAutoPullAt time.Time
		for ctx.Err() == nil {
			var apiBase string
			var isBuiltin bool
			isCustomMode := coreMgr.IsCustomProfileActive()
			if coreMgr.IsRunning() && clashControllerAlive(ctx, coreMgr.ControllerURL(), coreMgr.ControllerSecret()) {
				apiBase = coreMgr.ControllerURL()
				isBuiltin = true
			} else if !isCustomMode && !cfg.LocalOnly {
				// Only adopt an external Clash/v2rayN controller if it actually serves a SmartRealm group;
				// never interfere with third-party proxy apps running unrelated external subscriptions!
				if extAPI := findActiveClashAPI(ctx, cfg.ClashAPI, cfg.ClashSecret); extAPI != "" {
					if _, gerr := readGroupState(ctx, extAPI, cfg.ClashSecret, cfg.ProxyGroup); gerr == nil {
						apiBase = extAPI
					}
				}
				if apiBase == "" {
					// Auto-pull SmartRealm subscription when bound/logged-in with no local nodes yet
					// (or when ManagedEnabled=true), retrying every 30s until a subscription is assigned.
					_, hasDiskYAML := os.Stat(coreMgr.configYAMLPath())
					wantAutoPull := cfg.ManagedEnabled || hasDiskYAML != nil
					if wantAutoPull && (lastAutoPullAt.IsZero() || time.Since(lastAutoPullAt) >= 30*time.Second) {
						lastAutoPullAt = time.Now()
						coreMgr.SetSmartRealmSubState("syncing", "", false)
						log.Println("core: no local SmartRealm proxy active — auto-pulling account subscription and starting built-in mihomo ...")
						if err := coreMgr.Start(ctx); err != nil {
							log.Printf("core: auto-pull/start built-in mihomo deferred: %v", err)
							if !coreMgr.HasSmartRealmSubscription() {
								if !cfg.HasCustomRemoteRelay() {
									remoteMgr.StopDeliberately() // 先通知对方，再断公网通道
									pubRemoteMgr.StopHost()
									pubRemoteMgr.CloseAllViewerBridges()
								}
								if !cfg.HasCustomMesh() {
									meshMgr.Stop()
								}
							}
						} else {
							apiBase = coreMgr.ControllerURL()
							isBuiltin = true
						}
					}
				}
			}
			// 本地模式要在开机后自动恢复代理：上次是开着的（用户主动关闭会清掉 ManagedEnabled）就启动，失败每 30 秒重试。
			if apiBase == "" && isCustomMode && cfg.LocalOnly && cfg.ManagedEnabled && (lastAutoPullAt.IsZero() || time.Since(lastAutoPullAt) >= 30*time.Second) {
				lastAutoPullAt = time.Now()
				if err := coreMgr.Start(ctx); err != nil {
					log.Printf("core: 恢复外部订阅的代理失败，稍后重试: %v", err)
				} else {
					continue
				}
			}
			if apiBase == "" {
				proxyActive.Store(false)
				usingBuiltin.Store(false)
				cfg.runtimeSecret = ""
				coreMgr.SetExternalClashEndpoint("", "")
				updateTrayState(trayState{Online: false, ServerURL: cfg.Server})
				if !loggedStandby {
					log.Println("no active proxy controller — standby (waiting for subscription auto-pull or manual start)")
					loggedStandby = true
				}
				select {
				case <-ctx.Done():
					log.Println("smartrealm-agent stopped cleanly")
					return
				case <-time.After(3 * time.Second):
					continue
				}
			}

			usingBuiltin.Store(isBuiltin)
			if isBuiltin {
				cfg.runtimeSecret = coreMgr.ControllerSecret()
			} else {
				cfg.runtimeSecret = ""
			}

			// UNMANAGED CUSTOM EXTERNAL PROFILE SESSION:
			// Runs 100% locally against built-in Mihomo — ZERO SmartRealm rules, ZERO ExitGuard,
			// ZERO Mesh/Remote server usage, ZERO cloud telemetry/heartbeat/SSE commands!
			if isBuiltin && coreMgr.IsCustomProfileActive() {
				loggedStandby = false
				setActiveClashBase(apiBase)
				proxyActive.Store(true)
				log.Printf("custom unmanaged external profile active at %s — local proxy only (zero SmartRealm telemetry/services)", apiBase)

				sessionCtx, cancelSession := context.WithCancel(ctx)
				sessionCancelMu.Lock()
				activeSessionCancel = cancelSession
				sessionCancelMu.Unlock()

				var customWG sync.WaitGroup
				var customMu sync.Mutex
				refreshCustomLocal := func(runSpeedTest bool) error {
					customMu.Lock()
					defer customMu.Unlock()
					prefGroup, _ := coreMgr.CustomGroupStateMeta()
					st, chosenGroup, availGroups, err := readCustomGroupState(sessionCtx, apiBase, cfg.effectiveClashSecret(), prefGroup)
					if err != nil {
						return err
					}
					coreMgr.UpdateCustomGroupMeta(chosenGroup, availGroups)
					delays := map[string]int{}
					if runSpeedTest {
						if vals, ok := runTraySpeedtest(sessionCtx, speedTrackGuard, st.routes, 6, func(nodeName string) int {
							return probeNodeDelay(sessionCtx, apiBase, cfg.effectiveClashSecret(), nodeName)
						}); ok {
							delays = vals
						}
						if st2, _, _, err2 := readCustomGroupState(sessionCtx, apiBase, cfg.effectiveClashSecret(), chosenGroup); err2 == nil && st2 != nil {
							st = st2
						}
					}
					routes := make([]trayRouteItem, 0, len(st.routes))
					activeDelay := 0
					for _, rn := range st.routes {
						d := delays[rn]
						if d <= 0 {
							if rows := st.history[rn]; len(rows) > 0 {
								d = int(rows[len(rows)-1][1])
							}
						}
						if rn == st.nowClean {
							activeDelay = d
						}
						routes = append(routes, trayRouteItem{
							Name:    rn,
							Active:  rn == st.nowClean,
							DelayMs: d,
						})
					}
					updateTrayState(trayState{
						Online:    true,
						Node:      st.nowClean,
						Fixed:     st.fixedClean,
						DelayMs:   activeDelay,
						ServerURL: cfg.Server,
						Routes:    routes,
					})
					return nil
				}

				_ = refreshCustomLocal(false)

				trayActionMu.Lock()
				trayAllFastFn = nil
				traySelectFastFn = nil
				trayAutoFastFn = nil
				updateTrayFastState("", "", nil)
				trayMeasureFn = func() {
					tid := "local-custom-measure-" + time.Now().Format("150405.000")
					trayTaskStart(tid, "本机", "measure", "外部订阅本地测速")
					err := refreshCustomLocal(true)
					detail := ""
					if err == nil {
						detail = summarizeTrayCurrentResult(false)
					}
					trayTaskFinish(tid, detail, err)
				}
				trayAllFn = func() {
					tid := "local-custom-all-" + time.Now().Format("150405.000")
					trayTaskStart(tid, "本机", "all", "外部订阅全量测速")
					err := refreshCustomLocal(true)
					detail := ""
					if err == nil {
						detail = summarizeTrayRoutesResult(false)
					}
					trayTaskFinish(tid, detail, err)
				}
				traySelectFn = func(node string) {
					tid := "local-custom-select-" + time.Now().Format("150405.000")
					trayTaskStart(tid, "本机", "select", node)
					chosenGroup, _ := coreMgr.CustomGroupStateMeta()
					if chosenGroup == "" {
						if _, cg, _, gerr := readCustomGroupState(sessionCtx, apiBase, cfg.effectiveClashSecret(), ""); gerr == nil {
							chosenGroup = cg
						}
					}
					if chosenGroup == "" {
						trayTaskFinish(tid, node, errors.New("未找到外部订阅代理分组"))
						return
					}
					_, sc, err := clashRequest(sessionCtx, apiBase, cfg.effectiveClashSecret(), http.MethodPut, "/proxies/"+url.PathEscape(chosenGroup), map[string]string{"name": node}, 5*time.Second)
					if err != nil || sc < 200 || sc >= 300 {
						if err == nil {
							err = fmt.Errorf("HTTP %d", sc)
						}
						trayTaskFinish(tid, node, err)
						return
					}
					err = refreshCustomLocal(false)
					trayTaskFinish(tid, node, err)
				}
				trayAutoFn = func() {
					tid := "local-custom-auto-" + time.Now().Format("150405.000")
					trayTaskStart(tid, "本机", "auto", "")
					chosenGroup, _ := coreMgr.CustomGroupStateMeta()
					if chosenGroup != "" {
						_, _, _ = clashRequest(sessionCtx, apiBase, cfg.effectiveClashSecret(), http.MethodDelete, "/proxies/"+url.PathEscape(chosenGroup), nil, 5*time.Second)
					}
					err := refreshCustomLocal(true)
					detail := ""
					if err == nil {
						detail = summarizeTrayCurrentResult(false)
					}
					trayTaskFinish(tid, detail, err)
				}
				trayActionMu.Unlock()

				// Local-only /traffic speed stream for custom profile UI
				customWG.Add(1)
				go func() {
					defer customWG.Done()
					defer updateTraySpeed(0, 0)
					client := &http.Client{}
					for sessionCtx.Err() == nil {
						req, err := http.NewRequestWithContext(sessionCtx, http.MethodGet, strings.TrimRight(apiBase, "/")+"/traffic", nil)
						if err != nil {
							return
						}
						if sec := cfg.effectiveClashSecret(); sec != "" {
							req.Header.Set("Authorization", "Bearer "+sec)
						}
						resp, err := client.Do(req)
						if err != nil {
							select {
							case <-sessionCtx.Done():
								return
							case <-time.After(3 * time.Second):
								continue
							}
						}
						dec := json.NewDecoder(resp.Body)
						for sessionCtx.Err() == nil {
							var pkt struct {
								Up   int64 `json:"up"`
								Down int64 `json:"down"`
							}
							if err := dec.Decode(&pkt); err != nil {
								break
							}
							updateTraySpeed(pkt.Up, pkt.Down)
						}
						resp.Body.Close()
					}
				}()

				// Periodic local node list refresh & liveness monitor (no remote requests!)
				customWG.Add(1)
				go func() {
					defer customWG.Done()
					tk := time.NewTicker(3 * time.Second)
					defer tk.Stop()
					for {
						select {
						case <-sessionCtx.Done():
							return
						case <-tk.C:
							if !coreMgr.IsCustomProfileActive() || !clashControllerAlive(sessionCtx, apiBase, cfg.effectiveClashSecret()) {
								cancelSession()
								return
							}
							_ = refreshCustomLocal(false)
						}
					}
				}()

				<-sessionCtx.Done()
				customWG.Wait()
				continue
			}

			// Controller is running — resolve local proxy and enter Active session
			if err := cfg.resolveProxyWithSecret(ctx, apiBase, cfg.effectiveClashSecret(), isBuiltin); err != nil {
				updateTrayState(trayState{Online: false, ServerURL: cfg.Server})
				if !loggedStandby {
					log.Printf("Mihomo detected at %s but proxy not ready yet (%v) — waiting ...", apiBase, err)
					loggedStandby = true
				}
				select {
				case <-ctx.Done():
					return
				case <-time.After(3 * time.Second):
					continue
				}
			}

		loggedStandby = false
		setActiveClashBase(apiBase)
		if isBuiltin {
			coreMgr.SetExternalClashEndpoint("", "")
		} else {
			coreMgr.SetExternalClashEndpoint(apiBase, cfg.effectiveClashSecret())
		}
		proxyActive.Store(true)
		// Immediately hydrate local desktop UI with live nodes & active route (<20ms)
		if initSt, rerr := readGroupState(ctx, apiBase, cfg.effectiveClashSecret(), cfg.ProxyGroup); rerr == nil && initSt != nil {
			initRoutes := make([]trayRouteItem, 0, len(initSt.routes))
			for _, cn := range initSt.routes {
				initRoutes = append(initRoutes, trayRouteItem{Name: cn, Active: cn == initSt.nowClean})
			}
			initDelay := 0
			if rows := initSt.history[initSt.nowClean]; len(rows) > 0 {
				initDelay = int(rows[len(rows)-1][1])
			}
			updateTrayState(trayState{
				Online:      true,
				Node:        initSt.nowClean,
				Fixed:       initSt.fixedClean,
				FixedSource: resolveGuardFixedSource(initSt.fixedClean),
				DelayMs:     initDelay,
				ServerURL:   cfg.Server,
				Routes:      initRoutes,
			})
		}
		if fst, fitems, ferr := readFastGroupState(ctx, apiBase, cfg.effectiveClashSecret()); ferr == nil && fst != nil {
			updateTrayFastState(fst.nowClean, fst.fixedClean, fitems)
		} else {
			updateTrayFastState("", "", nil)
		}
		modeLabel := "external v2rayN/Mihomo"
		if isBuiltin {
			modeLabel = "built-in SmartRealm Mihomo"
		}
		log.Printf("%s active at %s — telemetry & remote control resumed", modeLabel, apiBase)

		sessionCtx, cancelSession := context.WithCancel(ctx)
		sessionCancelMu.Lock()
		activeSessionCancel = cancelSession
		sessionCancelMu.Unlock()
		triggerUpgradeMu.Lock()
		triggerUpgradeFn = func(target string) {
			tryHotUpgrade(target, cancelSession, true)
		}
		triggerUpgradeMu.Unlock()
		var sessionWG sync.WaitGroup

		// 1. Access & version heartbeat (also triggers Ed25519-verified hot-upgrade when newer release exists)
		sessionWG.Add(1)
		go func() {
			defer sessionWG.Done()
			ticker := time.NewTicker(2 * time.Minute)
			defer ticker.Stop()
			for {
				trimLogIfOversized(*cfgPath)
	loadTrafficTotals()
				host := detectComputerName()
				if host != "" {
					msg := map[string]any{
						"kind":         "access",
						"computer":     host,
						"agentVersion": "v" + agentVersion,
					}
					if model != "" {
						msg["model"] = model
					}
					if osUser != "" {
						msg["osUser"] = osUser
					}
					if machineID != "" {
						msg["machineId"] = machineID
					}
					// Report All-in-One engine, mesh, and remote assist state to Web Console
					if isBuiltin {
						msg["engineMode"] = "builtin"
					} else {
						msg["engineMode"] = "external"
					}
					meshMode := cfg.effectiveMeshMode()
					var activeMeshIP string
					if meshMode == "off" {
						msg["meshMode"] = "off"
					} else if mIP := meshMgr.SelfIP(); mIP != "" {
						msg["meshMode"] = "builtin"
						msg["meshIp"] = mIP
						activeMeshIP = mIP
					} else if meshMode == "external" {
						if ext := readLocalMeshState(); ext.Running && ext.SelfIP != "" {
							msg["meshMode"] = "external"
							msg["meshIp"] = ext.SelfIP
							activeMeshIP = ext.SelfIP
						} else {
							msg["meshMode"] = "stopped"
						}
					} else {
						msg["meshMode"] = "stopped"
					}
					rSt := remoteMgr.Status()
					msg["remoteRunning"] = rSt.Running
					if rSt.Running {
						if pubURL := remoteMgr.PublicURLForServer(activeMeshIP); pubURL != "" {
							msg["remoteUrl"] = pubURL
						}
					}
					// 硬件清单(序列号、产品名、芯片、内存、磁盘、电池等),见 inventory.go;
					// 首次心跳会同步采集一次静态信息(约 1~3 秒),之后走缓存。
					msg["hw"] = currentInventory()
					if localIP, localRegion, localISP := probeDirectPublicIP(sessionCtx); localIP != "" {
						msg["localIp"] = localIP
						if localRegion != "" {
							msg["localRegion"] = localRegion
						}
						if localISP != "" {
							msg["localIsp"] = localISP
						}
					}
					if sm := fetchSubMeta(sessionCtx, apiBase, cfg.effectiveClashSecret(), cfg.ProxyGroup); sm != nil {
						msg["ruleCount"] = sm.RuleCount
						msg["proxyCount"] = sm.ProxyCount
						if sm.RuleHash != "" {
							msg["ruleHash"] = sm.RuleHash
						}
					}
					respBody, code, err := cfg.signedPost(sessionCtx, msg, 8*time.Second)
					if err != nil || code != http.StatusOK {
						if sessionCtx.Err() == nil {
							log.Printf("access report failed (HTTP %d)", code)
						}
					} else if len(respBody) > 2 {
						var ack struct {
							LatestVersion   string           `json:"latestVersion"`
							SubRevision     string           `json:"subRevision"`
							SubSummary      string           `json:"subSummary"`
							SubURL          string           `json:"subUrl"`
							WebRemotePubKey string           `json:"webRemotePubKey"`
							ExitIP          *string          `json:"exitIp"` // 只有自建服务端会下发；没有这一项时不改动
							Notices         []trayNoticeItem `json:"notices"`
						}
						if json.Unmarshal(respBody, &ack) == nil {
							if ack.Notices != nil {
								updatePlatformNotices(ack.Notices)
							}
							if pk := strings.TrimSpace(ack.WebRemotePubKey); pk != "" {
								remoteMgr.SetWebRemotePubKey(pk)
								if cfg.WebRemotePubKey != pk {
									cfg.WebRemotePubKey = pk
									_ = saveConfig(*cfgPath, cfg)
								}
							}
							if ack.ExitIP != nil {
								coreMgr.SetServerExitIP(ctx, *ack.ExitIP)
							}
							if u := strings.TrimSpace(ack.SubURL); u != "" && u != cfg.SubURL {
								cfg.SubURL = u
								_ = saveConfig(*cfgPath, cfg)
							}
							if ack.LatestVersion != "" {
								markLatestVerChecked()
								setCachedLatestVer(ack.LatestVersion)
								go tryHotUpgrade(ack.LatestVersion, cancelSession, false)
							}
							rev, known := strings.TrimSpace(ack.SubRevision), cfg.SubLoadedRevision
							switch subRevisions.next(cfg.SubRevision, known, rev, isBuiltin, time.Now()) {
							case subRemember:
								cfg.SubRevision = rev
								_ = saveConfig(*cfgPath, cfg)
							case subTell:
								msgText := strings.TrimSpace(ack.SubSummary)
								if msgText == "" {
									msgText = "服务端订阅配置已变更，请在 VPN 客户端点击「更新订阅」使其生效。"
								}
								log.Printf("subscription updated (%s -> %s), sending OS notification", cfg.SubRevision, rev)
								cfg.SubRevision = rev
								_ = saveConfig(*cfgPath, cfg)
								go notifyOS("SmartRealm 订阅已更新", msgText)
							case subLoad:
								log.Printf("subscription updated (%q -> %s), auto-reloading built-in mihomo ...", known, rev)
								go func(su string) {
									rerr := coreMgr.ReloadSubscription(sessionCtx, su)
									if rerr != nil && sessionCtx.Err() != nil {
										subRevisions.cancel()
										return
									}
									if rerr == nil {
										cfg.SubRevision, cfg.SubLoadedRevision = rev, rev
										_ = saveConfig(*cfgPath, cfg)
									}
									notify := subRevisions.finish(rev, rerr, time.Now())
									if rerr != nil {
										log.Printf("core: auto-reload failed, trying again later: %v", rerr)
										if notify {
											notifyOS("SmartRealm 订阅同步失败", "仍在使用原来的配置，稍后会自动重试。原因："+rerr.Error())
										}
										return
									}
									// 第一次只是核对本机配置，内容多半没变，不必打扰用户
									if known != "" {
										notifyOS("SmartRealm 订阅已自动同步", "新连接使用最新配置，正在使用的连接不受影响。")
									}
								}(ack.SubURL)
							}
						}
					}
				}
				select {
				case <-sessionCtx.Done():
					return
				case <-ticker.C:
				case <-heartbeatPokeCh:
					// Brief coalesce window when startup remote + mesh ready fire back-to-back
					select {
					case <-sessionCtx.Done():
						return
					case <-time.After(600 * time.Millisecond):
					}
				}
			}
		}()

		var mu sync.Mutex
		snapshot := func() error {
			mu.Lock()
			defer mu.Unlock()
			err := pushStatus(sessionCtx, cfg, apiBase, "", "")
			if errors.Is(err, errRouteChanged) {
				err = pushStatus(sessionCtx, cfg, apiBase, "", "") // 换到新线路后重测一次
			}
			return err
		}
		trayActionMu.Lock()
		trayMeasureFn = func() {
			tid := "local-measure-" + time.Now().Format("150405.000")
			trayTaskStart(tid, "本机", "measure", "")
			err := snapshot()
			if err != nil {
				log.Printf("tray measure warning: %v", err)
			}
			detail := ""
			if err == nil {
				detail = summarizeTrayCurrentResult(false)
			}
			trayTaskFinish(tid, detail, err)
		}
		trayAllFn = func() {
			tid := "local-all-" + time.Now().Format("150405.000")
			trayTaskStart(tid, "本机", "all", "")
			mu.Lock()
			err := pushStatus(sessionCtx, cfg, apiBase, "", "all")
			mu.Unlock()
			if errors.Is(err, errRouteChanged) {
				err = snapshot() // 各线路已经测完，只需重测新选中的这条
			}
			if err != nil {
				log.Printf("tray full speedtest warning: %v", err)
			}
			detail := ""
			if err == nil {
				detail = summarizeTrayRoutesResult(false)
			}
			trayTaskFinish(tid, detail, err)
		}
		traySelectFn = func(node string) {
			tid := "local-select-" + time.Now().Format("150405.000")
			trayTaskStart(tid, "本机", "select", node)
			mu.Lock()
			defer mu.Unlock()
			if err := applyGuardSelection(sessionCtx, apiBase, cfg.effectiveClashSecret(), cfg.ProxyGroup, node); err != nil {
				log.Printf("tray select %q failed: %v", node, err)
				trayTaskFinish(tid, node, err)
				return
			}
			setGuardPinSource("manual", node)
			err := pushStatus(sessionCtx, cfg, apiBase, "", "select")
			trayTaskFinish(tid, node, err)
		}
		trayAutoFn = func() {
			tid := "local-auto-" + time.Now().Format("150405.000")
			trayTaskStart(tid, "本机", "auto", "")
			mu.Lock()
			defer mu.Unlock()
			if err := applyGuardAuto(sessionCtx, apiBase, cfg.effectiveClashSecret(), cfg.ProxyGroup); err != nil {
				log.Printf("tray auto reset failed: %v", err)
				trayTaskFinish(tid, "", err)
				return
			}
			setGuardPinSource("", "")
			err := pushStatus(sessionCtx, cfg, apiBase, "", "auto")
			detail := ""
			if err == nil {
				detail = summarizeTrayCurrentResult(false)
			}
			trayTaskFinish(tid, detail, err)
		}
		refreshFastTrack := func() error {
			fst, fitems, ferr := readFastGroupState(sessionCtx, apiBase, cfg.effectiveClashSecret())
			if ferr != nil {
				return ferr
			}
			updateTrayFastState(fst.nowClean, fst.fixedClean, fitems)
			coreMgr.SetFastTrackState(len(fitems) > 0, fst.nowClean)
			return nil
		}
		trayAllFastFn = func() {
			tid := "local-fast-all-" + time.Now().Format("150405.000")
			trayTaskStart(tid, "本机", "allFast", "极速单跳全量测速")
			fst, _, ferr := readFastGroupState(sessionCtx, apiBase, cfg.effectiveClashSecret())
			if ferr != nil {
				trayTaskFinish(tid, "", ferr)
				return
			}
			delays, ok := runTraySpeedtest(sessionCtx, speedTrackFast, fst.routes, 8, func(cName string) int {
				return probeNodeDelay(sessionCtx, apiBase, cfg.effectiveClashSecret(), fst.rawByClean[cName])
			})
			if !ok {
				trayTaskFinish(tid, "", errors.New("极速单跳测速已在进行中"))
				return
			}
			updateTrayFastNodeDelays(delays)
			err := refreshFastTrack()
			detail := ""
			if err == nil {
				detail = summarizeTrayRoutesResult(true)
			}
			trayTaskFinish(tid, detail, err)
		}
		traySelectFastFn = func(node string) {
			tid := "local-fast-select-" + time.Now().Format("150405.000")
			trayTaskStart(tid, "本机", "selectFast", node)
			fst, _, ferr := readFastGroupState(sessionCtx, apiBase, cfg.effectiveClashSecret())
			if ferr != nil {
				trayTaskFinish(tid, node, ferr)
				return
			}
			rawName := fst.rawByClean[node]
			if rawName == "" {
				trayTaskFinish(tid, node, fmt.Errorf("极速单跳分组中不存在节点 %s", node))
				return
			}
			_, sc, err := clashRequest(sessionCtx, apiBase, cfg.effectiveClashSecret(), http.MethodPut, "/proxies/"+url.PathEscape(fastTrackGroupName), map[string]string{"name": rawName}, 5*time.Second)
			if err != nil || sc < 200 || sc >= 300 {
				if err == nil {
					err = fmt.Errorf("HTTP %d", sc)
				}
				trayTaskFinish(tid, node, err)
				return
			}
			err = refreshFastTrack()
			trayTaskFinish(tid, node, err)
		}
		trayAutoFastFn = func() {
			tid := "local-fast-auto-" + time.Now().Format("150405.000")
			trayTaskStart(tid, "本机", "autoFast", "")
			_, sc, err := clashRequest(sessionCtx, apiBase, cfg.effectiveClashSecret(), http.MethodDelete, "/proxies/"+url.PathEscape(fastTrackGroupName), nil, 5*time.Second)
			if err != nil || sc < 200 || sc >= 300 {
				if err == nil {
					err = fmt.Errorf("HTTP %d", sc)
				}
				trayTaskFinish(tid, "", err)
				return
			}
			// Trigger fresh URLTest evaluation on SR-FAST so auto-selected best hop reflects immediately
			_, _, _ = clashRequest(sessionCtx, apiBase, cfg.effectiveClashSecret(), http.MethodGet, "/proxies/"+url.PathEscape(fastTrackGroupName)+"/delay?url=https%3A%2F%2Fwww.gstatic.com%2Fgenerate_204&timeout=4000", nil, 5*time.Second)
			err = refreshFastTrack()
			detail := ""
			if err == nil {
				detail = summarizeTrayCurrentResult(true)
			}
			trayTaskFinish(tid, detail, err)
		}
		trayActionMu.Unlock()

		// 1b. Live traffic speed stream from local Mihomo (/traffic) for tray popover
		sessionWG.Add(1)
		go func() {
			defer sessionWG.Done()
			defer updateTraySpeed(0, 0)
			client := &http.Client{}
			for sessionCtx.Err() == nil {
				req, err := http.NewRequestWithContext(sessionCtx, http.MethodGet, strings.TrimRight(apiBase, "/")+"/traffic", nil)
				if err != nil {
					return
				}
				if sec := cfg.effectiveClashSecret(); sec != "" {
					req.Header.Set("Authorization", "Bearer "+sec)
				}
				resp, err := client.Do(req)
				if err != nil {
					select {
					case <-sessionCtx.Done():
						return
					case <-time.After(3 * time.Second):
						continue
					}
				}
				dec := json.NewDecoder(resp.Body)
				for sessionCtx.Err() == nil {
					var pkt struct {
						Up   int64 `json:"up"`
						Down int64 `json:"down"`
					}
					if err := dec.Decode(&pkt); err != nil {
						break
					}
					recordTrafficSample(pkt.Up, pkt.Down)
					updateTraySpeed(pkt.Up, pkt.Down)
				}
				resp.Body.Close()
				select {
				case <-sessionCtx.Done():
					return
				case <-time.After(2 * time.Second):
				}
			}
		}()

		// 2. Control long-poll goroutine (only runs while v2rayN/Mihomo is active)
		sessionWG.Add(1)
		go func() {
			defer sessionWG.Done()
			for sessionCtx.Err() == nil {
				body, code, err := cfg.signedPost(sessionCtx, map[string]any{"kind": "wait", "pathVersion": 1}, 30*time.Second)
				if err != nil || code != 200 {
					select {
					case <-sessionCtx.Done():
						return
					case <-time.After(5 * time.Second):
					}
					continue
				}
				if len(body) <= 2 {
					continue
				}
				var job struct {
					ID     string `json:"id"`
					Action string `json:"action"`
					Target string `json:"target"`
					Node   string `json:"node"`
					Smart  bool   `json:"smart"`
				}
				if err := json.Unmarshal(body, &job); err != nil || job.ID == "" {
					continue
				}
				log.Printf("received control job id=%s action=%s node=%s smart=%v", job.ID, job.Action, job.Node, job.Smart)
				taskDetail := strings.TrimSpace(job.Node)
				if taskDetail == "" && job.Action == "upgrade" {
					taskDetail = strings.TrimSpace(job.Target)
				}
				taskSource := "管理端"
				taskAct := job.Action
				if job.Action == "select" && job.Smart {
					taskSource = "云端调度"
					taskAct = "smartSelect"
				}
				trayTaskStart(job.ID, taskSource, taskAct, taskDetail)
				execute := func() error {
					mu.Lock()
					defer mu.Unlock()
					switch job.Action {
					case "fullPath":
						return cfg.measurePath(sessionCtx, apiBase, job.ID, job.Target)
					case "select":
						if err := applyGuardSelection(sessionCtx, apiBase, cfg.effectiveClashSecret(), cfg.ProxyGroup, job.Node); err != nil {
							return err
						}
						if job.Smart {
							setGuardPinSource("smart", job.Node)
						} else {
							setGuardPinSource("manual", job.Node)
						}
					case "auto":
						if err := applyGuardAuto(sessionCtx, apiBase, cfg.effectiveClashSecret(), cfg.ProxyGroup); err != nil {
							return err
						}
						setGuardPinSource("", "")
				case "upgrade":
					targetVer := strings.TrimSpace(job.Target)
					if targetVer == "" {
						return errors.New("missing target version")
					}
					go tryHotUpgrade(targetVer, cancelSession, true)
					return nil
				case "connections":
					snap, err := fetchLiveConnections(sessionCtx, apiBase, cfg.effectiveClashSecret())
					if err != nil {
						return err
					}
					_, sc, err := cfg.signedPost(sessionCtx, map[string]any{
						"kind": "connections",
						"id":   job.ID,
						"data": snap,
					}, 10*time.Second)
					if err != nil || sc != http.StatusOK {
						return fmt.Errorf("connections post failed (HTTP %d): %v", sc, err)
					}
					return nil
				case "refreshSub":
					subURL := strings.TrimSpace(job.Target)
					if subURL == "" {
						return errors.New("missing subscription url")
					}
					if isBuiltin {
						if err := coreMgr.ReloadSubscription(sessionCtx, subURL); err != nil {
							return err
						}
					} else if err := refreshLocalSubscription(sessionCtx, apiBase, cfg.effectiveClashSecret(), subURL); err != nil {
						return err
					}
					time.Sleep(1200 * time.Millisecond)
				case "migrateCore":
					if isBuiltin {
						return nil
					}
					if err := coreMgr.MigrateFromExternal(sessionCtx); err != nil {
						return err
					}
					go notifyOS("SmartRealm 已切换至内置内核", "管理端已为你平滑脱离 v2rayN，后续开机自动联网。")
					cancelSession()
					return nil
				case "startRemote":
					meshIP := meshMgr.SelfIP()
					if meshIP == "" {
						if ext := readLocalMeshState(); ext.Running && ext.SelfIP != "" {
							meshIP = ext.SelfIP
						}
					}
					if err := remoteMgr.Start(sessionCtx, meshIP); err != nil {
						return err
					}
					pubRemoteMgr.StartHost(ctx)
					rSt := remoteMgr.Status()
					_, _, _ = cfg.signedPost(sessionCtx, map[string]any{
						"kind":          "access",
						"computer":      detectComputerName(),
						"agentVersion":  "v" + agentVersion,
						"engineMode":    map[bool]string{true: "builtin", false: "external"}[isBuiltin],
						"meshIp":        meshIP,
						"remoteRunning": rSt.Running,
						"remoteUrl":     remoteMgr.PublicURLForServer(meshIP),
					}, 8*time.Second)
					return nil
				case "stopRemote":
					remoteMgr.StopDeliberately() // 先通知对方，再断公网通道
					pubRemoteMgr.StopHost()
					_, _, _ = cfg.signedPost(sessionCtx, map[string]any{
						"kind":          "access",
						"computer":      detectComputerName(),
						"agentVersion":  "v" + agentVersion,
						"remoteRunning": false,
						"remoteUrl":     "",
					}, 8*time.Second)
					return nil
				case "addGuardDomain":
					dom := normalizeAutoHealDomain(job.Target)
					if dom == "" {
						return errors.New("invalid guard domain")
					}
					if err := coreMgr.ApplyRemoteDomainDisposition(sessionCtx, dom, "guard"); err != nil {
						return err
					}
					return nil
				case "addExemptDomain":
					dom := normalizeAutoHealDomain(job.Target)
					if dom == "" {
						return errors.New("invalid exempt domain")
					}
					if err := coreMgr.ApplyRemoteDomainDisposition(sessionCtx, dom, "exempt"); err != nil {
						return err
					}
					return nil
				case "measure", "all":
					default:
						return errors.New("unsupported action")
					}
					return pushStatus(sessionCtx, cfg, apiBase, job.ID, job.Action)
				}
				if err := execute(); err != nil {
					log.Printf("job %s execution failed: %v", job.ID, err)
					trayTaskFinish(job.ID, taskDetail, err)
					_, _, _ = cfg.signedPost(sessionCtx, map[string]any{"kind": "status", "id": job.ID, "failed": true}, 8*time.Second)
				} else {
					trayTaskFinish(job.ID, taskDetail, nil)
				}
			}
		}()

		// 3. Fast local v2rayN/Mihomo liveness watcher (pure 127.0.0.1 check every 8s;
		// 2 consecutive misses => cleanly drop to standby with zero external traffic)
		sessionWG.Add(1)
		go func() {
			defer sessionWG.Done()
			ticker := time.NewTicker(8 * time.Second)
			defer ticker.Stop()
			misses := 0
			for {
				select {
				case <-sessionCtx.Done():
					return
				case <-ticker.C:
					if isBuiltin && coreMgr.IsReloadingTUN() {
						misses = 0
						continue
					}
					if clashControllerAlive(sessionCtx, apiBase, cfg.effectiveClashSecret()) {
						misses = 0
					} else {
						misses++
						if misses >= 2 {
							log.Printf("v2rayN/Mihomo controller at %s stopped — pausing telemetry & returning to standby", apiBase)
							cancelSession()
							return
						}
					}
				}
			}
		}()

		// 4. Periodic status telemetry ticker
		if err := snapshot(); err != nil && sessionCtx.Err() == nil {
			log.Printf("initial status push skipped: %v", err)
		}
		statusTicker := time.NewTicker(*interval)
	activeLoop:
		for {
			select {
			case <-sessionCtx.Done():
				break activeLoop
			case <-statusTicker.C:
				if err := snapshot(); err != nil && sessionCtx.Err() == nil {
					log.Printf("status push warning: %v", err)
				}
			}
		}
		statusTicker.Stop()
		trayActionMu.Lock()
		trayMeasureFn = nil
		trayAllFn = nil
		traySelectFn = nil
		trayAutoFn = nil
		trayAllFastFn = nil
		traySelectFastFn = nil
		trayAutoFastFn = nil
		trayActionMu.Unlock()
		cancelSession()
		sessionWG.Wait()
		proxyActive.Store(false)
		setActiveClashBase("")
		coreMgr.SetExternalClashEndpoint("", "")
		updateTrayState(trayState{Online: false, ServerURL: cfg.Server})
		if cfg.transport != nil {
			cfg.transport.CloseIdleConnections()
			cfg.transport = nil
		}
	}
	log.Println("smartrealm-agent stopped cleanly")
	})
	return nil
}

type subMetaInfo struct {
	RuleCount  int    `json:"ruleCount"`
	ProxyCount int    `json:"proxyCount"`
	RuleHash   string `json:"ruleHash,omitempty"`
}

func fetchSubMeta(ctx context.Context, apiBase, secret, groupName string) *subMetaInfo {
	if apiBase == "" {
		return nil
	}
	info := &subMetaInfo{}
	if raw, sc, err := clashRequest(ctx, apiBase, secret, http.MethodGet, "/rules", nil, 3*time.Second); err == nil && sc == http.StatusOK {
		var parsed struct {
			Rules []struct {
				Type    string `json:"type"`
				Payload string `json:"payload"`
				Proxy   string `json:"proxy"`
			} `json:"rules"`
		}
		if json.Unmarshal(raw, &parsed) == nil {
			h := sha256.New()
			cnt := 0
			for _, r := range parsed.Rules {
				if strings.EqualFold(r.Type, "Match") {
					continue
				}
				cnt++
				_, _ = io.WriteString(h, r.Type+","+r.Payload+","+r.Proxy+"\n")
			}
			info.RuleCount = cnt
			info.RuleHash = hex.EncodeToString(h.Sum(nil))[:8]
		}
	}
	if st, err := readGroupState(ctx, apiBase, secret, groupName); err == nil {
		info.ProxyCount = len(st.routes)
	}
	return info
}

type liveConnItem struct {
	ID          string   `json:"id"`
	Host        string   `json:"host"`
	DstIP       string   `json:"dstIp,omitempty"`
	DstPort     string   `json:"dstPort,omitempty"`
	Network     string   `json:"network"`
	Process     string   `json:"process,omitempty"`
	Rule        string   `json:"rule"`
	RulePayload string   `json:"rulePayload,omitempty"`
	Chains      []string `json:"chains"`
	Upload      int64    `json:"upload"`
	Download    int64    `json:"download"`
	Start       string   `json:"start"`
}

type liveConnSnapshot struct {
	Time          int64          `json:"time"`
	Count         int            `json:"count"`
	UploadTotal   int64          `json:"uploadTotal"`
	DownloadTotal int64          `json:"downloadTotal"`
	Connections   []liveConnItem `json:"connections"`
}

func refreshLocalSubscription(ctx context.Context, apiBase, secret, subURL string) error {
	if strings.TrimSpace(apiBase) == "" {
		return errors.New("proxy controller inactive")
	}
	u, err := url.Parse(apiBase)
	if err != nil || u.Host == "" {
		return errors.New("invalid clash api url")
	}

	// 1. Read running Mihomo runtime settings so reload preserves external-controller & TUN state
	var curCfg struct {
		MixedPort int `json:"mixed-port"`
		Tun       struct {
			Enable bool   `json:"enable"`
			Stack  string `json:"stack"`
		} `json:"tun"`
	}
	if curRaw, curCode, curErr := clashRequest(ctx, apiBase, secret, http.MethodGet, "/configs", nil, 4*time.Second); curErr == nil && curCode == http.StatusOK {
		_ = json.Unmarshal(curRaw, &curCfg)
	}

	// 2. Download fresh subscription YAML
	client := &http.Client{Timeout: 15 * time.Second}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, subURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "ClashMeta/1.18 SmartRealm-Agent/"+agentVersion)
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("fetch subscription failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("fetch subscription HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return err
	}
	text := string(body)
	if len(body) < 128 || !strings.Contains(text, "proxies:") || !strings.Contains(text, "rules:") {
		return errors.New("downloaded subscription is not a valid Clash/Mihomo profile")
	}

	// 3. Inject external-controller (and active TUN enable/stack if TUN is currently on)
	var header strings.Builder
	header.WriteString("external-controller: " + u.Host + "\n")
	if strings.TrimSpace(secret) != "" {
		header.WriteString("secret: " + secret + "\n")
	}
	merged := header.String() + text
	if curCfg.Tun.Enable {
		stack := curCfg.Tun.Stack
		if stack == "" {
			stack = "gVisor"
		}
		tunInject := "tun:\n  enable: true\n  stack: " + stack + "\n  auto-route: true\n  auto-detect-interface: true\n  dns-hijack:\n    - any:53\n"
		if strings.Contains(merged, "\ntun:\n") {
			merged = strings.Replace(merged, "\ntun:\n", "\n"+tunInject, 1)
		} else {
			merged = tunInject + "  route-exclude-address:\n    - 100.64.0.0/10\n    - fd7a:115c:a1e0::/48\n" + merged
		}
	}

	// 4. Reload Mihomo in-memory via payload (works on macOS/Windows/Linux without SAFE_PATHS restriction)
	respBody, sc, err := clashRequest(ctx, apiBase, secret, http.MethodPut, "/configs?force=true", map[string]string{
		"payload": merged,
	}, 10*time.Second)
	if err != nil || sc < 200 || sc >= 300 {
		return fmt.Errorf("mihomo reload failed (HTTP %d): %s %v", sc, strings.TrimSpace(string(respBody)), err)
	}
	log.Printf("refreshSub: hot-reloaded Mihomo config via payload (%d bytes, tun=%v)", len(merged), curCfg.Tun.Enable)
	return nil
}

func fetchLiveConnections(ctx context.Context, apiBase, secret string) (*liveConnSnapshot, error) {
	if strings.TrimSpace(apiBase) == "" {
		return nil, errors.New("proxy controller inactive")
	}
	raw, sc, err := clashRequest(ctx, apiBase, secret, http.MethodGet, "/connections", nil, 3*time.Second)
	if err != nil || sc != http.StatusOK {
		return nil, fmt.Errorf("clash /connections failed (code=%d err=%v)", sc, err)
	}
	var parsed struct {
		UploadTotal   int64 `json:"uploadTotal"`
		DownloadTotal int64 `json:"downloadTotal"`
		Connections   []struct {
			ID       string   `json:"id"`
			Upload   int64    `json:"upload"`
			Download int64    `json:"download"`
			Start    string   `json:"start"`
			Chains   []string `json:"chains"`
			Rule     string   `json:"rule"`
			Payload  string   `json:"rulePayload"`
			Metadata struct {
				Network     string `json:"network"`
				Host        string `json:"host"`
				DstIP       string `json:"destinationIP"`
				DstPort     string `json:"destinationPort"`
				Process     string `json:"process"`
				ProcessPath string `json:"processPath"`
			} `json:"metadata"`
		} `json:"connections"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, err
	}
	items := make([]liveConnItem, 0, len(parsed.Connections))
	for _, c := range parsed.Connections {
		host := strings.TrimSpace(c.Metadata.Host)
		if host == "" {
			host = strings.TrimSpace(c.Metadata.DstIP)
		}
		proc := strings.TrimSpace(c.Metadata.Process)
		if proc == "" && c.Metadata.ProcessPath != "" {
			proc = filepath.Base(c.Metadata.ProcessPath)
		}
		chains := make([]string, 0, len(c.Chains))
		for _, ch := range c.Chains {
			chains = append(chains, stripRouteSuffix(ch))
		}
		items = append(items, liveConnItem{
			ID:          c.ID,
			Host:        host,
			DstIP:       c.Metadata.DstIP,
			DstPort:     c.Metadata.DstPort,
			Network:     strings.ToUpper(c.Metadata.Network),
			Process:     proc,
			Rule:        c.Rule,
			RulePayload: c.Payload,
			Chains:      chains,
			Upload:      c.Upload,
			Download:    c.Download,
			Start:       c.Start,
		})
	}
	sort.Slice(items, func(i, j int) bool {
		ti := items[i].Upload + items[i].Download
		tj := items[j].Upload + items[j].Download
		if ti != tj {
			return ti > tj
		}
		return items[i].Start > items[j].Start
	})
	if len(items) > 150 {
		items = items[:150]
	}
	return &liveConnSnapshot{
		Time:          time.Now().Unix(),
		Count:         len(parsed.Connections),
		UploadTotal:   parsed.UploadTotal,
		DownloadTotal: parsed.DownloadTotal,
		Connections:   items,
	}, nil
}

// startLocalVersionServer binds ONLY on 127.0.0.1:28931. The SmartRealm web panel (exact site origins only) may
// read /version, /connections, /apps and call /import-app, /upgrade; /show and /shutdown need the per-run
// secret from the data dir, which only this OS user can read.
func startLocalVersionServer(ctx context.Context, stopApp context.CancelFunc, cfg *AgentConfig, model, osUser string, proxyActive *atomic.Bool, getClashBase func() string, coreMgr *CoreManager, onUpgrade func(string)) func() {
	ln, err := net.Listen("tcp", localStatusListenAddr)
	if err != nil {
		return func() {}
	}
	token := newLocalControlToken(localControlTokenPath())
	srv := &http.Server{
		Handler:           newLocalVersionHandler(token, stopApp, cfg, model, osUser, proxyActive, getClashBase, coreMgr, onUpgrade),
		ReadHeaderTimeout: 3 * time.Second,
	}
	var closeOnce sync.Once
	closeFn := func() {
		closeOnce.Do(func() {
			shutCtx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
			defer cancel()
			_ = srv.Shutdown(shutCtx)
			_ = ln.Close()
		})
	}
	go func() {
		<-ctx.Done()
		closeFn()
	}()
	go func() {
		_ = srv.Serve(ln)
	}()
	return closeFn
}

func newLocalVersionHandler(token string, stopApp context.CancelFunc, cfg *AgentConfig, model, osUser string, proxyActive *atomic.Bool, getClashBase func() string, coreMgr *CoreManager, onUpgrade func(string)) http.Handler {
	allowedOrigin := strings.TrimRight(strings.TrimSpace(cfg.Server), "/")
	cnAllowed := strings.TrimRight(strings.TrimSpace(cnEntryOrigin), "/")
	siteAllowed := strings.TrimRight(strings.TrimSpace(siteOrigin), "/")
	isAllowedOrigin := func(origin string) bool {
		if origin == "" {
			return false
		}
		return origin == allowedOrigin || (cnAllowed != "" && origin == cnAllowed) || (siteAllowed != "" && origin == siteAllowed)
	}
	mux := http.NewServeMux()
	setCORS := func(w http.ResponseWriter, r *http.Request) bool {
		origin := r.Header.Get("Origin")
		ok := isAllowedOrigin(origin)
		if ok {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
		}
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
		w.Header().Set("Access-Control-Allow-Private-Network", "true")
		w.Header().Set("Cache-Control", "no-store")
		return ok
	}
	// 给内置内核提供签名校验过的分流数据，路径里带密钥，见 core_data_update.go。
	mux.HandleFunc(geoDataPathPrefix, func(w http.ResponseWriter, r *http.Request) {
		if coreMgr == nil {
			http.NotFound(w, r)
			return
		}
		coreMgr.serveGeoData(w, r)
	})
	mux.HandleFunc("/version", func(w http.ResponseWriter, r *http.Request) {
		setCORS(w, r)
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if r.Method != http.MethodGet {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		shortID := cfg.DeviceID
		if len(shortID) > 8 {
			shortID = shortID[:8]
		}
		exePath, _ := os.Executable()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"version":     "v" + agentVersion,
			"deviceId":    shortID,
			"computer":    detectComputerName(),
			"model":       model,
			"osUser":      osUser,
			"os":          runtime.GOOS,
			"arch":        runtime.GOARCH,
			"exe":         exePath,
			"proxyActive": proxyActive != nil && proxyActive.Load(),
			"autoUpgrade": !cfg.DisableAutoUpgrade,
			"canTrigger":  true,
			"canInspect":  true,
		})
	})
	mux.HandleFunc("/show", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if !isLocalControlAuthorized(r, token) {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		showTrayPanel()
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("/shutdown", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if !isLocalControlAuthorized(r, token) {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		w.WriteHeader(http.StatusNoContent)
		go func() {
			time.Sleep(100 * time.Millisecond)
			if stopApp != nil {
				stopApp()
			}
			stopTray()
		}()
	})
	mux.HandleFunc("/connections", func(w http.ResponseWriter, r *http.Request) {
		originOK := setCORS(w, r)
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if r.Method != http.MethodGet {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if !originOK {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		apiBase := ""
		if getClashBase != nil {
			apiBase = getClashBase()
		}
		if apiBase == "" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": "v2rayN/Mihomo 当前未运行"})
			return
		}
		snap, err := fetchLiveConnections(r.Context(), apiBase, cfg.effectiveClashSecret())
		if err != nil {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadGateway)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": err.Error()})
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(snap)
	})
	mux.HandleFunc("/apps", func(w http.ResponseWriter, r *http.Request) {
		originOK := setCORS(w, r)
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if r.Method != http.MethodGet {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if !originOK {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		apps := detectInstalledProxyApps()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"os":             runtime.GOOS,
			"arch":           runtime.GOARCH,
			"builtinRunning": coreMgr != nil && coreMgr.IsRunning(),
			"apps":           apps,
		})
	})
	mux.HandleFunc("/import-app", func(w http.ResponseWriter, r *http.Request) {
		originOK := setCORS(w, r)
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if !originOK {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		var req struct {
			AppID  string `json:"appId"`
			SubURL string `json:"subUrl"`
			Name   string `json:"name"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req); err != nil {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		apiBase := ""
		if getClashBase != nil {
			apiBase = getClashBase()
		}
		msg, err := importSubscriptionToLocalApp(r.Context(), req.AppID, req.SubURL, req.Name, apiBase, cfg.effectiveClashSecret(), coreMgr)
		w.Header().Set("Content-Type", "application/json")
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "message": msg})
	})
	mux.HandleFunc("/upgrade", func(w http.ResponseWriter, r *http.Request) {
		originOK := setCORS(w, r)
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if !originOK {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		var req struct {
			Target string `json:"target"`
		}
		_ = json.NewDecoder(io.LimitReader(r.Body, 1024)).Decode(&req)
		target := strings.TrimSpace(req.Target)
		if compareSemver(target, "v"+agentVersion) <= 0 {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "up-to-date", "version": "v" + agentVersion})
			return
		}
		if onUpgrade != nil {
			onUpgrade(target)
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusAccepted)
		_ = json.NewEncoder(w).Encode(map[string]any{"status": "upgrading", "target": target})
	})
	return requireLoopbackHost(mux)
}

func cmdStatus(args []string) error {
	fs := flag.NewFlagSet("status", flag.ExitOnError)
	cfgPath := fs.String("config", defaultConfigPath(), "Config file path")
	_ = fs.Parse(args)
	cfg, err := loadConfig(*cfgPath)
	if err != nil {
		return err
	}
	fmt.Printf("SmartRealm Agent v%s (%s/%s)\n  Device ID : %s\n  Label     : %s\n  OS User   : %s\n  System    : %s\n  Server    : %s\n  Clash API : %s\n",
		agentVersion, runtime.GOOS, runtime.GOARCH, cfg.DeviceID[:8], cfg.Label, detectOSUser(), detectHardwareModel(), cfg.Server, cfg.ClashAPI)
	return nil
}

func verifyReleaseSignatureWithPubKey(pubKeyHex string, sumsBytes []byte, sigBase64 string) error {
	pubBytes, err := hex.DecodeString(strings.TrimSpace(pubKeyHex))
	if err != nil || len(pubBytes) != ed25519.PublicKeySize {
		return errors.New("invalid embedded release public key")
	}
	sigBytes, err := base64.StdEncoding.DecodeString(strings.TrimSpace(sigBase64))
	if err != nil || len(sigBytes) != ed25519.SignatureSize {
		return errors.New("invalid release signature encoding (expected 64-byte base64 Ed25519 signature)")
	}
	if !ed25519.Verify(ed25519.PublicKey(pubBytes), sumsBytes, sigBytes) {
		return errors.New("Ed25519 offline release signature verification FAILED — refusing untrusted upgrade")
	}
	return nil
}

func verifyReleaseArtifactWithPubKey(pubKeyHex string, sumsBytes []byte, sigBase64, binName string, binBytes []byte) error {
	if err := verifyReleaseSignatureWithPubKey(pubKeyHex, sumsBytes, sigBase64); err != nil {
		return err
	}
	expected := ""
	for _, line := range strings.Split(string(sumsBytes), "\n") {
		fields := strings.Fields(line)
		if len(fields) >= 2 && fields[1] == binName {
			expected = fields[0]
			break
		}
	}
	if expected == "" {
		return fmt.Errorf("artifact %q not listed in signed SHA256SUMS.txt", binName)
	}
	h := sha256.Sum256(binBytes)
	actual := hex.EncodeToString(h[:])
	if !strings.EqualFold(actual, expected) {
		return fmt.Errorf("SHA256 mismatch for %s: expected %s got %s", binName, expected, actual)
	}
	return nil
}

func cmdVerifyRelease(args []string) error {
	fs := flag.NewFlagSet("verify-release", flag.ExitOnError)
	sumsPath := fs.String("sums", "", "Path to SHA256SUMS.txt")
	sigPath := fs.String("sig", "", "Path to SHA256SUMS.txt.sig")
	filePath := fs.String("file", "", "Optional artifact binary path to verify against SHA256SUMS.txt")
	fileName := fs.String("name", "", "Artifact name inside SHA256SUMS.txt (defaults to basename of --file)")
	_ = fs.Parse(args)
	if *sumsPath == "" || *sigPath == "" {
		return errors.New("verify-release requires --sums and --sig")
	}
	sumsBytes, err := os.ReadFile(*sumsPath)
	if err != nil {
		return fmt.Errorf("read sums: %w", err)
	}
	sigBytes, err := os.ReadFile(*sigPath)
	if err != nil {
		return fmt.Errorf("read sig: %w", err)
	}
	if *filePath == "" {
		if err := verifyReleaseSignatureWithPubKey(releaseVerifyPubKeyHex, sumsBytes, string(sigBytes)); err != nil {
			return err
		}
		fmt.Println("Ed25519 offline release signature verified OK.")
		return nil
	}
	binBytes, err := os.ReadFile(*filePath)
	if err != nil {
		return fmt.Errorf("read file: %w", err)
	}
	name := strings.TrimSpace(*fileName)
	if name == "" {
		name = filepath.Base(*filePath)
	}
	if err := verifyReleaseArtifactWithPubKey(releaseVerifyPubKeyHex, sumsBytes, string(sigBytes), name, binBytes); err != nil {
		return err
	}
	fmt.Printf("Ed25519 signature + SHA256 verified OK for %s.\n", name)
	return nil
}

func cmdUpgrade(args []string) error {
	fs := flag.NewFlagSet("upgrade", flag.ExitOnError)
	cfgPath := fs.String("config", defaultConfigPath(), "Config file path")
	allowDowngrade := fs.Bool("allow-downgrade", envAllowsDowngrade(), "Allow installing an older signed release")
	_ = fs.Parse(args)
	cfg, err := loadConfig(*cfgPath)
	if err != nil {
		return err
	}
	cfg.detachOfficial()
	ext := ""
	if runtime.GOOS == "windows" {
		ext = ".exe"
	}
	if runsWithoutWriteAccess() {
		return errors.New("程序装在受保护的目录里，请用管理员身份运行 upgrade，或在客户端界面里更新")
	}
	binName := fmt.Sprintf("smartrealm-agent-%s-%s%s", runtime.GOOS, runtime.GOARCH, ext)
	base := strings.TrimRight(cfg.Server, "/") + "/agent/"
	client := &http.Client{Timeout: 60 * time.Second}

	fmt.Println("[1/3] Downloading signed SHA256SUMS manifest & offline Ed25519 signature ...")
	sumResp, err := client.Get(base + "SHA256SUMS.txt")
	if err != nil || sumResp.StatusCode != 200 {
		return fmt.Errorf("failed to download SHA256SUMS.txt (err=%v)", err)
	}
	sumRaw, err := io.ReadAll(io.LimitReader(sumResp.Body, 1<<16))
	sumResp.Body.Close()
	if err != nil {
		return fmt.Errorf("read SHA256SUMS.txt: %w", err)
	}

	sigResp, err := client.Get(base + "SHA256SUMS.txt.sig")
	if err != nil || sigResp.StatusCode != 200 {
		return fmt.Errorf("failed to download SHA256SUMS.txt.sig (offline signature required; err=%v)", err)
	}
	sigRaw, err := io.ReadAll(io.LimitReader(sigResp.Body, 4096))
	sigResp.Body.Close()
	if err != nil {
		return fmt.Errorf("read SHA256SUMS.txt.sig: %w", err)
	}
	if err := verifyReleaseSignatureWithPubKey(releaseVerifyPubKeyHex, sumRaw, string(sigRaw)); err != nil {
		return err
	}
	fmt.Println("      Ed25519 offline signature verified OK.")

	fmt.Printf("[2/3] Downloading %s ...\n", binName)
	resp, err := client.Get(base + binName)
	if err != nil || resp.StatusCode != 200 {
		return fmt.Errorf("download failed (err=%v)", err)
	}
	defer resp.Body.Close()
	binBytes, err := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
	if err != nil {
		return err
	}

	if err := verifyReleaseArtifactWithPubKey(releaseVerifyPubKeyHex, sumRaw, string(sigRaw), binName, binBytes); err != nil {
		return err
	}
	fmt.Println("[3/3] Signed SHA256 verified OK — installing ...")
	exePath, err := os.Executable()
	if err != nil {
		return err
	}
	tmpPath := exePath + ".new"
	if err := os.WriteFile(tmpPath, binBytes, 0o755); err != nil {
		return err
	}
	newVer, err := probeAgentBinaryVersion(context.Background(), tmpPath)
	if err == nil {
		err = checkReleaseDowngrade("v"+agentVersion, newVer, *allowDowngrade, func() (string, error) {
			return queryServerActiveRelease(context.Background(), cfg)
		})
	}
	if err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if runtime.GOOS == "windows" {
		oldPath := exePath + ".old"
		_ = os.Remove(oldPath)
		if err := os.Rename(exePath, oldPath); err != nil {
			_ = os.Remove(tmpPath)
			return err
		}
		if err := os.Rename(tmpPath, exePath); err != nil {
			_ = os.Rename(oldPath, exePath)
			return err
		}
	} else {
		if err := os.Rename(tmpPath, exePath); err != nil {
			return err
		}
	}
	fmt.Printf("Upgraded %s successfully!\n", exePath)
	if runtime.GOOS == "darwin" {
		home, _ := os.UserHomeDir()
		plist := filepath.Join(home, "Library", "LaunchAgents", "ai.smartrealm.agent.plist")
		if _, err := os.Stat(plist); err == nil {
			_ = exec.Command("launchctl", "unload", plist).Run()
			_ = exec.Command("launchctl", "load", "-w", plist).Run()
			fmt.Println("Restarted macOS LaunchAgent.")
		}
	}
	return nil
}

func main() {
	// Double-clicking SmartRealm.app on macOS or SmartRealm.exe on Windows passes no args (or macOS -psn_*).
	// Default directly into GUI tray/activation mode instead of exiting with CLI usage!
	if len(os.Args) < 2 || strings.HasPrefix(os.Args[1], "-psn_") {
		if err := cmdRunWithMode(nil, true); err != nil {
			fmt.Fprintf(os.Stderr, "error: %v\n", err)
			os.Exit(1)
		}
		return
	}
	var err error
	switch os.Args[1] {
	case "enroll":
		err = cmdEnroll(os.Args[2:])
	case "run":
		err = cmdRun(os.Args[2:])
	case "upgrade":
		err = cmdUpgrade(os.Args[2:])
	case "verify-release":
		err = cmdVerifyRelease(os.Args[2:])
	case "install-program":
		err = cmdInstallProgram(os.Args[2:])
	case "apply-update":
		err = cmdApplyUpdate()
	case "tun-engine":
		err = cmdTUNEngine()
	case "tun-authorize":
		err = cmdTUNAuthorize(os.Args[2:])
	case "uninstall-program":
		err = cmdUninstallProgram()
	case "release-allowed":
		err = cmdReleaseAllowed(os.Args[2:])
	case "status":
		err = cmdStatus(os.Args[2:])
	case "version":
		fmt.Printf("smartrealm-agent v%s (%s/%s)\n", agentVersion, runtime.GOOS, runtime.GOARCH)
	default:
		err = fmt.Errorf("unknown subcommand %q", os.Args[1])
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}
}
