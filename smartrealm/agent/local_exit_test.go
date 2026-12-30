package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

// 没选节点时，外部订阅生成的配置必须与改动前逐字一致（老用户不受影响）。
func TestCustomYAMLUnchangedWithoutLocalExit(t *testing.T) {
	want, err := buildUnmanagedCustomMihomoYAML(sampleThirdPartyYAML, managedControllerAddr, "sec", managedMixedPort, false, true)
	if err != nil {
		t.Fatal(err)
	}
	got, err := buildCustomMihomoYAML(sampleThirdPartyYAML, "", managedControllerAddr, "sec", managedMixedPort, false, true, false, RoutingSplitConfig{Mode: "smart"}, false)
	if err != nil {
		t.Fatal(err)
	}
	if got != want {
		t.Fatalf("未选家宽节点时配置发生了变化")
	}
	if strings.Contains(got, "SR-EXIT-GUARD") {
		t.Fatal("未选节点不应注入熔断组")
	}
}

// 选了节点后，得到与灵域订阅同样的熔断组和分流规则，且订阅自带规则保留。
func TestCustomYAMLWithLocalExitInjectsProtection(t *testing.T) {
	split := RoutingSplitConfig{
		Mode:          "global",
		CustomDomains: []string{"example.com"},
		DirectDomains: []string{"intranet.test"},
		AppRules:      []AppRouteRule{{ID: "a", Name: "Cursor", Match: "Cursor", MatchBy: "name", Policy: "guard"}},
	}
	out, err := buildCustomMihomoYAML(sampleThirdPartyYAML, "Airport-JP-02", managedControllerAddr, "sec", managedMixedPort, false, false, false, split, false)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		`name: SmartRealm, type: select, proxies: ["Airport-JP-02"]`,
		"name: " + exitGuardGroupName,
		"name: " + exitProbeGroupName,
		"MATCH," + exitGuardGroupName,
		"DOMAIN-SUFFIX,example.org,Proxy", // 订阅自带规则不丢
		"DOMAIN-SUFFIX,intranet.test,DIRECT",
		splitRuleMarker,
	} {
		if !strings.Contains(out, want) {
			t.Errorf("缺少 %q\n%s", want, out)
		}
	}
	// 订阅里的端口、控制器、密钥仍由客户端统一接管。
	if strings.Contains(out, "old-secret") || strings.Contains(out, "9090") {
		t.Error("订阅自带的控制器设置不应保留")
	}
	// 熔断时 REJECT 必须排在组的最前面。
	blocked, _ := buildCustomMihomoYAML(sampleThirdPartyYAML, "Airport-JP-02", managedControllerAddr, "sec", managedMixedPort, false, false, false, split, true)
	if !strings.Contains(blocked, "name: "+exitGuardGroupName+", type: select, proxies: [REJECT") {
		t.Error("熔断状态下 REJECT 应在最前")
	}
}

func TestCustomYAMLWithLocalExitRejectsMissingNode(t *testing.T) {
	if _, err := buildCustomMihomoYAML(sampleThirdPartyYAML, "不存在", managedControllerAddr, "sec", managedMixedPort, false, false, false, RoutingSplitConfig{}, false); err == nil {
		t.Fatal("节点不存在时应报错")
	}
}

func TestInjectLocalExitGroupWithoutProxyGroups(t *testing.T) {
	out := injectLocalExitGroup("proxies:\n  - {name: a, type: ss}\nrules:\n  - MATCH,a\n", `a"b`)
	if !strings.Contains(out, "proxy-groups:\n  - {name: SmartRealm, type: select, proxies: [\"a\\\"b\"]}") {
		t.Fatalf("补段不对: %s", out)
	}
}

func TestListProxyNamesAndValidate(t *testing.T) {
	names := listProxyNames(sampleThirdPartyYAML)
	if len(names) != 2 || names[0] != "Airport-HK-01" {
		t.Fatalf("节点列表不对: %v", names)
	}
	for _, c := range []struct {
		in   *LocalExitConfig
		bad  bool
		want string
	}{
		{nil, false, ""},
		{&LocalExitConfig{Enabled: false, Node: "x"}, false, ""},
		{&LocalExitConfig{Enabled: true}, true, ""},
		{&LocalExitConfig{Enabled: true, Node: "nope"}, true, ""},
		{&LocalExitConfig{Enabled: true, Node: "Airport-HK-01", ExpectedIP: "2001:db8::1"}, true, ""},
		{&LocalExitConfig{Enabled: true, Node: "Airport-HK-01", ExpectedIP: "bad"}, true, ""},
		{&LocalExitConfig{Enabled: true, Node: "Airport-HK-01", ExpectedIP: " 203.0.113.9 "}, false, "203.0.113.9"},
		{&LocalExitConfig{Enabled: true, Node: "Airport-HK-01"}, false, ""},
	} {
		got, err := validateLocalExit(c.in, names)
		if (err != nil) != c.bad {
			t.Errorf("%+v: err=%v", c.in, err)
		}
		if err == nil && got != nil && got.ExpectedIP != c.want {
			t.Errorf("%+v: ip=%q", c.in, got.ExpectedIP)
		}
	}
}

func TestLocalExitActiveAndExpected(t *testing.T) {
	cfg := &AgentConfig{ActiveProfileID: "custom-1", CustomProfiles: []SubscriptionProfile{{ID: "custom-1", Kind: "custom"}},
		LocalExit: &LocalExitConfig{Enabled: true, Node: "n", ExpectedIP: "203.0.113.9"}}
	if !cfg.LocalExitActive() || cfg.effectiveExpectedExit() != "203.0.113.9" {
		t.Fatal("外部订阅启用后应生效")
	}
	cfg.LocalExit.Enabled = false
	if cfg.LocalExitActive() || cfg.effectiveExpectedExit() != "" {
		t.Fatal("关闭后不应生效")
	}
	official := &AgentConfig{LocalExit: &LocalExitConfig{Enabled: true, Node: "n", ExpectedIP: "203.0.113.9"}}
	if official.LocalExitActive() {
		t.Fatal("官方订阅不看本机家宽出口")
	}
}

// 设置 SR_TEST_MIHOMO 后，用真实内核校验注入后的配置能被接受。
func TestLocalExitConfigAcceptedByRealMihomo(t *testing.T) {
	bin := os.Getenv("SR_TEST_MIHOMO")
	if bin == "" {
		t.Skip("SR_TEST_MIHOMO not set")
	}
	for name, split := range map[string]RoutingSplitConfig{
		"global": {Mode: "global", CustomDomains: []string{"example.com"}, AppRules: []AppRouteRule{{ID: "a", Name: "Cursor", Match: "Cursor", MatchBy: "name", Policy: "guard"}}},
	} {
		out, err := buildCustomMihomoYAML(sampleThirdPartyYAML, "Airport-JP-02", managedControllerAddr, "sec", managedMixedPort, false, true, true, split, false)
		if err != nil {
			t.Fatal(err)
		}
		dir := t.TempDir()
		p := filepath.Join(dir, "config.yaml")
		if err := os.WriteFile(p, []byte(out), 0o600); err != nil {
			t.Fatal(err)
		}
		if o, err := exec.Command(bin, "-t", "-d", dir, "-f", p).CombinedOutput(); err != nil {
			t.Fatalf("%s: 内核不接受: %v\n%s", name, err, o)
		}
	}
}

// 端到端：外部订阅选节点后，分流可保存、配置落盘含熔断组、不产生任何云端请求；关闭后配置回到原样。
func TestSetLocalExitEnablesProtectionOffline(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()
	cfg := &AgentConfig{Server: srv.URL, DeviceID: "dev-12345678", FID: "sub-1", ManagedEnabled: true,
		PrivateKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=="}
	cm := newCoreManager(filepath.Join(tmp, "config.json"), cfg)
	prof, err := cm.ImportCustomProfile(context.Background(), "别人的机场", "", sampleThirdPartyYAML, false)
	if err != nil {
		t.Fatal(err)
	}
	cm.mu.Lock()
	cm.cfg.ActiveProfileID = prof.ID
	cm.mu.Unlock()

	// 没选节点：保存分流被拒，界面拿到原因。
	if err := cm.SetRoutingSplitConfig(context.Background(), RoutingSplitConfig{Mode: "global"}); err == nil {
		t.Fatal("没选家宽节点时分流应被拒绝")
	}
	if snap := cm.ProfilesSnapshot(); snap.ProtectionAllowed || snap.ProtectionBlockWhy == "" || len(snap.LocalExitNodes) != 2 {
		t.Fatalf("快照不对: %+v", snap)
	}
	// 选了不存在的节点：报错，设置不变。
	if err := cm.SetLocalExit(context.Background(), LocalExitConfig{Enabled: true, Node: "不存在"}); err == nil {
		t.Fatal("不存在的节点应报错")
	}
	if cm.cfg.LocalExit != nil {
		t.Fatal("失败后不应留下设置")
	}

	if err := cm.SetLocalExit(context.Background(), LocalExitConfig{Enabled: true, Node: "Airport-JP-02", ExpectedIP: "203.0.113.9"}); err != nil {
		t.Fatal(err)
	}
	on, _ := os.ReadFile(cm.configYAMLPath())
	if !strings.Contains(string(on), "name: "+exitGuardGroupName) {
		t.Fatal("配置里应有熔断组")
	}
	if err := cm.SetRoutingSplitConfig(context.Background(), RoutingSplitConfig{Mode: "global", DirectDomains: []string{"intranet.test"}}); err != nil {
		t.Fatalf("选了节点后应能保存分流: %v", err)
	}
	if got, _ := os.ReadFile(cm.configYAMLPath()); !strings.Contains(string(got), "DOMAIN-SUFFIX,intranet.test,DIRECT") {
		t.Fatal("直连名单没有生效")
	}
	if snap := cm.ProfilesSnapshot(); !snap.ProtectionAllowed || snap.LocalExit == nil {
		t.Fatalf("选了节点后快照应显示可用: %+v", snap)
	}
	if cm.cfg.effectiveExpectedExit() != "203.0.113.9" {
		t.Fatal("期望出口应为手填值")
	}
	// 重新保存同一个节点且不填 IP：沿用已记下的基准。
	if err := cm.SetLocalExit(context.Background(), LocalExitConfig{Enabled: true, Node: "Airport-JP-02"}); err != nil || cm.cfg.LocalExit.ExpectedIP != "203.0.113.9" {
		t.Fatalf("应沿用旧基准: %v %+v", err, cm.cfg.LocalExit)
	}
	// 不上报任何数据。
	cm.recordSecurityEvent("guard", "info", "t", "d")
	_ = cm.SyncSecurityToCloud(context.Background())
	if hits.Load() != 0 {
		t.Fatalf("本机家宽出口不应产生云端请求，实际 %d 次", hits.Load())
	}

	// 关闭：规则清掉，配置回到只有订阅自带内容（分流名单清空后与最初一致）。
	if err := cm.SetLocalExit(context.Background(), LocalExitConfig{}); err != nil {
		t.Fatal(err)
	}
	after, _ := os.ReadFile(cm.configYAMLPath())
	want, _ := buildUnmanagedCustomMihomoYAML(sampleThirdPartyYAML, managedControllerAddr, cm.secret, managedMixedPort, false, false)
	if strings.Contains(string(after), exitGuardGroupName) || string(after) != want {
		t.Fatal("关闭后配置应与最初逐字一致")
	}
}
