package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestRelayAuthHealthSignalingAndBinaryForwarding(t *testing.T) {
	rs := newRelayServer(relayConfig{
		AccessKey:  "my-secret-key-123",
		ICEServers: parseICEServers("stun:stun.example.com:3478", "", "", ""),
	})
	ts := httptest.NewServer(rs.Handler())
	defer ts.Close()

	// 1. /health without key must return 401
	resp, err := http.Get(ts.URL + "/health")
	if err != nil {
		t.Fatalf("health request failed: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without key, got %d", resp.StatusCode)
	}

	// 2. /health with valid key must return 200
	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/health", nil)
	req.Header.Set("X-CR-Relay-Key", "my-secret-key-123")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("health with key failed: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 with valid key, got %d", resp.StatusCode)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	wsBase := "ws" + strings.TrimPrefix(ts.URL, "http")

	// 3. Register host
	hostHdr := http.Header{
		"X-CR-Relay-Key": []string{"my-secret-key-123"},
		"X-SR-Secret":    []string{"host-secret-0123456789"},
	}
	hConn, _, err := websocket.Dial(ctx, wsBase+"/ws?role=host&code=ABCD1234", &websocket.DialOptions{HTTPHeader: hostHdr})
	if err != nil {
		t.Fatalf("host dial failed: %v", err)
	}
	defer hConn.Close(websocket.StatusNormalClosure, "")

	_, raw, err := hConn.Read(ctx)
	if err != nil {
		t.Fatalf("host read registered failed: %v", err)
	}
	var reg signalMsg
	if err := json.Unmarshal(raw, &reg); err != nil || reg.Type != "registered" || reg.Code != "ABCD1234" {
		t.Fatalf("unexpected registered msg: %s", string(raw))
	}

	// 4. Hijacker with different X-SR-Secret must be rejected (403)
	hijackHdr := http.Header{
		"X-CR-Relay-Key": []string{"my-secret-key-123"},
		"X-SR-Secret":    []string{"evil-secret-9999999999"},
	}
	_, hResp, hErr := websocket.Dial(ctx, wsBase+"/ws?role=host&code=ABCD1234", &websocket.DialOptions{HTTPHeader: hijackHdr})
	if hErr == nil || hResp == nil || hResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 hijack rejection, got resp=%v err=%v", hResp, hErr)
	}

	// 5. Viewer connects and receives session_ready; host receives incoming
	vHdr := http.Header{"X-CR-Relay-Key": []string{"my-secret-key-123"}}
	vConn, _, err := websocket.Dial(ctx, wsBase+"/ws?role=viewer&target=ABCD1234", &websocket.DialOptions{HTTPHeader: vHdr})
	if err != nil {
		t.Fatalf("viewer dial failed: %v", err)
	}
	defer vConn.Close(websocket.StatusNormalClosure, "")

	_, vRaw, err := vConn.Read(ctx)
	if err != nil {
		t.Fatalf("viewer read session_ready failed: %v", err)
	}
	var ready signalMsg
	if err := json.Unmarshal(vRaw, &ready); err != nil || ready.Type != "session_ready" || ready.SessionID == "" || ready.RelayToken == "" {
		t.Fatalf("unexpected session_ready: %s", string(vRaw))
	}

	_, hRaw, err := hConn.Read(ctx)
	if err != nil {
		t.Fatalf("host read incoming failed: %v", err)
	}
	var inc signalMsg
	if err := json.Unmarshal(hRaw, &inc); err != nil || inc.Type != "incoming" || inc.SessionID != ready.SessionID {
		t.Fatalf("unexpected incoming: %s", string(hRaw))
	}

	// 6. Both dial /relay with relay token and exchange opaque E2EE binary frames
	rHdr := http.Header{
		"X-CR-Relay-Key":   []string{"my-secret-key-123"},
		"X-SR-Relay-Token": []string{ready.RelayToken},
	}
	hRelay, _, err := websocket.Dial(ctx, wsBase+"/relay?sid="+ready.SessionID+"&role=host", &websocket.DialOptions{HTTPHeader: rHdr})
	if err != nil {
		t.Fatalf("host relay dial failed: %v", err)
	}
	defer hRelay.Close(websocket.StatusNormalClosure, "")

	vRelay, _, err := websocket.Dial(ctx, wsBase+"/relay?sid="+ready.SessionID+"&role=viewer", &websocket.DialOptions{HTTPHeader: rHdr})
	if err != nil {
		t.Fatalf("viewer relay dial failed: %v", err)
	}
	defer vRelay.Close(websocket.StatusNormalClosure, "")

	wantPayload := []byte("opaque-x25519-chacha20-ciphertext")
	if err := vRelay.Write(ctx, websocket.MessageBinary, wantPayload); err != nil {
		t.Fatalf("viewer relay write failed: %v", err)
	}
	mt, gotPayload, err := hRelay.Read(ctx)
	if err != nil || mt != websocket.MessageBinary || string(gotPayload) != string(wantPayload) {
		t.Fatalf("relay forward mismatch: mt=%v got=%q err=%v", mt, string(gotPayload), err)
	}
}
