package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestAuditLocalVersionServerCORSRejectsSpoofedLocalhost(t *testing.T) {
	var upgrades int
	h := newLocalVersionHandler("tok", nil, &AgentConfig{Server: "https://site.example/"}, "m", "u", nil, nil, nil, func(string) { upgrades++ })
	post := func(origin string) int {
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:28931/upgrade", strings.NewReader(`{"target":"v99.0.0"}`))
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec.Code
	}
	// Loopback origins are blocked too: any local dev server or forwarded mesh port is such an origin.
	for _, o := range []string{
		"", "null", "http://localhost:3000", "http://127.0.0.1:28931", "https://localhost", "http://[::1]:8080",
		"http://localhost.evil.com", "http://127.0.0.1.attacker.io:28931", "https://site.example.evil.com", "http://site.example",
	} {
		if code := post(o); code != http.StatusForbidden {
			t.Fatalf("origin %q got HTTP %d, want 403", o, code)
		}
	}
	if code := post("https://site.example"); code != http.StatusAccepted || upgrades != 1 {
		t.Fatalf("the SmartRealm site itself must keep working: HTTP %d, upgrades=%d", code, upgrades)
	}
}

func TestAuditMeshCGNATStrictPrefix(t *testing.T) {
	yes := []string{"100.64.0.1", "100.100.100.100", "100.127.255.254"}
	for _, ip := range yes {
		if !isMeshCGNATAddr(ip) {
			t.Fatalf("expected %q to be inside 100.64.0.0/10", ip)
		}
	}
	no := []string{"100.63.255.255", "100.128.0.1", "100.1.2.3", "192.168.1.1", "", "not-an-ip"}
	for _, ip := range no {
		if isMeshCGNATAddr(ip) {
			t.Fatalf("expected %q to be OUTSIDE 100.64.0.0/10", ip)
		}
	}
}

func TestAuditWindowsProxyOverrideFullCGNATAndNoCmcm(t *testing.T) {
	ov := defaultWindowsProxyOverride(nil)
	if strings.Contains(strings.ToLower(ov), "cmcm.com") {
		t.Fatalf("unexpected legacy cmcm.com entry in ProxyOverride: %s", ov)
	}
	for _, want := range []string{"100.64.*", "100.96.*", "100.127.*", "<local>"} {
		if !strings.Contains(ov, want) {
			t.Fatalf("missing %q in ProxyOverride", want)
		}
	}
	if strings.Contains(ov, "100.63.*") || strings.Contains(ov, "100.128.*") {
		t.Fatalf("out-of-range CGNAT entry in ProxyOverride")
	}
}

func TestAuditRelWithinRootCaseHandling(t *testing.T) {
	root := filepath.Join(string(filepath.Separator), "Users", "wei")
	if _, ok := relWithinRoot(root, filepath.Join(string(filepath.Separator), "Users", "wei2", "secret.txt")); ok {
		t.Fatalf("prefix sibling escape must be rejected")
	}
	if _, ok := relWithinRoot(root, filepath.Join(root, "..", "other")); ok {
		t.Fatalf("dot-dot traversal must be rejected")
	}
	if runtime.GOOS == "darwin" || runtime.GOOS == "windows" {
		rel, ok := relWithinRoot(root, filepath.Join(string(filepath.Separator), "Users", "Wei", "Desktop", "a.txt"))
		if !ok || rel != filepath.Join("Desktop", "a.txt") {
			t.Fatalf("expected case-insensitive root match on %s, got rel=%q ok=%v", runtime.GOOS, rel, ok)
		}
	}
}

func TestAuditFileDownloadHEADAndXFilenameUpload(t *testing.T) {
	tmpHome := t.TempDir()
	t.Setenv("HOME", tmpHome)
	if err := os.MkdirAll(filepath.Join(tmpHome, "Desktop"), 0o755); err != nil {
		t.Fatal(err)
	}

	drv := &mockRTCRemoteDriver{}
	h := newNativeRemoteHost()
	h.driver = drv
	if _, err := h.Start(0); err != nil {
		t.Fatalf("host start ephemeral: %v", err)
	}
	defer h.Stop()
	baseURL := "http://" + h.Addr()

	ticket := h.IssueRedeemTicket()
	jar, _ := cookiejar.New(nil)
	cli := &http.Client{Jar: jar, Timeout: 5 * time.Second}
	resp, err := cli.Get(baseURL + "/t/" + ticket)
	if err != nil {
		t.Fatalf("redeem: %v", err)
	}
	resp.Body.Close()

	// Upload multipart file with percent-encoded Chinese X-Filename
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	part, err := mw.CreateFormFile("file", "")
	if err != nil {
		t.Fatal(err)
	}
	payload := []byte("hello smartrealm v2.5.1 audit")
	_, _ = part.Write(payload)
	mw.Close()

	req, err := http.NewRequest(http.MethodPost, baseURL+"/api/files/upload?dir=desktop", &body)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set("X-Filename", url.PathEscape("测试文件.txt"))
	upResp, err := cli.Do(req)
	if err != nil {
		t.Fatalf("upload: %v", err)
	}
	var upOut struct {
		OK   bool   `json:"ok"`
		Name string `json:"name"`
		Path string `json:"path"`
	}
	_ = json.NewDecoder(upResp.Body).Decode(&upOut)
	upResp.Body.Close()
	if upResp.StatusCode != http.StatusOK || !upOut.OK || upOut.Name != "测试文件.txt" {
		t.Fatalf("unexpected upload response: status=%d out=%+v", upResp.StatusCode, upOut)
	}

	// HEAD pre-flight must return 200 OK with Content-Length and empty body
	headReq, _ := http.NewRequest(http.MethodHead, baseURL+"/api/files/download?path="+url.QueryEscape(upOut.Path), nil)
	headResp, err := cli.Do(headReq)
	if err != nil {
		t.Fatalf("HEAD download: %v", err)
	}
	headBody, _ := io.ReadAll(headResp.Body)
	headResp.Body.Close()
	if headResp.StatusCode != http.StatusOK || len(headBody) != 0 || headResp.ContentLength != int64(len(payload)) {
		t.Fatalf("HEAD mismatch: status=%d len=%d cl=%d", headResp.StatusCode, len(headBody), headResp.ContentLength)
	}

	// GET returns exact file bytes
	getResp, err := cli.Get(baseURL + "/api/files/download?path=" + url.QueryEscape(upOut.Path))
	if err != nil {
		t.Fatalf("GET download: %v", err)
	}
	gotBytes, _ := io.ReadAll(getResp.Body)
	getResp.Body.Close()
	if getResp.StatusCode != http.StatusOK || !bytes.Equal(gotBytes, payload) {
		t.Fatalf("GET payload mismatch: status=%d got=%q", getResp.StatusCode, string(gotBytes))
	}

	// HEAD on missing file inside resolved desktop root returns 404 (not 403)
	missReq, _ := http.NewRequest(http.MethodHead, baseURL+"/api/files/download?path="+url.QueryEscape(filepath.Join(filepath.Dir(upOut.Path), "nope.bin")), nil)
	missResp, err := cli.Do(missReq)
	if err != nil {
		t.Fatalf("HEAD missing: %v", err)
	}
	missResp.Body.Close()
	if missResp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for missing file HEAD, got %d", missResp.StatusCode)
	}
}

func TestAuditDisconnectAllSessionsSends4001AndBroadcastICEServers(t *testing.T) {
	drv := &mockRTCRemoteDriver{}
	h := newNativeRemoteHost()
	h.driver = drv
	iceToggle := false
	h.SetICEServerProvider(func() []pubSignalICEServer {
		if !iceToggle {
			return []pubSignalICEServer{{URLs: []string{"stun:stun1.example.test:3478"}}}
		}
		return []pubSignalICEServer{{URLs: []string{"turn:turn2.example.test:3478"}, Username: "u2", Credential: "c2"}}
	})

	if _, err := h.Start(0); err != nil {
		t.Fatalf("start ephemeral: %v", err)
	}
	defer h.Stop()
	baseURL := "http://" + h.Addr()

	ticket := h.IssueRedeemTicket()
	jar, _ := cookiejar.New(nil)
	cli := &http.Client{Jar: jar, Timeout: 5 * time.Second}
	resp, err := cli.Get(baseURL + "/t/" + ticket)
	if err != nil {
		t.Fatalf("redeem: %v", err)
	}
	resp.Body.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	wsConn, _, err := websocket.Dial(ctx, "ws://"+h.Addr()+"/api/ws", &websocket.DialOptions{HTTPClient: cli})
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "")

	// Read initial hello
	if _, _, err := wsConn.Read(ctx); err != nil {
		t.Fatalf("read hello: %v", err)
	}

	// Simulate TURN credential rotation and live broadcast
	iceToggle = true
	h.BroadcastICEServers([]pubSignalICEServer{{URLs: []string{"turn:turn2.example.test:3478"}, Username: "u2", Credential: "c2"}})

	gotICE := false
	for i := 0; i < 6; i++ {
		mt, raw, rerr := wsConn.Read(ctx)
		if rerr != nil {
			t.Fatalf("read ice_config: %v", rerr)
		}
		if mt != websocket.MessageText {
			continue
		}
		var m map[string]any
		if json.Unmarshal(raw, &m) == nil && m["type"] == "ice_config" {
			gotICE = strings.Contains(string(raw), "turn2.example.test")
			break
		}
	}
	if !gotICE {
		t.Fatalf("did not receive rotated ice_config message over WebSocket")
	}

	// Mute host first via /sr-host-op so disconnect must automatically restore host speakers
	muteReq, _ := http.NewRequest(http.MethodPost, baseURL+"/sr-host-op", strings.NewReader(`{"op":"mute"}`))
	muteReq.Header.Set("Content-Type", "application/json")
	muteReq.Header.Set("Origin", baseURL)
	muteResp, err := cli.Do(muteReq)
	if err != nil {
		t.Fatalf("host mute: %v", err)
	}
	muteResp.Body.Close()
	if muteResp.StatusCode != http.StatusOK || !drv.mutedState.Load() {
		t.Fatalf("expected host mute 200 & muted=true, got status=%d muted=%v", muteResp.StatusCode, drv.mutedState.Load())
	}

	// Kick all sessions -> viewer must observe WS close status 4001 and host must release inputs + restore mute
	h.DisconnectAllSessions()
	var closeErr error
	for i := 0; i < 6; i++ {
		_, _, closeErr = wsConn.Read(ctx)
		if closeErr != nil {
			break
		}
	}
	if code := websocket.CloseStatus(closeErr); code != 4001 {
		t.Fatalf("expected WS close status 4001 on host kick, got %d (err=%v)", code, closeErr)
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && (drv.releaseCount.Load() == 0 || drv.restoreMuteCount.Load() == 0) {
		time.Sleep(15 * time.Millisecond)
	}
	if drv.releaseCount.Load() == 0 {
		t.Fatalf("expected ReleaseAllInputs() on session disconnect")
	}
	if drv.restoreMuteCount.Load() == 0 {
		t.Fatalf("expected RestoreHostMute() on session disconnect")
	}
}

func TestAuditReverseProxyPreservesXRealIPWithoutYamuxClobber(t *testing.T) {
	drv := &mockRTCRemoteDriver{}
	h := newNativeRemoteHost()
	h.driver = drv
	if _, err := h.Start(0); err != nil {
		t.Fatalf("start ephemeral: %v", err)
	}
	defer h.Stop()

	targetURL, _ := url.Parse("http://" + h.Addr())
	rp := httputil.NewSingleHostReverseProxy(targetURL)
	origDir := rp.Director
	rp.Director = func(r *http.Request) {
		origDir(r)
		// Mirrors remote_public.go: prevent httputil from appending bogus "yamux" RemoteAddr into X-Forwarded-For
		r.Header["X-Forwarded-For"] = nil
		r.Header.Set("X-Real-IP", "203.0.113.55")
	}
	proxySrv := httptest.NewServer(rp)
	defer proxySrv.Close()

	ticket := h.IssueRedeemTicket()
	jar, _ := cookiejar.New(nil)
	cli := &http.Client{Jar: jar, Timeout: 5 * time.Second}
	resp, err := cli.Get(proxySrv.URL + "/t/" + ticket)
	if err != nil {
		t.Fatalf("redeem via proxy: %v", err)
	}
	resp.Body.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	wsURL := "ws" + strings.TrimPrefix(proxySrv.URL, "http") + "/api/ws"
	wsConn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{HTTPClient: cli})
	if err != nil {
		t.Fatalf("ws dial via proxy: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "")
	_, _, _ = wsConn.Read(ctx) // hello

	_, peers := h.ActiveSessions()
	if len(peers) != 1 || peers[0] != "203.0.113.55" {
		t.Fatalf("expected peer IP 203.0.113.55 (no yamux clobber), got %v", peers)
	}
}

func TestAuditExitProbeMultipleEndpointsIdempotent(t *testing.T) {
	rawSR := strings.Join([]string{
		"proxies:",
		"  - name: p1",
		"proxy-groups:",
		"  - name: SmartRealm",
		"    type: url-test",
		"    proxies:",
		"      - p1",
		"rules:",
		"  - MATCH,SmartRealm",
	}, "\n")
	out := buildManagedMihomoYAML(rawSR, "127.0.0.1:28932", "sec", 28933, false, false, false)
	for _, host := range []string{"api.ipify.org", "ipv4.icanhazip.com", "ifconfig.me"} {
		rule := "  - DOMAIN," + host + ",SR-EXIT-PROBE\n"
		if !strings.Contains(out, rule) {
			t.Fatalf("missing exit probe exemption %q in:\n%s", rule, out)
		}
	}
	out2 := buildManagedMihomoYAML(out, "127.0.0.1:28932", "sec", 28933, false, false, false)
	for _, host := range []string{"api.ipify.org", "ipv4.icanhazip.com", "ifconfig.me"} {
		if strings.Count(out2, "DOMAIN,"+host+",SR-EXIT-PROBE") != 1 {
			t.Fatalf("duplicate exit probe rule for %s after idempotent rewrite", host)
		}
	}
}
