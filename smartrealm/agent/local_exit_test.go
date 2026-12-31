package main

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// 覆盖容易漏出去的写法：global 模式、AI 域名指到别的组、默认直连的组、组嵌套、正则里的逗号、子规则、MATCH 后的死规则。
const localExitSample = `mode: global
proxies: [{name: HK, type: ss, server: 198.51.100.10, port: 443, cipher: aes-128-gcm, password: demo}, {name: HOME, type: ss, server: 198.51.100.11, port: 443, cipher: aes-128-gcm, password: demo}, {name: straight, type: direct}]
proxy-groups:
  - {name: Proxy, type: select, proxies: [HK, HOME, DIRECT]}
  - {name: AI, type: select, proxies: [Proxy]}
  - {name: CN, type: select, proxies: [DIRECT, Proxy]}
  - {name: Ads, type: select, proxies: [REJECT, DIRECT]}
  - {name: Auto, type: url-test, url: "http://example.com", interval: 300, proxies: [HK]}
rules:
  - DOMAIN-SUFFIX,openai.com,AI
  - DOMAIN-SUFFIX,video.example,Proxy
  - DOMAIN-REGEX,^a{1,3}\.example$,Auto
  - DOMAIN-SUFFIX,cn.example,CN
  - DOMAIN-SUFFIX,ads.example,Ads
  - DOMAIN-SUFFIX,lan.example,straight
  - IP-CIDR,203.0.113.0/24,HK,no-resolve
  - SUB-RULE,(NETWORK,tcp),inner
  - MATCH,Proxy
  - DOMAIN-SUFFIX,dead.example,HK
sub-rules:
  inner:
    - DOMAIN-SUFFIX,sub.example,Proxy
    - DOMAIN-SUFFIX,subcn.example,CN
`

func buildLocalExit(t *testing.T, raw string, le LocalExitConfig, split RoutingSplitConfig, blocked bool) string {
	t.Helper()
	le.Enabled = true
	out, err := buildCustomMihomoYAML(raw, &le, managedControllerAddr, "sec", managedMixedPort, false, true, true, split, blocked)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func assertHas(t *testing.T, text string, wants ...string) {
	t.Helper()
	for _, w := range wants {
		if !strings.Contains(text, w) {
			t.Errorf("缺少 %q\n%s", w, text)
		}
	}
}

func TestCustomYAMLUnchangedWithoutLocalExit(t *testing.T) {
	want, err := buildUnmanagedCustomMihomoYAML(sampleThirdPartyYAML, managedControllerAddr, "sec", managedMixedPort, true, true)
	if err != nil {
		t.Fatal(err)
	}
	got, err := buildCustomMihomoYAML(sampleThirdPartyYAML, nil, managedControllerAddr, "sec", managedMixedPort, true, true, true, RoutingSplitConfig{Mode: "smart"}, true)
	if err != nil || got != want {
		t.Fatalf("没选家宽节点时配置发生了变化: %v", err)
	}
}

// 全局家宽：除直连和拦截外，任何规则都不能把流量带到家宽以外的节点。
func TestLocalExitGlobalModeHasNoLeak(t *testing.T) {
	split := RoutingSplitConfig{Mode: "global", CustomDomains: []string{"cn.example"}, DirectDomains: []string{"corp.example"},
		AppRules: []AppRouteRule{{Name: "Chrome", Match: "Google Chrome", MatchBy: "name", Policy: "fast"}}}
	out := buildLocalExit(t, localExitSample, LocalExitConfig{Node: "HOME"}, split, false)
	guard := "," + exitGuardGroupName
	assertHas(t, out, "mode: rule",
		"DOMAIN-SUFFIX,openai.com"+guard, "DOMAIN-SUFFIX,video.example"+guard, `DOMAIN-REGEX,^a{1,3}\.example$`+guard,
		"IP-CIDR,203.0.113.0/24"+guard+",no-resolve", "DOMAIN-SUFFIX,sub.example"+guard, "MATCH"+guard,
		"DOMAIN-SUFFIX,cn.example,DIRECT", "DOMAIN-SUFFIX,ads.example,REJECT", "DOMAIN-SUFFIX,lan.example,DIRECT", "DOMAIN-SUFFIX,subcn.example,DIRECT",
		"DOMAIN-SUFFIX,corp.example,DIRECT", "DOMAIN-SUFFIX,cn.example"+guard)
	rules := rulesOf(t, out)
	at := func(rule string) int {
		for i, r := range rules {
			if r == rule {
				return i
			}
		}
		t.Fatalf("没有规则 %q", rule)
		return -1
	}
	if at("DOMAIN-SUFFIX,cn.example"+guard) > at("DOMAIN-SUFFIX,cn.example,DIRECT") {
		t.Error("用户的固定出口名单必须排在订阅的直连规则之前")
	}
	for _, r := range rules {
		_, target, _ := splitRuleTarget(r)
		switch target {
		case "DIRECT", "REJECT", exitGuardGroupName, exitProbeGroupName, meshSocksProxyName, "inner":
		default:
			t.Errorf("规则漏到了 %q：%s", target, r)
		}
	}
	if strings.Contains(out, "dead.example") {
		t.Error("MATCH 之后的规则不该留下")
	}
}

// 智能分流：订阅规则原样保留，兜底走订阅原来的线路，锁定的应用和域名走家宽。
func TestLocalExitSmartModeKeepsDailyRoute(t *testing.T) {
	split := RoutingSplitConfig{Mode: "smart", CustomDomains: []string{"shop.example"},
		AppRules: []AppRouteRule{{Name: "Chrome", Match: "Google Chrome", MatchBy: "name", Policy: "fast"}, {Name: "Cursor", Match: "Cursor", MatchBy: "name", Policy: "guard"}}}
	out := buildLocalExit(t, localExitSample, LocalExitConfig{Node: "HOME"}, split, false)
	assertHas(t, out, "DOMAIN-SUFFIX,video.example,Proxy", "MATCH,"+fastTrackGroupName, "DOMAIN-SUFFIX,shop.example,"+exitGuardGroupName,
		`(?i)^Cursor(\.exe)?$,`+exitGuardGroupName, `(?i)^Google Chrome(\.exe)?$,`+fastTrackGroupName)
	for _, l := range strings.Split(out, "\n") {
		if strings.Contains(l, "name: "+fastTrackGroupName) && !strings.Contains(l, "Proxy") {
			t.Errorf("极速线路应指向订阅原来的兜底组: %s", l)
		}
	}
	if strings.Index(out, "DOMAIN-SUFFIX,openai.com,"+exitGuardGroupName) > strings.Index(out, "DOMAIN-SUFFIX,openai.com,AI") {
		t.Error("AI 域名应先命中家宽")
	}
}

func TestLocalExitEdgeCases(t *testing.T) {
	bare := "proxies:\n  - {name: HOME, type: ss, server: 198.51.100.11, port: 443, cipher: aes-128-gcm, password: demo}\n  - {name: VIA, type: ss, server: 198.51.100.12, port: 443, cipher: aes-128-gcm, password: demo}\n"
	for _, tail := range []string{"", "rules: []\nproxy-groups: []\n"} { // 没有规则时内核默认直连，必须补上兜底
		out := buildLocalExit(t, bare+tail, LocalExitConfig{Node: "HOME", Via: "VIA"}, RoutingSplitConfig{Mode: "global"}, true)
		assertHas(t, out, "MATCH,"+exitGuardGroupName, "dialer-proxy: VIA", "name: "+exitGuardGroupName+", type: select, proxies: [REJECT")
	}
	for name, c := range map[string]struct {
		raw string
		le  LocalExitConfig
	}{
		"节点不存在": {bare, LocalExitConfig{Node: "gone"}},
		"直连当家宽": {localExitSample, LocalExitConfig{Node: "straight"}},
		"名字冲突":  {bare + "proxy-groups:\n  - {name: SmartRealm, type: select, proxies: [HOME]}\n", LocalExitConfig{Node: "HOME"}},
		"中转不存在": {bare, LocalExitConfig{Node: "HOME", Via: "gone"}},
	} {
		if _, err := buildCustomMihomoYAML(c.raw, &c.le, "", "", 1, false, false, false, RoutingSplitConfig{}, false); err == nil {
			t.Errorf("%s 应报错", name)
		}
	}
	names := []string{"HOME", "VIA"}
	for _, c := range []LocalExitConfig{{}, {Node: "x"}, {Node: "HOME", Via: "HOME"}, {Node: "HOME", ExpectedIP: "2001:db8::1"}, {Node: "HOME", ExpectedIP: "bad"}} {
		c.Enabled = true
		if _, err := validateLocalExit(c, names); err == nil {
			t.Errorf("%+v 应报错", c)
		}
	}
}

func newLocalExitManager(t *testing.T, raw string) (*CoreManager, SubscriptionProfile) {
	t.Helper()
	tmp := useTempDataDir(t)
	cm := newCoreManager(filepath.Join(tmp, "config.json"), &AgentConfig{})
	prof := SubscriptionProfile{ID: "custom-1", Name: "别人的机场", Kind: "custom"}
	cm.cfg.CustomProfiles = []SubscriptionProfile{prof}
	cm.cfg.ActiveProfileID = prof.ID
	if err := os.MkdirAll(cm.profilesDir(), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cm.customRawYAMLPath(prof.ID), []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	return cm, prof
}

// 保存、改分流、来回切模式、关闭：全程离线，关闭后配置回到原样。
func TestSetLocalExitLifecycle(t *testing.T) {
	cm, _ := newLocalExitManager(t, localExitSample)
	ctx := context.Background()
	read := func() string { b, _ := os.ReadFile(cm.configYAMLPath()); return string(b) }
	if err := cm.SetRoutingSplitConfig(ctx, RoutingSplitConfig{Mode: "global"}); err == nil {
		t.Fatal("没选家宽节点时分流应被拒绝")
	}
	if err := cm.SetLocalExit(ctx, LocalExitConfig{Enabled: true, Node: "gone"}); err == nil || cm.cfg.activeLocalExit() != nil {
		t.Fatal("不存在的节点应报错且不留设置")
	}
	if err := cm.SetLocalExit(ctx, LocalExitConfig{Enabled: true, Node: "HOME", ExpectedIP: "203.0.113.9"}); err != nil {
		t.Fatal(err)
	}
	for _, step := range []struct{ mode, want string }{
		{"global", "DOMAIN-SUFFIX,video.example," + exitGuardGroupName},
		{"smart", "DOMAIN-SUFFIX,video.example,Proxy"}, // 从全局切回来要能恢复订阅原来的去向
		{"global", "DOMAIN-SUFFIX,video.example," + exitGuardGroupName},
	} {
		if err := cm.SetRoutingSplitConfig(ctx, RoutingSplitConfig{Mode: step.mode, CustomDomains: []string{"shop.example"}}); err != nil {
			t.Fatal(err)
		}
		assertHas(t, read(), step.want, "DOMAIN-SUFFIX,shop.example,"+exitGuardGroupName)
	}
	snap := cm.ProfilesSnapshot()
	if !snap.ProtectionAllowed || snap.LocalExit == nil || len(snap.LocalExitNodes) != 3 || cm.cfg.effectiveExpectedExit() != "203.0.113.9" {
		t.Fatalf("快照不对: %+v", snap)
	}
	if err := cm.checkCustomProfile("", sampleThirdPartyYAML); err != nil {
		t.Fatalf("启用家宽后仍应能导入别的订阅: %v", err)
	}
	if err := cm.SetLocalExit(ctx, LocalExitConfig{}); err != nil {
		t.Fatal(err)
	}
	if want, _ := buildUnmanagedCustomMihomoYAML(localExitSample, managedControllerAddr, cm.secret, managedMixedPort, false, false); read() != want {
		t.Fatal("关闭后配置应与从没启用过一样")
	}
}

func realMihomo(t *testing.T) string {
	t.Helper()
	bin := os.Getenv("SR_TEST_MIHOMO")
	if bin == "" {
		t.Skip("SR_TEST_MIHOMO not set")
	}
	return bin
}

// checkRealMihomo 让真实内核校验一份配置。
func checkRealMihomo(t *testing.T, bin, what, cfg string) {
	t.Helper()
	dir := t.TempDir()
	p := filepath.Join(dir, "config.yaml")
	if err := os.WriteFile(p, []byte(cfg), 0o600); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command(bin, "-t", "-d", dir, "-f", p).CombinedOutput(); err != nil {
		t.Fatalf("%s: 内核不接受: %v\n%s", what, err, out)
	}
}

func TestLocalExitConfigAcceptedByRealMihomo(t *testing.T) {
	bin := realMihomo(t)
	for _, mode := range []string{"global", "smart"} {
		checkRealMihomo(t, bin, mode, buildLocalExit(t, localExitSample, LocalExitConfig{Node: "HOME", Via: "HK"}, RoutingSplitConfig{Mode: mode, CustomDomains: []string{"shop.example"}}, false))
	}
}

// fakeExitNode 是一个本机 HTTP 代理节点：无论访问什么都回答自己的“出口 IP”，用来模拟换 IP 和断线。
type fakeExitNode struct {
	port int
	ip   atomic.Value
	down atomic.Bool
	// seen 记录访问过的目标，内核测速用的 gstatic 不算用户流量
	seen sync.Map
}

func startFakeExitNode(t *testing.T, ip string) *fakeExitNode {
	n := &fakeExitNode{}
	n.ip.Store(ip)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.Contains(r.Host, "gstatic.com") {
			n.seen.Store(r.Host, true)
		}
		c, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			return
		}
		defer c.Close()
		if n.down.Load() {
			return
		}
		if r.Method == http.MethodConnect {
			_, _ = io.WriteString(c, "HTTP/1.1 200 OK\r\n\r\n")
			if _, err := http.ReadRequest(bufio.NewReader(c)); err != nil {
				return
			}
		}
		body := n.ip.Load().(string)
		fmt.Fprintf(c, "HTTP/1.1 200 OK\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s", len(body), body)
	}))
	t.Cleanup(srv.Close)
	n.port = srv.Listener.Addr().(*net.TCPAddr).Port
	return n
}

// waitProxyListening 等内核的代理监听端口真的能连上。控制接口先于代理端口就绪，
// 只等控制接口就开始探测，会偶发 "proxyconnect ... connection refused"。
func waitProxyListening(t *testing.T, port int) {
	t.Helper()
	for end := time.Now().Add(10 * time.Second); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
		if c, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", port), 200*time.Millisecond); err == nil {
			_ = c.Close()
			return
		}
	}
	t.Fatalf("代理端口 %d 一直没有开始监听", port)
}

func freePort(t *testing.T) int {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

// 真实内核：规则去向正确；自动记下出口；换 IP 立即断开；IP 回来后恢复；持续断线后熔断；换节点后重新判定。
func TestLocalExitKillSwitchWithRealMihomo(t *testing.T) {
	bin := realMihomo(t)
	saved := managedExitIPProbeEndpoints
	t.Cleanup(func() { managedExitIPProbeEndpoints = saved })
	managedExitIPProbeEndpoints = append(saved[:0:0], saved[0])
	managedExitIPProbeEndpoints[0].url = "http://" + saved[0].host + "/"

	home, other := startFakeExitNode(t, "203.0.113.9"), startFakeExitNode(t, "198.51.100.77")
	cm, _ := newLocalExitManager(t, fmt.Sprintf(`mode: global
proxies:
  - {name: HOME, type: http, server: 127.0.0.1, port: %d}
  - {name: OTHER, type: http, server: 127.0.0.1, port: %d}
proxy-groups:
  - {name: Proxy, type: select, proxies: [OTHER, HOME]}
rules:
  - DOMAIN-SUFFIX,video.example,Proxy
  - MATCH,Proxy
`, home.port, other.port))
	ctx := context.Background()
	ctrl := freePort(t)
	cm.proxyPort = freePort(t)
	cm.ctrlURL = fmt.Sprintf("http://127.0.0.1:%d", ctrl)
	if err := cm.SetLocalExit(ctx, LocalExitConfig{Enabled: true, Node: "HOME"}); err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(cm.configYAMLPath())
	dir := t.TempDir()
	p := filepath.Join(dir, "config.yaml")
	if err := os.WriteFile(p, []byte(strings.Replace(string(raw), managedControllerAddr, fmt.Sprintf("127.0.0.1:%d", ctrl), 1)), 0o600); err != nil {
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
	waitProxyListening(t, cm.proxyPort)
	cm.mu.Lock()
	cm.running = true
	cm.lastStartAt = time.Now().Add(-time.Minute)
	cm.mu.Unlock()

	// 返回访问结果；空串表示被断开。
	get := func(host string) string {
		out, _ := exec.Command("curl", "-s", "-m", "3", "-x", fmt.Sprintf("http://127.0.0.1:%d", cm.proxyPort), "--noproxy", "", "http://"+host+"/").Output()
		return string(out)
	}
	expect := func(step, host, want string) {
		t.Helper()
		if got := get(host); got != want {
			t.Fatalf("%s：%s 得到 %q，应为 %q", step, host, got, want)
		}
	}
	probe := func(step string, wantBlocked bool) {
		t.Helper()
		if _, blocked := cm.TriggerExitGuardProbe(ctx); blocked != wantBlocked || cm.exitGuardBlocked != wantBlocked {
			t.Fatalf("%s：熔断=%v，应为 %v（%s）", step, blocked, wantBlocked, cm.exitGuardReason)
		}
	}

	expect("全局模式下订阅规则命中的网站", "video.example", "203.0.113.9")
	expect("兜底", "anything.example", "203.0.113.9")
	other.seen.Range(func(host, _ any) bool {
		t.Errorf("%v 漏到了别的节点", host)
		return true
	})
	probe("首次探测", false)
	if cm.cfg.effectiveExpectedExit() != "203.0.113.9" {
		t.Fatal("没有记下出口 IP")
	}

	home.ip.Store("203.0.113.200")
	probe("出口 IP 变了", true)
	expect("熔断后", "video.example", "")
	home.ip.Store("203.0.113.9")
	probe("IP 恢复", false)
	expect("恢复后", "video.example", "203.0.113.9")

	home.down.Store(true)
	probe("第一次断线不立刻熔断", false)
	probe("第二次", false)
	cm.mu.Lock()
	cm.exitOutage.since = time.Now().Add(-exitGuardMinOutage) // 不真等 30 秒
	cm.mu.Unlock()
	probe("持续断线", true)
	home.down.Store(false)
	probe("断线恢复", false)

	// 热重载：智能分流下未锁定的网站走订阅原来的线路，AI 域名走家宽。
	if err := cm.SetRoutingSplitConfig(ctx, RoutingSplitConfig{Mode: "smart"}); err != nil {
		t.Fatal(err)
	}
	expect("智能分流的日常网站", "video.example", "198.51.100.77")
	expect("智能分流的兜底", "anything.example", "198.51.100.77")
	expect("智能分流的 AI 域名", "openai.com", "203.0.113.9")

	// 换节点并手填一个对不上的 IP：检测后必须断开；关闭后恢复订阅原样。
	if err := cm.SetLocalExit(ctx, LocalExitConfig{Enabled: true, Node: "OTHER", ExpectedIP: "192.0.2.1"}); err != nil {
		t.Fatal(err)
	}
	probe("手填 IP 对不上", true)
	expect("手填 IP 对不上", "openai.com", "")
	if err := cm.SetLocalExit(ctx, LocalExitConfig{}); err != nil {
		t.Fatal(err)
	}
	probe("关闭后不再检测", false)
}
