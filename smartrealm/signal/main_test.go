package main

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestSignalOfferAnswerAndRelayPairing(t *testing.T) {
	hub := newSignalHub(nil, "", "")
	ts := httptest.NewServer(hub.routes())
	defer ts.Close()
	wsBase := "ws" + strings.TrimPrefix(ts.URL, "http")

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// 1. Register host
	hostConn, _, err := websocket.Dial(ctx, wsBase+"/ws?role=host&code=E940A61B&secret=host-secret-123456", nil)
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

	// 2. Conflict check: different secret cannot hijack online host code
	_, resp, err := websocket.Dial(ctx, wsBase+"/ws?role=host&code=E940A61B&secret=wrong-secret-999999", nil)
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

	// 4. Exchange SDP offer -> answer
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

	// 5. Test 443 Relay pairing & bidirectional binary forwarding
	rh, _, err := websocket.Dial(ctx, wsBase+"/relay?sid="+ready.SessionID+"&role=host&tok="+ready.RelayToken, nil)
	if err != nil {
		t.Fatalf("host relay dial: %v", err)
	}
	defer rh.Close(websocket.StatusNormalClosure, "")
	rv, _, err := websocket.Dial(ctx, wsBase+"/relay?sid="+ready.SessionID+"&role=viewer&tok="+ready.RelayToken, nil)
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
