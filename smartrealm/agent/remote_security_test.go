package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

const (
	testHostID   = "e940a61b99999999"
	testHostCode = "E940A61B"
	testViewerID = "same-acct-viewer-0001"
)

type remoteSecFixture struct {
	rm         *RemoteManager
	cfg        *AgentConfig
	hostPub    ed25519.PublicKey
	hostPriv   ed25519.PrivateKey
	viewerPriv ed25519.PrivateKey
}

func newRemoteSecFixture(t *testing.T) *remoteSecFixture {
	t.Helper()
	hostPub, hostPriv, _ := ed25519.GenerateKey(rand.Reader)
	viewerPub, viewerPriv, _ := ed25519.GenerateKey(rand.Reader)
	cfg := &AgentConfig{
		DeviceID:                testHostID,
		PrivateKey:              base64.StdEncoding.EncodeToString(hostPriv),
		RemoteSameAccountNoCode: boolPtr(true),
	}
	rm := newRemoteManager(filepath.Join(t.TempDir(), "config.json"), cfg)
	rm.mu.Lock()
	rm.running = true
	rm.tempCode = "ABC234"
	rm.mu.Unlock()
	rm.SetSameAccountPeerKeyLookup(func(did string) (ed25519.PublicKey, bool) {
		if did == testViewerID {
			return viewerPub, true
		}
		return nil, false
	})
	return &remoteSecFixture{rm: rm, cfg: cfg, hostPub: hostPub, hostPriv: hostPriv, viewerPriv: viewerPriv}
}

func (f *remoteSecFixture) viewerSpec() *sameAccountAuthSpec {
	return &sameAccountAuthSpec{DeviceID: testViewerID, PrivateKey: f.viewerPriv, PeerDeviceID: testHostID, PeerPublicKey: f.hostPub}
}

// serveBridge 模拟公网隧道:主机侧处理器带有通道绑定值 binding。
func (f *remoteSecFixture) serveBridge(t *testing.T, binding []byte) (*httptest.Server, *hostActivePubSession) {
	t.Helper()
	sess := &hostActivePubSession{sid: "s", viewerIP: "203.0.113.9", mode: pubModeRelay, binding: binding, createdAt: time.Now()}
	h := newRemoteHostHTTPHandler(f.rm, 1, true, "relay")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx := context.WithValue(r.Context(), srPubSessionCtxKey{}, sess)
		ctx = context.WithValue(ctx, srViewerIPCtxKey{}, sess.viewerIP)
		h.ServeHTTP(w, r.WithContext(ctx))
	}))
	t.Cleanup(srv.Close)
	return srv, sess
}

func testBridge(srv *httptest.Server, binding []byte) *publicViewerBridge {
	return &publicViewerBridge{localAddr: strings.TrimPrefix(srv.URL, "http://"), transport: "relay", binding: binding}
}

func newTestViewerManager(t *testing.T) *PublicRemoteManager {
	t.Helper()
	rm := newRemoteManager(filepath.Join(t.TempDir(), "config.json"), &AgentConfig{DeviceID: testViewerID})
	return newPublicRemoteManager("http://127.0.0.1:1", rm.cfg, rm)
}

func TestSameAccountProofRequiresDialedDevice(t *testing.T) {
	f := newRemoteSecFixture(t)
	sa := f.viewerSpec()
	for _, tc := range []struct{ dialed, claimed string }{
		{testHostCode, "aaaaaaaabbbbbbbb"}, // 其他设备码
		{testHostCode, "e940a61b00000000"}, // 设备码相同但完整 ID 不同
		{testHostCode, ""},
		{"", "aaaaaaaabbbbbbbb"}, // 组网通道:仅凭账号设备列表校验
	} {
		if _, err := sa.forPeer(tc.dialed, tc.claimed); !errors.Is(err, errRemotePeerMismatch) {
			t.Fatalf("dialed=%q claimed=%q: expected mismatch, got %v", tc.dialed, tc.claimed, err)
		}
	}
	// 尚不知道完整 ID 时,仍以所拨设备码为准
	unknown := &sameAccountAuthSpec{DeviceID: testViewerID, PrivateKey: f.viewerPriv}
	if _, err := unknown.forPeer(testHostCode, "aaaaaaaabbbbbbbb"); !errors.Is(err, errRemotePeerMismatch) {
		t.Fatalf("dialed code must be enforced on its own, got %v", err)
	}
	if _, ok := sa.Sign("aaaaaaaabbbbbbbb", "nonce"); ok {
		t.Fatal("must not sign for a device other than the selected peer")
	}
	if _, ok := (&sameAccountAuthSpec{DeviceID: testViewerID, PrivateKey: f.viewerPriv}).Sign(testHostID, "nonce"); ok {
		t.Fatal("must not sign when the peer identity was never checked")
	}

	// 恶意主机转发另一台设备的 ID 与随机数,观看端必须在签名前中止
	evil := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/sr-meta" {
			t.Errorf("viewer sent %s to an unverified host", r.URL.Path)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"running": true, "sameAccountNoCode": true, "deviceId": "aaaaaaaabbbbbbbb", "nonce": "victim-nonce"})
	}))
	defer evil.Close()
	p := newTestViewerManager(t)
	if _, _, err := p.verifyBridgeHost(context.Background(), evil.Client(), testBridge(evil, []byte("b")), testHostCode, sa); !errors.Is(err, errRemotePeerMismatch) {
		t.Fatalf("expected mismatch, got %v", err)
	}
}

func TestHostChannelProofDetectsInterceptionAndDowngrade(t *testing.T) {
	f := newRemoteSecFixture(t)
	p := newTestViewerManager(t)
	ctx := context.Background()
	good := relayChannelBinding([]byte("transcript"))
	srv, _ := f.serveBridge(t, good)

	// 中间人两侧握手不同,通道绑定值必然不同
	if _, _, err := p.verifyBridgeHost(ctx, srv.Client(), testBridge(srv, relayChannelBinding([]byte("mitm"))), testHostCode, f.viewerSpec()); !errors.Is(err, errRemotePeerUnproven) {
		t.Fatalf("expected unproven host, got %v", err)
	}

	old := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"running": true, "sameAccountNoCode": true, "deviceId": testHostID, "nonce": "n"})
	}))
	defer old.Close()
	if peer, meta, err := p.verifyBridgeHost(ctx, old.Client(), testBridge(old, good), testHostCode, f.viewerSpec()); err != nil || peer == nil || meta.ProofVersion != 0 {
		t.Fatalf("old host must keep working before it is pinned: %v", err)
	}

	peer, meta, err := p.verifyBridgeHost(ctx, srv.Client(), testBridge(srv, good), testHostCode, f.viewerSpec())
	if err != nil || peer == nil || meta.ProofVersion != remoteProofVersion {
		t.Fatalf("expected verified host, got meta=%+v err=%v", meta, err)
	}

	// 记录在重启后仍然有效
	p2 := newPublicRemoteManager("http://127.0.0.1:1", p.remoteMgr.cfg, p.remoteMgr)
	if _, _, err := p2.verifyBridgeHost(ctx, old.Client(), testBridge(old, good), testHostCode, f.viewerSpec()); !errors.Is(err, errRemotePeerDowngrade) {
		t.Fatalf("expected downgrade refusal, got %v", err)
	}
}

func TestPublicSameAccountProofIsChannelBound(t *testing.T) {
	f := newRemoteSecFixture(t)
	binding := relayChannelBinding([]byte("transcript"))
	srv, sess := f.serveBridge(t, binding)
	sa := f.viewerSpec()

	// 旧版观看端(无 X-SR-Proof)拿不到随机数,只能走验证码
	resp, err := srv.Client().Get(srv.URL + "/sr-meta")
	if err != nil {
		t.Fatal(err)
	}
	var meta map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&meta)
	resp.Body.Close()
	if meta["nonce"] != nil || meta["deviceId"] != nil {
		t.Fatalf("public meta must not hand a nonce to v1 viewers: %v", meta)
	}

	post := func(body map[string]any) (int, string) {
		raw, _ := json.Marshal(body)
		resp, err := srv.Client().Post(srv.URL+"/sr-auth", "application/json", bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var out struct {
			Error string `json:"error"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out.Error
	}
	// 验证码原文不再接受,即使是对的;也不会因此消耗验证码
	temp := f.rm.CurrentTempCode()
	if code, msg := post(map[string]any{"code": temp}); code != http.StatusForbidden || msg != errPlainCodeRefused || sess.authed {
		t.Fatalf("plain code over the public channel: %d %q", code, msg)
	}
	if f.rm.CurrentTempCode() != temp {
		t.Fatal("a refused plain code must not use up the real one")
	}
	nonce := f.rm.IssueAuthNonce()
	v1, _ := sa.Sign(testHostID, nonce)
	if code, msg := post(map[string]any{"sameAccountDeviceId": testViewerID, "nonce": nonce, "signature": v1}); code != http.StatusForbidden || !strings.Contains(msg, "升级") {
		t.Fatalf("v1 proof over public channel: got %d %q", code, msg)
	}
	nonce = f.rm.IssueAuthNonce()
	other, _ := sa.SignV2(testHostID, nonce, relayChannelBinding([]byte("mitm")))
	if code, _ := post(map[string]any{"sameAccountDeviceId": testViewerID, "nonce": nonce, "signature": other, "proofVersion": 2}); code == http.StatusOK {
		t.Fatal("proof bound to another channel must be rejected")
	}
	if sess.authed {
		t.Fatal("tunnel must stay unauthenticated after failed proofs")
	}
	nonce = f.rm.IssueAuthNonce()
	good, _ := sa.SignV2(testHostID, nonce, binding)
	if code, msg := post(map[string]any{"sameAccountDeviceId": testViewerID, "nonce": nonce, "signature": good, "proofVersion": 2}); code != http.StatusOK || !sess.authed {
		t.Fatalf("valid v2 proof rejected: %d %q", code, msg)
	}
}

// fakeSignal 是最小化的信令服务器:校验主机登记签名并转发 P2P 信令。
type fakeSignal struct {
	*httptest.Server
	mu     sync.Mutex
	host   *websocket.Conn
	verify func(r *http.Request, nonce string, m pubSignalMsg) string // 返回错误文本;nil 表示不挑战
	view   map[string]*websocket.Conn
	n      int
}

func newFakeSignal(t *testing.T) *fakeSignal {
	fs := &fakeSignal{view: map[string]*websocket.Conn{}}
	write := func(c *websocket.Conn, m pubSignalMsg) {
		raw, _ := json.Marshal(m)
		if c != nil {
			_ = c.Write(context.Background(), websocket.MessageText, raw)
		}
	}
	read := func(r *http.Request, c *websocket.Conn) (m pubSignalMsg, err error) {
		_, raw, err := c.Read(r.Context())
		if err == nil {
			_ = json.Unmarshal(raw, &m)
		}
		return m, err
	}
	fs.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		defer c.CloseNow()
		if r.URL.Query().Get("role") == "host" {
			if fs.verify != nil {
				nonce := randomHexToken(32)
				write(c, pubSignalMsg{Type: "challenge", Nonce: nonce})
				m, err := read(r, c)
				if err != nil {
					return
				}
				if msg := fs.verify(r, nonce, m); msg != "" {
					write(c, pubSignalMsg{Type: "error", Error: msg})
					return
				}
			}
			fs.mu.Lock()
			fs.host = c
			fs.mu.Unlock()
			write(c, pubSignalMsg{Type: "registered", Code: testHostCode})
			for {
				m, err := read(r, c)
				if err != nil {
					return
				}
				fs.mu.Lock()
				v := fs.view[m.SessionID]
				fs.mu.Unlock()
				write(v, m)
			}
		}
		fs.mu.Lock()
		fs.n++
		sid := fmt.Sprintf("sid-%d", fs.n)
		fs.view[sid] = c
		host := fs.host
		fs.mu.Unlock()
		write(host, pubSignalMsg{Type: "incoming", SessionID: sid, RelayToken: "tok", ViewerIP: "203.0.113.9"})
		write(c, pubSignalMsg{Type: "session_ready", SessionID: sid, RelayToken: "tok"})
		for {
			m, err := read(r, c)
			if err != nil {
				// 真实服务器在观看端断开信令后会向主机转发 close
				write(host, pubSignalMsg{Type: "close", SessionID: sid})
				return
			}
			m.SessionID = sid
			write(host, m)
		}
	}))
	t.Cleanup(fs.Close)
	return fs
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func (p *PublicRemoteManager) testHostSessionCount() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.hostSess)
}

func TestHostProvesDeviceKeyToSignalServer(t *testing.T) {
	f := newRemoteSecFixture(t)
	fs := newFakeSignal(t)
	audience := strings.TrimPrefix(fs.URL, "http://")
	fs.verify = func(r *http.Request, nonce string, m pubSignalMsg) string {
		pubB64 := r.Header.Get("X-SR-Host-Key")
		if pubB64 != base64.StdEncoding.EncodeToString(f.hostPub) {
			return "bad key header"
		}
		sig, _ := base64.StdEncoding.DecodeString(m.Signature)
		// 签名格式与 smartrealm/signal、smartrealm/relay 约定一致,此处写死以防单侧改动
		msg := "sr-signal-host-v2\n" + audience + "\n" + testHostCode + "\n" + nonce + "\n" + pubB64
		if m.Type != "host_proof" || m.Audience != audience || !ed25519.Verify(f.hostPub, []byte(msg), sig) {
			return "bad proof"
		}
		return ""
	}
	hm := newPublicRemoteManager(fs.URL, f.cfg, f.rm)
	hm.StartHost(context.Background())
	defer hm.StopHost()
	waitFor(t, "host registration", func() bool { ok, _ := hm.PublicReady(); return ok })

	if _, err := signHostChallenge(f.hostPriv, audience, testHostCode, "not-a-server-nonce"); err == nil {
		t.Fatal("malformed challenge must not be signed")
	}

	rejecting := newFakeSignal(t)
	rejecting.verify = func(*http.Request, string, pubSignalMsg) string { return "设备码已绑定到其他设备" }
	hm2 := newPublicRemoteManager(rejecting.URL, f.cfg, f.rm)
	hm2.StartHost(context.Background())
	defer hm2.StopHost()
	waitFor(t, "clear registration error", func() bool {
		ok, msg := hm2.PublicReady()
		return !ok && strings.Contains(msg, "设备码已绑定")
	})
}

func TestHostTunnelSurvivesSignalCloseAndUnauthedTunnelIsReaped(t *testing.T) {
	f := newRemoteSecFixture(t)
	fs := newFakeSignal(t)
	hm := newPublicRemoteManager(fs.URL, f.cfg, f.rm)
	hm.signalCloseGrace, hm.unauthTimeout = 50*time.Millisecond, 4*time.Second
	hm.StartHost(context.Background())
	defer hm.StopHost()
	waitFor(t, "host registration", func() bool { ok, _ := hm.PublicReady(); return ok })

	vrm := newRemoteManager(filepath.Join(t.TempDir(), "config.json"), &AgentConfig{DeviceID: testViewerID})
	vm := newPublicRemoteManager(fs.URL, vrm.cfg, vrm)
	defer vm.CloseAllViewerBridges()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	embed, _, _, err := vm.PreparePublicEmbedURL(ctx, testHostCode, "", f.viewerSpec())
	if err != nil {
		t.Fatalf("passwordless connect: %v", err)
	}
	base := strings.Split(embed, "/t/")[0]

	// 未验证的隧道(仅建立通道、不提交验证码)应被回收,已验证的不受影响
	idle, err := vm.dialPublicSession(ctx, testHostCode)
	if err != nil {
		t.Fatalf("second tunnel: %v", err)
	}
	defer idle.session.Close()
	if n := hm.testHostSessionCount(); n != 2 {
		t.Fatalf("expected 2 tunnels, got %d", n)
	}
	// 主动断开两路信令:服务器向主机转发 close,已建立的隧道必须继续可用
	fs.mu.Lock()
	for _, c := range fs.view {
		_ = c.CloseNow()
	}
	fs.mu.Unlock()
	time.Sleep(300 * time.Millisecond)
	resp, err := http.Get(base + "/sr-meta")
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("live tunnel was killed by signaling close: %v", err)
	}
	resp.Body.Close()

	waitFor(t, "unauthenticated tunnel to be reaped", func() bool { return hm.testHostSessionCount() == 1 })
	time.Sleep(200 * time.Millisecond)
	if resp, err := http.Get(base + "/sr-meta"); err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("authenticated tunnel must survive the unauthenticated timeout: %v", err)
	} else {
		resp.Body.Close()
	}
}

// 观看端断网或进程被杀后不会再有任何响应,主机关闭隧道(踢出、停止、回收)不能因此卡住。
func TestClosingTunnelDoesNotHangWhenViewerVanished(t *testing.T) {
	f := newRemoteSecFixture(t)
	fs := newFakeSignal(t)
	hm := newPublicRemoteManager(fs.URL, f.cfg, f.rm)
	hm.StartHost(context.Background())
	defer hm.StopHost()
	waitFor(t, "host registration", func() bool { ok, _ := hm.PublicReady(); return ok })
	vrm := newRemoteManager(filepath.Join(t.TempDir(), "config.json"), &AgentConfig{DeviceID: testViewerID})
	vm := newPublicRemoteManager(fs.URL, vrm.cfg, vrm)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	dialed, err := vm.dialPublicSession(ctx, testHostCode)
	if err != nil || dialed.pc == nil {
		t.Fatalf("dial: %v", err)
	}
	defer func() { go closeTunnel(dialed.pc, nil, dialed.session) }()
	waitFor(t, "host side to attach", func() bool {
		hm.mu.Lock()
		defer hm.mu.Unlock()
		for _, s := range hm.hostSess {
			s.mu.Lock()
			ready := s.ymux != nil
			s.mu.Unlock()
			if ready {
				return true
			}
		}
		return false
	})
	_ = dialed.pc.SCTP().Transport().ICETransport().Stop() // 直接断网,不发送任何关闭消息

	done := make(chan struct{})
	go func() { defer close(done); hm.CloseAllHostSessions() }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("closing a tunnel hung because the viewer vanished")
	}
}

func TestSignalCloseReapsTunnelThatNeverAttached(t *testing.T) {
	closed := make(chan string, 2)
	pending := &hostActivePubSession{sid: "pending", onClose: func(sid string) { closed <- sid }}
	relay := &hostActivePubSession{sid: "relay", mode: pubModeRelay, onClose: func(sid string) { closed <- sid }}
	relay.signalClosed(20 * time.Millisecond)
	pending.signalClosed(20 * time.Millisecond)
	if got := <-closed; got != "pending" {
		t.Fatalf("closed %q", got)
	}
	select {
	case sid := <-closed:
		t.Fatalf("relay tunnel %q must not be closed by signaling", sid)
	case <-time.After(100 * time.Millisecond):
	}
}

func TestUnauthenticatedTunnelsCannotLockOutOwner(t *testing.T) {
	p := newTestViewerManager(t)
	add := func(sid, ip string, authed bool, age time.Duration) {
		p.hostSess[sid] = &hostActivePubSession{sid: sid, viewerIP: ip, authed: authed, createdAt: time.Now().Add(-age)}
	}
	admit := func(ip string) (func(), string) {
		p.mu.Lock()
		defer p.mu.Unlock()
		return p.admitHostSessionLocked(ip)
	}
	for i := 0; i < maxHostUnauthSessions; i++ {
		add(fmt.Sprintf("u%d", i), fmt.Sprintf("198.51.100.%d", i), false, time.Second)
	}
	if _, msg := admit("203.0.113.1"); msg == "" {
		t.Fatal("fresh unauthenticated tunnels should be bounded")
	}
	for _, s := range p.hostSess {
		s.createdAt = time.Now().Add(-hostUnauthEvictAge - time.Second)
	}
	if evict, msg := admit("203.0.113.1"); msg != "" || evict == nil {
		t.Fatalf("owner must be able to displace a stale unauthenticated tunnel, got %q", msg)
	}

	// 单 IP 限额:IPv6 同一 /64 视为同一来源,不影响其他来源
	p.hostSess = map[string]*hostActivePubSession{}
	for i := 0; i < maxHostUnauthSessionsPerIP; i++ {
		add(fmt.Sprintf("v%d", i), fmt.Sprintf("2001:db8:1:2::%d", i+1), false, time.Second)
	}
	if _, msg := admit("2001:db8:1:2::ffff"); msg == "" {
		t.Fatal("per-IP cap must cover the whole /64")
	}
	if _, msg := admit("203.0.113.1"); msg != "" {
		t.Fatalf("other sources must not be affected: %q", msg)
	}

	p.hostSess = map[string]*hostActivePubSession{}
	for i := 0; i < maxHostPubSessions; i++ {
		add(fmt.Sprintf("a%d", i), "203.0.113.1", true, time.Hour)
	}
	if evict, msg := admit("203.0.113.2"); msg == "" || evict != nil {
		t.Fatal("authenticated sessions must never be evicted")
	}
}

func TestPublicCodeGuardSlowsButNeverLocksOut(t *testing.T) {
	prev := publicCodeMaxDelay
	publicCodeMaxDelay = 300 * time.Millisecond
	defer func() { publicCodeMaxDelay = prev }()
	f := newRemoteSecFixture(t)
	ctx := context.Background()
	for i := 0; i < publicCodeFreeFails+20; i++ {
		f.rm.codeGuard.recordFailure()
	}
	start := time.Now()
	verify := func(ip, code string) accessAttempt {
		return f.rm.verifyPublicAccess(ctx, ip, true, f.rm.plainCodeCheck(code))
	}
	if att := verify("203.0.113.1", "ABC234"); !att.ok || att.ticket == "" || att.lockedSecs != 0 || att.busy {
		t.Fatalf("correct code must still succeed during an attack: %+v", att)
	}
	if el := time.Since(start); el < 250*time.Millisecond {
		t.Fatalf("expected global slowdown, took %s", el)
	}
	done := make(chan struct{})
	go func() { defer close(done); verify("203.0.113.7", "WRONG1") }()
	time.Sleep(50 * time.Millisecond)
	if !verify("203.0.113.7", "WRONG2").busy {
		t.Fatal("parallel guesses from one source must be refused")
	}
	<-done
}

// secDriver 记录输入事件,并可在切换分辨率时阻塞以复现竞态。
type secDriver struct {
	*mockRTCRemoteDriver
	recMu     sync.Mutex
	events    []string
	virtual   bool
	entered   chan struct{}
	release   chan struct{}
	muteFails bool
}

func (d *secDriver) record(s string) {
	d.recMu.Lock()
	d.events = append(d.events, s)
	d.recMu.Unlock()
}
func (d *secDriver) has(s string) bool {
	d.recMu.Lock()
	defer d.recMu.Unlock()
	for _, e := range d.events {
		if e == s {
			return true
		}
	}
	return false
}
func (d *secDriver) InjectKey(ev nativeKeyEvent) { d.record("key:" + ev.Kind + ":" + ev.Code) }
func (d *secDriver) InjectMouse(_ string, ev nativeMouseEvent) {
	d.record(fmt.Sprintf("mouse:%s:%d", ev.Kind, ev.Button))
}
func (d *secDriver) SetDisplayMode(id string, w, h, hz int, hi bool) error {
	if w == 1920 && d.entered != nil {
		close(d.entered)
		<-d.release
	}
	return d.mockRTCRemoteDriver.SetDisplayMode(id, w, h, hz, hi)
}
func (d *secDriver) CreateVirtualDisplay(w, h, hz int, hi, m bool, o string) (string, error) {
	d.recMu.Lock()
	d.virtual = true
	d.recMu.Unlock()
	return "virt-1", nil
}
func (d *secDriver) DestroyVirtualDisplay() error {
	d.recMu.Lock()
	d.virtual = false
	d.recMu.Unlock()
	return nil
}
func (d *secDriver) RestoreHostMute() error {
	d.recMu.Lock()
	fail := d.muteFails
	d.recMu.Unlock()
	if fail {
		return errors.New("audio device busy")
	}
	return d.mockRTCRemoteDriver.RestoreHostMute()
}

type secHost struct {
	*nativeRemoteHost
	t    *testing.T
	base string
}

func newSecHost(t *testing.T, drv nativeRemoteDriver) *secHost {
	t.Helper()
	h := newNativeRemoteHost()
	h.driver = drv
	h.SetICEServerProvider(func() []pubSignalICEServer { return []pubSignalICEServer{{URLs: []string{"stun:127.0.0.1:9"}}} })
	if _, err := h.Start(0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(h.Stop)
	return &secHost{nativeRemoteHost: h, t: t, base: "http://" + h.ln.Addr().String()}
}

func (h *secHost) viewer() *http.Client {
	h.t.Helper()
	jar, _ := cookiejar.New(nil)
	cli := &http.Client{Jar: jar, Timeout: 5 * time.Second}
	resp, err := cli.Get(h.base + "/t/" + h.IssueRedeemTicket())
	if err != nil || resp.StatusCode != http.StatusOK {
		h.t.Fatalf("redeem: %v", err)
	}
	resp.Body.Close()
	return cli
}

func (h *secHost) status(cli *http.Client) int {
	h.t.Helper()
	resp, err := cli.Get(h.base + "/api/status")
	if err != nil {
		h.t.Fatal(err)
	}
	resp.Body.Close()
	return resp.StatusCode
}

func (h *secHost) dialWS(cli *http.Client) (*websocket.Conn, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(h.base, "http")+"/api/ws", &websocket.DialOptions{HTTPClient: &http.Client{Jar: cli.Jar}})
	if err == nil {
		c.SetReadLimit(1 << 20)
	}
	return c, err
}

func (h *secHost) post(cli *http.Client, path string, body any) int {
	h.t.Helper()
	raw, _ := json.Marshal(body)
	resp, err := cli.Post(h.base+path, "application/json", bytes.NewReader(raw))
	if err != nil {
		h.t.Error(err)
		return 0
	}
	resp.Body.Close()
	return resp.StatusCode
}

func (h *secHost) sessionIDs() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	var ids []string
	for id := range h.sessions {
		ids = append(ids, id)
	}
	return ids
}

func TestViewerTokensAreIndividualAndRevocable(t *testing.T) {
	h := newSecHost(t, &mockRTCRemoteDriver{})
	a, b := h.viewer(), h.viewer()

	wsA, err := h.dialWS(a)
	if err != nil {
		t.Fatal(err)
	}
	defer wsA.CloseNow()
	waitFor(t, "viewer A session", func() bool { return len(h.sessionIDs()) == 1 })

	// 踢出 A 只作废 A 的令牌
	req, _ := http.NewRequest(http.MethodDelete, h.base+"/api/sessions/"+h.sessionIDs()[0], nil)
	resp, err := b.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if h.status(a) != http.StatusUnauthorized {
		t.Fatal("kicked viewer must lose access")
	}
	if _, err := h.dialWS(a); err == nil {
		t.Fatal("kicked viewer must not reconnect")
	}
	if h.status(b) != http.StatusOK {
		t.Fatal("other viewer must keep its own token")
	}

	// 策略变更:在线会话保留,断开后不可重连;未连接的令牌与票据立即失效
	idle := h.viewer()
	wsB, err := h.dialWS(b)
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "viewer B session", func() bool { return len(h.sessionIDs()) == 1 })
	ticket := h.IssueRedeemTicket()
	h.RevokeViewerAccess()
	if h.status(b) != http.StatusOK || h.status(idle) != http.StatusUnauthorized || h.consumeRedeemTicket(ticket) {
		t.Fatal("policy change must revoke idle tokens and tickets but keep the live session")
	}
	if _, err := h.dialWS(b); err == nil {
		t.Fatal("revoked token must not open a new session")
	}
	_ = wsB.CloseNow()
	waitFor(t, "revoked token to die with its session", func() bool { return h.status(b) == http.StatusUnauthorized })

	// 断线宽限期:期内可重连,过期后失效
	h.mu.Lock()
	h.viewerTokenGrace = 400 * time.Millisecond
	h.mu.Unlock()
	c := h.viewer()
	wsC, err := h.dialWS(c)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(600 * time.Millisecond)
	if h.status(c) != http.StatusOK {
		t.Fatal("live session must not expire")
	}
	_ = wsC.CloseNow()
	waitFor(t, "viewer C to leave", func() bool { return len(h.sessionIDs()) == 0 })
	if h.status(c) != http.StatusOK {
		t.Fatal("token must survive a short disconnect")
	}
	time.Sleep(600 * time.Millisecond)
	if h.status(c) != http.StatusUnauthorized {
		t.Fatal("token must expire after the grace period")
	}
}

func TestPasswordAndPolicyChangeRevokeViewerTokens(t *testing.T) {
	f := newRemoteSecFixture(t)
	h := &secHost{nativeRemoteHost: f.rm.host, t: t}
	h.driver = &mockRTCRemoteDriver{}
	if _, err := h.Start(0); err != nil {
		t.Fatal(err)
	}
	defer h.Stop()
	h.base = "http://" + h.ln.Addr().String()

	cli := h.viewer()
	if err := f.rm.SetPermanentPassword(true, "new-password"); err != nil {
		t.Fatal(err)
	}
	if h.status(cli) != http.StatusUnauthorized {
		t.Fatal("password change must revoke tokens")
	}
	cli = h.viewer()
	if err := f.rm.SetSecurityPolicy(boolPtr(false), ""); err != nil {
		t.Fatal(err)
	}
	if h.status(cli) != http.StatusUnauthorized {
		t.Fatal("disabling passwordless must revoke tokens")
	}
}

func TestDisplayAndMuteAreRestoredWhenViewerLeavesMidChange(t *testing.T) {
	drv := &secDriver{mockRTCRemoteDriver: &mockRTCRemoteDriver{}, entered: make(chan struct{}), release: make(chan struct{})}
	h := newSecHost(t, drv)
	cli := h.viewer()

	if code := h.post(cli, "/api/displays/1/mode", map[string]any{"width": 1920, "height": 1080}); code != http.StatusConflict {
		t.Fatalf("mode change without a live viewer: got %d", code)
	}

	sess, err := h.AddExternalWebSession(context.Background(), "v", func(any) {}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if code := h.post(cli, "/api/displays", map[string]any{"width": 1512, "height": 944}); code != http.StatusOK {
		t.Fatalf("virtual display: %d", code)
	}
	if code := h.post(cli, "/sr-host-op", map[string]any{"op": "mute"}); code != http.StatusOK || !drv.mutedState.Load() {
		t.Fatalf("mute: %d", code)
	}
	drv.recMu.Lock()
	drv.muteFails = true
	drv.recMu.Unlock()

	// 分辨率切换进行到一半时,最后一个观看端断开
	posted := make(chan int, 1)
	go func() {
		posted <- h.post(cli, "/api/displays/1/mode", map[string]any{"width": 1920, "height": 1080, "refreshHz": 60})
	}()
	<-drv.entered
	removed := make(chan struct{})
	go func() { defer close(removed); h.removeSession(sess.id) }()
	time.Sleep(50 * time.Millisecond)
	close(drv.release)
	<-posted
	<-removed

	drv.mu.Lock()
	mode := drv.lastMode
	drv.mu.Unlock()
	if mode.Width != 1280 || mode.Height != 800 {
		t.Fatalf("resolution left at %+v", mode)
	}
	h.mu.Lock()
	active, muted := h.activeDispID, h.hostMuted
	h.mu.Unlock()
	if active != "1" || drv.virtual {
		t.Fatalf("active display must fall back after the virtual display is gone, got %q", active)
	}
	if !muted {
		t.Fatal("failed unmute must be remembered for retry")
	}
	drv.recMu.Lock()
	drv.muteFails = false
	drv.recMu.Unlock()
	h.Stop()
	if drv.mutedState.Load() {
		t.Fatal("mute must be restored on stop")
	}
}

func TestHeldInputsAreReleasedPerViewer(t *testing.T) {
	drv := &secDriver{mockRTCRemoteDriver: &mockRTCRemoteDriver{}}
	h := newSecHost(t, drv)
	ctx := context.Background()
	a, err := h.AddExternalWebSession(ctx, "a", func(any) {}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.AddExternalWebSession(ctx, "b", func(any) {}, nil); err != nil {
		t.Fatal(err)
	}
	send := func(raw string) { h.handleControlMessage(ctx, a, []byte(raw), func(any) {}) }
	send(`{"type":"key","ev":"down","code":"ShiftLeft"}`)
	send(`{"type":"key","ev":"down","code":"KeyA"}`)
	send(`{"type":"key","ev":"up","code":"KeyA"}`)
	send(`{"type":"mouse","ev":"down","btn":2,"nx":0.5,"ny":0.5}`)
	drv.recMu.Lock()
	drv.events = nil
	drv.recMu.Unlock()

	h.removeSession(a.id) // b 仍在线,不会触发 ReleaseAllInputs
	if !drv.has("key:up:ShiftLeft") || !drv.has("mouse:up:2") || drv.has("key:up:KeyA") {
		t.Fatalf("unexpected release events: %v", drv.events)
	}
	send(`{"type":"key","ev":"down","code":"KeyZ"}`)
	if drv.has("key:down:KeyZ") {
		t.Fatal("input after disconnect must be ignored")
	}
}

func TestWebSessionIsReapedWhenPeerIsGone(t *testing.T) {
	prev := webPeerGoneTimeout
	webPeerGoneTimeout = 150 * time.Millisecond
	defer func() { webPeerGoneTimeout = prev }()
	h := newSecHost(t, &mockRTCRemoteDriver{})
	sess, err := h.AddExternalWebSession(context.Background(), "web", func(any) {}, nil)
	if err != nil {
		t.Fatal(err)
	}
	closed := make(chan struct{})
	ws := &hostWebDirectSession{sid: "w1", host: h.nativeRemoteHost, sess: sess, authed: true, onClose: func(string) { close(closed) }}
	go ws.reapWhenPeerGone(sess)
	select {
	case <-closed:
	case <-time.After(3 * time.Second):
		t.Fatal("web session leaked after signaling was lost")
	}
	if n := len(h.sessionIDs()); n != 0 {
		t.Fatalf("expected capture session removed, %d left", n)
	}
}
