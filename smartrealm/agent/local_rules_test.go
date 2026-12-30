package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestLocalRuleValidation(t *testing.T) {
	ok := func(kind, value, target string) LocalRule { return LocalRule{Kind: kind, Value: value, Target: target} }
	for _, c := range []struct {
		r    LocalRule
		want string // 规整后的内容；"!" 开头表示应报错并包含这段文字
	}{
		{ok("domain", "https://*.Example.com/path", "direct"), "example.com"},
		{ok("domain", "没有点", "direct"), "!有效的域名"},
		{ok("domain", "claude.ai", "direct"), "!Anthropic"},
		{ok("domain", "claude.ai", "guard"), "claude.ai"},
		{ok("domain", "eu.i.posthog.com", "fast"), "!风控与埋点"},
		{ok("domain", "google.com", "direct"), "google.com"}, // 上级域名可以写，下面的核心域名由更高层锁住
		{ok("keyword", "a,DIRECT", "direct"), "!关键词"},
		{ok("ip", "8.8.8.8", "direct"), "8.8.8.8/32"},
		{ok("ip", "8.8.8.8/24", "direct"), "8.8.8.0/24"},
		{ok("ip", "2001:db8::1", "direct"), "!IPv6"},
		{ok("ip", "192.168.1.0/24", "fast"), "!局域网"},
		{ok("ip", "100.64.0.6", "direct"), "!局域网"},
		{ok("app", "a,b", "direct"), "!应用名"},
		{ok("app", "Claude", "direct"), "!应用锁定"},
		{ok("app", "Steam", "direct"), "Steam"},
		{ok("geo", "cn", "direct"), "!匹配方式"},
		{ok("ip", "8.8.8.8", "HK"), "!去向"},
	} {
		got, err := validateLocalRules([]LocalRule{c.r}, nil)
		if msg, bad := strings.CutPrefix(c.want, "!"); bad {
			if err == nil || !strings.Contains(err.Error(), msg) || !strings.Contains(err.Error(), "第 1 条") {
				t.Errorf("%+v 应提示 %q，得到 %v", c.r, msg, err)
			}
		} else if err != nil || got[0].Value != c.want {
			t.Errorf("%+v 得到 %v %v", c.r, got, err)
		}
	}
	if _, err := validateLocalRules([]LocalRule{ok("domain", "a.com", "fast"), ok("domain", "A.com", "direct")}, nil); err == nil || !strings.Contains(err.Error(), "第 1 条重复") {
		t.Errorf("重复规则应报错: %v", err)
	}
	if _, err := validateLocalRules([]LocalRule{ok("domain", "claude.ai", "direct")}, []string{"anthropic"}); err != nil {
		t.Errorf("关闭名单后应允许: %v", err)
	}
}

// 关闭名单后，生成的规则、网络锁和白名单要一致，重启后也不能丢。
func TestDisabledBuiltinGroupIsConsistent(t *testing.T) {
	f := newLockFixture(t, AgentConfig{AppRules: codexRules})
	ctx := context.Background()
	rules := []LocalRule{{Kind: "domain", Value: "claude.ai", Target: "direct"}, {Kind: "keyword", Value: "video", Target: "fast", Disabled: true}}
	if err := f.mgr.SetLocalRules(ctx, rules, nil); err == nil {
		t.Fatal("名单没关闭时应拒绝")
	}
	if err := f.mgr.SetLocalRules(ctx, rules, []string{"anthropic", "不存在"}); err != nil {
		t.Fatal(err)
	}
	cur := f.mgr.GetRoutingSplitConfig()
	cur.DirectDomains = []string{"anthropic.com"}
	if err := f.mgr.SetRoutingSplitConfig(ctx, cur); err != nil {
		t.Fatal(err)
	}
	saved, err := loadConfig(f.mgr.cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	got := newCoreManager(f.mgr.cfgPath, saved).GetRoutingSplitConfig()
	if len(got.LocalRules) != 2 || !got.LocalRules[1].Disabled || len(got.DisabledGroups) != 1 || len(got.DirectDomains) != 1 {
		t.Fatalf("重启后设置丢了: %+v", got)
	}
	lines := strings.Join(buildSmartSplitRuleLines(got), "\n")
	assertHas(t, lines, "DOMAIN-SUFFIX,claude.ai,DIRECT", "DOMAIN-SUFFIX,anthropic.com,DIRECT", "DOMAIN-SUFFIX,openai.com,"+exitGuardGroupName)
	for _, bad := range []string{"claude.ai," + exitGuardGroupName, "claude.com," + exitGuardGroupName, "DOMAIN-KEYWORD,video"} {
		if strings.Contains(lines, bad) {
			t.Errorf("不应生成 %q", bad)
		}
	}
	f.mgr.mu.Lock()
	p := f.mgr.lockPolicyLocked()
	f.mgr.mu.Unlock()
	if !p.whitelisted("api.anthropic.com") || p.whitelisted("openai.com") {
		t.Error("网络锁对名单的判断和规则不一致")
	}
	if !p.exemptsDescendant(testConn("1", "DIRECT", "DomainSuffix", "claude.ai", "claude.ai", "ssh", "/usr/bin/ssh"), "direct") {
		t.Error("按用户规则直连的连接不应被网络锁切断")
	}
	if err := f.mgr.SetLocalRules(ctx, []LocalRule{}, []string{}); err == nil || !strings.Contains(err.Error(), "anthropic.com") {
		t.Errorf("白名单里还有核心域名时，重新打开名单应说明原因: %v", err)
	}
}

// 内核拒绝新配置时，正在用的配置和已保存的规则都不能变。
func TestLocalRulesRejectedByCoreLeavesConfigAlone(t *testing.T) {
	cm, _ := newLocalExitManager(t, localExitSample)
	raw, _ := os.ReadFile(cm.customRawYAMLPath("custom-1"))
	before, err := cm.writeActiveProfileConfig(string(raw), true)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusBadRequest) }))
	defer srv.Close()
	cm.ctrlURL, cm.running = srv.URL, true
	if err := cm.SetLocalRules(context.Background(), []LocalRule{{Kind: "domain", Value: "a.example", Target: "direct"}}, nil); err == nil {
		t.Fatal("应报错")
	}
	after, _ := os.ReadFile(cm.configYAMLPath())
	if string(after) != before || len(cm.GetRoutingSplitConfig().LocalRules) != 0 {
		t.Fatal("失败后配置或规则被改动")
	}
}

// 外部订阅没选家宽出口也能写规则；“日常线路”用订阅的兜底去向，“固定家宽”拦截。
func TestLocalRulesWithoutHomeExit(t *testing.T) {
	out, err := buildCustomMihomoYAML(localExitSample, nil, managedControllerAddr, "s", 1, false, false, false, RoutingSplitConfig{LocalRules: []LocalRule{
		{Kind: "domain", Value: "a.example", Target: "direct"}, {Kind: "domain", Value: "b.example", Target: "fast"},
		{Kind: "ip", Value: "9.9.9.0/24", Target: "guard"}, {Kind: "app", Value: "/Applications/It's.app", Target: "reject"},
	}}, false)
	if err != nil {
		t.Fatal(err)
	}
	got := rulesOf(t, out)
	want := []string{"DOMAIN-SUFFIX,a.example,DIRECT", "DOMAIN-SUFFIX,b.example,Proxy", "IP-CIDR,9.9.9.0/24,REJECT,no-resolve", `PROCESS-PATH-REGEX,(?i)^/Applications/It's\.app/.*,REJECT`, "DOMAIN-SUFFIX,openai.com,AI"}
	// 最前面是客户端自己的两条直连规则和局域网直连。
	if n := 2 + len(managedLanDirectCIDRs); strings.Join(got[n:n+len(want)], "\n") != strings.Join(want, "\n") {
		t.Fatalf("规则不对:\n%s", strings.Join(got, "\n"))
	}
	if !strings.Contains(out, "\nmode: rule\n") {
		t.Fatal("必须是 rule 模式，否则规则全部不生效")
	}
}

// 真实内核：四种匹配方式都按写的去向走，保存后立即生效，并且网络锁能认出内核报告的命中规则。
func TestLocalRulesWithRealMihomo(t *testing.T) {
	bin := realMihomo(t)
	// 日常节点：接受连接后不回数据，让连接留在内核的列表里。
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				if _, err := http.ReadRequest(bufio.NewReader(c)); err == nil {
					_, _ = c.Write([]byte("HTTP/1.1 200 OK\r\n\r\n"))
					time.Sleep(4 * time.Second)
				}
			}()
		}
	}()
	home := startFakeExitNode(t, "203.0.113.9")
	cm, _ := newLocalExitManager(t, fmt.Sprintf(`proxies:
  - {name: HOME, type: http, server: 127.0.0.1, port: %d}
  - {name: DAILY, type: http, server: 127.0.0.1, port: %d}
proxy-groups:
  - {name: Proxy, type: select, proxies: [DAILY]}
rules:
  - MATCH,HOME
`, home.port, ln.Addr().(*net.TCPAddr).Port))
	ctx := context.Background()
	ctrl := freePort(t)
	cm.proxyPort = freePort(t)
	cm.ctrlURL = fmt.Sprintf("http://127.0.0.1:%d", ctrl)
	raw, _ := os.ReadFile(cm.customRawYAMLPath("custom-1"))
	merged, err := cm.writeActiveProfileConfig(string(raw), true)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	p := filepath.Join(dir, "config.yaml")
	if err := os.WriteFile(p, []byte(strings.Replace(merged, managedControllerAddr, fmt.Sprintf("127.0.0.1:%d", ctrl), 1)), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(bin, "-d", dir, "-f", p)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	for end := time.Now().Add(10 * time.Second); !clashControllerAlive(ctx, cm.ctrlURL, cm.secret); time.Sleep(50 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("内核没有启动")
		}
	}
	cm.mu.Lock()
	cm.running = true
	cm.mu.Unlock()
	curl := func(host string) *exec.Cmd {
		return exec.Command("curl", "-s", "-m", "2", "-x", fmt.Sprintf("http://127.0.0.1:%d", cm.proxyPort), "--noproxy", "", "http://"+host+"/")
	}
	get := func(host string) string { out, _ := curl(host).Output(); return string(out) }
	set := func(rules ...LocalRule) {
		t.Helper()
		if err := cm.SetLocalRules(ctx, rules, nil); err != nil {
			t.Fatal(err)
		}
	}

	if get("a.example") != "203.0.113.9" {
		t.Fatal("没有规则时应按订阅走")
	}
	set(LocalRule{Kind: "domain", Value: "a.example", Target: "reject"}, LocalRule{Kind: "domain", Value: "g.example", Target: "guard"})
	if get("www.a.example") != "" || get("g.example") != "" || get("b.example") != "203.0.113.9" {
		t.Fatal("没选家宽出口时：拦截和固定家宽都应断开，其他不受影响")
	}

	// 选了家宽出口后，用智能分流让日常线路指向另一个节点，逐一核对内核报告的命中规则。
	if err := os.WriteFile(cm.customRawYAMLPath("custom-1"), []byte(strings.Replace(string(raw), "MATCH,HOME", "MATCH,Proxy", 1)), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := cm.SetLocalExit(ctx, LocalExitConfig{Enabled: true, Node: "HOME", ExpectedIP: "203.0.113.9"}); err != nil {
		t.Fatal(err)
	}
	if err := cm.SetRoutingSplitConfig(ctx, RoutingSplitConfig{Mode: "smart"}); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		r    LocalRule
		host string
	}{
		{LocalRule{Kind: "domain", Value: "d.example", Target: "fast"}, "x.d.example"},
		{LocalRule{Kind: "keyword", Value: "vid-eo", Target: "fast"}, "my-vid-eo.example"},
		{LocalRule{Kind: "ip", Value: "9.9.9.0/24", Target: "fast"}, "9.9.9.9"},
		{LocalRule{Kind: "app", Value: "curl", Target: "fast"}, "any.example"},
	} {
		set(LocalRule{Kind: "domain", Value: "g.example", Target: "guard"}, c.r)
		if get("g.example") != "203.0.113.9" || get("openai.com") != "203.0.113.9" {
			t.Errorf("%s：排在前面的家宽规则和内置名单应先命中", c.r.Kind)
		}
		bg := curl(c.host)
		_ = bg.Start()
		hit := false
		var last []mihomoConnItem
		for end := time.Now().Add(1500 * time.Millisecond); !hit && time.Now().Before(end); time.Sleep(50 * time.Millisecond) {
			body, _, _ := clashRequest(ctx, cm.ctrlURL, cm.secret, http.MethodGet, "/connections", nil, time.Second)
			var list struct{ Connections []mihomoConnItem }
			_ = json.Unmarshal(body, &list)
			last = list.Connections
			for _, conn := range last {
				hit = hit || guardLockPolicy{localRules: []LocalRule{c.r}}.localRuleHit(conn)
			}
		}
		_ = bg.Wait()
		if !hit {
			t.Errorf("%s：没认出命中的规则，内核报告 %+v", c.r.Kind, last)
		}
	}
}
