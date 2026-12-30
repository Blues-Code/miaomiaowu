package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func ruleIndex(t *testing.T, lines []string, want string) int {
	t.Helper()
	for i, l := range lines {
		if strings.Contains(l, want) {
			return i
		}
	}
	t.Fatalf("规则中没有 %q", want)
	return -1
}

// AC1：白名单（含子域名）直连，低于 Claude/Codex 主程序和核心域名，高于固定出口名单与其他锁定的软件。
func TestDirectDomainRuleOrder(t *testing.T) {
	split := RoutingSplitConfig{
		Mode:          "smart",
		CustomDomains: []string{"git.corp.example", "x.com"},
		DirectDomains: []string{"*.corp.example", "google.com"},
		AppRules: []AppRouteRule{
			{Name: "Chrome", Match: "/Applications/Google Chrome.app", MatchBy: "path", Policy: "guard"},
			{Name: "Codex CLI", Match: "codex", MatchBy: "name", Policy: "guard"},
			{Name: "Arc", Match: "/Applications/Arc.app", MatchBy: "path", Policy: "fast"},
		},
	}
	lines := buildSmartSplitRuleLines(split)
	order := []string{
		"PROCESS-NAME-REGEX,(?i)(claude|anthropic),SR-EXIT-GUARD",
		"PROCESS-NAME-REGEX,(?i)^codex",
		"DOMAIN-SUFFIX,claude.ai,SR-EXIT-GUARD",
		"DOMAIN-SUFFIX,corp.example,DIRECT",
		`Google Chrome\.app/.*,SR-EXIT-GUARD`,
		"DOMAIN-SUFFIX,git.corp.example,SR-EXIT-GUARD",
		`Arc\.app/.*,SR-FAST`,
	}
	for i := 1; i < len(order); i++ {
		if a, b := ruleIndex(t, lines, order[i-1]), ruleIndex(t, lines, order[i]); a >= b {
			t.Errorf("%q 应排在 %q 之前，实际 %d >= %d", order[i-1], order[i], a, b)
		}
	}
	// 填写上级域名不会把它下面的核心域名放成直连。
	if ruleIndex(t, lines, "DOMAIN-SUFFIX,gemini.google.com,SR-EXIT-GUARD") > ruleIndex(t, lines, "DOMAIN-SUFFIX,google.com,DIRECT") {
		t.Error("gemini.google.com 必须排在 google.com 直连之前")
	}

	// 全局模式同样遵守白名单，核心子域名同样不受影响。
	split.Mode = "global"
	global := buildGlobalAppRuleLines(split)
	if ruleIndex(t, global, "PROCESS-NAME-REGEX,(?i)^codex") > ruleIndex(t, global, "DOMAIN-SUFFIX,corp.example,DIRECT") {
		t.Error("全局模式下 Codex 主程序也应排在白名单之前")
	}
	if ruleIndex(t, global, "DOMAIN-SUFFIX,gemini.google.com,SR-EXIT-GUARD") > ruleIndex(t, global, "DOMAIN-SUFFIX,google.com,DIRECT") {
		t.Error("全局模式下 gemini.google.com 也必须排在 google.com 直连之前")
	}
	if strings.Contains(strings.Join(global, "\n"), "x.com,SR-EXIT-GUARD") {
		t.Error("全局模式不应输出固定出口名单")
	}
}

type lockFixture struct {
	mgr     *CoreManager
	mu      sync.Mutex
	deleted map[string]bool
}

func newLockFixture(t *testing.T, cfg AgentConfig) *lockFixture {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	f := &lockFixture{deleted: map[string]bool{}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodDelete {
			f.mu.Lock()
			f.deleted[strings.TrimPrefix(r.URL.Path, "/connections/")] = true
			f.mu.Unlock()
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(srv.Close)
	cfg.DeviceID, cfg.PrivateKey = "dev", "pk"
	if cfg.Server == "" {
		cfg.Server = "https://control.example.invalid"
	}
	cfg.SplitMode = "smart"
	cfg.SubURL = cfg.Server + "/api/clash/subscribe?t=clash" // 没有订阅时不允许修改分流设置
	path := filepath.Join(dir, "config.json")
	if err := saveConfig(path, &cfg); err != nil {
		t.Fatal(err)
	}
	f.mgr = newCoreManager(path, &cfg)
	f.mgr.ctrlURL = srv.URL
	f.mgr.fastAvailable = true
	return f
}

var codexRules = []AppRouteRule{{Name: "Codex CLI", Match: "codex", MatchBy: "name", Policy: "guard"}}

// codexSSH 对应 Codex 执行 git ls-remote 时启动的 ssh 子进程。
var codexSSH = []DescendantProcessInfo{{
	ParentAppName: "Codex CLI", ChildPID: 11, ChildName: "ssh", ChildPath: "/usr/bin/ssh", NetworkLock: true,
}}

func testConn(id, chain, rule, payload, host, process, path string) mihomoConnItem {
	c := mihomoConnItem{ID: id, Chains: []string{chain}, Rule: rule, RulePayload: payload}
	c.Metadata.Host, c.Metadata.Process, c.Metadata.ProcessPath = host, process, path
	c.Metadata.DestinationIP, c.Metadata.SourcePort, c.Metadata.Network = "203.0.113.9", "50001", "tcp"
	return c
}

func (f *lockFixture) enforce(conns ...mihomoConnItem) int {
	owners := func(context.Context, []int) map[string]int { return map[string]int{"tcp:50001": 11} }
	return f.mgr.enforceNetworkLockOnConns(context.Background(), conns, codexRules, codexSSH, owners)
}

// AC2、AC9、AC10：Codex 启动的 ssh 访问公司 GitLab。
func TestNetworkLockSparesWhitelistAndDomesticHosts(t *testing.T) {
	gitlab := testConn("git", "DIRECT", "GeoIP", "cn", "git.corp.example", "ssh", "/usr/bin/ssh")
	unknown := testConn("git", "DIRECT", "DomainSuffix", "corp.example", "git.corp.example", "ssh", "/usr/bin/ssh")
	geo := func(rule, payload, host string) mihomoConnItem {
		return testConn("git", "DIRECT", rule, payload, host, "ssh", "/usr/bin/ssh")
	}
	for _, tc := range []struct {
		name    string
		cfg     AgentConfig
		conn    mihomoConnItem
		severed bool
	}{
		{"国内 IP 规则直连不切断", AgentConfig{}, gitlab, false},
		{"国内域名规则直连不切断", AgentConfig{}, geo("GeoSite", "cn", "git.corp.example"), false},
		{"没有域名、只有国内 IP 也不切断", AgentConfig{}, geo("GeoIP", "CN", ""), false},
		{"关掉开关后恢复严格锁定", AgentConfig{DisableDomesticDirect: true}, gitlab, true},
		{"关掉开关时白名单仍有效", AgentConfig{DisableDomesticDirect: true, DirectDomains: []string{"corp.example"}}, gitlab, false},
		{"白名单优先于固定出口名单", AgentConfig{DirectDomains: []string{"corp.example"}, CustomExitDomains: []string{"git.corp.example"}}, unknown, false},
		{"不是国内规则也不在白名单仍切断", AgentConfig{}, unknown, true},
		{"其他国家的 Geo 规则不算国内", AgentConfig{}, geo("GeoIP", "jp", "git.corp.example"), true},
		{"用户锁进固定出口的国内域名仍切断", AgentConfig{CustomExitDomains: []string{"git.corp.example"}}, gitlab, true},
		{"风控域名命中国内规则也切断", AgentConfig{}, geo("GeoIP", "cn", "eu.i.posthog.com"), true},
		{"核心 AI 域名命中国内规则也切断", AgentConfig{}, geo("GeoSite", "cn", "api.openai.com"), true},
		{"Codex 主程序不受豁免", AgentConfig{DirectDomains: []string{"corp.example"}}, testConn("git", "DIRECT", "GeoIP", "cn", "git.corp.example", "codex", "/opt/bin/codex"), true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newLockFixture(t, tc.cfg)
			// 切断后会在后台写入固定出口名单。这里只验证是否切断，写入另有测试；
			// 把次数设为已用完，避免后台写文件与临时目录清理撞在一起。
			f.mgr.autoHealedCount = 24
			closed := f.enforce(tc.conn)
			if (closed == 1) != tc.severed || f.deleted["git"] != tc.severed {
				t.Fatalf("切断=%v，期望 %v", f.deleted["git"], tc.severed)
			}
			// 监控统计必须与实际处理一致，否则界面会把正常直连显示成"偏离"。
			if tc.conn.Metadata.Process != "ssh" {
				return
			}
			entry := osProcEntry{PID: 11, Comm: "/usr/bin/ssh", BaseName: "ssh"}
			if !isDedicatedDescendantBinary(entry) {
				return
			}
			f.mgr.mu.Lock()
			f.mgr.monitor.SetGuardPolicyContext(f.mgr.lockPolicyLocked())
			f.mgr.mu.Unlock()
			f.mgr.monitor.SetDescendants(codexSSH)
			f.mgr.monitor.IngestConnections([]mihomoConnItem{tc.conn}, 1700000000)
			if d := f.mgr.monitor.Snapshot().Domains; len(d) != 1 || (d[0].ClaudeIntercepted > 0) != tc.severed {
				t.Fatalf("监控记录与切断结果不一致：%+v", d)
			}
		})
	}
}

// 用户锁进固定出口的普通软件遵守白名单；这与规则顺序一致，否则连接会按规则直连、又被网络锁切断。
func TestNetworkLockWhitelistCoversOtherGuardApps(t *testing.T) {
	f := newLockFixture(t, AgentConfig{DirectDomains: []string{"corp.example"}})
	rules := []AppRouteRule{{Name: "Chrome", Match: "chrome", MatchBy: "name", Policy: "guard"}}
	in := testConn("in", "DIRECT", "DomainSuffix", "corp.example", "git.corp.example", "chrome", "")
	out := testConn("out", "SR-FAST", "Match", "", "other.example", "chrome", "")
	f.mgr.autoHealedCount = 24 // 同上：不在后台写配置
	f.mgr.enforceNetworkLockOnConns(context.Background(), []mihomoConnItem{in, out}, rules, nil, nil)
	if f.deleted["in"] || !f.deleted["out"] {
		t.Fatalf("只应切断白名单以外的连接，实际 %v", f.deleted)
	}
}

// AC2 的后半段：已加入白名单的域名，网络锁不能再写回固定出口名单。
func TestAutoHealSkipsWhitelistAndRecordsTrigger(t *testing.T) {
	f := newLockFixture(t, AgentConfig{
		CustomExitDomains: []string{"legacy.example"},
		ExemptFastDomains: []string{"registry.npmjs.org"},
		DirectDomains:     []string{"corp.example"},
	})
	added, err := f.mgr.AddAutoHealedGuardDomains(context.Background(), []autoHealNominee{
		{Host: "git.corp.example", App: "ssh"},
		{Host: "leak.example", App: "ssh（Codex CLI 启动）"},
	})
	if err != nil || len(added) != 1 || added[0] != "leak.example" {
		t.Fatalf("只应加入 leak.example，得到 %v, %v", added, err)
	}
	got := f.mgr.GetRoutingSplitConfig()
	if o := got.CustomDomainOrigins["leak.example"]; o.Source != domainOriginAuto || o.App != "ssh（Codex CLI 启动）" || o.At == 0 {
		t.Errorf("AC5：应记录自动加入及触发程序，得到 %+v", o)
	}
	if _, ok := got.CustomDomainOrigins["legacy.example"]; ok {
		t.Error("AC5：升级前的条目没有来源记录，不能补写成其他来源")
	}
	if len(got.DirectDomains) != 1 || len(got.ExemptFastDomains) != 1 {
		t.Errorf("自动加入不应改动另外两份名单：%+v", got)
	}
	label := lockMatchResult{parentApp: "Codex CLI"}.triggerLabel("ssh")
	if label != "ssh（Codex CLI 启动）" {
		t.Errorf("触发程序描述不正确：%s", label)
	}
}

// AC3：核心 AI 和风控域名加不进白名单，报错说明原因，并且原设置不变。
func TestDirectDomainsRefuseCoreDomains(t *testing.T) {
	for _, d := range []string{"claude.ai", "api.openai.com", "https://gemini.google.com/app", "eu.i.posthog.com", "stripe.com"} {
		f := newLockFixture(t, AgentConfig{DirectDomains: []string{"corp.example"}})
		cur := f.mgr.GetRoutingSplitConfig()
		cur.DirectDomains = append(cur.DirectDomains, d)
		err := f.mgr.SetRoutingSplitConfig(context.Background(), cur)
		if err == nil || !strings.Contains(err.Error(), "核心 AI 或风控") {
			t.Errorf("%s 应被拒绝并说明原因，得到 %v", d, err)
		}
		if got := f.mgr.GetRoutingSplitConfig().DirectDomains; len(got) != 1 || got[0] != "corp.example" {
			t.Errorf("拒绝后原名单不应改变，得到 %v", got)
		}
	}
}

// AC5、AC7：旧配置升级后名单不丢、走法不变；旧界面保存时不清掉它不认识的白名单。
func TestRoutingConfigUpgradeKeepsLists(t *testing.T) {
	exempt := []string{"registry.npmjs.org", "auth.docker.io", "api.github.com"}
	f := newLockFixture(t, AgentConfig{CustomExitDomains: []string{"a.example", "b.example"}, ExemptFastDomains: exempt})
	got := f.mgr.GetRoutingSplitConfig()
	if len(got.CustomDomains) != 2 || len(got.ExemptFastDomains) != 3 || len(got.DirectDomains) != 0 || len(got.CustomDomainOrigins) != 0 {
		t.Fatalf("升级后名单应原样保留，得到 %+v", got)
	}
	if !f.mgr.DomesticDirectEnabled() {
		t.Error("AC10：旧配置没有这一项，升级后应为开启")
	}
	rules := strings.Join(buildSmartSplitRuleLines(got), "\n")
	for _, d := range exempt {
		if strings.Contains(rules, d+",DIRECT") {
			t.Errorf("%s 不应变成直连", d)
		}
		if n := f.enforce(testConn("x", "SR-FAST", "Match", "", d, "ssh", "/usr/bin/ssh")); n != 0 {
			t.Errorf("%s 走极速时仍不应切断", d)
		}
	}

	ctx := context.Background()
	got.DirectDomains = []string{"corp.example"}
	got.CustomDomains = append(got.CustomDomains, "new.example")
	if err := f.mgr.SetRoutingSplitConfig(ctx, got); err != nil {
		t.Fatal(err)
	}
	// 旧界面只提交三个字段。
	if err := f.mgr.SetRoutingSplitConfig(ctx, RoutingSplitConfig{Mode: "smart", CustomDomains: []string{"a.example", "new.example"}}); err != nil {
		t.Fatal(err)
	}
	if err := f.mgr.SetDomesticDirect(false); err != nil {
		t.Fatal(err)
	}
	disk, err := loadConfig(f.mgr.cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	again := newCoreManager(f.mgr.cfgPath, disk)
	saved := again.GetRoutingSplitConfig()
	if len(saved.DirectDomains) != 1 || len(saved.ExemptFastDomains) != 3 || again.DomesticDirectEnabled() {
		t.Fatalf("重新读取后设置应保留，得到 %+v", saved)
	}
	if saved.CustomDomainOrigins["new.example"].Source != domainOriginUser {
		t.Error("手动添加的域名来源应为 user")
	}
	if _, ok := saved.CustomDomainOrigins["a.example"]; ok {
		t.Error("旧条目再次保存后仍应为来源未知")
	}
}

// AC6：上级域名已在白名单时，管理端"锁入家宽"不会生效，应明确报错而不是假装成功。
func TestRemoteGuardReportsWhitelistedParent(t *testing.T) {
	f := newLockFixture(t, AgentConfig{DirectDomains: []string{"corp.example"}})
	if err := f.mgr.ApplyRemoteDomainDisposition(context.Background(), "git.corp.example", "guard"); err == nil {
		t.Fatal("应提示先移出白名单")
	}
}

// AC11：列出名单里的国内域名，只提示不删除。
func TestDomesticGuardDomains(t *testing.T) {
	f := newLockFixture(t, AgentConfig{
		CustomExitDomains: []string{"git.corp.example", "wiki.corp.example", "x.com"},
		DirectDomains:     []string{"wiki.corp.example"},
	})
	if got := f.mgr.DomesticGuardDomains(); got == nil || len(got) != 0 {
		t.Fatalf("没有 GeoSite 文件时应返回空列表，得到 %v", got)
	}
	if err := os.MkdirAll(f.mgr.coreDir(), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(f.mgr.geoSitePath(), geoSiteFixture(), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := f.mgr.DomesticGuardDomains(); len(got) != 1 || got[0] != "git.corp.example" {
		t.Fatalf("应只列出 git.corp.example，得到 %v", got)
	}
	if n := len(f.mgr.GetRoutingSplitConfig().CustomDomains); n != 3 {
		t.Fatalf("不应自动删除，剩余 %d 个", n)
	}
	if err := f.mgr.SetDomesticDirect(false); err != nil {
		t.Fatal(err)
	}
	if got := f.mgr.DomesticGuardDomains(); len(got) != 0 {
		t.Fatalf("开关关闭时不应建议移出，得到 %v", got)
	}
}
