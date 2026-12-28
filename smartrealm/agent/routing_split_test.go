package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestSmartSplitAndReversibleGlobalToggle(t *testing.T) {
	upstream := `mode: rule
find-process-mode: off
proxies:
  - type: vmess
    name: "Hop · WgetCloud-HK01" # inline comment
    server: hk01.example.invalid
    port: 443
  - {name: "Hop · JMS-JP01", type: ss, server: jp01.example.invalid, port: 443}
  - name: "WgetCloud-HK01 → SmartRealm"
    type: vless
    server: 198.51.100.10
    port: 443
    dialer-proxy: "Hop · WgetCloud-HK01"
proxy-groups:
  - {name: SmartRealm, type: url-test, proxies: ["WgetCloud-HK01 → SmartRealm"]}
  - name: "SSFP · Apple"
    type: url-test
    proxies:
      - "WgetCloud-HK01 → SmartRealm"
rules:
  - AND,((NETWORK,UDP),(DST-PORT,443)),REJECT
  - GEOIP,CN,DIRECT
  - MATCH,SmartRealm
`

	hops := extractHopProxyNames(upstream)
	if len(hops) != 2 || hops[0] != "Hop · WgetCloud-HK01" || hops[1] != "Hop · JMS-JP01" {
		t.Fatalf("unexpected hops extracted: %v", hops)
	}

	split := RoutingSplitConfig{
		Mode:          "smart",
		CustomDomains: []string{"https://x.com/home", "*.reddit.com", "bad,DIRECT\n"},
		AppRules: []AppRouteRule{
			{ID: "chrome", Name: "Chrome", Match: "/Applications/Google Chrome.app/", MatchBy: "path", Policy: "fast"},
			{ID: "claude", Name: "Claude", Match: "/Applications/Claude.app/", MatchBy: "path", Policy: "guard"},
			{ID: "codex", Name: "Codex", Match: "codex", MatchBy: "name", Policy: "guard"},
			{ID: "winclaude", Name: "WinClaude", Match: "Claude.exe", MatchBy: "name", Policy: "guard"},
			{ID: "wechat", Name: "WeChat", Match: "/Applications/WeChat.app", MatchBy: "path", Policy: "direct"},
			{ID: "evil", Name: "Evil #1", Match: "/Applications/Bad # comment.app", MatchBy: "path", Policy: "guard"},
			{ID: "ctrl", Name: "Ctrl", Match: "bad\x00app", MatchBy: "name", Policy: "guard"},
		},
	}

	smartYAML := buildManagedMihomoYAML(upstream, "127.0.0.1:28932", "sec", 28933, true, false, true, split)

	// 1. Header enforces find-process-mode: strict and TLS/QUIC sniffer
	if !strings.Contains(smartYAML, "find-process-mode: strict\n") {
		t.Fatal("expected find-process-mode: strict in managed header")
	}
	if strings.Contains(smartYAML, "find-process-mode: off") {
		t.Fatal("upstream find-process-mode: off must be stripped")
	}
	if !strings.Contains(smartYAML, "sniffer:\n  enable: true\n") {
		t.Fatal("expected managed sniffer block")
	}

	// 2. SR-FAST group injected over Hop proxies
	if !strings.Contains(smartYAML, "name: SR-FAST, type: url-test") {
		t.Fatalf("expected SR-FAST url-test group in smart YAML:\n%s", smartYAML)
	}
	if !strings.Contains(smartYAML, `"Hop · WgetCloud-HK01"`) || !strings.Contains(smartYAML, `"Hop · JMS-JP01"`) {
		t.Fatal("expected both Hop proxies inside SR-FAST")
	}

	// 3. Per-app rules, targeted QUIC REJECT, case-insensitive matchers & high-trust domains
	for _, want := range []string{
		`IP-CIDR,127.0.0.0/8,DIRECT,no-resolve`,
		`IP-CIDR,192.168.0.0/16,DIRECT,no-resolve`,
		`'AND,((NETWORK,UDP),(DST-PORT,443),(PROCESS-PATH-REGEX,(?i)^/Applications/Claude\.app/.*)),REJECT'`,
		`'PROCESS-PATH-REGEX,(?i)^/Applications/Claude\.app/.*,SR-EXIT-GUARD'`,
		`'PROCESS-NAME,codex,SR-EXIT-GUARD'`,
		`'PROCESS-NAME-REGEX,(?i)^Claude\.exe$,SR-EXIT-GUARD'`,
		`'PROCESS-PATH-REGEX,(?i)^/Applications/Google Chrome\.app/.*,SR-FAST'`,
		`'PROCESS-PATH-REGEX,(?i)^/Applications/WeChat\.app/.*,DIRECT'`,
		`'PROCESS-PATH-REGEX,(?i)^/Applications/Bad # comment\.app/.*,SR-EXIT-GUARD'`,
		`'AND,((NETWORK,UDP),(DST-PORT,443),(DOMAIN-SUFFIX,claude.ai)),REJECT'`,
		`DOMAIN-SUFFIX,claude.ai,SR-EXIT-GUARD`,
		`DOMAIN-SUFFIX,challenges.cloudflare.com,SR-EXIT-GUARD`,
		`DOMAIN-SUFFIX,x.com,SR-EXIT-GUARD`,
		`DOMAIN-SUFFIX,reddit.com,SR-EXIT-GUARD`,
		`DOMAIN-SUFFIX,ippure.com,SR-EXIT-GUARD`,
		"  - MATCH,SR-FAST",
	} {
		if !strings.Contains(smartYAML, want) {
			t.Fatalf("expected %q in smart YAML", want)
		}
	}
	if strings.Contains(smartYAML, "bad,DIRECT") || strings.Contains(smartYAML, "bad\x00app") {
		t.Fatal("malicious domain or control-char app rule was not sanitized")
	}

	// 4. Critical Fail-Closed ordering: LAN DIRECT < guard apps < high-trust domains < fast apps (Chrome)!
	idxLan := strings.Index(smartYAML, "IP-CIDR,192.168.0.0/16,DIRECT,no-resolve")
	idxClaudeApp := strings.Index(smartYAML, `PROCESS-PATH-REGEX,(?i)^/Applications/Claude\.app/.*,SR-EXIT-GUARD`)
	idxClaudeDom := strings.Index(smartYAML, "DOMAIN-SUFFIX,claude.ai,SR-EXIT-GUARD")
	idxChromeFast := strings.Index(smartYAML, `PROCESS-PATH-REGEX,(?i)^/Applications/Google Chrome\.app/.*,SR-FAST`)
	if !(idxLan > 0 && idxLan < idxClaudeApp && idxClaudeApp < idxClaudeDom && idxClaudeDom < idxChromeFast) {
		t.Fatalf("invalid rule precedence order: lan=%d claudeApp=%d claudeDom=%d chromeFast=%d", idxLan, idxClaudeApp, idxClaudeDom, idxChromeFast)
	}

	// Blanket QUIC reject should be paused in smart mode
	if strings.Contains(smartYAML, "\n  - AND,((NETWORK,UDP),(DST-PORT,443)),REJECT") {
		t.Fatal("expected blanket UDP/443 REJECT to be paused in smart mode")
	}

	// 5. Re-running smart mode is 100% idempotent (no duplicate SR-FAST or rules)
	smartYAML2 := buildManagedMihomoYAML(smartYAML, "127.0.0.1:28932", "sec", 28933, true, false, true, split)
	if strings.Count(smartYAML2, "name: SR-FAST,") != 1 {
		t.Fatalf("expected exactly 1 SR-FAST group after idempotent rewrite, got %d", strings.Count(smartYAML2, "name: SR-FAST,"))
	}
	if strings.Count(smartYAML2, "DOMAIN-SUFFIX,claude.ai,SR-EXIT-GUARD") != 1 {
		t.Fatal("expected exactly 1 claude.ai rule after idempotent rewrite")
	}

	// 6. Toggling back to global mode restores MATCH,SR-EXIT-GUARD, UDP/443 REJECT, and NEVER emits "fast" app rules!
	globalSplit := RoutingSplitConfig{Mode: "global", AppRules: split.AppRules}
	globalYAML := buildManagedMihomoYAML(smartYAML2, "127.0.0.1:28932", "sec", 28933, true, false, true, globalSplit)
	if !strings.Contains(globalYAML, "  - MATCH,SR-EXIT-GUARD") {
		t.Fatalf("expected MATCH,SR-EXIT-GUARD restored in global mode:\n%s", globalYAML)
	}
	if strings.Contains(globalYAML, "  - MATCH,SR-FAST") {
		t.Fatal("MATCH,SR-FAST should not remain in global mode")
	}
	if strings.Contains(globalYAML, ",SR-FAST'") {
		t.Fatal("fast app rules MUST NOT be emitted in global mode")
	}
	if !strings.Contains(globalYAML, `'PROCESS-PATH-REGEX,(?i)^/Applications/WeChat\.app/.*,DIRECT'`) {
		t.Fatal("direct app rules should remain honored in global mode")
	}
	if !strings.Contains(globalYAML, "  - AND,((NETWORK,UDP),(DST-PORT,443)),REJECT") {
		t.Fatal("expected blanket UDP/443 REJECT to be restored when toggling back to global mode")
	}
	if strings.Contains(globalYAML, "DOMAIN-SUFFIX,claude.ai,SR-EXIT-GUARD") {
		t.Fatal("expected smart-split domain rules stripped in global mode")
	}

	// 7. Fail-closed by construction: when exitGuardBlocked == true, REJECT is FIRST in SR-EXIT-GUARD!
	blockedYAML := buildManagedMihomoYAMLFull(upstream, "127.0.0.1:28932", "sec", 28933, true, false, true, split, true)
	if !strings.Contains(blockedYAML, "name: SR-EXIT-GUARD, type: select, proxies: [REJECT, SmartRealm") {
		t.Fatalf("expected REJECT first in SR-EXIT-GUARD when tripped:\n%s", blockedYAML)
	}
}

func TestGetRoutingSplitConfigNonNullJSON(t *testing.T) {
	mgr := &CoreManager{
		cfg: &AgentConfig{},
		splitCfg: RoutingSplitConfig{
			Mode: "global",
		},
	}
	got := mgr.GetRoutingSplitConfig()
	raw, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "null") {
		t.Fatalf("expected empty arrays [] instead of null in JSON: %s", string(raw))
	}
}

func TestSetRoutingSplitConfigRollbackOnReloadReject(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)

	// Mock Mihomo controller that rejects PUT /configs?force=true with HTTP 400
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut && r.URL.Path == "/configs" {
			http.Error(w, "invalid rule syntax", http.StatusBadRequest)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	cfgPath := filepath.Join(tmp, "config.json")
	cfg := &AgentConfig{Server: "https://example.invalid", DeviceID: "dev1", PrivateKey: "pk", SplitMode: "global"}
	if err := saveConfig(cfgPath, cfg); err != nil {
		t.Fatal(err)
	}
	mgr := newCoreManager(cfgPath, cfg)
	mgr.ctrlURL = srv.URL
	mgr.running = true

	origYAML := `proxies:
  - {name: "Hop · HK01", type: ss, server: hk01.invalid, port: 443}
proxy-groups:
  - {name: SmartRealm, type: select, proxies: ["Hop · HK01"]}
rules:
  - MATCH,SmartRealm
`
	if err := os.MkdirAll(mgr.coreDir(), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(mgr.configYAMLPath(), []byte(origYAML), 0o600); err != nil {
		t.Fatal(err)
	}

	err := mgr.SetRoutingSplitConfig(context.Background(), RoutingSplitConfig{
		Mode:          "smart",
		CustomDomains: []string{"example.org"},
	})
	if err == nil {
		t.Fatal("expected error when Mihomo rejects PUT /configs")
	}

	// Verify memory state, config.yaml, and config.json were NOT mutated!
	if cur := mgr.GetRoutingSplitConfig(); cur.Mode != "global" || len(cur.CustomDomains) != 0 {
		t.Fatalf("expected memory state unchanged on reload error, got %+v", cur)
	}
	diskYAML, _ := os.ReadFile(mgr.configYAMLPath())
	if string(diskYAML) != origYAML {
		t.Fatal("expected config.yaml unchanged on reload error")
	}
}

func TestSeverNonLocalConnectionsClosesGuardAndFastPreservesMesh(t *testing.T) {
	var mu sync.Mutex
	deleted := map[string]bool{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/connections" {
			_, _ = w.Write([]byte(`{"connections":[
				{"id":"c-guard","chains":["SSFP","SR-EXIT-GUARD"],"metadata":{"host":"claude.ai","process":"Claude"}},
				{"id":"c-fast","chains":["Hop · HK01","SR-FAST"],"metadata":{"host":"github.com","process":"git"}},
				{"id":"c-direct-ai","chains":["DIRECT"],"metadata":{"host":"api.openai.com","process":"codex"}},
				{"id":"c-direct-cn","chains":["DIRECT"],"metadata":{"host":"baidu.com","process":"chrome"}},
				{"id":"c-mesh","chains":["SR-MESH"],"metadata":{"host":"100.64.0.5","process":"ssh"}},
				{"id":"c-probe","chains":["SmartRealm","SR-EXIT-PROBE"],"metadata":{"host":"api.ipify.org","process":"smartrealm"}}
			]}`))
			return
		}
		if r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/connections/") {
			mu.Lock()
			deleted[strings.TrimPrefix(r.URL.Path, "/connections/")] = true
			mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	mgr := &CoreManager{ctrlURL: srv.URL, secret: "s", running: true}
	closed := mgr.severNonLocalConnections(context.Background(), "s", true, nil, []string{"codex"})
	if closed != 3 {
		t.Fatalf("expected 3 connections closed (guard, fast, direct-ai), got %d (%v)", closed, deleted)
	}
	for _, shouldClose := range []string{"c-guard", "c-fast", "c-direct-ai"} {
		if !deleted[shouldClose] {
			t.Fatalf("expected %s to be severed", shouldClose)
		}
	}
	for _, shouldKeep := range []string{"c-direct-cn", "c-mesh", "c-probe"} {
		if deleted[shouldKeep] {
			t.Fatalf("expected %s to be preserved", shouldKeep)
		}
	}
}
