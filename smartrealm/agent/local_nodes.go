package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"go.yaml.in/yaml/v3"
)

// 用户自己添加的节点。
//
// 节点单独保存，生成配置时才并进外部订阅：订阅刷新不会冲掉，换一份订阅也还在。这样“机场订阅 + 自己的家宽节点”
// 可以直接组合成家宽锁定。官方订阅的内容由服务器决定，不并入。
// 没有自己的节点时，生成的配置与以前逐字一致。

const (
	localNodesProfileName  = "我的节点"
	localNodesProfileGroup = "节点选择"
	maxLocalNodes          = 200
)

// localNodesTemplate 是“只有自己的节点、没有订阅”时用的底稿：国内直连，其余走选中的节点。
const localNodesTemplate = `mode: rule
proxies: []
proxy-groups:
  - {name: ` + localNodesProfileGroup + `, type: select, proxies: [DIRECT]}
dns:
  enable: true
  enhanced-mode: fake-ip
  fake-ip-range: 198.18.0.1/16
  fake-ip-filter: ['*.lan', '*.local']
  default-nameserver: [223.5.5.5, 119.29.29.29]
  nameserver: [223.5.5.5, 119.29.29.29]
rules:
  - GEOSITE,cn,DIRECT
  - GEOIP,cn,DIRECT
  - MATCH,` + localNodesProfileGroup + `
`

// reservedNodeNames 是内核和客户端自己占用的名字。
var reservedNodeNames = map[string]bool{
	"DIRECT": true, "REJECT": true, "REJECT-DROP": true, "PASS": true, "COMPATIBLE": true, "GLOBAL": true,
	localExitGroup: true, exitGuardGroupName: true, exitProbeGroupName: true, fastTrackGroupName: true, meshSocksProxyName: true,
}

// normalizeNode 检查并规整一个节点；协议参数是否正确由内核校验。
func normalizeNode(n proxyNode) (proxyNode, error) {
	name := strings.TrimSpace(n.str("name"))
	switch {
	case name == "":
		return nil, errors.New("节点没有名称")
	case len(name) > 120 || hasControlOrComma(name):
		return nil, fmt.Errorf("节点名称「%s」太长或含有逗号", name)
	case reservedNodeNames[name]:
		return nil, fmt.Errorf("「%s」是保留名称，请换一个", name)
	case n.str("type") == "" || strings.TrimSpace(n.str("server")) == "":
		return nil, fmt.Errorf("节点「%s」缺少类型或服务器地址", name)
	case containsString([]string{"direct", "reject", "dns"}, strings.ToLower(n.str("type"))):
		return nil, fmt.Errorf("「%s」不是代理节点", name)
	}
	port, err := parsePortValue(strings.TrimSpace(fmt.Sprint(n["port"])))
	if err != nil {
		return nil, fmt.Errorf("节点「%s」：%w", name, err)
	}
	n["name"], n["port"] = name, port
	n["server"] = strings.TrimSpace(n.str("server"))
	delete(n, "dialer-proxy") // 前置中转在家宽出口里设置；原配置引用的节点在这里不存在
	return n, nil
}

// addNodes 把新节点接到已有节点后面，重名时自动加序号。
func addNodes(cur, added []proxyNode) ([]proxyNode, error) {
	used := map[string]bool{}
	for _, n := range cur {
		used[n.str("name")] = true
	}
	out := append([]proxyNode(nil), cur...)
	for _, raw := range added {
		n, err := normalizeNode(raw)
		if err != nil {
			return nil, err
		}
		base := n.str("name")
		for i := 2; used[n.str("name")]; i++ {
			n["name"] = base + " " + strconv.Itoa(i)
		}
		used[n.str("name")] = true
		out = append(out, n)
	}
	if len(out) > maxLocalNodes {
		return nil, fmt.Errorf("最多保存 %d 个节点", maxLocalNodes)
	}
	return out, nil
}

// mergeLocalNodes 把自己的节点并进外部订阅：加到 proxies，并加进兜底规则用的选路组，界面上能直接选。
// 与订阅重名时给自己的节点加后缀，不动订阅里的引用。
func mergeLocalNodes(raw string, nodes []proxyNode) (string, error) {
	if len(nodes) == 0 {
		return raw, nil
	}
	root, err := expandProfileRoot(raw)
	if err != nil {
		return "", err
	}
	proxies, groups := yamlSection(root, "proxies"), yamlSection(root, "proxy-groups")
	taken := map[string]bool{}
	for _, sec := range []*yaml.Node{proxies, groups} {
		for _, p := range sec.Content {
			taken[yamlString(p, "name")] = true
		}
	}
	var names []*yaml.Node
	for _, n := range nodes {
		item := proxyNode{}
		for k, v := range n {
			item[k] = v
		}
		for taken[item.str("name")] {
			item["name"] = item.str("name") + "（自建）"
		}
		taken[item.str("name")] = true
		var node yaml.Node
		if err := node.Encode(map[string]any(item)); err != nil {
			return "", fmt.Errorf("节点「%s」无法写入配置: %w", n.str("name"), err)
		}
		proxies.Content = append(proxies.Content, &node)
		names = append(names, yamlScalar(item.str("name")))
	}
	if g := mainSelectGroup(root, groups); g != nil {
		list := yamlSection(g, "proxies")
		if len(list.Content) == 1 && list.Content[0].Value == "DIRECT" {
			list.Content = append(names, list.Content...) // 底稿里只有直连：自己的节点排前面，默认就走代理
		} else {
			list.Content = append(list.Content, names...) // 订阅的默认选择不变
		}
	}
	return encodeYAMLRoot(root)
}

// mainSelectGroup 找兜底规则指向的选路组；找不到时用第一个手动选择的组。
func mainSelectGroup(root, groups *yaml.Node) *yaml.Node {
	target := ""
	if rules := yamlValue(root, "rules"); rules != nil {
		for _, r := range rules.Content {
			if isRuleKind(r.Value, "MATCH") {
				_, target, _ = splitRuleTarget(r.Value)
				break
			}
		}
	}
	var first *yaml.Node
	for _, g := range groups.Content {
		if !strings.EqualFold(yamlString(g, "type"), "select") {
			continue
		}
		if yamlString(g, "name") == target {
			return g
		}
		if first == nil {
			first = g
		}
	}
	return first
}

// expandProfileRoot 解析订阅并展开锚点引用，返回顶层节点。
func expandProfileRoot(raw string) (*yaml.Node, error) {
	var doc yaml.Node
	if err := yaml.Unmarshal([]byte(strings.TrimPrefix(raw, "\ufeff")), &doc); err != nil {
		return nil, fmt.Errorf("订阅 YAML 解析失败: %w", err)
	}
	if doc.Kind != yaml.DocumentNode || len(doc.Content) != 1 {
		return nil, errors.New("订阅 YAML 内容为空")
	}
	root, err := (&yamlExpander{}).expand(doc.Content[0], 0) // 不展开的话，改一处会影响所有引用它的地方
	if err != nil {
		return nil, err
	}
	if root.Kind != yaml.MappingNode {
		return nil, errors.New("订阅内容不是有效的 Clash/Mihomo YAML 配置")
	}
	return root, nil
}

func encodeYAMLRoot(root *yaml.Node) (string, error) {
	var buf bytes.Buffer
	enc := yaml.NewEncoder(&buf)
	enc.SetIndent(2)
	if err := enc.Encode(root); err != nil {
		return "", fmt.Errorf("订阅 YAML 处理失败: %w", err)
	}
	_ = enc.Close()
	return buf.String(), nil
}

// withLocalNodes 把自己的节点并进外部订阅原文，所有生成外部订阅配置的地方都要经过它。
func (m *CoreManager) withLocalNodes(raw string) (string, error) {
	m.mu.Lock()
	nodes := m.cfg.LocalNodes
	m.mu.Unlock()
	return mergeLocalNodes(raw, nodes)
}

// applyActiveCustom 重新生成当前外部订阅的配置并热重载。失败时恢复磁盘上原来的配置；内存里的设置由调用方恢复。
func (m *CoreManager) applyActiveCustom(ctx context.Context) error {
	raw, err := m.activeCustomRaw()
	if err != nil {
		return err
	}
	prev, _ := os.ReadFile(m.configYAMLPath())
	merged, err := m.writeActiveProfileConfig(raw, true)
	if err == nil && m.IsRunning() {
		_, sc, rerr := clashRequest(ctx, m.controllerBaseURL(), m.secret, http.MethodPut, "/configs?force=true", map[string]string{"payload": merged}, 12*time.Second)
		if rerr != nil || sc < 200 || sc >= 300 {
			err = fmt.Errorf("热重载失败 (HTTP %d): %v", sc, rerr)
		}
	}
	if err != nil && len(prev) > 0 {
		if werr := m.writeConfigYAML(string(prev)); werr != nil {
			log.Printf("profiles: 恢复原配置失败: %v", werr)
		}
		if strings.Contains(string(prev), exitGuardGroupName) {
			m.detectSSFPAvailability(string(prev))
		}
	}
	return err
}

// setLocalNodes 换上新的节点列表并让当前外部订阅立即生效，失败时恢复。
func (m *CoreManager) setLocalNodes(ctx context.Context, next []proxyNode) error {
	m.mu.Lock()
	prev := m.cfg.LocalNodes
	m.cfg.LocalNodes = next
	custom := m.cfg.IsCustomProfileActive()
	m.mu.Unlock()
	if custom {
		if err := m.applyActiveCustom(ctx); err != nil {
			m.mu.Lock()
			m.cfg.LocalNodes = prev
			m.mu.Unlock()
			return err
		}
		if m.IsRunning() {
			m.syncTUNInterface(ctx)
			if m.exitGroupsManaged() {
				_ = m.reapplyExitGroups(ctx) // 重载会把选路组恢复成默认，抗指纹和熔断状态要重新套上
			}
		}
	}
	m.mu.Lock()
	snap := *m.cfg
	m.mu.Unlock()
	return saveConfig(m.cfgPath, &snap)
}

// AddLocalNodes 添加粘贴或手填的节点，返回新加的个数。没有在用外部订阅时，自动建一份只含自己节点的“我的节点”；
// 还没有任何线路可用的话顺便切过去，已经在用官方订阅的不打断。
func (m *CoreManager) AddLocalNodes(ctx context.Context, text string) (int, error) {
	added, err := parseNodes(text)
	if err != nil {
		return 0, err
	}
	m.nodesMu.Lock()
	defer m.nodesMu.Unlock()
	m.mu.Lock()
	cur, custom := m.cfg.LocalNodes, m.cfg.IsCustomProfileActive()
	hasProfile := len(m.cfg.CustomProfiles) > 0
	m.mu.Unlock()
	next, err := addNodes(cur, added)
	if err != nil {
		return 0, err
	}
	// 先单独校验：当前没在用外部订阅时，错误的节点要在这里就报出来，而不是等切换时。
	check, err := mergeLocalNodes(localNodesTemplate, next[len(cur):])
	if err == nil {
		err = m.checkCustomProfile("", check)
	}
	if err != nil {
		return 0, err
	}
	if err := m.setLocalNodes(ctx, next); err != nil {
		return 0, err
	}
	if !custom && !hasProfile {
		if _, err := m.ImportCustomProfile(ctx, localNodesProfileName, "", localNodesTemplate, !m.HasSmartRealmSubscription()); err != nil {
			return len(added), fmt.Errorf("节点已保存，但没能启动：%w", err)
		}
	}
	return len(added), nil
}

// DeleteLocalNode 删除一个自己的节点。正在当家宽出口或中转的不能删，否则那份订阅会无法生成配置。
func (m *CoreManager) DeleteLocalNode(ctx context.Context, name string) error {
	m.nodesMu.Lock()
	defer m.nodesMu.Unlock()
	m.mu.Lock()
	cur, profiles := m.cfg.LocalNodes, m.cfg.CustomProfiles
	m.mu.Unlock()
	next := make([]proxyNode, 0, len(cur))
	for _, n := range cur {
		if n.str("name") != name {
			next = append(next, n)
		}
	}
	if len(next) == len(cur) {
		return errors.New("没有这个节点")
	}
	for _, p := range profiles {
		le := p.LocalExit
		if le == nil || !le.Enabled {
			continue
		}
		for _, used := range []string{le.Node, le.Via} {
			if used != "" && strings.TrimRight(strings.ReplaceAll(used, "（自建）", ""), " ") == name {
				return fmt.Errorf("「%s」正在给订阅「%s」当家宽出口或中转，请先到安全页换掉", name, p.Name)
			}
		}
	}
	return m.setLocalNodes(ctx, next)
}

// LocalNodeView 是界面上显示的节点信息，不含密码。
type LocalNodeView struct {
	Name   string `json:"name"`
	Type   string `json:"type"`
	Server string `json:"server"`
}

func localNodeViews(nodes []proxyNode) []LocalNodeView {
	out := make([]LocalNodeView, 0, len(nodes))
	for _, n := range nodes {
		out = append(out, LocalNodeView{Name: n.str("name"), Type: n.str("type"), Server: n.str("server")})
	}
	return out
}
