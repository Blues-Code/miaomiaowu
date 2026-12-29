package main

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/gtank/ristretto255"
	"github.com/pion/webrtc/v4"
)

func unhex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(strings.Join(strings.Fields(s), ""))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func testScalar(t *testing.T, s string) *ristretto255.Scalar {
	t.Helper()
	sc, err := ristretto255.NewScalar().SetCanonicalBytes(unhex(t, s))
	if err != nil {
		t.Fatal(err)
	}
	return sc
}

// draft-irtf-cfrg-cpace-17 附录 B.3(ristretto255 + SHA-512)。
func TestCPaceDraftVectors(t *testing.T) {
	prs, ci := []byte("Password"), unhex(t, "6f630b425f726573706f6e6465720b415f696e69746961746f72")
	sid := unhex(t, "7e4b4791d6a8ef019b936c79fb7f2c57")
	if gs := cpaceGeneratorString(prs, ci, sid); len(gs) != 172 {
		t.Fatalf("generator string length %d", len(gs))
	}
	g := cpaceGenerator(prs, ci, sid)
	eq := func(what string, got []byte, want string) {
		t.Helper()
		if !bytes.Equal(got, unhex(t, want)) {
			t.Fatalf("%s = %x", what, got)
		}
	}
	eq("g", g.Bytes(), "a6fc82c3b8968fbb2e06fee81ca858586dea50d248f0c7ca6a18b0902a30b36b")
	ya := testScalar(t, "da3d23700a9e5699258aef94dc060dfda5ebb61f02a5ea77fad53f4ff0976d08")
	yb := testScalar(t, "d2316b454718c35362d83d69df6320f38578ed5984651435e2949762d900b80d")
	Ya := ristretto255.NewElement().ScalarMult(ya, g).Bytes()
	Yb := ristretto255.NewElement().ScalarMult(yb, g).Bytes()
	eq("Ya", Ya, "d40fb265a7abeaee7939d91a585fe59f7053f982c296ec413c624c669308f87a")
	eq("Yb", Yb, "08bcf6e9777a9c313a3db6daa510f2d398403319c2341bd506a92e672eb7e307")
	for _, p := range []struct {
		y *ristretto255.Scalar
		x []byte
	}{{ya, Yb}, {yb, Ya}} {
		k, err := cpaceMulVfy(p.y, p.x)
		if err != nil {
			t.Fatal(err)
		}
		eq("K", k, "e22b1ef7788f661478f3cddd4c600774fc0f41e6b711569190ff88fa0e607e09")
		eq("ISK", cpaceISK(sid, k, Ya, []byte("ADa"), Yb, []byte("ADb")),
			"4c5469a16b2364c4b944ebc1a79e51d1674ad47db26e8718154f59faebfaa52d8346f30aa58377117eb20d527f2cbc5c76381f7fd372e89df8239f87f2e02ed1")
	}
	// B.3.11:无效编码与单位元必须中止
	for _, bad := range []string{"2b3c6b8c4f3800e7aef6864025b4ed79bd599117e427c41bd47d93d654b4a51c", strings.Repeat("00", 32)} {
		if _, err := cpaceMulVfy(ya, unhex(t, bad)); err == nil {
			t.Fatalf("accepted invalid share %s", bad)
		}
	}
	if long := cpacePrependLen(make([]byte, 128)); long[0] != 0x80 || long[1] != 1 || len(long) != 130 {
		t.Fatalf("LEB128 length encoding is wrong: %x", long[:2])
	}
}

var updatePAKEVectors = flag.Bool("update-pake-vectors", false, "重新生成 testdata/remote_pake_vectors.json")

// pakeVectors 由 Go 生成,浏览器端实现(remote-pake.ts)的测试读取同一文件,保证两端一致。
type pakeVectors struct {
	Hello      pakeHello  `json:"hello"`
	Offer      pakeOffer  `json:"offer"`
	Code       string     `json:"code"`
	DeviceCode string     `json:"deviceCode"`
	Channel    string     `json:"channel"`
	ScalarTemp string     `json:"scalarTemp"`
	ScalarPerm string     `json:"scalarPerm"`
	Reply      pakeReply  `json:"reply"`
	ResultTemp pakeResult `json:"resultTemp"`
	ResultPerm pakeResult `json:"resultPerm"`
	ISKTemp    string     `json:"iskTemp"`
	OfferMAC   string     `json:"offerMac"`  // ("offer-sdp", "auto")
	AnswerMAC  string     `json:"answerMac"` // ("offer-sdp", "answer-sdp", "h264")
	HostFrames []string   `json:"hostFrames"`
	ViewFrame  string     `json:"viewerFrame"` // 文本帧 {"type":"ping"}

	Ticket struct {
		DeviceID     string         `json:"deviceId"`
		Nonce        string         `json:"nonce"`
		ViewerSecret string         `json:"viewerSecret"` // hex
		ViewerKey    string         `json:"viewerKey"`
		HostKey      string         `json:"hostKey"`
		Proof        webTicketProof `json:"proof"`
		OfferMAC     string         `json:"offerMac"` // ("offer-sdp", "auto")
	} `json:"ticket"`
}

func TestPAKESharedVectors(t *testing.T) {
	path := filepath.Join("testdata", "remote_pake_vectors.json")
	const (
		scalarA = "da3d23700a9e5699258aef94dc060dfda5ebb61f02a5ea77fad53f4ff0976d08"
		scalarB = "d2316b454718c35362d83d69df6320f38578ed5984651435e2949762d900b80d"
	)
	v := pakeVectors{
		Hello: pakeHello{Version: 1, Nonce: pakeEncode(bytes.Repeat([]byte{7}, 32))},
		Offer: pakeOffer{Version: 1, Nonce: pakeEncode(bytes.Repeat([]byte{9}, 32)), Salt: "00112233445566778899aabbccddeeff"},
		Code:  " abc234 ", DeviceCode: "E940A61B", Channel: "sid-vector", ScalarTemp: scalarB, ScalarPerm: scalarA,
	}
	sid := append(bytes.Repeat([]byte{7}, 32), bytes.Repeat([]byte{9}, 32)...)
	side := func(kind string, prs []byte, scalar string) pakeHostSide {
		y := testScalar(t, scalar)
		g := cpaceGenerator(prs, pakeCI(kind, pakeChannelWeb, v.DeviceCode, []byte(v.Channel)), sid)
		return pakeHostSide{y: y, ya: ristretto255.NewElement().ScalarMult(y, g).Bytes()}
	}
	temp := side(pakeKindTemp, pakeTempPRS("ABC234"), scalarA)
	perm := side(pakeKindPerm, pakePermPRS(hashPermPassword(v.Offer.Salt, "abc234")), scalarB)
	v.Offer.Temp, v.Offer.Perm = pakeEncode(temp.ya), pakeEncode(perm.ya)
	run, reply, err := answerPAKEOfferWith(v.Hello, v.Offer, v.Code, v.DeviceCode, pakeChannelWeb, []byte(v.Channel), testScalar(t, scalarB), testScalar(t, scalarA))
	if err != nil {
		t.Fatal(err)
	}
	v.Reply = reply
	iskT, ok1 := temp.check(sid, reply.Temp)
	iskP, ok2 := perm.check(sid, reply.Perm)
	if !ok1 || !ok2 {
		t.Fatal("host rejected its own vectors")
	}
	v.ISKTemp = hex.EncodeToString(iskT)
	v.ResultTemp = pakeResult{Kind: pakeKindTemp, Tag: pakeEncode(cpaceTag(iskT, sid, temp.ya, pakeHostAD))}
	v.ResultPerm = pakeResult{Kind: pakeKindPerm, Tag: pakeEncode(cpaceTag(iskP, sid, perm.ya, pakeHostAD))}
	if isk, ok := run.confirm(v.ResultTemp); !ok || !hmac.Equal(isk, iskT) {
		t.Fatal("viewer rejected temp confirmation")
	}
	if isk, ok := run.confirm(v.ResultPerm); !ok || !hmac.Equal(isk, iskP) {
		t.Fatal("viewer rejected perm confirmation")
	}
	sec, err := newPAKEWebSecure(iskT)
	if err != nil {
		t.Fatal(err)
	}
	v.OfferMAC = sec.offerMAC("offer-sdp", "auto")
	v.AnswerMAC = sec.answerMAC("offer-sdp", "answer-sdp", "h264")
	v.HostFrames = []string{
		pakeEncode(sec.sealer.sealLocked(relayFrameText, []byte(`{"type":"hello"}`))),
		pakeEncode(sec.sealer.sealLocked(relayFrameBinary, []byte{2, 1, 0, 255})),
	}
	view := &relaySealer{tx: sec.sealer.rx, rx: sec.sealer.tx}
	v.ViewFrame = pakeEncode(view.sealLocked(relayFrameText, []byte(`{"type":"ping"}`)))

	// 同账号票据
	viewerKey, _ := ecdh.X25519().NewPrivateKey(bytes.Repeat([]byte{3}, 32))
	hostEph, _ := ecdh.X25519().NewPrivateKey(bytes.Repeat([]byte{4}, 32))
	device := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{5}, 32))
	v.Ticket.DeviceID, v.Ticket.Nonce = "e940a61b-0000-4000-8000-000000000000", "ticket-nonce"
	v.Ticket.ViewerSecret = hex.EncodeToString(viewerKey.Bytes())
	v.Ticket.ViewerKey = pakeEncode(viewerKey.PublicKey().Bytes())
	v.Ticket.HostKey = pakeEncode(device.Public().(ed25519.PublicKey))
	rm := &RemoteManager{cfg: &AgentConfig{DeviceID: v.Ticket.DeviceID, PrivateKey: pakeEncode(device)}}
	tSec, proof, err := rm.webTicketSessionWith(webRemoteTicket{Nonce: v.Ticket.Nonce, ViewerKey: v.Ticket.ViewerKey}, v.Channel, hostEph)
	if err != nil {
		t.Fatal(err)
	}
	v.Ticket.Proof, v.Ticket.OfferMAC = proof, tSec.offerMAC("offer-sdp", "auto")

	got, _ := json.MarshalIndent(v, "", "  ")
	got = append(got, '\n')
	if *updatePAKEVectors {
		if err := os.WriteFile(path, got, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(got, want) {
		t.Fatalf("shared vectors changed (err=%v); 协议改动需同步 remote-pake.ts 并用 -update-pake-vectors 重新生成", err)
	}
}

// pakeWire 记录隧道上出现过的请求,用于确认验证码原文从未发出。
type pakeWire struct {
	h     http.Handler
	paths []string
	body  bytes.Buffer
}

func (p *pakeWire) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	p.paths = append(p.paths, r.URL.Path)
	p.body.Write(raw)
	r.Body = io.NopCloser(bytes.NewReader(raw))
	p.h.ServeHTTP(w, r)
}

func wireBridge(t *testing.T, srv *httptest.Server) (*httptest.Server, *pakeWire) {
	t.Helper()
	wire := &pakeWire{h: srv.Config.Handler}
	out := httptest.NewServer(wire)
	t.Cleanup(out.Close)
	return out, wire
}

func TestPAKELoginOverTunnel(t *testing.T) {
	f := newRemoteSecFixture(t)
	if err := f.rm.SetPermanentPassword(true, "Correct-Horse"); err != nil {
		t.Fatal(err)
	}
	p := newTestViewerManager(t)
	ctx := context.Background()
	binding := relayChannelBinding([]byte("t"))
	inner, sess := f.serveBridge(t, binding)
	srv, wire := wireBridge(t, inner)
	login := func(code string) (string, bool, error) {
		return p.authenticateWithCode(ctx, srv.Client(), testBridge(srv, binding), testHostCode, code, false)
	}

	if _, needCode, err := login("WRONG1"); err == nil || !needCode || !strings.Contains(err.Error(), "还可尝试 4 次") {
		t.Fatalf("wrong code: needCode=%v err=%v", needCode, err)
	}
	if _, _, err := login("correct-horse"); err == nil {
		t.Fatal("permanent password must stay case-sensitive")
	}
	if sess.authed {
		t.Fatal("failed attempts must not authenticate the tunnel")
	}
	path, _, err := login(" abc234 ")
	if err != nil || !strings.HasPrefix(path, "/t/") || !sess.authed {
		t.Fatalf("temp code login failed: %q %v", path, err)
	}
	if f.rm.CurrentTempCode() == "ABC234" {
		t.Fatal("temporary code must be burned after use")
	}
	if _, _, err := login("ABC234"); err == nil {
		t.Fatal("burned code must not work again")
	}
	rotated := f.rm.CurrentTempCode()
	if path, _, err = login("Correct-Horse"); err != nil || path == "" {
		t.Fatalf("permanent password login failed: %v", err)
	}
	if f.rm.CurrentTempCode() != rotated {
		t.Fatal("permanent password must not burn the temporary code")
	}
	if err := f.rm.SetPermanentPassword(false, ""); err != nil {
		t.Fatal(err)
	}
	if _, _, err := login("Correct-Horse"); err == nil {
		t.Fatal("disabled permanent password must not work")
	}
	for _, path := range wire.paths {
		if path != "/sr-pake" {
			t.Fatalf("unexpected request %s", path)
		}
	}
	for _, secret := range []string{"ABC234", "abc234", "Correct-Horse", "WRONG1"} {
		if strings.Contains(wire.body.String(), secret) {
			t.Fatalf("%q was sent in clear", secret)
		}
	}
	if !p.pins.pinned(remotePAKEPinKey("e940-a61b")) {
		t.Fatal("PAKE-capable host must be remembered")
	}
}

func TestPAKEFailuresLockAndAbortedRunsRevealNothing(t *testing.T) {
	f := newRemoteSecFixture(t)
	binding := []byte("b")
	srv, sess := f.serveBridge(t, binding)
	bridge := testBridge(srv, binding)
	ctx := context.Background()

	// 只取 offer 就离开:返回内容里没有任何校验标签,无法检验猜测,也不影响机主
	for i := 0; i < 20; i++ {
		status, raw, err := postBridgeJSON(ctx, srv.Client(), bridge, "/sr-pake", newPAKEHello())
		var fields map[string]any
		if err != nil || status != http.StatusOK || json.Unmarshal(raw, &fields) != nil {
			t.Fatalf("hello failed: %d %v", status, err)
		}
		if len(fields) != 5 {
			t.Fatalf("offer must only carry v/nonce/salt/temp/perm, got %v", fields)
		}
	}
	if n := len(f.rm.authFails); n != 0 || f.rm.CurrentTempCode() != "ABC234" {
		t.Fatalf("hello alone must not count or burn the code (fails=%d)", n)
	}

	// 提交过一次的 offer 不能再次尝试
	hello := newPAKEHello()
	_, raw, _ := postBridgeJSON(ctx, srv.Client(), bridge, "/sr-pake", hello)
	var offer pakeOffer
	_ = json.Unmarshal(raw, &offer)
	guess := func(code string) (int, string) {
		_, reply, err := answerPAKEOffer(hello, offer, code, testHostCode, pakeChannelTunnel, binding)
		if err != nil {
			t.Fatal(err)
		}
		status, raw, _ := postBridgeJSON(ctx, srv.Client(), bridge, "/sr-pake", reply)
		return status, string(raw)
	}
	if status, body := guess("WRONG0"); status != http.StatusForbidden || !strings.Contains(body, "4 次") {
		t.Fatalf("first guess: %d %s", status, body)
	}
	if status, body := guess("ABC234"); status != http.StatusForbidden || !strings.Contains(body, "超时") {
		t.Fatalf("an offer must be single-use: %d %s", status, body)
	}

	// 观看端离开、只剩残缺回复,同样计为失败
	_, _, _ = postBridgeJSON(ctx, srv.Client(), bridge, "/sr-pake", newPAKEHello())
	if status, raw, _ := postBridgeJSON(ctx, srv.Client(), bridge, "/sr-pake", pakeReply{Version: 1}); status != http.StatusForbidden || !strings.Contains(string(raw), "3 次") {
		t.Fatalf("incomplete reply must count: %d %s", status, raw)
	}
	p := newTestViewerManager(t)
	for i := 0; i < 3; i++ {
		_, _, _ = p.authenticateWithCode(ctx, srv.Client(), bridge, testHostCode, "WRONG2", false)
	}
	if _, needCode, err := p.authenticateWithCode(ctx, srv.Client(), bridge, testHostCode, "ABC234", false); err == nil || !needCode || !strings.Contains(err.Error(), "秒后重试") {
		t.Fatalf("expected lockout even with the right code, got %v", err)
	}
	if sess.authed || f.rm.codeGuard.fails != 5 {
		t.Fatalf("authed=%v global fails=%d", sess.authed, f.rm.codeGuard.fails)
	}

	// 口令在 offer 与 reply 之间被轮换
	f2 := newRemoteSecFixture(t)
	hello = newPAKEHello()
	run, offer, err := f2.rm.beginAccessPAKE(hello, pakeChannelTunnel, binding)
	if err != nil {
		t.Fatal(err)
	}
	_, reply, _ := answerPAKEOffer(hello, offer, "ABC234", testHostCode, pakeChannelTunnel, binding)
	f2.rm.mu.Lock()
	f2.rm.tempCode = "NEW234"
	f2.rm.mu.Unlock()
	if att, _, _ := f2.rm.finishAccessPAKE(ctx, "203.0.113.9", run, reply); att.ok {
		t.Fatal("rotated code must not be accepted")
	}
	run.expires = time.Now().Add(-time.Second)
	if att, _, _ := f2.rm.finishAccessPAKE(ctx, "203.0.113.9", run, reply); !att.expired {
		t.Fatal("expired run must be refused")
	}
}

func TestPAKEDecoyHidesWhetherPasswordIsSet(t *testing.T) {
	f := newRemoteSecFixture(t)
	salt := func() string {
		_, offer, err := f.rm.beginAccessPAKE(newPAKEHello(), pakeChannelTunnel, []byte("b"))
		if err != nil {
			t.Fatal(err)
		}
		return offer.Salt
	}
	a, b := salt(), salt()
	if a != b || !isHexToken(a, 16) {
		t.Fatalf("decoy salt must look like a stored one: %q %q", a, b)
	}
}

// 中间人与两侧各建一条加密通道并转发口令校验,两侧通道绑定值不同。
func TestPAKEDetectsManInTheMiddle(t *testing.T) {
	f := newRemoteSecFixture(t)
	p := newTestViewerManager(t)
	ctx := context.Background()
	viewerSide, hostSide := relayChannelBinding([]byte("viewer-mitm")), relayChannelBinding([]byte("mitm-host"))
	host, sess := f.serveBridge(t, hostSide)
	mitm, wire := wireBridge(t, host)

	if _, _, err := p.authenticateWithCode(ctx, mitm.Client(), testBridge(mitm, viewerSide), testHostCode, "ABC234", false); err == nil {
		t.Fatal("login through a man in the middle must fail")
	}
	if sess.authed || f.rm.CurrentTempCode() != "ABC234" {
		t.Fatal("the relayed exchange must neither authenticate nor burn the code")
	}
	if strings.Contains(wire.body.String(), "ABC234") {
		t.Fatal("code leaked to the man in the middle")
	}

	// 中间人自己应答并谎称成功
	for name, answer := range map[string]map[string]any{
		"no tag":  {"v": 1, "ok": true, "path": "/t/x"},
		"bad tag": {"v": 1, "ok": true, "path": "/t/x", "kind": "temp", "tag": pakeEncode(make([]byte, 64))},
	} {
		evilRM := newRemoteSecFixture(t)
		evilRM.rm.tempCode = "GUESS1"
		evil := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var m pakeMessage
			_ = json.NewDecoder(r.Body).Decode(&m)
			if m.Nonce != "" {
				_, offer, _ := evilRM.rm.beginAccessPAKE(m.pakeHello, pakeChannelTunnel, viewerSide)
				_ = json.NewEncoder(w).Encode(offer)
				return
			}
			_ = json.NewEncoder(w).Encode(answer)
		}))
		_, needCode, err := p.authenticateWithCode(ctx, evil.Client(), testBridge(evil, viewerSide), testHostCode, "ABC234", true)
		evil.Close()
		if needCode || !errors.Is(err, errRemotePeerUnproven) {
			t.Fatalf("%s: needCode=%v err=%v", name, needCode, err)
		}
	}
}

func TestLegacyHostNeedsExplicitConsent(t *testing.T) {
	p := newTestViewerManager(t)
	ctx := context.Background()
	got := ""
	old := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/sr-auth" {
			http.Error(w, "<html>unauthorized</html>", http.StatusUnauthorized) // 旧版主机对未知路径的响应
			return
		}
		raw, _ := io.ReadAll(r.Body)
		got = string(raw)
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "path": "/t/legacy"})
	}))
	defer old.Close()
	bridge := testBridge(old, []byte("b"))
	_, needCode, err := p.authenticateWithCode(ctx, old.Client(), bridge, testHostCode, "ABC234", false)
	if !needCode || !errors.Is(err, errRemoteLegacyHost) || got != "" {
		t.Fatalf("legacy host must be refused before the code is sent: needCode=%v err=%v sent=%q", needCode, err, got)
	}
	path, _, err := p.authenticateWithCode(ctx, old.Client(), bridge, testHostCode, "ABC234", true)
	if err != nil || path != "/t/legacy" || !strings.Contains(got, "ABC234") {
		t.Fatalf("explicit consent must allow the old protocol: %q %v", path, err)
	}
	// 曾经支持过的设备不能被降级,即使用户同意
	got = ""
	p.pins.pin(remotePAKEPinKey(testHostCode))
	if _, _, err = p.authenticateWithCode(ctx, old.Client(), bridge, testHostCode, "ABC234", true); !errors.Is(err, errRemotePeerDowngrade) || got != "" {
		t.Fatalf("expected downgrade refusal, got %v sent=%q", err, got)
	}
}

func TestOldViewerCanStillUsePlainCode(t *testing.T) {
	f := newRemoteSecFixture(t)
	srv, sess := f.serveBridge(t, []byte("b"))
	status, raw, err := postBridgeJSON(context.Background(), srv.Client(), testBridge(srv, nil), "/sr-auth", map[string]string{"code": "abc234"})
	if err != nil || status != http.StatusOK || !sess.authed || !strings.Contains(string(raw), "/t/") {
		t.Fatalf("old viewer rejected: %d %s %v", status, raw, err)
	}
}

func TestWebPAKEProtectsSDPAndRelay(t *testing.T) {
	h := newSecHost(t, &mockRTCRemoteDriver{})
	f := newRemoteSecFixture(t)
	f.rm.host = h.nativeRemoteHost
	p := newTestViewerManager(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	out := make(chan pubSignalMsg, 64)
	ws := &hostWebDirectSession{sid: "sid-web", viewerIP: "203.0.113.5", host: h.nativeRemoteHost, remoteMgr: f.rm, sigSend: func(m pubSignalMsg) { out <- m }}
	next := func(typ string) pubSignalMsg {
		t.Helper()
		deadline := time.After(10 * time.Second)
		for {
			select {
			case m := <-out:
				if m.Type == typ {
					return m
				}
			case <-deadline:
				t.Fatalf("no %s message", typ)
			}
		}
	}
	auth := func(v any) {
		raw, _ := json.Marshal(map[string]any{"pake": v})
		p.handleHostWebAuth(ctx, ws, pubSignalMsg{Payload: raw})
	}
	attempt := func(code string) *pakeViewerRun {
		t.Helper()
		hello := newPAKEHello()
		auth(hello)
		var pl struct {
			PAKE pakeOffer `json:"pake"`
		}
		_ = json.Unmarshal(next("web_auth_err").Payload, &pl)
		run, reply, err := answerPAKEOffer(hello, pl.PAKE, code, testHostCode, pakeChannelWeb, []byte("sid-web"))
		if err != nil {
			t.Fatal(err)
		}
		auth(reply)
		return run
	}
	attempt("WRONG1")
	if m := next("web_auth_err"); !strings.Contains(m.Error, "4 次") {
		t.Fatalf("wrong code: %q", m.Error)
	}
	run := attempt("ABC234")
	var okPayload struct {
		PAKE pakeResult `json:"pake"`
	}
	_ = json.Unmarshal(next("web_auth_ok").Payload, &okPayload)
	isk, ok := run.confirm(okPayload.PAKE)
	if !ok {
		t.Fatal("host confirmation missing")
	}
	view, _ := newPAKEWebSecure(isk)

	pc, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer pc.Close()
	_, _ = pc.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly})
	_, _ = pc.CreateDataChannel("sr-ctrl", nil)
	offer, err := pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	mac, _ := json.Marshal(map[string]string{"mac": view.offerMAC(offer.SDP, "auto")})
	p.handleHostWebOffer(ctx, ws, offer.SDP, "auto", mac)
	ans := next("answer")
	var ansAuth struct {
		MAC string `json:"mac"`
	}
	_ = json.Unmarshal(ans.Payload, &ansAuth)
	if ansAuth.MAC != view.answerMAC(offer.SDP, ans.SDP, ans.Codec) || ansAuth.MAC == view.answerMAC(offer.SDP, ans.SDP+"x", ans.Codec) {
		t.Fatal("answer is not authenticated")
	}

	// 信令服务器替换 SDP(DTLS 指纹)
	p.handleHostWebOffer(ctx, ws, strings.Replace(offer.SDP, "sha-256 ", "sha-256 00:", 1), "auto", mac)
	next("close")
	if !ws.closed {
		t.Fatal("session must end after an altered offer")
	}

	// 443 中继:内容端到端加密,明文或被改动的帧直接断开
	hostSec, _ := newPAKEWebSecure(isk)
	hostErr := make(chan error, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()
		sc := &sealedRelayWS{Conn: c, s: hostSec.sealer}
		_ = sc.Write(r.Context(), websocket.MessageText, []byte(`{"type":"hello"}`))
		mt, msg, err := sc.Read(r.Context())
		if err != nil || mt != websocket.MessageText || string(msg) != "secret-key" {
			hostErr <- errors.New("bad first frame")
			return
		}
		_, _, err = sc.Read(r.Context())
		hostErr <- err
	}))
	defer srv.Close()
	c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	viewSealer := &relaySealer{tx: view.sealer.rx, rx: view.sealer.tx}
	_, raw, err := c.Read(ctx)
	if err != nil || bytes.Contains(raw, []byte("hello")) {
		t.Fatalf("relay frame is readable: %q %v", raw, err)
	}
	if kind, msg, err := viewSealer.open(raw); err != nil || kind != relayFrameText || string(msg) != `{"type":"hello"}` {
		t.Fatalf("open: %v %q %v", kind, msg, err)
	}
	frame := viewSealer.sealLocked(relayFrameText, []byte("secret-key"))
	_ = c.Write(ctx, websocket.MessageBinary, frame)
	_ = c.Write(ctx, websocket.MessageBinary, frame) // 重放
	if err := <-hostErr; err == nil || err.Error() == "bad first frame" {
		t.Fatalf("replayed relay frame must be rejected, got %v", err)
	}
}

func TestWebTicketLoginIsEndToEnd(t *testing.T) {
	h := newSecHost(t, &mockRTCRemoteDriver{})
	f := newRemoteSecFixture(t)
	f.rm.host = h.nativeRemoteHost
	consolePub, console, _ := ed25519.GenerateKey(rand.Reader)
	f.rm.SetWebRemotePubKey(pakeEncode(consolePub))
	deviceKey, err := f.rm.cfg.privKey()
	if err != nil {
		t.Fatal(err)
	}
	p := newTestViewerManager(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	viewer, _ := ecdh.X25519().GenerateKey(rand.Reader)
	tk := webRemoteTicket{DeviceID: f.rm.cfg.DeviceID, User: "wei", Exp: time.Now().Unix() + 60, Nonce: "n1", ViewerKey: pakeEncode(viewer.PublicKey().Bytes())}
	tk.Sig = pakeEncode(ed25519.Sign(console, []byte(webRemoteTicketMessage(tk.DeviceID, tk.User, tk.Exp, tk.Nonce, tk.ViewerKey))))
	payload, _ := json.Marshal(map[string]any{"ticket": tk})

	out := make(chan pubSignalMsg, 64)
	ws := &hostWebDirectSession{sid: "sid-ticket", viewerIP: "203.0.113.6", host: h.nativeRemoteHost, remoteMgr: f.rm, sigSend: func(m pubSignalMsg) { out <- m }}
	p.handleHostWebAuth(ctx, ws, pubSignalMsg{Payload: payload})
	m := <-out
	var hello struct {
		Proof webTicketProof `json:"ticketProof"`
	}
	if m.Type != "web_auth_ok" || json.Unmarshal(m.Payload, &hello) != nil {
		t.Fatalf("ticket login failed: %s %s", m.Type, m.Payload)
	}
	hostPub, _ := pakeDecode(hello.Proof.Key, 32)
	sig, _ := pakeDecode(hello.Proof.Sig, ed25519.SignatureSize)
	transcript := webTicketTranscript(tk.DeviceID, "sid-ticket", tk.Nonce, viewer.PublicKey().Bytes(), hostPub)
	if !ed25519.Verify(deviceKey.Public().(ed25519.PublicKey), transcript, sig) {
		t.Fatal("host did not prove its device key")
	}
	peer, err := ecdh.X25519().NewPublicKey(hostPub)
	if err != nil {
		t.Fatal(err)
	}
	shared, _ := viewer.ECDH(peer)
	view, _ := newPAKEWebSecure(webTicketKey(transcript, shared))
	if ws.secure == nil || view.offerMAC("sdp", "auto") != ws.secure.offerMAC("sdp", "auto") {
		t.Fatal("both sides must derive the same session key")
	}

	// 只转发消息的信令服务器没有浏览器私钥,发来的 offer 通不过校验。
	p.handleHostWebOffer(ctx, ws, "v=0 forged", "auto", nil)
	for m = range out {
		if m.Type == "close" {
			break
		}
	}
	if !ws.closed {
		t.Fatal("unauthenticated offer must end the session")
	}
}
