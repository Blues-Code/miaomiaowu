package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/pion/webrtc/v4"
)

type guardedDriver struct {
	mockRTCRemoteDriver
	keys, wheel, text int
}

func (d *guardedDriver) InjectWheel(string, nativeWheelEvent) { d.wheel++ }
func (d *guardedDriver) InjectKey(nativeKeyEvent)             { d.keys++ }
func (d *guardedDriver) InjectText(string)                    { d.text++ }

func guardedHost(t *testing.T) (*nativeRemoteHost, *guardedDriver) {
	t.Helper()
	h := newNativeRemoteHost()
	d := &guardedDriver{}
	h.driver = d
	h.guard = &remoteGuard{path: filepath.Join(t.TempDir(), "security.json")}
	h.guard.data.Mode = "off"
	h.guard.proofs = map[string]remoteProof{}
	h.guard.notify = func(string, string) {}
	h.guard.lease = func(remoteProof) bool { return true }
	h.running = true
	t.Cleanup(h.Stop)
	return h, d
}

// 这组测试从审批后的不可变会话快照开始，不调用系统通知或真实桌面驱动。
func grantedViewer(h *nativeRemoteHost, id string, p remotePerms) *nativeViewerSession {
	s := &nativeViewerSession{id: id, ctx: context.Background(), viewerToken: h.issueViewerToken(), grant: remoteGrant{Perms: p, Epoch: h.guard.epoch.Load()}}
	h.mu.Lock()
	h.guard.active++
	h.sessions[id] = s
	h.viewerTokens[s.viewerToken].live++
	h.mu.Unlock()
	return s
}

type deniedRelay struct{ closed bool }

func (*deniedRelay) Read(context.Context) (websocket.MessageType, []byte, error) {
	panic("unexpected read")
}
func (*deniedRelay) Write(context.Context, websocket.MessageType, []byte) error {
	panic("unexpected frame")
}
func (*deniedRelay) SetReadLimit(int64)                         {}
func (c *deniedRelay) Close(websocket.StatusCode, string) error { c.closed = true; return nil }

func TestNativeGuardBeforeCapture(t *testing.T) {
	h, d := guardedHost(t)
	if _, err := h.AddExternalWebSession(t.Context(), "direct", func(any) { t.Fatal("unexpected signal") }, nil); err == nil {
		t.Fatal("direct WebRTC bypassed guard")
	}
	relay := &deniedRelay{}
	h.ServeAuthenticatedRelayWS(t.Context(), relay, "relay")
	tok := h.issueViewerToken()
	if h.attachSession(&nativeViewerSession{ctx: t.Context(), viewerToken: tok}) || h.viewerTokens[tok].live != 0 {
		t.Fatal("WS cookie bypassed guard")
	}
	if !relay.closed || len(h.sessions) != 0 || d.active || d.audioActive || h.clipStopCh != nil {
		t.Fatal("denied viewer started capture")
	}
}

func TestNativeGuardControlAndMedia(t *testing.T) {
	h, d := guardedHost(t)
	s := grantedViewer(h, "view", remotePerms{})
	if err := h.ensureCaptureStarted(h.capCfg); err != nil {
		t.Fatal(err)
	}
	if !d.active || d.audioActive || h.clipStopCh != nil {
		t.Fatal("view should start video only")
	}
	hello := h.buildHelloPayload(s)
	if hello["audio"] != false || hello["fileTransfer"] != false {
		t.Fatalf("wrong advertised permissions %v", hello)
	}
	var replies int
	send := func(s *nativeViewerSession, raw string) {
		h.handleControlMessage(t.Context(), s, []byte(raw), func(any) { replies++ })
	}
	for _, raw := range []string{
		`{"type":"mouse","ev":"down"}`, `{"type":"key","ev":"down","code":"KeyA"}`, `{"type":"wheel"}`, `{"type":"text","text":"typed"}`,
		`{"type":"clipboard"}`, `{"type":"clipboard","text":"secret"}`, `{"type":"host_op","op":"mute"}`, `{"type":"host_op","op":"lock"}`,
		`{"type":"config","autoLockOnDisconnect":true,"displayId":"other"}`,
	} {
		send(s, raw)
	}
	if d.mouseEvents.Load() != 0 || d.keys+d.text+d.wheel != 0 || replies != 0 || d.lockedCount.Load() != 0 || d.mutedState.Load() || d.clipText != "" || h.activeDispID != hello["activeDisplayId"] || s.autoLockOnDisconnect.Load() {
		t.Fatal("read-only action reached driver or replied")
	}
	a := grantedViewer(h, "allowed", remotePerms{Input: true, Audio: true, Clipboard: true})
	if err := h.ensureCaptureStarted(h.capCfg); err != nil {
		t.Fatal(err)
	}
	if !d.audioActive || h.clipStopCh == nil {
		t.Fatal("later approved viewer did not start media")
	}
	send(a, `{"type":"text","text":"approved"}`)
	send(a, `{"type":"clipboard"}`)
	send(a, `{"type":"host_op","op":"lock"}`)
	if replies != 1 || d.text != 1 || d.lockedCount.Load() != 0 {
		t.Fatal("independent permissions not enforced")
	}
	h.guard.epoch.Add(1)
	send(a, `{"type":"text","text":"stale"}`)
	send(a, `{"type":"clipboard"}`)
	if replies != 1 || d.text != 1 {
		t.Fatal("revoked viewer retained access")
	}
	h.removeSession(a.id)
	if d.audioActive || h.clipStopCh != nil {
		t.Fatal("media continued without an approved viewer")
	}
}

func TestNativeGuardHTTPViewerAndFiles(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	h, d := guardedHost(t)
	read := grantedViewer(h, "view", remotePerms{})
	full := grantedViewer(h, "full", remotePerms{Files: true, System: true})
	call := func(handler http.HandlerFunc, tok, method, path string, body io.Reader) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, body)
		r.AddCookie(&http.Cookie{Name: "sr_rem_sess", Value: tok})
		w := httptest.NewRecorder()
		handler(w, r)
		return w
	}
	for _, tc := range []struct {
		fn           http.HandlerFunc
		method, path string
	}{
		{h.handleHostOp, "POST", "/sr-host-op"}, {h.handleSessionDelete, "DELETE", "/api/sessions/full"},
		{h.handleDisplays, "POST", "/api/displays"}, {h.handleDisplays, "DELETE", "/api/displays"}, {h.handleDisplaySub, "POST", "/api/displays/1/mode"},
		{h.handleFileList, "GET", "/api/files/list"}, {h.handleFileUpload, "POST", "/api/files/upload"}, {h.handleFileDownload, "GET", "/api/files/download"},
	} {
		if w := call(tc.fn, read.viewerToken, tc.method, tc.path, strings.NewReader(`{"op":"lock"}`)); w.Code != 403 {
			t.Errorf("%s: %d", tc.path, w.Code)
		}
	}
	if d.lockedCount.Load() != 0 || full.closed.Load() {
		t.Fatal("read-only cookie borrowed system access")
	}
	if w := call(h.handleStatus, h.issueViewerToken(), "GET", "/api/status", nil); w.Code != 403 {
		t.Fatal("pending viewer received status")
	}
	if w := call(h.handleHostOp, full.viewerToken, "POST", "/sr-host-op", strings.NewReader(`{"op":"lock"}`)); w.Code != 200 || d.lockedCount.Load() != 1 {
		t.Fatal("authorized system action blocked")
	}
	if w := call(h.handleFileUpload, full.viewerToken, "POST", "/api/files/upload?name=private.txt", strings.NewReader("private text")); w.Code != 200 {
		t.Fatalf("upload: %d %s", w.Code, w.Body)
	}
	if w := call(h.handleFileDownload, full.viewerToken, "GET", "/api/files/download?path=private.txt", nil); w.Code != 200 || w.Body.String() != "private text" {
		t.Fatalf("download: %d %s", w.Code, w.Body)
	}
	history, _ := json.Marshal(h.guard.data.History)
	if len(h.guard.data.History) != 2 || h.guard.data.History[0].Detail != "请求下载" || h.guard.data.History[1].Detail != "请求上传" || strings.Contains(string(history), "private") {
		t.Fatalf("file audit leaked content or missing: %s", history)
	}
	revoke := &revokeOnRead{revoke: func() { h.guard.epoch.Add(1) }}
	if w := call(h.handleFileUpload, full.viewerToken, "POST", "/api/files/upload?name=late.txt", revoke); w.Code != 403 {
		t.Fatalf("stale upload: %d", w.Code)
	}
	if _, err := os.Stat(filepath.Join(home, "late.txt")); !os.IsNotExist(err) {
		t.Fatal("stale upload committed")
	}
	if w := call(h.handleFileList, full.viewerToken, "GET", "/api/files/list", nil); w.Code != 403 {
		t.Fatal("revoked cookie retained file access")
	}
}

type revokeOnRead struct{ revoke func() }

func (r *revokeOnRead) Read(p []byte) (int, error) { r.revoke(); return copy(p, "late"), io.EOF }

func TestNativeGuardLastDisconnect(t *testing.T) {
	for name, stop := range map[string]func(*nativeRemoteHost){"kick": (*nativeRemoteHost).DisconnectAllSessions, "stop": (*nativeRemoteHost).Stop} {
		t.Run(name, func(t *testing.T) {
			h, d := guardedHost(t)
			first := nativeTrustedViewer(h, true)
			if !h.attachSession(first) {
				t.Fatal("attach failed")
			}
			last := grantedViewer(h, "last", remotePerms{System: true})
			restored := 0
			last.restorePrivacy = func() { restored++ }
			h.removeSession(first.id)
			if d.lockedCount.Load() != 0 {
				t.Fatal("locked with active viewers")
			}
			h.handleControlMessage(t.Context(), last, []byte(`{"type":"config","autoLockOnDisconnect":false}`), func(any) {})
			stop(h)
			h.removeSession(last.id)
			if restored != 1 || d.lockedCount.Load() != 1 || h.guard.active != 0 || len(h.guard.data.History) != 3 {
				t.Fatal("expected one restoration, one mandatory lock and two end records")
			}
		})
	}
}

func TestNativeGuardRedeemUsesFreshIdentity(t *testing.T) {
	h, _ := guardedHost(t)
	old := h.issueViewerToken()
	ticket := h.IssueRedeemTicket()
	h.guard.bind(ticket, remoteProof{Device: "new"})
	redeem := func(code string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, "/t/"+code, nil)
		r.AddCookie(&http.Cookie{Name: "sr_rem_sess", Value: old})
		r.Header.Set("X-SR-Allow-Direct-Token", "1")
		w := httptest.NewRecorder()
		h.handleTokenRedeem(w, r)
		return w
	}
	w := redeem(ticket)
	cookies := w.Result().Cookies()
	if w.Code != http.StatusFound || len(cookies) != 1 || cookies[0].Value == old || h.guard.proofs[cookies[0].Value].Device != "new" {
		t.Fatal("fresh proof lost to stale cookie")
	}
	h.accessToken = "123456"
	for _, code := range []string{ticket, h.accessToken} {
		if w := redeem(code); w.Code != http.StatusUnauthorized || len(w.Result().Cookies()) != 0 {
			t.Fatal("reused ticket or direct code bypassed redemption")
		}
	}
}

type noLockDriver struct{ mockRTCRemoteDriver }

func (*noLockDriver) CanLockScreen() bool { return false }

func nativeTrustedViewer(h *nativeRemoteHost, lock bool) *nativeViewerSession {
	g := h.guard
	g.data.Mode = "trusted"
	g.data.Lock = lock
	g.data.Trusted = []remoteTrust{{ID: "dev:proof"}}
	tok := h.issueViewerToken()
	g.bind(tok, remoteProof{Device: "dev", Key: "proof"})
	return &nativeViewerSession{id: tok, viewerToken: tok, ctx: context.Background()}
}

func TestNativeGuardRequiresLockCapability(t *testing.T) {
	h, _ := guardedHost(t)
	h.driver = &noLockDriver{}
	if h.attachSession(nativeTrustedViewer(h, true)) || h.guard.active != 0 {
		t.Fatal("mandatory lock accepted on unsupported host or guard not released")
	}
	if !h.attachSession(nativeTrustedViewer(h, false)) {
		t.Fatal("ordinary viewing should remain available")
	}
}

func TestNativeGuardWebRTCRejectsAudio(t *testing.T) {
	h, _ := guardedHost(t)
	h.SetICEServerProvider(func() []pubSignalICEServer { return []pubSignalICEServer{{URLs: []string{"stun:127.0.0.1:3478"}}} })
	s := nativeTrustedViewer(h, false)
	if !h.attachSession(s) {
		t.Fatal("attach failed")
	}
	viewer, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer viewer.Close()
	for _, kind := range []webrtc.RTPCodecType{webrtc.RTPCodecTypeVideo, webrtc.RTPCodecTypeAudio} {
		if _, err := viewer.AddTransceiverFromKind(kind, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}); err != nil {
			t.Fatal(err)
		}
	}
	offer, err := viewer.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err = h.startWebRTCPeer(t.Context(), s, offer.SDP, "h264", 0); err != nil {
		t.Fatal(err)
	}
	peer := s.getRTCPeer()
	h.handleControlMessage(t.Context(), s, []byte(`{"type":"audio","enabled":true}`), func(any) {})
	if peer.track == nil || peer.audioTrack != nil || peer.audioEnabled.Load() {
		t.Fatal("view-only SDP must not attach an audio track")
	}
}

func TestNativeGuardWSApprovalHeartbeat(t *testing.T) {
	h, d := guardedHost(t)
	g := h.guard
	g.data.Mode = "assist"
	shown := make(chan struct{})
	g.show = func() { close(shown) }
	ended := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(ended)
		h.handleWS(w, r)
	}))
	defer srv.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http")+"/api/ws", &websocket.DialOptions{HTTPHeader: http.Header{"Cookie": {"sr_rem_sess=" + h.issueViewerToken()}}})
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = conn.CloseNow()
		select {
		case <-ended:
		case <-ctx.Done():
			t.Error("WS handler did not release viewer")
		}
	}()
	for i := 0; i < 2; i++ {
		typ, data, err := conn.Read(ctx)
		if err != nil || typ != websocket.MessageText || string(data) != `{"type":"approval_pending"}` {
			t.Fatalf("before approval: %d %q %v", typ, data, err)
		}
	}
	select {
	case <-shown:
	case <-ctx.Done():
		t.Fatal("approval not shown")
	}
	if n, _ := h.ActiveSessions(); n != 0 || d.active {
		t.Fatal("capture before approval")
	}
	g.mu.Lock()
	id := g.pending.ID
	g.mu.Unlock()
	if err := g.command(remoteDecision{Action: "approve", ID: id}); err != nil {
		t.Fatal(err)
	}
	_, data, err := conn.Read(ctx)
	var hello map[string]any
	if err != nil || json.Unmarshal(data, &hello) != nil || hello["type"] != "hello" || hello["audio"] != false {
		t.Fatalf("after approval: %q %v", data, err)
	}
	// 等待期间的写循环应在 hello 之前结束，此后只收到对 ping 的回复。
	time.Sleep(2100 * time.Millisecond)
	if err := conn.Write(ctx, websocket.MessageText, []byte(`{"type":"ping"}`)); err != nil {
		t.Fatal(err)
	}
	_, data, err = conn.Read(ctx)
	if err != nil || !strings.Contains(string(data), `"type":"pong"`) {
		t.Fatalf("expected pong, got %q %v", data, err)
	}
}
