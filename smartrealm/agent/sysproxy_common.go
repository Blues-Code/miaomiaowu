package main

import (
	"fmt"
	"net/url"
	"os"
	"strings"
)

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
