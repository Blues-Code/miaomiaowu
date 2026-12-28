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
	fastTrackGroupName = "SR-FAST"
	splitRuleMarker    = "# sr-split-managed"
)

// AppRouteRule binds a desktop app or process name to a specific routing track (Antify-style per-app routing).
type AppRouteRule struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Match   string `json:"match"`             // .app path (macOS) or process name (e.g. "Cursor.exe" / "codex")
	MatchBy string `json:"matchBy"`           // "path" | "name"
	Policy  string `json:"policy"`            // "guard" (必走固定出口) | "fast" (极速单跳) | "direct" (直连)
	BuiltIn bool   `json:"builtIn,omitempty"` // true for preset recommendations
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
	Mode          string         `json:"mode"` // "smart" | "global"
	CustomDomains []string       `json:"customDomains"`
	AppRules      []AppRouteRule `json:"appRules"`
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
		},
	},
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
			"oauth2.googleapis.com",
			"cloudcode-pa.googleapis.com",
			"daily-cloudcode-pa.sandbox.googleapis.com",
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
		Label: "支付风控与 IP 纯净度检测",
		Desc:  "Stripe、PayPal 及 IPPure / Whoer / BrowserLeaks 等出口验证站点",
		Domains: []string{
			"stripe.com",
			"paypal.com",
			"ippure.com",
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

func sanitizeAppRules(list []AppRouteRule) []AppRouteRule {
	seen := make(map[string]struct{}, len(list))
	out := make([]AppRouteRule, 0, len(list))
	for _, r := range list {
		match := strings.TrimSpace(r.Match)
		if match == "" || strings.ContainsAny(match, "\r\n,") {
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
		pol := strings.ToLower(strings.TrimSpace(r.Policy))
		if pol != "guard" && pol != "fast" && pol != "direct" {
			continue
		}
		name := strings.TrimSpace(r.Name)
		if name == "" {
			name = filepath.Base(match)
		}
		key := matchBy + "|" + strings.ToLower(match)
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		id := strings.TrimSpace(r.ID)
		if id == "" {
			id = key
		}
		out = append(out, AppRouteRule{
			ID:      id,
			Name:    name,
			Match:   match,
			MatchBy: matchBy,
			Policy:  pol,
			BuiltIn: r.BuiltIn,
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

func buildMihomoAppRuleLine(r AppRouteRule) string {
	target := appPolicyTarget(r.Policy)
	if target == "" {
		return ""
	}
	m := strings.TrimSpace(r.Match)
	if m == "" || strings.ContainsAny(m, "\r\n,") {
		return ""
	}
	if r.MatchBy == "path" {
		// On macOS, matching the .app bundle prefix via PROCESS-PATH-REGEX captures the main app
		// AND all Electron/WebKit Helper subprocesses inside the bundle (e.g. Cursor Helper, Claude Helper).
		if strings.HasSuffix(strings.ToLower(m), ".app") {
			esc := regexp.QuoteMeta(strings.TrimRight(m, "/"))
			return fmt.Sprintf("  - PROCESS-PATH-REGEX,^%s/.*,%s %s", esc, target, splitRuleMarker)
		}
		return fmt.Sprintf("  - PROCESS-PATH,%s,%s %s", m, target, splitRuleMarker)
	}
	return fmt.Sprintf("  - PROCESS-NAME,%s,%s %s", m, target, splitRuleMarker)
}

var (
	reBlockProxyName = regexp.MustCompile(`^\s*-\s*name:\s*["']?([^"'\r\n]+?)["']?\s*$`)
	reFlowProxyName  = regexp.MustCompile(`^\s*-\s*\{[^}]*\bname:\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^,}\r\n]+))`)
)

// extractHopProxyNames scans the proxies: section of a Mihomo YAML and returns all single-hop
// airport proxies ("Hop · ...") that can power the SR-FAST direct-hop track.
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
		if m := reBlockProxyName.FindStringSubmatch(line); len(m) == 2 {
			name = strings.TrimSpace(m[1])
		} else if m := reFlowProxyName.FindStringSubmatch(line); len(m) == 4 {
			for _, grp := range m[1:] {
				if strings.TrimSpace(grp) != "" {
					name = strings.TrimSpace(grp)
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

func buildSmartSplitRuleLines(splitCfg RoutingSplitConfig) []string {
	out := make([]string, 0, 96)
	// 1. Per-app rules first (Antify-style explicit app overrides)
	for _, r := range sanitizeAppRules(splitCfg.AppRules) {
		if line := buildMihomoAppRuleLine(r); line != "" {
			out = append(out, line)
		}
	}
	// 2. User custom high-trust domains -> SR-EXIT-GUARD
	seenDom := make(map[string]struct{}, 96)
	for _, d := range sanitizeCustomDomains(splitCfg.CustomDomains) {
		seenDom[d] = struct{}{}
		out = append(out, fmt.Sprintf("  - DOMAIN-SUFFIX,%s,%s %s", d, exitGuardGroupName, splitRuleMarker))
	}
	// 3. Built-in high-trust AI, payment & purity check domains -> SR-EXIT-GUARD
	for _, grp := range builtinHighTrustDomainGroups {
		for _, d := range grp.Domains {
			d = sanitizeDomainEntry(d)
			if d == "" {
				continue
			}
			if _, dup := seenDom[d]; dup {
				continue
			}
			seenDom[d] = struct{}{}
			out = append(out, fmt.Sprintf("  - DOMAIN-SUFFIX,%s,%s %s", d, exitGuardGroupName, splitRuleMarker))
		}
	}
	return out
}

// isDomainProtectedBySmartSplit checks if a hostname is routed through SR-EXIT-GUARD in smart mode.
func isDomainProtectedBySmartSplit(host string, customDomains []string) bool {
	h := sanitizeDomainEntry(host)
	if h == "" {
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
	for _, grp := range builtinHighTrustDomainGroups {
		for _, d := range grp.Domains {
			if matchSuffix(d) {
				return true
			}
		}
	}
	return false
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
		{name: "Docker Desktop", macApps: []string{"Docker.app"}, winProcs: []string{"Docker Desktop.exe"}, category: "dev", suggested: "fast"},
		{name: "Google Chrome", macApps: []string{"Google Chrome.app"}, winProcs: []string{"chrome.exe"}, category: "browser", suggested: "fast"},
		{name: "Arc", macApps: []string{"Arc.app"}, winProcs: []string{"Arc.exe"}, category: "browser", suggested: "fast"},
		{name: "Telegram", macApps: []string{"Telegram.app"}, winProcs: []string{"Telegram.exe"}, category: "chat", suggested: "fast"},
		{name: "Discord", macApps: []string{"Discord.app"}, winProcs: []string{"Discord.exe"}, category: "chat", suggested: "fast"},
		{name: "Spotify", macApps: []string{"Spotify.app"}, winProcs: []string{"Spotify.exe"}, category: "media", suggested: "fast"},
		{name: "Steam", macApps: []string{"Steam.app"}, winProcs: []string{"steam.exe"}, category: "media", suggested: "fast"},
		{name: "微信 (WeChat)", macApps: []string{"WeChat.app"}, winProcs: []string{"WeChat.exe"}, category: "chat", suggested: "direct"},
		{name: "飞书 (Lark)", macApps: []string{"Lark.app", "Feishu.app"}, winProcs: []string{"Feishu.exe", "Lark.exe"}, category: "chat", suggested: "direct"},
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
				for rp := range runningSet {
					if strings.Contains(rp, base) {
						running = true
						break
					}
				}
			} else if ps.cliProc != "" {
				match = ps.cliProc
				matchBy = "name"
				running = runningSet[strings.ToLower(ps.cliProc)]
				installed = running // CLI tools are always selectable by process name
			}
		} else {
			if len(ps.winProcs) > 0 {
				match = ps.winProcs[0]
				matchBy = "name"
				for _, wp := range ps.winProcs {
					if runningSet[strings.ToLower(wp)] {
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

	// Also append any other currently active processes seen in Mihomo /connections (excluding our own binaries)
	skipProcs := map[string]bool{
		"mihomo": true, "mihomo.exe": true, "smartrealm": true, "smartrealm.exe": true,
		"smartrealm-agent": true, "mdnsresponder": true, "trustd": true, "nsurlsessiond": true,
	}
	var extraRunning []string
	for _, p := range activeProcs {
		p = strings.TrimSpace(p)
		lp := strings.ToLower(p)
		if p == "" || skipProcs[lp] || strings.ContainsAny(p, "\r\n,") {
			continue
		}
		if seenMatch["name|"+lp] {
			continue
		}
		matchedPreset := false
		for k := range seenMatch {
			if strings.Contains(k, lp) {
				matchedPreset = true
				break
			}
		}
		if matchedPreset {
			continue
		}
		seenMatch["name|"+lp] = true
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
