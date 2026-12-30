package main

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"go.yaml.in/yaml/v3"
)

const lanGuardManagedSample = `mode: rule
dns:
  enable: true
  nameserver:
    - 223.5.5.5
proxies:
  - {name: "Hop-1", type: ss, server: 198.51.100.10, port: 443, cipher: aes-128-gcm, password: demo}
proxy-groups:
  - {name: SmartRealm, type: select, proxies: ["Hop-1"]}
rules:
  - DOMAIN-SUFFIX,openai.com,SmartRealm
  - DOMAIN-SUFFIX,cn,DIRECT
  - IP-CIDR,127.0.0.0/8,DIRECT,no-resolve
  - MATCH,SmartRealm
`

func rulesOf(t *testing.T, cfg string) []string {
	t.Helper()
	var doc struct {
		Rules []string `yaml:"rules"`
	}
	if err := yaml.Unmarshal([]byte(cfg), &doc); err != nil {
		t.Fatalf("generated config is not valid YAML: %v\n%s", err, cfg)
	}
	return doc.Rules
}

func indexOfRule(rules []string, want string) int {
	for i, r := range rules {
		if r == want {
			return i
		}
	}
	return -1
}

func TestLANGuardPrecedesEveryRouteInManagedConfig(t *testing.T) {
	split := RoutingSplitConfig{Mode: "smart"}
	build := func(raw string, lan bool) string {
		return buildManagedMihomoYAMLFull(raw, managedControllerAddr, "sec", managedMixedPort, false, lan, true, split, false)
	}
	if out := build(lanGuardManagedSample, false); strings.Contains(out, lanGuardSourceCond) {
		t.Fatal("guard rules must not be emitted while LAN sharing is off")
	}
	out := build(lanGuardManagedSample, true)
	rules := rulesOf(t, out)
	first := buildLANGuardRules(false)
	for i, want := range first {
		if rules[i] != want {
			t.Fatalf("rule %d = %q, want guard %q", i, rules[i], want)
		}
	}
	for _, dst := range []string{"100.64.0.0/10", "fd7a:115c:a1e0::/48", "127.0.0.0/8", "::/127"} {
		if !strings.Contains(strings.Join(first, "\n"), dst) {
			t.Fatalf("guard does not cover %s", dst)
		}
	}
	// A client-controlled domain (x.cn -> 127.0.0.1) must meet the resolving guard before its DIRECT rule,
	// while proxied AI domains matched earlier are never looked up locally.
	resolving := indexOfRule(rules, buildLANGuardRules(true)[0])
	cn, ai := indexOfRule(rules, "DOMAIN-SUFFIX,cn,DIRECT"), -1
	for i, r := range rules {
		if strings.HasPrefix(r, "DOMAIN-SUFFIX,openai.com,") {
			ai = i
			break
		}
	}
	if resolving < 0 || cn < 0 || ai < 0 || resolving > cn || resolving < ai {
		t.Fatalf("resolving guard misplaced: guard=%d cn=%d openai=%d\n%s", resolving, cn, ai, strings.Join(rules, "\n"))
	}
	if again := build(out, true); strings.Count(again, lanGuardSourceCond) != strings.Count(out, lanGuardSourceCond) {
		t.Fatal("rewriting a generated config must not duplicate guard rules")
	}
	if off := build(out, false); strings.Contains(off, lanGuardSourceCond) {
		t.Fatal("turning LAN sharing off must remove the guard rules")
	}
}

func TestLANGuardCustomProfileForcesRuleModeAndCoversDirectGroups(t *testing.T) {
	raw := strings.Replace(sampleThirdPartyYAML, "      - Airport-JP-02\n", "      - Airport-JP-02\n      - DIRECT\n", 1) + "\nmode: global\n"
	out, err := buildUnmanagedCustomMihomoYAML(raw, managedControllerAddr, "sec", managedMixedPort, false, true)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "mode: rule") || strings.Contains(out, "mode: global") {
		t.Fatalf("global mode would bypass the guard:\n%s", out)
	}
	rules := rulesOf(t, out)
	guard, match := indexOfRule(rules, buildLANGuardRules(true)[0]), indexOfRule(rules, "DOMAIN-SUFFIX,example.org,Proxy")
	if rules[0] != buildLANGuardRules(false)[0] || guard < 0 || guard > match {
		t.Fatalf("guard must precede rules whose group can go DIRECT:\n%s", strings.Join(rules, "\n"))
	}
	noRules, err := buildUnmanagedCustomMihomoYAML("proxies:\n  - {name: a, type: direct}\nrules: []\n", managedControllerAddr, "sec", managedMixedPort, false, true)
	if err != nil {
		t.Fatal(err)
	}
	if got := rulesOf(t, noRules); len(got) == 0 || got[0] != buildLANGuardRules(false)[0] {
		t.Fatalf("empty rules section must still get the guard: %v", got)
	}
}

// Set SR_TEST_MIHOMO to a mihomo binary to let the real engine parse the generated rules.
func TestLANGuardAcceptedByRealMihomo(t *testing.T) {
	bin := os.Getenv("SR_TEST_MIHOMO")
	if bin == "" {
		t.Skip("SR_TEST_MIHOMO not set")
	}
	custom, err := buildUnmanagedCustomMihomoYAML(sampleThirdPartyYAML, managedControllerAddr, "sec", managedMixedPort, false, true)
	if err != nil {
		t.Fatal(err)
	}
	for name, cfg := range map[string]string{
		"managed": buildManagedMihomoYAMLFull(lanGuardManagedSample, managedControllerAddr, "sec", managedMixedPort, false, true, true, RoutingSplitConfig{Mode: "smart"}, false),
		"custom":  custom,
	} {
		dir := t.TempDir()
		p := filepath.Join(dir, "config.yaml")
		if err := os.WriteFile(p, []byte(cfg), 0o600); err != nil {
			t.Fatal(err)
		}
		if out, err := exec.Command(bin, "-t", "-d", dir, "-f", p).CombinedOutput(); err != nil {
			t.Fatalf("%s: mihomo -t rejected the config: %v\n%s", name, err, out)
		}
	}
}

func TestSetAllowLANReloadsFullConfigWithGuard(t *testing.T) {
	tmp := useTempDataDir(t)
	var payload atomic.Value
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut && r.URL.Path == "/configs" {
			var body struct {
				Payload string `json:"payload"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			payload.Store(body.Payload)
		}
		_, _ = w.Write([]byte(`{}`))
	}))
	defer srv.Close()
	cfg := &AgentConfig{ManagedSecret: "s", DisableManagedSysProxy: true}
	cm := newCoreManager(filepath.Join(tmp, "config.json"), cfg)
	cm.ctrlURL = srv.URL
	if err := os.MkdirAll(cm.coreDir(), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cm.configYAMLPath(), []byte(lanGuardManagedSample), 0o600); err != nil {
		t.Fatal(err)
	}
	defer os.Remove(cm.configYAMLPath())
	cm.mu.Lock()
	cm.running = true
	cm.mu.Unlock()
	if err := cm.SetAllowLAN(context.Background(), true); err != nil {
		t.Fatal(err)
	}
	got, _ := payload.Load().(string)
	if !strings.Contains(got, "allow-lan: true") || !strings.Contains(got, lanGuardSourceCond) {
		t.Fatalf("enabling LAN sharing must load the guard rules together with the open port, got:\n%s", got)
	}
}

func TestMeshSocksBridgeRequiresPerRunCredential(t *testing.T) {
	user, pass := meshSocksCredential()
	if len(user) < 8 || len(pass) < 32 {
		t.Fatalf("weak bridge credential %q/%q", user, pass)
	}
	out := buildManagedMihomoYAMLFull(lanGuardManagedSample, managedControllerAddr, "sec", managedMixedPort, false, false, true, RoutingSplitConfig{}, false)
	if !strings.Contains(out, "username: "+user+", password: "+pass) {
		t.Fatal("generated SR-MESH proxy must carry the bridge credential")
	}
	try := func(methods []byte, u, p string) (method, status byte) {
		a, b := net.Pipe()
		defer a.Close()
		_ = a.SetDeadline(time.Now().Add(3 * time.Second))
		go func() {
			defer b.Close()
			negotiateSocksUserPass(b, methods, user, pass)
		}()
		var r [2]byte
		if _, err := io.ReadFull(a, r[:]); err != nil {
			t.Fatal(err)
		}
		if r[1] != 0x02 {
			return r[1], 0xff
		}
		msg := append([]byte{1, byte(len(u))}, u...)
		msg = append(append(msg, byte(len(p))), p...)
		go func() { _, _ = a.Write(msg) }()
		var st [2]byte
		if _, err := io.ReadFull(a, st[:]); err != nil {
			t.Fatal(err)
		}
		return r[1], st[1]
	}
	if mt, _ := try([]byte{0x00}, "", ""); mt != 0xff {
		t.Fatalf("no-auth client must be refused, got method %#x", mt)
	}
	if _, st := try([]byte{0x00, 0x02}, user, "wrong"); st == 0 {
		t.Fatal("wrong password accepted")
	}
	if _, st := try([]byte{0x02}, user, pass); st != 0 {
		t.Fatal("correct credential refused")
	}
}

// Upgrading from a version without the guard while LAN sharing is on must fix the already running core.
func TestAdoptRunningCoreWithOpenLANGetsGuard(t *testing.T) {
	home := useTempDataDir(t)
	setupFakeCoreInstall(t, home)
	var pushed atomic.Value
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut && r.URL.Path == "/configs" {
			raw, _ := io.ReadAll(r.Body)
			pushed.Store(string(raw))
		}
		if r.URL.Path == "/version" {
			_, _ = w.Write([]byte(`{"version":"v1.19.0"}`))
			return
		}
		_, _ = w.Write([]byte(`{"now":"SmartRealm"}`))
	}))
	defer srv.Close()
	cfg := &AgentConfig{ManagedEnabled: true, ManagedSecret: "s", DisableManagedSysProxy: true, ManagedAllowLAN: true, MeshMode: "off"}
	cm := newCoreManager(filepath.Join(home, "config.json"), cfg)
	cm.ctrlURL = srv.URL
	old := buildManagedMihomoYAMLFull(lanGuardManagedSample, managedControllerAddr, "s", managedMixedPort, false, false, false, RoutingSplitConfig{}, false)
	if err := os.WriteFile(cm.configYAMLPath(), []byte(strings.Replace(old, "allow-lan: false", "allow-lan: true", 1)), 0o600); err != nil {
		t.Fatal(err)
	}
	if !cm.AdoptIfRunning(context.Background()) {
		t.Fatal("adoption failed")
	}
	defer cm.DetachForHotUpgrade()
	if got, _ := pushed.Load().(string); !strings.Contains(got, "SRC-IP-CIDR,127.0.0.0/8") {
		t.Fatal("running core was not reloaded with the guard rules")
	}
}

// 带进程条件的 AND 规则只匹配本机连接，不需要提前插需要解析的那份保护；但只要含 IP 类条件仍要保护。
func TestRuleNeedsResolvingGuardProcessAND(t *testing.T) {
	info := lanGuardProfileInfo{directTargets: map[string]bool{"DIRECT": true}}
	cases := []struct {
		rule string
		want bool
	}{
		{selfUDPDirectRule, false},
		{"AND,((NETWORK,UDP),(PROCESS-PATH,/usr/bin/x)),DIRECT", false},
		{"AND,((PROCESS-NAME,x),(IP-CIDR,10.0.0.0/8)),DIRECT", true},
		{"AND,((NETWORK,UDP),(DOMAIN-SUFFIX,example.com)),DIRECT", true},
		{"OR,((PROCESS-NAME,x),(DOMAIN,example.com)),DIRECT", true},
	}
	for _, c := range cases {
		if got := ruleNeedsResolvingGuard(c.rule, info); got != c.want {
			t.Errorf("%s → %v，应为 %v", c.rule, got, c.want)
		}
	}
}
