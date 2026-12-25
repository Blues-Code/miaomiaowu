package main

import (
	"context"
	"encoding/binary"
	"net/http"
	"net/http/cookiejar"
	"testing"
	"time"
)

func TestNativeRemoteHostLifecycleAndAuth(t *testing.T) {
	h := newNativeRemoteHost()
	// Bind an ephemeral port for testing without colliding with live 7444
	code, err := h.Start(28977)
	if err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer h.Stop()

	if len(code) != 6 {
		t.Fatalf("expected 6-char temp code, got %q", code)
	}
	if !h.IsRunning() {
		t.Fatalf("expected host running")
	}

	// Unauthenticated /api/status must return 401
	resp, err := http.Get("http://127.0.0.1:28977/api/status")
	if err != nil {
		t.Fatalf("GET /api/status: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 unauthenticated, got %d", resp.StatusCode)
	}

	// Redeem /t/<code> -> sets cookie and redirects to native viewer with X-SR-Native: 1
	jar, _ := cookiejar.New(nil)
	cli := &http.Client{Jar: jar, Timeout: 3 * time.Second}
	resp2, err := cli.Get("http://127.0.0.1:28977/t/" + code)
	if err != nil {
		t.Fatalf("GET /t/code: %v", err)
	}
	resp2.Body.Close()
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 viewer page, got %d", resp2.StatusCode)
	}
	if resp2.Header.Get("X-SR-Native") != "1" {
		t.Fatalf("expected X-SR-Native=1 header")
	}

	// Authenticated /api/status must return 200
	resp3, err := cli.Get("http://127.0.0.1:28977/api/status")
	if err != nil {
		t.Fatalf("GET authed /api/status: %v", err)
	}
	resp3.Body.Close()
	if resp3.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 authed status, got %d", resp3.StatusCode)
	}

	// Rotate code invalidates old code for new redemptions
	newCode := h.RotateToken()
	if newCode == code || len(newCode) != 6 {
		t.Fatalf("expected rotated 6-char code, got %q", newCode)
	}
	resp4, err := http.Get("http://127.0.0.1:28977/t/" + code)
	if err != nil {
		t.Fatalf("GET old code: %v", err)
	}
	resp4.Body.Close()
	if resp4.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for rotated old code, got %d", resp4.StatusCode)
	}

	// Verify binary frame packet header encoding
	h.onEncodedFrame(nativeFrame{
		Codec:       remoteCodecJPEG,
		IsKey:       true,
		Width:       1920,
		Height:      1080,
		TimestampUs: 123456789,
		Data:        []byte{0xFF, 0xD8, 0xFF, 0xD9},
	})
	h.mu.Lock()
	pkt := h.lastKeyFrame
	h.mu.Unlock()
	if len(pkt) != 20 {
		t.Fatalf("expected 20-byte packet, got %d", len(pkt))
	}
	if pkt[0] != remoteCodecJPEG || pkt[1] != 1 {
		t.Fatalf("unexpected header codec=%d flags=%d", pkt[0], pkt[1])
	}
	if binary.BigEndian.Uint16(pkt[2:4]) != 1920 || binary.BigEndian.Uint16(pkt[4:6]) != 1080 {
		t.Fatalf("unexpected dimensions")
	}
	_ = context.Background()
}
