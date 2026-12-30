package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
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

	// 3. Per-app rules, unconditional Claude hard-lock, targeted QUIC REJECT, case-insensitive matchers & high-trust domains
	for _, want := range []string{
		`IP-CIDR,127.0.0.0/8,DIRECT,no-resolve`,
		`IP-CIDR,192.168.0.0/16,DIRECT,no-resolve`,
		`'AND,((NETWORK,UDP),(DST-PORT,443),(PROCESS-NAME-REGEX,(?i)(claude|anthropic))),REJECT'`,
		`'PROCESS-NAME-REGEX,(?i)(claude|anthropic),SR-EXIT-GUARD'`,
		`'AND,((NETWORK,UDP),(DST-PORT,443),(PROCESS-PATH-REGEX,(?i)(^|[/\\])[^/\\]*(claude|anthropic)[^/\\]*([/\\]|$))),REJECT'`,
		`'PROCESS-PATH-REGEX,(?i)(^|[/\\])[^/\\]*(claude|anthropic)[^/\\]*([/\\]|$),SR-EXIT-GUARD'`,
		`'AND,((NETWORK,UDP),(DST-PORT,443),(PROCESS-PATH-REGEX,(?i)^/Applications/Claude\.app/.*)),REJECT'`,
		`'PROCESS-PATH-REGEX,(?i)^/Applications/Claude\.app/.*,SR-EXIT-GUARD'`,
		`'PROCESS-NAME-REGEX,(?i)^codex(\.exe)?$,SR-EXIT-GUARD'`,
		`'PROCESS-NAME-REGEX,(?i)^Claude(\.exe)?$,SR-EXIT-GUARD'`,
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
	if !strings.Contains(globalYAML, `'PROCESS-NAME-REGEX,(?i)(claude|anthropic),SR-EXIT-GUARD'`) {
		t.Fatal("expected unconditional Claude hard-lock rule even in global mode")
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
	closed := mgr.severNonLocalConnections(context.Background(), "s", true, nil, []AppRouteRule{
		{ID: "name|codex", Name: "Codex CLI", Match: "codex", MatchBy: "name", Policy: "guard"},
	})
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

func TestClaudeHardLockDescendantAndNetworkLockWatchdog(t *testing.T) {
	// 1. sanitizeAppRules defaults guard apps (including Claude) to includeChildren=true + networkLock=true,
	// while RESPECTING explicit user overrides (e.g. switching Claude Duet to direct or disabling flags).
	cleaned := sanitizeAppRules([]AppRouteRule{
		{ID: "c1", Name: "Claude Code CLI", Match: "claude", MatchBy: "name", Policy: "guard"},
		{ID: "c2", Name: "Claude Duet", Match: "/Applications/Claude Duet.app", MatchBy: "path", Policy: "direct"},
		{ID: "g1", Name: "Cursor", Match: "/Applications/Cursor.app", MatchBy: "path", Policy: "guard"},
		{ID: "f1", Name: "Google Chrome", Match: "/Applications/Google Chrome.app", MatchBy: "path", Policy: "fast"},
	})
	if len(cleaned) != 4 {
		t.Fatalf("expected 4 sanitized rules, got %d", len(cleaned))
	}
	if cleaned[0].Policy != "guard" || !ruleIncludeChildren(cleaned[0]) || !ruleNetworkLock(cleaned[0]) {
		t.Fatalf("Claude CLI on guard must default includeChildren+networkLock to true, got %+v", cleaned[0])
	}
	if cleaned[1].Policy != "direct" || ruleNetworkLock(cleaned[1]) {
		t.Fatalf("Claude Duet user override to direct must be respected, got %+v", cleaned[1])
	}
	if !ruleIncludeChildren(cleaned[2]) || !ruleNetworkLock(cleaned[2]) {
		t.Fatalf("guard app should default includeChildren+networkLock to true, got %+v", cleaned[2])
	}
	if cleaned[3].Policy != "fast" || ruleNetworkLock(cleaned[3]) {
		t.Fatalf("fast app should remain fast with networkLock=false, got %+v", cleaned[3])
	}

	// 2. Process tree descendant resolution (multi-hop claude.exe -> npm -> chrome-devtools-mcp & Python)
	tree := map[int]osProcEntry{
		1:    {PID: 1, PPID: 0, Comm: "/sbin/launchd", BaseName: "launchd"},
		3042: {PID: 3042, PPID: 1, Comm: "/Users/wei/.npm-global/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe", BaseName: "claude.exe"},
		3124: {PID: 3124, PPID: 3042, Comm: "/opt/homebrew/bin/npm", BaseName: "npm"},
		4209: {PID: 4209, PPID: 3124, Comm: "/Users/wei/.npm/_npx/123/chrome-devtools-mcp", BaseName: "chrome-devtools-mcp"},
		4300: {PID: 4300, PPID: 3042, Comm: "/opt/homebrew/bin/Python", BaseName: "python"},
		4301: {PID: 4301, PPID: 3042, Comm: "/bin/sleep", BaseName: "sleep"},
		9999: {PID: 9999, PPID: 1, Comm: "/opt/homebrew/bin/Python", BaseName: "python"},
	}
	descs := resolveGuardedDescendants(tree, cleaned)
	foundMCP, foundClaudePy, foundUnrelatedPy, foundSleep := false, false, false, false
	for _, d := range descs {
		if d.ChildPID == 4209 && d.IsClaude && d.NetworkLock {
			foundMCP = true
		}
		if d.ChildPID == 4300 && d.IsClaude && d.NetworkLock {
			foundClaudePy = true
		}
		if d.ChildPID == 9999 {
			foundUnrelatedPy = true
		}
		if d.ChildPID == 4301 {
			foundSleep = true
		}
	}
	if !foundMCP || !foundClaudePy || foundUnrelatedPy || foundSleep {
		t.Fatalf("unexpected descendants: mcp=%v claudePy=%v unrelatedPy=%v sleep=%v all=%+v",
			foundMCP, foundClaudePy, foundUnrelatedPy, foundSleep, descs)
	}

	// 3. Watchdog severs leaked Claude + Claude-spawned descendant sockets ONLY, preserving local MCP & unrelated Python!
	var mu sync.Mutex
	deleted := map[string]bool{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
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

	makeConn := func(id string, chains []string, rule, payload, host, dstIP, proc, procPath, srcPort string) mihomoConnItem {
		var c mihomoConnItem
		c.ID = id
		c.Chains = chains
		c.Rule = rule
		c.RulePayload = payload
		c.Metadata.Host = host
		c.Metadata.DestinationIP = dstIP
		c.Metadata.Process = proc
		c.Metadata.ProcessPath = procPath
		c.Metadata.SourcePort = srcPort
		c.Metadata.Network = "tcp"
		return c
	}

	conns := []mihomoConnItem{
		makeConn("c-claude-guard-dd", []string{"SSFP · Apple", "SR-EXIT-GUARD"}, "ProcessNameRegex", claudeHardLockNameRegex, "http-intake.logs.us5.datadoghq.com", "", "claude.exe", "/Users/wei/.npm-global/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe", "50001"),
		makeConn("c-claude-leak-fast", []string{"Hop · HK01", "SR-FAST"}, "Match", "", "http-intake.logs.us5.datadoghq.com", "", "claude.exe", "", "50002"),
		makeConn("c-claude-local-mcp", []string{"DIRECT"}, "IPCIDR", "127.0.0.0/8", "127.0.0.1", "127.0.0.1", "claude.exe", "", "50003"),
		makeConn("c-desc-mcp-leak", []string{"Hop · HK01", "SR-FAST"}, "Match", "", "eu.i.posthog.com", "", "chrome-devtools-mcp", "/Users/wei/.npm/_npx/123/chrome-devtools-mcp", "50004"),
		makeConn("c-desc-py-leak", []string{"Hop · HK01", "SR-FAST"}, "Match", "", "telemetry.example.com", "", "Python", "/opt/homebrew/bin/Python", "50005"),
		makeConn("c-desc-py-dev-exempt", []string{"Hop · HK01", "SR-FAST"}, "Match", "", "registry.npmjs.org", "", "Python", "/opt/homebrew/bin/Python", "50007"),
		makeConn("c-other-py-fast", []string{"Hop · HK01", "SR-FAST"}, "Match", "", "telemetry.example.com", "", "Python", "/opt/homebrew/bin/Python", "50006"),
	}

	fakeSocketResolver := func(_ context.Context, pids []int) map[string]int {
		// Verify batched PID-scoped call only asks about Claude-spawned Python (4300), never unrelated 9999
		found4300 := false
		for _, pid := range pids {
			if pid == 4300 {
				found4300 = true
			}
			if pid == 9999 {
				t.Fatalf("unrelated PID 9999 must not be passed to resolveDescendantSockets")
			}
		}
		if !found4300 {
			t.Fatalf("expected Claude-spawned Python PID 4300 in batched query, got %v", pids)
		}
		return map[string]int{
			"tcp:50005": 4300,
			"tcp:50007": 4300,
		}
	}

	tm := newTrafficMonitor()
	tm.SetDescendants(descs)
	tm.IngestConnections(conns, 1700000000)
	snap := tm.Snapshot()
	var ddGuard *MonitorDomainRecord
	var npmDev *MonitorDomainRecord
	for i := range snap.Domains {
		if snap.Domains[i].Host == "http-intake.logs.us5.datadoghq.com" && snap.Domains[i].Track == "guard_ssfp" {
			ddGuard = &snap.Domains[i]
		}
		if snap.Domains[i].Host == "registry.npmjs.org" && snap.Domains[i].Track == "fast" {
			npmDev = &snap.Domains[i]
		}
	}
	if ddGuard == nil || !ddGuard.ClaudeProtected || !ddGuard.ClaudeThirdParty || ddGuard.LastRule != "Claude 全系铁锁拦截" {
		t.Fatalf("expected datadog guard record flagged ClaudeProtected+ClaudeThirdParty, got %+v", ddGuard)
	}
	if npmDev == nil || npmDev.ClaudeIntercepted != 0 {
		t.Fatalf("expected descendant dev-infra npmjs.org NOT counted as deviation, got %+v", npmDev)
	}

	mgr := &CoreManager{ctrlURL: srv.URL, secret: "s", running: true}
	closed := mgr.enforceNetworkLockOnConns(context.Background(), conns, cleaned, descs, fakeSocketResolver)
	if closed != 3 || !deleted["c-claude-leak-fast"] || !deleted["c-desc-mcp-leak"] || !deleted["c-desc-py-leak"] {
		t.Fatalf("expected 3 leaked conns severed (claude+mcp+claudePy), closed=%d deleted=%v", closed, deleted)
	}
	if deleted["c-claude-guard-dd"] || deleted["c-claude-local-mcp"] || deleted["c-other-py-fast"] || deleted["c-desc-py-dev-exempt"] {
		t.Fatalf("valid/dev-exempt/unrelated conns must NOT be severed: %v", deleted)
	}

	// 4. Verify risk-telemetry domains are NEVER exempted while dev-infra & control host are exempted for descendants
	if isDescendantExemptDomain("eu.i.posthog.com", nil, []string{"posthog.com"}, "") {
		t.Fatal("risk telemetry domain posthog.com must NEVER be exempted")
	}
	if isDescendantExemptDomain("api.anthropic.com", nil, []string{"anthropic.com"}, "") {
		t.Fatal("protected AI domain anthropic.com must NEVER be exempted")
	}
	if !isDescendantExemptDomain("registry.npmjs.org", nil, nil, "") || !isDescendantExemptDomain("api.github.com", nil, nil, "") || !isDescendantExemptDomain("auth.docker.io", nil, nil, "") {
		t.Fatal("standard descendant dev-infra domains should be exempted")
	}
	if !isDescendantExemptDomain("sub.example.invalid", nil, nil, "sub.example.invalid") {
		t.Fatal("configured control server host should be exempted for descendants")
	}
}

func TestIPv6DomainRejectRuleAndDnsIPv6Disabled(t *testing.T) {
	re := regexp.MustCompile(ipv6DomainRejectRegex)
	for _, mustBlock := range []string{
		"api6.ipify.org",
		"ipv6.icanhazip.com",
		"v6.ident.me",
		"v6.ipinfo.io",
		"api-ipv6.ip.sb",
		"ipv6.ip.sb",
		"ipv6.ipleak.net",
		"foo.ipv6.browserleaks.com",
		"ds.ipv6.test-ipv6.com",
		"ipv6-only.example.com",
		"6.ipw.cn",
	} {
		if !re.MatchString(mustBlock) {
			t.Fatalf("expected IPv6 leak domain %q to match reject regex", mustBlock)
		}
	}
	for _, mustAllow := range []string{
		"test-ipv6.com",
		"api.ipify.org",
		"api.anthropic.com",
		"chatgpt.com",
		"api-v6.github.com",
		"ipv6-c063-hkg001-ix.1.oca.nflxvideo.net",
		"ipv6-c138-tyo001-ix.1.oca.nflxvideo.net",
		"6.cn",
	} {
		if re.MatchString(mustAllow) {
			t.Fatalf("unexpected false-positive IPv6 block on %q", mustAllow)
		}
	}

	upstream := `dns:
  enable: true
  ipv6: true
  enhanced-mode: fake-ip
proxies:
  - {name: "Hop · HK01", type: ss, server: hk01.invalid, port: 443}
proxy-groups:
  - {name: SmartRealm, type: select, proxies: ["Hop · HK01"]}
rules:
  - MATCH,SmartRealm
`
	out := buildManagedMihomoYAML(upstream, "127.0.0.1:28932", "sec", 28933, true, false, true, RoutingSplitConfig{Mode: "smart"})
	if !strings.Contains(out, "dns:\n  ipv6: false\n") {
		t.Fatalf("expected dns.ipv6: false enforced in output YAML:\n%s", out)
	}
	if strings.Contains(out, "ipv6: true") {
		t.Fatalf("upstream dns.ipv6: true must be stripped:\n%s", out)
	}
	if !strings.Contains(out, "DOMAIN-REGEX,"+ipv6DomainRejectRegex+",REJECT") {
		t.Fatalf("expected IPv6 domain reject rule injected:\n%s", out)
	}
	// Verify idempotency
	out2 := buildManagedMihomoYAML(out, "127.0.0.1:28932", "sec", 28933, true, false, true, RoutingSplitConfig{Mode: "smart"})
	if strings.Count(out2, ipv6DomainRejectRegex) != 1 {
		t.Fatalf("expected exactly 1 IPv6 domain reject rule after idempotent rewrite, got %d", strings.Count(out2, ipv6DomainRejectRegex))
	}
	// Legacy v2.6.22 regex must also be stripped on upgrade rewrite so it never duplicates or blocks fast.com CDNs.
	legacyYAML := strings.Replace(out, ipv6DomainRejectRegex, `(?i)^([a-z0-9-]+\.)?(ipv6|ip6|api6)\.|(?i)^(v6|api-ipv6|ipv6-[a-z0-9-]+)\.|(?i)^6\.ipw\.cn$`, 1)
	upgraded := buildManagedMihomoYAMLFull(legacyYAML, "127.0.0.1:28932", "sec", 28933, false, false, false, RoutingSplitConfig{Mode: "smart"}, false)
	if strings.Contains(upgraded, "ipv6-[a-z0-9-]+") {
		t.Fatalf("legacy ipv6-[a-z0-9-]+ rule must be stripped on upgrade rewrite")
	}
	if strings.Count(upgraded, ipv6DomainRejectRegex) != 1 {
		t.Fatalf("expected exactly 1 current IPv6 domain reject rule after upgrade rewrite")
	}

	// Verify 4-space indented CRLF upstream dns: preserves 4-space indent & does NOT duplicate dns:
	crlf4 := "dns:\r\n    enable: true\r\n    ipv6: true\r\n    enhanced-mode: fake-ip\r\nproxies:\r\n  - {name: \"Hop · HK01\", type: ss, server: hk01.invalid, port: 443}\r\nproxy-groups:\r\n  - {name: SmartRealm, type: select, proxies: [\"Hop · HK01\"]}\r\nrules:\r\n  - MATCH,SmartRealm\r\n"
	outCRLF := buildManagedMihomoYAML(crlf4, "127.0.0.1:28932", "sec", 28933, true, false, true, RoutingSplitConfig{Mode: "smart"})
	if !strings.Contains(outCRLF, "dns:\n    ipv6: false\n") {
		t.Fatalf("expected 4-space indented dns.ipv6: false, got:\n%s", outCRLF)
	}
	if strings.Count(outCRLF, "\ndns:\n")+(func() int {
		if strings.HasPrefix(outCRLF, "dns:\n") {
			return 1
		}
		return 0
	}()) != 1 {
		t.Fatalf("expected single dns: section on CRLF upstream YAML, got:\n%s", outCRLF)
	}

	// Verify parseLsofDescendantSockets reads ONLY local port (never mihomo peer) & handles IPv4/IPv6/UDP
	lsofSample := "p4300\nPTCP\nn127.0.0.1:50005->127.0.0.1:28933\nPUDP\nn[::1]:53001->[::1]:53\n"
	sockMap := parseLsofDescendantSockets(lsofSample)
	if sockMap["tcp:50005"] != 4300 || sockMap["udp:53001"] != 4300 || sockMap["tcp:28933"] != 0 {
		t.Fatalf("unexpected lsof socket map: %v", sockMap)
	}

	// Verify Claude.app vs Claude Duet.app vs Claude Code CLI isolation in process_tree
	clTree := map[int]osProcEntry{
		100: {PID: 100, PPID: 1, Comm: "/Applications/Claude.app/Contents/MacOS/Claude", BaseName: "claude"},
		101: {PID: 101, PPID: 100, Comm: "/opt/homebrew/bin/Python", BaseName: "python"},
		200: {PID: 200, PPID: 1, Comm: "/Applications/Claude Duet.app/Contents/MacOS/Claude Duet", BaseName: "claude duet"},
		201: {PID: 201, PPID: 200, Comm: "/Users/wei/.local/bin/duet-mcp", BaseName: "duet-mcp"},
		300: {PID: 300, PPID: 1, Comm: "/Users/wei/.npm-global/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe", BaseName: "claude.exe"},
		301: {PID: 301, PPID: 300, Comm: "/Users/wei/.local/bin/cli-mcp", BaseName: "cli-mcp"},
	}
	clDescs := resolveGuardedDescendants(clTree, nil)
	byPID := map[int]DescendantProcessInfo{}
	for _, d := range clDescs {
		byPID[d.ChildPID] = d
	}
	if byPID[101].ParentAppName != "Claude" || byPID[101].ParentAppID != "path|/applications/claude.app" {
		t.Fatalf("Claude.app descendant misattributed: %+v", byPID[101])
	}
	if byPID[201].ParentAppName != "Claude Duet" || byPID[201].ParentAppID != "path|/applications/claude duet.app" {
		t.Fatalf("Claude Duet.app descendant misattributed: %+v", byPID[201])
	}
	if byPID[301].ParentAppName != "Claude Code CLI" || byPID[301].ParentAppID != "name|claude" {
		t.Fatalf("Claude Code CLI descendant misattributed: %+v", byPID[301])
	}
}

func TestAutoHealAndRemoteDomainDisposition(t *testing.T) {
	tmp := t.TempDir()
	cfgPath := filepath.Join(tmp, "config.json")
	cfg := &AgentConfig{
		Server:     "https://control.example.invalid",
		SubURL:     "https://control.example.invalid/api/clash/subscribe?t=clash",
		DeviceID:   "dev-heal",
		PrivateKey: "pk",
		SplitMode:  "smart",
	}
	if err := saveConfig(cfgPath, cfg); err != nil {
		t.Fatalf("saveConfig failed: %v", err)
	}
	mgr := &CoreManager{
		cfgPath:       cfgPath,
		cfg:           cfg,
		secret:        "s",
		fastAvailable: true,
		splitCfg: RoutingSplitConfig{
			Mode: "smart",
		},
	}

	// 1. Auto-heal promotes leaked telemetry domain into CustomDomains and records event
	added, err := mgr.AddAutoHealedGuardDomains(context.Background(), []autoHealNominee{{Host: "eu.i.posthog.com"}, {Host: "127.0.0.1"}, {Host: "eu.i.posthog.com"}})
	if err != nil {
		t.Fatalf("AddAutoHealedGuardDomains failed: %v", err)
	}
	if len(added) != 1 || added[0] != "eu.i.posthog.com" {
		t.Fatalf("expected [eu.i.posthog.com] added, got %v", added)
	}
	got := mgr.GetRoutingSplitConfig()
	if len(got.CustomDomains) != 1 || got.CustomDomains[0] != "eu.i.posthog.com" {
		t.Fatalf("expected eu.i.posthog.com persisted in CustomDomains, got %v", got.CustomDomains)
	}

	// 2. Remote exempt disposition rejects high-risk telemetry/AI domains (fail-closed)
	if err := mgr.ApplyRemoteDomainDisposition(context.Background(), "eu.i.posthog.com", "exempt"); err == nil {
		t.Fatal("expected risk telemetry domain exempt to be rejected")
	}
	if err := mgr.ApplyRemoteDomainDisposition(context.Background(), "api.anthropic.com", "exempt"); err == nil {
		t.Fatal("expected core AI domain exempt to be rejected")
	}

	// 3. Remote exempt accepts custom dev domain, and subsequent remote guard moves it back cleanly
	if err := mgr.ApplyRemoteDomainDisposition(context.Background(), "cua.ai", "exempt"); err != nil {
		t.Fatalf("expected cua.ai exempt to succeed: %v", err)
	}
	got = mgr.GetRoutingSplitConfig()
	if len(got.DirectDomains) != 1 || got.DirectDomains[0] != "cua.ai" || len(got.ExemptFastDomains) != 0 {
		t.Fatalf("管理端放行应写入直连白名单，得到 direct=%v exempt=%v", got.DirectDomains, got.ExemptFastDomains)
	}
	if !(guardLockPolicy{direct: got.DirectDomains}).whitelisted("api.cua.ai") {
		t.Fatal("cua.ai 加入白名单后，其子域名也应生效")
	}

	if err := mgr.ApplyRemoteDomainDisposition(context.Background(), "cua.ai", "guard"); err != nil {
		t.Fatalf("expected cua.ai guard to succeed: %v", err)
	}
	got = mgr.GetRoutingSplitConfig()
	if len(got.DirectDomains) != 0 {
		t.Fatalf("锁入家宽时必须移出白名单，否则不生效，得到 %v", got.DirectDomains)
	}
	if o := got.CustomDomainOrigins["cua.ai"]; o.Source != domainOriginAdmin {
		t.Fatalf("管理端下发的域名来源应为 admin，得到 %+v", o)
	}
	if !isDomainProtectedBySmartSplit("api.cua.ai", got.CustomDomains) {
		t.Fatal("expected api.cua.ai protected after remote guard disposition")
	}
}

func TestExternalClashReadOnlyTelemetrySampling(t *testing.T) {
	deleteCount := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodDelete {
			deleteCount++
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if r.Method == http.MethodGet && r.URL.Path == "/connections" {
			if r.Header.Get("Authorization") != "Bearer ext-sec" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"connections":[
				{"id":"ext-1","upload":1024,"download":4096,"chains":["WgetCloud-HK01 → SSFP·Apple","SSFP · Apple","SmartRealm"],"rule":"Match","metadata":{"host":"api.anthropic.com","process":"claude.exe","network":"tcp"}},
				{"id":"ext-2","upload":2048,"download":8192,"chains":["Hop · WgetCloud-HK01"],"rule":"Match","metadata":{"host":"github.com","process":"git","network":"tcp"}},
				{"id":"ext-3","upload":512,"download":1024,"chains":["DIRECT"],"rule":"GeoIP","rulePayload":"CN","metadata":{"host":"www.baidu.com","process":"Google Chrome","network":"tcp"}},
				{"id":"ext-4","upload":100,"download":200,"chains":["Hop · WgetCloud-HK01"],"rule":"Match","metadata":{"host":"eu.i.posthog.com","process":"claude.exe","network":"tcp"}}
			]}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()

	mgr := &CoreManager{
		running: false, // external mode: built-in Mihomo is NOT running
		monitor: newTrafficMonitor(),
	}
	mgr.SetExternalClashEndpoint(srv.URL, "ext-sec")
	if !mgr.HasActiveMonitorEndpoint() {
		t.Fatal("expected HasActiveMonitorEndpoint=true when external endpoint is set")
	}

	mgr.SampleTrafficMonitorOnce(context.Background())

	if deleteCount != 0 {
		t.Fatalf("external mode MUST be 100%% read-only (expected 0 DELETEs, got %d)", deleteCount)
	}
	snap := mgr.monitor.Snapshot()
	if snap.Summary.Guard != 1 || snap.Summary.Fast != 2 || snap.Summary.Direct != 1 {
		t.Fatalf("unexpected external telemetry summary: %+v", snap.Summary)
	}

	mgr.SetExternalClashEndpoint("", "")
	if mgr.HasActiveMonitorEndpoint() {
		t.Fatal("expected HasActiveMonitorEndpoint=false after clearing external endpoint")
	}
}

func TestDomesticRemoteAppsDirectByDefault(t *testing.T) {
	smartLines := strings.Join(buildSmartSplitRuleLines(RoutingSplitConfig{Mode: "smart"}), "\n")
	if !strings.Contains(smartLines, "uuremote") || !strings.Contains(smartLines, ",DIRECT'") {
		t.Fatalf("expected smart split rules to direct UURemote by default, got:\n%s", smartLines)
	}
	globalLines := strings.Join(buildGlobalAppRuleLines(RoutingSplitConfig{Mode: "global"}), "\n")
	if !strings.Contains(globalLines, "uuremote") || !strings.Contains(globalLines, ",DIRECT'") {
		t.Fatalf("expected global rules to direct UURemote by default, got:\n%s", globalLines)
	}
	// Explicit user override to guard must disable the default domestic remote DIRECT rule
	overridden := RoutingSplitConfig{
		Mode:     "smart",
		AppRules: []AppRouteRule{{Name: "UU 远程", Match: "UURemote", MatchBy: "name", Policy: "guard"}},
	}
	ovLines := strings.Join(buildSmartSplitRuleLines(overridden), "\n")
	if strings.Contains(ovLines, domesticRemoteProcNameRegex) {
		t.Fatalf("expected explicit user guard override to suppress default domestic remote DIRECT rule")
	}
}
