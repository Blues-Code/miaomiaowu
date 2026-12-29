package auth

import (
	"net/http"
	"net/url"
	"strings"
	"time"
)

// 登录令牌放在 HttpOnly Cookie 里：页面脚本读不到，被注入的脚本也就带不走它。
// Cookie 会随任何请求自动带上，所以只在请求出自面板自己的页面时才认（SameOrigin）；
// SameSite=Strict 挡不住同一主域名下的其他站点。
//
// https 下用 __Host- 前缀，浏览器保证它只能由本站设置，其他子域名塞不进来。
// 名字和判断规则与 smartrealm/ops/server/smartrealm-overview.py 的 panel_token 一致。
const (
	sessionCookie       = "mmw_session"
	secureSessionCookie = "__Host-" + sessionCookie
)

// SameOrigin 判断请求是否出自面板自己的页面，或由用户直接打开。
func SameOrigin(r *http.Request) bool {
	switch r.Header.Get("Sec-Fetch-Site") {
	case "same-origin", "none":
		return true
	case "": // http 页面和旧浏览器不发这个头
	default:
		return false
	}
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" {
		return false
	}
	// 网页无法伪造 X-Forwarded-Host：跨域请求带自定义头要先通过预检
	return strings.EqualFold(u.Host, r.Host) || strings.EqualFold(u.Host, r.Header.Get("X-Forwarded-Host"))
}

// SessionTokenFromRequest 取出登录令牌：先看请求头（脚本等非浏览器客户端），再看 Cookie。
func SessionTokenFromRequest(r *http.Request) string {
	if r == nil {
		return ""
	}
	if token := strings.TrimSpace(r.Header.Get(AuthHeader)); token != "" {
		return token
	}
	if !SameOrigin(r) {
		return ""
	}
	for _, name := range []string{secureSessionCookie, sessionCookie} {
		if c, err := r.Cookie(name); err == nil && c.Value != "" {
			return c.Value
		}
	}
	return ""
}

func overHTTPS(r *http.Request) bool {
	return r.TLS != nil || strings.HasPrefix(r.Header.Get("Origin"), "https://") ||
		strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https")
}

func setSessionCookie(w http.ResponseWriter, name, token string, maxAge int) {
	http.SetCookie(w, &http.Cookie{
		Name: name, Value: token, Path: "/", MaxAge: maxAge,
		HttpOnly: true, Secure: name == secureSessionCookie, SameSite: http.SameSiteStrictMode,
	})
}

// SetSessionCookie 把登录令牌交给浏览器保存到 expiry。
func SetSessionCookie(w http.ResponseWriter, r *http.Request, token string, expiry time.Time) {
	name := sessionCookie
	if overHTTPS(r) {
		name = secureSessionCookie
	}
	setSessionCookie(w, name, token, max(1, int(time.Until(expiry).Seconds())))
}

func ClearSessionCookie(w http.ResponseWriter) {
	setSessionCookie(w, secureSessionCookie, "", -1)
	setSessionCookie(w, sessionCookie, "", -1)
}
