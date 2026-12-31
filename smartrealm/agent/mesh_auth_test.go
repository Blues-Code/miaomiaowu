package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const (
	testMeshHostIP   = "100.64.0.1"
	testMeshViewerIP = "100.64.0.9"
	testMeshHostID   = "host-device-0001"
	testMeshViewerID = "viewer-device-0002"
)

// meshPeerFixture is a host MeshManager plus the key of one same-account viewer device.
type meshPeerFixture struct {
	mm   *MeshManager
	h    http.Handler
	priv ed25519.PrivateKey
}

func newMeshPeerFixture(t *testing.T, home string, cfg *AgentConfig) *meshPeerFixture {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	cfg.DeviceID = testMeshHostID
	mm := newMeshManager(filepath.Join(home, "config.json"), cfg)
	mm.selfIP = testMeshHostIP
	mm.SetPeerKeyLookup(func(id string) (ed25519.PublicKey, bool) { return pub, id == testMeshViewerID })
	return &meshPeerFixture{mm: mm, h: mm.newMeshServiceHTTPHandler(), priv: priv}
}

func (f *meshPeerFixture) nonce(t *testing.T, peerIP string) string {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/mesh/challenge", nil)
	req.RemoteAddr = peerIP + ":1000"
	req.Header.Set(meshAuthHeaderClient, "1")
	rec := httptest.NewRecorder()
	f.h.ServeHTTP(rec, req)
	var ch meshChallengePayload
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &ch) != nil || ch.DeviceID != testMeshHostID || ch.Nonce == "" {
		t.Fatalf("challenge failed: %d %s", rec.Code, rec.Body.String())
	}
	return ch.Nonce
}

// authorize adds a valid same-account proof for action to req.
func (f *meshPeerFixture) authorize(t *testing.T, req *http.Request, action string) *http.Request {
	t.Helper()
	ip, _, _ := net.SplitHostPort(req.RemoteAddr)
	n := f.nonce(t, ip)
	f.sign(req, n, meshProofMessage(action, testMeshHostID, testMeshHostIP, testMeshViewerID, ip, n))
	return req
}

func (f *meshPeerFixture) sign(req *http.Request, nonce string, msg []byte) {
	req.Header.Set(meshAuthHeaderClient, "1")
	req.Header.Set(meshAuthHeaderDevice, testMeshViewerID)
	req.Header.Set(meshAuthHeaderNonce, nonce)
	req.Header.Set(meshAuthHeaderSignature, base64.StdEncoding.EncodeToString(ed25519.Sign(f.priv, msg)))
}

func (f *meshPeerFixture) do(req *http.Request) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	f.h.ServeHTTP(rec, req)
	return rec
}

func meshReq(path string) *http.Request {
	req := httptest.NewRequest(http.MethodPost, path, strings.NewReader("x"))
	req.RemoteAddr = testMeshViewerIP + ":2000"
	return req
}

func TestMeshSensitiveServicesRequireSameAccountProof(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	f := newMeshPeerFixture(t, home, &AgentConfig{})
	good := func(ip, n string) []byte {
		return meshProofMessage(meshActionTerminal, testMeshHostID, testMeshHostIP, testMeshViewerID, ip, n)
	}

	cases := map[string]struct {
		prep func(*http.Request)
		want string
	}{
		"old client without proof": {func(*http.Request) {}, "版本过旧"},
		"made-up nonce": {func(r *http.Request) {
			f.sign(r, "deadbeef", good(testMeshViewerIP, "deadbeef"))
		}, "已过期"},
		"nonce issued to another peer": {func(r *http.Request) {
			n := f.nonce(t, "100.64.0.77")
			f.sign(r, n, good(testMeshViewerIP, n))
		}, "已过期"},
		"proof for the other service": {func(r *http.Request) {
			n := f.nonce(t, testMeshViewerIP)
			f.sign(r, n, meshProofMessage(meshActionDrop, testMeshHostID, testMeshHostIP, testMeshViewerID, testMeshViewerIP, n))
		}, "签名校验失败"},
		"relayed proof signed for another host address": {func(r *http.Request) {
			n := f.nonce(t, testMeshViewerIP)
			f.sign(r, n, meshProofMessage(meshActionTerminal, testMeshHostID, "100.64.0.66", testMeshViewerID, testMeshViewerIP, n))
		}, "签名校验失败"},
		"device outside the account": {func(r *http.Request) {
			f.authorize(t, r, meshActionTerminal)
			r.Header.Set(meshAuthHeaderDevice, "stranger")
		}, "同账号设备列表"},
		"browser page": {func(r *http.Request) {
			f.authorize(t, r, meshActionTerminal)
			r.Header.Set("Origin", "https://evil.example")
		}, "网页"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			r := meshReq("/mesh/term-ticket")
			tc.prep(r)
			rec := f.do(r)
			var body struct {
				OK     bool   `json:"ok"`
				Error  string `json:"error"`
				Ticket string `json:"ticket"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
				t.Fatal(err)
			}
			if rec.Code != http.StatusForbidden || body.OK || body.Ticket != "" || !strings.Contains(body.Error, tc.want) {
				t.Fatalf("got %d %s, want refusal containing %q", rec.Code, rec.Body.String(), tc.want)
			}
		})
	}

	ok := f.authorize(t, meshReq("/mesh/term-ticket"), meshActionTerminal)
	replay := ok.Header.Clone()
	if rec := f.do(ok); rec.Code != http.StatusOK {
		t.Fatalf("valid proof refused: %d %s", rec.Code, rec.Body.String())
	}
	r := meshReq("/mesh/term-ticket")
	r.Header = replay
	if rec := f.do(r); rec.Code != http.StatusForbidden {
		t.Fatal("a proof must be single-use")
	}

	// Known different tailnet user on the official mesh is refused even with a valid signature.
	f.mm.whoIsFn = func(string) (bool, bool) { return false, true }
	if rec := f.do(f.authorize(t, meshReq("/mesh/term-ticket"), meshActionTerminal)); rec.Code != http.StatusForbidden {
		t.Fatal("tailnet user mismatch must be refused")
	}
}

func TestMeshNewIdentityRequiresFreshTrust(t *testing.T) {
	useTempDataDir(t)
	cfg := &AgentConfig{CustomMeshControlURL: "https://mesh.example", MeshTrustSelfHostedUser: true}
	m := &MeshManager{cfg: cfg}
	m.ResetCustomMeshState()
	if m.TrustSelfHostedUser() {
		t.Fatal("重新注册节点不能继承原网络的同用户信任")
	}
}

func TestMeshSelfHostedNeedsExplicitOptIn(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	cfg := &AgentConfig{CustomMeshControlURL: "https://hs.example", CustomMeshAuthKey: "k"}
	if !cfg.HasCustomMesh() {
		t.Fatal("fixture must describe a self-hosted mesh")
	}
	f := newMeshPeerFixture(t, home, cfg)
	f.mm.SetPeerKeyLookup(nil) // no SmartRealm account list exists here
	same, known := true, true
	f.mm.whoIsFn = func(string) (bool, bool) { return same, known }
	code := func() (int, string) {
		rec := f.do(f.authorize(t, meshReq("/mesh/term-ticket"), meshActionTerminal))
		return rec.Code, rec.Body.String()
	}
	if c, b := code(); c != http.StatusForbidden || !strings.Contains(b, "信任组网内同一用户") {
		t.Fatalf("must fail closed and explain the opt-in: %d %s", c, b)
	}
	on := true
	if err := f.mm.ApplySettings(nil, &on); err != nil {
		t.Fatal(err)
	}
	if c, b := code(); c != http.StatusOK {
		t.Fatalf("opted-in same user refused: %d %s", c, b)
	}
	if same = false; true {
		if c, _ := code(); c != http.StatusForbidden {
			t.Fatal("different user accepted")
		}
	}
	if same, known = true, false; true {
		if c, _ := code(); c != http.StatusForbidden {
			t.Fatal("unknown user accepted")
		}
	}
	if cfg.CustomMeshControlURL = ""; true { // the opt-in must not weaken the official mesh
		same, known = true, true
		if c, _ := code(); c != http.StatusForbidden {
			t.Fatal("opt-in must only apply to self-hosted meshes")
		}
	}
}

func TestMeshTerminalSwitchOffRefusesAndDropsSessions(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	f := newMeshPeerFixture(t, home, &AgentConfig{})
	ticket := f.mm.issueTermTicket(testMeshViewerIP)
	a, b := net.Pipe()
	defer b.Close()
	ss := f.mm.ensureServiceState()
	ss.sshConns[a] = struct{}{}
	off := false
	if err := f.mm.ApplySettings(&off, nil); err != nil {
		t.Fatal(err)
	}
	if f.mm.consumeTermTicket(testMeshViewerIP, meshTermTicketPrefix+ticket) {
		t.Fatal("outstanding ticket survived")
	}
	_ = b.SetReadDeadline(time.Now().Add(time.Second))
	if _, err := b.Read(make([]byte, 1)); err != io.EOF {
		t.Fatalf("live session not closed: %v", err)
	}
	if rec := f.do(f.authorize(t, meshReq("/mesh/term-ticket"), meshActionTerminal)); rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "关闭免密终端") {
		t.Fatalf("disabled terminal answered %d %s", rec.Code, rec.Body.String())
	}
	saved, err := loadConfig(f.mm.cfgPath)
	if err == nil && !saved.MeshTerminalDisabled {
		t.Fatal("setting not persisted")
	}
}

func TestMeshForwardOnlyExplicitlySharedPorts(t *testing.T) {
	mm := newMeshManager(filepath.Join(t.TempDir(), "config.json"), &AgentConfig{MeshSharedPorts: []meshSharedPort{{Port: 22}, {Port: 3000}, {Port: 28932}}})
	for port, want := range map[uint16]bool{22: true, 3000: true, 28932: false, 28931: false, 6379: false, 5432: false, 3389: false, 80: false} {
		if got := mm.isDynamicSharedPort(port); got != want {
			t.Errorf("port %d forwarded=%v, want %v", port, got, want)
		}
	}
}

func TestMeshDropDestinationConfined(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	mm := newMeshManager(filepath.Join(home, "config.json"), &AgentConfig{})
	for _, d := range []string{"Downloads", "Desktop", ".ssh", "Projects"} {
		if err := os.MkdirAll(filepath.Join(home, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(filepath.Join(home, "Projects"), filepath.Join(home, "Desktop", "link")); err != nil {
		t.Skip(err)
	}
	for dest, ok := range map[string]bool{
		"": true, "default": true, "desktop": true, "downloads": true,
		"custom:~/Desktop/work": true, "custom:Downloads/a/b": true, "custom:" + filepath.Join(home, "Downloads"): true,
		"custom:~": false, "custom:~/Projects": false, "custom:~/.ssh": false, "custom:/etc/evil": false,
		"custom:~/Desktop/../.config": false, "custom:~/Desktop/link/x": false, "custom:~/Downloads/.git/hooks": false,
		"custom:~/Library/LaunchAgents": false, `custom:\\host\share`: false,
	} {
		if got, err := mm.resolveDropTargetDir(dest); (err == nil) != ok {
			t.Errorf("dest %q -> %q err=%v, want allowed=%v", dest, got, err, ok)
		}
	}
	mm.cfg.MeshDropDir = home
	if got, err := mm.resolveDropTargetDir("custom:~/Projects"); err == nil {
		t.Errorf("home as inbox opened the whole home: %q", got)
	}
}

// End to end over real HTTP: an old sender streams immediately and must still see the Chinese reason.
func TestMeshDropRefusalReachesOldSender(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	f := newMeshPeerFixture(t, home, &AgentConfig{})
	srv := httptest.NewServer(f.h)
	defer srv.Close()
	resp, err := http.Post(srv.URL+"/mesh/drop?name=a.bin", "application/octet-stream", bytes.NewReader(make([]byte, 12<<20)))
	if err != nil {
		t.Fatalf("sender saw a connection error instead of the reason: %v", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusForbidden || !strings.Contains(string(body), "请把发起端升级") {
		t.Fatalf("got %d %q", resp.StatusCode, body)
	}
	if _, err := os.Stat(filepath.Join(home, "Downloads", "SmartRealm", "a.bin")); err == nil {
		t.Fatal("refused file was written")
	}
}

type rewriteTransport struct{ target string }

func (rt rewriteTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	r.URL.Host = rt.target
	return http.DefaultTransport.RoundTrip(r)
}

func TestMeshClientProofMatchesHostAndOldHostNeedsNone(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	f := newMeshPeerFixture(t, home, &AgentConfig{})
	viewer := newMeshManager(filepath.Join(home, "v.json"), &AgentConfig{DeviceID: testMeshViewerID, PrivateKey: base64.StdEncoding.EncodeToString(f.priv)})
	viewer.selfIP = testMeshViewerIP
	host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.RemoteAddr = testMeshViewerIP + ":3000"
		f.h.ServeHTTP(w, r)
	}))
	defer host.Close()
	cli := &http.Client{Transport: rewriteTransport{strings.TrimPrefix(host.URL, "http://")}}
	hdr, err := viewer.meshProofHeaders(context.Background(), cli, testMeshHostIP, meshActionTerminal)
	if err != nil {
		t.Fatal(err)
	}
	r := meshReq("/mesh/term-ticket")
	r.Header = hdr
	if rec := f.do(r); rec.Code != http.StatusOK {
		t.Fatalf("host refused the real client proof: %s", rec.Body.String())
	}

	old := httptest.NewServer(http.NotFoundHandler())
	defer old.Close()
	cli = &http.Client{Transport: rewriteTransport{strings.TrimPrefix(old.URL, "http://")}}
	if hdr, err = viewer.meshProofHeaders(context.Background(), cli, testMeshHostIP, meshActionDrop); err != nil || hdr.Get(meshAuthHeaderSignature) != "" {
		t.Fatalf("older hosts must stay reachable without a proof: %v %v", hdr, err)
	}
}
