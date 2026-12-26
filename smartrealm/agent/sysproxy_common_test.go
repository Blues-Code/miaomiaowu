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

	out := buildManagedMihomoYAML(raw, "127.0.0.1:28932", "sec", 28933, false, false)
	if !strings.Contains(out, "  - DOMAIN,mesh.example.test,DIRECT\n") {
		t.Fatalf("missing DIRECT rule in output:\n%s", out)
	}
	if !strings.Contains(out, "    - 'mesh.example.test'\n") {
		t.Fatalf("missing fake-ip-filter entry in output:\n%s", out)
	}

	// Verify idempotency when rewritten on startup
	out2 := buildManagedMihomoYAML(out, "127.0.0.1:28932", "sec", 28933, false, false)
	if strings.Count(out2, "DOMAIN,mesh.example.test,DIRECT") != 1 {
		t.Fatalf("duplicate DIRECT rule after rewrite:\n%s", out2)
	}
	if strings.Count(out2, "'mesh.example.test'") != 1 {
		t.Fatalf("duplicate fake-ip-filter after rewrite:\n%s", out2)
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
