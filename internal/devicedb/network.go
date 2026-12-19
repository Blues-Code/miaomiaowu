package devicedb

import "net/netip"

// IPVia 说明一个来源 IP“是怎么来的”,用于在面板上把看不懂的内网地址翻译成人话。
const (
	// IPViaLocalProxy 来源是本机/内网地址。线上部署里 Xray(3x-ui)容器与 Caddy 在同一台机器,
	// 手机开着 VPN 拉订阅时请求从 Xray 容器发出,Caddy 看到的就是 172.x 的容器地址,
	// 拿不到手机真实公网 IP。
	IPViaLocalProxy = "local-proxy"
	// IPViaPublic 普通公网地址,可视为手机(或其所在网络)的出口 IP。
	IPViaPublic = "public"
)

// ClassifyIP 判断来源 IP 属于哪一类;空串或无法解析返回空串(界面不显示说明)。
// 覆盖:回环、RFC1918 私网、IPv6 ULA、链路本地、运营商级 NAT(100.64/10,常见于 Tailscale 等组网)。
func ClassifyIP(ip string) string {
	addr, err := netip.ParseAddr(ip)
	if err != nil {
		return ""
	}
	addr = addr.Unmap()
	if addr.IsLoopback() || addr.IsPrivate() || addr.IsLinkLocalUnicast() || cgnat.Contains(addr) {
		return IPViaLocalProxy
	}
	return IPViaPublic
}

var cgnat = netip.MustParsePrefix("100.64.0.0/10")
