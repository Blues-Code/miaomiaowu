package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"time"

	"go.yaml.in/yaml/v3"
)

// 外部订阅下的“本机家宽出口”。
//
// 用户从自己的订阅里选一个节点当固定家宽出口，客户端在本机给它生成 SmartRealm 组，
// 之后复用官方订阅的分流、应用锁定和熔断逻辑，不需要我们的订阅或服务器。
//
// 约束：
//   - 默认关闭，关闭时外部订阅生成的配置与以前逐字一致。
//   - 设置不上报；查询出口 IP 时会经该节点访问公共查询站点（managedExitIPProbeEndpoints）。
//   - 全局家宽模式下，订阅里所有走代理的规则都改走家宽，只保留直连和拦截，否则命中这些规则的网站会漏出去。
//   - 智能分流模式下，订阅规则原样保留，兜底也走订阅原来的线路；锁定的应用和域名走家宽。

const localExitGroup = "SmartRealm"

// LocalExitConfig 是用户自选的固定家宽出口。
type LocalExitConfig struct {
	Enabled bool `json:"enabled"`
	// Node 是外部订阅 proxies 里的节点名，作为 SmartRealm 组唯一的出口。
	Node string `json:"node,omitempty"`
	// Via 是可选的前置中转节点：先连它，再由它连到家宽节点。
	Via string `json:"via,omitempty"`
	// ExpectedIP 是期望的出口 IPv4。留空表示还没确认，由第一次探测成功时自动记下。
	ExpectedIP string `json:"expectedIp,omitempty"`
}

// localExitProfile 是处理好、可以交给托管配置生成器的外部订阅。
type localExitProfile struct {
	yaml string
	// dailyRoute 是订阅兜底规则原来的去向，智能分流时作为 SR-FAST 的唯一成员：用户在自己订阅里怎么选，日常线路就怎么走。
	dailyRoute string
}

// activeLocalExit 返回当前外部订阅生效的家宽出口；官方订阅、没设或已关闭时为 nil。调用方持有 CoreManager.mu。
func (c *AgentConfig) activeLocalExit() *LocalExitConfig {
	cp := c.ActiveCustomProfile()
	if cp == nil || cp.LocalExit == nil || !cp.LocalExit.Enabled || cp.LocalExit.Node == "" {
		return nil
	}
	return cp.LocalExit
}

// effectiveExpectedExit 返回当前的期望出口 IP：外部订阅用本机设置，官方订阅用编译期写入的值。
func (c *AgentConfig) effectiveExpectedExit() string {
	if !c.IsCustomProfileActive() {
		return strings.TrimSpace(expectedExit)
	}
	if le := c.activeLocalExit(); le != nil {
		return le.ExpectedIP
	}
	return ""
}

// setLocalExit 改写某份订阅的设置。切片整体换新：别处可能还拿着旧切片在写配置文件。调用方持有 CoreManager.mu。
func (c *AgentConfig) setLocalExit(profileID string, le *LocalExitConfig) {
	next := append([]SubscriptionProfile(nil), c.CustomProfiles...)
	for i := range next {
		if next[i].ID == profileID {
			next[i].LocalExit = le
		}
	}
	c.CustomProfiles = next
}

func (m *CoreManager) mixedPort() int {
	if m.proxyPort != 0 {
		return m.proxyPort
	}
	return managedMixedPort
}

// exitGroupsManaged 报告当前配置里有没有熔断组：官方订阅总有，外部订阅要用户选了家宽出口才有。
func (m *CoreManager) exitGroupsManaged() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return !m.cfg.IsCustomProfileActive() || m.cfg.activeLocalExit() != nil
}

// activeLocalExit 返回生效的家宽出口和对应的订阅原文；没启用时返回 nil。
func (m *CoreManager) activeLocalExit() (*LocalExitConfig, string, error) {
	m.mu.Lock()
	le := m.cfg.activeLocalExit()
	cp := m.cfg.ActiveCustomProfile()
	m.mu.Unlock()
	if le == nil {
		return nil, "", nil
	}
	raw, err := os.ReadFile(m.customRawYAMLPath(cp.ID))
	if err != nil {
		return nil, "", fmt.Errorf("读取外部订阅配置失败: %w", err)
	}
	return le, string(raw), nil
}

// activeCustomRaw 读当前外部订阅的原文。
func (m *CoreManager) activeCustomRaw() (string, error) {
	m.mu.Lock()
	cp := m.cfg.ActiveCustomProfile()
	m.mu.Unlock()
	if cp == nil {
		return "", errors.New("没有正在使用的外部订阅")
	}
	raw, err := os.ReadFile(m.customRawYAMLPath(cp.ID))
	if err != nil {
		return "", fmt.Errorf("读取外部订阅配置失败: %w", err)
	}
	return string(raw), nil
}

// validateLocalExit 校验用户提交的设置，返回规整后的副本。nil 表示关闭。
func validateLocalExit(in LocalExitConfig, proxyNames []string) (*LocalExitConfig, error) {
	if !in.Enabled {
		return nil, nil
	}
	out := &LocalExitConfig{Enabled: true, Node: in.Node, Via: in.Via, ExpectedIP: strings.TrimSpace(in.ExpectedIP)}
	known := map[string]bool{}
	for _, n := range proxyNames {
		known[n] = true
	}
	switch {
	case out.Node == "":
		return nil, errors.New("请先选择一个节点作为固定家宽出口")
	case !known[out.Node]:
		return nil, fmt.Errorf("订阅里没有名为「%s」的节点", out.Node)
	case out.Via == out.Node:
		return nil, errors.New("前置中转不能和家宽出口是同一个节点")
	case out.Via != "" && !known[out.Via]:
		return nil, fmt.Errorf("订阅里没有名为「%s」的节点", out.Via)
	}
	if out.ExpectedIP != "" {
		ip := net.ParseIP(out.ExpectedIP).To4()
		if ip == nil {
			return nil, errors.New("期望出口 IP 必须是 IPv4 地址，或留空由客户端自动检测")
		}
		out.ExpectedIP = ip.String()
	}
	return out, nil
}

func yamlValue(n *yaml.Node, key string) *yaml.Node {
	if n == nil || n.Kind != yaml.MappingNode {
		return nil
	}
	for i := 0; i+1 < len(n.Content); i += 2 {
		if n.Content[i].Value == key {
			return n.Content[i+1]
		}
	}
	return nil
}

func yamlString(n *yaml.Node, key string) string {
	if v := yamlValue(n, key); v != nil && v.Kind == yaml.ScalarNode {
		return v.Value
	}
	return ""
}

func yamlScalar(v string) *yaml.Node {
	return &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: v}
}

func setYAMLValue(n *yaml.Node, key string, v *yaml.Node) {
	for i := 0; i+1 < len(n.Content); i += 2 {
		if n.Content[i].Value == key {
			n.Content[i+1] = v
			return
		}
	}
	n.Content = append(n.Content, yamlScalar(key), v)
}

// yamlSection 取顶层的一段列表并改成块风格：托管配置生成器按行插入内容，写在一行里的列表它认不出来。
func yamlSection(root *yaml.Node, key string) *yaml.Node {
	v := yamlValue(root, key)
	if v == nil || v.Kind != yaml.SequenceNode {
		v = &yaml.Node{Kind: yaml.SequenceNode, Tag: "!!seq"}
		setYAMLValue(root, key, v)
	}
	v.Style = 0
	return v
}

// listProxyNames 读出订阅 proxies 里的节点名，用于让用户挑选。
// 来自 proxy-providers 的节点要等内核拉取后才存在，这里看不到。
func listProxyNames(profileYAML string) []string {
	var doc yaml.Node
	if yaml.Unmarshal([]byte(profileYAML), &doc) != nil || len(doc.Content) == 0 {
		return nil
	}
	var names []string
	if list := yamlValue(doc.Content[0], "proxies"); list != nil {
		for _, p := range list.Content {
			if n := yamlString(p, "name"); n != "" {
				names = append(names, n)
			}
		}
	}
	return names
}

// ruleTargets 判断外部订阅里每条规则的去向在全局家宽模式下该变成什么。
type ruleTargets struct {
	groups  map[string]*yaml.Node
	proxies map[string]string // 节点名 -> 类型
}

// terminal 顺着选路组的默认选项（第一个成员）找到底：直连、拦截类保留，其余一律进熔断组。
// 直接指向熔断组而不是 SmartRealm：生成器只改写 rules 段，子规则里的 SmartRealm 会绕过熔断。
// 直接写成 DIRECT 而不保留组名，用户之后在组里切到别的节点也不会漏出去。
func (t ruleTargets) terminal(name string, depth int) string {
	switch up := strings.ToUpper(name); up {
	case "DIRECT", "REJECT", "REJECT-DROP", "PASS":
		return up
	}
	switch t.proxies[name] {
	case "direct":
		return "DIRECT"
	case "reject":
		return "REJECT"
	case "dns": // 只把 DNS 查询交给内核，不出网
		return name
	}
	g := t.groups[name]
	if g == nil || depth > 16 || strings.ToLower(yamlString(g, "type")) != "select" {
		return exitGuardGroupName
	}
	if list := yamlValue(g, "proxies"); list != nil && len(list.Content) > 0 {
		return t.terminal(list.Content[0].Value, depth+1)
	}
	return exitGuardGroupName
}

// splitRuleTarget 把一条规则拆成“条件、去向、附加选项”。去向之后只可能有 no-resolve / src 两种选项，
// 从右往左取，条件里带逗号的正则和逻辑规则也不会拆错。
func splitRuleTarget(rule string) (head, target, opts string) {
	rest := strings.TrimSpace(rule)
	for {
		i := strings.LastIndex(rest, ",")
		if i < 0 {
			return "", "", ""
		}
		last := strings.TrimSpace(rest[i+1:])
		if low := strings.ToLower(last); low == "no-resolve" || low == "src" {
			opts = "," + last + opts
			rest = rest[:i]
			continue
		}
		return rest[:i], last, opts
	}
}

func isRuleKind(rule, kind string) bool {
	head, _, _ := strings.Cut(rule, ",")
	return strings.EqualFold(strings.TrimSpace(head), kind)
}

// lockRules 把一段规则里走代理的去向全部改成家宽。
func (t ruleTargets) lockRules(rules *yaml.Node) {
	for i, r := range rules.Content {
		if r.Kind != yaml.ScalarNode || isRuleKind(r.Value, "SUB-RULE") { // SUB-RULE 的去向是子规则名，子规则自己会被处理
			continue
		}
		if head, target, opts := splitRuleTarget(r.Value); target != "" {
			rules.Content[i] = yamlScalar(head + "," + t.terminal(target, 0) + opts)
		}
	}
}

// prepareLocalExitProfile 把外部订阅改造成托管配置生成器能处理的样子。global 表示全局家宽模式。
func prepareLocalExitProfile(raw string, le *LocalExitConfig, global bool) (*localExitProfile, error) {
	profile, err := sanitizeCustomProfileYAML(raw)
	if err != nil {
		return nil, err
	}
	var doc yaml.Node
	if err := yaml.Unmarshal([]byte(profile), &doc); err != nil {
		return nil, fmt.Errorf("订阅 YAML 解析失败: %w", err)
	}
	root := doc.Content[0]
	// 订阅写成 global / direct 时内核会跳过全部规则，家宽锁定形同虚设。
	setYAMLValue(root, "mode", yamlScalar("rule"))

	proxies, groups := yamlSection(root, "proxies"), yamlSection(root, "proxy-groups")
	t := ruleTargets{groups: map[string]*yaml.Node{}, proxies: map[string]string{}}
	byName := map[string]*yaml.Node{}
	for _, p := range proxies.Content {
		name := yamlString(p, "name")
		byName[name] = p
		t.proxies[name] = strings.ToLower(yamlString(p, "type"))
	}
	for _, g := range groups.Content {
		t.groups[yamlString(g, "name")] = g
	}
	for _, name := range []string{localExitGroup, exitGuardGroupName, exitProbeGroupName, fastTrackGroupName, meshSocksProxyName} {
		if byName[name] != nil || t.groups[name] != nil {
			return nil, fmt.Errorf("订阅里已有名为「%s」的节点或分组，与客户端自己的名字冲突，请改名后再启用", name)
		}
	}
	home := byName[le.Node]
	if home == nil {
		return nil, fmt.Errorf("订阅里已经没有节点「%s」，请重新选择家宽出口", le.Node)
	}
	switch t.proxies[le.Node] {
	case "direct", "reject", "dns":
		return nil, fmt.Errorf("「%s」不是代理节点，不能当家宽出口", le.Node)
	}
	if le.Via != "" {
		if byName[le.Via] == nil {
			return nil, fmt.Errorf("订阅里已经没有节点「%s」，请重新选择前置中转", le.Via)
		}
		if yamlString(byName[le.Via], "dialer-proxy") != "" {
			return nil, fmt.Errorf("「%s」自己已经有前置中转，不能再当前置中转", le.Via)
		}
		setYAMLValue(home, "dialer-proxy", yamlScalar(le.Via))
	}
	groups.Content = append([]*yaml.Node{{Kind: yaml.MappingNode, Tag: "!!map", Content: []*yaml.Node{
		yamlScalar("name"), yamlScalar(localExitGroup),
		yamlScalar("type"), yamlScalar("select"),
		yamlScalar("proxies"), {Kind: yaml.SequenceNode, Tag: "!!seq", Content: []*yaml.Node{yamlScalar(le.Node)}},
	}}}, groups.Content...)

	// 兜底规则：没有的话内核默认直连，必须补上，由生成器改指家宽或极速线路。它后面的规则不会命中，一并去掉。
	rules := yamlSection(root, "rules")
	daily := "DIRECT"
	for i, r := range rules.Content {
		if isRuleKind(r.Value, "MATCH") {
			if _, target, _ := splitRuleTarget(r.Value); target != "" {
				daily = target
			}
			rules.Content = rules.Content[:i]
			break
		}
	}
	if global {
		t.lockRules(rules)
		if subs := yamlValue(root, "sub-rules"); subs != nil && subs.Kind == yaml.MappingNode {
			for i := 1; i < len(subs.Content); i += 2 {
				t.lockRules(subs.Content[i])
			}
		}
	}
	rules.Content = append(rules.Content, yamlScalar("MATCH,"+localExitGroup))

	var buf bytes.Buffer
	enc := yaml.NewEncoder(&buf)
	enc.SetIndent(2)
	if err := enc.Encode(root); err != nil {
		return nil, fmt.Errorf("订阅 YAML 处理失败: %w", err)
	}
	_ = enc.Close()
	return &localExitProfile{yaml: buf.String(), dailyRoute: daily}, nil
}

// buildLocalGlobalRuleLines 是外部订阅全局模式的注入规则：与智能分流相同，只去掉“极速”应用，保证海外流量都走家宽。
func buildLocalGlobalRuleLines(split RoutingSplitConfig) []string {
	apps := make([]AppRouteRule, 0, len(split.AppRules))
	for _, r := range split.AppRules {
		if r.Policy != "fast" {
			apps = append(apps, r)
		}
	}
	split.AppRules = apps
	split.Mode = "global"
	return buildSmartSplitRuleLines(split)
}

// buildCustomMihomoYAML 生成外部订阅的最终配置。le 为 nil 且没有用户规则时与 buildUnmanagedCustomMihomoYAML 完全相同。
func buildCustomMihomoYAML(raw string, le *LocalExitConfig, ctrlAddr, secret string, mixedPort int, tunEnable, allowLan, meshRoute bool, split RoutingSplitConfig, blocked bool) (string, error) {
	if le == nil {
		var err error
		if raw, err = applyLocalRulesToRaw(raw, split.LocalRules); err != nil {
			return "", err
		}
		return buildUnmanagedCustomMihomoYAML(raw, ctrlAddr, secret, mixedPort, tunEnable, allowLan)
	}
	p, err := prepareLocalExitProfile(raw, le, normalizeSplitMode(split.Mode) != "smart")
	if err != nil {
		return "", err
	}
	return buildManagedMihomoYAMLFor(p, p.yaml, ctrlAddr, secret, mixedPort, tunEnable, allowLan, meshRoute, split, blocked), nil
}

// adoptLocalExitIP 在用户没填期望出口时，经已选节点探测一次，成功就把观测到的 IPv4 存为期望出口。
// 失败不熔断（还没有可比较的基准），下一轮继续尝试。
func (m *CoreManager) adoptLocalExitIP(ctx context.Context, probed LocalExitConfig) (string, bool) {
	pCtx, cancel := context.WithTimeout(ctx, exitProbeTimeout)
	ip, err := m.probeManagedExitIP(pCtx)
	cancel()
	if err != nil || net.ParseIP(ip).To4() == nil {
		return "", false
	}
	m.mu.Lock()
	cur := m.cfg.activeLocalExit()
	if cur == nil || *cur != probed { // 探测期间用户换了节点，这个结果不能当新节点的基准
		m.mu.Unlock()
		return "", false
	}
	probed.ExpectedIP = ip
	m.cfg.setLocalExit(m.cfg.EffectiveProfileID(), &probed)
	m.exitGuardLastIP = ip
	m.exitGuardLastAt = time.Now().Unix()
	snap := *m.cfg
	m.mu.Unlock()
	if err := saveConfig(m.cfgPath, &snap); err != nil {
		log.Printf("local-exit: 保存期望出口失败: %v", err)
	}
	m.recordSecurityEvent("guard", "ok", "已记下固定家宽出口", fmt.Sprintf("经你选的节点测得出口 %s，之后出口变化会立即熔断", ip))
	return ip, false
}

// localExitSnapshot 给界面：当前设置，以及当前外部订阅里可选的节点。官方订阅下两者都为空。
func (m *CoreManager) localExitSnapshot() (*LocalExitConfig, []string) {
	m.mu.Lock()
	cp := m.cfg.ActiveCustomProfile()
	m.mu.Unlock()
	if cp == nil {
		return nil, nil
	}
	return cp.LocalExit, m.customProxyNames(cp.ID)
}

func (m *CoreManager) customProxyNames(profileID string) []string {
	raw, err := os.ReadFile(m.customRawYAMLPath(profileID))
	if err != nil {
		return nil
	}
	return listProxyNames(string(raw))
}

// SetLocalExit 保存并立即生效“固定家宽出口”设置。先用新设置生成并校验配置，再写盘、热重载；
// 任何一步失败都恢复原设置，不留下半截状态。
func (m *CoreManager) SetLocalExit(ctx context.Context, in LocalExitConfig) error {
	m.mu.Lock()
	cp := m.cfg.ActiveCustomProfile()
	wasBlocked, wasReason := m.exitGuardBlocked, m.exitGuardReason
	m.mu.Unlock()
	if cp == nil {
		return errors.New("只有使用外部订阅时才需要自选家宽出口；官方订阅的出口由订阅决定")
	}
	next, err := validateLocalExit(in, m.customProxyNames(cp.ID))
	if err != nil {
		return err
	}
	raw, err := os.ReadFile(m.customRawYAMLPath(cp.ID))
	if err != nil {
		return fmt.Errorf("读取外部订阅配置失败: %w", err)
	}
	prevConfig, _ := os.ReadFile(m.configYAMLPath())

	// 新设置要重新判定，旧的熔断状态不能带过去；失败时连同它一起恢复。
	apply := func(le *LocalExitConfig, blocked bool, reason string) {
		m.mu.Lock()
		m.cfg.setLocalExit(cp.ID, le)
		m.exitGuardBlocked, m.exitGuardReason, m.exitOutage = blocked, reason, exitOutage{}
		m.mu.Unlock()
	}
	apply(next, false, "")
	merged, err := m.writeActiveProfileConfig(string(raw), true)
	if err == nil && m.IsRunning() {
		_, sc, rerr := clashRequest(ctx, m.controllerBaseURL(), m.secret, http.MethodPut, "/configs?force=true", map[string]string{"payload": merged}, 12*time.Second)
		if rerr != nil || sc < 200 || sc >= 300 {
			err = fmt.Errorf("热重载失败 (HTTP %d): %v", sc, rerr)
		}
	}
	if err != nil {
		apply(cp.LocalExit, wasBlocked, wasReason)
		if len(prevConfig) > 0 {
			if werr := m.writeConfigYAML(string(prevConfig)); werr != nil {
				log.Printf("local-exit: 恢复原配置失败: %v", werr)
			}
			m.detectSSFPAvailability(string(prevConfig))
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
	if m.IsRunning() {
		m.syncTUNInterface(ctx)
		if next != nil {
			_ = m.reapplyExitGroups(ctx)
		}
		m.severProxiedConnections(ctx)
	}
	if next == nil {
		m.recordSecurityEvent("guard", "ok", "已关闭本机固定家宽出口", "外部订阅恢复为不加任何分流规则")
		return nil
	}
	m.recordSecurityEvent("guard", "ok", "已设置固定家宽出口", fmt.Sprintf("外部订阅节点「%s」作为固定家宽出口，分流与出口熔断已启用", next.Node))
	if m.IsRunning() { // 手填的 IP 对不上要马上断开，不等下一轮检测
		go m.TriggerExitGuardProbe(context.WithoutCancel(ctx))
	}
	return nil
}

// severProxiedConnections 切断换出口之前建立的连接，否则它们会一直从旧节点出去。
// 组网（SSH、远程桌面）、局域网和出口探测不切。
func (m *CoreManager) severProxiedConnections(ctx context.Context) {
	var list struct {
		Connections []struct {
			ID     string   `json:"id"`
			Chains   []string `json:"chains"`
			Metadata struct {
				Host          string `json:"host"`
				DestinationIP string `json:"destinationIP"`
			} `json:"metadata"`
		} `json:"connections"`
	}
	raw, code, err := clashRequest(ctx, m.controllerBaseURL(), m.secret, http.MethodGet, "/connections", nil, 3*time.Second)
	if err != nil || code != http.StatusOK || json.Unmarshal(raw, &list) != nil {
		log.Printf("local-exit: 读取旧连接失败 (HTTP %d): %v", code, err)
		return
	}
	for _, c := range list.Connections {
		keep := isLocalOrPrivateDest(c.Metadata.Host, c.Metadata.DestinationIP)
		for _, ch := range c.Chains {
			keep = keep || ch == meshSocksProxyName || ch == exitProbeGroupName
		}
		if !keep {
			_, _, _ = clashRequest(ctx, m.controllerBaseURL(), m.secret, http.MethodDelete, "/connections/"+c.ID, nil, 2*time.Second)
		}
	}
}
