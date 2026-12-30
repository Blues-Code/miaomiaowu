package main

import (
	"slices"
	"strings"
	"testing"
)

// 复现线上问题的订阅：订阅自带的直连规则排在后面，用户的「走固定出口」名单里又有组网控制端。
const meshInfraSample = `mode: rule
dns:
  enable: true
  nameserver:
    - 223.5.5.5
proxies:
  - {name: "Hop · 1", type: ss, server: 198.51.100.10, port: 443, cipher: aes-128-gcm, password: demo}
proxy-groups:
  - {name: SmartRealm, type: select, proxies: ["Hop · 1"]}
rules:
  - DOMAIN-SUFFIX,openai.com,SmartRealm
  - DOMAIN,mesh.example.test,DIRECT
  - MATCH,SmartRealm
`

func withMeshControl(t *testing.T, origin string, ips []string) {
	t.Helper()
	prevOrigin, prevIPs := cnEntryOrigin, meshControlIPsFunc
	cnEntryOrigin = origin
	meshControlIPsFunc = func() []string { return slices.Clone(ips) }
	t.Cleanup(func() { cnEntryOrigin, meshControlIPsFunc = prevOrigin, prevIPs })
}

// 第一条命中组网控制端的规则必须是直连，即使它在「走固定出口」名单里；两种分流模式、重写多次都一样。
func TestMeshControlAlwaysDirectBeforeGuardRules(t *testing.T) {
	withMeshControl(t, "https://mesh.example.test", nil)
	const direct = "DOMAIN,mesh.example.test,DIRECT"
	for _, mode := range []string{"smart", "global"} {
		split := RoutingSplitConfig{Mode: mode, CustomDomains: []string{"mesh.example.test", "foo.example.com"}}
		build := func(raw string) string {
			return buildManagedMihomoYAMLFull(raw, managedControllerAddr, "sec", managedMixedPort, false, false, true, split, false)
		}
		out := build(build(build(meshInfraSample)))
		rules := rulesOf(t, out)
		first := -1
		for i, r := range rules {
			if strings.Contains(r, "mesh.example.test") {
				first = i
				break
			}
		}
		if first < 0 || rules[first] != direct {
			t.Fatalf("%s: first rule for mesh host = %q, want %q\n%s", mode, rules[max(first, 0)], direct, strings.Join(rules, "\n"))
		}
		if n := strings.Count(out, direct); n != 1 {
			t.Fatalf("%s: direct rule appears %d times after rewrites, want 1\n%s", mode, n, out)
		}
		for _, r := range rules {
			if strings.Contains(r, "mesh.example.test") && strings.Contains(r, exitGuardGroupName) {
				t.Fatalf("%s: mesh host must never be routed to %s: %q", mode, exitGuardGroupName, r)
			}
		}
		// 名单里的其他域名照常走固定出口，不能被这次改动误伤。
		if mode == "smart" && !slices.Contains(rules, "DOMAIN-SUFFIX,foo.example.com,"+exitGuardGroupName) {
			t.Fatalf("other custom domains must still be guarded:\n%s", strings.Join(rules, "\n"))
		}
		// 直连规则要排在所有应用锁定规则之前（应用锁定会把整个进程的流量拉进固定出口）。
		for i, r := range rules[:first] {
			if strings.Contains(r, "PROCESS-") {
				t.Fatalf("%s: process rule %d %q precedes mesh direct rule", mode, i, r)
			}
		}
	}
}

func TestMeshControlExcludedFromTUNRoutes(t *testing.T) {
	withMeshControl(t, "https://mesh.example.test", []string{"203.0.113.7"})
	out := buildManagedMihomoYAMLFull(meshInfraSample, managedControllerAddr, "sec", managedMixedPort, true, false, true, RoutingSplitConfig{Mode: "smart"}, false)
	if !strings.Contains(out, "203.0.113.7/32") {
		t.Fatalf("mesh control IP missing from TUN excludes:\n%s", out)
	}
	again := buildManagedMihomoYAMLFull(out, managedControllerAddr, "sec", managedMixedPort, true, false, true, RoutingSplitConfig{Mode: "smart"}, false)
	if strings.Count(again, "203.0.113.7/32") != 1 {
		t.Fatalf("mesh control exclude duplicated after rewrite:\n%s", again)
	}
}

func TestMeshInfraHostNotAutoLearned(t *testing.T) {
	withMeshControl(t, "https://mesh.example.test:443", nil)
	for _, h := range []string{"mesh.example.test", "MESH.example.test.", "derp.mesh.example.test"} {
		if got := normalizeAutoHealDomain(h); got != "" {
			t.Fatalf("normalizeAutoHealDomain(%q) = %q, want empty", h, got)
		}
	}
	if normalizeAutoHealDomain("api.example.test") == "" || isMeshInfraHost("notmesh.example.test") {
		t.Fatal("unrelated hosts must not be treated as mesh infra")
	}
	if isDomainProtectedBySmartSplit("mesh.example.test", []string{"mesh.example.test", "example.test"}) {
		t.Fatal("mesh host is always direct, checkup must not report it as guarded")
	}
	cnEntryOrigin = ""
	if isMeshInfraHost("mesh.example.test") {
		t.Fatal("no mesh host configured means nothing is mesh infra")
	}
}

func TestMergeMeshIPs(t *testing.T) {
	cases := []struct {
		name          string
		cached, fresh []string
		want          []string
	}{
		{"lookup failed keeps cache", []string{"203.0.113.7"}, nil, []string{"203.0.113.7"}},
		{"round robin overlap unions", []string{"203.0.113.7", "203.0.113.8"}, []string{"203.0.113.9", "203.0.113.7"}, []string{"203.0.113.7", "203.0.113.8", "203.0.113.9"}},
		{"moved address replaces", []string{"203.0.113.7"}, []string{"198.51.100.1"}, []string{"198.51.100.1"}},
		{"first lookup", nil, []string{"203.0.113.8", "203.0.113.7"}, []string{"203.0.113.7", "203.0.113.8"}},
	}
	for _, c := range cases {
		if got := mergeMeshIPs(c.cached, c.fresh); !slices.Equal(got, c.want) {
			t.Errorf("%s: got %v, want %v", c.name, got, c.want)
		}
	}
}

func TestFilterRoutablePublicIPv4(t *testing.T) {
	got := filterRoutablePublicIPv4([]string{"124.222.22.63", "198.18.0.5", "10.1.2.3", "100.64.0.6", "127.0.0.1", "2001:db8::1", "169.254.1.1", "bogus"})
	if !slices.Equal(got, []string{"124.222.22.63"}) {
		t.Fatalf("got %v", got)
	}
}

// 订阅或旧版本里不带标记、写法各异的同名直连规则，重写时都要去掉，只留最前面带标记的那条。
func TestPlainMeshInfraRuleVariantsStripped(t *testing.T) {
	withMeshControl(t, "https://mesh.example.test", nil)
	raw := strings.Replace(meshInfraSample, "  - DOMAIN,mesh.example.test,DIRECT\n",
		"  - DOMAIN,mesh.example.test,DIRECT\n  - 'DOMAIN,Mesh.Example.Test,DIRECT'\n  - DOMAIN, mesh.example.test, DIRECT\n", 1)
	out := buildManagedMihomoYAMLFull(raw, managedControllerAddr, "sec", managedMixedPort, false, false, true, RoutingSplitConfig{Mode: "smart"}, false)
	n := 0
	for _, r := range rulesOf(t, out) {
		if strings.Contains(strings.ToLower(r), "mesh.example.test") {
			n++
		}
	}
	if n != 1 {
		t.Fatalf("want exactly one mesh rule, got %d:\n%s", n, out)
	}
}

func TestMergeMeshIPsCapKeepsFresh(t *testing.T) {
	cached := []string{"1.0.0.1", "1.0.0.2", "1.0.0.3", "1.0.0.4", "1.0.0.5", "1.0.0.6", "1.0.0.7", "9.9.9.9"}
	got := mergeMeshIPs(cached, []string{"9.9.9.9", "8.8.8.8"})
	if len(got) != meshIPCacheMax || !slices.Contains(got, "8.8.8.8") || !slices.Contains(got, "9.9.9.9") {
		t.Fatalf("fresh addresses must survive the cap: %v", got)
	}
}

func TestConfigHasRouteExclude(t *testing.T) {
	list := "  route-exclude-address:\n    - 11.2.3.4/32\n"
	if configHasRouteExclude(list, "1.2.3.4/32") {
		t.Fatal("11.2.3.4/32 must not count as 1.2.3.4/32")
	}
	if !configHasRouteExclude(list, "11.2.3.4/32") || !configHasRouteExclude("  # launcher excludes: 10.0.0.0/8,1.2.3.4/32\n", "1.2.3.4/32") {
		t.Fatal("existing excludes must be found in both list and launcher comment form")
	}
}
