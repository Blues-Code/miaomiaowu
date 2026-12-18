package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"
)

const agentVersion = "0.3.0"

type AgentConfig struct {
	transport   *http.Transport
	Server      string `json:"server"`
	DeviceID    string `json:"deviceId"`
	FID         string `json:"fid"`
	Label       string `json:"label"`
	PrivateKey  string `json:"privateKey"` // base64 raw 64-byte ed25519 private key
	ClashAPI    string `json:"clashApi"`
	ClashSecret string `json:"clashSecret,omitempty"`
	ProxyGroup  string `json:"proxyGroup,omitempty"`
	ProxyURL    string `json:"proxyUrl,omitempty"`
}

func defaultConfigPath() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return "smartrealm-agent.json"
	}
	return filepath.Join(home, ".smartrealm-agent", "config.json")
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
	if cfg.Server == "" || cfg.DeviceID == "" || cfg.PrivateKey == "" {
		return nil, errors.New("incomplete agent config; run `smartrealm-agent enroll` first")
	}
	if cfg.ProxyGroup == "" {
		cfg.ProxyGroup = "SmartRealm"
	}
	return &cfg, nil
}

func saveConfig(path string, cfg *AgentConfig) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, data, 0o600)
}

func (c *AgentConfig) privKey() (ed25519.PrivateKey, error) {
	b, err := base64.StdEncoding.DecodeString(c.PrivateKey)
	if err != nil || len(b) != ed25519.PrivateKeySize {
		return nil, errors.New("invalid Ed25519 private key in config")
	}
	return ed25519.PrivateKey(b), nil
}

func (c *AgentConfig) overviewURL() string {
	return strings.TrimRight(c.Server, "/") + "/api/smartrealm/overview"
}

func (c *AgentConfig) signedPost(ctx context.Context, payload map[string]any, timeout time.Duration) ([]byte, int, error) {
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
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.overviewURL(), bytes.NewReader(raw))
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-SR-Control", "1")
	req.Header.Set("X-SR-Signature", base64.StdEncoding.EncodeToString(sig))

	client := &http.Client{Timeout: timeout, CheckRedirect: noRedirect}
	if payload["kind"] != "access" {
		if c.transport == nil {
			return nil, 0, errors.New("proxy not initialized")
		}
		client.Transport = c.transport
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	return body, resp.StatusCode, nil
}

// --- Clash / Mihomo External Controller helpers ---

type clashProxy struct {
	Fixed string
	Extra map[string]struct {
		History []struct {
			Time  string
			Delay int
		}
	}

	Type string   `json:"type"`
	Now  string   `json:"now"`
	All  []string `json:"all"`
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

func readGroupState(ctx context.Context, apiBase, secret, groupName string) (string, []string, error) {
	group, err := readGroup(ctx, apiBase, secret, groupName)
	return group.Now, group.All, err
}

type groupState struct {
	Now, Fixed string
	All        []string
	History    map[string][][2]int64
}

func readGroup(ctx context.Context, apiBase, secret, groupName string) (groupState, error) {
	var result groupState
	raw, code, err := clashRequest(ctx, apiBase, secret, http.MethodGet, "/proxies", nil, 4*time.Second)
	if err != nil || code != 200 {
		return result, fmt.Errorf("clash /proxies failed (code=%d err=%v)", code, err)
	}
	var parsed struct {
		Proxies map[string]clashProxy `json:"proxies"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return result, err
	}
	g, ok := parsed.Proxies[groupName]
	if !ok {
		return result, fmt.Errorf("proxy group %q not found in Clash controller", groupName)
	}
	for _, name := range g.All {
		if strings.HasPrefix(name, "JMS-") || strings.HasPrefix(name, "WgetCloud-") {
			result.All = append(result.All, name)
		}
	}
	if len(result.All) == 0 {
		return result, errors.New("no SmartRealm JMS-/WgetCloud- routes found in proxy group")
	}
	result.Now = g.Now
	result.Fixed = g.Fixed
	result.History = make(map[string][][2]int64)
	valid := false
	for _, route := range result.All {
		if route == g.Now {
			valid = true
		}
		name := strings.TrimSuffix(route, routeSuffix)
		records := parsed.Proxies[route].Extra[latencyURL].History
		for _, r := range records[max(0, len(records)-10):] {
			stamp, err := time.Parse(time.RFC3339Nano, r.Time)
			if err == nil && r.Delay >= 0 && r.Delay <= 60000 {
				result.History[name] = append(result.History[name], [2]int64{stamp.Unix(), int64(r.Delay)})
			}
		}
	}
	if !valid {
		return result, errors.New("current route not in SmartRealm group")
	}
	return result, nil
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
	host, _ := os.Hostname()
	payload := map[string]any{
		"token":    strings.TrimSpace(*token),
		"public":   base64.StdEncoding.EncodeToString(pub),
		"hostname": host,
		"os":       runtime.GOOS,
		"arch":     runtime.GOARCH,
		"label":    strings.TrimSpace(*label),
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
			Device  string `json:"device"`
			ShortID string `json:"shortId"`
			FID     string `json:"fid"`
			Label   string `json:"label"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		return fmt.Errorf("invalid server response (HTTP %d): %s", resp.StatusCode, string(body))
	}
	if !out.OK {
		return fmt.Errorf("enrollment rejected (HTTP %d): %s", resp.StatusCode, out.Detail)
	}

	detectedAPI := discoverClashAPI(*clashAPI, *clashSecret)
	cfg := &AgentConfig{
		Server:      strings.TrimRight(*server, "/"),
		DeviceID:    out.Data.Device,
		FID:         out.Data.FID,
		Label:       out.Data.Label,
		PrivateKey:  base64.StdEncoding.EncodeToString(priv),
		ClashAPI:    detectedAPI,
		ClashSecret: *clashSecret,
		ProxyGroup:  *proxyGroup,
		ProxyURL:    *proxyURL,
	}
	if err := saveConfig(*cfgPath, cfg); err != nil {
		return err
	}
	fmt.Printf("Enrolled successfully!\n  Device ID : %s (%s)\n  Label     : %s\n  Sub FID   : %s\n  Clash API : %s\n  Config    : %s\n\nStart reporting with:\n  smartrealm-agent run\n",
		out.Data.ShortID, out.Data.Device, out.Data.Label, out.Data.FID, detectedAPI, *cfgPath)
	return nil
}

func pushStatus(ctx context.Context, cfg *AgentConfig, apiBase, jobID, action string) error {
	group, err := readGroup(ctx, apiBase, cfg.ClashSecret, cfg.ProxyGroup)
	nowNode, routes := group.Now, group.All
	if err != nil {
		return err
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
		log.Printf("latency sample incomplete: %v", err)
	}
	after, err := readGroup(ctx, apiBase, cfg.ClashSecret, cfg.ProxyGroup)
	if err != nil || after.Now != nowNode || group.Fixed != after.Fixed {
		return errors.New("route changed during measurement")
	}
	labels := make([]string, len(routes))
	for i, r := range routes {
		labels[i] = strings.TrimSuffix(r, routeSuffix)
	}
	label := strings.TrimSuffix(nowNode, routeSuffix)
	delay := cold
	if rows := group.History[label]; len(rows) > 0 {
		delay = int(rows[len(rows)-1][1])
	}
	payload := map[string]any{
		"history":  group.History,
		"kind":     "status",
		"routes":   labels,
		"node":     strings.TrimSuffix(nowNode, routeSuffix),
		"fixed":    strings.TrimSuffix(group.Fixed, routeSuffix),
		"delay":    delay,
		"cold":     cold,
		"warm":     warm,
		"ip":       exitIP,
		"strategy": "native",
	}
	if group.Fixed != "" {
		payload["strategy"] = "manual"
	}
	if jobID != "" {
		payload["id"] = jobID
	}
	if action == "all" {
		vals := make(map[string]int, len(routes))
		for _, r := range routes {
			vals[strings.TrimSuffix(r, routeSuffix)] = probeNodeDelay(ctx, apiBase, cfg.ClashSecret, r)
		}
		payload["values"] = vals
	}
	_, code, err := cfg.signedPost(ctx, payload, 15*time.Second)
	if err != nil {
		return err
	}
	if code != 200 {
		return fmt.Errorf("status post returned HTTP %d", code)
	}
	return nil
}

func cmdRun(args []string) error {
	fs := flag.NewFlagSet("run", flag.ExitOnError)
	cfgPath := fs.String("config", defaultConfigPath(), "Config file path")
	interval := fs.Duration("interval", 30*time.Second, "Telemetry report interval")
	_ = fs.Parse(args)

	cfg, err := loadConfig(*cfgPath)
	if err != nil {
		return err
	}
	apiBase := discoverClashAPI(cfg.ClashAPI, cfg.ClashSecret)
	log.Printf("smartrealm-agent v%s starting (device=%s os=%s/%s clash=%s)",
		agentVersion, cfg.DeviceID[:8], runtime.GOOS, runtime.GOARCH, apiBase)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := cfg.resolveProxy(ctx, apiBase); err != nil {
		return err
	}
	defer cfg.transport.CloseIdleConnections()

	// Report host access metadata once on startup
	host, _ := os.Hostname()
	if host != "" {
		_, _, _ = cfg.signedPost(ctx, map[string]any{"kind": "access", "computer": host}, 8*time.Second)
	}

	var mu sync.Mutex
	snapshot := func() error {
		mu.Lock()
		defer mu.Unlock()
		return pushStatus(ctx, cfg, apiBase, "", "")
	}

	// Control long-poll goroutine
	go func() {
		for ctx.Err() == nil {
			body, code, err := cfg.signedPost(ctx, map[string]any{"kind": "wait", "pathVersion": 1}, 30*time.Second)
			if err != nil || code != 200 {
				time.Sleep(5 * time.Second)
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
			}
			if err := json.Unmarshal(body, &job); err != nil || job.ID == "" {
				continue
			}
			log.Printf("received control job id=%s action=%s node=%s", job.ID, job.Action, job.Node)
			execute := func() error {
				mu.Lock()
				defer mu.Unlock()
				switch job.Action {
				case "fullPath":
					return cfg.measurePath(ctx, apiBase, job.ID, job.Target)
				case "select", "auto":
					method := "DELETE"
					var body any
					if job.Action == "select" {
						_, routes, err := readGroupState(ctx, apiBase, cfg.ClashSecret, cfg.ProxyGroup)
						if err != nil {
							return err
						}
						for _, route := range routes {
							if strings.TrimSuffix(route, routeSuffix) == job.Node {
								body = map[string]string{"name": route}
								break
							}
						}
						if body == nil {
							return errors.New("unknown route")
						}
						method = "PUT"
					}
					_, sc, err := clashRequest(ctx, apiBase, cfg.ClashSecret, method, "/proxies/"+url.PathEscape(cfg.ProxyGroup), body, 5*time.Second)
					if err != nil || sc < 200 || sc >= 300 {
						return fmt.Errorf("controller returned %d: %v", sc, err)
					}

				case "measure", "all":
				default:
					return errors.New("unsupported action")
				}
				return pushStatus(ctx, cfg, apiBase, job.ID, job.Action)
			}
			if err := execute(); err != nil {
				log.Printf("job %s execution failed: %v", job.ID, err)
				_, _, _ = cfg.signedPost(ctx, map[string]any{"kind": "status", "id": job.ID, "failed": true}, 8*time.Second)
			}
		}
	}()

	// Immediate initial status push + periodic ticker
	if err := snapshot(); err != nil {
		log.Printf("initial status push skipped: %v", err)
	}
	ticker := time.NewTicker(*interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			log.Println("smartrealm-agent stopped cleanly")
			return nil
		case <-ticker.C:
			if err := snapshot(); err != nil {
				log.Printf("status push warning: %v", err)
			}
		}
	}
}

func cmdStatus(args []string) error {
	fs := flag.NewFlagSet("status", flag.ExitOnError)
	cfgPath := fs.String("config", defaultConfigPath(), "Config file path")
	_ = fs.Parse(args)
	cfg, err := loadConfig(*cfgPath)
	if err != nil {
		return err
	}
	fmt.Printf("SmartRealm Agent v%s (%s/%s)\n  Device ID : %s\n  Label     : %s\n  Server    : %s\n  Clash API : %s\n",
		agentVersion, runtime.GOOS, runtime.GOARCH, cfg.DeviceID[:8], cfg.Label, cfg.Server, cfg.ClashAPI)
	return nil
}

func main() {
	if len(os.Args) < 2 {
		fmt.Printf("smartrealm-agent v%s\nUsage:\n  smartrealm-agent enroll --server https://... --token SR-... [--name ...]\n  smartrealm-agent run\n  smartrealm-agent status\n  smartrealm-agent version\n", agentVersion)
		os.Exit(1)
	}
	var err error
	switch os.Args[1] {
	case "enroll":
		err = cmdEnroll(os.Args[2:])
	case "run":
		err = cmdRun(os.Args[2:])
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
