package main

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
)

const (
	fastTrackGroupName      = "SR-FAST"
	splitRuleMarker         = "# sr-split-managed"
	claudeHardLockNameRegex = `(?i)(claude|anthropic)`
	claudeHardLockPathRegex = `(?i)(^|[/\\])[^/\\]*(claude|anthropic)[^/\\]*([/\\]|$)`
	ipv6DomainRejectRegex   = `(?i)^([a-z0-9-]+\.)?(ipv6|ip6|api6)\.|(?i)^(v6|api-ipv6|ipv6-test|ipv6-only)\.|(?i)^6\.ipw\.cn$`
)

// isClaudeIdentifier returns true if a process name, executable path, or app label belongs to Claude / Anthropic.
func isClaudeIdentifier(s string) bool {
	low := strings.ToLower(strings.TrimSpace(s))
	return strings.Contains(low, "claude") || strings.Contains(low, "anthropic")
}

func isClaudeProcess(process, processPath string) bool {
	return isClaudeIdentifier(process) || isClaudeIdentifier(processPath)
}

func isClaudeAppRule(r AppRouteRule) bool {
	return isClaudeIdentifier(r.Name) || isClaudeIdentifier(r.Match)
}

func isAnthropicFirstPartyDomain(host string) bool {
	h := sanitizeDomainEntry(host)
	if h == "" {
		return false
	}
	for _, grp := range builtinHighTrustDomainGroups {
		if grp.ID != "anthropic" {
			continue
		}
		for _, d := range grp.Domains {
			if h == d || strings.HasSuffix(h, "."+d) {
				return true
			}
		}
	}
	return false
}

// AppRouteRule binds a desktop app or process name to a specific routing track (Antify-style per-app routing).
type AppRouteRule struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	Match           string `json:"match"`                     // .app path (macOS) or process name (e.g. "Cursor.exe" / "codex")
	MatchBy         string `json:"matchBy"`                   // "path" | "name"
	Policy          string `json:"policy"`                    // "guard" (必走固定出口) | "fast" (极速单跳) | "direct" (直连)
	IncludeChildren *bool  `json:"includeChildren,omitempty"` // 同时应用于派生进程 (descendant processes)
	NetworkLock     *bool  `json:"networkLock,omitempty"`     // 网络锁 (fail-closed kill-switch + active non-guard leak sever)
	BuiltIn         bool   `json:"builtIn,omitempty"`         // true for preset recommendations
}

func ruleIncludeChildren(r AppRouteRule) bool {
	if r.IncludeChildren != nil {
		return *r.IncludeChildren
	}
	return r.Policy == "guard"
}

func ruleNetworkLock(r AppRouteRule) bool {
	if r.NetworkLock != nil {
		return *r.NetworkLock
	}
	return r.Policy == "guard"
}

// AppCandidate is returned to the UI for one-click Antify-style per-app routing selection.
type AppCandidate struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	Match           string `json:"match"`
	MatchBy         string `json:"matchBy"`
	Category        string `json:"category"` // ai | dev | browser | media | chat | other
	Installed       bool   `json:"installed"`
	Running         bool   `json:"running"`
	SuggestedPolicy string `json:"suggestedPolicy"`
}

// RoutingSplitConfig holds per-device dual-track routing preferences persisted in AgentConfig.
type RoutingSplitConfig struct {
	Mode              string         `json:"mode"` // "smart" | "global"
	CustomDomains     []string       `json:"customDomains"`
	ExemptFastDomains []string       `json:"exemptFastDomains,omitempty"` // Descendant dev-infra domains explicitly exempted from Network Lock severing
	// 直连白名单，含子域名，优先于 CustomDomains。保存时传 nil 表示沿用原来的名单，传空数组才是清空。
	DirectDomains []string       `json:"directDomains"`
	AppRules      []AppRouteRule `json:"appRules"`
	// 用户自己写的规则和关闭的内置名单，见 local_rules.go。与 DirectDomains 一样，传 nil 表示沿用。
	LocalRules     []LocalRule `json:"localRules,omitempty"`
	DisabledGroups []string    `json:"disabledGroups,omitempty"`
	// CustomDomains 各域名的来源，由客户端自己记录；保存时传入的值会被忽略。
	CustomDomainOrigins map[string]DomainOrigin `json:"customDomainOrigins,omitempty"`
}

type BuiltinDomainGroup struct {
	ID      string   `json:"id"`
	Label   string   `json:"label"`
	Desc    string   `json:"desc"`
	Domains []string `json:"domains"`
}

// builtinHighTrustDomainGroups defines domains that MUST ALWAYS exit via the fixed residential IP (SR-EXIT-GUARD)
// when smart split mode is active, protected by the Fail-Closed Kill-Switch.
var builtinHighTrustDomainGroups = []BuiltinDomainGroup{
	{
		ID:    "anthropic",
		Label: "Anthropic / Claude",
		Desc:  "Claude 网页、桌面端与 Claude Code API",
		Domains: []string{
			"anthropic.com",
			"claude.ai",
			"claude.com",
			"claudeusercontent.com",
		},
	},
	{
		ID:    "openai",
		Label: "OpenAI / ChatGPT / Codex",
		Desc:  "ChatGPT 网页、API、Codex 与身份认证",
		Domains: []string{
			"openai.com",
			"chatgpt.com",
			"oaistatic.com",
			"oaiusercontent.com",
			"sora.com",
			"chat.com",
			"auth0.com",
			"statsigapi.net",
			"featuregates.org",
		},
	},
	{
		ID:    "google-ai",
		Label: "Google AI / Gemini / 登录",
		Desc:  "Gemini、AI Studio、Antigravity 与 Google 账号登录（YouTube/静态资源走极速单跳）",
		Domains: []string{
			"gemini.google.com",
			"aistudio.google.com",
			"generativelanguage.googleapis.com",
			"alkalimakersuite-pa.clients6.google.com",
			"makersuite.google.com",
			"deepmind.com",
			"deepmind.google",
			"labs.google",
			"notebooklm.google.com",
			"antigravity.google",
			"accounts.google.com",
			"myaccount.google.com",
			"oauth2.googleapis.com",
			"cloudcode-pa.googleapis.com",
			"daily-cloudcode-pa.sandbox.googleapis.com",
			"aicode.googleapis.com",
			"aisandbox-pa.googleapis.com",
			"proactivebackend-pa.googleapis.com",
			"robinfrontend-pa.googleapis.com",
		},
	},
	{
		ID:    "ai-tools",
		Label: "AI 编程与大模型服务",
		Desc:  "Cursor、Windsurf、Perplexity、Grok、Poe、Midjourney、OpenRouter 等",
		Domains: []string{
			"cursor.sh",
			"cursor.com",
			"cursorapi.com",
			"codeium.com",
			"windsurf.com",
			"perplexity.ai",
			"x.ai",
			"grok.com",
			"poe.com",
			"midjourney.com",
			"openrouter.ai",
			"groq.com",
			"together.ai",
			"replicate.com",
			"v0.dev",
			"bolt.new",
			"lovable.dev",
			"manus.im",
		},
	},
	{
		ID:    "risk-purity",
		Label: "支付风控、人机验证与 IP 检测",
		Desc:  "Stripe、PayPal、Cloudflare Turnstile / Arkose 人机验证及 IPPure 等出口核验站点",
		Domains: []string{
			"stripe.com",
			"paypal.com",
			"challenges.cloudflare.com",
			"arkoselabs.com",
			"hcaptcha.com",
			"recaptcha.net",
			"ippure.com",
			"ipify.org",
			"icanhazip.com",
			"ident.me",
			"whoer.net",
			"ipinfo.io",
			"ipapi.co",
			"ip-api.com",
			"ipwho.is",
			"browserleaks.com",
			"ipleak.net",
			"pixelscan.net",
			"iphey.com",
			"scamalytics.com",
		},
	},
}

func normalizeSplitMode(raw string) string {
	if strings.EqualFold(strings.TrimSpace(raw), "smart") {
		return "smart"
	}
	return "global"
}

var domainCleanRe = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$`)

func sanitizeDomainEntry(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	s = strings.TrimPrefix(s, "https://")
	s = strings.TrimPrefix(s, "http://")
	if idx := strings.IndexAny(s, "/:?#"); idx >= 0 {
		s = s[:idx]
	}
	s = strings.TrimPrefix(s, "*.")
	s = strings.TrimPrefix(s, ".")
	s = strings.TrimSuffix(s, ".")
	if len(s) < 3 || len(s) > 128 || !domainCleanRe.MatchString(s) {
		return ""
	}
	return s
}

func sanitizeCustomDomains(list []string) []string {
	seen := make(map[string]struct{}, len(list))
	out := make([]string, 0, len(list))
	for _, raw := range list {
		d := sanitizeDomainEntry(raw)
		if d == "" {
			continue
		}
		if _, ok := seen[d]; ok {
			continue
		}
		seen[d] = struct{}{}
		out = append(out, d)
		if len(out) >= 200 {
			break
		}
	}
	return out
}

func hasControlOrComma(s string) bool {
	for _, r := range s {
		if r < 0x20 || r == 0x7f || r == ',' {
			return true
		}
	}
	return false
}

func yamlSingleQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "''") + "'"
}

func sanitizeAppRules(list []AppRouteRule) []AppRouteRule {
	seen := make(map[string]struct{}, len(list))
	out := make([]AppRouteRule, 0, len(list))
	for _, r := range list {
		match := strings.TrimSpace(r.Match)
		if match == "" || len(match) > 512 || hasControlOrComma(match) {
			continue
		}
		matchBy := strings.ToLower(strings.TrimSpace(r.MatchBy))
		if matchBy != "path" && matchBy != "name" {
			if strings.Contains(match, "/") || strings.Contains(match, `\`) {
				matchBy = "path"
			} else {
				matchBy = "name"
			}
		}
		if matchBy == "path" {
			match = strings.TrimRight(match, `/\`)
			if match == "" {
				continue
			}
		}
		pol := strings.ToLower(strings.TrimSpace(r.Policy))
		isClaude := isClaudeIdentifier(r.Name) || isClaudeIdentifier(match)
		if pol != "guard" && pol != "fast" && pol != "direct" && !(isClaude && pol == "default") {
			continue
		}
		name := strings.TrimSpace(r.Name)
		if name == "" || hasControlOrComma(name) {
			name = filepath.Base(match)
		}
		keyMatch := strings.ToLower(match)
		if matchBy == "name" {
			keyMatch = strings.TrimSuffix(keyMatch, ".exe")
		}
		key := matchBy + "|" + keyMatch
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		id := strings.TrimSpace(r.ID)
		if id == "" {
			id = key
		}
		incChildren := false
		netLock := false
		if pol == "guard" {
			incChildren = r.IncludeChildren == nil || *r.IncludeChildren
			netLock = r.NetworkLock == nil || *r.NetworkLock
		} else {
			incChildren = r.IncludeChildren != nil && *r.IncludeChildren
			netLock = false
		}
		out = append(out, AppRouteRule{
			ID:              id,
			Name:            name,
			Match:           match,
			MatchBy:         matchBy,
			Policy:          pol,
			IncludeChildren: boolPtr(incChildren),
			NetworkLock:     boolPtr(netLock),
			BuiltIn:         r.BuiltIn,
		})
		if len(out) >= 100 {
			break
		}
	}
	return out
}

func appPolicyTarget(policy string) string {
	switch strings.ToLower(strings.TrimSpace(policy)) {
	case "guard":
		return exitGuardGroupName
	case "fast":
		return fastTrackGroupName
	case "direct":
		return "DIRECT"
	default:
		return ""
	}
}

func buildMihomoAppMatcher(r AppRouteRule) string {
	m := strings.TrimSpace(r.Match)
	if m == "" || hasControlOrComma(m) {
		return ""
	}
	if r.MatchBy == "path" {
		m = strings.TrimRight(m, `/\`)
		if m == "" {
			return ""
		}
		// On macOS, matching the .app bundle prefix via case-insensitive PROCESS-PATH-REGEX captures
		// the main app AND all Electron/WebKit Helper subprocesses inside the bundle.
		if strings.HasSuffix(strings.ToLower(m), ".app") {
			esc := regexp.QuoteMeta(m)
			return fmt.Sprintf("PROCESS-PATH-REGEX,(?i)^%s/.*", esc)
		}
		return fmt.Sprintf("PROCESS-PATH,%s", m)
	}
	// Process names vary in case and extension across platforms — notably npm @anthropic-ai/claude-code
	// ships a macOS arm64 Mach-O binary literally named "claude.exe". Match both bare name and optional .exe
	// case-insensitively on all platforms so CLI tools can never leak past per-app rules.
	base := m
	if len(base) > 4 && strings.EqualFold(base[len(base)-4:], ".exe") {
		base = base[:len(base)-4]
	}
	return fmt.Sprintf(`PROCESS-NAME-REGEX,(?i)^%s(\.exe)?$`, regexp.QuoteMeta(base))
}

func buildMihomoAppRuleLine(r AppRouteRule) string {
	target := appPolicyTarget(r.Policy)
	matcher := buildMihomoAppMatcher(r)
	if target == "" || matcher == "" {
		return ""
	}
	return fmt.Sprintf("  - %s %s", yamlSingleQuote(matcher+","+target), splitRuleMarker)
}

func buildMihomoAppQuicRejectLine(r AppRouteRule) string {
	matcher := buildMihomoAppMatcher(r)
	if matcher == "" {
		return ""
	}
	payload := fmt.Sprintf("AND,((NETWORK,UDP),(DST-PORT,443),(%s)),REJECT", matcher)
	return fmt.Sprintf("  - %s %s", yamlSingleQuote(payload), splitRuleMarker)
}

var (
	reBlockProxyName = regexp.MustCompile(`^\s*(?:-\s*)?name:\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^#\r\n]+?))\s*(?:#.*)?$`)
	reFlowProxyName  = regexp.MustCompile(`^\s*-\s*\{[^}]*\bname:\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^,}\r\n]+))`)
)

// extractHopProxyNames scans the proxies: section of a Mihomo YAML (both block and flow styles,
// regardless of key order) and returns all single-hop airport proxies ("Hop · ...") for SR-FAST.
func extractHopProxyNames(raw string) []string {
	lines := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	inProxies := false
	seen := make(map[string]struct{})
	var hops []string
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		isTop := len(line) > 0 && line[0] != ' ' && line[0] != '\t' && !strings.HasPrefix(trimmed, "#")
		if isTop {
			inProxies = strings.ToLower(trimmed) == "proxies:"
			continue
		}
		if !inProxies || trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		var name string
		if strings.HasPrefix(trimmed, "- {") || strings.HasPrefix(trimmed, "-{") {
			if m := reFlowProxyName.FindStringSubmatch(line); len(m) == 4 {
				for _, grp := range m[1:] {
					if s := strings.TrimSpace(grp); s != "" {
						name = s
						break
					}
				}
			}
		} else if m := reBlockProxyName.FindStringSubmatch(line); len(m) == 4 {
			for _, grp := range m[1:] {
				if s := strings.TrimSpace(grp); s != "" {
					name = s
					break
				}
			}
		}
		if strings.HasPrefix(name, "Hop · ") {
			if _, ok := seen[name]; !ok {
				seen[name] = struct{}{}
				hops = append(hops, name)
			}
		}
	}
	return hops
}

func quoteYAMLStrings(items []string) string {
	quoted := make([]string, len(items))
	for i, s := range items {
		esc := strings.ReplaceAll(s, `\`, `\\`)
		esc = strings.ReplaceAll(esc, `"`, `\"`)
		quoted[i] = `"` + esc + `"`
	}
	return strings.Join(quoted, ", ")
}

func isSmartSplitManagedLine(trimmed string) bool {
	if strings.Contains(trimmed, splitRuleMarker) {
		return true
	}
	if strings.Contains(trimmed, "name: "+fastTrackGroupName+",") ||
		strings.Contains(trimmed, "name: \""+fastTrackGroupName+"\",") {
		return true
	}
	return false
}

var managedLanDirectCIDRs = []string{
	"127.0.0.0/8",
	"10.0.0.0/8",
	"172.16.0.0/12",
	"192.168.0.0/16",
	"169.254.0.0/16",
}

func buildLanDirectRuleLines() []string {
	out := make([]string, 0, len(managedLanDirectCIDRs))
	for _, cidr := range managedLanDirectCIDRs {
		out = append(out, fmt.Sprintf("  - IP-CIDR,%s,DIRECT,no-resolve %s", cidr, splitRuleMarker))
	}
	return out
}

// buildClaudeHardLockRuleLines emits unconditional, non-overridable process-level interception rules
// that lock EVERY outbound request from ANY Claude/Anthropic app, CLI binary (including claude.exe on macOS),
// Electron helper, or versioned install path (~/.local/share/claude/versions/*) to SR-EXIT-GUARD and
// reject UDP/443 QUIC so traffic (including third-party telemetry/CDN hosts) can NEVER leak to SR-FAST or DIRECT.
func buildClaudeHardLockRuleLines() []string {
	return []string{
		fmt.Sprintf("  - %s %s", yamlSingleQuote(fmt.Sprintf("AND,((NETWORK,UDP),(DST-PORT,443),(PROCESS-NAME-REGEX,%s)),REJECT", claudeHardLockNameRegex)), splitRuleMarker),
		fmt.Sprintf("  - %s %s", yamlSingleQuote(fmt.Sprintf("PROCESS-NAME-REGEX,%s,%s", claudeHardLockNameRegex, exitGuardGroupName)), splitRuleMarker),
		fmt.Sprintf("  - %s %s", yamlSingleQuote(fmt.Sprintf("AND,((NETWORK,UDP),(DST-PORT,443),(PROCESS-PATH-REGEX,%s)),REJECT", claudeHardLockPathRegex)), splitRuleMarker),
		fmt.Sprintf("  - %s %s", yamlSingleQuote(fmt.Sprintf("PROCESS-PATH-REGEX,%s,%s", claudeHardLockPathRegex, exitGuardGroupName)), splitRuleMarker),
	}
}

// domesticRemoteDirectRegexes matches Chinese remote desktop apps (NetEase UU Remote, ToDesk, Sunlogin/Oray)
// so their signaling, STUN/TURN, and relay traffic ALWAYS go DIRECT instead of leaking onto overseas proxy IPs
// (which causes UU Remote to misclassify domestic sessions as cross-border "全球远控 SVIP").
const domesticRemoteProcNameRegex = `(?i)^(uuremote(server|daemon|service)?(\.exe)?|todesk(_service|_session|_desktop)?(\.exe)?|sunlogin(client|service)(\.exe)?|orayremote(\.exe)?)$`
const domesticRemoteProcPathRegex = `(?i)(^|[/\\])(UURemote\.app|ToDesk\.app|SunloginClient\.app|Netease[/\\]UURemote|ToDesk|Oray[/\\]SunLogin)([/\\]|$)`

func isDomesticRemoteAppRule(r AppRouteRule) bool {
	hay := strings.ToLower(strings.TrimSpace(r.Name + " " + r.Match))
	return strings.Contains(hay, "uuremote") ||
		strings.Contains(hay, "uu远程") ||
		strings.Contains(hay, "uu 远程") ||
		strings.Contains(hay, "todesk") ||
		strings.Contains(hay, "sunlogin") ||
		strings.Contains(hay, "向日葵")
}

func buildDomesticRemoteDirectRuleLines(cleanApps []AppRouteRule) []string {
	for _, r := range cleanApps {
		if isDomesticRemoteAppRule(r) && (r.Policy == "guard" || r.Policy == "fast") {
			// User explicitly asked to proxy a domestic remote app; honor their override.
			return nil
		}
	}
	return []string{
		fmt.Sprintf("  - %s %s", yamlSingleQuote(fmt.Sprintf("PROCESS-NAME-REGEX,%s,DIRECT", domesticRemoteProcNameRegex)), splitRuleMarker),
		fmt.Sprintf("  - %s %s", yamlSingleQuote(fmt.Sprintf("PROCESS-PATH-REGEX,%s,DIRECT", domesticRemoteProcPathRegex)), splitRuleMarker),
	}
}

func buildSmartSplitRuleLines(splitCfg RoutingSplitConfig) []string {
	cleanApps := sanitizeAppRules(splitCfg.AppRules)
	out := make([]string, 0, 172)

	// 0. Always exempt loopback & private RFC1918 LAN traffic before any per-app rules so
	// pinning Claude / Cursor / VS Code / Chrome never hijacks localhost or LAN MCP/dev servers in TUN mode.
	out = append(out, buildLanDirectRuleLines()...)
	// 0.2. Always exempt domestic remote desktop tools (UU Remote / ToDesk / Sunlogin) so they never
	// hit overseas proxy IPs and trigger cross-border SVIP gates.
	out = append(out, buildDomesticRemoteDirectRuleLines(cleanApps)...)

	// 0.5. Default Claude / Anthropic guard protection: active out of the box unless user has
	// explicitly overridden a Claude app to fast/direct/default or disabled its network lock.
	claudeUserOverridden := false
	for _, r := range cleanApps {
		if isClaudeAppRule(r) && (r.Policy != "guard" || !ruleNetworkLock(r)) {
			claudeUserOverridden = true
			break
		}
	}
	if !claudeUserOverridden {
		out = append(out, buildClaudeHardLockRuleLines()...)
	}

	// 1. Pinned "guard" apps: block QUIC UDP/443 (when NetworkLock is on) then force SR-EXIT-GUARD.
	// Claude / ChatGPT / Codex 排在直连白名单之前，自身流量不受白名单影响；其他锁定的软件排在白名单之后。
	// 例外是 Codex 目录里自带的 git 等工具，见 buildCodexToolDirectRuleLines。
	var codexPathRules []string
	appendGuardApp := func(r AppRouteRule) {
		if ruleNetworkLock(r) {
			if q := buildMihomoAppQuicRejectLine(r); q != "" {
				out = append(out, q)
			}
		}
		if line := buildMihomoAppRuleLine(r); line != "" {
			out = append(out, line)
		}
		// When ChatGPT/Codex has IncludeChildren enabled, also cover ~/.codex & Codex runtime descendants on packet #1
		lowApp := strings.ToLower(r.Name + " " + r.Match)
		if len(codexPathRules) == 0 && ruleIncludeChildren(r) && (strings.Contains(lowApp, "chatgpt") || strings.Contains(lowApp, "codex")) {
			if ruleNetworkLock(r) {
				codexPathRules = append(codexPathRules, fmt.Sprintf("  - %s %s", yamlSingleQuote(fmt.Sprintf("AND,((NETWORK,UDP),(DST-PORT,443),(PROCESS-PATH-REGEX,%s)),REJECT", codexPathRegex)), splitRuleMarker))
			}
			codexPathRules = append(codexPathRules, fmt.Sprintf("  - %s %s", yamlSingleQuote(fmt.Sprintf("PROCESS-PATH-REGEX,%s,%s", codexPathRegex, exitGuardGroupName)), splitRuleMarker))
		}
	}
	for _, r := range cleanApps {
		if r.Policy == "guard" && isCoreAIAppRule(r) {
			appendGuardApp(r)
		}
	}
	// 必须等所有核心 AI 主程序的规则都输出之后再放工具的例外：主程序的应用包里也可能有名为 node 的程序，
	// 先命中主程序规则就一定锁住，与用户添加应用规则的先后无关。
	if len(codexPathRules) > 0 {
		out = append(out, buildCodexToolDirectRuleLines(splitCfg.DirectDomains, splitCfg.DisabledGroups...)...)
		out = append(out, codexPathRules...)
	}

	// 2. High-trust built-in domains, then the user's direct whitelist, then custom guard domains,
	// all BEFORE any "fast"/"direct" app rules:
	// even if a browser/IDE (Chrome, Arc, VS Code) is set to "fast", Claude/ChatGPT/Gemini/Stripe/IPPure
	// ALWAYS stay locked to SR-EXIT-GUARD with QUIC UDP/443 rejected back to TCP/SSFP.
	seenDom := make(map[string]struct{}, 96)
	appendGuardedDomain := func(d string) {
		if d == "" {
			return
		}
		if _, dup := seenDom[d]; dup {
			return
		}
		seenDom[d] = struct{}{}
		out = append(out, guardedDomainRuleLines(d)...)
	}
	for _, grp := range activeBuiltinGroups(splitCfg.DisabledGroups) {
		for _, d := range grp.Domains {
			appendGuardedDomain(sanitizeDomainEntry(d))
		}
	}
	// 用户自己写的规则：低于内置名单，高于其他名单，见 local_rules.go。
	out = append(out, buildLocalRuleLines(splitCfg)...)
	// 直连白名单：低于核心 AI/风控域名，高于固定出口名单，因此两份名单都有的域名走直连。
	out = append(out, buildDirectDomainRuleLines(splitCfg.DirectDomains, splitCfg.DisabledGroups...)...)
	for _, r := range cleanApps {
		if r.Policy == "guard" && !isCoreAIAppRule(r) {
			appendGuardApp(r)
		}
	}
	for _, d := range sanitizeCustomDomains(splitCfg.CustomDomains) {
		// 组网控制端即使在名单里也不能走固定出口（最前面已有直连规则），这里不再生成一条不生效的规则。
		if !isMeshInfraHost(d) {
			appendGuardedDomain(d)
		}
	}

	// 3. Explicit "fast" and "direct" app rules (strictly below high-trust domains).
	for _, r := range cleanApps {
		if r.Policy != "fast" && r.Policy != "direct" {
			continue
		}
		if line := buildMihomoAppRuleLine(r); line != "" {
			out = append(out, line)
		}
	}
	return out
}

// buildGlobalAppRuleLines emits unconditional Claude hard-lock + guard/direct per-app overrides
// in global residential mode. It NEVER emits "fast" rules so Global Mode protects 100% of overseas traffic.
func buildGlobalAppRuleLines(splitCfg RoutingSplitConfig) []string {
	cleanApps := sanitizeAppRules(splitCfg.AppRules)
	claudeRules := buildClaudeHardLockRuleLines()
	// 全局模式同样遵守直连白名单：它是用户逐条指定的例外，和这里已经支持的"直连应用"同一性质。
	var coreAIRules, rules []string
	for _, r := range cleanApps {
		if r.Policy != "direct" && r.Policy != "guard" {
			continue
		}
		rl := buildMihomoAppRuleLine(r)
		if rl == "" {
			continue
		}
		if r.Policy == "guard" && isCoreAIAppRule(r) {
			coreAIRules = append(coreAIRules, rl)
		} else {
			rules = append(rules, rl)
		}
	}
	// 用户规则可能放行上级域名或整段 IP，内置名单必须先锁住；没有用户规则时不需要，MATCH 本来就走固定出口。
	splitCfg.Mode = "global"
	localRules := buildLocalRuleLines(splitCfg)
	if len(localRules) > 0 {
		localRules = append(buildBuiltinGuardLines(splitCfg.DisabledGroups), localRules...)
	}
	var out []string
	for _, group := range [][]string{
		buildLanDirectRuleLines(),
		buildDomesticRemoteDirectRuleLines(cleanApps),
		claudeRules,
		coreAIRules,
		localRules,
		buildDirectDomainRuleLines(splitCfg.DirectDomains, splitCfg.DisabledGroups...),
		rules,
	} {
		out = append(out, group...)
	}
	return out
}

// isDomainProtectedBySmartSplit checks if a hostname is routed through SR-EXIT-GUARD in smart mode.
// off 是用户关闭的内置名单；不传表示全部启用。
func isDomainProtectedBySmartSplit(host string, customDomains []string, off ...string) bool {
	h := sanitizeDomainEntry(host)
	// 组网控制端在最前面的规则里写死了直连，名单里有也不生效，体检和自动学习都要按实际路由判断。
	if h == "" || isMeshInfraHost(h) {
		return false
	}
	matchSuffix := func(d string) bool {
		return h == d || strings.HasSuffix(h, "."+d)
	}
	for _, d := range sanitizeCustomDomains(customDomains) {
		if matchSuffix(d) {
			return true
		}
	}
	for _, grp := range activeBuiltinGroups(off) {
		for _, d := range grp.Domains {
			if matchSuffix(d) {
				return true
			}
		}
	}
	return false
}

// builtinRiskTelemetrySuffixes are third-party telemetry, analytics, auth, and anti-fraud
// domains that MUST NEVER be exempted from descendant Network Lock (and should be auto-healed
// into SR-EXIT-GUARD if an AI app or its descendant ever leaks them onto SR-FAST/DIRECT).
var builtinRiskTelemetrySuffixes = []string{
	"posthog.com",
	"datadoghq.com",
	"sentry.io",
	"statsig.com",
	"statsigapi.net",
	"segment.io",
	"segment.com",
	"mixpanel.com",
	"amplitude.com",
	"launchdarkly.com",
	"intercom.io",
	"intercomcdn.com",
	"cloudflareinsights.com",
	"arkoselabs.com",
	"funcaptcha.com",
	"hcaptcha.com",
	"stripe.com",
	"stripe.network",
	"auth0.com",
	"okta.com",
	"workos.com",
	"clerk.com",
	"clerk.accounts.dev",
}

// builtinDescendantDevInfraSuffixes are standard developer package registries, VCS, container
// registries, and OS update hosts. When a coding agent (Claude Code / Codex / ChatGPT) spawns
// child dev tools (npm / gh / git / docker / pip / cargo / go) to work on user code, hitting
// these hosts on SR-FAST does NOT trigger AI account risk control and should NOT be severed.
// Direct parent AI processes (claude / Claude.app) are NEVER exempted by this list.
var builtinDescendantDevInfraSuffixes = []string{
	"npmjs.org",
	"npmjs.com",
	"yarnpkg.com",
	"pnpm.io",
	"jsr.io",
	"github.com",
	"githubusercontent.com",
	"githubassets.com",
	"gitlab.com",
	"bitbucket.org",
	"docker.io",
	"docker.com",
	"ghcr.io",
	"gcr.io",
	"quay.io",
	"registry.k8s.io",
	"pypi.org",
	"pythonhosted.org",
	"proxy.golang.org",
	"sum.golang.org",
	"pkg.go.dev",
	"crates.io",
	"rubygems.org",
	"maven.org",
	"gradle.org",
	"nuget.org",
	"brew.sh",
	"debian.org",
	"ubuntu.com",
	"alpinelinux.org",
	"fedoraproject.org",
	"archlinux.org",
	"apple.com",
	"icloud.com",
	"microsoft.com",
	"windowsupdate.com",
}

func matchDomainSuffixList(host string, suffixes []string) bool {
	h := sanitizeDomainEntry(host)
	if h == "" {
		return false
	}
	for _, s := range suffixes {
		d := sanitizeDomainEntry(s)
		if d != "" && (h == d || strings.HasSuffix(h, "."+d)) {
			return true
		}
	}
	return false
}

func isRiskTelemetryDomain(host string, off ...string) bool {
	return matchDomainSuffixList(host, activeRiskSuffixes(off))
}

// isDescendantExemptDomain returns true when a descendant process hitting host on SR-FAST/DIRECT
// is benign developer infrastructure or the user's own control-plane server, NOT an AI/risk leak.
func isDescendantExemptDomain(host string, customGuardDomains, exemptFastDomains []string, controlHost string, off ...string) bool {
	h := sanitizeDomainEntry(host)
	if h == "" {
		return false
	}
	// Never exempt high-trust AI/protected domains or third-party risk telemetry domains.
	if isDomainProtectedBySmartSplit(h, customGuardDomains, off...) || isRiskTelemetryDomain(h, off...) {
		return false
	}
	// Exempt user's own configured subscription/control server host (dynamically derived from config).
	if ch := sanitizeDomainEntry(controlHost); ch != "" && (h == ch || strings.HasSuffix(h, "."+ch)) {
		return true
	}
	if matchDomainSuffixList(h, exemptFastDomains) {
		return true
	}
	return matchDomainSuffixList(h, builtinDescendantDevInfraSuffixes)
}

// normalizeAutoHealDomain returns a safe, bounded domain entry suitable for automatic promotion
// into CustomDomains (e.g. "eu.i.posthog.com" -> "eu.i.posthog.com", raw IPs/local hosts -> "").
func normalizeAutoHealDomain(host string) string {
	h := sanitizeDomainEntry(host)
	if h == "" || !strings.Contains(h, ".") {
		return ""
	}
	// 组网控制端被锁定的应用顺带访问到时，不能自动学进「走固定出口」名单，否则组网会跟着固定出口一起断。
	if isLocalOrPrivateDest(h, "") || isMeshInfraHost(h) {
		return ""
	}
	return h
}

// scanInstalledAppCandidates discovers popular desktop apps & currently active Mihomo processes
// so users can assign per-app routing (必走固定出口 / 极速单跳 / 直连) in one click.
func scanInstalledAppCandidates(activeProcs []string) []AppCandidate {
	type preset struct {
		name      string
		macApps   []string
		winProcs  []string
		cliProc   string
		category  string
		suggested string
	}
	presets := []preset{
		{name: "Claude", macApps: []string{"Claude.app"}, winProcs: []string{"Claude.exe"}, category: "ai", suggested: "guard"},
		{name: "ChatGPT", macApps: []string{"ChatGPT.app"}, winProcs: []string{"ChatGPT.exe"}, category: "ai", suggested: "guard"},
		{name: "Cursor", macApps: []string{"Cursor.app"}, winProcs: []string{"Cursor.exe"}, category: "ai", suggested: "guard"},
		{name: "Antigravity", macApps: []string{"Antigravity.app"}, winProcs: []string{"Antigravity.exe"}, category: "ai", suggested: "guard"},
		{name: "Windsurf", macApps: []string{"Windsurf.app"}, winProcs: []string{"Windsurf.exe"}, category: "ai", suggested: "guard"},
		{name: "Codex CLI", cliProc: "codex", winProcs: []string{"codex.exe"}, category: "ai", suggested: "guard"},
		{name: "Claude Code CLI", cliProc: "claude", winProcs: []string{"claude.exe"}, category: "ai", suggested: "guard"},
		{name: "VS Code", macApps: []string{"Visual Studio Code.app"}, winProcs: []string{"Code.exe"}, category: "dev", suggested: "fast"},
		{name: "Docker Desktop", macApps: []string{"Docker.app"}, winProcs: []string{"Docker Desktop.exe", "com.docker.backend.exe"}, category: "dev", suggested: "fast"},
		{name: "Google Chrome", macApps: []string{"Google Chrome.app"}, winProcs: []string{"chrome.exe"}, category: "browser", suggested: "fast"},
		{name: "Arc", macApps: []string{"Arc.app"}, winProcs: []string{"Arc.exe"}, category: "browser", suggested: "fast"},
		{name: "Telegram", macApps: []string{"Telegram.app"}, winProcs: []string{"Telegram.exe"}, category: "chat", suggested: "fast"},
		{name: "Discord", macApps: []string{"Discord.app"}, winProcs: []string{"Discord.exe"}, category: "chat", suggested: "fast"},
		{name: "Spotify", macApps: []string{"Spotify.app"}, winProcs: []string{"Spotify.exe"}, category: "media", suggested: "fast"},
		{name: "Steam", macApps: []string{"Steam.app"}, winProcs: []string{"steam.exe"}, category: "media", suggested: "fast"},
		{name: "微信 (WeChat)", macApps: []string{"WeChat.app"}, winProcs: []string{"Weixin.exe", "WeChat.exe"}, category: "chat", suggested: "direct"},
		{name: "飞书 (Lark)", macApps: []string{"Lark.app", "Feishu.app"}, winProcs: []string{"Feishu.exe", "Lark.exe"}, category: "chat", suggested: "direct"},
		{name: "UU 远程 (UURemote)", macApps: []string{"UURemote.app"}, winProcs: []string{"UURemote.exe", "UURemoteServer.exe", "UURemoteService.exe"}, category: "remote", suggested: "direct"},
		{name: "ToDesk", macApps: []string{"ToDesk.app"}, winProcs: []string{"ToDesk.exe", "ToDesk_Service.exe"}, category: "remote", suggested: "direct"},
		{name: "向日葵 (Sunlogin)", macApps: []string{"SunloginClient.app"}, winProcs: []string{"SunloginClient.exe", "SunloginService.exe"}, category: "remote", suggested: "direct"},
	}

	runningSet := make(map[string]bool, len(activeProcs))
	for _, p := range activeProcs {
		lp := strings.ToLower(strings.TrimSpace(p))
		if lp != "" {
			runningSet[lp] = true
		}
	}

	homeDir, _ := os.UserHomeDir()
	out := make([]AppCandidate, 0, len(presets)+10)
	seenMatch := make(map[string]bool)
	presetProcNames := make(map[string]bool)

	for _, ps := range presets {
		var match, matchBy string
		installed := false
		running := false

		if runtime.GOOS == "darwin" {
			if len(ps.macApps) > 0 {
				for _, appName := range ps.macApps {
					for _, dir := range []string{"/Applications", filepath.Join(homeDir, "Applications")} {
						full := filepath.Join(dir, appName)
						if st, err := os.Stat(full); err == nil && st.IsDir() {
							match = full
							matchBy = "path"
							installed = true
							break
						}
					}
					if installed {
						break
					}
				}
				if match == "" {
					match = filepath.Join("/Applications", ps.macApps[0])
					matchBy = "path"
				}
				base := strings.ToLower(strings.TrimSuffix(filepath.Base(match), ".app"))
				presetProcNames[base] = true
				for rp := range runningSet {
					if rp == base || strings.HasPrefix(rp, base+" ") || strings.HasPrefix(rp, base+"helper") {
						running = true
						break
					}
				}
			} else if ps.cliProc != "" {
				match = ps.cliProc
				matchBy = "name"
				cliLow := strings.ToLower(ps.cliProc)
				presetProcNames[cliLow] = true
				presetProcNames[cliLow+".exe"] = true
				running = runningSet[cliLow] || runningSet[cliLow+".exe"]
				installed = running // CLI tools are always selectable by process name
			}
		} else {
			if len(ps.winProcs) > 0 {
				match = ps.winProcs[0]
				matchBy = "name"
				for _, wp := range ps.winProcs {
					lwp := strings.ToLower(wp)
					presetProcNames[lwp] = true
					if runningSet[lwp] {
						match = wp
						running = true
						installed = true
						break
					}
				}
			}
		}

		if match == "" {
			continue
		}
		key := matchBy + "|" + strings.ToLower(match)
		seenMatch[key] = true
		// Keep installed, running, or core AI presets visible so users can always configure AI apps
		if !installed && !running && ps.category != "ai" {
			continue
		}
		out = append(out, AppCandidate{
			ID:              key,
			Name:            ps.name,
			Match:           match,
			MatchBy:         matchBy,
			Category:        ps.category,
			Installed:       installed,
			Running:         running,
			SuggestedPolicy: ps.suggested,
		})
	}

	// Auto-discover any extra installed Claude/Anthropic macOS .app bundles (e.g. Claude Duet.app)
	if runtime.GOOS == "darwin" {
		for _, dir := range []string{"/Applications", filepath.Join(homeDir, "Applications")} {
			entries, err := os.ReadDir(dir)
			if err != nil {
				continue
			}
			for _, ent := range entries {
				name := ent.Name()
				if !strings.HasSuffix(strings.ToLower(name), ".app") || !isClaudeIdentifier(name) {
					continue
				}
				full := filepath.Join(dir, name)
				key := "path|" + strings.ToLower(full)
				if seenMatch[key] {
					continue
				}
				seenMatch[key] = true
				base := strings.TrimSuffix(name, ".app")
				baseLow := strings.ToLower(base)
				presetProcNames[baseLow] = true
				running := false
				for rp := range runningSet {
					if rp == baseLow || strings.HasPrefix(rp, baseLow+" ") || strings.HasPrefix(rp, baseLow+"helper") {
						running = true
						break
					}
				}
				out = append(out, AppCandidate{
					ID:              key,
					Name:            base,
					Match:           full,
					MatchBy:         "path",
					Category:        "ai",
					Installed:       true,
					Running:         running,
					SuggestedPolicy: "guard",
				})
			}
		}
	}

	// Also append any other currently active processes seen in Mihomo /connections (excluding our own binaries)
	skipProcs := map[string]bool{
		"mihomo": true, "mihomo.exe": true, "smartrealm": true, "smartrealm.exe": true,
		"smartrealm-agent": true, "mdnsresponder": true, "trustd": true, "nsurlsessiond": true,
	}
	var extraRunning []string
	for _, p := range activeProcs {
		p = strings.TrimSpace(p)
		lp := strings.ToLower(p)
		lpNoExt := strings.TrimSuffix(lp, ".exe")
		if p == "" || skipProcs[lp] || hasControlOrComma(p) {
			continue
		}
		if seenMatch["name|"+lp] || seenMatch["name|"+lpNoExt] || presetProcNames[lp] || presetProcNames[lpNoExt] {
			continue
		}
		matchedPresetHelper := false
		for base := range presetProcNames {
			if strings.HasPrefix(lp, base+" ") || strings.HasPrefix(lp, base+"helper") {
				matchedPresetHelper = true
				break
			}
		}
		if matchedPresetHelper {
			continue
		}
		seenMatch["name|"+lp] = true
		seenMatch["name|"+lpNoExt] = true
		extraRunning = append(extraRunning, p)
	}
	sort.Strings(extraRunning)
	for _, p := range extraRunning {
		out = append(out, AppCandidate{
			ID:              "name|" + strings.ToLower(p),
			Name:            p,
			Match:           p,
			MatchBy:         "name",
			Category:        "other",
			Installed:       true,
			Running:         true,
			SuggestedPolicy: "guard",
		})
		if len(out) >= 36 {
			break
		}
	}

	return out
}
