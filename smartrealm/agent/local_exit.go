package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"strings"
	"time"

	"go.yaml.in/yaml/v3"
)

// 外部订阅下的“本机家宽出口”。
//
// 背景：分流、应用锁定、出口熔断原本只认灵域官方订阅里的 SmartRealm 组。别人下载客户端、导入自己的订阅后，
// 这些能力整页锁住。这里让用户从订阅里任选一个节点当固定家宽出口，客户端在本机给它生成同样的选路组，
// 之后复用灵域订阅的全部分流和熔断逻辑，不需要我们的订阅或服务器参与。
//
// 约束：
//   - 默认关闭（LocalExit 为 nil），关闭时外部订阅生成的配置与以前逐字一致。
//   - 只在本机生成配置，不上报任何数据。
//   - 出口 IP 可手填；留空时第一次探测成功后记下观测到的 IP，之后任何变化都立即熔断。

// LocalExitConfig 是用户自选的固定家宽出口。
type LocalExitConfig struct {
	Enabled bool `json:"enabled"`
	// Node 是外部订阅 proxies 里的节点名，作为 SmartRealm 组唯一的出口。
	Node string `json:"node,omitempty"`
	// ExpectedIP 是期望的出口 IPv4。留空表示还没确认，由第一次探测成功时自动记下。
	ExpectedIP string `json:"expectedIp,omitempty"`
}

// LocalExitActive 报告当前是否在外部订阅上启用了本机家宽出口。
// 官方订阅不看这一项：它的出口由订阅本身决定。
func (c *AgentConfig) LocalExitActive() bool {
	return c != nil && c.IsCustomProfileActive() && c.LocalExit != nil && c.LocalExit.Enabled && strings.TrimSpace(c.LocalExit.Node) != ""
}

// adoptLocalExitIP 在用户没填期望出口时，经已选节点探测一次，成功就把观测到的 IPv4 存为期望出口。
// 只在本机保存；失败不熔断（还没有可比较的基准），下一轮继续尝试。
func (m *CoreManager) adoptLocalExitIP(ctx context.Context) (string, bool) {
	pCtx, cancel := context.WithTimeout(ctx, exitProbeTimeout)
	ip, err := m.probeManagedExitIP(pCtx)
	cancel()
	if err != nil || net.ParseIP(ip).To4() == nil {
		return "", false
	}
	m.mu.Lock()
	if m.cfg.LocalExit == nil || !m.cfg.LocalExit.Enabled || strings.TrimSpace(m.cfg.LocalExit.ExpectedIP) != "" {
		m.mu.Unlock()
		return "", false
	}
	m.cfg.LocalExit.ExpectedIP = ip
	snap := *m.cfg
	m.mu.Unlock()
	_ = saveConfig(m.cfgPath, &snap)
	m.recordSecurityEvent("guard", "ok", "已记下固定家宽出口", fmt.Sprintf("经你选的节点测得出口 %s，之后出口变化会立即熔断；可在安全页改成手填值", ip))
	return ip, false
}

// localExitNode 返回外部订阅下生效的家宽节点名，没启用时为空。调用方持有 CoreManager.mu。
func (c *AgentConfig) localExitNode() string {
	if c.LocalExitActive() {
		return strings.TrimSpace(c.LocalExit.Node)
	}
	return ""
}

// effectiveExpectedExit 返回当前生效的期望出口 IP：外部订阅用本机设置，官方订阅用编译期写入的值。
func (c *AgentConfig) effectiveExpectedExit() string {
	if c != nil && c.IsCustomProfileActive() {
		if c.LocalExit != nil && c.LocalExit.Enabled {
			return strings.TrimSpace(c.LocalExit.ExpectedIP)
		}
		return ""
	}
	return strings.TrimSpace(expectedExit)
}

// validateLocalExit 校验用户提交的设置，返回规整后的副本。nil 表示关闭。
func validateLocalExit(in *LocalExitConfig, proxyNames []string) (*LocalExitConfig, error) {
	if in == nil || !in.Enabled {
		return nil, nil
	}
	out := &LocalExitConfig{Enabled: true, Node: strings.TrimSpace(in.Node), ExpectedIP: strings.TrimSpace(in.ExpectedIP)}
	if out.Node == "" {
		return nil, errors.New("请先选择一个节点作为固定家宽出口")
	}
	found := false
	for _, n := range proxyNames {
		found = found || n == out.Node
	}
	if !found {
		return nil, fmt.Errorf("订阅里没有名为「%s」的节点", out.Node)
	}
	if out.ExpectedIP != "" {
		ip := net.ParseIP(out.ExpectedIP)
		if ip == nil || ip.To4() == nil {
			return nil, errors.New("期望出口 IP 必须是 IPv4 地址，或留空由客户端自动检测")
		}
		out.ExpectedIP = ip.To4().String()
	}
	return out, nil
}

// listProxyNames 读出订阅 proxies 里的节点名，用于让用户挑选。
// 只认直接写在 proxies 里的节点；来自 proxy-providers 的节点要等内核拉取后才存在，这里看不到。
func listProxyNames(profileYAML string) []string {
	var doc struct {
		Proxies []struct {
			Name string `yaml:"name"`
		} `yaml:"proxies"`
	}
	if yaml.Unmarshal([]byte(strings.TrimPrefix(profileYAML, "\ufeff")), &doc) != nil {
		return nil
	}
	seen := make(map[string]struct{}, len(doc.Proxies))
	names := make([]string, 0, len(doc.Proxies))
	for _, p := range doc.Proxies {
		n := strings.TrimSpace(p.Name)
		if _, dup := seen[n]; n == "" || dup {
			continue
		}
		seen[n] = struct{}{}
		names = append(names, n)
	}
	return names
}

// injectLocalExitGroup 在已清理过的订阅里加入名为 SmartRealm 的选路组，只含用户选的节点。
// 组名沿用灵域订阅的名字，是为了让后面的托管配置生成器把它当作灵域订阅处理：
// 注入 SR-EXIT-GUARD / SR-EXIT-PROBE，把 ",SmartRealm" 规则改指熔断组。
// sanitizeCustomProfileYAML 的输出是块风格，proxy-groups 一定是顶层的一行。
func injectLocalExitGroup(profile, node string) string {
	quoted, _ := json.Marshal(node) // JSON 字符串同时是合法的 YAML 双引号串
	line := fmt.Sprintf("  - {name: SmartRealm, type: select, proxies: [%s]}", quoted)
	lines := strings.Split(profile, "\n")
	for i, l := range lines {
		if strings.TrimRight(l, " \t\r") == "proxy-groups:" {
			out := append(append(append([]string(nil), lines[:i+1]...), line), lines[i+1:]...)
			return strings.Join(out, "\n")
		}
	}
	// 订阅里没有选路组（只有节点和规则）：补一个完整的段。
	if !strings.HasSuffix(profile, "\n") {
		profile += "\n"
	}
	return profile + "proxy-groups:\n" + line + "\n"
}

// buildCustomMihomoYAML 生成外部订阅的最终配置。
// node 为空时与 buildUnmanagedCustomMihomoYAML 完全相同（老用户不受影响）；
// 不为空时把用户选的节点做成 SmartRealm 组，再交给托管配置生成器，得到与灵域订阅同样的分流和熔断规则。
func buildCustomMihomoYAML(raw, node, ctrlAddr, secret string, mixedPort int, tunEnable, allowLan, meshRoute bool, split RoutingSplitConfig, blocked bool) (string, error) {
	if strings.TrimSpace(node) == "" {
		return buildUnmanagedCustomMihomoYAML(raw, ctrlAddr, secret, mixedPort, tunEnable, allowLan)
	}
	profile, err := sanitizeCustomProfileYAML(raw)
	if err != nil {
		return "", err
	}
	if !containsString(listProxyNames(profile), node) {
		return "", fmt.Errorf("订阅里已经没有节点「%s」，请重新选择家宽出口", node)
	}
	return buildManagedMihomoYAMLFull(injectLocalExitGroup(profile, node), ctrlAddr, secret, mixedPort, tunEnable, allowLan, meshRoute, split, blocked), nil
}

func containsString(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}

// localExitSnapshot 给界面：当前设置，以及当前外部订阅里可选的节点。官方订阅下两者都为空。
func (m *CoreManager) localExitSnapshot() (*LocalExitConfig, []string) {
	m.mu.Lock()
	custom := m.cfg.IsCustomProfileActive()
	var cur *LocalExitConfig
	if m.cfg.LocalExit != nil {
		c := *m.cfg.LocalExit
		cur = &c
	}
	var path string
	if cp := m.cfg.ActiveCustomProfile(); cp != nil {
		path = m.customRawYAMLPath(cp.ID)
	}
	m.mu.Unlock()
	if !custom {
		return nil, nil
	}
	return cur, m.customProxyNames(path)
}

// customProxyNames 读出外部订阅原文里的节点名。读不到或解析失败返回 nil。
func (m *CoreManager) customProxyNames(rawPath string) []string {
	raw, err := os.ReadFile(rawPath)
	if err != nil {
		return nil
	}
	profile, err := sanitizeCustomProfileYAML(string(raw))
	if err != nil {
		return nil
	}
	return listProxyNames(profile)
}

// SetLocalExit 保存并立即生效“固定家宽出口”设置。流程与切换订阅一致：
// 先用新设置生成并校验配置，写盘、热重载，任何一步失败都恢复原设置，不留下半截状态。
// 换了节点或手填了不同的 IP 时，旧的熔断状态一并清掉，由下一轮探测重新判定。
func (m *CoreManager) SetLocalExit(ctx context.Context, in LocalExitConfig) error {
	// 不在这里持有 yamlMu：writeConfigYAML 自己会加锁，重复加会死锁（切换订阅同样如此）。
	m.mu.Lock()
	cp := m.cfg.ActiveCustomProfile()
	prev := m.cfg.LocalExit
	var path string
	if cp != nil {
		path = m.customRawYAMLPath(cp.ID)
	}
	m.mu.Unlock()
	if cp == nil {
		return errors.New("只有使用外部订阅时才需要自选家宽出口；官方订阅的出口由订阅决定")
	}
	next, err := validateLocalExit(&in, m.customProxyNames(path))
	if err != nil {
		return err
	}
	// 沿用已记下的 IP：用户没改节点、也没手填新值时，不要因为重新保存而丢掉基准。
	if next != nil && next.ExpectedIP == "" && prev != nil && prev.Node == next.Node {
		next.ExpectedIP = prev.ExpectedIP
	}

	m.mu.Lock()
	m.cfg.LocalExit = next
	m.mu.Unlock()
	rollBack := func() {
		m.mu.Lock()
		m.cfg.LocalExit = prev
		m.mu.Unlock()
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		rollBack()
		return fmt.Errorf("读取外部订阅配置失败: %w", err)
	}
	prevConfig, _ := os.ReadFile(m.configYAMLPath())
	merged, err := m.writeActiveProfileConfig(string(raw), true)
	if err == nil && m.IsRunning() {
		_, sc, rerr := clashRequest(ctx, m.controllerBaseURL(), m.secret, http.MethodPut, "/configs?force=true", map[string]string{"payload": merged}, 12*time.Second)
		if rerr != nil || sc < 200 || sc >= 300 {
			err = fmt.Errorf("热重载失败 (HTTP %d): %v", sc, rerr)
		}
	}
	if err != nil {
		rollBack()
		if len(prevConfig) > 0 {
			_ = m.writeConfigYAML(string(prevConfig))
		}
		return err
	}
	m.mu.Lock()
	snap := *m.cfg
	m.mu.Unlock()
	if err := saveConfig(m.cfgPath, &snap); err != nil {
		return err
	}
	invalidateCachedIPPure()
	if next == nil {
		m.recordSecurityEvent("guard", "ok", "已关闭本机固定家宽出口", "外部订阅恢复为不加任何分流规则")
	} else {
		m.recordSecurityEvent("guard", "ok", "已设置固定家宽出口", fmt.Sprintf("外部订阅节点「%s」作为固定家宽出口，分流与出口熔断已启用", next.Node))
	}
	return nil
}
