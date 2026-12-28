package main

import (
	"strings"
	"testing"
)

func TestSmartSplitAndReversibleGlobalToggle(t *testing.T) {
	upstream := `mode: rule
proxies:
  - name: "Hop · WgetCloud-HK01"
    type: vmess
    server: hk01.example.invalid
    port: 443
  - {name: "Hop · JMS-JP01", type: ss, server: jp01.example.invalid, port: 443}
  - name: "WgetCloud-HK01 → SmartRealm"
    type: vless
    server: 198.51.100.10
    port: 443
    dialer-proxy: "Hop · WgetCloud-HK01"
proxy-groups:
  - name: SmartRealm
    type: url-test
    proxies:
      - "WgetCloud-HK01 → SmartRealm"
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
			{ID: "claude", Name: "Claude", Match: "/Applications/Claude.app", MatchBy: "path", Policy: "guard"},
			{ID: "codex", Name: "Codex", Match: "codex", MatchBy: "name", Policy: "guard"},
			{ID: "wechat", Name: "WeChat", Match: "/Applications/WeChat.app", MatchBy: "path", Policy: "direct"},
		},
	}

	smartYAML := buildManagedMihomoYAML(upstream, "127.0.0.1:28932", "sec", 28933, true, false, true, split)

	// 1. SR-FAST group injected over Hop proxies
	if !strings.Contains(smartYAML, "name: SR-FAST, type: url-test") {
		t.Fatalf("expected SR-FAST url-test group in smart YAML:\n%s", smartYAML)
	}
	if !strings.Contains(smartYAML, `"Hop · WgetCloud-HK01"`) || !strings.Contains(smartYAML, `"Hop · JMS-JP01"`) {
		t.Fatal("expected both Hop proxies inside SR-FAST")
	}

	// 2. Per-app rules (including .app regex covering Helper subprocesses) & high-trust domains -> SR-EXIT-GUARD
	for _, want := range []string{
		`PROCESS-PATH-REGEX,^/Applications/Claude\.app/.*,SR-EXIT-GUARD`,
		`PROCESS-NAME,codex,SR-EXIT-GUARD`,
		`PROCESS-PATH-REGEX,^/Applications/WeChat\.app/.*,DIRECT`,
		`DOMAIN-SUFFIX,x.com,SR-EXIT-GUARD`,
		`DOMAIN-SUFFIX,reddit.com,SR-EXIT-GUARD`,
		`DOMAIN-SUFFIX,claude.ai,SR-EXIT-GUARD`,
		`DOMAIN-SUFFIX,openai.com,SR-EXIT-GUARD`,
		`DOMAIN-SUFFIX,chatgpt.com,SR-EXIT-GUARD`,
		`DOMAIN-SUFFIX,gemini.google.com,SR-EXIT-GUARD`,
		`DOMAIN-SUFFIX,ippure.com,SR-EXIT-GUARD`,
		"  - MATCH,SR-FAST",
	} {
		if !strings.Contains(smartYAML, want) {
			t.Fatalf("expected %q in smart YAML", want)
		}
	}
	if strings.Contains(smartYAML, "bad,DIRECT") {
		t.Fatal("malicious custom domain was not sanitized")
	}
	// Blanket QUIC reject should be paused in smart mode
	if strings.Contains(smartYAML, "\n  - AND,((NETWORK,UDP),(DST-PORT,443)),REJECT") {
		t.Fatal("expected blanket UDP/443 REJECT to be paused in smart mode")
	}

	// 3. Re-running smart mode is 100% idempotent (no duplicate SR-FAST or rules)
	smartYAML2 := buildManagedMihomoYAML(smartYAML, "127.0.0.1:28932", "sec", 28933, true, false, true, split)
	if strings.Count(smartYAML2, "name: SR-FAST,") != 1 {
		t.Fatalf("expected exactly 1 SR-FAST group after idempotent rewrite, got %d", strings.Count(smartYAML2, "name: SR-FAST,"))
	}
	if strings.Count(smartYAML2, "DOMAIN-SUFFIX,claude.ai,SR-EXIT-GUARD") != 1 {
		t.Fatal("expected exactly 1 claude.ai rule after idempotent rewrite")
	}

	// 4. Toggling back to global mode cleanly restores MATCH,SR-EXIT-GUARD and UDP/443 REJECT!
	globalYAML := buildManagedMihomoYAML(smartYAML2, "127.0.0.1:28932", "sec", 28933, true, false, true, RoutingSplitConfig{Mode: "global"})
	if !strings.Contains(globalYAML, "  - MATCH,SR-EXIT-GUARD") {
		t.Fatalf("expected MATCH,SR-EXIT-GUARD restored in global mode:\n%s", globalYAML)
	}
	if strings.Contains(globalYAML, "  - MATCH,SR-FAST") {
		t.Fatal("MATCH,SR-FAST should not remain in global mode")
	}
	if !strings.Contains(globalYAML, "  - AND,((NETWORK,UDP),(DST-PORT,443)),REJECT") {
		t.Fatal("expected blanket UDP/443 REJECT to be restored when toggling back to global mode")
	}
	if strings.Contains(globalYAML, "DOMAIN-SUFFIX,claude.ai,SR-EXIT-GUARD") {
		t.Fatal("expected smart-split domain rules stripped in global mode")
	}
}
