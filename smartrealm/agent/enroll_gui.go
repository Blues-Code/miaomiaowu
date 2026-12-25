package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

func defaultActivationServer() string {
	if s := strings.TrimRight(strings.TrimSpace(cnEntryOrigin), "/"); s != "" {
		return s
	}
	if s := strings.TrimRight(strings.TrimSpace(siteOrigin), "/"); s != "" {
		return s
	}
	return "https://mesh.smartrealm.net"
}

// enrollInProcess performs Ed25519 key generation + X-SR-Enroll pairing directly inside the GUI app,
// persists ~/.smartrealm-agent/config.json, and registers OS login autostart.
func enrollInProcess(ctx context.Context, server, token, label, cfgPath string) (*AgentConfig, error) {
	token = strings.TrimSpace(token)
	if token == "" {
		return nil, errors.New("请先输入激活配对码（SR-...）")
	}
	server = strings.TrimRight(strings.TrimSpace(server), "/")
	if server == "" {
		server = defaultActivationServer()
	}

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	host := detectComputerName()
	model := detectHardwareModel()
	osUser := detectOSUser()
	machineID := detectMachineID()
	payload := map[string]any{
		"token":        token,
		"public":       base64.StdEncoding.EncodeToString(pub),
		"hostname":     host,
		"model":        model,
		"osUser":       osUser,
		"machineId":    machineID,
		"agentVersion": "v" + agentVersion,
		"os":           runtime.GOOS,
		"arch":         runtime.GOARCH,
		"label":        strings.TrimSpace(label),
	}
	raw, _ := json.Marshal(payload)

	// Try primary server (domestic direct), fallback to cnEntryOrigin if needed
	candidates := []string{server}
	if cn := strings.TrimRight(strings.TrimSpace(cnEntryOrigin), "/"); cn != "" && cn != server {
		candidates = append(candidates, cn)
	}

	client := directCoreHTTPClient(15 * time.Second)
	var body []byte
	var usedServer string
	var lastErr error
	for _, base := range candidates {
		req, rerr := http.NewRequestWithContext(ctx, http.MethodPost, base+"/api/smartrealm/overview", bytes.NewReader(raw))
		if rerr != nil {
			lastErr = rerr
			continue
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-SR-Enroll", "1")
		resp, derr := client.Do(req)
		if derr != nil {
			lastErr = fmt.Errorf("连接服务端失败: %w", derr)
			continue
		}
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<16))
		resp.Body.Close()
		body = b
		usedServer = base
		lastErr = nil
		break
	}
	if lastErr != nil {
		return nil, lastErr
	}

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
		return nil, fmt.Errorf("服务端响应格式异常: %w", err)
	}
	if !out.OK || out.Data.Device == "" {
		msg := strings.TrimSpace(out.Detail)
		if msg == "" {
			msg = "激活码无效或已过期，请在后台重新生成"
		}
		return nil, errors.New(msg)
	}

	detectedAPI := discoverClashAPI("", "")
	hasExternal := findActiveClashAPI(ctx, "", "") != ""
	cfg := &AgentConfig{
		ReportInterval: out.Data.Install.Interval,
		Server:         usedServer,
		DeviceID:       out.Data.Device,
		FID:            out.Data.FID,
		Label:          out.Data.Label,
		PrivateKey:     base64.StdEncoding.EncodeToString(priv),
		ClashAPI:       detectedAPI,
		ProxyGroup:     "SmartRealm",
		ManagedEnabled: !hasExternal,
	}
	if err := saveConfig(cfgPath, cfg); err != nil {
		return nil, fmt.Errorf("保存本地配置失败: %w", err)
	}
	registerLoginAutostart()
	log.Printf("gui-enroll: device %s activated via %s (managed=%v)", out.Data.ShortID, usedServer, cfg.ManagedEnabled)
	return cfg, nil
}

// registerLoginAutostart configures OS login autostart pointing to the current executable
// (e.g. /Applications/SmartRealm.app/Contents/MacOS/SmartRealm or %LOCALAPPDATA%\SmartRealm\SmartRealm.exe).
func registerLoginAutostart() {
	exePath, err := os.Executable()
	if err != nil || exePath == "" {
		return
	}
	if resolved, rerr := filepath.EvalSymlinks(exePath); rerr == nil && resolved != "" {
		exePath = resolved
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return
	}

	switch runtime.GOOS {
	case "darwin":
		agentsDir := filepath.Join(home, "Library", "LaunchAgents")
		_ = os.MkdirAll(agentsDir, 0o755)
		logPath := filepath.Join(home, ".smartrealm-agent", "agent.log")
		_ = os.MkdirAll(filepath.Dir(logPath), 0o700)
		plistPath := filepath.Join(agentsDir, "ai.smartrealm.agent.plist")
		plist := fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>ai.smartrealm.agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>%s</string>
    <string>run</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
  <key>StandardOutPath</key>
  <string>%s</string>
  <key>StandardErrorPath</key>
  <string>%s</string>
</dict>
</plist>
`, exePath, logPath, logPath)
		_ = os.WriteFile(plistPath, []byte(plist), 0o644)
	case "windows":
		// Register interactive Session 1 logon task so tray icon starts automatically on reboot
		cmd := exec.Command("schtasks", "/Create", "/TN", "SmartRealmAgent",
			"/TR", fmt.Sprintf(`"%s" run`, exePath),
			"/SC", "ONLOGON", "/RL", "LIMITED", "/IT", "/F")
		hideSubprocessWindow(cmd)
		_ = cmd.Run()
	}
}
