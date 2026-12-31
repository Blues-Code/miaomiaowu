package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// 仅响应用户从本机发起的请求。没有常驻轮询，也不接受服务器主动推送的授权请求。
type consoleLogin struct {
	ctx          context.Context
	site, device string
	key          ed25519.PrivateKey
	client       *http.Client
	show         func()

	mu       sync.Mutex
	host     string
	starting bool
	active   *consoleFlow
}

type consoleFlow struct {
	id, ticket, launch, challenge string
	expires                       time.Time
	prompt                        *consolePrompt
	deciding                      bool
}

// 只把显示信息交给本机面板；签名挑战和一次性交接码都留在 Go 端。
type consolePrompt struct {
	ID            string `json:"id"`
	Username      string `json:"username"`
	Site          string `json:"site"`
	Browser       string `json:"browser"`
	Number        string `json:"number"`
	NeedsPassword bool   `json:"needsPassword"`
	NeedsCode     bool   `json:"needsCode"`
	ExpiresAt     int64  `json:"expiresAt"`
}

type consoleDecision struct {
	ID       string `json:"id"`
	Action   string `json:"action"`
	Password string `json:"password"`
	Code     string `json:"code"`
}

type consoleResponse struct {
	State, Ticket, Username, Browser, Number, Challenge string
	TTL                                                 int
	NeedsPassword, NeedsCode                            bool
}

func newConsoleLogin(ctx context.Context, cfg *AgentConfig, official officialOrigins) *consoleLogin {
	if cfg.LocalOnly || cfg.DeviceID == "" || cfg.Server == "" {
		return nil
	}
	site := strings.TrimRight(strings.TrimSpace(cfg.Server), "/")
	// 官方设备可能经国内入口登记；账号登录只能走主站。自建绝不改站点。
	if !cfg.SelfHosted && strings.EqualFold(site, strings.TrimRight(official.cnEntry, "/")) {
		site = strings.TrimRight(official.site, "/")
	}
	u, err := url.Parse(site)
	if err != nil || !secureLoginServer(site) || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return nil
	}
	if (u.Scheme == "https" && u.Port() == "443") || (u.Scheme == "http" && u.Port() == "80") {
		u.Host = strings.TrimSuffix(u.Host, ":"+u.Port())
	}
	key, err := cfg.privKey()
	if err != nil {
		return nil
	}
	client := newLoginClient()
	tr := client.Transport.(*http.Transport)
	tr.DisableKeepAlives = false
	tr.IdleConnTimeout = 10 * time.Second
	return &consoleLogin{ctx: ctx, site: strings.ToLower(u.String()), device: cfg.DeviceID, key: key, client: client, show: showTrayPanel}
}

var errConsoleUnsupported = errors.New("请使用网页登录")

func (c *consoleLogin) call(ctx context.Context, in consoleDecision, path, challenge string) (consoleResponse, error) {
	// 签名内容与 internal/handler/desktop_identity.go 保持一致；不经上报或备用入口。
	ts := time.Now().Unix()
	msg := fmt.Sprintf("sr-console-v1\n%s\n%s\n%s\n%s\n%d\n%s\n%s", c.site, c.device, in.Action, in.ID, ts, path, challenge)
	payload := map[string]any{"device": c.device, "action": in.Action, "id": in.ID, "time": ts, "path": path, "challenge": challenge,
		"signature": base64.StdEncoding.EncodeToString(ed25519.Sign(c.key, []byte(msg)))}
	if in.Action == "approve" {
		payload["password"] = in.Password
		payload["code"] = in.Code
	}
	resp, err := requestLoginServer(ctx, c.client, http.MethodPost, c.site+"/api/login/desktop", "", nil, payload)
	var out consoleResponse
	if err != nil {
		return out, err
	}
	if in.Action == "start" && (resp.status == 403 || resp.status == 404 || resp.status == 405) {
		return out, errConsoleUnsupported
	}
	if resp.status != http.StatusOK {
		if detail := resp.errorText(); detail != "" {
			return out, errors.New(detail)
		}
		return out, errors.New("控制台暂时无法授权，请稍后再试")
	}
	if json.Unmarshal(resp.body, &out) != nil || out.State == "" {
		if in.Action == "start" {
			return out, errConsoleUnsupported
		}
		return out, errors.New("控制台响应无效")
	}
	return out, nil
}

func (c *consoleLogin) begin(path string, open func(string) error) error {
	c.mu.Lock()
	if c.starting || (c.active != nil && c.active.deciding) {
		c.mu.Unlock()
		return errors.New("正在处理登录请求")
	}
	c.starting = true
	host := c.host
	c.mu.Unlock()
	defer func() { c.mu.Lock(); c.starting = false; c.mu.Unlock() }()
	if host == "" {
		return open(c.site + path)
	}
	f := &consoleFlow{id: rand.Text(), launch: rand.Text()}
	out, err := c.call(c.ctx, consoleDecision{ID: f.id, Action: "start"}, path, "")
	if errors.Is(err, errConsoleUnsupported) {
		return open(c.site + path)
	}
	if err != nil {
		return err
	}
	if out.State != "opening" || out.TTL <= 0 || out.Ticket == "" {
		return errors.New("未能创建登录请求")
	}
	f.ticket = out.Ticket
	f.expires = time.Now().Add(time.Duration(min(out.TTL, 120)) * time.Second)
	c.mu.Lock()
	old := c.active
	c.active = f
	c.mu.Unlock()
	if old != nil {
		go c.deny(old.id)
	}
	// 不把凭证或面板令牌放进浏览器地址栏、系统 open 参数或站点访问日志。
	if err := open("http://" + host + "/console/" + f.launch); err != nil {
		c.finish(f)
		go c.deny(f.id)
		return err
	}
	go c.watch(f)
	return nil
}

func (c *consoleLogin) deny(id string) {
	ctx, cancel := context.WithTimeout(c.ctx, 4*time.Second)
	defer cancel()
	_, _ = c.call(ctx, consoleDecision{ID: id, Action: "deny"}, "", "")
}

func (c *consoleLogin) finish(f *consoleFlow) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.active == f {
		c.active = nil
	}
}

func (c *consoleLogin) watch(f *consoleFlow) {
	defer c.finish(f)
	ctx, cancel := context.WithDeadline(c.ctx, f.expires)
	defer cancel()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		c.mu.Lock()
		current := c.active == f
		c.mu.Unlock()
		if !current {
			return
		}
		out, err := c.call(ctx, consoleDecision{ID: f.id, Action: "watch"}, "", "")
		if err != nil {
			continue
		}
		switch out.State {
		case "opening", "ready", "verify", "switch":
			continue
		case "pending":
			if out.Challenge == "" || out.Username == "" || out.Number == "" {
				return
			}
			c.mu.Lock()
			show := c.active == f && f.prompt == nil
			if show {
				f.challenge = out.Challenge
				f.prompt = &consolePrompt{ID: f.id, Username: out.Username, Site: c.site, Browser: out.Browser,
					Number: out.Number, NeedsPassword: out.NeedsPassword, NeedsCode: out.NeedsCode, ExpiresAt: f.expires.UnixMilli()}
			}
			c.mu.Unlock()
			if show {
				c.show()
			}
		default:
			return
		}
	}
}

func (c *consoleLogin) prompt() *consolePrompt {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.active == nil || !time.Now().Before(c.active.expires) {
		return nil
	}
	return c.active.prompt
}

func (c *consoleLogin) decide(ctx context.Context, in consoleDecision) error {
	c.mu.Lock()
	f := c.active
	if f == nil || f.id != in.ID || f.prompt == nil || !time.Now().Before(f.expires) || f.deciding || c.starting ||
		(in.Action != "approve" && in.Action != "deny") {
		c.mu.Unlock()
		return errors.New("请重新打开 Web 控制台")
	}
	f.deciding = true
	challenge := f.challenge
	c.mu.Unlock()
	out, err := c.call(ctx, in, "", challenge)
	c.mu.Lock()
	defer c.mu.Unlock()
	f.deciding = false
	if err != nil && in.Action == "approve" {
		return err
	}
	if c.active == f {
		c.active = nil
	}
	if in.Action == "approve" && out.State != "approved" {
		return errors.New("授权已失效，请重新打开 Web 控制台")
	}
	return nil
}

// 本机跳板只接受一次顶层访问。跨站表单不读取浏览器账号，跳回登录页后再同源验证。
var consoleLaunch = template.Must(template.New("console").Parse(`<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="color-scheme" content="light dark">
<title>灵域 · Web 控制台</title><form method="post" action="{{.Site}}/api/login/desktop">
<input type="hidden" name="id" value="{{.ID}}"><input type="hidden" name="ticket" value="{{.Ticket}}">
<noscript><button>继续登录 Web 控制台</button></noscript></form>
<script nonce="{{.Nonce}}">document.forms[0].submit()</script></html>`))

func (c *consoleLogin) mount(mux *http.ServeMux, host string, checkTok func(*http.Request) bool) {
	c.mu.Lock()
	c.host = host
	c.mu.Unlock()
	mux.HandleFunc("/console/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		c.mu.Lock()
		f := c.active
		if r.Method != http.MethodGet || r.Host != host || f == nil || f.ticket == "" || r.URL.Path != "/console/"+f.launch ||
			!time.Now().Before(f.expires) || (r.Header.Get("Sec-Fetch-Site") != "" && r.Header.Get("Sec-Fetch-Site") != "none") {
			c.mu.Unlock()
			http.Error(w, "请从灵域客户端重新打开控制台", 410)
			return
		}
		ticket := f.ticket
		f.ticket = ""
		c.mu.Unlock()
		nonce := rand.Text()
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Referrer-Policy", "origin")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action "+c.site+"; script-src 'nonce-"+nonce+"'")
		_ = consoleLaunch.Execute(w, map[string]string{"ID": f.id, "Site": c.site, "Ticket": ticket, "Nonce": nonce})
	})
	mux.HandleFunc("/api/console-login", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || !checkTok(r) || r.Host != host ||
			(r.Header.Get("Origin") != "" && r.Header.Get("Origin") != "http://"+host) {
			http.Error(w, "forbidden", 403)
			return
		}
		var in consoleDecision
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&in) != nil {
			http.Error(w, "bad request", 400)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if err := c.decide(r.Context(), in); err != nil {
			w.WriteHeader(400)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
}
