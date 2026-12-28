package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestSecurityStatePersistHydrateAndIncrementalCloudSync(t *testing.T) {
	tmp := t.TempDir()
	cfgPath := filepath.Join(tmp, "config.json")

	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var received []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/smartrealm/overview" {
			http.NotFound(w, r)
			return
		}
		raw, _ := io.ReadAll(r.Body)
		var m map[string]any
		_ = json.Unmarshal(raw, &m)
		mu.Lock()
		received = append(received, m)
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer srv.Close()

	cfg := &AgentConfig{
		Server:     srv.URL,
		DeviceID:   "dev-test-1",
		FID:        "sub-test",
		PrivateKey: base64.StdEncoding.EncodeToString(priv),
		SplitMode:  "smart",
	}
	cm1 := newCoreManager(cfgPath, cfg)

	now := time.Now().Unix()
	var c1 mihomoConnItem
	c1.ID = "conn-1"
	c1.Upload = 1000
	c1.Download = 4000
	c1.Chains = []string{"SSFP · Apple", "SR-EXIT-GUARD"}
	c1.Rule = "ProcessNameRegex"
	c1.RulePayload = claudeHardLockNameRegex
	c1.Metadata.Host = "api.anthropic.com"
	c1.Metadata.Process = "claude.exe"
	c1.Metadata.ProcessPath = "/Users/wei/.npm-global/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe"

	cm1.monitor.IngestConnections([]mihomoConnItem{c1}, now)
	cm1.recordSecurityEvent("rule", "warn", "网络锁已拦截偏离家宽连接", "claude -> datadog")
	cm1.recordCheckupSnapshot(LocalCheckupReport{
		CheckedAt:   now,
		SplitMode:   "smart",
		ListedCount: 0,
		IPPure:      IPPureResult{OK: true, IP: "198.51.100.1", FraudScore: 11, Grade: "极纯净", CheckedAt: now},
		Leaks:       []CheckupLeakItem{{ID: "ipv6-block", Label: "IPv6 泄漏阻断", OK: true}},
		Services:    []CheckupServiceItem{{ID: "claude", Name: "Claude", Group: "ai", Status: "ok", LatencyMs: 620}},
	})

	if err := cm1.SaveSecurityStateNow(); err != nil {
		t.Fatalf("SaveSecurityStateNow failed: %v", err)
	}

	// Simulate restart / hot-upgrade: brand-new CoreManager loads everything from disk!
	cm2 := newCoreManager(cfgPath, cfg)
	snap := cm2.monitor.Snapshot()
	if len(snap.Domains) != 1 || snap.Domains[0].Host != "api.anthropic.com" || snap.Domains[0].HitCount != 1 || snap.Domains[0].ActiveCount != 0 {
		t.Fatalf("expected hydrated domain with ActiveCount=0, got %+v", snap.Domains)
	}
	chkStore := cm2.CheckupStoreSnapshot()
	if chkStore.Latest == nil || chkStore.Latest.IPPure.FraudScore != 11 || len(chkStore.History) != 1 {
		t.Fatalf("expected hydrated checkup snapshot, got %+v", chkStore)
	}
	if evs := cm2.SecurityEvents(); len(evs) != 1 || evs[0].Title != "网络锁已拦截偏离家宽连接" {
		t.Fatalf("expected hydrated security events, got %+v", evs)
	}

	// First cloud sync pushes checkup + 1 domain delta + 1 app delta + 1 event
	if err := cm2.SyncSecurityToCloud(context.Background()); err != nil {
		t.Fatalf("first SyncSecurityToCloud failed: %v", err)
	}
	mu.Lock()
	if len(received) != 1 {
		t.Fatalf("expected 1 cloud sync call, got %d", len(received))
	}
	p1 := received[0]
	mu.Unlock()
	if p1["kind"] != "securitySync" || p1["checkup"] == nil || p1["domainDeltas"] == nil || p1["appDeltas"] == nil {
		t.Fatalf("missing fields in first securitySync payload: %+v", p1)
	}

	// Second immediate sync with no new traffic should be a complete no-op (0 HTTP calls)
	if err := cm2.SyncSecurityToCloud(context.Background()); err != nil {
		t.Fatalf("noop SyncSecurityToCloud failed: %v", err)
	}
	mu.Lock()
	if len(received) != 1 {
		t.Fatalf("expected 0 extra calls when nothing changed, got %d", len(received))
	}
	mu.Unlock()

	// New connection adds incremental delta (+1 hit, +500 up, +1500 down)
	var c2 mihomoConnItem
	c2 = c1
	c2.ID = "conn-2"
	c2.Upload = 500
	c2.Download = 1500
	cm2.monitor.IngestConnections([]mihomoConnItem{c2}, now+10)

	if err := cm2.SyncSecurityToCloud(context.Background()); err != nil {
		t.Fatalf("delta SyncSecurityToCloud failed: %v", err)
	}
	mu.Lock()
	if len(received) != 2 {
		t.Fatalf("expected 2 total cloud sync calls, got %d", len(received))
	}
	p2 := received[1]
	mu.Unlock()
	doms, _ := p2["domainDeltas"].([]any)
	if len(doms) != 1 {
		t.Fatalf("expected 1 incremental domain delta, got %+v", p2["domainDeltas"])
	}
	dm := doms[0].(map[string]any)
	if int(dm["hitDelta"].(float64)) != 1 || int(dm["downloadDelta"].(float64)) != 1500 {
		t.Fatalf("expected incremental hitDelta=1 downloadDelta=1500, got %+v", dm)
	}
	if p2["checkup"] != nil {
		t.Fatalf("already-synced checkup should not be re-sent")
	}
}
