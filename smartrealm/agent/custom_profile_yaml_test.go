package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"
)

func TestCustomProfileDropsDangerousSettingsAndConfinesPaths(t *testing.T) {
	raw := `
port-base: &p {type: http, interval: 3600, path: ../../../.zshrc}
listeners: [{name: open, type: socks, port: 1080, listen: 0.0.0.0}]
tunnels: ["tcp/udp,0.0.0.0:6553,127.0.0.1:28932,DIRECT"]
"external-ui": ../../
external-controller-unix: /tmp/x.sock
authentication: []
skip-auth-prefixes: [0.0.0.0/0]
lan-allowed-ips: [0.0.0.0/0]
bind-address: "*"
redir-port: 7892
iptables: {enable: true}
geox-url: {geoip: "http://evil/x"}
"mixed-port": 9999
? secret
: stolen
{{TAB}}
dns: {enable: true, listen: "0.0.0.0:53", nameserver: [8.8.8.8]}
proxies:
  - {name: "🇭🇰 HK", type: ss, server: 198.51.100.10, port: 443, cipher: aes-128-gcm, password: demo}
proxy-groups:
  - {name: Proxy, type: select, use: [sub, local], proxies: ["🇭🇰 HK"]}
proxy-providers:
  sub: {<<: *p, url: "https://sub.example/x"}
  local: {type: file, path: ../mihomo}
rule-providers:
  ads: {type: http, behavior: domain, url: "https://r.example/a", path: ./config.yaml}
rules:
  - MATCH,Proxy
`
	out, err := buildUnmanagedCustomMihomoYAML(strings.Replace(raw, "{{TAB}}", "", 1), managedControllerAddr, "sec", managedMixedPort, false, false)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := yaml.Unmarshal([]byte(out), &doc); err != nil {
		t.Fatalf("output is not valid YAML: %v\n%s", err, out)
	}
	for _, k := range []string{"listeners", "tunnels", "external-ui", "external-controller-unix", "authentication", "skip-auth-prefixes",
		"lan-allowed-ips", "bind-address", "redir-port", "iptables", "port-base"} {
		if _, ok := doc[k]; ok {
			t.Errorf("top-level %q must be dropped", k)
		}
	}
	// 订阅自带的 geox-url 被丢弃，换成本机签名校验过的数据地址；本机直连排在订阅的 MATCH 之前，内核才取得到。
	if geo, _ := doc["geox-url"].(map[string]any); geo == nil || !strings.HasPrefix(fmt.Sprint(geo["geoip"]), "http://127.0.0.1:") {
		t.Errorf("geox-url must point at the local client, got %v", doc["geox-url"])
	}
	if rules, _ := doc["rules"].([]any); len(rules) != 3 || rules[0] != loopbackDirectRule || rules[1] != selfUDPDirectRule || rules[2] != "MATCH,Proxy" {
		t.Errorf("rules = %v", doc["rules"])
	}
	if doc["mixed-port"] != managedMixedPort || doc["secret"] != "sec" || doc["external-controller"] != managedControllerAddr {
		t.Errorf("local runtime settings overridden: %v %v %v", doc["mixed-port"], doc["secret"], doc["external-controller"])
	}
	if _, ok := doc["dns"].(map[string]any)["listen"]; ok {
		t.Error("dns.listen must be dropped")
	}
	pp := doc["proxy-providers"].(map[string]any)
	sub := pp["sub"].(map[string]any)
	if _, ok := sub["path"]; ok || sub["url"] != "https://sub.example/x" || sub["interval"] != 3600 {
		t.Errorf("remote provider not merged/confined: %v", sub)
	}
	if got := pp["local"].(map[string]any)["path"]; got != "./providers/files/mihomo" {
		t.Errorf("file provider escaped to %v", got)
	}
	if _, ok := doc["rule-providers"].(map[string]any)["ads"].(map[string]any)["path"]; ok {
		t.Error("rule provider may overwrite config.yaml")
	}
	if doc["proxies"].([]any)[0].(map[string]any)["name"] != "🇭🇰 HK" {
		t.Error("ordinary node settings must survive")
	}
}

func TestCustomProfileRejectsAliasBombAndGarbage(t *testing.T) {
	bomb := "a0: &a0 [x,x,x,x,x,x,x,x,x,x]\n"
	for i := 1; i < 9; i++ {
		prev, cur := string(rune('0'+i-1)), string(rune('0'+i))
		bomb += "a" + cur + ": &a" + cur + " [" + strings.TrimSuffix(strings.Repeat("*a"+prev+",", 10), ",") + "]\n"
	}
	for name, raw := range map[string]string{"bomb": bomb + "proxies: []\n", "syntax": "proxies: [\n  {", "list": "- a\n- b\n"} {
		if _, err := sanitizeCustomProfileYAML(raw); err == nil {
			t.Errorf("%s: expected an error", name)
		}
	}
}

func TestCustomProfileKeepsUserSSFPPreference(t *testing.T) {
	tmp := useTempDataDir(t)
	cm := newCoreManager(filepath.Join(tmp, "config.json"), &AgentConfig{})
	defer os.Remove(cm.configYAMLPath())
	cm.mu.Lock()
	cm.ssfpEnabled, cm.ssfpAvailable = true, true
	cm.mu.Unlock()
	if _, err := cm.writeActiveProfileConfig(sampleThirdPartyYAML, true); err != nil {
		t.Fatal(err)
	}
	cm.mu.Lock()
	defer cm.mu.Unlock()
	if !cm.ssfpEnabled || cm.ssfpAvailable {
		t.Fatalf("switching to a custom profile must keep the preference and only mark SSFP unavailable (enabled=%v available=%v)", cm.ssfpEnabled, cm.ssfpAvailable)
	}
}
