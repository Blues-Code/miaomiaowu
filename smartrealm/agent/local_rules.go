package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log"
	"net/netip"
	"strings"

	"go.yaml.in/yaml/v3"
)

// 用户自己写的分流规则：按域名、关键词、IP 或应用指定去向，自上而下命中第一条。
//
// 约束：
//   - 位置固定在内置高信任域名之后、直连白名单和其他名单之前（docs/routing-rules.md）。想让 AI、风控域名换出口，
//     只能先整组关闭对应的内置名单，不能靠一条规则悄悄绕过。
//   - 没有规则、也没关闭名单时，生成的配置与以前逐字一致。
//   - 只存在本机，不上报；保存只和本机内核通信，断网也能用。
//   - 写错的规则报错并整体不保存，不能悄悄丢掉一条，让用户以为生效了。

// 规则的匹配方式。
const (
	localRuleDomain  = "domain"  // 域名及其子域名
	localRuleKeyword = "keyword" // 域名里包含某段文字
	localRuleIP      = "ip"      // 目标 IPv4 地址或网段
	localRuleApp     = "app"     // 应用名或路径
)

const maxLocalRules = 200

// riskTelemetryGroupID 是风控、埋点域名（builtinRiskTelemetrySuffixes）作为一组关闭时用的 ID。
const riskTelemetryGroupID = "risk-telemetry"

// LocalRule 是一条用户规则。
type LocalRule struct {
	ID       string `json:"id"`
	Kind     string `json:"kind"`
	Value    string `json:"value"`
	Target   string `json:"target"` // guard 固定家宽 | fast 日常线路 | direct 直连 | reject 拦截
	Disabled bool   `json:"disabled,omitempty"`
}

// localRuleTargets 是规则可用的去向。
var localRuleTargets = map[string]bool{"guard": true, "fast": true, "direct": true, "reject": true}

func (r LocalRule) asApp() AppRouteRule {
	return AppRouteRule{Name: r.Value, Match: r.Value, Policy: "guard"}
}

// localRuleNormalizers 按匹配方式检查并规整填写的内容，错误信息直接给用户看。
var localRuleNormalizers = map[string]func(string) (string, error){
	localRuleDomain: func(v string) (string, error) {
		if d := sanitizeDomainEntry(v); d != "" {
			return d, nil
		}
		return "", errors.New("不是有效的域名，例如 example.com")
	},
	localRuleKeyword: func(v string) (string, error) {
		v = strings.ToLower(strings.TrimSpace(v))
		if len(v) < 2 || len(v) > 64 || strings.IndexFunc(v, func(r rune) bool {
			return !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '-' || r == '.' || r == '_')
		}) >= 0 {
			return "", errors.New("关键词只能用字母、数字、点和横线，至少 2 个字符")
		}
		return v, nil
	},
	localRuleIP: normalizeLocalRuleIP,
	localRuleApp: func(v string) (string, error) {
		apps := sanitizeAppRules([]AppRouteRule{{Match: v, Policy: "guard"}})
		if len(apps) == 0 {
			return "", errors.New("请填写应用名或完整路径，不能包含逗号")
		}
		return apps[0].Match, nil
	},
}

func normalizeLocalRuleIP(v string) (string, error) {
	v = strings.TrimSpace(v)
	p, err := netip.ParsePrefix(v)
	if err != nil {
		addr, aerr := netip.ParseAddr(v)
		if aerr != nil {
			return "", errors.New("不是有效的 IP 或网段，例如 1.2.3.4 或 1.2.3.0/24")
		}
		p = netip.PrefixFrom(addr, addr.BitLen())
	}
	if !p.Addr().Is4() {
		return "", errors.New("只支持 IPv4；客户端会拦截 IPv6，防止泄露真实地址")
	}
	p = p.Masked()
	for _, cidr := range append([]string{"100.64.0.0/10"}, managedLanDirectCIDRs...) {
		if n := netip.MustParsePrefix(cidr); n.Bits() <= p.Bits() && n.Contains(p.Addr()) {
			return "", errors.New("局域网和组网地址有固定走法，不能用规则改")
		}
	}
	return p.String(), nil
}

// normalizeLocalRule 只检查这一条本身写得对不对。
func normalizeLocalRule(r LocalRule) (LocalRule, error) {
	norm := localRuleNormalizers[r.Kind]
	if norm == nil {
		return r, errors.New("不支持的匹配方式")
	}
	if !localRuleTargets[r.Target] {
		return r, errors.New("请选择去向")
	}
	v, err := norm(r.Value)
	if err != nil {
		return r, err
	}
	r.Value = v
	r.ID = r.Kind + ":" + strings.ToLower(v)
	return r, nil
}

// validateLocalRules 检查整份规则：除了每条自身，还要保证它真的能生效。off 是同时要关闭的内置名单。
func validateLocalRules(rules []LocalRule, off []string) ([]LocalRule, error) {
	if len(rules) > maxLocalRules {
		return nil, fmt.Errorf("最多 %d 条规则，现在有 %d 条", maxLocalRules, len(rules))
	}
	out := make([]LocalRule, 0, len(rules))
	seen := map[string]int{}
	for i, raw := range rules {
		r, err := normalizeLocalRule(raw)
		if err == nil {
			err = localRuleConflict(r, off)
		}
		if first, dup := seen[r.ID]; err == nil && dup {
			err = fmt.Errorf("和第 %d 条重复", first)
		}
		if err != nil {
			return nil, fmt.Errorf("第 %d 条「%s」：%w", i+1, strings.TrimSpace(raw.Value), err)
		}
		seen[r.ID] = i + 1
		out = append(out, r)
	}
	return out, nil
}

// localRuleConflict 找出会被更高层规则挡住、写了也不生效的规则。
func localRuleConflict(r LocalRule, off []string) error {
	switch {
	case r.Kind == localRuleDomain && isMeshInfraHost(r.Value):
		return errors.New("这是组网服务器，固定直连，不能用规则改")
	case r.Kind == localRuleDomain && r.Target != "guard" && isAlwaysGuardedDomain(r.Value, off...):
		return fmt.Errorf("它在内置名单「%s」里，固定走家宽；要改去向请先关闭这份名单", builtinGroupLabel(r.Value, off))
	case r.Kind == localRuleApp && r.Target != "guard" && (isCoreAIAppRule(r.asApp())):
		return errors.New("AI 应用由应用锁定单独管理，请在应用列表里改")
	}
	return nil
}

// builtinGroupLabel 返回域名所在的、仍启用的内置名单名称。
func builtinGroupLabel(host string, off []string) string {
	for _, g := range activeBuiltinGroups(off) {
		if matchDomainSuffixList(host, g.Domains) {
			return g.Label
		}
	}
	return "风控与埋点"
}

// activeBuiltinGroups 返回没被用户关闭的内置高信任名单。
func activeBuiltinGroups(off []string) []BuiltinDomainGroup {
	if len(off) == 0 {
		return builtinHighTrustDomainGroups
	}
	out := make([]BuiltinDomainGroup, 0, len(builtinHighTrustDomainGroups))
	for _, g := range builtinHighTrustDomainGroups {
		if !containsString(off, g.ID) {
			out = append(out, g)
		}
	}
	return out
}

// activeRiskSuffixes 返回仍启用的风控、埋点域名。
func activeRiskSuffixes(off []string) []string {
	if containsString(off, riskTelemetryGroupID) {
		return nil
	}
	return builtinRiskTelemetrySuffixes
}

func containsString(list []string, v string) bool {
	for _, s := range list {
		if s == v {
			return true
		}
	}
	return false
}

// sanitizeDisabledGroups 只留下认识的名单 ID，按固定顺序去重。
func sanitizeDisabledGroups(list []string) []string {
	var out []string
	for _, g := range builtinHighTrustDomainGroups {
		if containsString(list, g.ID) {
			out = append(out, g.ID)
		}
	}
	if containsString(list, riskTelemetryGroupID) {
		out = append(out, riskTelemetryGroupID)
	}
	return out
}

// loadLocalRules 读取已保存的规则。设置文件被手工改坏时去掉那一条，免得内核起不来。
func loadLocalRules(list []LocalRule) []LocalRule {
	var out []LocalRule
	for _, raw := range list {
		r, err := normalizeLocalRule(raw)
		if err != nil {
			log.Printf("local-rules: 忽略无效规则 %s %q: %v", raw.Kind, raw.Value, err)
			continue
		}
		out = append(out, r)
	}
	return out
}

func enabledLocalRules(list []LocalRule) []LocalRule {
	var out []LocalRule
	for _, r := range list {
		if !r.Disabled {
			out = append(out, r)
		}
	}
	return out
}

// matcher 返回内核规则里“类型,内容”这一段。
func (r LocalRule) matcher() string {
	switch r.Kind {
	case localRuleDomain:
		return "DOMAIN-SUFFIX," + r.Value
	case localRuleKeyword:
		return "DOMAIN-KEYWORD," + r.Value
	case localRuleIP:
		return "IP-CIDR," + r.Value
	default:
		return buildMihomoAppMatcher(sanitizeAppRules([]AppRouteRule{r.asApp()})[0])
	}
}

// contents 生成这条规则对应的内核规则（不含列表符号）。targets 把去向换成当前配置里的组名。
func (r LocalRule) contents(targets map[string]string) []string {
	m, target := r.matcher(), targets[r.Target]
	if r.Kind == localRuleIP {
		// no-resolve：只匹配直接访问这个 IP 的连接。不加的话，后面每个域名都要先在本地解析一次，既慢又泄露访问记录。
		return []string{m + "," + target + ",no-resolve"}
	}
	var out []string
	if target == exitGuardGroupName {
		// 与内置名单一致：先拒绝 QUIC，让应用退回 TCP，抗指纹通道才能处理。
		out = append(out, "AND,((NETWORK,UDP),(DST-PORT,443),("+m+")),REJECT")
	}
	return append(out, m+","+target)
}

// buildLocalRuleLines 生成插入托管配置的规则。没有极速线路的全局模式下，“日常线路”就是固定家宽。
func buildLocalRuleLines(split RoutingSplitConfig) []string {
	targets := map[string]string{"guard": exitGuardGroupName, "fast": exitGuardGroupName, "direct": "DIRECT", "reject": "REJECT"}
	if split.Mode == "smart" {
		targets["fast"] = fastTrackGroupName
	}
	var out []string
	for _, r := range enabledLocalRules(split.LocalRules) {
		for _, c := range r.contents(targets) {
			out = append(out, "  - "+yamlSingleQuote(c)+" "+splitRuleMarker)
		}
	}
	return out
}

// buildBuiltinGuardLines 生成仍启用的内置高信任域名规则。
func buildBuiltinGuardLines(off []string) []string {
	var out []string
	for _, g := range activeBuiltinGroups(off) {
		for _, d := range g.Domains {
			if d = sanitizeDomainEntry(d); d != "" {
				out = append(out, guardedDomainRuleLines(d)...)
			}
		}
	}
	return out
}

// applyLocalRulesToRaw 把规则加到没选家宽出口的外部订阅最前面，返回新的订阅内容；没有启用的规则时原样返回。
// 这种订阅没有我们的组：“日常线路”用订阅兜底规则的去向，“固定家宽”没有出口可走，一律拦截，不能悄悄换成别的线路。
func applyLocalRulesToRaw(raw string, rules []LocalRule) (string, error) {
	rules = enabledLocalRules(rules)
	if len(rules) == 0 {
		return raw, nil
	}
	// 这里只插入规则，顶层字段过滤等清理由随后的 sanitizeCustomProfileYAML 统一做。
	var doc yaml.Node
	if err := yaml.Unmarshal([]byte(strings.TrimPrefix(raw, "\ufeff")), &doc); err != nil {
		return "", fmt.Errorf("订阅 YAML 解析失败: %w", err)
	}
	if doc.Kind != yaml.DocumentNode || len(doc.Content) != 1 {
		return "", errors.New("订阅 YAML 内容为空")
	}
	root, err := (&yamlExpander{}).expand(doc.Content[0], 0) // 展开锚点引用，否则改动会影响到别处
	if err != nil {
		return "", err
	}
	if root.Kind != yaml.MappingNode {
		return "", errors.New("订阅内容不是有效的 Clash/Mihomo YAML 配置")
	}
	setYAMLValue(root, "mode", yamlScalar("rule")) // global / direct 模式下内核会跳过全部规则
	list := yamlSection(root, "rules")
	targets := map[string]string{"guard": "REJECT", "fast": "DIRECT", "direct": "DIRECT", "reject": "REJECT"}
	for _, r := range list.Content {
		if isRuleKind(r.Value, "MATCH") {
			if _, t, _ := splitRuleTarget(r.Value); t != "" {
				targets["fast"] = t
			}
			break
		}
	}
	var head []*yaml.Node
	for _, cidr := range managedLanDirectCIDRs { // 应用规则会带走整个进程的流量，本机和局域网要先放行
		head = append(head, yamlScalar("IP-CIDR,"+cidr+",DIRECT,no-resolve"))
	}
	for _, r := range rules {
		for _, c := range r.contents(targets) {
			head = append(head, yamlScalar(c))
		}
	}
	list.Content = append(head, list.Content...)
	var buf bytes.Buffer
	enc := yaml.NewEncoder(&buf)
	enc.SetIndent(2)
	if err := enc.Encode(root); err != nil {
		return "", fmt.Errorf("订阅 YAML 处理失败: %w", err)
	}
	_ = enc.Close()
	return buf.String(), nil
}

// localRuleHit 判断这条连接是否正按用户规则走非家宽线路，网络锁不能切断它。
// 以内核实际命中的规则为准（与 domesticDirectHit 相同）；用户规则排在订阅规则之前，内容相同时命中的一定是用户那条。
func (p guardLockPolicy) localRuleHit(c mihomoConnItem) bool {
	kind := strings.ReplaceAll(strings.ToLower(strings.TrimSpace(c.Rule)), "-", "")
	for _, r := range enabledLocalRules(p.localRules) {
		if r.Target == "guard" {
			continue
		}
		k, v, _ := strings.Cut(r.matcher(), ",")
		if strings.ReplaceAll(strings.ToLower(k), "-", "") == kind && v == strings.TrimSpace(c.RulePayload) {
			return true
		}
	}
	return false
}

// SetLocalRules 保存并立即生效用户规则和内置名单开关。
func (m *CoreManager) SetLocalRules(ctx context.Context, rules []LocalRule, off []string) error {
	next := m.GetRoutingSplitConfig()
	// 其他名单传 nil 沿用现值；这两项必须非 nil，空列表表示清空。
	next.DirectDomains, next.ExemptFastDomains = nil, nil
	next.LocalRules = append([]LocalRule{}, rules...)
	next.DisabledGroups = append([]string{}, off...)
	return m.applyRoutingSplit(ctx, next, nil)
}
