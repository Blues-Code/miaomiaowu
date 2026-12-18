package handler

import (
	"errors"
	"gopkg.in/yaml.v3"
	"strings"
)

var errNoRoute = errors.New("订阅缺少唯一的 SmartRealm 策略组或目标节点")

func routeMatch(name, target string) bool {
	return strings.TrimSuffix(name, " → SmartRealm") == strings.TrimSuffix(target, " → SmartRealm")
}

// Only constrain the managed group. In particular, never remove the relay
// referenced by dialer-proxy or rewrite the client's routing rules.
func pinConfig(data []byte, target string) ([]byte, error) {
	if strings.Contains(string(data), "[Proxy Group]") {
		return pinINI(data, target)
	}
	var doc yaml.Node
	if yaml.Unmarshal(data, &doc) != nil || len(doc.Content) != 1 || doc.Content[0].Kind != yaml.MappingNode {
		return nil, errNoRoute
	}
	get := func(n *yaml.Node, key string) *yaml.Node {
		if n.Kind == yaml.MappingNode {
			for i := 0; i < len(n.Content); i += 2 {
				if n.Content[i].Value == key {
					return n.Content[i+1]
				}
			}
		}
		return &yaml.Node{}
	}
	root := doc.Content[0]
	groups := get(root, "proxy-groups")
	proxies := get(root, "proxies")
	if groups.Kind != yaml.SequenceNode || proxies.Kind != yaml.SequenceNode {
		return nil, errNoRoute
	}
	var group *yaml.Node
	for _, g := range groups.Content {
		if get(g, "name").Value == "SmartRealm" {
			if group != nil || g.Anchor != "" {
				return nil, errNoRoute
			}
			group = g
		}
	}
	if group == nil {
		return nil, errNoRoute
	}
	members := get(group, "proxies")
	if members.Kind != yaml.SequenceNode {
		return nil, errNoRoute
	}
	match := ""
	for _, n := range members.Content {
		if n.Kind == yaml.ScalarNode && routeMatch(n.Value, target) {
			if match != "" {
				return nil, errNoRoute
			}
			match = n.Value
		}
	}
	count := 0
	for _, n := range proxies.Content {
		if get(n, "name").Value == match {
			if strings.HasSuffix(match, " → SmartRealm") {
				expected := "Hop · " + strings.TrimSuffix(match, " → SmartRealm")
				if get(n, "dialer-proxy").Value != expected {
					return nil, errNoRoute
				}
				found := 0
				for _, hop := range proxies.Content {
					if get(hop, "name").Value == expected {
						found++
					}
				}
				if found != 1 {
					return nil, errNoRoute
				}
			}
			count++
		}
	}
	if match == "" || count != 1 {
		return nil, errNoRoute
	}
	if err := group.Encode(struct {
		Name    string   `yaml:"name"`
		Type    string   `yaml:"type"`
		Proxies []string `yaml:"proxies"`
	}{"SmartRealm", "select", []string{match}}); err != nil {
		return nil, err
	}
	return yaml.Marshal(&doc)
}

func pinINI(data []byte, target string) ([]byte, error) {
	lines := strings.Split(string(data), "\n")
	section := ""
	idx := -1
	name := ""
	proxies := map[string]int{}
	linesByName := map[string]string{}
	for i, line := range lines {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "[") {
			section = strings.ToLower(line)
			continue
		}
		key, value, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		key = strings.TrimSpace(key)
		if section == "[proxy]" {
			proxies[key]++
			linesByName[key] = value
		}
		if section != "[proxy group]" || key != "SmartRealm" {
			continue
		}
		if idx != -1 {
			return nil, errNoRoute
		}
		idx = i
		parts := strings.Split(value, ",")
		for _, part := range parts[1:] {
			member := strings.TrimSpace(part)
			if routeMatch(member, target) {
				if name != "" || strings.ContainsAny(member, "=;#") {
					return nil, errNoRoute
				}
				name = member
			}
		}
	}
	if idx < 0 || name == "" || proxies[name] != 1 {
		return nil, errNoRoute
	}
	if strings.HasSuffix(name, " → SmartRealm") {
		hop := "Hop · " + strings.TrimSuffix(name, " → SmartRealm")
		found := false
		for _, option := range strings.Split(linesByName[name], ",") {
			if strings.TrimSpace(option) == "underlying-proxy="+hop {
				found = true
			}
		}
		if !found || proxies[hop] != 1 {
			return nil, errNoRoute
		}
	}
	lines[idx] = "SmartRealm = select, " + name
	return []byte(strings.Join(lines, "\n")), nil
}
