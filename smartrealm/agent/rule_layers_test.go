package main

import (
	"strings"
	"testing"
)

// 规则分层的规范在 docs/routing-rules.md。这里每层取一条有代表性的规则，核对它们在生成的配置里的先后，
// 改了层序（或者某层没生成）都会失败。表和代码要一起改。

const ruleLayerSample = `mode: rule
dns:
  enable: true
  nameserver:
    - 223.5.5.5
proxies:
  - {name: "Hop · 1", type: ss, server: 198.51.100.10, port: 443, cipher: aes-128-gcm, password: demo}
proxy-groups:
  - {name: SmartRealm, type: select, proxies: ["Hop · 1"]}
rules:
  - DOMAIN-SUFFIX,sub-only.example,SmartRealm
  - DOMAIN,mesh.example.test,DIRECT
  - MATCH,SmartRealm
`

type ruleLayer struct {
	name string
	rule string // 完整规则；以 * 结尾表示按前缀匹配
}

// layerIndex 找到某层代表规则的位置。同一条规则可能出现在多层（例如订阅里也有内置域名），取第一次出现。
func layerIndex(rules []string, l ruleLayer) int {
	for i, r := range rules {
		if p, ok := strings.CutSuffix(l.rule, "*"); ok && strings.HasPrefix(r, p) || r == l.rule {
			return i
		}
	}
	return -1
}

func assertRuleLayers(t *testing.T, mode string, rules []string, layers []ruleLayer) {
	t.Helper()
	prev, prevName := -1, ""
	for _, l := range layers {
		i := layerIndex(rules, l)
		if i < 0 {
			t.Fatalf("%s：缺少「%s」层的规则 %q\n%s", mode, l.name, l.rule, strings.Join(rules, "\n"))
		}
		if i <= prev {
			t.Fatalf("%s：「%s」（第 %d 条）应排在「%s」（第 %d 条）之后", mode, l.name, i, prevName, prev)
		}
		prev, prevName = i, l.name
	}
}

func TestRuleLayerOrder(t *testing.T) {
	withMeshControl(t, "https://mesh.example.test", nil)
	apps := []AppRouteRule{
		{Name: "Claude", Match: "/Applications/Claude.app", MatchBy: "path", Policy: "guard"},
		{Name: "Cursor", Match: "Cursor", MatchBy: "name", Policy: "guard"},
		{Name: "Chrome", Match: "Google Chrome", MatchBy: "name", Policy: "fast"},
		{Name: "Tool", Match: "localtool", MatchBy: "name", Policy: "direct"},
	}
	build := func(mode string) []string {
		split := RoutingSplitConfig{Mode: mode, CustomDomains: []string{"foo.example.com"}, DirectDomains: []string{"corp.example"}, AppRules: apps,
			LocalRules: []LocalRule{{Kind: localRuleDomain, Value: "mine.example", Target: "direct"}, {Kind: localRuleIP, Value: "9.9.9.0/24", Target: "fast"}}}
		// allow-lan 打开才有第 1 层；内置组网打开才有第 3 层。
		return rulesOf(t, buildManagedMihomoYAMLFull(ruleLayerSample, managedControllerAddr, "sec", managedMixedPort, false, true, true, split, false))
	}
	head := []ruleLayer{
		{"局域网共享保护", "AND,((IN-TYPE,HTTP/HTTPS/SOCKS)*"},
		{"出口探测", "DOMAIN,api.ipify.org," + exitProbeGroupName},
		{"组网地址段", "IP-CIDR,100.64.0.0/10," + meshSocksProxyName + ",no-resolve"},
		{"IPv6", "IP-CIDR6,::/0,REJECT,no-resolve"},
		{"组网基础设施", "DOMAIN,mesh.example.test,DIRECT"},
		{"客户端自身 UDP", selfUDPDirectRule},
		{"局域网 IP", "IP-CIDR,192.168.0.0/16,DIRECT,no-resolve"},
		{"国内远控", "PROCESS-NAME-REGEX,(?i)^(uuremote*"},
		{"Claude 硬锁", "PROCESS-NAME-REGEX," + claudeHardLockNameRegex + "," + exitGuardGroupName},
		{"核心 AI 应用", `PROCESS-PATH-REGEX,(?i)^/Applications/Claude\.app/.*,` + exitGuardGroupName},
	}

	smart := append(append([]ruleLayer(nil), head...),
		ruleLayer{"内置高信任域名", "DOMAIN-SUFFIX,openai.com," + exitGuardGroupName},
		ruleLayer{"用户规则", "DOMAIN-SUFFIX,mine.example,DIRECT"},
		ruleLayer{"直连白名单", "DOMAIN-SUFFIX,corp.example,DIRECT"},
		ruleLayer{"其他锁定应用", `PROCESS-NAME-REGEX,(?i)^Cursor(\.exe)?$,` + exitGuardGroupName},
		ruleLayer{"固定出口名单", "DOMAIN-SUFFIX,foo.example.com," + exitGuardGroupName},
		ruleLayer{"极速应用", `PROCESS-NAME-REGEX,(?i)^Google Chrome(\.exe)?$,` + fastTrackGroupName},
		ruleLayer{"订阅原有规则", "DOMAIN-SUFFIX,sub-only.example," + exitGuardGroupName},
		ruleLayer{"兜底", "MATCH," + fastTrackGroupName},
	)
	assertRuleLayers(t, "智能分流", build("smart"), smart)

	global := append(append([]ruleLayer(nil), head...),
		ruleLayer{"内置高信任域名（有用户规则时）", "DOMAIN-SUFFIX,openai.com," + exitGuardGroupName},
		ruleLayer{"用户规则", "DOMAIN-SUFFIX,mine.example,DIRECT"},
		ruleLayer{"直连白名单", "DOMAIN-SUFFIX,corp.example,DIRECT"},
		ruleLayer{"其他锁定应用", `PROCESS-NAME-REGEX,(?i)^Cursor(\.exe)?$,` + exitGuardGroupName},
		ruleLayer{"订阅原有规则", "DOMAIN-SUFFIX,sub-only.example," + exitGuardGroupName},
		ruleLayer{"兜底", "MATCH," + exitGuardGroupName},
	)
	rules := build("global")
	assertRuleLayers(t, "全局", rules, global)
	for _, r := range rules {
		if strings.HasSuffix(r, ","+fastTrackGroupName) || strings.Contains(r, "foo.example.com") {
			t.Fatalf("全局模式不应生成极速应用和固定出口名单规则：%q", r)
		}
	}
}
