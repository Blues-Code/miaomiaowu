//go:build ignore

// Offline Ed25519 release signing & verification utility for SmartRealm Agent releases.
//
// Usage:
//
//	go run smartrealm/ops/sign-release.go -gen -key ~/.config/smartrealm-release-signing/release.key -pub ~/.config/smartrealm-release-signing/release.pub
//	go run smartrealm/ops/sign-release.go -sign -key ~/.config/smartrealm-release-signing/release.key -in SHA256SUMS.txt -out SHA256SUMS.txt.sig
//	go run smartrealm/ops/sign-release.go -verify -pubhex <64-hex> -in SHA256SUMS.txt -sig SHA256SUMS.txt.sig
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/pem"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

func main() {
	gen := flag.Bool("gen", false, "generate a new Ed25519 offline release keypair")
	sign := flag.Bool("sign", false, "sign -in using -key and write base64 signature to -out")
	verify := flag.Bool("verify", false, "verify -in against -sig using -pub or -pubhex")
	showPub := flag.Bool("show-pub", false, "print raw 32-byte hex public key from -pub or -key")
	keyPath := flag.String("key", "", "PKCS#8 PEM Ed25519 private key path")
	pubPath := flag.String("pub", "", "PKIX PEM Ed25519 public key path")
	pubHex := flag.String("pubhex", "", "raw 32-byte hex Ed25519 public key")
	inPath := flag.String("in", "", "input file to sign/verify (e.g. SHA256SUMS.txt)")
	outPath := flag.String("out", "", "output signature file (e.g. SHA256SUMS.txt.sig)")
	sigPath := flag.String("sig", "", "signature file to verify")
	flag.Parse()

	switch {
	case *gen:
		if *keyPath == "" || *pubPath == "" {
			fatalf("-gen requires -key and -pub")
		}
		if _, err := os.Stat(*keyPath); err == nil {
			fatalf("refusing to overwrite existing private key %s", *keyPath)
		}
		pub, priv, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			fatalf("generate key: %v", err)
		}
		privDER, err := x509.MarshalPKCS8PrivateKey(priv)
		if err != nil {
			fatalf("marshal private key: %v", err)
		}
		pubDER, err := x509.MarshalPKIXPublicKey(pub)
		if err != nil {
			fatalf("marshal public key: %v", err)
		}
		if err := os.MkdirAll(filepath.Dir(*keyPath), 0o700); err != nil {
			fatalf("mkdir: %v", err)
		}
		if err := os.WriteFile(*keyPath, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: privDER}), 0o600); err != nil {
			fatalf("write key: %v", err)
		}
		if err := os.WriteFile(*pubPath, pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: pubDER}), 0o644); err != nil {
			fatalf("write pub: %v", err)
		}
		fmt.Printf("PUB_HEX=%s\n", hex.EncodeToString(pub))

	case *showPub:
		pub := loadPub(*pubPath, *keyPath, *pubHex)
		fmt.Printf("PUB_HEX=%s\n", hex.EncodeToString(pub))

	case *sign:
		if *keyPath == "" || *inPath == "" || *outPath == "" {
			fatalf("-sign requires -key, -in, and -out")
		}
		priv := loadPriv(*keyPath)
		data, err := os.ReadFile(*inPath)
		if err != nil {
			fatalf("read %s: %v", *inPath, err)
		}
		sig := ed25519.Sign(priv, data)
		encoded := base64.StdEncoding.EncodeToString(sig) + "\n"
		if err := os.WriteFile(*outPath, []byte(encoded), 0o644); err != nil {
			fatalf("write %s: %v", *outPath, err)
		}
		pub := priv.Public().(ed25519.PublicKey)
		fmt.Printf("SIGNED %s -> %s (pub=%s)\n", *inPath, *outPath, hex.EncodeToString(pub)[:16]+"...")

	case *verify:
		if *inPath == "" || *sigPath == "" {
			fatalf("-verify requires -in and -sig")
		}
		pub := loadPub(*pubPath, *keyPath, *pubHex)
		data, err := os.ReadFile(*inPath)
		if err != nil {
			fatalf("read %s: %v", *inPath, err)
		}
		sigRaw, err := os.ReadFile(*sigPath)
		if err != nil {
			fatalf("read %s: %v", *sigPath, err)
		}
		sig, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(sigRaw)))
		if err != nil || len(sig) != ed25519.SignatureSize {
			fatalf("invalid signature format in %s", *sigPath)
		}
		if !ed25519.Verify(pub, data, sig) {
			fatalf("Ed25519 signature verification FAILED for %s", *inPath)
		}
		fmt.Printf("VERIFIED_OK %s\n", *inPath)

	default:
		fatalf("specify one of -gen, -sign, -verify, or -show-pub")
	}
}

func loadPriv(path string) ed25519.PrivateKey {
	raw, err := os.ReadFile(path)
	if err != nil {
		fatalf("read private key %s: %v", path, err)
	}
	block, _ := pem.Decode(raw)
	if block == nil {
		fatalf("invalid PEM in %s", path)
	}
	k, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		fatalf("parse private key: %v", err)
	}
	priv, ok := k.(ed25519.PrivateKey)
	if !ok {
		fatalf("key in %s is not Ed25519", path)
	}
	return priv
}

func loadPub(pubPath, keyPath, pubHex string) ed25519.PublicKey {
	if pubHex != "" {
		b, err := hex.DecodeString(strings.TrimSpace(pubHex))
		if err != nil || len(b) != ed25519.PublicKeySize {
			fatalf("invalid -pubhex (expected 64 hex chars)")
		}
		return ed25519.PublicKey(b)
	}
	if pubPath != "" {
		raw, err := os.ReadFile(pubPath)
		if err != nil {
			fatalf("read public key %s: %v", pubPath, err)
		}
		block, _ := pem.Decode(raw)
		if block == nil {
			fatalf("invalid PEM in %s", pubPath)
		}
		k, err := x509.ParsePKIXPublicKey(block.Bytes)
		if err != nil {
			fatalf("parse public key: %v", err)
		}
		pub, ok := k.(ed25519.PublicKey)
		if !ok {
			fatalf("key in %s is not Ed25519", pubPath)
		}
		return pub
	}
	if keyPath != "" {
		return loadPriv(keyPath).Public().(ed25519.PublicKey)
	}
	fatalf("provide -pubhex, -pub, or -key")
	return nil
}

func fatalf(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "sign-release: "+format+"\n", args...)
	os.Exit(1)
}
