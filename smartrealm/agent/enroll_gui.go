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

// 登录网页优先走主站；登记接口则优先使用国内入口。
func (o officialOrigins) webOrigin() string {
	if site := strings.TrimRight(strings.TrimSpace(o.site), "/"); site != "" {
		return site
	}
	return o.defaultServer()
}

func (o officialOrigins) defaultServer() string {
	for _, origin := range []string{o.cnEntry, o.site} {
		if s := strings.TrimRight(strings.TrimSpace(origin), "/"); s != "" {
			return s
		}
	}
	return ""
}

// enrollCandidates 决定登记请求发往哪里。只有登记到官方时才有备用入口：请求里有激活码和设备信息，
// 自建服务器出错时绝不能转发给官方。
func (o officialOrigins) enrollCandidates(input string) (servers []string, selfHosted bool, err error) {
	server := strings.TrimRight(strings.TrimSpace(input), "/")
	if server == "" {
		server = o.defaultServer()
	}
	if server == "" {
		return nil, false, errors.New("这个版本没有内置服务器地址，请填写你自己的服务器")
	}
	if !o.owns(server) {
		server, err = normalizeOwnServer(server)
		return []string{server}, true, err
	}
	if cn := strings.TrimRight(strings.TrimSpace(o.cnEntry), "/"); cn != "" && cn != server {
		return []string{server, cn}, false, nil
	}
	return []string{server}, false, nil
}

// enrollInProcess performs Ed25519 key generation + X-SR-Enroll pairing directly inside the GUI app,
// persists ~/.cloudrealm/config.json, and registers OS login autostart. server 为空表示官方服务器。
func enrollInProcess(ctx context.Context, official officialOrigins, server, token, label, cfgPath string, priv ed25519.PrivateKey) (*AgentConfig, error) {
	cfg, err := enrollDevice(ctx, official, server, token, label, cfgPath, priv)
	if err == nil {
		registerLoginAutostart()
	}
	return cfg, err
}

// enrollDevice 完成登记并保存设置，不改动系统的开机启动项。
func enrollDevice(ctx context.Context, official officialOrigins, server, token, label, cfgPath string, priv ed25519.PrivateKey) (*AgentConfig, error) {
	token = strings.TrimSpace(token)
	if token == "" {
		return nil, errors.New("请先输入激活配对码（SR-...）")
	}
	candidates, selfHosted, err := official.enrollCandidates(server)
	if err != nil {
		return nil, err
	}

	if priv == nil {
		_, priv, err = ed25519.GenerateKey(rand.Reader)
		if err != nil {
			return nil, err
		}
	}
	pub := priv.Public().(ed25519.PublicKey)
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
	// Only treat an external Clash/v2rayN controller as active if it actually runs a SmartRealm group;
	// third-party proxy apps running unrelated airport subscriptions must NOT block SmartRealm auto-pull.
	hasExternalSR := false
	if extAPI := findActiveClashAPI(ctx, "", ""); extAPI != "" {
		if _, gerr := readGroupState(ctx, extAPI, "", "SmartRealm"); gerr == nil {
			hasExternalSR = true
		}
	}
	cfg := &AgentConfig{
		ReportInterval: out.Data.Install.Interval,
		Server:         usedServer,
		SelfHosted:     selfHosted,
		DeviceID:       out.Data.Device,
		FID:            out.Data.FID,
		Label:          out.Data.Label,
		PrivateKey:     base64.StdEncoding.EncodeToString(priv),
		ClashAPI:       detectedAPI,
		ProxyGroup:     "SmartRealm",
		ManagedEnabled: !hasExternalSR,
	}
	cfg = keepLocalSettings(cfgPath, cfg)
	if err := saveConfig(cfgPath, cfg); err != nil {
		return nil, fmt.Errorf("保存本地配置失败: %w", err)
	}
	log.Printf("gui-enroll: device %s activated via %s (managed=%v)", out.Data.ShortID, usedServer, cfg.ManagedEnabled)
	return cfg, nil
}

// registerLoginAutostart configures OS login autostart pointing to the current executable.
func registerLoginAutostart() {
	_ = setLoginAutostartEnabled(true)
}

func darwinLaunchAgentPlistPath() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	return filepath.Join(home, "Library", "LaunchAgents", "ai.smartrealm.agent.plist")
}

func isLoginAutostartEnabled() bool {
	switch runtime.GOOS {
	case "darwin":
		p := darwinLaunchAgentPlistPath()
		if p == "" {
			return false
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			return false
		}
		return !strings.Contains(string(raw), "<key>RunAtLoad</key>\n  <false/>") &&
			!strings.Contains(string(raw), "<key>RunAtLoad</key><false/>")
	case "windows":
		cmd := exec.Command("schtasks", "/Query", "/TN", "SmartRealmAgent")
		hideSubprocessWindow(cmd)
		return cmd.Run() == nil
	default:
		return false
	}
}

func setLoginAutostartEnabled(enable bool) error {
	switch runtime.GOOS {
	case "darwin":
		plistPath := darwinLaunchAgentPlistPath()
		if plistPath == "" {
			return errors.New("无法定位用户目录")
		}
		if !enable {
			_ = exec.Command("launchctl", "remove", "ai.smartrealm.agent").Run()
			if err := os.Remove(plistPath); err != nil && !os.IsNotExist(err) {
				return err
			}
			return nil
		}
		exePath, err := os.Executable()
		if err != nil || exePath == "" {
			return errors.New("无法定位当前程序路径")
		}
		if resolved, rerr := filepath.EvalSymlinks(exePath); rerr == nil && resolved != "" {
			exePath = resolved
		}
		_ = os.MkdirAll(filepath.Dir(plistPath), 0o755)
		logPath := filepath.Join(agentDataDir(), "agent.log")
		_ = os.MkdirAll(filepath.Dir(logPath), 0o700)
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
		return os.WriteFile(plistPath, []byte(plist), 0o644)
	case "windows":
		if !enable {
			cmd := exec.Command("schtasks", "/Delete", "/TN", "SmartRealmAgent", "/F")
			hideSubprocessWindow(cmd)
			_ = cmd.Run()
			return nil
		}
		exePath, err := os.Executable()
		if err != nil || exePath == "" {
			return errors.New("无法定位当前程序路径")
		}
		if resolved, rerr := filepath.EvalSymlinks(exePath); rerr == nil && resolved != "" {
			exePath = resolved
		}
		cmd := exec.Command("schtasks", "/Create", "/TN", "SmartRealmAgent",
			"/TR", fmt.Sprintf(`"%s" run`, exePath),
			"/SC", "ONLOGON", "/RL", "LIMITED", "/IT", "/F")
		hideSubprocessWindow(cmd)
		return cmd.Run()
	default:
		return nil
	}
}
