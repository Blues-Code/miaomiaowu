package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"path/filepath"
	"testing"
	"time"
)

func TestVerifyWebRemoteTicketSecurity(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubB64 := base64.StdEncoding.EncodeToString(pub)

	tmpDir := t.TempDir()
	cfg := &AgentConfig{
		DeviceID:        "a1b2c3d4e5f60001",
		WebRemotePubKey: pubB64,
	}
	rm := newRemoteManager(filepath.Join(tmpDir, "config.json"), cfg)
	rm.running = true

	signTicket := func(did, user string, exp int64, nonce string) string {
		msg := fmt.Sprintf("sr-web-remote-v1:%s:%s:%d:%s", did, user, exp, nonce)
		return base64.StdEncoding.EncodeToString(ed25519.Sign(priv, []byte(msg)))
	}

	exp := time.Now().Unix() + 60
	nonce := "nonce-abc-123"
	sig := signTicket(cfg.DeviceID, "wei", exp, nonce)

	// 1. Valid ticket passes once
	if !rm.VerifyWebRemoteTicket("1.2.3.4", cfg.DeviceID, "wei", exp, nonce, sig) {
		t.Fatalf("expected valid web remote ticket to succeed")
	}

	// 2. Single-use replay MUST be rejected
	if rm.VerifyWebRemoteTicket("1.2.3.4", cfg.DeviceID, "wei", exp, nonce, sig) {
		t.Fatalf("expected replayed ticket nonce to be rejected")
	}

	// 3. Wrong device ID MUST be rejected
	sigWrong := signTicket("ffffffffffffffff", "wei", exp, "nonce-2")
	if rm.VerifyWebRemoteTicket("1.2.3.4", "ffffffffffffffff", "wei", exp, "nonce-2", sigWrong) {
		t.Fatalf("expected wrong device ID to be rejected")
	}

	// 4. Expired ticket MUST be rejected
	expOld := time.Now().Unix() - 5
	sigOld := signTicket(cfg.DeviceID, "wei", expOld, "nonce-3")
	if rm.VerifyWebRemoteTicket("1.2.3.4", cfg.DeviceID, "wei", expOld, "nonce-3", sigOld) {
		t.Fatalf("expected expired ticket to be rejected")
	}

	// 5. SameAccountNoCode=false MUST reject web ticket
	cfg.RemoteSameAccountNoCode = boolPtr(false)
	sigNoCode := signTicket(cfg.DeviceID, "wei", exp, "nonce-4")
	if rm.VerifyWebRemoteTicket("1.2.3.4", cfg.DeviceID, "wei", exp, "nonce-4", sigNoCode) {
		t.Fatalf("expected ticket rejected when SameAccountNoCode is disabled")
	}
}
