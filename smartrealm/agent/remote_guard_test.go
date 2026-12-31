package main

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func guardFixture(t *testing.T) *remoteGuard {
	t.Helper()
	_, key, _ := ed25519.GenerateKey(nil)
	cfg := &AgentConfig{DeviceID: "abcdef123456", RemoteEnabled: true, PrivateKey: base64.StdEncoding.EncodeToString(key)}
	r := newRemoteManager(filepath.Join(t.TempDir(), "agent.json"), cfg)
	g := newRemoteGuard(r)
	if cfg.RemoteEnabled || g.mode() != "off" {
		t.Fatal("旧设置不应自动开启")
	}
	g.start = func() error {
		r.running = true
		r.host.running = true
		cfg.RemoteEnabled = true
		r.tempCode = "123456"
		return nil
	}
	g.stop = func() { r.running = false; cfg.RemoteEnabled = false }
	g.notify = func(string, string) {}
	g.lease = func(remoteProof) bool { return true }
	g.show = func() { t.Error("意外审批") }
	return g
}
func setGuardMode(t *testing.T, g *remoteGuard, mode string) {
	t.Helper()
	if err := g.command(remoteDecision{Action: "policy", remotePolicy: remotePolicy{Mode: mode, Perms: remotePerms{Input: true}}}); err != nil {
		t.Fatal(err)
	}
}
func guardSession(token string) *nativeViewerSession {
	ctx, cancel := context.WithCancel(context.Background())
	return &nativeViewerSession{ctx: ctx, cancel: cancel, id: "test", peer: "fixture", viewerToken: token}
}
func decideGuard(t *testing.T, g *remoteGuard, s *nativeViewerSession, action, duration string) bool {
	t.Helper()
	shown := make(chan bool, 1)
	g.show = func() { shown <- true }
	done := make(chan bool, 1)
	go func() { done <- g.authorize(s) }()
	select {
	case <-shown:
	case <-done:
		t.Fatal("未请求确认")
	case <-time.After(time.Second):
		t.Fatal("审批超时")
	}
	q := g.view().Pending
	a := remoteDecision{Action: action, ID: q.ID, Duration: duration}
	if duration == "day" {
		a.Perms = remotePerms{Input: true, Files: true}
	}
	if err := g.command(a); err != nil {
		t.Fatal(err)
	}
	if g.command(a) == nil {
		t.Fatal("重复审批")
	}
	return <-done
}
func TestRemoteGuardAssist(t *testing.T) {
	g := guardFixture(t)
	s := guardSession("")
	if g.authorize(s) {
		t.Fatal("默认允许")
	}
	setGuardMode(t, g, "assist")
	if strings.Contains(g.rm.PublicURLForServer("100.64.0.5"), "/t/") {
		t.Fatal("泄露临时码")
	}
	if _, ok := g.rm.IssueSameAccountMeshTicket(); ok {
		t.Fatal("旧免密")
	}
	if decideGuard(t, g, s, "deny", "once") {
		t.Fatal("未拒绝")
	}
	if !decideGuard(t, g, s, "approve", "always") || s.grant.Perms != (remotePerms{}) || len(g.view().Trusted) != 0 {
		t.Fatal("仅允许本次只读")
	}
	if g.authorize(guardSession("")) {
		t.Fatal("已连接时不得另行审批")
	}
	g.ended(s)
	if err := g.rm.SetPermanentPassword(true, "fixture-pass"); err != nil || g.valid(s.grant) {
		t.Fatal("密码更新未撤权", err)
	}
	if newRemoteGuard(newRemoteManager(g.rm.cfgPath, g.rm.cfg)).mode() != "off" {
		t.Fatal("重启继承临时协助")
	}
}
func TestRemoteGuardSignedDevice(t *testing.T) {
	g := guardFixture(t)
	setGuardMode(t, g, "trusted")
	r := g.rm
	if err := r.SetPermanentPassword(true, "fixture-only"); err != nil {
		t.Fatal(err)
	}
	pub, key, _ := ed25519.GenerateKey(nil)
	r.SetSameAccountPeerKeyLookup(func(string) (ed25519.PublicKey, bool) { return pub, true })
	sa := sameAccountAuthSpec{DeviceID: "peer", PeerDeviceID: r.cfg.DeviceID, PrivateKey: key}
	sign := func() string {
		nonce := r.IssueAuthNonce()
		sig, _ := sa.Sign(r.cfg.DeviceID, nonce)
		ticket, ok := r.VerifySameAccountProof("fixture", "peer", nonce, sig)
		if !ok {
			t.Fatal("设备签名失败")
		}
		return ticket
	}
	redeem := func(ticket string) *nativeViewerSession {
		w := httptest.NewRecorder()
		r.host.handleTokenRedeem(w, httptest.NewRequest("GET", "/t/"+ticket, nil))
		if w.Code != 302 || len(w.Result().Cookies()) == 0 {
			t.Fatal("兑换失败", w.Code)
		}
		return guardSession(w.Result().Cookies()[0].Value)
	}
	s := redeem(sign())
	if !decideGuard(t, g, s, "approve", "day") {
		t.Fatal("首次审批")
	}
	g.ended(s)
	v := g.view()
	if len(v.Trusted) != 1 || v.Trusted[0].Expires < time.Now().Add(23*time.Hour).UnixMilli() {
		t.Fatal("24小时信任")
	}
	if !r.host.attachSession(redeem(sign())) {
		t.Fatal("自动授权")
	}
	if got := r.host.sessions["test"].grant.Perms; !got.Input || got.Files {
		t.Fatal("权限交集", got)
	}
	g.lease = func(remoteProof) bool { return false }
	g.recheck()
	if g.view().Active != 0 {
		t.Fatal("在线授权失效未断开")
	}
	g.lease = func(remoteProof) bool { return true }
	setGuardMode(t, g, "unattended")
	if g.authorize(redeem(sign())) {
		t.Fatal("缺少密码")
	}
	ticket := sign()
	code, _, _, _, ok := r.VerifyAccessCode("fixture", "fixture-only")
	if !ok || !g.combine(ticket, code) || g.combine(ticket, code) {
		t.Fatal("密码凭据应一次性使用")
	}
	s = redeem(ticket)
	if !g.authorize(s) || !s.grant.Lock {
		t.Fatal("双重验证失败")
	}
	g.ended(s)
	if g.command(remoteDecision{Action: "revoke", ID: v.Trusted[0].ID}) != nil || g.valid(s.grant) || len(g.view().Trusted) != 0 {
		t.Fatal("撤销失败")
	}
}
func TestRemoteGuardPanel(t *testing.T) {
	g := guardFixture(t)
	m := http.NewServeMux()
	g.mount(m, "localhost", func(r *http.Request) bool { return r.URL.Query().Get("t") == "fixture" })
	for _, c := range []struct {
		token, origin string
		status        int
	}{{"", "http://localhost", 403}, {"fixture", "https://example.org", 403}, {"fixture", "http://localhost", 200}} {
		w := httptest.NewRecorder()
		req := httptest.NewRequest("POST", "http://localhost/api/remote-security?t="+c.token, strings.NewReader(`{"action":"policy","mode":"assist"}`))
		req.Header.Set("Origin", c.origin)
		m.ServeHTTP(w, req)
		if w.Code != c.status {
			t.Fatal(w.Code, w.Body)
		}
	}
	g.emergency()
	if g.mode() != "off" || g.rm.running {
		t.Fatal("紧急停用失败")
	}
}
func TestRemoteGuardLease(t *testing.T) {
	g := guardFixture(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req map[string]any
		if json.NewDecoder(r.Body).Decode(&req) != nil || req["kind"] != "remoteLease" || req["viewerDevice"] != "viewer" {
			t.Error("错误请求")
		}
		_, _ = w.Write([]byte(`{"ok":true,"allowed":true,"viewerKey":"registered"}`))
	}))
	defer srv.Close()
	g.rm.cfg.Server = srv.URL
	if !g.checkLease(remoteProof{Device: "viewer", Key: "registered"}) || g.checkLease(remoteProof{Device: "viewer", Key: "changed"}) {
		t.Fatal("应匹配设备公钥")
	}
}

func TestRemoteGuardPublicUnattended(t *testing.T) {
	f := newRemoteSecFixture(t)
	g := newRemoteGuard(f.rm)
	g.lease = func(remoteProof) bool { return true }
	g.notify = func(string, string) {}
	if err := f.rm.SetPermanentPassword(true, "fixture-password"); err != nil {
		t.Fatal(err)
	}
	pub := f.viewerPriv.Public().(ed25519.PublicKey)
	g.data.Trusted = []remoteTrust{{ID: testViewerID + ":" + base64.StdEncoding.EncodeToString(pub)}}
	setGuardMode(t, g, "unattended")
	binding := relayChannelBinding([]byte("guard-fixture"))
	srv, _ := f.serveBridge(t, binding)
	viewer := newTestViewerManager(t)
	login := func(pass string) (string, bool, error) {
		u, need, _, err := viewer.authenticateBridge(t.Context(), testBridge(srv, binding), testHostCode, pass, publicAuthOptions{SameAccount: f.viewerSpec()})
		return u, need, err
	}
	if u, need, err := login(""); err != nil || !need || u != "" {
		t.Fatal("缺少永久密码", err)
	}
	if u, _, err := login("ABC234"); err == nil || u != "" {
		t.Fatal("不能用临时验证码代替永久密码")
	}
	u, need, err := login("fixture-password")
	if err != nil || need || !strings.HasPrefix(u, srv.URL+"/t/") {
		t.Fatal("公网双重验证", err)
	}
	w := httptest.NewRecorder()
	f.rm.host.handleTokenRedeem(w, httptest.NewRequest("GET", u, nil))
	if w.Code != 302 {
		t.Fatal("兑换失败", w.Code)
	}
	s := guardSession(w.Result().Cookies()[0].Value)
	if !g.authorize(s) || !s.grant.Lock || s.grant.proof.Device != testViewerID {
		t.Fatal("授权未传递到被控端")
	}
	g.ended(s)
}

func TestRemoteGuardRestoreAndExpire(t *testing.T) {
	g := guardFixture(t)
	setGuardMode(t, g, "trusted")
	p := remoteProof{Device: "fixture", Key: "local-test-key"}
	g.bind("first", p)
	s := guardSession("first")
	if !decideGuard(t, g, s, "approve", "day") {
		t.Fatal("授权失败")
	}
	g.ended(s)
	r := newRemoteManager(g.rm.cfgPath, g.rm.cfg)
	restored := newRemoteGuard(r)
	if restored.mode() != "trusted" || len(restored.view().Trusted) != 1 {
		t.Fatal("信任未恢复")
	}
	r.tempCode = "fixture-temp"
	r.remoteURL = "http://localhost/t/fixture-temp"
	if st := r.Status(); st.TempCode != "" || st.URL != "" || st.SameAccountNoCode {
		t.Fatal("不应展示临时码或免密入口")
	}
	restored.data.Trusted[0].Expires = time.Now().Add(-time.Minute).UnixMilli()
	if _, ok := restored.trust(p); ok || len(restored.view().Trusted) != 0 {
		t.Fatal("过期设备仍受信任")
	}
	cfg := *r.cfg
	cfg.DeviceID = "different"
	if v := newRemoteGuard(newRemoteManager(r.cfgPath, &cfg)).view(); v.Mode != "off" || len(v.Trusted) != 0 {
		t.Fatal("跨身份复用了授权")
	}
}

func TestRemoteGuardCancelPending(t *testing.T) {
	g := guardFixture(t)
	setGuardMode(t, g, "assist")
	shown := make(chan struct{})
	g.show = func() { close(shown) }
	done := make(chan bool, 1)
	go func() { done <- g.authorize(guardSession("")) }()
	select {
	case <-shown:
	case <-time.After(time.Second):
		t.Fatal("无请求")
	}
	q := g.view().Pending
	g.emergency()
	if <-done || g.command(remoteDecision{Action: "approve", ID: q.ID}) == nil {
		t.Fatal("紧急停止后仍可批准")
	}
}
