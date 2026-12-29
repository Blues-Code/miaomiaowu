package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestMergeWindowsProxyOverride(t *testing.T) {
	orig := "localhost;127.*;100.64.*;<local>"
	merged, changed := mergeWindowsProxyOverride(orig, []string{"mesh.example.test"})
	if !changed {
		t.Fatalf("expected changed=true")
	}
	want := "localhost;127.*;100.64.*;mesh.example.test;<local>"
	if merged != want {
		t.Fatalf("got %q, want %q", merged, want)
	}

	// Idempotent second merge (case-insensitive)
	merged2, changed2 := mergeWindowsProxyOverride(merged, []string{"MESH.EXAMPLE.TEST"})
	if changed2 {
		t.Fatalf("expected changed=false on duplicate host, got %q", merged2)
	}
	if merged2 != want {
		t.Fatalf("got %q, want %q", merged2, want)
	}
}

func TestDefaultWindowsProxyOverrideIncludesCNEntryHost(t *testing.T) {
	prev := cnEntryOrigin
	cnEntryOrigin = "https://mesh.example.test:443"
	defer func() { cnEntryOrigin = prev }()

	hosts := managedProxyBypassHosts("https://mesh.example.test/ts2021", "https://alt.example.test")
	if len(hosts) != 2 || hosts[0] != "mesh.example.test" || hosts[1] != "alt.example.test" {
		t.Fatalf("unexpected hosts: %v", hosts)
	}
	ov := defaultWindowsProxyOverride(hosts)
	if !strings.Contains(ov, ";mesh.example.test;") || !strings.HasSuffix(ov, ";<local>") {
		t.Fatalf("unexpected ProxyOverride: %q", ov)
	}
}

func TestBuildManagedMihomoYAMLInjectsDirectAndFakeIPFilter(t *testing.T) {
	prev := cnEntryOrigin
	cnEntryOrigin = "https://mesh.example.test"
	defer func() { cnEntryOrigin = prev }()

	raw := strings.Join([]string{
		"mixed-port: 7890",
		"dns:",
		"  enable: true",
		"  fake-ip-filter:",
		"    - '*.lan'",
		"proxies:",
		"  - name: p1",
		"rules:",
		"  - MATCH,PROXY",
	}, "\n")

	out := buildManagedMihomoYAML(raw, "127.0.0.1:28932", "sec", 28933, false, false, false)
	if !strings.Contains(out, "  - DOMAIN,mesh.example.test,DIRECT\n") {
		t.Fatalf("missing DIRECT rule in output:\n%s", out)
	}
	if !strings.Contains(out, "    - 'mesh.example.test'\n") {
		t.Fatalf("missing fake-ip-filter entry in output:\n%s", out)
	}

	// Verify idempotency when rewritten on startup
	out2 := buildManagedMihomoYAML(out, "127.0.0.1:28932", "sec", 28933, false, false, false)
	if strings.Count(out2, "DOMAIN,mesh.example.test,DIRECT") != 1 {
		t.Fatalf("duplicate DIRECT rule after rewrite:\n%s", out2)
	}
	if strings.Count(out2, "'mesh.example.test'") != 1 {
		t.Fatalf("duplicate fake-ip-filter after rewrite:\n%s", out2)
	}

	// Verify transparent SR-MESH routing injection + TUN route-exclude toggle + idempotency
	meshOn := buildManagedMihomoYAML(out2, "127.0.0.1:28932", "sec", 28933, true, false, true)
	if !strings.Contains(meshOn, "name: SR-MESH, type: socks5, server: 127.0.0.1, port: 28935") {
		t.Fatalf("missing SR-MESH socks5 proxy:\n%s", meshOn)
	}
	if !strings.Contains(meshOn, "  - IP-CIDR,100.64.0.0/10,SR-MESH,no-resolve\n") {
		t.Fatalf("missing 100.64.0.0/10 SR-MESH rule:\n%s", meshOn)
	}
	if !strings.Contains(meshOn, "route-exclude-address:") || !strings.Contains(meshOn, "    - 10.0.0.0/8\n") {
		t.Fatalf("RFC1918 LAN route-exclude-address should remain active even when SR-MESH is on:\n%s", meshOn)
	}
	if strings.Contains(meshOn, "    - 100.64.0.0/10\n") {
		t.Fatalf("100.64.0.0/10 should not be excluded from TUN when built-in SR-MESH is active:\n%s", meshOn)
	}
	meshOn2 := buildManagedMihomoYAML(meshOn, "127.0.0.1:28932", "sec", 28933, true, false, true)
	if strings.Count(meshOn2, "name: SR-MESH,") != 1 || strings.Count(meshOn2, "IP-CIDR,100.64.0.0/10,SR-MESH,no-resolve") != 1 {
		t.Fatalf("duplicate SR-MESH entries after rewrite:\n%s", meshOn2)
	}
	meshOff := buildManagedMihomoYAML(meshOn2, "127.0.0.1:28932", "sec", 28933, true, false, false)
	if strings.Contains(meshOff, "SR-MESH") || !strings.Contains(meshOff, "    - 100.64.0.0/10\n") {
		t.Fatalf("SR-MESH should be stripped and 100.64.0.0/10 route-exclude-address restored when disabled:\n%s", meshOff)
	}

	// Verify SR-EXIT-GUARD + SR-EXIT-PROBE Fail-Closed Kill-Switch injection, SSFP options,
	// IPv6 local DIRECT exceptions before ::/0 REJECT, dynamic siteOrigin exemption, and idempotency.
	prevSite := siteOrigin
	siteOrigin = "https://console.example.test"
	defer func() { siteOrigin = prevSite }()

	rawSR := strings.Join([]string{
		"proxies:",
		"  - name: p1",
		"proxy-groups:",
		"  - name: SmartRealm",
		"    type: url-test",
		"    proxies:",
		"      - p1",
		"  - name: SSFP · Apple",
		"    type: url-test",
		"    proxies:",
		"      - p1",
		"rules:",
		"  - DOMAIN,console.example.test,SmartRealm",
		"  - DOMAIN-SUFFIX,chatgpt.com,SmartRealm",
		"  - MATCH,SmartRealm",
	}, "\n")
	guarded := buildManagedMihomoYAML(rawSR, "127.0.0.1:28932", "sec", 28933, true, false, true)
	if !strings.Contains(guarded, `name: SR-EXIT-PROBE, type: select, proxies: [SmartRealm, "SSFP · Apple"]`) {
		t.Fatalf("missing SR-EXIT-PROBE group with SSFP:\n%s", guarded)
	}
	if !strings.Contains(guarded, `name: SR-EXIT-GUARD, type: select, proxies: [SmartRealm, "SSFP · Apple", REJECT]`) {
		t.Fatalf("missing SR-EXIT-GUARD group with SSFP:\n%s", guarded)
	}
	if !strings.Contains(guarded, "  - DOMAIN,api.ipify.org,SR-EXIT-PROBE\n") {
		t.Fatalf("api.ipify.org must always be prepended to SR-EXIT-PROBE even when omitted upstream:\n%s", guarded)
	}
	if !strings.Contains(guarded, "  - DOMAIN,console.example.test,SmartRealm\n") {
		t.Fatalf("siteOrigin host must remain exempt on SmartRealm:\n%s", guarded)
	}
	if !strings.Contains(guarded, "  - DOMAIN-SUFFIX,chatgpt.com,SR-EXIT-GUARD\n") || !strings.Contains(guarded, "  - MATCH,SR-EXIT-GUARD") {
		t.Fatalf("user rules must route through SR-EXIT-GUARD:\n%s", guarded)
	}
	idxLoopback := strings.Index(guarded, "  - IP-CIDR6,::1/128,DIRECT,no-resolve\n")
	idxLinkLocal := strings.Index(guarded, "  - IP-CIDR6,fe80::/10,DIRECT,no-resolve\n")
	idxULA := strings.Index(guarded, "  - IP-CIDR6,fc00::/7,DIRECT,no-resolve\n")
	idxReject := strings.Index(guarded, "  - IP-CIDR6,::/0,REJECT,no-resolve\n")
	if idxLoopback < 0 || idxLinkLocal < 0 || idxULA < 0 || idxReject < 0 || !(idxLoopback < idxReject && idxLinkLocal < idxReject && idxULA < idxReject) {
		t.Fatalf("IPv6 local DIRECT rules must appear before IP-CIDR6,::/0,REJECT:\n%s", guarded)
	}
	guarded2 := buildManagedMihomoYAML(guarded, "127.0.0.1:28932", "sec", 28933, true, false, true)
	if strings.Count(guarded2, "name: SR-EXIT-GUARD,") != 1 ||
		strings.Count(guarded2, "name: SR-EXIT-PROBE,") != 1 ||
		strings.Count(guarded2, "DOMAIN,api.ipify.org,SR-EXIT-PROBE") != 1 ||
		strings.Count(guarded2, "IP-CIDR6,::1/128,DIRECT,no-resolve") != 1 ||
		strings.Count(guarded2, "IP-CIDR6,::/0,REJECT,no-resolve") != 1 {
		t.Fatalf("duplicate SR-EXIT-GUARD/PROBE or IPv6 rules after rewrite:\n%s", guarded2)
	}
}

func TestMigrateLegacyDataDir(t *testing.T) {
	home := t.TempDir()
	oldDir := filepath.Join(home, ".smartrealm-agent")
	if err := os.MkdirAll(filepath.Join(oldDir, "tsnet"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(oldDir, "config.json"), []byte(`{"deviceId":"abc"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(oldDir, "tsnet", "tailscaled.state"), []byte("state-data"), 0o600); err != nil {
		t.Fatal(err)
	}

	got := migrateLegacyDataDir(home)
	want := filepath.Join(home, ".cloudrealm")
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
	raw, err := os.ReadFile(filepath.Join(want, "config.json"))
	if err != nil || string(raw) != `{"deviceId":"abc"}` {
		t.Fatalf("migrated config.json mismatch: %q err=%v", string(raw), err)
	}
	st, err := os.ReadFile(filepath.Join(want, "tsnet", "tailscaled.state"))
	if err != nil || string(st) != "state-data" {
		t.Fatalf("migrated tsnet state mismatch: %q err=%v", string(st), err)
	}
}
