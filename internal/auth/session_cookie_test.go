package auth

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestSessionTokenFromRequest(t *testing.T) {
	cases := []struct {
		name    string
		headers map[string]string
		want    string
	}{
		{"请求头优先，不看来源", map[string]string{AuthHeader: "hdr", "Sec-Fetch-Site": "cross-site", "Cookie": "mmw_session=c"}, "hdr"},
		{"本站页面", map[string]string{"Sec-Fetch-Site": "same-origin", "Cookie": "mmw_session=c"}, "c"},
		{"直接打开", map[string]string{"Sec-Fetch-Site": "none", "Cookie": "mmw_session=c"}, "c"},
		{"__Host- 优先", map[string]string{"Cookie": "mmw_session=planted; __Host-mmw_session=c"}, "c"},
		{"同主域名的其他站点", map[string]string{"Sec-Fetch-Site": "same-site", "Cookie": "mmw_session=c"}, ""},
		{"外部站点", map[string]string{"Sec-Fetch-Site": "cross-site", "Cookie": "mmw_session=c"}, ""},
		{"旧浏览器同源", map[string]string{"Origin": "http://panel.example", "Cookie": "mmw_session=c"}, "c"},
		{"反代改写 Host", map[string]string{"Origin": "http://real.example", "X-Forwarded-Host": "real.example", "Cookie": "mmw_session=c"}, "c"},
		{"旧浏览器跨域", map[string]string{"Origin": "http://evil.example", "Cookie": "mmw_session=c"}, ""},
		{"沙箱页面", map[string]string{"Origin": "null", "Cookie": "mmw_session=c"}, ""},
	}
	for _, c := range cases {
		r := httptest.NewRequest(http.MethodPost, "http://panel.example/api/x?token=query", nil)
		for k, v := range c.headers {
			r.Header.Set(k, v)
		}
		if got := SessionTokenFromRequest(r); got != c.want {
			t.Errorf("%s: got %q, want %q", c.name, got, c.want)
		}
	}
}

func TestSetSessionCookie(t *testing.T) {
	for origin, name := range map[string]string{"https://panel.example": secureSessionCookie, "http://panel.example": sessionCookie} {
		r := httptest.NewRequest(http.MethodPost, "http://panel.example/api/login", nil)
		r.Header.Set("Origin", origin)
		w := httptest.NewRecorder()
		SetSessionCookie(w, r, "tok", time.Now().Add(time.Hour))
		c := w.Result().Cookies()[0]
		if c.Name != name || !c.HttpOnly || c.Secure != (name == secureSessionCookie) || c.SameSite != http.SameSiteStrictMode || c.Path != "/" || c.Domain != "" || c.MaxAge < 3500 {
			t.Errorf("%s: %+v", origin, c)
		}
	}
}
