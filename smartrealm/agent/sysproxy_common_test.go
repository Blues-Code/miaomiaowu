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
	if !strings.Contains(out, "  - DOMAIN,mesh.example.test,DIRECT "+splitRuleMarker+"\n") {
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

func TestParseMacIPConfigPacketDNS(t *testing.T) {
	sample := `op = BOOTREPLY
htype = 1
yiaddr = 10.61.8.105
server_identifier (ip): 10.61.8.1
domain_name_server (ip_mult): {10.60.6.66, 10.60.6.77, 198.18.0.2, 127.0.0.1}
domain_name (string): corp.internal.example
`
	servers, doms := parseMacIPConfigPacketDNS(sample)
	if len(servers) != 2 || servers[0] != "10.60.6.66" || servers[1] != "10.60.6.77" {
		t.Fatalf("unexpected DHCP DNS servers: %#v", servers)
	}
	if len(doms) != 1 || doms[0] != "corp.internal.example" {
		t.Fatalf("unexpected DHCP search domains: %#v", doms)
	}
}

func TestTUNSplitHorizonDNSRewrite(t *testing.T) {
	prevDNS := localSystemDNSFunc
	prevSearch := localDNSSearchFunc
	defer func() {
		localSystemDNSFunc = prevDNS
		localDNSSearchFunc = prevSearch
	}()

	localSystemDNSFunc = func() []string { return []string{"10.60.6.66", "10.60.6.77"} }
	localDNSSearchFunc = func() []string { return []string{"corp.example.net"} }

	raw := strings.Join([]string{
		"dns:",
		"  enable: true",
		"  enhanced-mode: fake-ip",
		"  fake-ip-filter:",
		"    - '*.lan'",
		"    - +.corp-split.example",
		"  nameserver-policy:",
		"    +.corp-split.example:",
		"      - system",
		"      - https://223.5.5.5/dns-query",
		"      - https://doh.pub/dns-query",
		"    +.ts.net:",
		"      - 100.100.100.100",
		"      - system",
		"    geosite:cn,private:",
		"      - https://223.5.5.5/dns-query",
		"proxies:",
		"  - name: p1",
		"rules:",
		"  - MATCH,DIRECT",
	}, "\n")

	splitCfg := RoutingSplitConfig{Mode: "smart"}

	out := buildManagedMihomoYAMLFull(raw, "127.0.0.1:28932", "sec", 28933, true, false, true, splitCfg, false)

	// 1. Key starting with `- system` + private local DNS must resolve exclusively via local DHCP DNS (no DoH race)
	wantCorpBlock := "    +.corp-split.example:\n      - 10.60.6.66\n      - 10.60.6.77\n"
	if !strings.Contains(out, wantCorpBlock) {
		t.Fatalf("expected split-horizon system policy to use local DHCP DNS exclusively:\n%s", out)
	}
	// Ensure public DoH did not remain under +.corp-split.example
	idxCorp := strings.Index(out, "    +.corp-split.example:")
	idxTS := strings.Index(out, "    +.ts.net:")
	if idxCorp < 0 || idxTS < 0 || strings.Contains(out[idxCorp:idxTS], "223.5.5.5") {
		t.Fatalf("public DoH should not race against private local DHCP DNS for split-horizon policy:\n%s", out)
	}

	// 2. Key with `- system` NOT first (e.g. +.ts.net) preserves primary entry and substitutes system in-place
	wantTSBlock := "    +.ts.net:\n      - 100.100.100.100\n      - 10.60.6.66\n      - 10.60.6.77\n"
	if !strings.Contains(out, wantTSBlock) {
		t.Fatalf("expected +.ts.net to keep 100.100.100.100 and expand system:\n%s", out)
	}

	// 3. DHCP search domain added to fake-ip-filter & nameserver-policy
	if !strings.Contains(out, "+.corp.example.net") {
		t.Fatalf("expected DHCP search domain in fake-ip-filter and nameserver-policy:\n%s", out)
	}

	// 4. Non-RFC1918 local DNS gets /32 route-exclude-address so it never loops into utun
	localSystemDNSFunc = func() []string { return []string{"114.114.114.114"} }
	localDNSSearchFunc = func() []string { return nil }
	outPub := buildManagedMihomoYAMLFull(raw, "127.0.0.1:28932", "sec", 28933, true, false, true, RoutingSplitConfig{Mode: "smart"}, false)
	if !strings.Contains(outPub, "    - 114.114.114.114/32\n") {
		t.Fatalf("non-RFC1918 local DNS should be added to tun.route-exclude-address:\n%s", outPub)
	}
	if !strings.Contains(outPub, "      - 114.114.114.114\n      - https://223.5.5.5/dns-query\n") {
		t.Fatalf("public DHCP DNS should keep DoH fallback entries:\n%s", outPub)
	}
}

func TestCoreManagerReloadingTUNStatusContinuity(t *testing.T) {
	m := &CoreManager{
		cfg:          &AgentConfig{},
		running:      false,
		reloadingTUN: true,
		sysProxyOn:   true,
		tunOn:        true,
	}
	if !m.IsRunning() {
		t.Fatalf("IsRunning must stay true during in-place TUN reload")
	}
	st := m.Status(false)
	if !st.CoreRunning || st.Mode != "builtin" || !st.SystemProxy {
		t.Fatalf("Status must stay builtin/running without flashing offline during TUN reload: %+v", st)
	}
}
