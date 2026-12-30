package main

import (
	"context"
	"fmt"
	"net"
	"slices"
	"strings"
	"sync"
	"time"
)

// 组网基础设施（国内控制端 + 中继，目前都在 cnEntryOrigin 这一个域名上）的路由保护。
//
// 背景：用户的「走固定出口」名单是按账号同步的，曾经把 mesh.smartrealm.net 也学了进去，生成的
// DOMAIN-SUFFIX,mesh.smartrealm.net,SR-EXIT-GUARD 排在订阅自带的 DOMAIN,mesh.smartrealm.net,DIRECT 前面。
// 结果组网控制端的长连接被绕到海外固定出口：出口一抖就断，熔断时直接被 REJECT，表现为「组网短暂中断」反复出现。
//
// 这里做两层，互为兜底：
//  1. 规则前置：在 rules 最前面（任何应用锁定、自定义域名规则之前）写死 DOMAIN,<host>,DIRECT。
//     只要连接进了内核，不管用户名单里有什么，都一定直连。
//  2. 排除路由：把控制端解析出的公网 IPv4 放进 TUN 的 route-exclude-address，系统直接从物理网卡发出，
//     不经过内核，内核重载/重启/熔断都碰不到。Windows 上 tsnet 默认把套接字绑在默认路由网卡上，
//     若默认路由恰好是内核的虚拟网卡，这一层管不到 tsnet，就由第 1 层兜住。

// meshInfraRuleLines 返回放在 rules 最前面的直连规则。带 splitRuleMarker，重写配置时会先被剥掉再重新生成，
// 保证幂等；位置固定在最前，不能像旧逻辑那样“订阅里已有同名规则就不注入”——订阅里那条排在后面，会被抢先命中。
func meshInfraRuleLines(hosts []string) []string {
	out := make([]string, 0, len(hosts))
	for _, h := range hosts {
		if h = strings.TrimSpace(h); h != "" {
			out = append(out, fmt.Sprintf("  - DOMAIN,%s,DIRECT %s", h, splitRuleMarker))
		}
	}
	return out
}

// isPlainMeshInfraRuleLine 识别旧版本或订阅里不带标记的 "- DOMAIN,<host>,DIRECT"。
// 新版本已在最前面注入带标记的同一条规则，旧的这条留着只是重复，重写时去掉。
func isPlainMeshInfraRuleLine(trimmed string, hosts []string) bool {
	// 订阅里的写法可能大小写不同、带引号或多余空格，规整后再比。
	t := strings.TrimSpace(strings.TrimPrefix(trimmed, "-"))
	t = strings.ReplaceAll(strings.Trim(t, `"'`), " ", "")
	return slices.ContainsFunc(hosts, func(h string) bool { return strings.EqualFold(t, "DOMAIN,"+h+",DIRECT") })
}

// meshControlHost 是组网控制端的主机名（小写），未配置时为空。
func meshControlHost() string { return extractHostFromOrigin(cnEntryOrigin) }

// isMeshInfraHost 判断域名是否属于组网控制端（含子域名）。这类域名不能进「走固定出口」名单：
// 自动学习不收，生成规则时也跳过，免得名单里出现一条实际不生效、还会误导人的条目。
func isMeshInfraHost(host string) bool {
	ctl := meshControlHost()
	h := strings.ToLower(strings.Trim(strings.TrimSpace(host), "."))
	return ctl != "" && h != "" && (h == ctl || strings.HasSuffix(h, "."+ctl))
}

// meshControlIPsFunc 解析控制端的公网 IPv4，测试里替换成固定值，避免依赖真实 DNS。
var meshControlIPsFunc = meshControlIPs

// meshControlRouteExcludes 返回要加进 route-exclude-address 的 /32。解析失败时返回上次的结果（或空），
// 不会因为一次 DNS 抖动就把排除项删掉——排除项一变，TUN 就要重建，所有连接都会断一次。
func meshControlRouteExcludes() []string {
	ips := meshControlIPsFunc()
	out := make([]string, 0, len(ips))
	for _, ip := range ips {
		out = append(out, ip+"/32")
	}
	return out
}

const (
	meshIPCacheTTL     = 10 * time.Minute        // 这段时间内直接用缓存，不必每次重写配置都查 DNS
	meshIPRetryAfter   = 30 * time.Second        // 解析失败后隔这么久再试，看门狗每轮都会调用，不能每次都卡住
	meshIPLookupBudget = 1500 * time.Millisecond // 内核重启的空档 DNS 可能不通，不能让写配置卡太久
	meshIPCacheMax     = 8
)

// meshIPCache 缓存控制端 IP。合并策略：新结果和旧结果有交集时取并集（应对 DNS 轮询返回不同子集，
// 避免排除项来回变）；完全没有交集说明真的换了地址，直接替换。
// 锁只保护字段，DNS 查询在锁外做，并发的配置生成不会排队等同一次查询。
var meshIPCache struct {
	mu      sync.Mutex
	host    string
	ips     []string
	at      time.Time // 上次解析成功的时间
	retryAt time.Time // 上次解析失败后，下次允许再查的时间
}

func meshControlIPs() []string {
	host := meshControlHost()
	if host == "" {
		return nil
	}
	if net.ParseIP(host) != nil {
		return filterRoutablePublicIPv4([]string{host})
	}
	meshIPCache.mu.Lock()
	if meshIPCache.host != host { // 换了控制端（例如测试或重新登记），旧地址作废
		meshIPCache.host, meshIPCache.ips, meshIPCache.at, meshIPCache.retryAt = host, nil, time.Time{}, time.Time{}
	}
	now := time.Now()
	if now.Sub(meshIPCache.at) < meshIPCacheTTL || now.Before(meshIPCache.retryAt) {
		ips := slices.Clone(meshIPCache.ips)
		meshIPCache.mu.Unlock()
		return ips
	}
	meshIPCache.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), meshIPLookupBudget)
	defer cancel()
	var fresh []string
	if addrs, err := net.DefaultResolver.LookupHost(ctx, host); err == nil {
		fresh = filterRoutablePublicIPv4(addrs)
	}

	meshIPCache.mu.Lock()
	defer meshIPCache.mu.Unlock()
	if meshIPCache.host != host {
		return slices.Clone(fresh)
	}
	if len(fresh) == 0 {
		// 拿不到可用地址（含解析到 Fake-IP 的情况）：沿用旧结果，30 秒内不再查。
		meshIPCache.retryAt = time.Now().Add(meshIPRetryAfter)
		return slices.Clone(meshIPCache.ips)
	}
	meshIPCache.ips = mergeMeshIPs(meshIPCache.ips, fresh)
	meshIPCache.at, meshIPCache.retryAt = time.Now(), time.Time{}
	return slices.Clone(meshIPCache.ips)
}

// mergeMeshIPs 按上面说的策略合并。超出上限时优先保留这次解析到的地址，旧地址按顺序补足；
// 结果排序，保证同一组地址写出来的配置完全一样。
func mergeMeshIPs(cached, fresh []string) []string {
	if len(fresh) == 0 {
		return slices.Clone(cached)
	}
	out := slices.Clone(fresh)
	slices.Sort(out)
	out = slices.Compact(out)
	if slices.ContainsFunc(cached, func(ip string) bool { return slices.Contains(fresh, ip) }) {
		for _, ip := range cached {
			if len(out) >= meshIPCacheMax {
				break
			}
			if !slices.Contains(out, ip) {
				out = append(out, ip)
			}
		}
	}
	if len(out) > meshIPCacheMax {
		out = out[:meshIPCacheMax]
	}
	slices.Sort(out)
	return out
}

// configHasRouteExclude 判断配置里是否已有这条排除项。前面必须是空格或逗号（列表项或启动器注释里的分隔），
// 避免 1.2.3.4/32 被 11.2.3.4/32 误判为已存在。
func configHasRouteExclude(raw, ex string) bool {
	return strings.Contains(raw, " "+ex) || strings.Contains(raw, ","+ex)
}

// filterRoutablePublicIPv4 只留公网 IPv4：配置里 ipv6 是关的；私网段本来就整段排除了；
// 198.18.0.0/15 是内核的 Fake-IP（控制端在 fake-ip-filter 里，正常不会拿到，拿到了也不能排除）；
// 100.64.0.0/10 是组网自己的地址段。
func filterRoutablePublicIPv4(addrs []string) []string {
	out := make([]string, 0, len(addrs))
	for _, a := range addrs {
		if isRoutablePublicIPv4(a) {
			out = append(out, net.ParseIP(a).To4().String())
		}
	}
	return out
}

func isRoutablePublicIPv4(raw string) bool {
	ip := net.ParseIP(strings.TrimSpace(raw))
	if ip == nil || ip.To4() == nil {
		return false
	}
	v4 := ip.To4()
	switch {
	case !ip.IsGlobalUnicast(), ip.IsPrivate(), v4[0] == 169 && v4[1] == 254:
		return false
	case v4[0] == 198 && (v4[1] == 18 || v4[1] == 19):
		return false
	case v4[0] == 100 && v4[1]&0xc0 == 64:
		return false
	}
	return true
}

// selfUDPDirectRule：客户端自己发出的 UDP 一律直连。
//
// 这些 UDP 是组网的 P2P 打洞和 WireGuard 数据、远程桌面的 WebRTC 媒体流，对端都是设备的公网地址，
// 不在任何域名名单里。开着 TUN 时，Windows 上组网组件会绑到默认路由网卡（也就是 TUN），macOS 上系统也按路由
// 把包送进 utun，于是这些包会掉进分流规则：对端是国外地址就落到 MATCH 走代理节点，打洞失败、延迟翻倍；
// 国内地址虽然直连，也白白多过一遍规则。远程桌面和组网靠的就是点对点直连，绕代理没有任何好处。
// 只放行 UDP：客户端的 HTTP 请求（出口核验、上报、更新）仍按原有规则走，固定出口的核验不受影响。
const selfProcNameRegex = `(?i)^(smartrealm|smartrealm-agent)(\.exe)?$`

const selfUDPDirectRule = "AND,((NETWORK,UDP),(PROCESS-NAME-REGEX," + selfProcNameRegex + ")),DIRECT"
