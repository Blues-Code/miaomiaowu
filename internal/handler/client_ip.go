package handler

import (
	"net/http"
	"net/netip"
	"os"
	"strings"
	"sync"

	"miaomiaowu/internal/logger"
)

// TrustedProxiesEnv 补充可信反向代理（IP 或 CIDR，逗号分隔）。
// 本机、内网和 Cloudflare 已默认可信，只有反代在另一台公网机器上时才需要设置。
const TrustedProxiesEnv = "TRUSTED_PROXIES"

// Cloudflare 回源地址段，见 https://www.cloudflare.com/ips/ 。WARP 出口不在其中。
var cloudflareRanges = mustPrefixes(
	"173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18",
	"108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17",
	"162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
	"2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32",
	"2a06:98c0::/29", "2c0f:f248::/32",
)

var extraTrustedProxies = sync.OnceValue(func() []netip.Prefix {
	list, invalid := parsePrefixes(strings.Split(os.Getenv(TrustedProxiesEnv), ","))
	if len(invalid) > 0 {
		logger.Warn("TRUSTED_PROXIES 中有无法识别的地址，已忽略", "invalid", strings.Join(invalid, ","))
	}
	return list
})

func parsePrefixes(items []string) (list []netip.Prefix, invalid []string) {
	for _, item := range items {
		item = strings.TrimSpace(item)
		if item == "" {
			continue
		}
		if ip, err := netip.ParseAddr(item); err == nil {
			ip = ip.Unmap()
			list = append(list, netip.PrefixFrom(ip, ip.BitLen()))
		} else if p, err := netip.ParsePrefix(item); err == nil {
			list = append(list, p.Masked())
		} else {
			invalid = append(invalid, item)
		}
	}
	return list, invalid
}

func mustPrefixes(items ...string) []netip.Prefix {
	list, invalid := parsePrefixes(items)
	if len(invalid) > 0 {
		panic("invalid prefix: " + strings.Join(invalid, ","))
	}
	return list
}

func inPrefixes(ip netip.Addr, list []netip.Prefix) bool {
	for _, p := range list {
		if p.Contains(ip) {
			return true
		}
	}
	return false
}

// GetClientIP 返回真实来源 IP，限流、封禁、登录记录都以它为准。
//
// 转发头谁都能写，只有连接来自可信反代时才采用；X-Forwarded-For 从右往左读，
// 遇到第一个不可信的地址就停，因为它左边的内容是客户端自己填的。
func GetClientIP(r *http.Request) string {
	return clientIPFrom(r, extraTrustedProxies()).String()
}

func clientIPFrom(r *http.Request, extra []netip.Prefix) netip.Addr {
	ip := parseRemoteAddr(r.RemoteAddr)
	hops := strings.Split(strings.Join(r.Header.Values("X-Forwarded-For"), ","), ",")
	if strings.TrimSpace(strings.Join(hops, "")) == "" {
		hops = []string{r.Header.Get("X-Real-IP")}
	}
	for {
		if inPrefixes(ip, cloudflareRanges) {
			// 请求确实来自 Cloudflare，这个头由它覆盖写入，客户端改不了。
			if cf, err := netip.ParseAddr(strings.TrimSpace(r.Header.Get("CF-Connecting-IP"))); err == nil {
				return cf.Unmap()
			}
		} else if !ip.IsLoopback() && !ip.IsPrivate() && !inPrefixes(ip, extra) {
			return ip
		}
		if len(hops) == 0 {
			return ip
		}
		next, err := netip.ParseAddr(strings.TrimSpace(hops[len(hops)-1]))
		if err != nil {
			return ip
		}
		ip, hops = next.Unmap().WithZone(""), hops[:len(hops)-1]
	}
}

func parseRemoteAddr(addr string) netip.Addr {
	if ap, err := netip.ParseAddrPort(addr); err == nil {
		return ap.Addr().Unmap().WithZone("")
	}
	if ip, err := netip.ParseAddr(addr); err == nil {
		return ip.Unmap().WithZone("")
	}
	return netip.IPv4Unspecified()
}

// limitKey 是限流和自动封禁的计数单位。IPv6 用户通常分到整个 /64，按单个地址计数换一个就能重来。
func limitKey(ip string) string {
	addr, err := netip.ParseAddr(ip)
	if err != nil {
		return ip
	}
	if addr = addr.Unmap(); addr.Is4() || !addr.IsGlobalUnicast() || addr.IsPrivate() {
		return addr.String()
	}
	return netip.PrefixFrom(addr, 64).Masked().String()
}
