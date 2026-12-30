package main

import (
	"bytes"
	"errors"
	"fmt"
	"path"
	"strings"

	"go.yaml.in/yaml/v3"
)

// customYAMLMaxNodes caps alias expansion so a "billion laughs" subscription cannot exhaust memory.
const customYAMLMaxNodes = 1_000_000

// customProfileTopLevelAllowlist is what a third-party subscription legitimately needs: outbounds, routing
// and DNS. Everything else (extra listeners, controllers, tunnels, inbound auth bypass, traffic hijacking,
// download URLs for engine files...) could open this computer to others and is dropped.
var customProfileTopLevelAllowlist = map[string]bool{
	"proxies": true, "proxy-groups": true, "proxy-providers": true,
	"rules": true, "rule-providers": true, "sub-rules": true,
	"dns": true, "hosts": true, "sniffer": true, "profile": true,
	"mode": true, "ipv6": true,
	"unified-delay": true, "tcp-concurrent": true, "find-process-mode": true,
	"global-client-fingerprint": true, "global-ua": true, "etag-support": true,
	"keep-alive-interval": true, "keep-alive-idle": true, "disable-keep-alive": true,
	"geodata-mode": true, "geodata-loader": true, "geosite-matcher": true,
}

func normalizeYAMLKey(k string) string {
	return strings.ReplaceAll(strings.ToLower(strings.TrimSpace(k)), "_", "-")
}

type yamlExpander struct{ nodes int }

// expand returns a copy of n with aliases and "<<" merge keys resolved and comments removed, so anchors that
// live under dropped top-level keys keep working.
func (e *yamlExpander) expand(n *yaml.Node, depth int) (*yaml.Node, error) {
	e.nodes++
	if e.nodes > customYAMLMaxNodes || depth > 200 {
		return nil, errors.New("订阅 YAML 嵌套或引用过多，已拒绝加载")
	}
	if n.Kind == yaml.AliasNode {
		if n.Alias == nil {
			return nil, errors.New("订阅 YAML 含无效引用")
		}
		return e.expand(n.Alias, depth+1)
	}
	out := &yaml.Node{Kind: n.Kind, Style: n.Style, Tag: n.Tag, Value: n.Value}
	if n.Kind != yaml.MappingNode {
		for _, c := range n.Content {
			ec, err := e.expand(c, depth+1)
			if err != nil {
				return nil, err
			}
			out.Content = append(out.Content, ec)
		}
		return out, nil
	}
	seen := map[string]bool{}
	var merges []*yaml.Node
	for i := 0; i+1 < len(n.Content); i += 2 {
		k, err := e.expand(n.Content[i], depth+1)
		if err != nil {
			return nil, err
		}
		v, err := e.expand(n.Content[i+1], depth+1)
		if err != nil {
			return nil, err
		}
		if k.Tag == "!!merge" || (k.Value == "<<" && k.Style == 0) {
			if v.Kind == yaml.SequenceNode {
				merges = append(merges, v.Content...)
			} else {
				merges = append(merges, v)
			}
			continue
		}
		if seen[k.Value] {
			return nil, fmt.Errorf("订阅 YAML 存在重复字段 %q", k.Value)
		}
		seen[k.Value] = true
		out.Content = append(out.Content, k, v)
	}
	for _, mg := range merges {
		if mg.Kind != yaml.MappingNode {
			return nil, errors.New("订阅 YAML 的合并引用格式无效")
		}
		for i := 0; i+1 < len(mg.Content); i += 2 {
			if !seen[mg.Content[i].Value] {
				seen[mg.Content[i].Value] = true
				out.Content = append(out.Content, mg.Content[i], mg.Content[i+1])
			}
		}
	}
	return out, nil
}

// dropYAMLKeys removes mapping entries whose normalized key is listed.
func dropYAMLKeys(n *yaml.Node, keys ...string) {
	if n.Kind != yaml.MappingNode {
		return
	}
	kept := n.Content[:0]
	for i := 0; i+1 < len(n.Content); i += 2 {
		drop := false
		for _, k := range keys {
			drop = drop || normalizeYAMLKey(n.Content[i].Value) == k
		}
		if !drop {
			kept = append(kept, n.Content[i], n.Content[i+1])
		}
	}
	n.Content = kept
}

// confineProviderPaths keeps provider files away from the engine binary/config that share the core
// directory: remote providers fall back to Mihomo's own hashed cache path, file providers may only name a
// file inside ./providers/files.
func confineProviderPaths(providers *yaml.Node) {
	if providers.Kind != yaml.MappingNode {
		return
	}
	for i := 1; i < len(providers.Content); i += 2 {
		p := providers.Content[i]
		if p.Kind != yaml.MappingNode {
			continue
		}
		typ, file := "", ""
		for j := 0; j+1 < len(p.Content); j += 2 {
			switch normalizeYAMLKey(p.Content[j].Value) {
			case "type":
				typ = strings.ToLower(strings.TrimSpace(p.Content[j+1].Value))
			case "path":
				file = p.Content[j+1].Value
			}
		}
		dropYAMLKeys(p, "path")
		if typ != "file" {
			continue
		}
		base := path.Base(path.Clean("/" + strings.ReplaceAll(file, `\`, "/")))
		if base == "/" || base == "." || base == "" {
			base = "missing.yaml"
		}
		p.Content = append(p.Content,
			&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: "path"},
			&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: "./providers/files/" + base})
	}
}

// sanitizeCustomProfileYAML parses a third-party subscription and re-emits only the allowlisted parts.
func sanitizeCustomProfileYAML(raw string) (string, error) {
	var doc yaml.Node
	if err := yaml.Unmarshal([]byte(strings.TrimPrefix(raw, "\ufeff")), &doc); err != nil {
		return "", fmt.Errorf("订阅 YAML 解析失败: %w", err)
	}
	if doc.Kind != yaml.DocumentNode || len(doc.Content) != 1 {
		return "", errors.New("订阅 YAML 内容为空")
	}
	root, err := (&yamlExpander{}).expand(doc.Content[0], 0)
	if err != nil {
		return "", err
	}
	if root.Kind != yaml.MappingNode {
		return "", errors.New("订阅内容不是有效的 Clash/Mihomo YAML 配置")
	}
	root.Style = 0
	kept := make([]*yaml.Node, 0, len(root.Content))
	for i := 0; i+1 < len(root.Content); i += 2 {
		k, v := root.Content[i], root.Content[i+1]
		if !customProfileTopLevelAllowlist[k.Value] {
			continue
		}
		switch k.Value {
		case "dns":
			dropYAMLKeys(v, "listen")
		case "proxy-providers", "rule-providers":
			confineProviderPaths(v)
		case "rules":
			v.Style = 0
			prependSelfDirectRules(v)
		}
		kept = append(kept, k, v)
	}
	root.Content = kept
	if len(kept) == 0 {
		return "", errors.New("订阅 YAML 中没有可用的代理配置")
	}
	var buf bytes.Buffer
	enc := yaml.NewEncoder(&buf)
	enc.SetIndent(2)
	if err := enc.Encode(root); err != nil {
		return "", fmt.Errorf("订阅 YAML 处理失败: %w", err)
	}
	_ = enc.Close()
	return buf.String(), nil
}

// prependSelfDirectRules 把本机直连和客户端自身 UDP 直连两条规则放到第三方订阅规则的最前面，
// 原因见 loopbackDirectRule 和 selfUDPDirectRule。只认序列形式的 rules（空值或写错类型的交给内核自己报错）；
// 已经在最前面的不重复加。两条都只放行本机或本客户端自己的流量，不会让订阅里的其他流量绕开分流。
func prependSelfDirectRules(rules *yaml.Node) {
	if rules.Kind != yaml.SequenceNode {
		return
	}
	want := []string{loopbackDirectRule, selfUDPDirectRule}
	if len(rules.Content) >= len(want) {
		same := true
		for i, w := range want {
			same = same && strings.TrimSpace(rules.Content[i].Value) == w
		}
		if same {
			return
		}
	}
	head := make([]*yaml.Node, 0, len(want)+len(rules.Content))
	for _, w := range want {
		head = append(head, &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: w})
	}
	rules.Content = append(head, rules.Content...)
}
