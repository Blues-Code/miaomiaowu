package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

type memPacketPair struct {
	ch  chan []byte
	out chan []byte
}

func (m *memPacketPair) Read(p []byte) (int, error) {
	msg, ok := <-m.ch
	if !ok {
		return 0, io.EOF
	}
	if len(p) < len(msg) {
		return 0, io.ErrShortBuffer
	}
	return copy(p, msg), nil
}

func (m *memPacketPair) Write(p []byte) (int, error) {
	if len(p) > publicChunkMaxBytes {
		return 0, io.ErrShortWrite
	}
	cp := append([]byte(nil), p...)
	m.out <- cp
	return len(p), nil
}

func (m *memPacketPair) Close() error { return nil }

func TestChunkedStreamConnLargeWriteTinyRead(t *testing.T) {
	c1 := make(chan []byte, 64)
	c2 := make(chan []byte, 64)
	a := newChunkedStreamConn(&memPacketPair{ch: c1, out: c2})
	b := newChunkedStreamConn(&memPacketPair{ch: c2, out: c1})

	payload := make([]byte, 128*1024+777)
	_, _ = rand.Read(payload)

	errCh := make(chan error, 1)
	go func() {
		_, err := a.Write(payload)
		errCh <- err
	}()

	var got bytes.Buffer
	buf := make([]byte, 13) // deliberately tiny read buffer (< packet size)
	for got.Len() < len(payload) {
		n, err := b.Read(buf)
		if err != nil {
			t.Fatalf("read failed at %d: %v", got.Len(), err)
		}
		got.Write(buf[:n])
	}
	if err := <-errCh; err != nil {
		t.Fatalf("write failed: %v", err)
	}
	if !bytes.Equal(got.Bytes(), payload) {
		t.Fatalf("payload mismatch")
	}
}

func TestE2EERelayConnBidirectionalEncryption(t *testing.T) {
	var mu sync.Mutex
	var hostWS, viewerWS *websocket.Conn
	ready := make(chan struct{})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		role := r.URL.Query().Get("role")
		mu.Lock()
		if role == "host" {
			hostWS = c
		} else {
			viewerWS = c
		}
		both := hostWS != nil && viewerWS != nil
		mu.Unlock()
		if !both {
			<-ready
			select {
			case <-r.Context().Done():
			case <-time.After(5 * time.Second):
			}
			return
		}
		close(ready)
		pump := func(src, dst *websocket.Conn) {
			for {
				mt, data, err := src.Read(r.Context())
				if err != nil {
					return
				}
				if err := dst.Write(r.Context(), mt, data); err != nil {
					return
				}
			}
		}
		go pump(hostWS, viewerWS)
		pump(viewerWS, hostWS)
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()

	hConn, _, err := websocket.Dial(ctx, wsURL+"?role=host", nil)
	if err != nil {
		t.Fatalf("host dial: %v", err)
	}
	vConn, _, err := websocket.Dial(ctx, wsURL+"?role=viewer", nil)
	if err != nil {
		t.Fatalf("viewer dial: %v", err)
	}

	var hE2E, vE2E *e2eeRelayConn
	var hErr, vErr error
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); hE2E, hErr = newE2EERelayConn(ctx, hConn, "sid-test-1", false) }()
	go func() { defer wg.Done(); vE2E, vErr = newE2EERelayConn(ctx, vConn, "sid-test-1", true) }()
	wg.Wait()
	if hErr != nil || vErr != nil {
		t.Fatalf("handshake failed: host=%v viewer=%v", hErr, vErr)
	}
	defer hE2E.Close()
	defer vE2E.Close()

	msg := []byte("smartrealm-e2ee-secret-payload-1234567890")
	if _, err := vE2E.Write(msg); err != nil {
		t.Fatalf("viewer write: %v", err)
	}
	out := make([]byte, 128)
	n, err := hE2E.Read(out)
	if err != nil || !bytes.Equal(out[:n], msg) {
		t.Fatalf("host read got %q err=%v", string(out[:n]), err)
	}

	reply := []byte("host-reply-encrypted-ok")
	if _, err := hE2E.Write(reply); err != nil {
		t.Fatalf("host write: %v", err)
	}
	n, err = vE2E.Read(out)
	if err != nil || !bytes.Equal(out[:n], reply) {
		t.Fatalf("viewer read got %q err=%v", string(out[:n]), err)
	}
}

func TestPublicRemoteHostAndViewerWebRTCEndToEnd(t *testing.T) {
	// Spin up an in-process mock signaling server matching sr-signal's exact protocol
	var mu sync.Mutex
	var hostSig *websocket.Conn
	var viewerSig *websocket.Conn
	hostCh := make(chan []byte, 32)
	viewerCh := make(chan []byte, 32)

	sigSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		defer c.Close(websocket.StatusNormalClosure, "")
		role := r.URL.Query().Get("role")
		if role == "host" {
			mu.Lock()
			hostSig = c
			mu.Unlock()
			ack, _ := json.Marshal(pubSignalMsg{Type: "registered", Code: "E940A61B"})
			_ = c.Write(r.Context(), websocket.MessageText, ack)
			go func() {
				for msg := range hostCh {
					_ = c.Write(r.Context(), websocket.MessageText, msg)
				}
			}()
			for {
				_, data, err := c.Read(r.Context())
				if err != nil {
					return
				}
				var m pubSignalMsg
				if json.Unmarshal(data, &m) == nil && m.Type != "ping" {
					viewerCh <- data
				}
			}
		} else if role == "viewer" {
			mu.Lock()
			viewerSig = c
			mu.Unlock()
			_ = viewerSig
			sid := "sid-e2e-webrtc"
			inc, _ := json.Marshal(pubSignalMsg{Type: "incoming", SessionID: sid, RelayToken: "tok-e2e", ViewerIP: "1.2.3.4"})
			hostCh <- inc
			ready, _ := json.Marshal(pubSignalMsg{Type: "session_ready", SessionID: sid, RelayToken: "tok-e2e"})
			_ = c.Write(r.Context(), websocket.MessageText, ready)
			go func() {
				for msg := range viewerCh {
					_ = c.Write(r.Context(), websocket.MessageText, msg)
				}
			}()
			for {
				_, data, err := c.Read(r.Context())
				if err != nil {
					return
				}
				var m pubSignalMsg
				if json.Unmarshal(data, &m) == nil {
					m.SessionID = sid
					fwd, _ := json.Marshal(m)
					hostCh <- fwd
				}
			}
		}
		_ = hostSig
	}))
	defer sigSrv.Close()

	// Set up a mock RemoteManager with an active temp code
	cfg := &AgentConfig{
		DeviceID:                "e940a61b99999999",
		PrivateKey:              "test-device-key-0123456789abcdef",
		RemoteSameAccountNoCode: true, // Public path MUST still require verification code!
	}
	rm := newRemoteManager(t.TempDir()+"/config.json", cfg)
	rm.mu.Lock()
	rm.running = true
	rm.tempCode = "ABC234"
	rm.mu.Unlock()

	hostMgr := newPublicRemoteManager(sigSrv.URL, cfg, rm)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	hostMgr.StartHost(ctx)
	defer hostMgr.StopHost()

	// Wait for host registration
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		if ok, _ := hostMgr.PublicReady(); ok {
			break
		}
		time.Sleep(40 * time.Millisecond)
	}
	if ok, lastErr := hostMgr.PublicReady(); !ok {
		t.Fatalf("host did not become public-ready: %s", lastErr)
	}

	viewerCfg := &AgentConfig{DeviceID: "1111222233334444", PrivateKey: "viewer-key-0123456789abcdef"}
	viewerMgr := newPublicRemoteManager(sigSrv.URL, viewerCfg, nil)
	defer viewerMgr.CloseAllViewerBridges()

	// 1. Connecting without code MUST return needCode=true (even when host has SameAccountNoCode=true!)
	_, needCode, transport, err := viewerMgr.PreparePublicEmbedURL(ctx, "E940 A61B", "")
	if err != nil || !needCode || transport != "p2p" {
		t.Fatalf("expected needCode=true transport=p2p err=nil, got needCode=%v transport=%q err=%v", needCode, transport, err)
	}

	// 2. Wrong code MUST be rejected
	_, needCode, _, err = viewerMgr.PreparePublicEmbedURL(ctx, "E940 A61B", "WRONG1")
	if err == nil || !needCode {
		t.Fatalf("expected wrong code rejection, got needCode=%v err=%v", needCode, err)
	}

	// 3. Valid temp code MUST authenticate over the already-warm WebRTC P2P bridge and return embed URL
	embedURL, needCode, transport, err := viewerMgr.PreparePublicEmbedURL(ctx, "E940 A61B", "abc234")
	if err != nil || needCode || transport != "p2p" || !strings.Contains(embedURL, "/t/ABC234") {
		t.Fatalf("expected valid P2P embed URL, got url=%q needCode=%v transport=%q err=%v", embedURL, needCode, transport, err)
	}

	// 4. Unauthenticated /sr-host-op over public WebRTC MUST be rejected with 401
	baseURL := strings.Split(embedURL, "/t/")[0]
	resp, err := http.Post(baseURL+"/sr-host-op", "application/json", strings.NewReader(`{"op":"lock"}`))
	if err != nil {
		t.Fatalf("host-op request failed: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unauthenticated public /sr-host-op, got %d", resp.StatusCode)
	}
	if gotTr := resp.Header.Get("X-SR-Transport"); gotTr != "p2p" {
		t.Fatalf("expected X-SR-Transport=p2p, got %q", gotTr)
	}
}
