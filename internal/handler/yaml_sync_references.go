package handler

import (
	"strings"

	"gopkg.in/yaml.v3"
)

// 节点改名或删除后,订阅文件里所有提到它的地方都要跟着改。
// 漏掉任何一处,mihomo 都会拒绝加载整份配置。

const blockPolicy = "REJECT"

// ruleTargetIndex 返回规则里策略所在的段:一般是最后一段,后面带 no-resolve / src 时往前找。
// 前端的对应实现在 miaomiaowu/src/lib/rule-target.ts。
func ruleTargetIndex(parts []string) int {
	first := 2 // MATCH 没有匹配内容,第二段就是策略;其他规则至少到第三段
	if isFallbackRule(parts) {
		first = 1
	}
	index := len(parts) - 1
	for index > first {
		if option := strings.TrimSpace(parts[index]); option != "no-resolve" && option != "src" {
			break
		}
		index--
	}
	return index
}

func isFallbackRule(parts []string) bool {
	return strings.EqualFold(strings.TrimSpace(parts[0]), "MATCH")
}

// mappingValue 返回映射里某个键的值节点,没有时返回 nil。
func mappingValue(node *yaml.Node, key string) *yaml.Node {
	if node == nil || node.Kind != yaml.MappingNode {
		return nil
	}
	for i := 0; i+1 < len(node.Content); i += 2 {
		if node.Content[i].Value == key {
			return node.Content[i+1]
		}
	}
	return nil
}

// sequenceItems 返回映射里某个键对应的列表项,没有或不是列表时返回 nil。
func sequenceItems(node *yaml.Node, key string) []*yaml.Node {
	if seq := yamlMapSeq(node, key); seq != nil {
		return seq.Content
	}
	return nil
}

// renameNodeReferences 按「旧名 → 新名」更新代理组、规则和中转里的引用,返回是否有改动。
// 每处只查一次表,所以两个节点互换名字也不会并成一个。
func renameNodeReferences(doc *yaml.Node, renames map[string]string) bool {
	changed := false
	rename := func(node *yaml.Node) {
		if node == nil || node.Kind != yaml.ScalarNode {
			return
		}
		if name, ok := renames[node.Value]; ok {
			node.Value = name
			changed = true
		}
	}
	for _, proxy := range sequenceItems(doc, "proxies") {
		rename(mappingValue(proxy, "dialer-proxy"))
	}
	for _, group := range sequenceItems(doc, "proxy-groups") {
		for _, member := range sequenceItems(group, "proxies") {
			rename(member)
		}
	}
	for _, rule := range sequenceItems(doc, "rules") {
		if rule.Kind != yaml.ScalarNode {
			continue
		}
		parts := strings.Split(rule.Value, ",")
		if len(parts) < 2 {
			continue
		}
		index := ruleTargetIndex(parts)
		if name, ok := renames[strings.TrimSpace(parts[index])]; ok {
			parts[index] = name
			rule.Value = strings.Join(parts, ",")
			changed = true
		}
	}
	return changed
}

// removeNodeReferences 清掉代理组、规则和中转里对已删除节点的引用。
// 因此没有去处的流量改为拦截:空代理组会让整份配置加载失败,改成直连则会不知不觉绕过代理。
func removeNodeReferences(doc *yaml.Node, nodeName string) {
	for _, proxy := range sequenceItems(doc, "proxies") {
		if dialer := mappingValue(proxy, "dialer-proxy"); dialer != nil && dialer.Value == nodeName {
			dialer.Value = blockPolicy
		}
	}
	for _, group := range sequenceItems(doc, "proxy-groups") {
		members := yamlMapSeq(group, "proxies")
		if members == nil {
			continue
		}
		kept := make([]*yaml.Node, 0, len(members.Content))
		for _, member := range members.Content {
			if member.Value != nodeName {
				kept = append(kept, member)
			}
		}
		if len(kept) == 0 && len(members.Content) > 0 && !hasDynamicMembers(group) {
			kept = append(kept, &yaml.Node{Kind: yaml.ScalarNode, Value: blockPolicy})
		}
		members.Content = kept
	}
	rules := yamlMapSeq(doc, "rules")
	if rules == nil {
		return
	}
	kept := make([]*yaml.Node, 0, len(rules.Content))
	for _, rule := range rules.Content {
		parts := strings.Split(rule.Value, ",")
		if rule.Kind == yaml.ScalarNode && len(parts) >= 2 {
			index := ruleTargetIndex(parts)
			if strings.TrimSpace(parts[index]) == nodeName {
				if !isFallbackRule(parts) {
					continue
				}
				parts[index] = blockPolicy
				rule.Value = strings.Join(parts, ",")
			}
		}
		kept = append(kept, rule)
	}
	rules.Content = kept
}

// hasDynamicMembers 判断代理组除了 proxies 之外,是否还能从别处得到成员。
func hasDynamicMembers(group *yaml.Node) bool {
	if len(sequenceItems(group, "use")) > 0 {
		return true
	}
	for _, key := range []string{"include-all", "include-all-proxies", "include-all-providers"} {
		if yamlMapGet(group, key) == "true" {
			return true
		}
	}
	return false
}

// addDialerProxy 给节点补上中转。已有中转时不动;原中转节点被删后留下的 REJECT 不算。
func addDialerProxy(proxyNode *yaml.Node, relay string) {
	switch current := mappingValue(proxyNode, "dialer-proxy"); {
	case current == nil:
		proxyNode.Content = append(proxyNode.Content,
			&yaml.Node{Kind: yaml.ScalarNode, Value: "dialer-proxy"},
			&yaml.Node{Kind: yaml.ScalarNode, Value: relay},
		)
	case current.Value == "" || current.Value == blockPolicy:
		current.Value = relay
	}
}
