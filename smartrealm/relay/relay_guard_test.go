package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func newGuardServer(t *testing.T, cfg relayConfig) string {
	t.Helper()
	ts := httptest.NewServer(newRelayServer(cfg).Handler())
	t.Cleanup(ts.Close)
	return "ws" + strings.TrimPrefix(ts.URL, "http")
}

func readSignal(t *testing.T, ctx context.Context, c *websocket.Conn) signalMsg {
	t.Helper()
	_, raw, err := c.Read(ctx)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	var m signalMsg
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	return m
}

func dialSignedHost(t *testing.T, ctx context.Context, wsURL, code string, pub ed25519.PublicKey, priv ed25519.PrivateKey) (*websocket.Conn, signalMsg) {
	t.Helper()
	hdr := http.Header{"X-SR-Secret": []string{"host-secret-0123456789"}, hostKeyHeader: []string{encodeHostKey(pub)}}
	c, _, err := websocket.Dial(ctx, wsURL+"/ws?role=host&code="+code, &websocket.DialOptions{HTTPHeader: hdr})
	if err != nil {
		t.Fatalf("host dial: %v", err)
	}
	t.Cleanup(func() { _ = c.CloseNow() })
	_, raw, err := c.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var ch hostProofMsg
	if json.Unmarshal(raw, &ch) != nil || ch.Type != "challenge" {
		t.Fatalf("expected challenge, got %s", raw)
	}
	sig := ed25519.Sign(priv, hostProofMessage("relay.test", code, ch.Nonce, encodeHostKey(pub)))
	out, _ := json.Marshal(hostProofMsg{Type: "host_proof", Audience: "relay.test", Signature: base64.StdEncoding.EncodeToString(sig)})
	if err := c.Write(ctx, websocket.MessageText, out); err != nil {
		t.Fatal(err)
	}
	return c, readSignal(t, ctx, c)
}

// 观看端建立连接后会断开信令;中转不得因此通知主机 close,否则刚建立的会话会被立即杀掉。
func TestViewerSignalCloseDoesNotKillHostSession(t *testing.T) {
	wsURL := newGuardServer(t, relayConfig{})
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	host, reg := dialSignedHost(t, ctx, wsURL, "ABCD1234", pub, priv)
	if reg.Type != "registered" {
		t.Fatalf("unexpected %+v", reg)
	}
	viewer, _, err := websocket.Dial(ctx, wsURL+"/ws?role=viewer&target=ABCD1234", nil)
	if err != nil {
		t.Fatal(err)
	}
	readSignal(t, ctx, viewer)
	if inc := readSignal(t, ctx, host); inc.Type != "incoming" {
		t.Fatalf("unexpected %+v", inc)
	}
	_ = viewer.Close(websocket.StatusNormalClosure, "done")
	time.Sleep(200 * time.Millisecond)
	ping, _ := json.Marshal(signalMsg{Type: "ping"})
	if err := host.Write(ctx, websocket.MessageText, ping); err != nil {
		t.Fatal(err)
	}
	if m := readSignal(t, ctx, host); m.Type != "pong" {
		t.Fatalf("host must not be told to close the session, got %+v", m)
	}
}

func TestBoundCodeRejectsSquatterAndTURNStaysWithHost(t *testing.T) {
	wsURL := newGuardServer(t, relayConfig{
		ICEServers:  parseSTUNServers("stun:stun.example.test:3478"),
		TURNServers: parseTURNServers("turn:turn.example.test:3478", "u", "p"),
	})
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	host, reg := dialSignedHost(t, ctx, wsURL, "ABCD1234", pub, priv)
	if reg.Type != "registered" || len(reg.ICEServers) != 2 {
		t.Fatalf("verified host must receive TURN: %+v", reg)
	}
	viewer, _, err := websocket.Dial(ctx, wsURL+"/ws?role=viewer&target=ABCD1234", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer viewer.CloseNow()
	if m := readSignal(t, ctx, viewer); m.Type != "session_ready" || len(m.ICEServers) != 1 {
		t.Fatalf("viewer must only receive STUN: %+v", m)
	}
	_ = host.CloseNow()
	time.Sleep(100 * time.Millisecond)
	evilPub, _, _ := ed25519.GenerateKey(rand.Reader)
	for _, key := range []string{"", encodeHostKey(evilPub)} {
		hdr := http.Header{"X-SR-Secret": []string{"evil-secret-0123456789"}}
		if key != "" {
			hdr.Set(hostKeyHeader, key)
		}
		_, resp, err := websocket.Dial(ctx, wsURL+"/ws?role=host&code=ABCD1234", &websocket.DialOptions{HTTPHeader: hdr})
		if err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
			t.Fatalf("offline code must stay bound (key=%q): resp=%v err=%v", key, resp, err)
		}
	}
}

func TestForwardedForOnlyTrustedFromProxy(t *testing.T) {
	s := newRelayServer(relayConfig{})
	r := httptest.NewRequest("GET", "/ws", nil)
	r.RemoteAddr = "203.0.113.5:1000"
	r.Header.Set("X-Forwarded-For", "1.2.3.4")
	if got := s.clientIP(r); got != "203.0.113.5" {
		t.Fatalf("spoofed X-Forwarded-For accepted: %q", got)
	}
	r.RemoteAddr = "127.0.0.1:1000"
	r.Header.Set("X-Forwarded-For", "9.9.9.9, 198.51.100.7")
	if got := s.clientIP(r); got != "198.51.100.7" {
		t.Fatalf("expected rightmost untrusted hop, got %q", got)
	}
}

func TestRelayRateLimit(t *testing.T) {
	h := newRelayServer(relayConfig{AccessKey: "right-key"}).Handler()
	for i := 0; ; i++ {
		r := httptest.NewRequest("GET", "/health", nil)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code == http.StatusTooManyRequests {
			if i < ratePerMinute {
				t.Fatalf("limited too early at %d", i)
			}
			return
		}
		if i > ratePerMinute+5 {
			t.Fatal("access key can be brute-forced without limit")
		}
	}
}
