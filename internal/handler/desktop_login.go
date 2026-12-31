package handler

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/captcha"
	"miaomiaowu/internal/logger"
	"miaomiaowu/internal/storage"
)

const desktopLifetime = 2 * time.Minute

var desktopID = regexp.MustCompile(`^[A-Z2-7]{26}$`) // crypto/rand.Text，非凭证

type desktopRequest struct {
	Action, ID, Device, Path, Signature, Challenge string
	Time                                           int64
	Password, Code, TurnstileToken                 string
}

// 登录请求只在当前进程存活。ID 可以出现在地址栏，但不能用它批准或领取会话。
// 客户端签名发起 → 本机表单单次交接 → 浏览器决定是否切换 → 客户端签名确认 → 原浏览器领取。
type desktopFlow struct {
	mu                                   sync.Mutex
	identity                             desktopIdentity
	origin, path                         string
	expires                              time.Time
	state, ticket, browserSecret         string
	previous, browser, challenge, number string
	password, totp                       bool
	secondFactor                         string
}

type desktopLogin struct {
	manager *auth.Manager
	tokens  *auth.TokenStore
	repo    *storage.TrafficRepository
	limiter *LoginRateLimiter
	factors *auth.TwoFactorPendingStore
	captcha *captcha.Turnstile
	mu      sync.Mutex
	flows   map[string]*desktopFlow
	now     func() time.Time
}

func NewDesktopLoginHandler(manager *auth.Manager, tokens *auth.TokenStore, repo *storage.TrafficRepository, limiter *LoginRateLimiter, factors *auth.TwoFactorPendingStore, verifier *captcha.Turnstile) http.Handler {
	return &desktopLogin{manager: manager, tokens: tokens, repo: repo, limiter: limiter, factors: factors, captcha: verifier, flows: make(map[string]*desktopFlow), now: time.Now}
}

func desktopOrigin(r *http.Request) string {
	if r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") {
		return "https://" + strings.ToLower(r.Host)
	}
	host := r.Host
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	if net.ParseIP(host).IsLoopback() {
		return "http://" + strings.ToLower(r.Host)
	}
	return ""
}

func desktopReply(w http.ResponseWriter, state string) {
	_ = json.NewEncoder(w).Encode(map[string]string{"state": state})
}

func (h *desktopLogin) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, errors.New("仅支持 POST"))
		return
	}
	origin := desktopOrigin(r)
	if origin == "" {
		writeError(w, http.StatusForbidden, errors.New("请使用 HTTPS 登录控制台"))
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 8192)
	var in desktopRequest
	switch strings.TrimSpace(strings.SplitN(r.Header.Get("Content-Type"), ";", 2)[0]) {
	case "application/x-www-form-urlencoded":
		if err := r.ParseForm(); err != nil {
			writeBadRequest(w, "授权表单无效")
			return
		}
		in.Action, in.ID = "launch", r.PostForm.Get("id")
	case "application/json":
		if err := json.NewDecoder(r.Body).Decode(&in); err != nil || in.Action == "launch" {
			writeBadRequest(w, "授权请求无效")
			return
		}
	default:
		writeBadRequest(w, "授权请求格式错误")
		return
	}
	if !desktopID.MatchString(in.ID) {
		writeBadRequest(w, "授权编号无效")
		return
	}
	if in.Action == "start" {
		h.start(w, r, origin, in)
		return
	}
	h.mu.Lock()
	f := h.flows[in.ID]
	h.mu.Unlock()
	if f == nil || f.origin != origin {
		desktopReply(w, "expired")
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if !h.now().Before(f.expires) {
		desktopReply(w, "expired")
		return
	}
	switch in.Action {
	case "launch":
		f.launch(w, r, in.ID)
	case "watch", "approve", "deny":
		if !f.identity.verifies(origin, in) {
			writeError(w, 403, errors.New("设备验证失败"))
			return
		}
		h.device(w, r, f, in)
	case "status", "switch", "cancel":
		cookie, err := r.Cookie(f.cookieName())
		if !auth.SameOrigin(r) || r.Header.Get("Origin") != origin || r.Header.Get(auth.AuthHeader) != "" ||
			err != nil || f.browserSecret == "" || cookie.Value != f.browserSecret {
			writeError(w, 403, errors.New("请在发起授权的浏览器中继续"))
			return
		}
		h.browser(w, r, f, in)
	default:
		writeBadRequest(w, "无效的授权操作")
	}
}

func (h *desktopLogin) start(w http.ResponseWriter, r *http.Request, origin string, in desktopRequest) {
	switch in.Path {
	case "/", "/subscription", "/routing", "/mesh", "/checkup":
	default:
		writeBadRequest(w, "控制台页面无效")
		return
	}
	now := h.now()
	if in.Time < now.Unix()-60 || in.Time > now.Unix()+60 {
		writeBadRequest(w, "请校准系统时间后再试")
		return
	}
	if in.Device == "" || len(in.Device) > 128 || strings.ContainsAny(in.Device, "\r\n") || in.Challenge != "" {
		writeBadRequest(w, "设备信息无效")
		return
	}
	d, user, ok := h.identity(r.Context(), in.Device)
	if !ok || !d.verifies(origin, in) {
		writeError(w, 403, errors.New("无法核实这台设备，请使用网页登录"))
		return
	}
	known, err := h.repo.DesktopLoginKeyKnown(r.Context(), user.Username, d.public)
	if err != nil {
		writeError(w, 503, errors.New("暂时无法验证设备"))
		return
	}
	f := &desktopFlow{identity: d, origin: origin, path: in.Path, expires: now.Add(desktopLifetime),
		state: "opening", ticket: rand.Text(), password: !known, totp: user.TOTPEnabled}
	h.mu.Lock()
	for id, old := range h.flows {
		if !now.Before(old.expires) {
			delete(h.flows, id)
		}
	}
	if h.flows[in.ID] != nil || len(h.flows) >= 512 {
		h.mu.Unlock()
		writeError(w, 429, errors.New("授权请求过多，请稍后重试"))
		return
	}
	ticket := f.ticket
	h.flows[in.ID] = f
	h.mu.Unlock()
	_ = json.NewEncoder(w).Encode(map[string]any{"state": "opening", "ticket": ticket, "ttl": int(desktopLifetime.Seconds())})
}

func (f *desktopFlow) cookieName() string {
	if strings.HasPrefix(f.origin, "https://") {
		return "__Host-sr_desktop"
	}
	return "sr_desktop"
}

// 仅接受客户端本机页面的顶层表单提交，不接受分享一个链接就能替别人的浏览器登录。
// 表单只带一次性交接码，不依赖、也不读取本步骤跨站导航时的会话 Cookie。
func (f *desktopFlow) launch(w http.ResponseWriter, r *http.Request, id string) {
	u, err := url.Parse(r.Header.Get("Origin"))
	mode := r.Header.Get("Sec-Fetch-Mode")
	if err != nil || u.Scheme != "http" || u.Hostname() != "127.0.0.1" || u.Port() == "" || u.User != nil ||
		(mode != "" && mode != "navigate") || f.state != "opening" || f.ticket == "" || f.ticket != r.PostForm.Get("ticket") {
		writeError(w, 403, errors.New("请从灵域客户端重新打开控制台"))
		return
	}
	f.state, f.ticket, f.browserSecret = "ready", "", rand.Text()
	http.SetCookie(w, &http.Cookie{Name: f.cookieName(), Value: f.browserSecret, Path: "/", HttpOnly: true,
		Secure: strings.HasPrefix(f.origin, "https://"), SameSite: http.SameSiteStrictMode, MaxAge: int(desktopLifetime.Seconds())})
	http.Redirect(w, r, "/login?desktop="+id, http.StatusSeeOther)
}

func (h *desktopLogin) browser(w http.ResponseWriter, r *http.Request, f *desktopFlow, in desktopRequest) {
	if in.Action == "cancel" && f.state != "done" {
		f.state = "denied"
	}
	if f.state == "denied" || f.state == "done" {
		desktopReply(w, f.state)
		return
	}
	current, _ := h.tokens.Lookup(auth.SessionTokenFromRequest(r))
	if f.state == "ready" {
		f.previous = current
		if current == f.identity.username {
			f.state = "done"
			_ = json.NewEncoder(w).Encode(map[string]string{"state": "signedIn", "path": f.path})
			return
		}
		if current != "" {
			f.state = "switch"
			// 首次响应只展示两个账号。浏览器必须明确选择切换后才通知客户端。
			in.Action = "status"
		} else {
			f.state = "verify"
		}
	}
	if current != f.previous {
		f.state = "denied"
		writeError(w, 409, errors.New("浏览器账号已变化，请重新打开控制台"))
		return
	}
	if f.state == "switch" {
		if in.Action != "switch" {
			respondJSON(w, http.StatusOK, map[string]any{"state": "switch", "current": current, "username": f.identity.username, "ttl": f.expires.Sub(h.now()).Seconds()})
			return
		}
		f.state = "verify"
	}
	if f.state == "verify" {
		if h.captcha.Enabled(r.Context()) && in.TurnstileToken == "" {
			respondJSON(w, http.StatusOK, map[string]any{"state": "captcha", "siteKey": h.captcha.SiteKey(r.Context()), "ttl": f.expires.Sub(h.now()).Seconds()})
			return
		}
		if !h.captcha.Verify(r.Context(), in.TurnstileToken, GetClientIP(r)) {
			writeBadRequest(w, "人机验证未通过，请重试")
			return
		}
		number, err := rand.Int(rand.Reader, big.NewInt(900000))
		if err != nil {
			writeError(w, 500, errors.New("生成核对码失败"))
			return
		}
		f.browser = ParseDeviceLabelFromUA(r.UserAgent())
		f.challenge = rand.Text()
		f.number = strconv.Itoa(100000 + int(number.Int64()))
		f.state = "pending"
	}
	if f.state != "approved" {
		_ = json.NewEncoder(w).Encode(map[string]string{"state": f.state, "number": f.number, "username": f.identity.username})
		return
	}
	// 以本次浏览器请求签发，复用登录会话上限、通知、审计和 HttpOnly Cookie。
	user, ok := h.revalidate(r.Context(), f)
	if !ok || !h.now().Before(f.expires) {
		f.state = "denied"
		writeError(w, 403, errors.New("设备或账号状态已变化，请重新登录"))
		return
	}
	f.state = "done"
	f.browserSecret = ""
	http.SetCookie(w, &http.Cookie{Name: f.cookieName(), Path: "/", MaxAge: -1, HttpOnly: true, Secure: strings.HasPrefix(f.origin, "https://"), SameSite: http.SameSiteStrictMode})
	if _, ok := createLoginSession(w, r, h.tokens, h.repo, user, false); !ok {
		return
	}
	if f.previous != "" {
		// 仅在明确同意且新会话已签发后，注销本浏览器被替换的会话。
		old := auth.SessionTokenFromRequest(r)
		h.tokens.Revoke(old)
		if err := h.repo.DeleteSession(r.Context(), old); err != nil {
			logger.Warn("切换账号后未能清理原会话", "error", err)
		}
	}
	respondJSON(w, http.StatusOK, map[string]any{"state": "signedIn", "path": f.path, "switched": f.previous != ""})
}
