package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestHardeningLimitsBodiesAndSetsHeaders(t *testing.T) {
	srv := httptest.NewServer(withHardening(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, err := io.Copy(io.Discard, r.Body); err != nil {
			w.WriteHeader(http.StatusRequestEntityTooLarge)
		}
	})))
	defer srv.Close()
	for _, tc := range []struct {
		path string
		size int
		want int
	}{
		{"/api/login", 1 << 10, 200},
		{"/api/login", loginBodyLimit + 1, 413},
		{"/api/login/2fa", loginBodyLimit + 1, 413},
		{"/api/admin/rules", loginBodyLimit + 1, 200},
		{"/api/admin/rules", defaultBodyLimit + 1, 413},
		{"/api/admin/backup/restore", defaultBodyLimit + 1, 200},
	} {
		resp, err := http.Post(srv.URL+tc.path, "application/json", strings.NewReader(strings.Repeat("a", tc.size)))
		if err != nil {
			t.Fatalf("%s: %v", tc.path, err)
		}
		resp.Body.Close()
		if resp.StatusCode != tc.want {
			t.Errorf("%s with %d bytes = %d, want %d", tc.path, tc.size, resp.StatusCode, tc.want)
		}
		if resp.Header.Get("X-Content-Type-Options") != "nosniff" || resp.Header.Get("X-Frame-Options") != "DENY" {
			t.Errorf("%s: missing security headers", tc.path)
		}
	}
}

func TestCORSDefaultsToSameOrigin(t *testing.T) {
	ok := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {})
	for _, tc := range []struct{ config, origin, want string }{
		{"", "https://evil.example", ""},
		{"https://a.example", "https://a.example", "https://a.example"},
		{"https://a.example", "https://evil.example", ""},
		{"*", "https://any.example", "*"},
	} {
		r := httptest.NewRequest(http.MethodGet, "/", nil)
		r.Header.Set("Origin", tc.origin)
		w := httptest.NewRecorder()
		withCORS(ok, parseAllowedOrigins(tc.config)).ServeHTTP(w, r)
		if got := w.Header().Get("Access-Control-Allow-Origin"); got != tc.want {
			t.Errorf("ALLOWED_ORIGINS=%q origin=%q: got %q, want %q", tc.config, tc.origin, got, tc.want)
		}
	}
}
