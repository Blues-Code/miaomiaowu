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

	viewerKey := base64.StdEncoding.EncodeToString(make([]byte, 32))
	signTicket := func(did, user string, exp int64, nonce string) string {
		return base64.StdEncoding.EncodeToString(ed25519.Sign(priv, []byte(webRemoteTicketMessage(did, user, exp, nonce, viewerKey))))
	}
	verify := func(did, user string, exp int64, nonce, sig string) bool {
		return rm.VerifyWebRemoteTicket("1.2.3.4", webRemoteTicket{DeviceID: did, User: user, Exp: exp, Nonce: nonce, ViewerKey: viewerKey, Sig: sig})
	}

	exp := time.Now().Unix() + 60
	nonce := "nonce-abc-123"
	sig := signTicket(cfg.DeviceID, "wei", exp, nonce)

	// 1. Valid ticket passes once
	if !verify(cfg.DeviceID, "wei", exp, nonce, sig) {
		t.Fatalf("expected valid web remote ticket to succeed")
	}

	// 2. Single-use replay MUST be rejected
	if verify(cfg.DeviceID, "wei", exp, nonce, sig) {
		t.Fatalf("expected replayed ticket nonce to be rejected")
	}

	// 3. Wrong device ID MUST be rejected
	sigWrong := signTicket("ffffffffffffffff", "wei", exp, "nonce-2")
	if verify("ffffffffffffffff", "wei", exp, "nonce-2", sigWrong) {
		t.Fatalf("expected wrong device ID to be rejected")
	}

	// 4. Expired ticket MUST be rejected
	expOld := time.Now().Unix() - 5
	sigOld := signTicket(cfg.DeviceID, "wei", expOld, "nonce-3")
	if verify(cfg.DeviceID, "wei", expOld, "nonce-3", sigOld) {
		t.Fatalf("expected expired ticket to be rejected")
	}

	// 5. A ticket not bound to the browser's key, or moved to another key, MUST be rejected
	v1 := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, []byte(fmt.Sprintf("sr-web-remote-v1:%s:%s:%d:%s", cfg.DeviceID, "wei", exp, "nonce-5"))))
	for name, key := range map[string]string{"unbound": "", "another key": base64.StdEncoding.EncodeToString(append(make([]byte, 31), 1))} {
		for _, sig := range []string{v1, signTicket(cfg.DeviceID, "wei", exp, "nonce-5")} {
			if rm.VerifyWebRemoteTicket("1.2.3.5", webRemoteTicket{DeviceID: cfg.DeviceID, User: "wei", Exp: exp, Nonce: "nonce-5", ViewerKey: key, Sig: sig}) {
				t.Fatalf("%s ticket must be rejected", name)
			}
		}
	}

	// 6. SameAccountNoCode=false MUST reject web ticket
	cfg.RemoteSameAccountNoCode = boolPtr(false)
	sigNoCode := signTicket(cfg.DeviceID, "wei", exp, "nonce-4")
	if verify(cfg.DeviceID, "wei", exp, "nonce-4", sigNoCode) {
		t.Fatalf("expected ticket rejected when SameAccountNoCode is disabled")
	}
}
