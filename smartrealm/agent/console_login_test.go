package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func consoleTestConfig(t *testing.T, site string) *AgentConfig {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return &AgentConfig{DeviceID: "desktop", PrivateKey: base64.StdEncoding.EncodeToString(priv), Server: site}
}

func TestConsoleLoginOrigins(t *testing.T) {
	official := officialOrigins{cnEntry: "https://entry.example", site: "https://login.example/"}
	for _, tt := range []struct {
		server     string
		local, own bool
		want       string
	}{
		{"https://entry.example/", false, false, "https://login.example"},
		{"https://entry.example", false, true, "https://entry.example"},
		{"https://own.example:8443", false, true, "https://own.example:8443"},
		{"https://own.example", true, false, ""},
		{"http://own.example", false, true, ""},
		{"https://name@own.example", false, true, ""},
		{"https://own.example/login", false, true, ""},
		{"", false, false, ""},
	} {
		cfg := consoleTestConfig(t, tt.server)
		cfg.LocalOnly, cfg.SelfHosted = tt.local, tt.own
		login := newConsoleLogin(t.Context(), cfg, official)
		got := ""
		if login != nil {
			got = login.site
		}
		if got != tt.want {
			t.Errorf("site for %q: %q, want %q", tt.server, got, tt.want)
		}
	}
}

func TestConsoleLoginLegacyAndRedirect(t *testing.T) {
	var calls atomic.Int32
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { calls.Add(1) }))
	defer other.Close()
	for _, status := range []int{403, 404, 405, 307, 503} {
		site := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Location", other.URL)
			w.WriteHeader(status)
		}))
		c := newConsoleLogin(t.Context(), consoleTestConfig(t, site.URL), officialOrigins{site: other.URL})
		c.mount(http.NewServeMux(), "127.0.0.1:1234", nil)
		opened := ""
		err := c.begin("/mesh", func(s string) error { opened = s; return nil })
		site.Close()
		switch status {
		case 403, 404, 405:
			if err != nil || opened != site.URL+"/mesh" {
				t.Fatalf("%d: did not retain ordinary Web access", status)
			}
		default:
			if err == nil || opened != "" {
				t.Fatalf("%d: unexpected handoff", status)
			}
		}
	}
	if calls.Load() != 0 {
		t.Fatal("redirect or alternate server received an authentication request")
	}
}

func TestConsoleLoginLocalHandoff(t *testing.T) {
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	cfg := consoleTestConfig(t, "")
	priv, _ := cfg.privKey()
	pub := priv.Public().(ed25519.PublicKey)
	const ticket = "only-the-local-form"
	const challenge = "only-the-signed-approval"
	approved := make(chan struct{}, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var q struct {
			Device, ID, Action, Challenge, Path, Signature, Password, Code string
			Time                                                           int64
		}
		if json.NewDecoder(r.Body).Decode(&q) != nil || r.URL.Path != "/api/login/desktop" || r.Header.Get("MM-Authorization") != "" || r.Header.Get("Cookie") != "" {
			t.Error("unexpected desktop request")
			w.WriteHeader(400)
			return
		}
		sig, _ := base64.StdEncoding.DecodeString(q.Signature)
		plain := fmt.Sprintf("sr-console-v1\nhttp://%s\ndesktop\n%s\n%s\n%d\n%s\n%s", r.Host, q.Action, q.ID, q.Time, q.Path, q.Challenge)
		if !ed25519.Verify(pub, []byte(plain), sig) {
			t.Error("bad signature")
			w.WriteHeader(403)
			return
		}
		switch q.Action {
		case "start":
			if q.Path != "/subscription" {
				t.Error("lost destination")
			}
			json.NewEncoder(w).Encode(map[string]any{"state": "opening", "ticket": ticket, "ttl": 120})
		case "watch":
			json.NewEncoder(w).Encode(map[string]any{"state": "pending", "challenge": challenge, "username": "alice", "number": "123456", "browser": "macOS · Chrome", "needsCode": true})
		case "approve":
			if q.Challenge != challenge || q.Code != "654321" {
				t.Error("missing challenge or code")
			}
			approved <- struct{}{}
			io.WriteString(w, `{"state":"approved"}`)
		default:
			t.Errorf("unexpected %q", q.Action)
			w.WriteHeader(400)
		}
	}))
	defer server.Close()
	cfg.Server = server.URL
	c := newConsoleLogin(ctx, cfg, officialOrigins{})
	shown := make(chan struct{})
	c.show = func() { close(shown) }
	mux := http.NewServeMux()
	panel := httptest.NewUnstartedServer(mux)
	c.mount(mux, panel.Listener.Addr().String(), func(r *http.Request) bool { return r.URL.Query().Get("t") == "local-only" })
	panel.Start()
	defer panel.Close()
	var opened string
	if err := c.begin("/subscription", func(s string) error { opened = s; return nil }); err != nil {
		t.Fatal(err)
	}
	u, _ := url.Parse(opened)
	if !strings.HasPrefix(opened, panel.URL+"/console/") || u.RawQuery != "" || strings.Contains(opened, ticket) {
		t.Fatal("unsafe browser launch")
	}
	load := func(site string) (int, string) {
		req, _ := http.NewRequest("GET", opened, nil)
		req.Header.Set("Sec-Fetch-Site", site)
		res, err := panel.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		b, _ := io.ReadAll(res.Body)
		return res.StatusCode, string(b)
	}
	if n, _ := load("cross-site"); n != 410 {
		t.Fatal("cross-site launch accepted")
	}
	if n, b := load("none"); n != 200 || !strings.Contains(b, ticket) || !strings.Contains(b, server.URL+"/api/login/desktop") || strings.Contains(b, "local-only") || strings.Contains(b, cfg.PrivateKey) {
		t.Fatal("unexpected browser form")
	}
	if n, _ := load("none"); n != 410 {
		t.Fatal("replayed launch")
	}
	select {
	case <-shown:
	case <-time.After(5 * time.Second):
		t.Fatal("main window not raised")
	}
	p := c.prompt()
	if p == nil || p.Number != "123456" || p.Username != "alice" || !p.NeedsCode || p.Site != server.URL {
		t.Fatal("prompt mismatch")
	}
	data, _ := json.Marshal(p)
	if strings.Contains(string(data), challenge) || strings.Contains(string(data), ticket) {
		t.Fatal("panel received a secret")
	}
	post := func(id, token, origin string) int {
		body, _ := json.Marshal(consoleDecision{ID: id, Action: "approve", Code: "654321"})
		req, _ := http.NewRequest("POST", panel.URL+"/api/console-login?t="+token, strings.NewReader(string(body)))
		req.Header.Set("Origin", origin)
		res, err := panel.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		return res.StatusCode
	}
	if post(p.ID, "", "") != 403 || post(p.ID, "local-only", "https://wrong.example") != 403 || post("old", "local-only", panel.URL) != 400 {
		t.Fatal("accepted stale or unauthorized approval")
	}
	if post(p.ID, "local-only", panel.URL) != 200 || len(approved) != 1 || c.prompt() != nil {
		t.Fatal("confirmation not delivered")
	}
	if post(p.ID, "local-only", panel.URL) == 200 {
		t.Fatal("duplicate confirmation")
	}
}
