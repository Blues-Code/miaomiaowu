package handler

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"gopkg.in/yaml.v3"
)

const referenceFixture = `proxies:
  - {name: 甲, type: ss, server: a.example, port: 1, cipher: aes-128-gcm, password: x}
  - {name: 乙, type: ss, server: b.example, port: 1, cipher: aes-128-gcm, password: x, dialer-proxy: 甲}
  - {name: 丙, type: ss, server: c.example, port: 1, cipher: aes-128-gcm, password: x, dialer-proxy: 选择}
proxy-groups:
  - {name: 选择, type: select, proxies: [甲, 乙]}
  - {name: 只有甲, type: select, proxies: [甲]}
  - {name: 有集合, type: select, proxies: [甲], use: [机场]}
  - {name: 全部, type: select, proxies: [甲], include-all: true}
  - {name: 本来就空, type: select, use: [机场], proxies: []}
rules:
  - DOMAIN,a.example,甲
  - IP-CIDR,192.0.2.0/24,甲,no-resolve
  - 'DOMAIN-REGEX,^a\.b\d+$,甲'
  - AND,((NETWORK,UDP),(DST-PORT,443)),甲
  - DOMAIN,甲,选择
  - 'DOMAIN-REGEX,^c\.d$,选择'
  - MATCH,甲
`

type referenceResult struct {
	Proxies []struct {
		Name   string `yaml:"name"`
		Dialer string `yaml:"dialer-proxy"`
	} `yaml:"proxies"`
	Groups []struct {
		Name    string   `yaml:"name"`
		Proxies []string `yaml:"proxies"`
	} `yaml:"proxy-groups"`
	Rules []string `yaml:"rules"`
}

func (r referenceResult) dialers() map[string]string {
	out := map[string]string{}
	for _, p := range r.Proxies {
		out[p.Name] = p.Dialer
	}
	return out
}

func (r referenceResult) groups() map[string][]string {
	out := map[string][]string{}
	for _, g := range r.Groups {
		out[g.Name] = g.Proxies
	}
	return out
}

func runReferenceSync(t *testing.T, input string, sync func(dir string) error) (referenceResult, string) {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "sub.yaml")
	if err := os.WriteFile(path, []byte(input), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := sync(dir); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var got referenceResult
	if err := yaml.Unmarshal(data, &got); err != nil {
		t.Fatal(err)
	}
	return got, string(data)
}

func assertEqual(t *testing.T, what string, got, want any) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Errorf("%s:\n got %v\nwant %v", what, got, want)
	}
}

func ssConfig(name string) string {
	return `{"name":"` + name + `","type":"ss","server":"n.example","port":1,"cipher":"aes-128-gcm","password":"x"}`
}

func TestRenameNodeUpdatesEveryReference(t *testing.T) {
	for name, sync := range map[string]func(dir string) error{
		"单个": func(dir string) error { return syncNodeToYAMLFiles(dir, "甲", "新甲", ssConfig("新甲")) },
		"批量": func(dir string) error {
			return batchSyncNodesToYAMLFiles(dir, []NodeUpdate{{"甲", "新甲", ssConfig("新甲")}})
		},
	} {
		t.Run(name, func(t *testing.T) {
			got, _ := runReferenceSync(t, referenceFixture, sync)
			assertEqual(t, "中转", got.dialers(), map[string]string{"新甲": "", "乙": "新甲", "丙": "选择"})
			assertEqual(t, "代理组", got.groups(), map[string][]string{
				"选择": {"新甲", "乙"}, "只有甲": {"新甲"}, "有集合": {"新甲"}, "全部": {"新甲"}, "本来就空": {},
			})
			assertEqual(t, "规则", got.Rules, []string{
				"DOMAIN,a.example,新甲",
				"IP-CIDR,192.0.2.0/24,新甲,no-resolve",
				`DOMAIN-REGEX,^a\.b\d+$,新甲`,
				"AND,((NETWORK,UDP),(DST-PORT,443)),新甲",
				"DOMAIN,甲,选择", // 匹配内容碰巧同名,不能动
				`DOMAIN-REGEX,^c\.d$,选择`,
				"MATCH,新甲",
			})
		})
	}
}

// 机场把两个节点的名字对调时,引用要跟着各自的节点走,不能并成一个。
func TestRenameNodesSwapped(t *testing.T) {
	got, _ := runReferenceSync(t, `proxies:
  - {name: 甲, type: ss, server: a.example, port: 1}
  - {name: 乙, type: ss, server: b.example, port: 1}
proxy-groups:
  - {name: 组甲, type: select, proxies: [甲]}
  - {name: 组乙, type: select, proxies: [乙]}
rules: ['DOMAIN,a.example,甲', 'MATCH,乙']
`, func(dir string) error {
		return batchSyncNodesToYAMLFiles(dir, []NodeUpdate{{"甲", "乙", ssConfig("乙")}, {"乙", "甲", ssConfig("甲")}})
	})
	assertEqual(t, "代理组", got.groups(), map[string][]string{"组甲": {"乙"}, "组乙": {"甲"}})
	assertEqual(t, "规则", got.Rules, []string{"DOMAIN,a.example,乙", "MATCH,甲"})
}

func TestRenameUnusedNodeLeavesFileUntouched(t *testing.T) {
	input := "# 注释\n" + referenceFixture
	_, data := runReferenceSync(t, input, func(dir string) error {
		return batchSyncNodesToYAMLFiles(dir, []NodeUpdate{{"不相干", "别的", ssConfig("别的")}})
	})
	assertEqual(t, "文件", data, input)
}

// 删除节点后没有去处的流量一律拦截,不能悄悄变成直连。
func TestDeleteNodeBlocksOrphanedTraffic(t *testing.T) {
	got, _ := runReferenceSync(t, referenceFixture, func(dir string) error { return deleteNodeFromYAMLFiles(dir, "甲") })
	assertEqual(t, "中转", got.dialers(), map[string]string{"乙": "REJECT", "丙": "选择"})
	assertEqual(t, "代理组", got.groups(), map[string][]string{
		"选择": {"乙"}, "只有甲": {"REJECT"}, "有集合": {}, "全部": {}, "本来就空": {},
	})
	assertEqual(t, "规则", got.Rules, []string{"DOMAIN,甲,选择", `DOMAIN-REGEX,^c\.d$,选择`, "MATCH,REJECT"})
}

func TestDeleteAllNodesOfGroup(t *testing.T) {
	got, _ := runReferenceSync(t, referenceFixture, func(dir string) error {
		return NewYAMLSyncManager(dir).BatchDeleteNodes([]string{"甲", "乙"})
	})
	assertEqual(t, "代理组", got.groups()["选择"], []string{"REJECT"})
}

// 中转节点被删后留下的 REJECT,在重新配置中转时应被替换;用户自己写的中转不动。
func TestRelayReplacesBlockedDialer(t *testing.T) {
	var doc yaml.Node
	if err := yaml.Unmarshal([]byte(`proxies:
  - {name: 拦截, dialer-proxy: REJECT}
  - {name: 自定义, dialer-proxy: 别的}
  - {name: 没有}
  - {name: 不在组里, dialer-proxy: REJECT}
proxy-groups:
  - {name: 🌄 落地节点, type: select, proxies: [拦截, 自定义, 没有]}
  - {name: 🌠 中转节点, type: select, proxies: [DIRECT]}
`), &doc); err != nil {
		t.Fatal(err)
	}
	injectLegacyDialerProxy(doc.Content[0])
	var got referenceResult
	if err := doc.Decode(&got); err != nil {
		t.Fatal(err)
	}
	assertEqual(t, "中转", got.dialers(), map[string]string{
		"拦截": "🌠 中转节点", "自定义": "别的", "没有": "🌠 中转节点", "不在组里": "REJECT",
	})
}
