package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestVerifyReleaseArtifactOfflineSignature(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("keygen: %v", err)
	}
	pubHex := hex.EncodeToString(pub)

	binName := "smartrealm-agent-darwin-arm64"
	binData := []byte("legit-smartrealm-agent-binary-v0.3.1")
	sum := sha256.Sum256(binData)
	sums := []byte(fmt.Sprintf("%s  %s\n", hex.EncodeToString(sum[:]), binName))
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, sums))

	// 1. Valid offline signature + matching binary passes
	if err := verifyReleaseArtifactWithPubKey(pubHex, sums, sig, binName, binData); err != nil {
		t.Fatalf("expected valid release to pass, got: %v", err)
	}

	// 2. Attacker compromises VPS and replaces BOTH binary AND SHA256SUMS.txt without offline key -> MUST FAIL
	evilBin := []byte("trojan-agent-binary")
	evilSum := sha256.Sum256(evilBin)
	evilSums := []byte(fmt.Sprintf("%s  %s\n", hex.EncodeToString(evilSum[:]), binName))
	if err := verifyReleaseArtifactWithPubKey(pubHex, evilSums, sig, binName, evilBin); err == nil {
		t.Fatal("expected tampered SHA256SUMS.txt to be rejected by Ed25519 signature check")
	}

	// 3. Attacker tampers with binary while keeping signed SHA256SUMS.txt -> MUST FAIL
	if err := verifyReleaseArtifactWithPubKey(pubHex, sums, sig, binName, evilBin); err == nil {
		t.Fatal("expected tampered binary to fail SHA256 verification")
	}

	// 4. Attacker signs with a different keypair -> MUST FAIL
	_, evilPriv, _ := ed25519.GenerateKey(rand.Reader)
	evilSig := base64.StdEncoding.EncodeToString(ed25519.Sign(evilPriv, evilSums))
	if err := verifyReleaseArtifactWithPubKey(pubHex, evilSums, evilSig, binName, evilBin); err == nil {
		t.Fatal("expected signature from wrong private key to be rejected")
	}

	// 5. Missing signature -> MUST FAIL (fail closed)
	if err := verifyReleaseArtifactWithPubKey(pubHex, sums, "", binName, binData); err == nil {
		t.Fatal("expected empty signature to be rejected")
	}
}

func TestCompareSemverForwardOnly(t *testing.T) {
	cases := []struct {
		a, b string
		want int
	}{
		{"v0.3.7", "v0.3.6", 1},
		{"v0.4.0", "v0.3.9", 1},
		{"v1.0.0", "v0.9.9", 1},
		{"v0.3.6", "v0.3.6", 0},
		{"v0.3.5", "v0.3.6", -1},
		{"invalid", "v0.3.6", 0},
	}
	for _, tc := range cases {
		if got := compareSemver(tc.a, tc.b); got != tc.want {
			t.Fatalf("compareSemver(%q, %q) = %d, want %d", tc.a, tc.b, got, tc.want)
		}
	}
}

func TestClashControllerStandbyAndWake(t *testing.T) {
	ctx := context.Background()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/version" {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"version":"1.18.0"}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	if !clashControllerAlive(ctx, srv.URL, "") {
		t.Fatalf("expected mock controller at %s to be alive", srv.URL)
	}
	if got := findActiveClashAPI(ctx, srv.URL, ""); got != srv.URL {
		t.Fatalf("expected findActiveClashAPI=%s, got %q", srv.URL, got)
	}
	srv.Close()
	if clashControllerAlive(ctx, srv.URL, "") {
		t.Fatalf("expected closed controller to report offline")
	}
}
