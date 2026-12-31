package main

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

// 真实内核：自建订阅第一次连通后记下出口，出口一变就断开，确认新出口后恢复；服务端下发的优先。
func TestSelfHostedExitKillSwitchWithRealMihomo(t *testing.T) {
	bin := realMihomo(t)
	saved := managedExitIPProbeEndpoints
	t.Cleanup(func() { managedExitIPProbeEndpoints = saved })
	managedExitIPProbeEndpoints = append(saved[:0:0], saved[0])
	managedExitIPProbeEndpoints[0].url = "http://" + saved[0].host + "/"
	useOrigins(t, "", "", "")

	home := startFakeExitNode(t, "203.0.113.9")
	tmp := useTempDataDir(t)
	cfgPath := filepath.Join(tmp, "config.json")
	cfg, err := newLocalConfig() // 只为拿到完整可存盘的身份
	if err != nil {
		t.Fatal(err)
	}
	cfg.LocalOnly, cfg.SelfHosted, cfg.FID, cfg.Server = false, true, "1", "https://sub.example.com"
	cm := newCoreManager(cfgPath, cfg)
	ctrl := freePort(t)
	cm.proxyPort = freePort(t)
	cm.ctrlURL = fmt.Sprintf("http://127.0.0.1:%d", ctrl)
	raw := fmt.Sprintf("proxies:\n  - {name: HOME, type: http, server: 127.0.0.1, port: %d}\nproxy-groups:\n  - {name: SmartRealm, type: select, proxies: [HOME]}\nrules:\n  - MATCH,SmartRealm\n", home.port)
	dir := t.TempDir()
	p := filepath.Join(dir, "config.yaml")
	yml := buildManagedMihomoYAMLFull(raw, fmt.Sprintf("127.0.0.1:%d", ctrl), cm.secret, cm.proxyPort, false, false, false, RoutingSplitConfig{Mode: "global"}, false)
	if err := os.WriteFile(p, []byte(yml), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(bin, "-d", dir, "-f", p)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	ctx := context.Background()
	for end := time.Now().Add(10 * time.Second); !clashControllerAlive(ctx, cm.ctrlURL, cm.secret); time.Sleep(50 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("内核没有启动")
		}
	}
	waitProxyListening(t, cm.proxyPort)
	cm.mu.Lock()
	cm.running, cm.lastStartAt = true, time.Now().Add(-time.Minute)
	cm.mu.Unlock()

	check := func(step string, wantBlocked bool, wantExit string) {
		t.Helper()
		cm.TriggerExitGuardProbe(ctx) // 与后台触发的检测互斥，返回时状态已经稳定
		cm.mu.Lock()
		blocked, exp, why := cm.exitGuardBlocked, cm.cfg.effectiveExpectedExit(), cm.exitGuardReason
		cm.mu.Unlock()
		if blocked != wantBlocked || exp != wantExit {
			t.Fatalf("%s：断开=%v 固定出口=%q，应为 %v %q（%s）", step, blocked, exp, wantBlocked, wantExit, why)
		}
		out, _ := exec.Command("curl", "-s", "-m", "3", "-x", fmt.Sprintf("http://127.0.0.1:%d", cm.proxyPort), "--noproxy", "", "http://site.example/").Output()
		if (string(out) == "") != wantBlocked {
			t.Fatalf("%s：访问网站得到 %q，断开应为 %v", step, out, wantBlocked)
		}
	}

	home.down.Store(true)
	if _, blocked := cm.TriggerExitGuardProbe(ctx); blocked || cm.cfg.effectiveExpectedExit() != "" {
		t.Fatal("还没有基准时断线，不应断开也不应记下")
	}
	home.down.Store(false)
	// 上一步断线时发出的请求可能还在途中，恢复后的第一次探测偶尔会撞上它（得到 502）。
	// 生产里探测每隔几秒重试一次，没有基准时失败不熔断；这里同样给几次机会，直到记下基准。
	for i := 0; i < 5; i++ {
		cm.mu.Lock()
		learned := cm.cfg.effectiveExpectedExit() != ""
		cm.mu.Unlock()
		if learned {
			break
		}
		cm.TriggerExitGuardProbe(ctx)
		time.Sleep(300 * time.Millisecond)
	}
	check("首次连通后记下", false, "203.0.113.9")
	if disk, err := loadConfig(cfgPath); err != nil || disk.SelfExitIP != "203.0.113.9" {
		t.Fatalf("没有存盘：%v %+v", err, disk)
	}

	home.ip.Store("198.51.100.20")
	check("出口变了", true, "203.0.113.9")
	home.down.Store(true)
	if err := cm.SetSelfExitIP(ctx, ""); err == nil {
		t.Fatal("测不到出口时应报错")
	}
	check("测不到时保持原样", true, "203.0.113.9")
	home.down.Store(false)
	if err := cm.SetSelfExitIP(ctx, ""); err != nil {
		t.Fatal(err)
	}
	check("改用当前出口后恢复", false, "198.51.100.20")
	if err := cm.SetSelfExitIP(ctx, "192.0.2.5"); err != nil {
		t.Fatal(err)
	}
	check("手填的对不上", true, "192.0.2.5")

	cm.SetServerExitIP(ctx, "198.51.100.20")
	check("服务端指定的优先", false, "198.51.100.20")
	if err := cm.SetSelfExitIP(ctx, "192.0.2.6"); err == nil {
		t.Fatal("服务端指定后本机不能改")
	}
	cm.SetServerExitIP(ctx, "填错了")
	check("服务端填错时保留原来的", false, "198.51.100.20")
	cm.SetServerExitIP(ctx, "")
	check("服务端不再指定", true, "192.0.2.5")
}

// 官方订阅、外部订阅和本地模式都不能走自建的自动记录，否则会把错误的出口当成基准。
func TestSelfExitOnlyForSelfHosted(t *testing.T) {
	useOrigins(t, "", "", "203.0.113.1")
	for name, tc := range map[string]struct {
		cfg  AgentConfig
		want string
	}{
		"官方":       {AgentConfig{SelfExitIP: "198.51.100.1", ServerExitIP: "198.51.100.2"}, "203.0.113.1"},
		"自建":       {AgentConfig{SelfHosted: true, SelfExitIP: "198.51.100.1"}, "198.51.100.1"},
		"自建下的外部订阅": {AgentConfig{SelfHosted: true, SelfExitIP: "198.51.100.1", ActiveProfileID: "c", CustomProfiles: []SubscriptionProfile{{ID: "c", Kind: "custom"}}}, ""},
	} {
		if got := tc.cfg.effectiveExpectedExit(); got != tc.want {
			t.Errorf("%s：固定出口 %q，应为 %q", name, got, tc.want)
		}
	}
	useTempDataDir(t)
	cm := newCoreManager(filepath.Join(t.TempDir(), "config.json"), &AgentConfig{})
	cm.SetServerExitIP(context.Background(), "198.51.100.2")
	if cm.cfg.ServerExitIP != "" || cm.SetSelfExitIP(context.Background(), "198.51.100.2") == nil {
		t.Error("官方设备不应接受自建的固定出口")
	}
	for _, bad := range []string{"", "x", "10.0.0.1", "127.0.0.1", "::1", "0.0.0.0"} {
		if ip, err := parseExitIPv4(bad); err == nil {
			t.Errorf("%q 不应被接受，得到 %q", bad, ip)
		}
	}
}
