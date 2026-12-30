package main

import (
	"context"
	"encoding/base64"
	"os"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"
)

const testUUID = "b831381d-6324-4d53-ad4f-8cda48b30811"

func b64(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }

// 每种链接的关键字段；真实内核会再校验一遍整份配置。
var nodeLinkCases = []struct{ link, want string }{
	{"ss://" + b64("aes-256-gcm:p@ss:w") + "@1.2.3.4:8388#%E9%A6%99%E6%B8%AF", "name=香港 cipher=aes-256-gcm password=p@ss:w port=8388"},
	{"ss://" + b64("aes-128-gcm:pw@host.example:443") + "#old", "name=old server=host.example password=pw port=443"},
	{"ss://2022-blake3-aes-256-gcm:MTIzNDU2Nzg5MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTI%3D@h.example:1#n", "cipher=2022-blake3-aes-256-gcm password=MTIzNDU2Nzg5MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTI="},
	{"ss://" + b64("aes-128-gcm:x") + "@h.example:1/?plugin=obfs-local%3Bobfs%3Dhttp%3Bobfs-host%3Dbing.com#p", "plugin=obfs plugin-opts.host=bing.com plugin-opts.mode=http"},
	{"vmess://" + b64(`{"v":"2","ps":"VM","add":"v.example","port":443,"id":"`+testUUID+`","aid":"0","net":"ws","type":"none","host":"cdn.example","path":"/ws","tls":"tls","sni":"s.example"}`), "name=VM tls=true servername=s.example ws-opts.path=/ws ws-opts.headers.Host=cdn.example"},
	{"vless://" + testUUID + "@v.example:443?encryption=none&security=reality&sni=www.apple.com&fp=chrome&pbk=xhaVeSFfP63tT2p5Vd6OGHNr2xMiSWAMyBlSrkyuOTk&sid=ab12&type=tcp&flow=xtls-rprx-vision#R", "flow=xtls-rprx-vision reality-opts.short-id=ab12 servername=www.apple.com client-fingerprint=chrome"},
	{"vless://" + testUUID + "@[2001:db8::1]:443?security=tls&type=grpc&serviceName=svc#G", "server=2001:db8::1 network=grpc grpc-opts.grpc-service-name=svc"},
	{"trojan://pa%40ss@t.example:443?sni=s.example&allowInsecure=1#T", "password=pa@ss sni=s.example skip-cert-verify=true"},
	{"hysteria2://user:pw@h.example:8443?obfs=salamander&obfs-password=o&insecure=1#H", "password=user:pw obfs=salamander obfs-password=o"},
	{"tuic://" + testUUID + ":pw@u.example:443?congestion_control=bbr&alpn=h3#U", "congestion-controller=bbr password=pw"},
	{"anytls://pw@a.example:443?sni=s.example#A", "type=anytls sni=s.example"},
	{"socks5://user:pw@s.example:1080", "name=s.example:1080 username=user password=pw"},
	{"http://user:pw@p.example:8080#家宽", "type=http name=家宽 username=user"},
}

func nodeField(n proxyNode, path string) string {
	var cur any = map[string]any(n)
	for _, k := range strings.Split(path, ".") {
		m, _ := cur.(map[string]any)
		cur = m[k]
	}
	out, _ := yaml.Marshal(cur)
	return strings.Trim(strings.TrimSpace(string(out)), `"'`)
}

func TestParseNodeLinks(t *testing.T) {
	for _, c := range nodeLinkCases {
		nodes, err := parseNodes(c.link)
		if err != nil {
			t.Errorf("%s: %v", c.link, err)
			continue
		}
		for _, f := range strings.Fields(c.want) {
			k, want, _ := strings.Cut(f, "=")
			if got := nodeField(nodes[0], k); got != want {
				t.Errorf("%s: %s=%q，应为 %q", c.link, k, got, want)
			}
		}
	}
	for link, want := range map[string]string{
		"https://sub.example/clash?token=1":                     "订阅地址",
		"ssr://abc":                                             "不认识",
		"trojan://pw@h.example":                                 "端口",
		"vless://" + testUUID + "@h:1?type=kcp":                 "传输方式 kcp",
		"vless://" + testUUID + "@h:1?security=reality":         "公钥",
		"ss://" + b64("a:b") + "@h.example:1?plugin=shadow-tls": "插件",
		"随便写的":                                                  "看不懂",
		"ss://" + b64("a:b") + "@h:1\nvmess://@@":               "第 2 行",
	} {
		if _, err := parseNodes(link); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%q 应提示 %q，得到 %v", link, want, err)
		}
	}
	if nodes, err := parseNodes("- {name: A, type: ss, server: h, port: 1, cipher: aes-128-gcm, password: x}\n- {name: B, type: http, server: h, port: 2}"); err != nil || len(nodes) != 2 {
		t.Errorf("YAML 节点: %v %v", nodes, err)
	}
}

func allLinkNodes(t *testing.T) []proxyNode {
	t.Helper()
	links := make([]string, 0, len(nodeLinkCases))
	for _, c := range nodeLinkCases {
		links = append(links, c.link)
	}
	added, err := parseNodes(strings.Join(links, "\n"))
	if err != nil {
		t.Fatal(err)
	}
	nodes, err := addNodes(nil, added)
	if err != nil {
		t.Fatal(err)
	}
	return nodes
}

func TestMergeLocalNodes(t *testing.T) {
	if out, _ := mergeLocalNodes(localExitSample, nil); out != localExitSample {
		t.Fatal("没有自己的节点时必须原样返回")
	}
	nodes, err := addNodes(nil, []proxyNode{{"name": "HK", "type": "http", "server": "h", "port": 1}, {"name": "HK", "type": "http", "server": "h", "port": 2, "dialer-proxy": "gone"}})
	if err != nil {
		t.Fatal(err)
	}
	out, err := mergeLocalNodes(localExitSample, nodes)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(listProxyNames(out), "|"); got != "HK|HOME|straight|HK（自建）|HK 2" {
		t.Fatalf("节点名不对: %s", got)
	}
	assertHas(t, out, "proxies: [HK, HOME, DIRECT, HK（自建）, HK 2]", "proxies: [Proxy]")
	if strings.Contains(out, "gone") {
		t.Fatal("引用了不存在的前置节点")
	}
	for _, bad := range []proxyNode{{"name": "DIRECT", "type": "ss", "server": "h", "port": 1}, {"name": "a", "type": "direct", "server": "h", "port": 1}, {"name": "a", "type": "ss", "server": "h", "port": 0}, {"name": "a,b", "type": "ss", "server": "h", "port": 1}} {
		if _, err := addNodes(nil, []proxyNode{bad}); err == nil {
			t.Errorf("应拒绝 %v", bad)
		}
	}
}

// 订阅加自己的家宽节点：能选作家宽出口，重启后还在，用着的时候不能删。
func TestLocalNodeAsHomeExit(t *testing.T) {
	cm, prof := newLocalExitManager(t, localExitSample)
	ctx := context.Background()
	if n, err := cm.AddLocalNodes(ctx, "socks5://u:p@home.example:1080#我的家宽"); err != nil || n != 1 {
		t.Fatal(n, err)
	}
	if err := cm.SetLocalExit(ctx, LocalExitConfig{Enabled: true, Node: "我的家宽", Via: "HK"}); err != nil {
		t.Fatal(err)
	}
	read := func() string { b, _ := os.ReadFile(cm.configYAMLPath()); return string(b) }
	assertHas(t, read(), "name: SmartRealm", "    proxies:\n      - 我的家宽\n", "dialer-proxy: HK")
	if err := cm.DeleteLocalNode(ctx, "我的家宽"); err == nil || !strings.Contains(err.Error(), prof.Name) {
		t.Fatalf("正在使用的节点不能删: %v", err)
	}
	// 从磁盘读回来（经过 JSON），再走一遍开关 TUN 的重写路径，节点仍在。
	saved, err := loadSavedAgentConfig(t, cm.cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	cm.cfg.LocalNodes = saved.LocalNodes
	if err := cm.rewriteTUNInYAML(true); err != nil {
		t.Fatal(err)
	}
	assertHas(t, read(), "    proxies:\n      - 我的家宽\n", "port: 1080")
	if err := cm.SetLocalExit(ctx, LocalExitConfig{}); err != nil {
		t.Fatal(err)
	}
	if err := cm.DeleteLocalNode(ctx, "我的家宽"); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(read(), "我的家宽") {
		t.Fatal("删除后配置里还有")
	}
	if v := cm.ProfilesSnapshot().LocalNodes; len(v) != 0 {
		t.Fatal(v)
	}
}

func loadSavedAgentConfig(t *testing.T, path string) (*AgentConfig, error) {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var cfg AgentConfig
	return &cfg, jsonUnmarshalHelper(raw, &cfg)
}

// 真实内核接受所有转换结果，包括只有自己节点、没有订阅的底稿。
func TestLocalNodesAcceptedByRealMihomo(t *testing.T) {
	bin := realMihomo(t)
	nodes := allLinkNodes(t)
	for name, raw := range map[string]string{"底稿": strings.Replace(localNodesTemplate, "  - GEOSITE,cn,DIRECT\n  - GEOIP,cn,DIRECT\n", "", 1), "订阅": localExitSample} {
		merged, err := mergeLocalNodes(raw, nodes)
		if err != nil {
			t.Fatal(err)
		}
		for _, le := range []*LocalExitConfig{nil, {Enabled: true, Node: "家宽", Via: "香港"}} {
			out, err := buildCustomMihomoYAML(merged, le, managedControllerAddr, "s", managedMixedPort, false, false, false, RoutingSplitConfig{Mode: "smart"}, false)
			if err != nil {
				t.Fatal(err)
			}
			checkRealMihomo(t, bin, name, out)
		}
	}
}
