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

func TestSignalOfferAnswerAndOnDemandRelayPairing(t *testing.T) {
	hub := newSignalHub(nil, "", "")
	ts := httptest.NewServer(hub.routes())
	defer ts.Close()
	wsBase := "ws" + strings.TrimPrefix(ts.URL, "http")

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// 0. Public /ice endpoint should no longer be exposed (404)
	respIce, err := http.Get(ts.URL + "/ice")
	if err != nil {
		t.Fatalf("get /ice: %v", err)
	}
	respIce.Body.Close()
	if respIce.StatusCode != http.StatusNotFound {
		t.Fatalf("expected /ice to be 404, got %d", respIce.StatusCode)
	}

	// 1. Register host using X-SR-Secret header (no secret in URL!)
	hostHdr := http.Header{"X-SR-Secret": []string{"host-secret-123456"}}
	hostConn, _, err := websocket.Dial(ctx, wsBase+"/ws?role=host&code=E940A61B", &websocket.DialOptions{HTTPHeader: hostHdr})
	if err != nil {
		t.Fatalf("host dial: %v", err)
	}
	defer hostConn.Close(websocket.StatusNormalClosure, "")

	_, rawAck, err := hostConn.Read(ctx)
	if err != nil {
		t.Fatalf("host read ack: %v", err)
	}
	var ack signalMsg
	if err := json.Unmarshal(rawAck, &ack); err != nil || ack.Type != "registered" || ack.Code != "E940A61B" {
		t.Fatalf("unexpected host ack: %s", string(rawAck))
	}

	// 1b. Authenticated host can refresh ICE/TURN config on demand over its WS
	refreshReq, _ := json.Marshal(signalMsg{Type: "refresh_ice"})
	if err := hostConn.Write(ctx, websocket.MessageText, refreshReq); err != nil {
		t.Fatalf("host write refresh_ice: %v", err)
	}
	_, rawICE, err := hostConn.Read(ctx)
	if err != nil {
		t.Fatalf("host read ice_config: %v", err)
	}
	var iceAck signalMsg
	if err := json.Unmarshal(rawICE, &iceAck); err != nil || iceAck.Type != "ice_config" || len(iceAck.ICEServers) == 0 {
		t.Fatalf("unexpected ice_config: %s", string(rawICE))
	}

	// 2. Conflict check: different secret cannot hijack online host code
	badHdr := http.Header{"X-SR-Secret": []string{"wrong-secret-999999"}}
	_, resp, err := websocket.Dial(ctx, wsBase+"/ws?role=host&code=E940A61B", &websocket.DialOptions{HTTPHeader: badHdr})
	if err == nil || (resp != nil && resp.StatusCode != 409) {
		t.Fatalf("expected 409 conflict on hijack, got err=%v resp=%v", err, resp)
	}

	// 3. Connect viewer
	viewerConn, _, err := websocket.Dial(ctx, wsBase+"/ws?role=viewer&target=e940%20a61b", nil)
	if err != nil {
		t.Fatalf("viewer dial: %v", err)
	}
	defer viewerConn.Close(websocket.StatusNormalClosure, "")

	_, rawReady, err := viewerConn.Read(ctx)
	if err != nil {
		t.Fatalf("viewer read session_ready: %v", err)
	}
	var ready signalMsg
	if err := json.Unmarshal(rawReady, &ready); err != nil || ready.Type != "session_ready" || ready.SessionID == "" || ready.RelayToken == "" {
		t.Fatalf("unexpected viewer ready: %s", string(rawReady))
	}

	_, rawInc, err := hostConn.Read(ctx)
	if err != nil {
		t.Fatalf("host read incoming: %v", err)
	}
	var inc signalMsg
	if err := json.Unmarshal(rawInc, &inc); err != nil || inc.Type != "incoming" || inc.SessionID != ready.SessionID {
		t.Fatalf("unexpected host incoming: %s", string(rawInc))
	}

	// 4. Before relay_fallback, /relay MUST NOT be pre-allocated (prevents 256-slot DoS!)
	hub.mu.Lock()
	preRelayCount := len(hub.relays)
	hub.mu.Unlock()
	if preRelayCount != 0 {
		t.Fatalf("expected 0 pre-allocated relays before relay_fallback, got %d", preRelayCount)
	}

	// 5. Exchange SDP offer -> answer
	offerBytes, _ := json.Marshal(signalMsg{Type: "offer", SDP: "v=0-offer"})
	if err := viewerConn.Write(ctx, websocket.MessageText, offerBytes); err != nil {
		t.Fatalf("viewer write offer: %v", err)
	}
	_, rawOffer, err := hostConn.Read(ctx)
	if err != nil {
		t.Fatalf("host read offer: %v", err)
	}
	var gotOffer signalMsg
	if err := json.Unmarshal(rawOffer, &gotOffer); err != nil || gotOffer.SDP != "v=0-offer" {
		t.Fatalf("unexpected offer: %s", string(rawOffer))
	}

	ansBytes, _ := json.Marshal(signalMsg{Type: "answer", SessionID: inc.SessionID, SDP: "v=0-answer"})
	if err := hostConn.Write(ctx, websocket.MessageText, ansBytes); err != nil {
		t.Fatalf("host write answer: %v", err)
	}
	_, rawAns, err := viewerConn.Read(ctx)
	if err != nil {
		t.Fatalf("viewer read answer: %v", err)
	}
	var gotAns signalMsg
	if err := json.Unmarshal(rawAns, &gotAns); err != nil || gotAns.SDP != "v=0-answer" {
		t.Fatalf("unexpected answer: %s", string(rawAns))
	}

	// 6. Trigger relay_fallback -> on-demand slot allocation + header-authenticated relay pairing
	fbBytes, _ := json.Marshal(signalMsg{Type: "relay_fallback"})
	if err := viewerConn.Write(ctx, websocket.MessageText, fbBytes); err != nil {
		t.Fatalf("viewer write relay_fallback: %v", err)
	}
	_, rawFB, err := hostConn.Read(ctx)
	if err != nil {
		t.Fatalf("host read relay_fallback: %v", err)
	}
	var gotFB signalMsg
	if err := json.Unmarshal(rawFB, &gotFB); err != nil || gotFB.Type != "relay_fallback" {
		t.Fatalf("unexpected fallback msg: %s", string(rawFB))
	}

	relayHdr := http.Header{"X-SR-Relay-Token": []string{ready.RelayToken}}
	rh, _, err := websocket.Dial(ctx, wsBase+"/relay?sid="+ready.SessionID+"&role=host", &websocket.DialOptions{HTTPHeader: relayHdr})
	if err != nil {
		t.Fatalf("host relay dial: %v", err)
	}
	defer rh.Close(websocket.StatusNormalClosure, "")
	rv, _, err := websocket.Dial(ctx, wsBase+"/relay?sid="+ready.SessionID+"&role=viewer", &websocket.DialOptions{HTTPHeader: relayHdr})
	if err != nil {
		t.Fatalf("viewer relay dial: %v", err)
	}
	defer rv.Close(websocket.StatusNormalClosure, "")

	if err := rv.Write(ctx, websocket.MessageBinary, []byte("hello-host")); err != nil {
		t.Fatalf("rv write: %v", err)
	}
	mt, got, err := rh.Read(ctx)
	if err != nil || mt != websocket.MessageBinary || string(got) != "hello-host" {
		t.Fatalf("rh read: mt=%v data=%q err=%v", mt, string(got), err)
	}
	if err := rh.Write(ctx, websocket.MessageBinary, []byte("hello-viewer")); err != nil {
		t.Fatalf("rh write: %v", err)
	}
	mt, got, err = rv.Read(ctx)
	if err != nil || mt != websocket.MessageBinary || string(got) != "hello-viewer" {
		t.Fatalf("rv read: mt=%v data=%q err=%v", mt, string(got), err)
	}
}

func TestSignalClientIPTrustedProxyOnly(t *testing.T) {
	hub := newSignalHub(nil, "", "")
	// Direct untrusted RemoteAddr: X-Real-IP MUST be ignored
	req1 := httptest.NewRequest("GET", "/ws", nil)
	req1.RemoteAddr = "203.0.113.5:54321"
	req1.Header.Set("X-Real-IP", "1.2.3.4")
	if got := hub.clientIP(req1); got != "203.0.113.5" {
		t.Fatalf("untrusted proxy spoof accepted: got %q", got)
	}
	// Trusted loopback proxy: X-Real-IP is honored
	req2 := httptest.NewRequest("GET", "/ws", nil)
	req2.RemoteAddr = "127.0.0.1:54321"
	req2.Header.Set("X-Real-IP", "198.51.100.7")
	if got := hub.clientIP(req2); got != "198.51.100.7" {
		t.Fatalf("trusted proxy header ignored: got %q", got)
	}
}
