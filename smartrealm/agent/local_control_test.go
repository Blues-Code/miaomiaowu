package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestLocalControlEndpointsNeedPerRunSecret(t *testing.T) {
	path := filepath.Join(t.TempDir(), "data", "local_control.token")
	token := newLocalControlToken(path)
	if len(token) < 32 || readLocalControlToken(path) != token || newLocalControlToken(path) == token {
		t.Fatal("token must be random, readable from the data dir and rotated on every run")
	}
	if st, err := os.Stat(path); err != nil || (runtime.GOOS != "windows" && st.Mode().Perm() != 0o600) {
		t.Fatalf("token file must be 0600: %v %v", st, err)
	}

	var stopped atomic.Int32
	h := newLocalVersionHandler(token, func() { stopped.Add(1) }, &AgentConfig{Server: "https://site.example"}, "", "", nil, nil, nil, nil)
	call := func(path string, mod func(*http.Request)) int {
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:28931"+path, nil)
		mod(req)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec.Code
	}
	for _, p := range []string{"/show", "/shutdown"} {
		for name, mod := range map[string]func(*http.Request){
			"no token":    func(*http.Request) {},
			"wrong token": func(r *http.Request) { r.Header.Set(localControlTokenHeader, "x"+token) },
			"site origin": func(r *http.Request) {
				r.Header.Set(localControlTokenHeader, token)
				r.Header.Set("Origin", "https://site.example")
			},
			"rebound host": func(r *http.Request) {
				r.Header.Set(localControlTokenHeader, token)
				r.Host = "evil.example:28931"
			},
		} {
			if code := call(p, mod); code != http.StatusForbidden {
				t.Errorf("%s %s: HTTP %d, want 403", p, name, code)
			}
		}
	}
	time.Sleep(150 * time.Millisecond)
	if stopped.Load() != 0 {
		t.Fatal("an unauthorized call stopped the agent")
	}
	if code := call("/shutdown", func(r *http.Request) { r.Header.Set(localControlTokenHeader, token) }); code != http.StatusNoContent {
		t.Fatalf("second-instance takeover refused: HTTP %d", code)
	}
	for i := 0; i < 40 && stopped.Load() == 0; i++ {
		time.Sleep(25 * time.Millisecond)
	}
	if stopped.Load() != 1 {
		t.Fatal("authorized shutdown did not run")
	}
	locked := newLocalVersionHandler("", nil, &AgentConfig{}, "", "", nil, nil, nil, nil)
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/show", nil)
	rec := httptest.NewRecorder()
	if locked.ServeHTTP(rec, req); rec.Code != http.StatusForbidden {
		t.Fatal("a missing secret must keep the endpoints locked")
	}
}

func TestLocalVersionEndpointRejectsReboundHost(t *testing.T) {
	h := newLocalVersionHandler("t", nil, &AgentConfig{DeviceID: "abcdefghij"}, "", "", nil, nil, nil, nil)
	for host, want := range map[string]int{"127.0.0.1:28931": 200, "localhost:28931": 200, "[::1]:28931": 200, "evil.example:28931": 403, "127.0.0.1.evil.example": 403} {
		req := httptest.NewRequest(http.MethodGet, "/version", nil)
		req.Host = host
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != want {
			t.Errorf("host %q: HTTP %d, want %d", host, rec.Code, want)
		}
		if want == 403 && strings.Contains(rec.Body.String(), "abcdefgh") {
			t.Errorf("host %q leaked device data", host)
		}
	}
}
