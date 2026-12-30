package main

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"io"
	"net"
	"strings"
	"sync"

	"go.yaml.in/yaml/v3"
)

// lanGuardSourceCond matches connections that entered through the HTTP/SOCKS mixed port from any
// machine other than this one. TUN traffic (IN-TYPE TUN) and local apps (127.0.0.0/8, ::1) never match.
const lanGuardSourceCond = "(IN-TYPE,HTTP/HTTPS/SOCKS),(NOT,((SRC-IP-CIDR,127.0.0.0/8))),(NOT,((SRC-IP-CIDR,::1/128)))"

// lanGuardDestConds lists destinations LAN proxy clients must never reach through this computer:
// mesh peers (they would see OUR mesh identity) and loopback-only services on this host.
var lanGuardDestConds = []string{
	"IP-CIDR,100.64.0.0/10",
	"IP-CIDR6,fd7a:115c:a1e0::/48",
	"IP-CIDR,127.0.0.0/8",
	"IP-CIDR,0.0.0.0/8",
	"IP-CIDR6,::/127",
	"IP-CIDR6,::ffff:0:0/96",
}

// buildLANGuardRules returns bare Mihomo rules that reject LAN clients aiming at mesh/loopback addresses.
// resolve=false never triggers a DNS lookup; resolve=true also covers domain names that resolve to those
// addresses and must only be placed where the profile would resolve the destination anyway.
func buildLANGuardRules(resolve bool) []string {
	suffix := ",no-resolve"
	if resolve {
		suffix = ""
	}
	out := make([]string, 0, len(lanGuardDestConds)+1)
	if !resolve {
		out = append(out, "AND,("+lanGuardSourceCond+",(DOMAIN-SUFFIX,localhost)),REJECT")
	}
	for _, d := range lanGuardDestConds {
		out = append(out, "AND,("+lanGuardSourceCond+",("+d+suffix+")),REJECT")
	}
	return out
}

func buildLANGuardRuleLines(resolve bool) []string {
	rules := buildLANGuardRules(resolve)
	out := make([]string, 0, len(rules))
	for _, r := range rules {
		out = append(out, "  - "+yamlSingleQuote(r))
	}
	return out
}

func isLANGuardRuleLine(line string) bool {
	return strings.Contains(line, lanGuardSourceCond)
}

// lanGuardProfileInfo carries what the guard must know about a profile's groups and rule providers.
type lanGuardProfileInfo struct {
	directTargets map[string]bool // outbounds that may end up dialing DIRECT
	ipRuleSets    map[string]bool // rule providers that can contain IP rules
}

func parseLANGuardProfileInfo(yamlText string) lanGuardProfileInfo {
	info := lanGuardProfileInfo{directTargets: map[string]bool{"DIRECT": true, "PASS": true}, ipRuleSets: map[string]bool{}}
	var doc struct {
		Proxies []struct {
			Name string `yaml:"name"`
			Type string `yaml:"type"`
		} `yaml:"proxies"`
		Groups []struct {
			Name    string   `yaml:"name"`
			Proxies []string `yaml:"proxies"`
		} `yaml:"proxy-groups"`
		RuleProviders map[string]struct {
			Behavior string `yaml:"behavior"`
		} `yaml:"rule-providers"`
	}
	_ = yaml.Unmarshal([]byte(yamlText), &doc)
	for _, p := range doc.Proxies {
		if strings.EqualFold(p.Type, "direct") {
			info.directTargets[p.Name] = true
		}
	}
	for changed := true; changed; {
		changed = false
		for _, g := range doc.Groups {
			if info.directTargets[g.Name] {
				continue
			}
			for _, member := range g.Proxies {
				if info.directTargets[member] {
					info.directTargets[g.Name] = true
					changed = true
					break
				}
			}
		}
	}
	for name, rp := range doc.RuleProviders {
		if !strings.EqualFold(rp.Behavior, "domain") {
			info.ipRuleSets[name] = true
		}
	}
	return info
}

// ruleNeedsResolvingGuard reports whether a rule could send a client-chosen domain name to a loopback/mesh
// address: either it resolves the destination itself, or it may dial DIRECT. Exact DOMAIN rules are skipped
// because a LAN client cannot repoint a name it does not control.
func ruleNeedsResolvingGuard(rule string, info lanGuardProfileInfo) bool {
	fields := strings.Split(rule, ",")
	for i := range fields {
		fields[i] = strings.TrimSpace(fields[i])
	}
	field := func(i int) string {
		if i < len(fields) {
			return fields[i]
		}
		return ""
	}
	noResolve := strings.Contains(strings.ToLower(rule), "no-resolve")
	switch strings.ToUpper(field(0)) {
	case "DOMAIN", "PROCESS-NAME", "PROCESS-PATH", "PROCESS-NAME-REGEX", "PROCESS-PATH-REGEX",
		"SRC-IP-CIDR", "SRC-GEOIP", "SRC-IP-ASN", "SRC-IP-SUFFIX":
		return false
	case "IP-CIDR", "IP-CIDR6", "IP-SUFFIX", "IP-ASN", "GEOIP":
		return !noResolve
	case "RULE-SET":
		return info.directTargets[field(2)] || (!noResolve && info.ipRuleSets[field(1)])
	case "SUB-RULE":
		return true
	case "AND", "OR", "NOT":
		up := strings.ToUpper(rule)
		if !noResolve {
			for _, k := range []string{"(IP-CIDR,", "(IP-CIDR6,", "(IP-SUFFIX,", "(IP-ASN,", "(GEOIP,", "(RULE-SET,"} {
				if strings.Contains(up, k) {
					return true
				}
			}
		}
		// AND 里只要有一项进程条件，就只可能匹配本机自己的连接：别的设备经代理进来的流量没有本机进程，
		// 永远匹配不上，也就轮不到用它的域名做本地解析（例如客户端自身 UDP 直连那一条）。
		if strings.ToUpper(field(0)) == "AND" && (strings.Contains(up, "(PROCESS-NAME") || strings.Contains(up, "(PROCESS-PATH")) {
			return false
		}
		tail := strings.Split(strings.TrimPrefix(rule[strings.LastIndex(rule, ")")+1:], ","), ",")
		return info.directTargets[strings.TrimSpace(tail[0])]
	case "MATCH", "FINAL":
		return info.directTargets[field(1)]
	default:
		return info.directTargets[field(2)]
	}
}

// injectLANGuard adds the LAN guard to a generated block-style Mihomo config. The non-resolving copy goes
// first; the resolving copy goes right before the first rule a hostile domain could slip through, so proxied
// domains matched earlier are never looked up locally. Any older copy is replaced (idempotent).
func injectLANGuard(yamlText string) string {
	info := parseLANGuardProfileInfo(yamlText)
	lines := strings.Split(yamlText, "\n")
	out := make([]string, 0, len(lines)+16)
	inRules, resolvingDone, hasRules := false, false, false
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		isTop := line != "" && line[0] != ' ' && line[0] != '\t' && line[0] != '-' && line[0] != '#'
		if isTop {
			if inRules && !resolvingDone {
				out = append(out, buildLANGuardRuleLines(true)...)
				resolvingDone = true
			}
			key, rest, _ := strings.Cut(trimmed, ":")
			rest = strings.TrimSpace(rest)
			inRules = strings.EqualFold(key, "rules") && (rest == "" || rest == "[]" || rest == "null" || rest == "~" || rest[0] == '#')
			switch {
			case inRules:
				line = "rules:"
			case strings.EqualFold(key, "mode"):
				line = "mode: rule" // global/direct mode would skip the guard rules
			}
			out = append(out, line)
			if inRules {
				hasRules = true
				out = append(out, buildLANGuardRuleLines(false)...)
			}
			continue
		}
		if inRules && strings.HasPrefix(trimmed, "-") {
			if isLANGuardRuleLine(trimmed) {
				continue
			}
			var rule string
			if yaml.Unmarshal([]byte(strings.TrimSpace(trimmed[1:])), &rule) != nil {
				rule = strings.TrimSpace(trimmed[1:])
			}
			if !resolvingDone && ruleNeedsResolvingGuard(rule, info) {
				out = append(out, buildLANGuardRuleLines(true)...)
				resolvingDone = true
			}
			// Keep every rule at the same indentation as the injected ones.
			line = "  " + trimmed
		}
		out = append(out, line)
	}
	if inRules && !resolvingDone {
		out = append(out, buildLANGuardRuleLines(true)...)
	}
	if !hasRules {
		out = append(out, "rules:")
		out = append(out, buildLANGuardRuleLines(false)...)
		out = append(out, buildLANGuardRuleLines(true)...)
	}
	return strings.Join(out, "\n")
}

// meshSocksCredential returns the per-run random username/password protecting the loopback
// SR-MESH SOCKS5 bridge, so other local users/processes cannot borrow this device's mesh identity.
var meshSocksCredential = sync.OnceValues(func() (string, string) {
	var u, p [16]byte
	_, _ = rand.Read(u[:])
	_, _ = rand.Read(p[:])
	return "sr" + hex.EncodeToString(u[:8]), hex.EncodeToString(p[:])
})

// negotiateSocksUserPass runs the RFC 1928 method negotiation + RFC 1929 username/password check
// (the leading VER/NMETHODS bytes were already consumed; methods holds the offered list).
func negotiateSocksUserPass(conn net.Conn, methods []byte, wantUser, wantPass string) bool {
	offered := false
	for _, mt := range methods {
		if mt == 0x02 {
			offered = true
			break
		}
	}
	if !offered {
		_, _ = conn.Write([]byte{0x05, 0xff})
		return false
	}
	if _, err := conn.Write([]byte{0x05, 0x02}); err != nil {
		return false
	}
	readField := func() ([]byte, bool) {
		var l [1]byte
		if _, err := io.ReadFull(conn, l[:]); err != nil {
			return nil, false
		}
		b := make([]byte, int(l[0]))
		_, err := io.ReadFull(conn, b)
		return b, err == nil
	}
	var ver [1]byte
	if _, err := io.ReadFull(conn, ver[:]); err != nil || ver[0] != 0x01 {
		return false
	}
	user, ok1 := readField()
	if !ok1 {
		return false
	}
	pass, ok2 := readField()
	if !ok2 {
		return false
	}
	good := subtle.ConstantTimeCompare(user, []byte(wantUser)) & subtle.ConstantTimeCompare(pass, []byte(wantPass))
	if wantPass == "" || good != 1 {
		_, _ = conn.Write([]byte{0x01, 0x01})
		return false
	}
	_, err := conn.Write([]byte{0x01, 0x00})
	return err == nil
}
