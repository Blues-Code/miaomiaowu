package main

import (
	"path/filepath"
	"testing"
)

func TestRemoteManagerAuthAndRateLimit(t *testing.T) {
	cfgPath := filepath.Join(t.TempDir(), "agent.json")
	cfg := &AgentConfig{DeviceID: "abcdef123456"}
	rm := newRemoteManager(cfgPath, cfg)

	// Simulate running host with live temp code
	rm.mu.Lock()
	rm.running = true
	rm.tempCode = "A3B4C5"
	rm.mu.Unlock()

	// Case-insensitive temp code match
	tok, usedTemp, _, locked, ok := rm.VerifyAccessCode("100.64.0.9", "a3b4c5")
	if !ok || !usedTemp || tok != "A3B4C5" || locked != 0 {
		t.Fatalf("expected temp code ok, got ok=%v usedTemp=%v tok=%q locked=%d", ok, usedTemp, tok, locked)
	}

	// Set salted SHA-256 permanent password
	if err := rm.SetPermanentPassword(true, "MySecret123"); err != nil {
		t.Fatalf("SetPermanentPassword: %v", err)
	}
	tok, usedTemp, _, _, ok = rm.VerifyAccessCode("100.64.0.9", "MySecret123")
	if !ok || usedTemp || tok != "A3B4C5" {
		t.Fatalf("expected perm password ok (usedTemp=false), got ok=%v usedTemp=%v", ok, usedTemp)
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
	_, _, _, lockSec, ok := rm.VerifyAccessCode("100.64.0.88", "A3B4C5")
	if ok || lockSec <= 0 {
		t.Fatalf("expected locked rejection, got ok=%v lockSec=%d", ok, lockSec)
	}
}
