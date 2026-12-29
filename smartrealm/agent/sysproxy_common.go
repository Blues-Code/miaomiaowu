package main

import (
	"fmt"
	"net"
	"net/url"
	"os"
	"strings"
)

// localSystemDNSFunc and localDNSSearchFunc are overridable hooks for unit tests.
var (
	localSystemDNSFunc = discoverLocalSystemDNSServers
	localDNSSearchFunc = discoverLocalDNSSearchDomains
)

// isValidUpstreamDNSIP returns true if raw is a usable upstream DNS server IP
// (rejects loopback, unspecified, multicast, and Mihomo's 198.18.0.0/15 Fake-IP range).
func isValidUpstreamDNSIP(raw string) bool {
	ip := net.ParseIP(strings.TrimSpace(raw))
	if ip == nil {
		return false
	}
	if ip.IsLoopback() || ip.IsUnspecified() || ip.IsMulticast() || ip.IsLinkLocalMulticast() || ip.IsLinkLocalUnicast() {
		return false
	}
	if v4 := ip.To4(); v4 != nil {
		// Exclude 198.18.0.0/15 (RFC 2544 / Mihomo Fake-IP & TUN DNS 198.18.0.2)
		if v4[0] == 198 && (v4[1] == 18 || v4[1] == 19) {
			return false
		}
	}
	return true
}

// isPrivateLocalDNSIP returns true for RFC1918 or CGNAT private IPv4 DNS resolvers
// (typically corporate split-horizon DNS or LAN routers).
func isPrivateLocalDNSIP(raw string) bool {
	ip := net.ParseIP(strings.TrimSpace(raw))
	if ip == nil {
		return false
	}
	v4 := ip.To4()
	if v4 == nil {
		return false
	}
	switch {
	case v4[0] == 10:
		return true
	case v4[0] == 172 && v4[1] >= 16 && v4[1] <= 31:
		return true
	case v4[0] == 192 && v4[1] == 168:
		return true
	case v4[0] == 100 && v4[1] >= 64 && v4[1] <= 127:
		return true
	default:
		return false
	}
}

func hasPrivateLocalDNS(servers []string) bool {
	for _, s := range servers {
		if isPrivateLocalDNSIP(s) {
			return true
		}
	}
	return false
}

// isRFC1918IPv4 returns true if raw is inside 10/8, 172.16/12, 192.168/16, or 169.254/16
// (already excluded unconditionally from tun.route-exclude-address).
func isRFC1918IPv4(raw string) bool {
	ip := net.ParseIP(strings.TrimSpace(raw))
	if ip == nil {
		return false
	}
	v4 := ip.To4()
	if v4 == nil {
		return false
	}
	return v4[0] == 10 ||
		(v4[0] == 172 && v4[1] >= 16 && v4[1] <= 31) ||
		(v4[0] == 192 && v4[1] == 168) ||
		(v4[0] == 169 && v4[1] == 254)
}

func sanitizeLocalSearchDomain(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	s = strings.Trim(s, `"' .`)
	if s == "" || !strings.Contains(s, ".") || strings.ContainsAny(s, " \t\r\n/,;:") {
		return ""
	}
	if s == "local" || s == "localdomain" || strings.HasSuffix(s, ".local") || strings.HasSuffix(s, ".localdomain") {
		return ""
	}
	return s
}

// parseMacIPConfigPacketDNS extracts DHCP DNS server IPs and optional search domain
// from `ipconfig getpacket <iface>` output on macOS.
func parseMacIPConfigPacketDNS(out string) (servers []string, searchDomains []string) {
	seenIP := make(map[string]struct{})
	seenDom := make(map[string]struct{})
	addIP := func(tok string) {
		tok = strings.TrimSpace(strings.Trim(tok, "{}[],;\"'"))
		if !isValidUpstreamDNSIP(tok) {
			return
		}
		if _, ok := seenIP[tok]; ok {
			return
		}
		seenIP[tok] = struct{}{}
		servers = append(servers, tok)
	}
	for _, rawLine := range strings.Split(out, "\n") {
		line := strings.TrimSpace(rawLine)
		low := strings.ToLower(line)
		if strings.HasPrefix(low, "domain_name_server") {
			if idx := strings.IndexByte(line, ':'); idx >= 0 {
				val := strings.TrimSpace(line[idx+1:])
				val = strings.Trim(val, "{}")
				for _, tok := range strings.FieldsFunc(val, func(r rune) bool {
					return r == ',' || r == ' ' || r == '\t'
				}) {
					addIP(tok)
				}
			}
		} else if strings.HasPrefix(low, "domain_name ") || strings.HasPrefix(low, "domain_name(") || strings.HasPrefix(low, "domain_name:") {
			if idx := strings.IndexByte(line, ':'); idx >= 0 {
				dom := sanitizeLocalSearchDomain(line[idx+1:])
				if dom != "" {
					if _, ok := seenDom[dom]; !ok {
						seenDom[dom] = struct{}{}
						searchDomains = append(searchDomains, dom)
					}
				}
			}
		}
	}
	return servers, searchDomains
}

// baseWindowsProxyOverride covers loopback, RFC1918, and the full Tailscale CGNAT 100.64.0.0/10 range.
var baseWindowsProxyOverride = buildBaseWindowsProxyOverride()

func buildBaseWindowsProxyOverride() string {
	parts := []string{"localhost", "127.*", "10.*"}
	for i := 16; i <= 31; i++ {
		parts = append(parts, fmt.Sprintf("172.%d.*", i))
	}
	parts = append(parts, "192.168.*")
	for i := 64; i <= 127; i++ {
		parts = append(parts, fmt.Sprintf("100.%d.*", i))
	}
	parts = append(parts, "<local>")
	return strings.Join(parts, ";")
}

// extractHostFromOrigin returns a normalized lowercase hostname from a URL or bare host[:port].
func extractHostFromOrigin(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if strings.Contains(s, "://") {
		if u, err := url.Parse(s); err == nil {
			return strings.ToLower(strings.TrimSpace(u.Hostname()))
		}
		return ""
	}
	if u, err := url.Parse("https://" + s); err == nil {
		return strings.ToLower(strings.TrimSpace(u.Hostname()))
	}
	return ""
}

// managedProxyBypassHosts returns domestic control/mesh hosts that must bypass
// OS system proxies and Mihomo proxy/fake-ip hijacking (never hardcoded; derived from build origins).
func managedProxyBypassHosts(extra ...string) []string {
	seen := make(map[string]struct{}, 4)
	out := make([]string, 0, 4)
	add := func(raw string) {
		h := extractHostFromOrigin(raw)
		if h == "" || h == "localhost" || h == "127.0.0.1" {
			return
		}
		if _, ok := seen[h]; ok {
			return
		}
		seen[h] = struct{}{}
		out = append(out, h)
	}
	add(cnEntryOrigin)
	for _, e := range extra {
		add(e)
	}
	return out
}

// mergeWindowsProxyOverride merges extraHosts into a semicolon-separated Windows Registry ProxyOverride
// string, preserving existing entries and keeping "<local>" at the end.
func mergeWindowsProxyOverride(existing string, extraHosts []string) (string, bool) {
	var items []string
	seen := make(map[string]struct{})
	hasLocal := false

	for _, tok := range strings.Split(existing, ";") {
		t := strings.TrimSpace(tok)
		if t == "" {
			continue
		}
		low := strings.ToLower(t)
		if low == "<local>" {
			hasLocal = true
			continue
		}
		if _, ok := seen[low]; ok {
			continue
		}
		seen[low] = struct{}{}
		items = append(items, t)
	}

	changed := false
	for _, h := range extraHosts {
		h = strings.TrimSpace(h)
		if h == "" {
			continue
		}
		low := strings.ToLower(h)
		if _, ok := seen[low]; ok {
			continue
		}
		seen[low] = struct{}{}
		items = append(items, h)
		changed = true
	}

	if hasLocal {
		items = append(items, "<local>")
	}
	return strings.Join(items, ";"), changed
}

func defaultWindowsProxyOverride(extraHosts []string) string {
	merged, _ := mergeWindowsProxyOverride(baseWindowsProxyOverride, extraHosts)
	return merged
}

// appendNoProxyEnv ensures domestic control/mesh hosts are listed in NO_PROXY / no_proxy
// so Go's httpproxy.FromEnvironment (and tshttpproxy) never routes them through user env proxies.
func appendNoProxyEnv(hosts ...string) {
	if len(hosts) == 0 {
		return
	}
	for _, envKey := range []string{"NO_PROXY", "no_proxy"} {
		cur := strings.TrimSpace(os.Getenv(envKey))
		seen := make(map[string]struct{})
		var items []string
		for _, tok := range strings.Split(cur, ",") {
			t := strings.TrimSpace(tok)
			if t == "" {
				continue
			}
			seen[strings.ToLower(t)] = struct{}{}
			items = append(items, t)
		}
		changed := false
		for _, h := range hosts {
			h = strings.TrimSpace(h)
			if h == "" {
				continue
			}
			low := strings.ToLower(h)
			if _, ok := seen[low]; ok {
				continue
			}
			seen[low] = struct{}{}
			items = append(items, h)
			changed = true
		}
		if changed {
			_ = os.Setenv(envKey, strings.Join(items, ","))
		}
	}
}
