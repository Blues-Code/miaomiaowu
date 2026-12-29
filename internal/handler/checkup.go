package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

type checkupIPInfo struct {
	IP          string  `json:"ip"`
	Country     string  `json:"country"`
	CountryCode string  `json:"countryCode"`
	Region      string  `json:"region"`
	City        string  `json:"city"`
	ISP         string  `json:"isp"`
	Org         string  `json:"org"`
	ASN         string  `json:"asn"`
	Timezone    string  `json:"timezone"`
	Hosting     bool    `json:"hosting"`
	Proxy       bool    `json:"proxy"`
	Mobile      bool    `json:"mobile"`
	Source      string  `json:"source"`
	Lat         float64 `json:"lat,omitempty"`
	Lon         float64 `json:"lon,omitempty"`
}

type dnsblResult struct {
	Provider string `json:"provider"`
	Listed   bool   `json:"listed"`
}

type checkupIPPureInfo struct {
	IP             string `json:"ip"`
	ASN            int    `json:"asn"`
	ASOrganization string `json:"asOrganization"`
	FraudScore     int    `json:"fraudScore"`
	IsResidential  bool   `json:"isResidential"`
	IsBroadcast    bool   `json:"isBroadcast"`
}

type ipQualityResp struct {
	Info        checkupIPInfo      `json:"info"`
	IPPure      *checkupIPPureInfo `json:"ippure,omitempty"`
	Score       int                `json:"score"`
	Grade       string             `json:"grade"`
	Verdict     string             `json:"verdict"`
	NetworkType string             `json:"networkType"`
	Blacklists  []dnsblResult      `json:"blacklists"`
	ListedCount int                `json:"listedCount"`
	Signals     []string           `json:"signals"`
	CheckedAt   int64              `json:"checkedAt"`
}

const maxIPQualityCacheEntries = 512

type ipQualityInflightCall struct {
	done chan struct{}
	resp ipQualityResp
	err  error
}

type unlockInflightCall struct {
	done      chan struct{}
	items     []unlockItem
	checkedAt int64
}

// 检测结果由所有访问者共享缓存,不能跟着第一个请求的连接一起取消。
const checkupTimeout = 12 * time.Second

func detachedCheckupContext(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(ctx), checkupTimeout)
}

var errIPQualityIncomplete = errors.New("IP 质量检测未完成（情报或黑名单查询失败），请稍后重试")

// 外部数据源,测试中替换。
var (
	ipIntelSource  = fetchIPIntel
	ipPureSource   = fetchServerIPPure
	dnsblLookup    = (&net.Resolver{}).LookupHost
	unlockChecksFn = runUnlockChecks
)

var (
	ipQualityCacheMu sync.RWMutex
	ipQualityCache   = map[string]struct {
		resp      ipQualityResp
		expiresAt time.Time
	}{}
	ipQualityInflightMu sync.Mutex
	ipQualityInflight   = map[string]*ipQualityInflightCall{}

	serverIPPureMu      sync.Mutex
	serverIPPureCached  *checkupIPPureInfo
	serverIPPureExpires time.Time

	unlockCacheMu      sync.Mutex
	unlockCachedItems  []unlockItem
	unlockCachedAt     int64
	unlockCacheExpires time.Time
	unlockInflight     *unlockInflightCall

	checkupDomainRe = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$`)
)

func resolveServerExitTarget() string {
	if v := strings.TrimSpace(os.Getenv("SMARTREALM_EXIT_IP")); v != "" {
		return v
	}
	return strings.TrimSpace(os.Getenv("SMARTREALM_TARGET_IP"))
}

func isCGNATIP(ip net.IP) bool {
	if ip4 := ip.To4(); ip4 != nil {
		return ip4[0] == 100 && ip4[1] >= 64 && ip4[1] <= 127
	}
	return false
}

func isPublicRoutableIP(ip net.IP) bool {
	if ip == nil {
		return false
	}
	if !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsMulticast() || ip.IsUnspecified() || isCGNATIP(ip) {
		return false
	}
	return true
}

func isTrustedProxyAddr(remoteAddr string) bool {
	host, _, err := net.SplitHostPort(strings.TrimSpace(remoteAddr))
	if err != nil {
		host = strings.TrimSpace(remoteAddr)
	}
	ip := net.ParseIP(host)
	if ip == nil {
		return false
	}
	return ip.IsLoopback() || ip.IsPrivate()
}

func clientRemoteIP(r *http.Request) string {
	if isTrustedProxyAddr(r.RemoteAddr) {
		for _, h := range []string{"CF-Connecting-IP", "X-Real-IP", "X-Forwarded-For"} {
			v := strings.TrimSpace(r.Header.Get(h))
			if v == "" {
				continue
			}
			if idx := strings.Index(v, ","); idx >= 0 {
				v = strings.TrimSpace(v[:idx])
			}
			if ip := net.ParseIP(v); isPublicRoutableIP(ip) {
				return ip.String()
			}
		}
	}
	host, _, err := net.SplitHostPort(strings.TrimSpace(r.RemoteAddr))
	if err == nil {
		if ip := net.ParseIP(host); ip != nil {
			return ip.String()
		}
	}
	return strings.TrimSpace(r.RemoteAddr)
}

func fetchServerIPPure(ctx context.Context, wantIP string) *checkupIPPureInfo {
	target := resolveServerExitTarget()
	if target != "" && wantIP != target {
		return nil
	}
	serverIPPureMu.Lock()
	if serverIPPureCached != nil && time.Now().Before(serverIPPureExpires) {
		cp := *serverIPPureCached
		serverIPPureMu.Unlock()
		if strings.TrimSpace(cp.IP) == wantIP {
			return &cp
		}
		return nil
	}
	serverIPPureMu.Unlock()

	c := &http.Client{Timeout: 4 * time.Second}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://my.ippure.com/v1/info", nil)
	if err != nil {
		return nil
	}
	req.Header.Set("Accept", "application/json")
	resp, err := c.Do(req)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil
	}
	var d checkupIPPureInfo
	if json.NewDecoder(io.LimitReader(resp.Body, 32<<10)).Decode(&d) != nil || strings.TrimSpace(d.IP) == "" {
		return nil
	}
	serverIPPureMu.Lock()
	cp := d
	serverIPPureCached = &cp
	serverIPPureExpires = time.Now().Add(5 * time.Minute)
	serverIPPureMu.Unlock()
	if strings.TrimSpace(d.IP) == wantIP {
		return &d
	}
	return nil
}

func fetchIPIntel(ctx context.Context, ip string) checkupIPInfo {
	info := checkupIPInfo{IP: ip}
	client := &http.Client{Timeout: 4 * time.Second}

	// Primary: ip-api.com (rich hosting/proxy/mobile + ASN + timezone)
	u1 := fmt.Sprintf("http://ip-api.com/json/%s?fields=status,country,countryCode,regionName,city,isp,org,as,timezone,hosting,proxy,mobile,lat,lon,query", url.PathEscape(ip))
	if req, err := http.NewRequestWithContext(ctx, http.MethodGet, u1, nil); err == nil {
		if resp, err := client.Do(req); err == nil {
			defer resp.Body.Close()
			if resp.StatusCode == 200 {
				var d struct {
					Status      string  `json:"status"`
					Query       string  `json:"query"`
					Country     string  `json:"country"`
					CountryCode string  `json:"countryCode"`
					RegionName  string  `json:"regionName"`
					City        string  `json:"city"`
					ISP         string  `json:"isp"`
					Org         string  `json:"org"`
					AS          string  `json:"as"`
					Timezone    string  `json:"timezone"`
					Hosting     bool    `json:"hosting"`
					Proxy       bool    `json:"proxy"`
					Mobile      bool    `json:"mobile"`
					Lat         float64 `json:"lat"`
					Lon         float64 `json:"lon"`
				}
				if json.NewDecoder(io.LimitReader(resp.Body, 32<<10)).Decode(&d) == nil && d.Status == "success" {
					info.IP = d.Query
					info.Country = d.Country
					info.CountryCode = d.CountryCode
					info.Region = d.RegionName
					info.City = d.City
					info.ISP = d.ISP
					info.Org = d.Org
					info.ASN = d.AS
					info.Timezone = d.Timezone
					info.Hosting = d.Hosting
					info.Proxy = d.Proxy
					info.Mobile = d.Mobile
					info.Lat = d.Lat
					info.Lon = d.Lon
					info.Source = "ip-api"
					return info
				}
			}
		}
	}

	// Fallback: ipwho.is
	u2 := "https://ipwho.is/" + url.PathEscape(ip)
	if req, err := http.NewRequestWithContext(ctx, http.MethodGet, u2, nil); err == nil {
		if resp, err := client.Do(req); err == nil {
			defer resp.Body.Close()
			if resp.StatusCode == 200 {
				var d struct {
					Success     bool    `json:"success"`
					IP          string  `json:"ip"`
					Country     string  `json:"country"`
					CountryCode string  `json:"country_code"`
					Region      string  `json:"region"`
					City        string  `json:"city"`
					Lat         float64 `json:"latitude"`
					Lon         float64 `json:"longitude"`
					Connection  struct {
						ASN int    `json:"asn"`
						Org string `json:"org"`
						ISP string `json:"isp"`
					} `json:"connection"`
					Timezone struct {
						ID string `json:"id"`
					} `json:"timezone"`
				}
				if json.NewDecoder(io.LimitReader(resp.Body, 32<<10)).Decode(&d) == nil && d.Success {
					info.IP = d.IP
					info.Country = d.Country
					info.CountryCode = d.CountryCode
					info.Region = d.Region
					info.City = d.City
					info.ISP = d.Connection.ISP
					info.Org = d.Connection.Org
					if d.Connection.ASN > 0 {
						info.ASN = fmt.Sprintf("AS%d %s", d.Connection.ASN, d.Connection.Org)
					}
					info.Timezone = d.Timezone.ID
					info.Lat = d.Lat
					info.Lon = d.Lon
					info.Source = "ipwho.is"
				}
			}
		}
	}
	return info
}

// checkDNSBLs 查询各黑名单,返回有明确结论的结果和查询失败的名单。
// 只有 NXDOMAIN 表示"未收录";超时、解析器拒绝等说明不了任何问题,不能算作干净。
func checkDNSBLs(ctx context.Context, ipStr string) (results []dnsblResult, failed []string) {
	providers := []struct {
		name string
		zone string
	}{
		{"Spamhaus ZEN", "zen.spamhaus.org"},
		{"SpamCop", "bl.spamcop.net"},
		{"Barracuda", "b.barracudacentral.org"},
		{"DroneBL", "dnsbl.dronebl.org"},
		{"UCEPROTECT-L1", "dnsbl-1.uceprotect.net"},
	}
	results = []dnsblResult{}
	ip := net.ParseIP(ipStr).To4()
	if ip == nil {
		return results, nil
	}
	rev := fmt.Sprintf("%d.%d.%d.%d", ip[3], ip[2], ip[1], ip[0])
	listed := make([]bool, len(providers))
	known := make([]bool, len(providers))
	var wg sync.WaitGroup
	for i, p := range providers {
		wg.Add(1)
		go func(idx int, zone string) {
			defer wg.Done()
			c, cancel := context.WithTimeout(ctx, 2*time.Second)
			defer cancel()
			addrs, err := dnsblLookup(c, rev+"."+zone)
			if err != nil {
				var dnsErr *net.DNSError
				known[idx] = errors.As(err, &dnsErr) && dnsErr.IsNotFound
				return
			}
			// 127.0.0.x 为收录;其他地址(如 Spamhaus 的 127.255.255.x)表示查询被拒绝。
			for _, a := range addrs {
				if strings.HasPrefix(a, "127.0.0.") {
					listed[idx], known[idx] = true, true
					return
				}
			}
		}(i, p.zone)
	}
	wg.Wait()
	for i, p := range providers {
		if known[i] {
			results = append(results, dnsblResult{Provider: p.name, Listed: listed[i]})
		} else {
			failed = append(failed, p.name)
		}
	}
	return results, failed
}

func computeIPQuality(ctx context.Context, ip string) (ipQualityResp, error) {
	ipQualityCacheMu.RLock()
	if cached, ok := ipQualityCache[ip]; ok && time.Now().Before(cached.expiresAt) {
		ipQualityCacheMu.RUnlock()
		return cached.resp, nil
	}
	ipQualityCacheMu.RUnlock()

	ipQualityInflightMu.Lock()
	if call, ok := ipQualityInflight[ip]; ok {
		ipQualityInflightMu.Unlock()
		select {
		case <-call.done:
			return call.resp, call.err
		case <-ctx.Done():
			return ipQualityResp{}, ctx.Err()
		}
	}
	call := &ipQualityInflightCall{done: make(chan struct{})}
	ipQualityInflight[ip] = call
	ipQualityInflightMu.Unlock()
	defer func() {
		ipQualityInflightMu.Lock()
		delete(ipQualityInflight, ip)
		close(call.done)
		ipQualityInflightMu.Unlock()
	}()

	ctx, cancel := detachedCheckupContext(ctx)
	defer cancel()
	var info checkupIPInfo
	var bls []dnsblResult
	var blFailed []string
	var ippure *checkupIPPureInfo
	var wg sync.WaitGroup
	wg.Add(3)
	go func() {
		defer wg.Done()
		info = ipIntelSource(ctx, ip)
	}()
	go func() {
		defer wg.Done()
		bls, blFailed = checkDNSBLs(ctx, ip)
	}()
	go func() {
		defer wg.Done()
		ippure = ipPureSource(ctx, ip)
	}()
	wg.Wait()

	// 没有情报来源,或多数黑名单没查到结论时,给不出评分;不返回也不缓存"干净"的假结果。
	if info.Source == "" || len(blFailed) > len(bls) {
		call.err = errIPQualityIncomplete
		return ipQualityResp{}, call.err
	}

	listed := 0
	for _, b := range bls {
		if b.Listed {
			listed++
		}
	}

	score := 100
	signals := []string{}
	netType := "住宅 / 普通宽带"
	if info.Mobile {
		netType = "移动蜂窝网络"
	} else if info.Hosting {
		netType = "机房 / 云服务器 (IDC)"
		score -= 12
		signals = append(signals, "识别为数据中心 / 云服务商 ASN（部分严格风控站点可能触发验证码）")
	}
	if info.Proxy {
		score -= 22
		signals = append(signals, "公共代理 / VPN 标记命中")
	}
	if listed > 0 {
		score -= listed * 18
		signals = append(signals, fmt.Sprintf("命中 %d / %d 个邮件与反垃圾黑名单", listed, len(bls)))
	} else if len(bls) == 0 {
		signals = append(signals, "DNSBL 黑名单仅支持 IPv4，未检查")
	} else if len(blFailed) > 0 {
		signals = append(signals, fmt.Sprintf("已查到的 %d 个 DNSBL 黑名单均未命中", len(bls)))
	} else {
		signals = append(signals, fmt.Sprintf("全部 %d 个权威 DNSBL 黑名单均未命中", len(bls)))
	}
	if len(blFailed) > 0 {
		signals = append(signals, fmt.Sprintf("%d 个黑名单查询失败，未计入评分：%s", len(blFailed), strings.Join(blFailed, "、")))
	}
	if ippure != nil {
		if ippure.IsResidential {
			netType = "原生住宅家宽 (IPPure 认证)"
		}
		resTag := "非住宅"
		if ippure.IsResidential {
			resTag = "原生住宅"
		}
		bcTag := "原生非广播"
		if ippure.IsBroadcast {
			bcTag = "广播 IP"
		}
		signals = append(signals, fmt.Sprintf("IPPure 实测风险分 %d（越低越纯净）· %s · %s", ippure.FraudScore, resTag, bcTag))
		if ippure.FraudScore > 30 {
			score -= (ippure.FraudScore - 20) / 3
		}
	}
	if score < 0 {
		score = 0
	}

	grade, verdict := "A", "极佳 · 非常干净"
	switch {
	case score >= 92:
		grade, verdict = "A+", "极佳 · 纯净度优秀"
	case score >= 82:
		grade, verdict = "A", "良好 · 干净可用"
	case score >= 70:
		grade, verdict = "B", "正常 · 常规机房出口"
	case score >= 55:
		grade, verdict = "C", "一般 · 存在风控风险"
	default:
		grade, verdict = "D", "较差 · 建议更换出口"
	}

	resp := ipQualityResp{
		Info:        info,
		IPPure:      ippure,
		Score:       score,
		Grade:       grade,
		Verdict:     verdict,
		NetworkType: netType,
		Blacklists:  bls,
		ListedCount: listed,
		Signals:     signals,
		CheckedAt:   time.Now().Unix(),
	}

	ttl := 5 * time.Minute
	if len(blFailed) > 0 {
		ttl = time.Minute
	}
	now := time.Now()
	ipQualityCacheMu.Lock()
	if len(ipQualityCache) >= maxIPQualityCacheEntries {
		for k, v := range ipQualityCache {
			if now.After(v.expiresAt) {
				delete(ipQualityCache, k)
			}
		}
		for len(ipQualityCache) >= maxIPQualityCacheEntries {
			for k := range ipQualityCache {
				delete(ipQualityCache, k)
				break
			}
		}
	}
	ipQualityCache[ip] = struct {
		resp      ipQualityResp
		expiresAt time.Time
	}{resp: resp, expiresAt: now.Add(ttl)}
	ipQualityCacheMu.Unlock()

	call.resp = resp
	return resp, nil
}

type unlockItem struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Group     string `json:"group"`
	Status    string `json:"status"` // ok | blocked | timeout
	HTTPCode  int    `json:"httpCode"`
	LatencyMs int    `json:"latencyMs"`
	Note      string `json:"note"`
}

func runUnlockChecksCached(ctx context.Context) ([]unlockItem, int64) {
	unlockCacheMu.Lock()
	if len(unlockCachedItems) > 0 && time.Now().Before(unlockCacheExpires) {
		items := append([]unlockItem(nil), unlockCachedItems...)
		checkedAt := unlockCachedAt
		unlockCacheMu.Unlock()
		return items, checkedAt
	}
	if call := unlockInflight; call != nil {
		unlockCacheMu.Unlock()
		select {
		case <-call.done:
			return append([]unlockItem(nil), call.items...), call.checkedAt
		case <-ctx.Done():
			return []unlockItem{}, time.Now().Unix()
		}
	}
	call := &unlockInflightCall{done: make(chan struct{})}
	unlockInflight = call
	unlockCacheMu.Unlock()

	ctx, cancel := detachedCheckupContext(ctx)
	defer cancel()
	items := unlockChecksFn(ctx)
	call.items, call.checkedAt = items, time.Now().Unix()
	reachable := false
	for _, it := range items {
		if it.Status != "timeout" {
			reachable = true
			break
		}
	}

	unlockCacheMu.Lock()
	// 全部超时多半是服务器自身瞬时断网,不缓存,下次重新检测。
	if reachable {
		unlockCachedItems = append([]unlockItem(nil), items...)
		unlockCachedAt = call.checkedAt
		unlockCacheExpires = time.Now().Add(45 * time.Second)
	}
	unlockInflight = nil
	close(call.done)
	unlockCacheMu.Unlock()
	return items, call.checkedAt
}

func runUnlockChecks(ctx context.Context) []unlockItem {
	targets := []struct {
		id, name, group, url string
		okCodes              []int
	}{
		{"chatgpt", "ChatGPT", "AI 服务", "https://chatgpt.com/", []int{200, 301, 302, 307, 403}},
		{"openai-api", "OpenAI API", "AI 服务", "https://api.openai.com/v1/models", []int{200, 401}},
		{"claude", "Claude", "AI 服务", "https://claude.ai/", []int{200, 301, 302, 403}},
		{"gemini", "Google Gemini", "AI 服务", "https://gemini.google.com/", []int{200, 301, 302}},
		{"perplexity", "Perplexity", "AI 服务", "https://www.perplexity.ai/", []int{200, 301, 302, 403}},
		{"copilot", "GitHub Copilot", "AI 服务", "https://api.github.com/zen", []int{200}},

		{"youtube", "YouTube", "流媒体", "https://www.youtube.com/generate_204", []int{200, 204}},
		{"netflix", "Netflix", "流媒体", "https://www.netflix.com/title/80018499", []int{200, 301, 302}},
		{"disney", "Disney+", "流媒体", "https://www.disneyplus.com/", []int{200, 301, 302}},
		{"spotify", "Spotify", "流媒体", "https://open.spotify.com/", []int{200, 301, 302}},
		{"tiktok", "TikTok", "流媒体", "https://www.tiktok.com/", []int{200, 301, 302}},
		{"twitch", "Twitch", "流媒体", "https://www.twitch.tv/", []int{200, 301, 302}},

		{"google", "Google", "开发与社交", "https://www.google.com/generate_204", []int{200, 204}},
		{"github", "GitHub", "开发与社交", "https://github.com/", []int{200, 301, 302}},
		{"x", "X (Twitter)", "开发与社交", "https://x.com/", []int{200, 301, 302, 403}},
		{"telegram", "Telegram API", "开发与社交", "https://api.telegram.org/", []int{200, 301, 302, 404}},
		{"discord", "Discord", "开发与社交", "https://discord.com/", []int{200, 301, 302}},
		{"reddit", "Reddit", "开发与社交", "https://www.reddit.com/", []int{200, 301, 302}},
	}

	out := make([]unlockItem, len(targets))
	client := &http.Client{
		Timeout: 4 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	var wg sync.WaitGroup
	for i, t := range targets {
		wg.Add(1)
		go func(idx int, item struct {
			id, name, group, url string
			okCodes              []int
		}) {
			defer wg.Done()
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, item.url, nil)
			if err != nil {
				out[idx] = unlockItem{ID: item.id, Name: item.name, Group: item.group, Status: "timeout", Note: "请求构造失败"}
				return
			}
			req.Header.Set("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
			req.Header.Set("Accept-Language", "en-US,en;q=0.9")
			t0 := time.Now()
			resp, err := client.Do(req)
			ms := int(time.Since(t0).Milliseconds())
			if err != nil {
				out[idx] = unlockItem{ID: item.id, Name: item.name, Group: item.group, Status: "timeout", LatencyMs: ms, Note: "连接超时或不可达"}
				return
			}
			bodyBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 8192))
			resp.Body.Close()
			bodyLow := strings.ToLower(string(bodyBytes))

			ok := false
			for _, c := range item.okCodes {
				if resp.StatusCode == c {
					ok = true
					break
				}
			}
			// Do not blindly treat hard Cloudflare WAF/geo bans as OK on 403.
			if ok && resp.StatusCode == http.StatusForbidden {
				isCFChallenge := strings.EqualFold(strings.TrimSpace(resp.Header.Get("cf-mitigated")), "challenge") ||
					strings.Contains(bodyLow, "just a moment") ||
					strings.Contains(bodyLow, "checking your browser") ||
					strings.Contains(bodyLow, "cf_chl_opt")
				isHardBan := strings.Contains(bodyLow, "sorry, you have been blocked") ||
					strings.Contains(bodyLow, "unsupported_country") ||
					strings.Contains(bodyLow, "error 1020") ||
					strings.Contains(bodyLow, "error 1009")
				if isHardBan || (!isCFChallenge && len(bodyLow) > 0 && strings.Contains(bodyLow, "access denied")) {
					ok = false
				}
			}
			status := "blocked"
			note := fmt.Sprintf("HTTP %d", resp.StatusCode)
			if ok {
				status = "ok"
				if resp.StatusCode == 403 {
					note = "可达（CF 质询）"
				} else if resp.StatusCode == 401 {
					note = "API 可用"
				} else {
					note = "正常解锁"
				}
			} else if resp.StatusCode == 403 || resp.StatusCode == 451 {
				note = fmt.Sprintf("地区/风控拦截 (%d)", resp.StatusCode)
			}
			out[idx] = unlockItem{
				ID:        item.id,
				Name:      item.name,
				Group:     item.group,
				Status:    status,
				HTTPCode:  resp.StatusCode,
				LatencyMs: ms,
				Note:      note,
			}
		}(i, t)
	}
	wg.Wait()
	return out
}

type dohBenchItem struct {
	Name      string   `json:"name"`
	Endpoint  string   `json:"endpoint"`
	LatencyMs int      `json:"latencyMs"`
	Status    string   `json:"status"`
	Answers   []string `json:"answers"`
}

func runDNSBench(ctx context.Context, domain string) (map[string][]string, []dohBenchItem) {
	if domain == "" {
		domain = "cloudflare.com"
	}
	records := map[string][]string{}
	r := &net.Resolver{}
	c, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()

	if ips, err := r.LookupIPAddr(c, domain); err == nil {
		for _, ip := range ips {
			if ip.IP.To4() != nil {
				records["A"] = append(records["A"], ip.IP.String())
			} else {
				records["AAAA"] = append(records["AAAA"], ip.IP.String())
			}
		}
	}
	if cname, err := r.LookupCNAME(c, domain); err == nil && cname != "" && strings.TrimSuffix(cname, ".") != domain {
		records["CNAME"] = []string{strings.TrimSuffix(cname, ".")}
	}
	if mxs, err := r.LookupMX(c, domain); err == nil {
		for _, mx := range mxs {
			records["MX"] = append(records["MX"], fmt.Sprintf("%d %s", mx.Pref, strings.TrimSuffix(mx.Host, ".")))
		}
	}
	if nss, err := r.LookupNS(c, domain); err == nil {
		for _, ns := range nss {
			records["NS"] = append(records["NS"], strings.TrimSuffix(ns.Host, "."))
		}
	}
	if txts, err := r.LookupTXT(c, domain); err == nil {
		for i, t := range txts {
			if i >= 6 {
				break
			}
			if len(t) > 160 {
				t = t[:160] + "…"
			}
			records["TXT"] = append(records["TXT"], t)
		}
	}

	resolvers := []struct {
		name string
		url  string
	}{
		{"Cloudflare (1.1.1.1)", "https://cloudflare-dns.com/dns-query?type=A&name=" + url.QueryEscape(domain)},
		{"Google (8.8.8.8)", "https://dns.google/resolve?type=A&name=" + url.QueryEscape(domain)},
		{"AliDNS (223.5.5.5)", "https://dns.alidns.com/resolve?type=A&name=" + url.QueryEscape(domain)},
		{"DNSPod (119.29.29.29)", "https://doh.pub/resolve?type=A&name=" + url.QueryEscape(domain)},
		{"Quad9 (9.9.9.9)", "https://dns.quad9.net:5053/dns-query?type=A&name=" + url.QueryEscape(domain)},
	}
	benches := make([]dohBenchItem, len(resolvers))
	client := &http.Client{Timeout: 3 * time.Second}
	var wg sync.WaitGroup
	for i, res := range resolvers {
		wg.Add(1)
		go func(idx int, name, endpoint string) {
			defer wg.Done()
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
			if err != nil {
				benches[idx] = dohBenchItem{Name: name, Endpoint: endpoint, Status: "error"}
				return
			}
			req.Header.Set("Accept", "application/dns-json")
			t0 := time.Now()
			resp, err := client.Do(req)
			ms := int(time.Since(t0).Milliseconds())
			if err != nil {
				benches[idx] = dohBenchItem{Name: name, Endpoint: endpoint, Status: "timeout", LatencyMs: ms}
				return
			}
			defer resp.Body.Close()
			var ans struct {
				Answer []struct {
					Data string `json:"data"`
				} `json:"Answer"`
			}
			_ = json.NewDecoder(io.LimitReader(resp.Body, 32<<10)).Decode(&ans)
			vals := make([]string, 0, len(ans.Answer))
			for _, a := range ans.Answer {
				if a.Data != "" {
					vals = append(vals, a.Data)
				}
			}
			st := "ok"
			if resp.StatusCode >= 400 {
				st = "error"
			}
			benches[idx] = dohBenchItem{Name: name, Endpoint: endpoint, LatencyMs: ms, Status: st, Answers: vals}
		}(i, res.name, res.url)
	}
	wg.Wait()
	return records, benches
}

// NewCheckupHandler provides the self-hosted Network Perspective ("网络透视"),
// IP & Privacy ("IP 与隐私"), and Network & Connectivity ("网络与连通") APIs.
func NewCheckupHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "private, no-store")
		sub := strings.Trim(strings.TrimPrefix(r.URL.Path, "/api/checkup"), "/")

		switch {
		case r.Method == http.MethodGet && sub == "ping":
			w.WriteHeader(http.StatusNoContent)
			return

		case r.Method == http.MethodGet && sub == "whoami":
			w.Header().Set("Content-Type", "application/json")
			ip := clientRemoteIP(r)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ip":         ip,
				"userAgent":  r.UserAgent(),
				"protocol":   r.Proto,
				"serverTime": time.Now().UTC().Format(time.RFC3339),
				"exitTarget": resolveServerExitTarget(),
			})
			return

		case r.Method == http.MethodGet && sub == "ip-quality":
			w.Header().Set("Content-Type", "application/json")
			ip := strings.TrimSpace(r.URL.Query().Get("ip"))
			if ip == "" {
				ip = clientRemoteIP(r)
			}
			if parsed := net.ParseIP(ip); !isPublicRoutableIP(parsed) {
				// Fallback to exit server public IP if client came via loopback/docker
				if target := resolveServerExitTarget(); target != "" && r.URL.Query().Get("ip") == "" {
					ip = target
				} else {
					writeError(w, http.StatusBadRequest, errors.New("请输入有效的公网 IP 地址"))
					return
				}
			}
			quality, err := computeIPQuality(r.Context(), ip)
			if err != nil {
				writeError(w, http.StatusServiceUnavailable, errIPQualityIncomplete)
				return
			}
			_ = json.NewEncoder(w).Encode(quality)
			return

		case r.Method == http.MethodGet && sub == "unlock":
			w.Header().Set("Content-Type", "application/json")
			items, checkedAt := runUnlockChecksCached(r.Context())
			okCount, blockedCount, timeoutCount := 0, 0, 0
			for _, it := range items {
				switch it.Status {
				case "ok":
					okCount++
				case "blocked":
					blockedCount++
				default:
					timeoutCount++
				}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"items":     items,
				"ok":        okCount,
				"blocked":   blockedCount,
				"timeout":   timeoutCount,
				"total":     len(items),
				"checkedAt": checkedAt,
			})
			return

		case r.Method == http.MethodGet && sub == "dns":
			w.Header().Set("Content-Type", "application/json")
			domain := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("domain")))
			if domain == "" {
				domain = "cloudflare.com"
			}
			domain = strings.TrimSuffix(domain, ".")
			if len(domain) > 128 ||
				!checkupDomainRe.MatchString(domain) ||
				strings.HasSuffix(domain, ".local") ||
				strings.HasSuffix(domain, ".internal") ||
				strings.HasSuffix(domain, ".localhost") ||
				strings.HasSuffix(domain, ".lan") {
				writeError(w, http.StatusBadRequest, errors.New("请输入有效的公网域名"))
				return
			}
			records, benches := runDNSBench(r.Context(), domain)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"domain":    domain,
				"records":   records,
				"resolvers": benches,
				"checkedAt": time.Now().Unix(),
			})
			return

		case r.Method == http.MethodGet && sub == "speed/down":
			sz := 4 * 1024 * 1024
			if raw := r.URL.Query().Get("bytes"); raw != "" {
				if n, err := strconv.Atoi(raw); err == nil && n >= 65536 && n <= 8*1024*1024 {
					sz = n
				}
			}
			w.Header().Set("Content-Type", "application/octet-stream")
			w.Header().Set("Content-Length", strconv.Itoa(sz))
			chunk := make([]byte, 32768)
			for i := range chunk {
				chunk[i] = byte((i*31 + 17) & 0xff)
			}
			remaining := sz
			for remaining > 0 {
				n := len(chunk)
				if remaining < n {
					n = remaining
				}
				if _, err := w.Write(chunk[:n]); err != nil {
					return
				}
				remaining -= n
			}
			return

		case r.Method == http.MethodPost && sub == "speed/up":
			w.Header().Set("Content-Type", "application/json")
			n, _ := io.Copy(io.Discard, io.LimitReader(r.Body, 6*1024*1024))
			_ = json.NewEncoder(w).Encode(map[string]any{"received": n})
			return

		default:
			writeError(w, http.StatusNotFound, errors.New("未找到接口"))
		}
	})
}
