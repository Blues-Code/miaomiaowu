package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"path/filepath"
	"testing"
)

func TestRemoteManagerAuthAndRateLimit(t *testing.T) {
	cfgPath := filepath.Join(t.TempDir(), "agent.json")
	cfg := &AgentConfig{DeviceID: "abcdef123456"}
	rm := newRemoteManager(cfgPath, cfg)

	// Default SameAccountNoCode MUST be true (same account passwordless by default)
	if rm.RequireCode() {
		t.Fatalf("expected SameAccountNoCode to default to true")
	}

	// Simulate running host with live temp code
	rm.mu.Lock()
	rm.running = true
	rm.tempCode = "A3B4C5"
	rm.remoteURL = "http://127.0.0.1:7444/t/A3B4C5"
	rm.mu.Unlock()

	// PublicURLForServer MUST NEVER leak 127.0.0.1 and MUST rewrite to real meshIP
	if got := rm.PublicURLForServer(""); got != "" {
		t.Fatalf("expected empty PublicURLForServer when meshIP empty, got %q", got)
	}
	if got := rm.PublicURLForServer("127.0.0.1"); got != "" {
		t.Fatalf("expected empty PublicURLForServer for loopback meshIP, got %q", got)
	}
	if got := rm.PublicURLForServer("100.64.0.5"); got != "http://100.64.0.5:7444/t/A3B4C5" {
		t.Fatalf("expected real meshIP remoteUrl, got %q", got)
	}

	// Case-insensitive temp code match (default policy "afteruse") -> returns 64-char one-time ticket and IMMEDIATELY resets tempCode to a NEW 6-char code
	tok, usedTemp, _, locked, ok := rm.VerifyAccessCode("100.64.0.9", "a3b4c5")
	if !ok || !usedTemp || len(tok) != 64 || locked != 0 {
		t.Fatalf("expected temp code ok with 64-char ticket, got ok=%v usedTemp=%v tok=%q locked=%d", ok, usedTemp, tok, locked)
	}
	if cur := rm.CurrentTempCode(); cur == "A3B4C5" || len(cur) != 6 {
		t.Fatalf("expected temp code atomically reset to a fresh 6-char code after single use, got %q", cur)
	}
	// Reusing burned temp code MUST fail immediately
	if _, _, _, _, ok2 := rm.VerifyAccessCode("100.64.0.9", "A3B4C5"); ok2 {
		t.Fatalf("burned temp code should not succeed twice")
	}

	// When user sets policy to "manual", temp code stays valid until manually rotated
	if err := rm.SetSecurityPolicy(nil, "manual"); err != nil {
		t.Fatalf("SetSecurityPolicy(manual): %v", err)
	}
	manualCode := rm.CurrentTempCode()
	if tok1, _, _, _, ok1 := rm.VerifyAccessCode("100.64.0.9", manualCode); !ok1 || len(tok1) != 64 {
		t.Fatalf("expected manual temp code verification 1 to succeed")
	}
	if rm.CurrentTempCode() != manualCode {
		t.Fatalf("manual policy should not burn temp code automatically")
	}
	if tok2, _, _, _, ok2 := rm.VerifyAccessCode("100.64.0.9", manualCode); !ok2 || len(tok2) != 64 {
		t.Fatalf("expected manual temp code verification 2 to succeed")
	}

	// Same-account Ed25519 challenge-response MUST issue ticket WITHOUT burning tempCode
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	rm.SetSameAccountPeerKeyLookup(func(did string) (ed25519.PublicKey, bool) {
		if did == "peer-same-acct" {
			return pub, true
		}
		return nil, false
	})
	nonce := rm.IssueAuthNonce()
	if nonce == "" {
		t.Fatalf("expected non-empty auth nonce")
	}
	sa := &sameAccountAuthSpec{DeviceID: "peer-same-acct", PrivateKey: priv, PeerDeviceID: "abcdef123456"}
	sig, okSig := sa.Sign("abcdef123456", nonce)
	if !okSig {
		t.Fatalf("failed to sign same-account proof")
	}
	if saTok, okSA := rm.VerifySameAccountProof("1.2.3.4", "peer-same-acct", nonce, sig); !okSA || len(saTok) != 64 {
		t.Fatalf("expected same-account Ed25519 auth to succeed, got ok=%v len=%d", okSA, len(saTok))
	}
	// Replaying the same nonce MUST fail
	if _, okReplay := rm.VerifySameAccountProof("1.2.3.4", "peer-same-acct", nonce, sig); okReplay {
		t.Fatalf("replayed same-account nonce must fail")
	}
	// Turning SameAccountNoCode OFF MUST reject same-account proof and strip token from PublicURLForServer
	if err := rm.SetSecurityPolicy(boolPtr(false), "afteruse"); err != nil {
		t.Fatalf("SetSecurityPolicy(false): %v", err)
	}
	if !rm.RequireCode() {
		t.Fatalf("expected RequireCode=true after disabling SameAccountNoCode")
	}
	if got := rm.PublicURLForServer("100.64.0.5"); got != "http://100.64.0.5:7444/" {
		t.Fatalf("expected bare mesh URL when SameAccountNoCode=false, got %q", got)
	}
	if rm.IssueAuthNonce() != "" {
		t.Fatalf("expected empty nonce when SameAccountNoCode=false")
	}

	// Set salted SHA-256 permanent password
	if err := rm.SetPermanentPassword(true, "MySecret123"); err != nil {
		t.Fatalf("SetPermanentPassword: %v", err)
	}
	tok, usedTemp, _, _, ok = rm.VerifyAccessCode("100.64.0.9", "MySecret123")
	if !ok || usedTemp || len(tok) != 64 {
		t.Fatalf("expected perm password ok (usedTemp=false, 64-char ticket), got ok=%v usedTemp=%v len=%d", ok, usedTemp, len(tok))
	}

	// Wrong case permanent password must fail & 5 failures must trigger 60s lockout
	for i := 1; i <= 5; i++ {
		_, _, rem, lockSec, ok := rm.VerifyAccessCode("100.64.0.88", "mysecret123")
		if ok {
			t.Fatalf("attempt %d should have failed", i)
		}
		if i < 5 && (rem != 5-i || lockSec != 0) {
			t.Fatalf("attempt %d expected rem=%d lock=0, got rem=%d lock=%d", i, 5-i, rem, lockSec)
		}
		if i == 5 && lockSec != 60 {
			t.Fatalf("attempt 5 expected 60s lock, got %d", lockSec)
		}
	}

	// Even correct code must be rejected during lockout
	_, _, _, lockSec, ok := rm.VerifyAccessCode("100.64.0.88", rm.CurrentTempCode())
	if ok || lockSec <= 0 {
		t.Fatalf("expected locked rejection, got ok=%v lockSec=%d", ok, lockSec)
	}
}
