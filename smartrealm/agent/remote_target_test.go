package main

import (
	"context"
	"errors"
	"testing"
)

func TestSelfRemoteTarget(t *testing.T) {
	const selfID = "e940a61b11223344"
	const selfIP = "100.64.0.3"
	for _, tc := range []struct {
		device, ip, url string
		want            bool
	}{
		{"E940 A61B", "", "", true},
		{" e940-A61b ", "", "", true},
		{"E940\u00a0A61B", "", "", true},
		{"E940A61B-1122-3344", "", "", true},
		{selfID, "100.64.0.8", "", true},
		{"", selfIP, "", true},
		{"", "", "http://100.64.0.3:7444/t/ABC234", true},
		{"", "", "100.64.0.3:7444", true},
		{"", "", "https://[::ffff:100.64.0.3]/", true},
		{"", "", "http://LOCALHOST.:7444/t/ABC234", true},
		{"", "", "http://[::1]:7444", true},
		{"", "127.0.0.2", "", true},
		{"1111222233334444", selfIP, "", true},
		{"1111222233334444", "100.64.0.9", "http://100.64.0.3:7444", true},
		{"1111222233334444", "100.64.0.9", "http://100.64.0.9:7444", false},
		{"e940a61b55667788", "100.64.0.9", "", false},
		{"", "", "https://100.64.0.30:7444/?from=100.64.0.3", false},
		{"", "", "", false},
	} {
		if got := isSelfRemoteTarget(selfID, selfIP, tc.device, tc.ip, tc.url); got != tc.want {
			t.Errorf("isSelfRemoteTarget(%q, %q, %q) = %v, want %v", tc.device, tc.ip, tc.url, got, tc.want)
		}
	}
	if isSelfRemoteTarget("", "", "", "", "") {
		t.Fatal("empty identities must not match")
	}
}

func TestSelfRemoteBeforeDial(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel() // No transport may run; otherwise a canceled context would fail this check.
	p := &PublicRemoteManager{deviceCode: "E940A61B"}
	for _, code := range []string{"", "ABC234"} {
		u, need, transport, err := p.PreparePublicEmbedURL(ctx, "e940-a61b", code)
		if !errors.Is(err, errRemoteSelf) || need || u != "" || transport != "" {
			t.Fatalf("public self target: url=%q need=%t transport=%q err=%v", u, need, transport, err)
		}
	}
	m := &MeshManager{selfIP: "100.64.0.3"}
	u, need, err := m.PrepareEmbedRemoteURL(ctx, "http://100.64.0.3:7444/t/ABC234", "")
	if !errors.Is(err, errRemoteSelf) || need || u != "" {
		t.Fatalf("mesh self target: url=%q need=%t err=%v", u, need, err)
	}
}
