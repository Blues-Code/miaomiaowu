package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestSharedFilesStayInSync(t *testing.T) {
	for _, name := range []string{"host_identity.go", "client_limits.go"} {
		a, errA := os.ReadFile(filepath.Join("..", "signal", name))
		b, errB := os.ReadFile(filepath.Join("..", "relay", name))
		if errA != nil || errB != nil {
			t.Skipf("sibling module not available: %v %v", errA, errB)
		}
		if !bytes.Equal(a, b) {
			t.Fatalf("%s differs between signal and relay", name)
		}
	}
}

func newTestKey(t *testing.T) (ed25519.PublicKey, ed25519.PrivateKey) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return pub, priv
}

func TestBindingStoreClaimRules(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state", "bindings.json")
	s, err := newBindingStore(path, "")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	s.now = func() time.Time { return now }
	keyA, _ := newTestKey(t)
	keyB, _ := newTestKey(t)
	claim := func(code string, pub ed25519.PublicKey, secret string) error {
		_, err := s.claim(code, pub, secret, "ip", true)
		return err
	}

	// 旧客户端可登记从未绑定过密钥的设备码,之后他人不能凭别的 secret 抢占
	if err := claim("AAAA0001", nil, "legacy-secret-1"); err != nil {
		t.Fatalf("legacy first claim: %v", err)
	}
	if err := claim("AAAA0001", nil, "attacker-secret"); !errors.Is(err, errHostCodeConflict) {
		t.Fatalf("legacy squat must conflict, got %v", err)
	}
	if err := claim("AAAA0001", keyB, "attacker-secret"); !errors.Is(err, errHostCodeConflict) {
		t.Fatalf("signed squat of a legacy code must conflict, got %v", err)
	}
	// 同一设备升级后凭原 secret 平滑换成密钥绑定,此后旧方式永久失效
	if err := claim("AAAA0001", keyA, "legacy-secret-1"); err != nil {
		t.Fatalf("legacy -> signed upgrade: %v", err)
	}
	now = now.Add(400 * 24 * time.Hour)
	if err := claim("AAAA0001", nil, "legacy-secret-1"); !errors.Is(err, errHostNeedsProof) {
		t.Fatalf("bound code must always need a signature, got %v", err)
	}
	if err := claim("AAAA0001", keyA, "x"); err != nil {
		t.Fatalf("owner key after long idle: %v", err)
	}

	// 其他密钥只有在绑定密钥长期离线后才能改绑
	now = now.Add(keyBindingIdleExpiry - time.Hour)
	if err := claim("AAAA0001", keyB, "x"); !errors.Is(err, errHostCodeConflict) {
		t.Fatalf("foreign key must conflict before idle expiry, got %v", err)
	}
	now = now.Add(2 * time.Hour)
	if err := claim("AAAA0001", keyB, "x"); err != nil {
		t.Fatalf("foreign key after idle expiry: %v", err)
	}

	// 重启后绑定仍然有效
	if err := s.flush(); err != nil {
		t.Fatal(err)
	}
	s2, err := newBindingStore(path, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s2.claim("AAAA0001", nil, "legacy-secret-1", "ip", false); !errors.Is(err, errHostNeedsProof) {
		t.Fatalf("binding must survive restart, got %v", err)
	}
	if found, err := s2.unbind("AAAA0001"); err != nil || !found {
		t.Fatalf("unbind: found=%v err=%v", found, err)
	}

	// 损坏的状态文件必须报错,不能静默当作空表
	if err := os.WriteFile(path, []byte("{broken"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := newBindingStore(path, ""); err == nil {
		t.Fatal("corrupt bindings file must be rejected")
	}
}

func TestBindingStoreRegistryOverridesSquatter(t *testing.T) {
	reg := filepath.Join(t.TempDir(), "devices.json")
	owner, _ := newTestKey(t)
	squatter, _ := newTestKey(t)
	s, err := newBindingStore("", reg)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	s.now = func() time.Time { return now }
	if trusted, err := s.claim("ABCD1234", squatter, "x", "ip", true); err != nil || trusted {
		t.Fatalf("unregistered key: trusted=%v err=%v", trusted, err)
	}
	raw, _ := json.Marshal(map[string]any{"abcd1234-0000-4000-8000-000000000000": map[string]string{"public": encodeHostKey(owner)}})
	if err := os.WriteFile(reg, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	now = now.Add(registryCheckInterval)
	if trusted, err := s.claim("ABCD1234", owner, "x", "ip", true); err != nil || !trusted {
		t.Fatalf("registered owner must displace squatter: trusted=%v err=%v", trusted, err)
	}
	if _, err := s.claim("ABCD1234", squatter, "x", "ip", true); !errors.Is(err, errHostCodeConflict) {
		t.Fatalf("squatter must be rejected, got %v", err)
	}
}

func TestBindingStorePerIPQuota(t *testing.T) {
	s, _ := newBindingStore("", "")
	for i := 0; i < maxNewBindingsPerIP; i++ {
		if _, err := s.claim("Q"+strings.Repeat("0", 5)+string(rune('A'+i/26))+string(rune('A'+i%26)), nil, "secret-secret", "ip", true); err != nil {
			t.Fatalf("claim %d: %v", i, err)
		}
	}
	if _, err := s.claim("ZZZZZZZZ", nil, "secret-secret", "ip", true); !errors.Is(err, errHostBindQuota) {
		t.Fatalf("expected quota error, got %v", err)
	}
	if _, err := s.claim("ZZZZZZZZ", nil, "secret-secret", "other", true); err != nil {
		t.Fatalf("other address must not be affected: %v", err)
	}
}

func dialTestHost(ctx context.Context, wsURL, code string, pub ed25519.PublicKey, priv ed25519.PrivateKey, audience, secret string) (*websocket.Conn, hostProofMsg, *http.Response, error) {
	hdr := http.Header{"X-SR-Secret": []string{secret}}
	if pub != nil {
		hdr.Set(hostKeyHeader, encodeHostKey(pub))
	}
	c, resp, err := websocket.Dial(ctx, wsURL+"/ws?role=host&code="+code, &websocket.DialOptions{HTTPHeader: hdr})
	if err != nil {
		return nil, hostProofMsg{}, resp, err
	}
	read := func() (m hostProofMsg, err error) {
		_, raw, err := c.Read(ctx)
		if err == nil {
			err = json.Unmarshal(raw, &m)
		}
		return m, err
	}
	m, err := read()
	if err == nil && m.Type == "challenge" {
		sig := ed25519.Sign(priv, hostProofMessage(audience, code, m.Nonce, encodeHostKey(pub)))
		raw, _ := json.Marshal(hostProofMsg{Type: "host_proof", Audience: audience, Signature: base64.StdEncoding.EncodeToString(sig)})
		if err = c.Write(ctx, websocket.MessageText, raw); err == nil {
			m, err = read()
		}
	}
	return c, m, resp, err
}

func TestHostRegistrationRequiresKeyProof(t *testing.T) {
	hub := newSignalHub(nil, "turn:turn.example.test:3478", "turn-secret")
	hub.publicHosts = parsePublicHosts("signal.example.test")
	ts := httptest.NewServer(hub.routes())
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	pub, priv := newTestKey(t)
	_, otherPriv := newTestKey(t)
	const aud, secret = "signal.example.test", "host-secret-123456"

	// 冒用公钥(没有对应私钥)、以及为其他服务器签的名都必须失败
	for name, tc := range map[string]struct {
		key ed25519.PrivateKey
		aud string
	}{"wrong key": {otherPriv, aud}, "other audience": {priv, "evil.example.test"}} {
		c, m, _, err := dialTestHost(ctx, wsURL, "E940A61B", pub, tc.key, tc.aud, secret)
		if err != nil || m.Type != "error" {
			t.Fatalf("%s: expected rejection, got %+v err=%v", name, m, err)
		}
		_ = c.CloseNow()
	}

	c, m, _, err := dialTestHost(ctx, wsURL, "E940A61B", pub, priv, aud, secret)
	if err != nil || m.Type != "registered" {
		t.Fatalf("signed host: %+v err=%v", m, err)
	}
	_ = c.CloseNow()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		hub.mu.Lock()
		n := len(hub.hosts)
		hub.mu.Unlock()
		if n == 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	// 设备离线后,抢注者无论带不带签名都拿不到这个设备码
	pub2, priv2 := newTestKey(t)
	for name, tc := range map[string]struct {
		pub  ed25519.PublicKey
		priv ed25519.PrivateKey
	}{"unsigned": {nil, nil}, "foreign key": {pub2, priv2}} {
		_, _, resp, err := dialTestHost(ctx, wsURL, "E940A61B", tc.pub, tc.priv, aud, secret)
		if err == nil || resp == nil || resp.StatusCode != http.StatusConflict {
			t.Fatalf("%s squat must get 409, got resp=%v err=%v", name, resp, err)
		}
	}
}

func TestTURNCredentialsOnlyForVerifiedHosts(t *testing.T) {
	hub := newSignalHub(nil, "turn:turn.example.test:3478", "turn-secret")
	ts := httptest.NewServer(hub.routes())
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	readRaw := func(c *websocket.Conn) string {
		_, raw, err := c.Read(ctx)
		if err != nil {
			t.Fatal(err)
		}
		return string(raw)
	}
	pub, priv := newTestKey(t)
	for code, signed := range map[string]bool{"AAAA1111": false, "BBBB2222": true} {
		var hp ed25519.PublicKey
		if signed {
			hp = pub
		}
		host, m, _, err := dialTestHost(ctx, wsURL, code, hp, priv, "x", "host-secret-123456")
		if err != nil || m.Type != "registered" {
			t.Fatalf("register %s: %+v %v", code, m, err)
		}
		defer host.CloseNow()
		viewer, _, err := websocket.Dial(ctx, wsURL+"/ws?role=viewer&target="+code, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer viewer.CloseNow()
		if raw := readRaw(viewer); !strings.Contains(raw, "session_ready") || strings.Contains(raw, "turn:") {
			t.Fatalf("viewer must not receive TURN credentials before auth: %s", raw)
		}
		if raw := readRaw(host); !strings.Contains(raw, "incoming") || strings.Contains(raw, "turn:") != signed {
			t.Fatalf("host signed=%v TURN mismatch: %s", signed, raw)
		}
	}
}

func TestPerIPConcurrencyCaps(t *testing.T) {
	hub := newSignalHub(nil, "", "")
	hub.maxPerIP = 2
	ts := httptest.NewServer(hub.routes())
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var hosts []*websocket.Conn
	for _, code := range []string{"AAAA1111", "BBBB2222"} {
		c, m, _, err := dialTestHost(ctx, wsURL, code, nil, nil, "", "host-secret-123456")
		if err != nil || m.Type != "registered" {
			t.Fatalf("register: %+v %v", m, err)
		}
		hosts = append(hosts, c)
	}
	if _, _, resp, err := dialTestHost(ctx, wsURL, "CCCC3333", nil, nil, "", "host-secret-123456"); err == nil || resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("third host from one IP must get 429, got %v %v", resp, err)
	}
	// 释放后名额必须归还
	_ = hosts[0].CloseNow()
	ok := false
	for i := 0; i < 50 && !ok; i++ {
		c, m, _, err := dialTestHost(ctx, wsURL, "CCCC3333", nil, nil, "", "host-secret-123456")
		if ok = err == nil && m.Type == "registered"; ok {
			defer c.CloseNow()
		} else {
			time.Sleep(20 * time.Millisecond)
		}
	}
	if !ok {
		t.Fatal("slot was not released after disconnect")
	}
	// 会话上限 = maxPerIP/2 = 1
	v1, _, err := websocket.Dial(ctx, wsURL+"/ws?role=viewer&target=BBBB2222", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer v1.CloseNow()
	if _, raw, err := v1.Read(ctx); err != nil || !strings.Contains(string(raw), "session_ready") {
		t.Fatalf("first viewer: %s %v", raw, err)
	}
	v2, _, err := websocket.Dial(ctx, wsURL+"/ws?role=viewer&target=BBBB2222", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer v2.CloseNow()
	if _, raw, err := v2.Read(ctx); err != nil || !strings.Contains(string(raw), `"error"`) {
		t.Fatalf("second viewer must be refused: %s %v", raw, err)
	}
}

func TestClientIPPrefersForwardedForOverSpoofableRealIP(t *testing.T) {
	hub := newSignalHub(nil, "", "")
	r := httptest.NewRequest("GET", "/ws", nil)
	r.RemoteAddr = "127.0.0.1:1"
	r.Header.Set("X-Real-IP", "1.2.3.4") // 客户端伪造,Caddy 默认原样透传
	r.Header.Add("X-Forwarded-For", "9.9.9.9")
	r.Header.Add("X-Forwarded-For", "203.0.113.9") // 代理追加的真实地址
	if got := hub.clientIP(r); got != "203.0.113.9" {
		t.Fatalf("got %q", got)
	}
	if a, b := ipBucket("2001:db8:1:2::1"), ipBucket("2001:db8:1:2:ffff::9"); a != b {
		t.Fatalf("same /64 must share a bucket: %q %q", a, b)
	}
}

// 旧客户端连续 14 天没有在线后自动停用,不需要管理员记得改配置。
func TestUnsignedHostsAreRefusedOnceUnused(t *testing.T) {
	path := filepath.Join(t.TempDir(), "bindings.json")
	open := func() *bindingStore {
		t.Helper()
		s, err := newBindingStore(path, "")
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	now := time.Now()
	s := open()
	clock := func() time.Time { return now }
	s.now = clock
	claim := func(code string, pub ed25519.PublicKey) error {
		_, err := s.claim(code, pub, "secret-"+code, "ip", true)
		return err
	}
	key, _ := newTestKey(t)
	const day = 24 * time.Hour

	now = now.Add(13 * day)
	if err := claim("AAAA0001", nil); err != nil {
		t.Fatalf("legacy host within the grace period: %v", err)
	}
	now = now.Add(13 * day)
	s.touch("AAAA0001") // 一直在线也算
	now = now.Add(13 * day)
	if err := claim("AAAA0002", nil); err != nil {
		t.Fatalf("legacy hosts are still in use: %v", err)
	}
	if err := claim("BBBB0001", key); err != nil {
		t.Fatal(err)
	}
	if err := s.flush(); err != nil {
		t.Fatal(err)
	}
	now = now.Add(15 * day)
	s = open() // 重启不重新计时
	s.now = clock
	s.touch("BBBB0001") // 新客户端在线不影响
	for _, code := range []string{"AAAA0002", "CCCC0001"} {
		if err := claim(code, nil); !errors.Is(err, errHostUnsignedOff) {
			t.Fatalf("%s: legacy host must be refused, got %v", code, err)
		}
	}
	if err := claim("BBBB0001", key); err != nil {
		t.Fatalf("signed host: %v", err)
	}
	s.allowUnsigned = true
	if err := claim("CCCC0001", nil); err != nil {
		t.Fatalf("explicit opt-out: %v", err)
	}
}
