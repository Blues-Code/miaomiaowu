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
	"time"
)

func setupFakeCoreInstall(t *testing.T, home string) {
	t.Helper()
	t.Setenv("HOME", home)
	coreDir := filepath.Join(agentDataDir(), "core")
	if err := os.MkdirAll(coreDir, 0o700); err != nil {
		t.Fatal(err)
	}
	binName := "mihomo"
	if filepath.Separator == '\\' {
		binName = "mihomo.exe"
	}
	// Dummy >1 MiB binary + GeoSite.dat so IsInstalled() returns true
	if err := os.WriteFile(filepath.Join(coreDir, binName), make([]byte, (1<<20)+16), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(coreDir, "GeoSite.dat"), []byte("geosite"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(coreDir, "Country.mmdb"), []byte("mmdb"), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestDetachForHotUpgradeHardLockPreventsStopKillingMihomo(t *testing.T) {
	tmpHome := t.TempDir()
	setupFakeCoreInstall(t, tmpHome)

	cfg := &AgentConfig{ManagedEnabled: true, ManagedSecret: "sr-test-secret", DisableManagedSysProxy: true}
	cm := newCoreManager(filepath.Join(tmpHome, "config.json"), cfg)

	// Write a sentinel PID file (current process PID would kill the test itself if Stop() violated the detached lock!)
	pidPath := cm.pidFilePath()
	if err := os.WriteFile(pidPath, []byte("999999"), 0o600); err != nil {
		t.Fatal(err)
	}
	cm.mu.Lock()
	cm.running = true
	cm.stopCh = make(chan struct{})
	cm.mu.Unlock()

	cm.DetachForHotUpgrade()

	// Both Stop() and stopProcessOnly() MUST be strict no-ops once detached
	cm.stopProcessOnly()
	cm.Stop()

	if _, err := os.Stat(pidPath); err != nil {
		t.Fatalf("expected detached Stop() to leave mihomo.pid untouched, got err=%v", err)
	}
}

func TestAdoptIfRunningZeroChurnAndPreservesTrippedKillSwitch(t *testing.T) {
	tmpHome := t.TempDir()
	setupFakeCoreInstall(t, tmpHome)

	for _, tc := range []struct {
		name            string
		liveGuard       string
		wantBlocked     bool
		wantZeroPutCall bool
	}{
		{
			name:            "healthy_zero_churn_handover",
			liveGuard:       "SmartRealm",
			wantBlocked:     false,
			wantZeroPutCall: true,
		},
		{
			name:            "tripped_killswitch_preserved_across_upgrade",
			liveGuard:       "REJECT",
			wantBlocked:     true,
			wantZeroPutCall: true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var putCount atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodPut {
					putCount.Add(1)
				}
				w.Header().Set("Content-Type", "application/json")
				switch r.URL.Path {
				case "/version":
					_, _ = w.Write([]byte(`{"version":"v1.19.0"}`))
				case "/proxies/" + exitGuardGroupName:
					_ = json.NewEncoder(w).Encode(map[string]any{"now": tc.liveGuard})
				case "/proxies/" + exitProbeGroupName:
					_ = json.NewEncoder(w).Encode(map[string]any{"now": "SmartRealm"})
				default:
					_, _ = w.Write([]byte(`{}`))
				}
			}))
			defer srv.Close()

			cfg := &AgentConfig{
				ManagedEnabled:         true,
				ManagedSecret:          "sr-test-secret",
				DisableManagedSysProxy: true,
				MeshMode:               "off",
			}
			cm := newCoreManager(filepath.Join(tmpHome, "config.json"), cfg)
			cm.ctrlURL = srv.URL

			// Write a minimal up-to-date config.yaml so needsReload == false
			var b strings.Builder
			b.WriteString(geoxURLSection(cfg.ManagedSecret))
			b.WriteString("rules:\n")
			for _, line := range meshInfraRuleLines(managedProxyBypassHosts(managedWebRTCStunHosts()...)) {
				b.WriteString(line + "\n")
			}
			b.WriteString("  - DOMAIN,api.ipify.org," + exitProbeGroupName + "\n")
			b.WriteString("  - IP-CIDR6,::1/128,DIRECT,no-resolve\n")
			b.WriteString("  - MATCH," + exitGuardGroupName + "\n")
			if err := os.WriteFile(cm.configYAMLPath(), []byte(b.String()), 0o600); err != nil {
				t.Fatal(err)
			}

			adopted := cm.AdoptIfRunning(context.Background())
			if !adopted {
				t.Fatalf("expected AdoptIfRunning to succeed")
			}
			defer cm.DetachForHotUpgrade()

			cm.mu.Lock()
			gotBlocked := cm.exitGuardBlocked
			cm.mu.Unlock()
			if gotBlocked != tc.wantBlocked {
				t.Fatalf("exitGuardBlocked=%v, want %v", gotBlocked, tc.wantBlocked)
			}
			if tc.wantZeroPutCall && putCount.Load() != 0 {
				t.Fatalf("expected 0 PUT calls on already-aligned Mihomo handover, got %d", putCount.Load())
			}
		})
	}
}

func TestMeshStopForHotUpgradeSkipsCoreConfigRewriteCallback(t *testing.T) {
	tmpHome := t.TempDir()
	cfg := &AgentConfig{MeshMode: "builtin"}
	mm := newMeshManager(filepath.Join(tmpHome, "config.json"), cfg)

	var callbackFired atomic.Bool
	mm.SetOnStateChange(func(active bool) {
		callbackFired.Store(true)
	})
	mm.mu.Lock()
	mm.running = true
	mm.mu.Unlock()

	mm.StopForHotUpgrade()
	time.Sleep(50 * time.Millisecond)

	if callbackFired.Load() {
		t.Fatalf("expected StopForHotUpgrade NOT to fire onStateChange(false)")
	}
}
