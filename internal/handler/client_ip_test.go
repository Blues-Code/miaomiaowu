package handler

import (
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
)

func TestGetClientIP(t *testing.T) {
	for _, tc := range []struct {
		name, remote string
		headers      map[string]string
		want         string
	}{
		{"公网直连不采信任何转发头", "203.0.113.5:1", map[string]string{"X-Forwarded-For": "1.1.1.1", "X-Real-IP": "1.1.1.1", "CF-Connecting-IP": "1.1.1.1"}, "203.0.113.5"},
		{"伪造成内网地址绕过限流", "203.0.113.5:1", map[string]string{"X-Forwarded-For": "127.0.0.1"}, "203.0.113.5"},
		{"本机反代", "127.0.0.1:1", map[string]string{"X-Forwarded-For": "198.51.100.7"}, "198.51.100.7"},
		{"只有 X-Real-IP", "172.18.0.1:1", map[string]string{"X-Real-IP": "198.51.100.7"}, "198.51.100.7"},
		{"反代追加时左侧是客户端自填的", "127.0.0.1:1", map[string]string{"X-Forwarded-For": "8.8.8.8, 198.51.100.7"}, "198.51.100.7"},
		{"多层内网反代", "127.0.0.1:1", map[string]string{"X-Forwarded-For": "8.8.8.8, 198.51.100.7, 10.0.0.3"}, "198.51.100.7"},
		{"不经 Cloudflare 时忽略它的头", "127.0.0.1:1", map[string]string{"X-Forwarded-For": "198.51.100.7", "CF-Connecting-IP": "1.1.1.1"}, "198.51.100.7"},
		{"Cloudflare 直接回源", "172.68.1.2:1", map[string]string{"CF-Connecting-IP": "2001:db8::9"}, "2001:db8::9"},
		{"Cloudflare 经本机反代", "127.0.0.1:1", map[string]string{"X-Forwarded-For": "172.68.1.2", "CF-Connecting-IP": "198.51.100.7"}, "198.51.100.7"},
		{"额外可信反代", "192.0.2.10:1", map[string]string{"X-Forwarded-For": "198.51.100.7"}, "198.51.100.7"},
		{"头无效时用连接地址", "127.0.0.1:1", map[string]string{"X-Forwarded-For": "not-an-ip"}, "127.0.0.1"},
		{"IPv6 直连", "[2001:db8::1]:1", nil, "2001:db8::1"},
	} {
		r := httptest.NewRequest("GET", "/", nil)
		r.RemoteAddr = tc.remote
		for k, v := range tc.headers {
			r.Header.Set(k, v)
		}
		if got := clientIPFrom(r, mustPrefixes("192.0.2.0/24")).String(); got != tc.want {
			t.Errorf("%s: got %s, want %s", tc.name, got, tc.want)
		}
	}
}

func TestLimitKey(t *testing.T) {
	for in, want := range map[string]string{
		"198.51.100.7":        "198.51.100.7",
		"2001:db8:1:2:3::4":   "2001:db8:1:2::/64",
		"2001:db8:1:2:ffff::": "2001:db8:1:2::/64",
		"::1":                 "::1",
		"":                    "",
	} {
		if got := limitKey(in); got != want {
			t.Errorf("limitKey(%q) = %q, want %q", in, got, want)
		}
	}
}

// 同时发出的登录请求也只能得到配置的次数；换 IPv6 地址不能重新计数。
func TestLoginAttemptsAreCountedUpFront(t *testing.T) {
	old := globalLoginRateLimiter
	t.Cleanup(func() { globalLoginRateLimiter = old })
	l := NewLoginRateLimiterWithConfig(5, 60, 60)
	var allowed atomic.Int32
	var wg sync.WaitGroup
	for range 200 {
		wg.Go(func() {
			if l.Attempt("198.51.100.7", "admin") == nil {
				allowed.Add(1)
			}
		})
	}
	wg.Wait()
	if n := allowed.Load(); n != 5 {
		t.Fatalf("allowed %d concurrent attempts, want 5", n)
	}

	l = NewLoginRateLimiterWithConfig(2, 60, 60)
	for i, ip := range []string{"2001:db8::1", "2001:db8::2", "2001:db8::3"} {
		if err := l.Attempt(ip, ""); (err == nil) != (i < 2) {
			t.Fatalf("attempt %d from %s: %v", i+1, ip, err)
		}
	}
	l.RecordSuccess("2001:db8::9", "")
	if err := l.Attempt("2001:db8::3", ""); err != nil {
		t.Fatalf("success should reset the counter: %v", err)
	}
}

func TestBruteForceBansIPv6Network(t *testing.T) {
	old := globalBruteForceProtector
	t.Cleanup(func() { globalBruteForceProtector = old })
	p := NewBruteForceProtectorWithConfig(true, 2, 60, 60)
	p.RecordFailure("2001:db8::1", "/x")
	p.RecordFailure("2001:db8::2", "/x")
	if !p.IsBlocked("2001:db8::3", "/x") || p.IsBlocked("2001:db8:0:1::3", "/x") {
		t.Fatal("the whole /64, and only it, should be blocked")
	}
	p.UnbanIP("2001:db8::/64", "admin")
	if p.IsBlocked("2001:db8::3", "/x") {
		t.Fatal("unban by network failed")
	}
	p.BanIP("2001:db8::7", true, "admin")
	if !p.IsBlocked("2001:db8::7", "/x") || p.IsBlocked("2001:db8::8", "/x") {
		t.Fatal("a manual ban applies to that address only")
	}
}
