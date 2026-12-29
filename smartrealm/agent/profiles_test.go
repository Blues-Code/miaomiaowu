package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

const sampleThirdPartyYAML = `port: 7890
socks-port: 7891
allow-lan: false
external-controller: 127.0.0.1:9090
secret: old-secret
dns:
  enable: true
  ipv6: true
  nameserver:
    - 8.8.8.8
proxies:
  - {name: "Airport-HK-01", type: ss, server: 198.51.100.10, port: 443, cipher: aes-128-gcm, password: demo}
  - {name: "Airport-JP-02", type: ss, server: 198.51.100.11, port: 443, cipher: aes-128-gcm, password: demo}
proxy-groups:
  - name: Proxy
    type: select
    proxies:
      - Airport-HK-01
      - Airport-JP-02
rules:
  - DOMAIN-SUFFIX,example.org,Proxy
  - MATCH,Proxy
`

func TestBuildUnmanagedCustomMihomoYAMLZeroSmartRealmInjection(t *testing.T) {
	out, err := buildUnmanagedCustomMihomoYAML(sampleThirdPartyYAML, "127.0.0.1:28932", "sec123", 28933, false, true)
	if err != nil {
		t.Fatal(err)
	}

	// Must normalize local runtime ports/controller
	for _, want := range []string{
		"mixed-port: 28933",
		"allow-lan: true",
		"external-controller: 127.0.0.1:28932",
		"secret: 'sec123'",
		"Airport-HK-01",
		"Airport-JP-02",
		"DOMAIN-SUFFIX,example.org,Proxy",
		"MATCH,Proxy",
		"ipv6: true", // Original DNS settings preserved untouched!
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("expected unmanaged custom YAML to contain %q, got:\n%s", want, out)
		}
	}

	// Must NEVER inject any SmartRealm managed groups, exit guards, Claude locks, or mesh bypasses
	for _, forbidden := range []string{
		exitGuardGroupName,
		exitProbeGroupName,
		fastTrackGroupName,
		meshSocksProxyName,
		"SmartRealm",
		claudeHardLockNameRegex,
		ipv6DomainRejectRegex,
		"SSFP",
	} {
		if strings.Contains(out, forbidden) {
			t.Fatalf("unmanaged custom YAML MUST NOT contain SmartRealm artifact %q", forbidden)
		}
	}
}

func TestValidateCustomClashYAML(t *testing.T) {
	if err := validateCustomClashYAML("<html><body>Login</body></html>"); err == nil {
		t.Fatal("expected HTML response to fail validation")
	}
	if err := validateCustomClashYAML("dm1lc3M6Ly9leGFtcGxlCg=="); err == nil {
		t.Fatal("expected raw base64 blob to fail validation")
	}
	if err := validateCustomClashYAML(sampleThirdPartyYAML); err != nil {
		t.Fatalf("expected valid Clash YAML to pass, got: %v", err)
	}
}

func TestReadCustomGroupStateWithoutSmartRealmSuffix(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/proxies" {
			http.NotFound(w, r)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"proxies": map[string]any{
				"GLOBAL": map[string]any{"type": "Selector", "all": []string{"Proxy", "DIRECT"}, "now": "Proxy"},
				"Proxy": map[string]any{
					"type": "Selector",
					"all":  []string{"Airport-HK-01", "Airport-JP-02", "DIRECT"},
					"now":  "Airport-JP-02",
				},
				"Airport-HK-01": map[string]any{"type": "Shadowsocks"},
				"Airport-JP-02": map[string]any{"type": "Shadowsocks"},
			},
		})
	}))
	defer srv.Close()

	st, chosen, avail, err := readCustomGroupState(context.Background(), srv.URL, "", "")
	if err != nil {
		t.Fatalf("readCustomGroupState failed: %v", err)
	}
	if chosen != "Proxy" {
		t.Fatalf("expected chosen group 'Proxy', got %q (avail=%v)", chosen, avail)
	}
	if len(st.routes) != 2 || st.nowClean != "Airport-JP-02" {
		t.Fatalf("expected 2 custom routes with active 'Airport-JP-02', got routes=%v now=%q", st.routes, st.nowClean)
	}
}

func TestCustomProfileBlocksSmartRealmServicesAndTelemetry(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)
	cfgPath := filepath.Join(tmp, "config.json")

	var serverHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		serverHits.Add(1)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer srv.Close()

	cfg := &AgentConfig{
		Server:         srv.URL,
		DeviceID:       "dev-12345678",
		FID:            "sub-1",
		SubURL:         srv.URL + "/sub",
		PrivateKey:     "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
		ManagedEnabled: true,
	}
	cm := newCoreManager(cfgPath, cfg)

	// 1. Default SmartRealm profile -> services allowed
	if ok, why := cm.SmartRealmServicesAllowed(); !ok {
		t.Fatalf("expected SmartRealm services allowed initially, got blocked: %s", why)
	}

	// 2. Import custom profile (without starting Mihomo binary) and set active
	prof, err := cm.ImportCustomProfile(context.Background(), "我的外部机场", "", sampleThirdPartyYAML, false)
	if err != nil {
		t.Fatalf("ImportCustomProfile failed: %v", err)
	}
	if prof.NodeCount != 2 || prof.Kind != "custom" {
		t.Fatalf("unexpected imported profile: %+v", prof)
	}
	cm.mu.Lock()
	cm.cfg.ActiveProfileID = prof.ID
	cm.mu.Unlock()

	// 3. Under custom profile: SmartRealm services MUST be blocked with clear reason
	if ok, why := cm.SmartRealmServicesAllowed(); ok || why == "" {
		t.Fatalf("expected SmartRealm services BLOCKED on custom profile, got ok=%v why=%q", ok, why)
	}
	// Routing split & SSFP mutations MUST be rejected
	if err := cm.SetRoutingSplitConfig(context.Background(), RoutingSplitConfig{Mode: "smart"}); err == nil {
		t.Fatal("expected SetRoutingSplitConfig to be rejected on custom profile")
	}
	if err := cm.SetSSFPMode(context.Background(), true); err == nil {
		t.Fatal("expected SetSSFPMode to be rejected on custom profile")
	}
	// Cloud telemetry sync MUST send ZERO HTTP requests
	cm.recordSecurityEvent("guard", "info", "test", "detail")
	if err := cm.SyncSecurityToCloud(context.Background()); err != nil {
		t.Fatalf("SyncSecurityToCloud unexpected err: %v", err)
	}
	if serverHits.Load() != 0 {
		t.Fatalf("expected 0 cloud requests while on custom profile, got %d", serverHits.Load())
	}

	// 4. Snapshot exposes clear gate state
	snap := cm.ProfilesSnapshot()
	if snap.ActiveKind != "custom" || snap.ServicesAllowed || snap.ServicesBlockWhy == "" {
		t.Fatalf("unexpected ProfilesSnapshot: %+v", snap)
	}
	if len(snap.Profiles) != 2 {
		t.Fatalf("expected 2 profiles (smartrealm + custom), got %d", len(snap.Profiles))
	}

	// 5. Missing SmartRealm subscription on bound account also gates server services
	cm.mu.Lock()
	cm.cfg.ActiveProfileID = smartRealmProfileID
	cm.cfg.SubURL = ""
	cm.cfg.FID = ""
	cm.mu.Unlock()
	cm.SetSmartRealmSubState("missing", "未分配订阅", true)
	if ok, why := cm.SmartRealmServicesAllowed(); ok || why == "" {
		t.Fatalf("expected unsubscribed account to block server-backed services, got ok=%v why=%q", ok, why)
	}

	// 6. Self-hosted Custom Remote Relay & Custom Headscale unlock ONLY their respective services
	// while keeping SmartRealm official services (ExitGuard / Cloud Telemetry) strictly blocked!
	cm.mu.Lock()
	cm.cfg.ActiveProfileID = prof.ID
	cm.cfg.CustomRemoteRelayURL = "https://relay.selfhosted.example"
	cm.cfg.CustomRemoteRelayKey = "priv-key"
	cm.cfg.CustomMeshControlURL = "https://hs.selfhosted.example"
	cm.cfg.CustomMeshAuthKey = "hs-auth-key"
	cm.mu.Unlock()

	if ok, _ := cm.SmartRealmServicesAllowed(); ok {
		t.Fatal("SmartRealmServicesAllowed must remain false under custom external profile")
	}
	if ok, custom, _ := cm.RemoteServiceAllowed(); !ok || !custom {
		t.Fatalf("expected RemoteServiceAllowed=(true, true) with self-hosted relay, got (%v, %v)", ok, custom)
	}
	if ok, custom, _ := cm.MeshServiceAllowed(); !ok || !custom {
		t.Fatalf("expected MeshServiceAllowed=(true, true) with self-hosted Headscale, got (%v, %v)", ok, custom)
	}
	snap2 := cm.ProfilesSnapshot()
	if !snap2.RemoteAllowed || !snap2.RemoteUsingCustom || !snap2.CustomRemoteHasKey {
		t.Fatalf("unexpected remote self-hosted snapshot: %+v", snap2)
	}
	if !snap2.MeshAllowed || !snap2.MeshUsingCustom || !snap2.CustomMeshHasAuthKey {
		t.Fatalf("unexpected mesh self-hosted snapshot: %+v", snap2)
	}
	_ = os.RemoveAll(tmp)
}

func TestCleanupAccountDataOnUnbindWipesAllSubscriptionsAndPreservesCoreBinary(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)
	baseDir := filepath.Join(tmp, ".cloudrealm")
	cfgPath := filepath.Join(baseDir, "config.json")

	mustWrite := func(rel, content string) string {
		p := filepath.Join(baseDir, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}

	// Sensitive account & subscription files that MUST be removed
	mustDelete := []string{
		mustWrite("config.json", `{"deviceId":"dev-1"}`),
		mustWrite("security_state.json", `{"domains":[]}`),
		mustWrite("traffic.json", `{"up":123}`),
		mustWrite(filepath.Join("tsnet", "tailscaled.state"), "official-key"),
		mustWrite(filepath.Join("tsnet-custom", "tailscaled.state"), "custom-key"),
		mustWrite(filepath.Join("core", "config.yaml"), "active-yaml"),
		mustWrite(filepath.Join("core", "profiles", "smartrealm.raw.yaml"), "sr-sub"),
		mustWrite(filepath.Join("core", "profiles", "custom-abc.raw.yaml"), "custom-sub"),
	}
	// Public stateless engine assets that MUST be preserved
	mustKeep := []string{
		mustWrite(filepath.Join("core", "mihomo"), "binary"),
		mustWrite(filepath.Join("core", "GeoSite.dat"), "geosite"),
		mustWrite(filepath.Join("core", "Country.mmdb"), "mmdb"),
	}

	cleanupAccountDataOnUnbind(cfgPath)

	for _, p := range mustDelete {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Fatalf("expected sensitive file %s to be deleted on unbind", p)
		}
	}
	for _, p := range mustKeep {
		if _, err := os.Stat(p); err != nil {
			t.Fatalf("expected public engine asset %s to be preserved on unbind: %v", p, err)
		}
	}
}
