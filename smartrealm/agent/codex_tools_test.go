package main

import (
	"context"
	"regexp"
	"strings"
	"testing"
)

// 用户 Mac 上实际见到的路径（用户名已替换），以及 Windows 上的对应写法。
const codexRuntimeGit = "/Users/me/.cache/codex-runtimes/codex-primary-runtime/dependencies/native/git/libexec/git-core/git-remote-https"

func TestCodexToolPathMatchesOnlyKnownTools(t *testing.T) {
	tool, locked := regexp.MustCompile(codexToolPathRegex), regexp.MustCompile(codexPathRegex)
	for path, want := range map[string]bool{
		codexRuntimeGit: true,
		"/Users/me/.cache/codex-runtimes/codex-primary-runtime/dependencies/native/git/bin/git":           true,
		"/Users/me/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node":                true,
		"/Users/me/.cache/codex-runtimes/codex-primary-runtime/dependencies/python/bin/python3.12":        true,
		`C:\Users\me\.cache\codex-runtimes\codex-primary-runtime\dependencies\native\git\cmd\git.exe`:     true,
		"/Users/me/.npm-global/lib/node_modules/@openai/codex/node_modules/x/vendor/y/bin/codex":          false,
		"/Users/me/.npm-global/lib/node_modules/@openai/codex/node_modules/x/bin/codex-code-mode-host":    false,
		"/Users/me/.codex/computer-use/Codex Computer Use.app/Contents/MacOS/SkyComputerUseService":       false,
		`C:\Users\me\AppData\Local\Programs\codex\codex.exe`:                                              false,
		"/Users/me/.cache/codex-runtimes/codex-primary-runtime/dependencies/native/git/bin/something-new": false,
	} {
		if got := tool.MatchString(path); got != want {
			t.Errorf("%s 被认作工具=%v，期望 %v", path, got, want)
		}
		if !locked.MatchString(path) {
			t.Errorf("%s 应由 Codex 目录规则兜底锁住", path)
		}
	}
	// 系统自带的 git 不在 Codex 目录，走普通白名单规则，不该被这里影响。
	if tool.MatchString("/usr/bin/git") || locked.MatchString("/usr/bin/git") {
		t.Error("系统 git 不应匹配 Codex 规则")
	}
}

func codexSplit(domains ...string) RoutingSplitConfig {
	return RoutingSplitConfig{Mode: "smart", DirectDomains: domains, AppRules: []AppRouteRule{
		// 故意把按名称匹配的 Codex CLI 放在应用包规则之前：工具的例外不能因此跑到应用包规则前面。
		{Name: "Codex CLI", Match: "codex", MatchBy: "name", Policy: "guard"},
		{Name: "ChatGPT", Match: "/Applications/ChatGPT.app", MatchBy: "path", Policy: "guard"},
	}}
}

func TestCodexToolRulesOrder(t *testing.T) {
	lines := buildSmartSplitRuleLines(codexSplit("corp.example", "google.com"))
	order := []string{
		`PROCESS-NAME-REGEX,(?i)^codex(\.exe)?$,SR-EXIT-GUARD`,
		`ChatGPT\.app/.*,SR-EXIT-GUARD`,
		"(DOMAIN-SUFFIX,corp.example)),DIRECT",
		"DOMAIN-SUFFIX,gemini.google.com,SR-EXIT-GUARD",
		"(DOMAIN-SUFFIX,google.com)),DIRECT",
		"PROCESS-PATH-REGEX," + codexPathRegex + ",SR-EXIT-GUARD",
		"- DOMAIN-SUFFIX,corp.example,DIRECT",
	}
	for i := 1; i < len(order); i++ {
		if a, b := ruleIndex(t, lines, order[i-1]), ruleIndex(t, lines, order[i]); a >= b {
			t.Errorf("%q 应排在 %q 之前，实际 %d >= %d", order[i-1], order[i], a, b)
		}
	}
	// 核心域名加不进白名单，也就不会产生工具直连规则；没有白名单时不多出任何规则。
	for _, split := range []RoutingSplitConfig{codexSplit(), codexSplit("api.openai.com")} {
		if got := strings.Join(buildSmartSplitRuleLines(split), "\n"); strings.Contains(got, codexToolPathRegex) {
			t.Errorf("白名单 %v 不应产生工具规则", split.DirectDomains)
		}
	}
}

// 网络锁必须和规则一致，否则规则放行了、锁又把连接切断。
func TestNetworkLockSparesCodexBundledGit(t *testing.T) {
	descendant := []DescendantProcessInfo{{ParentAppName: "Codex CLI", ChildPID: 11, ChildName: "git-remote-https", ChildPath: codexRuntimeGit, NetworkLock: true}}
	for name, tc := range map[string]struct {
		host, process, path string
		severed             bool
	}{
		"白名单域名不切断":          {"git.corp.example", "git-remote-https", codexRuntimeGit, false},
		"其他域名直连仍切断":         {"other.example", "git-remote-https", codexRuntimeGit, true},
		"Codex 主程序访问白名单也切断": {"git.corp.example", "codex", "/opt/x/@openai/codex/bin/codex", true},
	} {
		t.Run(name, func(t *testing.T) {
			f := newLockFixture(t, AgentConfig{DirectDomains: []string{"corp.example"}})
			f.mgr.autoHealedCount = 24 // 不触发后台写配置，见 TestNetworkLockSparesWhitelistAndDomesticHosts
			conn := testConn("c", "DIRECT", "AND", "x", tc.host, tc.process, tc.path)
			closed := f.mgr.enforceNetworkLockOnConns(context.Background(), []mihomoConnItem{conn}, codexRules, descendant, nil)
			if (closed == 1) != tc.severed {
				t.Fatalf("切断=%d，期望切断=%v", closed, tc.severed)
			}
		})
	}
}

func TestCodexRuleLabels(t *testing.T) {
	for payload, want := range map[string]string{
		"((ProcessPathRegex," + codexToolPathRegex + ") && (DomainSuffix,corp.example))": "直连白名单 · Codex 自带工具",
		codexPathRegex: "应用规则 · Codex 目录",
	} {
		rule := "ProcessPathRegex"
		if strings.HasPrefix(payload, "((") {
			rule = "AND"
		}
		if got := formatMihomoRuleLabel(rule, payload); got != want {
			t.Errorf("标签 %q，期望 %q", got, want)
		}
	}
}
