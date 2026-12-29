package handler

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestGeoIPHandler(t *testing.T) {
	calls := 0
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if r.URL.Query().Get("token") != "SECRET-TOKEN" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		w.Write([]byte(`{"ip":"8.8.8.8","country_code":"us"}`))
	}))
	defer up.Close()
	old := geoIPEndpoint
	geoIPEndpoint = up.URL + "/lite/"
	defer func() { geoIPEndpoint = old; geoIPCache.Clear() }()
	geoIPCache.Clear()

	get := func(ip string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		NewGeoIPHandler().ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/admin/geoip?ip="+ip, nil))
		return w
	}
	t.Setenv("IPINFO_TOKEN", "")
	if w := get("8.8.8.8"); w.Code != http.StatusServiceUnavailable || !strings.Contains(w.Body.String(), "IPINFO_TOKEN") {
		t.Fatalf("not configured: %d %s", w.Code, w.Body)
	}
	t.Setenv("IPINFO_TOKEN", "SECRET-TOKEN")
	for range 2 {
		if w := get("8.8.8.8"); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"US"`) {
			t.Fatalf("lookup: %d %s", w.Code, w.Body)
		}
	}
	if calls != 1 {
		t.Fatalf("calls = %d", calls)
	}
	for _, bad := range []string{"", "127.0.0.1", "10.0.0.1", "example.com", "8.8.8.8/../x"} {
		if w := get(bad); w.Code != http.StatusBadRequest {
			t.Errorf("%q: %d", bad, w.Code)
		}
	}
	// 上游连不上时，错误里不能带出含令牌的网址
	up.Close()
	if w := get("1.1.1.1"); w.Code != http.StatusBadGateway || strings.Contains(w.Body.String(), "SECRET") {
		t.Fatalf("upstream down: %d %s", w.Code, w.Body)
	}
}
