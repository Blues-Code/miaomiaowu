package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

// IPPureResult mirrors https://my.ippure.com/v1/info plus local routing telemetry.
type IPPureResult struct {
	OK            bool   `json:"ok"`
	IP            string `json:"ip"`
	ASN           int    `json:"asn"`
	Org           string `json:"org"`
	Country       string `json:"country"`
	CountryCode   string `json:"countryCode"`
	Region        string `json:"region"`
	City          string `json:"city"`
	Timezone      string `json:"timezone"`
	FraudScore    int    `json:"fraudScore"`
	Grade         string `json:"grade"`
	Verdict       string `json:"verdict"`
	IsResidential bool   `json:"isResidential"`
	IsBroadcast   bool   `json:"isBroadcast"`
	LatencyMs     int    `json:"latencyMs"`
	CheckedAt     int64  `json:"checkedAt"`
	FastNode      string `json:"fastNode,omitempty"`
	FastDelayMs   int    `json:"fastDelayMs,omitempty"`
	GuardNode     string `json:"guardNode,omitempty"`
	GuardDelayMs  int    `json:"guardDelayMs,omitempty"`
	Error         string `json:"error,omitempty"`
}

type CheckupDNSBLItem struct {
	Provider string `json:"provider"`
	Listed   bool   `json:"listed"`
}

type CheckupServiceItem struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Group     string `json:"group"` // ai | dev | media
	Host      string `json:"host"`
	Track     string `json:"track"`  // guard | fast | direct
	Status    string `json:"status"` // ok | blocked | timeout
	HTTPCode  int    `json:"httpCode"`
	LatencyMs int    `json:"latencyMs"`
	Note      string `json:"note"`
}

type CheckupLeakItem struct {
	ID     string `json:"id"`
	Label  string `json:"label"`
	OK     bool   `json:"ok"`
	Status string `json:"status,omitempty"` // "ok" | "unknown" | "fail"
	Detail string `json:"detail"`
}

type LocalCheckupReport struct {
	IPPure      IPPureResult         `json:"ippure"`
	Blacklists  []CheckupDNSBLItem   `json:"blacklists"`
	ListedCount int                  `json:"listedCount"`
	Services    []CheckupServiceItem `json:"services"`
	Leaks       []CheckupLeakItem    `json:"leaks"`
	SplitMode   string               `json:"splitMode"`
	CheckedAt   int64                `json:"checkedAt"`
}

const ipPureCacheTTLSeconds = 900 // 15 minutes

var (
	ipPureCacheMu sync.RWMutex
	ipPureCached  *IPPureResult

	ipPureInflightMu  sync.Mutex
	ipPureInflightCh  chan struct{}
	ipPureInflightRes IPPureResult

	checkupInflightMu  sync.Mutex
	checkupInflightCh  chan struct{}
	checkupInflightRes LocalCheckupReport
)

func snapshotCachedIPPure() *IPPureResult {
	ipPureCacheMu.RLock()
	defer ipPureCacheMu.RUnlock()
	if ipPureCached == nil {
		return nil
	}
	if time.Now().Unix()-ipPureCached.CheckedAt > ipPureCacheTTLSeconds {
		return nil
	}
	cp := *ipPureCached
	return &cp
}

func setCachedIPPure(res IPPureResult) {
	ipPureCacheMu.Lock()
	cp := res
	ipPureCached = &cp
	ipPureCacheMu.Unlock()
}

func invalidateCachedIPPure() {
	ipPureCacheMu.Lock()
	ipPureCached = nil
	ipPureCacheMu.Unlock()
}

func gradeFromFraudScore(score int, isRes bool) (grade, verdict string) {
	switch {
	case score <= 15 && isRes:
		return "极纯净", "原生住宅低风险 · 极适合 AI / 严风控业务"
	case score <= 25:
		return "优秀", "风险分极低 · 可放心使用主流 AI 与海外服务"
	case score <= 50:
		return "良好", "风险中等偏低 · 多数站点正常放行"
	case score <= 75:
		return "一般", "存在一定风控风险 · 严风控站点可能触发验证"
	default:
		return "高风险", "风控得分偏高 · 建议核查出口 IP 状态"
	}
}

func localProxyHTTPClient(proxyAddr string, timeout time.Duration) *http.Client {
	tr := &http.Transport{
		DisableKeepAlives:     true,
		TLSHandshakeTimeout:   6 * time.Second,
		ResponseHeaderTimeout: timeout,
	}
	if strings.TrimSpace(proxyAddr) != "" {
		if pu, err := url.Parse(proxyAddr); err == nil {
			tr.Proxy = http.ProxyURL(pu)
		}
	}
	return &http.Client{
		Transport: tr,
		Timeout:   timeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 3 {
				return http.ErrUseLastResponse
			}
			return nil
		},
	}
}

func (m *CoreManager) localMixedProxyURL() string {
	return fmt.Sprintf("http://127.0.0.1:%d", managedMixedPort)
}

func (m *CoreManager) probeGroupDelay(ctx context.Context, groupName string) (activeNode string, delayMs int) {
	if m == nil {
		return "", 0
	}
	nowNode, ok := m.queryProxyGroupNow(ctx, groupName)
	if !ok {
		return "", 0
	}
	activeNode = nowNode
	u := "/proxies/" + url.PathEscape(groupName) + "/delay?url=" + url.QueryEscape("http://www.gstatic.com/generate_204") + "&timeout=4500"
	raw, code, err := clashRequest(ctx, m.controllerBaseURL(), m.secret, http.MethodGet, u, nil, 5*time.Second)
	if err == nil && code == http.StatusOK {
		var resp struct {
			Delay int `json:"delay"`
		}
		if json.Unmarshal(raw, &resp) == nil && resp.Delay > 0 {
			delayMs = resp.Delay
		}
	}
	return activeNode, delayMs
}

// FetchLocalIPPure queries https://my.ippure.com/v1/info directly through the local Mihomo proxy
// with singleflight coalescing, and enriches it with live dual-track node latencies.
func (m *CoreManager) FetchLocalIPPure(ctx context.Context) IPPureResult {
	ipPureInflightMu.Lock()
	if ch := ipPureInflightCh; ch != nil {
		ipPureInflightMu.Unlock()
		select {
		case <-ch:
			ipPureInflightMu.Lock()
			res := ipPureInflightRes
			ipPureInflightMu.Unlock()
			return res
		case <-ctx.Done():
			return IPPureResult{CheckedAt: time.Now().Unix(), Error: "检测已取消"}
		}
	}
	ch := make(chan struct{})
	ipPureInflightCh = ch
	ipPureInflightMu.Unlock()

	runCtx, cancel := context.WithTimeout(ctx, 14*time.Second)
	res := m.fetchLocalIPPureOnce(runCtx)
	cancel()

	ipPureInflightMu.Lock()
	ipPureInflightRes = res
	ipPureInflightCh = nil
	close(ch)
	ipPureInflightMu.Unlock()
	return res
}

func (m *CoreManager) fetchLocalIPPureOnce(ctx context.Context) IPPureResult {
	res := IPPureResult{CheckedAt: time.Now().Unix()}
	if m == nil || !m.IsRunning() {
		res.Error = "请先启动内置加速内核后再检测 IPPure 纯净度"
		return res
	}

	client := localProxyHTTPClient(m.localMixedProxyURL(), 10*time.Second)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://my.ippure.com/v1/info", nil)
	if err != nil {
		res.Error = err.Error()
		return res
	}
	req.Header.Set("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
	req.Header.Set("Accept", "application/json")

	t0 := time.Now()
	resp, err := client.Do(req)
	lat := int(time.Since(t0).Milliseconds())
	if err != nil {
		res.Error = "请求 IPPure 失败: " + err.Error()
		return res
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		res.Error = fmt.Sprintf("IPPure 返回 HTTP %d", resp.StatusCode)
		return res
	}
	var payload struct {
		IP             string `json:"ip"`
		ASN            int    `json:"asn"`
		ASOrganization string `json:"asOrganization"`
		Country        string `json:"country"`
		CountryCode    string `json:"countryCode"`
		Region         string `json:"region"`
		City           string `json:"city"`
		Timezone       string `json:"timezone"`
		FraudScore     int    `json:"fraudScore"`
		IsResidential  bool   `json:"isResidential"`
		IsBroadcast    bool   `json:"isBroadcast"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 32<<10)).Decode(&payload); err != nil {
		res.Error = "解析 IPPure 响应失败: " + err.Error()
		return res
	}
	if strings.TrimSpace(payload.IP) == "" {
		res.Error = "IPPure 未返回有效出口 IP"
		return res
	}

	grade, verdict := gradeFromFraudScore(payload.FraudScore, payload.IsResidential)
	res = IPPureResult{
		OK:            true,
		IP:            strings.TrimSpace(payload.IP),
		ASN:           payload.ASN,
		Org:           strings.TrimSpace(payload.ASOrganization),
		Country:       strings.TrimSpace(payload.Country),
		CountryCode:   strings.TrimSpace(payload.CountryCode),
		Region:        strings.TrimSpace(payload.Region),
		City:          strings.TrimSpace(payload.City),
		Timezone:      strings.TrimSpace(payload.Timezone),
		FraudScore:    payload.FraudScore,
		Grade:         grade,
		Verdict:       verdict,
		IsResidential: payload.IsResidential,
		IsBroadcast:   payload.IsBroadcast,
		LatencyMs:     lat,
		CheckedAt:     time.Now().Unix(),
	}

	// Enrich with dual-track latencies concurrently
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		gNode, gMs := m.probeGroupDelay(ctx, exitGuardGroupName)
		res.GuardNode = gNode
		res.GuardDelayMs = gMs
	}()
	go func() {
		defer wg.Done()
		fNode, fMs := m.probeGroupDelay(ctx, fastTrackGroupName)
		res.FastNode = fNode
		res.FastDelayMs = fMs
	}()
	wg.Wait()

	setCachedIPPure(res)
	go func() { _ = m.SaveSecurityStateNow() }()
	return res
}

// lookupDNSBLViaDoH resolves A records for a DNSBL query over HTTPS (DoH JSON) so TUN Fake-IP
// (198.18.x.x) can never hijack or bypass blacklist lookups.
func lookupDNSBLViaDoH(ctx context.Context, client *http.Client, qname string) ([]string, bool) {
	endpoints := []string{
		"https://cloudflare-dns.com/dns-query?type=A&name=" + url.QueryEscape(qname),
		"https://dns.quad9.net:5053/dns-query?type=A&name=" + url.QueryEscape(qname),
	}
	for _, ep := range endpoints {
		qctx, cancel := context.WithTimeout(ctx, 2500*time.Millisecond)
		req, err := http.NewRequestWithContext(qctx, http.MethodGet, ep, nil)
		if err != nil {
			cancel()
			continue
		}
		req.Header.Set("Accept", "application/dns-json")
		resp, err := client.Do(req)
		if err != nil {
			cancel()
			continue
		}
		var ans struct {
			Status int `json:"Status"`
			Answer []struct {
				Type int    `json:"type"`
				Data string `json:"data"`
			} `json:"Answer"`
		}
		decErr := json.NewDecoder(io.LimitReader(resp.Body, 16<<10)).Decode(&ans)
		_ = resp.Body.Close()
		cancel()
		if resp.StatusCode != http.StatusOK || decErr != nil {
			continue
		}
		var addrs []string
		for _, a := range ans.Answer {
			if a.Type == 1 && strings.TrimSpace(a.Data) != "" {
				addrs = append(addrs, strings.TrimSpace(a.Data))
			}
		}
		return addrs, true
	}
	return nil, false
}

func checkDNSBLForIP(ctx context.Context, proxyURL, ipStr string) ([]CheckupDNSBLItem, int) {
	zones := []struct{ name, zone string }{
		{"Spamhaus ZEN", "zen.spamhaus.org"},
		{"Barracuda", "b.barracudacentral.org"},
		{"SpamCop", "bl.spamcop.net"},
		{"DroneBL", "dnsbl.dronebl.org"},
		{"UCEPROTECT L1", "dnsbl-1.uceprotect.net"},
	}
	results := make([]CheckupDNSBLItem, len(zones))
	ip := net.ParseIP(strings.TrimSpace(ipStr)).To4()
	if ip == nil {
		for i, z := range zones {
			results[i] = CheckupDNSBLItem{Provider: z.name, Listed: false}
		}
		return results, 0
	}
	rev := fmt.Sprintf("%d.%d.%d.%d", ip[3], ip[2], ip[1], ip[0])
	dohClient := localProxyHTTPClient(proxyURL, 3*time.Second)
	var wg sync.WaitGroup
	r := &net.Resolver{}
	for i, z := range zones {
		wg.Add(1)
		go func(idx int, name, zone string) {
			defer wg.Done()
			qname := rev + "." + zone
			addrs, ok := lookupDNSBLViaDoH(ctx, dohClient, qname)
			if !ok {
				// Fallback to system resolver only when DoH fails (DNSBL zones are in fake-ip-filter).
				qctx, cancel := context.WithTimeout(ctx, 2*time.Second)
				addrs, _ = r.LookupHost(qctx, qname)
				cancel()
			}
			listed := false
			for _, a := range addrs {
				// Ignore Fake-IPs (198.18.x.x) and Spamhaus query-refused sentinel 127.255.255.x
				if strings.HasPrefix(a, "127.") && !strings.HasPrefix(a, "127.255.255.") {
					listed = true
					break
				}
			}
			results[idx] = CheckupDNSBLItem{Provider: name, Listed: listed}
		}(i, z.name, z.zone)
	}
	wg.Wait()
	listedCnt := 0
	for _, item := range results {
		if item.Listed {
			listedCnt++
		}
	}
	return results, listedCnt
}

func isCloudflareManagedChallenge(resp *http.Response, bodyLow string) bool {
	if strings.EqualFold(strings.TrimSpace(resp.Header.Get("cf-mitigated")), "challenge") {
		return true
	}
	if strings.Contains(bodyLow, "sorry, you have been blocked") ||
		strings.Contains(bodyLow, "error 1020") ||
		strings.Contains(bodyLow, "error 1009") ||
		strings.Contains(bodyLow, "access denied") {
		return false
	}
	return strings.Contains(bodyLow, "just a moment") ||
		strings.Contains(bodyLow, "checking your browser") ||
		strings.Contains(bodyLow, "cf_chl_opt")
}

func isDomesticCNDNSResolver(geo, ip string) bool {
	ipClean := strings.TrimSpace(ip)
	switch ipClean {
	case "114.114.114.114", "114.114.115.115", "223.5.5.5", "223.6.6.6", "119.29.29.29", "180.76.76.76", "182.254.116.116":
		return true
	}
	low := strings.ToLower(strings.TrimSpace(geo))
	if low == "" {
		return false
	}
	// Hong Kong / Taiwan / Macau resolvers are overseas egress, not mainland CN ISP leaks.
	if strings.Contains(low, "hong kong") || strings.Contains(low, "taiwan") || strings.Contains(low, "macau") || strings.Contains(low, "macao") {
		return false
	}
	for _, kw := range []string{
		"china", "chinanet", "chinatelecom", "china169", "unicom", "cmcc",
		"cnnic", "dnspod", "alidns", "alibaba", "tencent", "114dns", "cernet",
	} {
		if strings.Contains(low, kw) {
			return true
		}
	}
	return false
}

func probeDNSLeak(ctx context.Context, proxyURL string) (status string, detail string) {
	c := localProxyHTTPClient(proxyURL, 6*time.Second)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://edns.ip-api.com/json", nil)
	if err != nil {
		return "unknown", "代理端 DNS 探测初始化失败（状态未知）"
	}
	req.Header.Set("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
	req.Header.Set("Accept", "application/json")
	resp, err := c.Do(req)
	if err != nil {
		return "unknown", "代理端 DNS 解析器探测超时（状态未知），可稍后重新体检"
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "unknown", fmt.Sprintf("代理端 DNS 探测返回 HTTP %d（状态未知）", resp.StatusCode)
	}
	var payload struct {
		DNS struct {
			IP  string `json:"ip"`
			Geo string `json:"geo"`
		} `json:"dns"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 16<<10)).Decode(&payload); err != nil {
		return "unknown", "代理端 DNS 探测响应解析失败（状态未知）"
	}
	dnsIP := strings.TrimSpace(payload.DNS.IP)
	dnsGeo := strings.TrimSpace(payload.DNS.Geo)
	if dnsIP == "" && dnsGeo == "" {
		return "unknown", "未获取到有效 DNS 解析器信息（状态未知）"
	}
	if isDomesticCNDNSResolver(dnsGeo, dnsIP) {
		return "fail", fmt.Sprintf("检测到代理海外域名 DNS 回落至国内解析器：%s（%s），建议开启 TUN 模式", dnsIP, dnsGeo)
	}
	if dnsGeo != "" {
		return "ok", fmt.Sprintf("代理远端 DNS 解析器为 %s（%s），未回落至国内运营商解析器", dnsIP, dnsGeo)
	}
	return "ok", fmt.Sprintf("代理远端 DNS 解析器为 %s，未回落至国内运营商解析器", dnsIP)
}

// RunLocalCheckup runs the full in-app verification suite with singleflight coalescing.
func (m *CoreManager) RunLocalCheckup(ctx context.Context) LocalCheckupReport {
	checkupInflightMu.Lock()
	if ch := checkupInflightCh; ch != nil {
		checkupInflightMu.Unlock()
		select {
		case <-ch:
			checkupInflightMu.Lock()
			res := checkupInflightRes
			checkupInflightMu.Unlock()
			return res
		case <-ctx.Done():
			return LocalCheckupReport{
				Blacklists: []CheckupDNSBLItem{},
				Services:   []CheckupServiceItem{},
				Leaks:      []CheckupLeakItem{},
				CheckedAt:  time.Now().Unix(),
			}
		}
	}
	ch := make(chan struct{})
	checkupInflightCh = ch
	checkupInflightMu.Unlock()

	runCtx, cancel := context.WithTimeout(ctx, 25*time.Second)
	rep := m.runLocalCheckupOnce(runCtx)
	cancel()

	checkupInflightMu.Lock()
	checkupInflightRes = rep
	checkupInflightCh = nil
	close(ch)
	checkupInflightMu.Unlock()
	m.recordCheckupSnapshot(rep)
	go func() {
		sCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = m.SyncSecurityToCloud(sCtx)
	}()
	return rep
}

func (m *CoreManager) runLocalCheckupOnce(ctx context.Context) LocalCheckupReport {
	splitCfg := m.GetRoutingSplitConfig()
	st := m.Status(false)
	smartActive := splitCfg.Mode == "smart" && st.FastAvailable

	rep := LocalCheckupReport{
		Blacklists: []CheckupDNSBLItem{},
		Services:   []CheckupServiceItem{},
		Leaks:      []CheckupLeakItem{},
		SplitMode:  splitCfg.Mode,
		CheckedAt:  time.Now().Unix(),
	}

	if m == nil || !m.IsRunning() {
		rep.IPPure = IPPureResult{
			CheckedAt: rep.CheckedAt,
			Error:     "内置加速内核未运行，请先启动后再进行全面体检",
		}
		conf := m.DetectProxyConflicts(true)
		rep.Leaks = []CheckupLeakItem{
			{ID: "exit-lock", Label: "固定家宽出口核验", OK: false, Detail: "内置加速内核未运行"},
			{ID: "dns-leak", Label: "DNS 出口防泄漏", OK: false, Detail: "内置加速内核未运行"},
			{ID: "ipv6-block", Label: "IPv6 泄漏阻断", OK: false, Detail: "内置加速内核未运行，未接管流量"},
			{ID: "domestic-direct", Label: "国内直连分流", OK: false, Detail: "内置加速内核未运行"},
			{ID: "kill-switch", Label: "AI/风控熔断守卫", OK: false, Detail: "内置加速内核未运行"},
			{ID: "proxy-conflict", Label: "代理环境与防套娃", OK: !conf.HasConflict, Detail: conf.Summary},
		}
		return rep
	}

	// 1. Run IPPure purity check first (also yields exit IP for DNSBL & leak checks)
	ippure := m.FetchLocalIPPure(ctx)
	rep.IPPure = ippure

	type probeDef struct {
		id    string
		name  string
		group string
		url   string
		host  string
	}
	probes := []probeDef{
		{id: "claude", name: "Claude", group: "ai", url: "https://claude.ai/login", host: "claude.ai"},
		{id: "chatgpt", name: "ChatGPT", group: "ai", url: "https://chatgpt.com/", host: "chatgpt.com"},
		{id: "openai", name: "OpenAI API", group: "ai", url: "https://api.openai.com/v1/models", host: "api.openai.com"},
		{id: "gemini", name: "Google Gemini", group: "ai", url: "https://gemini.google.com/", host: "gemini.google.com"},
		{id: "cursor", name: "Cursor AI", group: "ai", url: "https://api2.cursor.sh/", host: "api2.cursor.sh"},
		{id: "github", name: "GitHub", group: "dev", url: "https://github.com/", host: "github.com"},
		{id: "google", name: "Google", group: "dev", url: "https://www.google.com/generate_204", host: "www.google.com"},
		{id: "youtube", name: "YouTube", group: "media", url: "https://www.youtube.com/generate_204", host: "www.youtube.com"},
		{id: "netflix", name: "Netflix", group: "media", url: "https://www.netflix.com/title/80018499", host: "www.netflix.com"},
		{id: "spotify", name: "Spotify", group: "media", url: "https://open.spotify.com/", host: "open.spotify.com"},
	}

	rep.Services = make([]CheckupServiceItem, len(probes))
	var wg sync.WaitGroup
	proxyURL := m.localMixedProxyURL()

	// Concurrent DNSBL check (via DoH over proxy so Fake-IP never hijacks it)
	if ippure.OK && ippure.IP != "" {
		wg.Add(1)
		go func() {
			defer wg.Done()
			rep.Blacklists, rep.ListedCount = checkDNSBLForIP(ctx, proxyURL, ippure.IP)
		}()
	}

	// Concurrent local-proxy service unlock probes
	for i, pr := range probes {
		wg.Add(1)
		go func(idx int, p probeDef) {
			defer wg.Done()
			track := "guard"
			// 白名单在两种模式下都生效，先判断它。
			if (guardLockPolicy{direct: splitCfg.DirectDomains, off: splitCfg.DisabledGroups}).whitelisted(p.host) {
				track = "direct"
			} else if smartActive && !isDomainProtectedBySmartSplit(p.host, splitCfg.CustomDomains, splitCfg.DisabledGroups...) {
				track = "fast"
			}
			item := CheckupServiceItem{
				ID:    p.id,
				Name:  p.name,
				Group: p.group,
				Host:  p.host,
				Track: track,
			}
			c := localProxyHTTPClient(proxyURL, 7*time.Second)
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, p.url, nil)
			if err != nil {
				item.Status = "timeout"
				item.Note = err.Error()
				rep.Services[idx] = item
				return
			}
			req.Header.Set("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
			t0 := time.Now()
			resp, err := c.Do(req)
			item.LatencyMs = int(time.Since(t0).Milliseconds())
			if err != nil {
				item.Status = "timeout"
				item.Note = "连接超时或中断"
				rep.Services[idx] = item
				return
			}
			defer resp.Body.Close()
			bodyBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 16<<10))
			bodyLow := strings.ToLower(string(bodyBytes))
			item.HTTPCode = resp.StatusCode

			switch {
			case resp.StatusCode == 451 || strings.Contains(bodyLow, "unsupported_country") || strings.Contains(bodyLow, "not available in your country"):
				item.Status = "blocked"
				item.Note = "地区受限 (" + strconv.Itoa(resp.StatusCode) + ")"
			case p.id == "openai" && (resp.StatusCode == 401 || resp.StatusCode == 200):
				item.Status = "ok"
				item.Note = "API 正常可达"
			case p.id == "cursor" && resp.StatusCode > 0 && resp.StatusCode < 500 && resp.StatusCode != 451 && resp.StatusCode != 403:
				item.Status = "ok"
				item.Note = "服务可达 (HTTP " + strconv.Itoa(resp.StatusCode) + ")"
			case resp.StatusCode >= 200 && resp.StatusCode < 400:
				item.Status = "ok"
				item.Note = "正常解锁 (HTTP " + strconv.Itoa(resp.StatusCode) + ")"
			case resp.StatusCode == 403 && isCloudflareManagedChallenge(resp, bodyLow):
				item.Status = "ok"
				item.Note = "链路可达（CF 浏览器鉴权）"
			default:
				item.Status = "blocked"
				item.Note = fmt.Sprintf("拦截或受限 (HTTP %d)", resp.StatusCode)
			}
			rep.Services[idx] = item
		}(i, pr)
	}

	// Leak & split integrity checks
	var domesticOK bool
	var domesticMs int
	var ipv6BlockedOK bool
	var dnsLeakStatus string
	var dnsLeakDetail string
	var conflictRep ProxyConflictReport
	wg.Add(4)
	go func() {
		defer wg.Done()
		dnsLeakStatus, dnsLeakDetail = probeDNSLeak(ctx, proxyURL)
	}()
	go func() {
		defer wg.Done()
		conflictRep = m.DetectProxyConflicts(true)
	}()
	go func() {
		defer wg.Done()
		// Probe domestic endpoint THROUGH local Mihomo proxy to verify China DIRECT rule works cleanly.
		c := localProxyHTTPClient(proxyURL, 4*time.Second)
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://connect.rom.miui.com/generate_204", nil)
		if err != nil {
			return
		}
		t0 := time.Now()
		resp, err := c.Do(req)
		domesticMs = int(time.Since(t0).Milliseconds())
		if err == nil {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1024))
			_ = resp.Body.Close()
			domesticOK = resp.StatusCode == 204 || resp.StatusCode == 200
		}
	}()
	go func() {
		defer wg.Done()
		// Verify public IPv6 cannot leak via proxy (requires active core + IPv6 REJECT rule + probe blocked).
		if !st.IPv6Rejected {
			ipv6BlockedOK = false
			return
		}
		c := localProxyHTTPClient(proxyURL, 3*time.Second)
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://api6.ipify.org", nil)
		if err != nil {
			return
		}
		resp, err := c.Do(req)
		if err != nil {
			ipv6BlockedOK = m.IsRunning()
		} else {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 512))
			_ = resp.Body.Close()
			ipv6BlockedOK = resp.StatusCode >= 400
		}
	}()

	wg.Wait()

	m.mu.Lock()
	expExit := m.cfg.effectiveExpectedExit()
	m.mu.Unlock()
	exitMatch := ippure.OK && (expExit == "" || ippure.IP == expExit)
	killSwitchOK := m.IsRunning() && !st.ExitGuardBlocked && (expExit == "" || exitMatch)
	exitLabel := "固定家宽"
	if expExit != "" {
		exitLabel = "固定出口 " + expExit
	}

	rep.Leaks = []CheckupLeakItem{
		{
			ID:     "exit-lock",
			Label:  "固定家宽出口核验",
			OK:     exitMatch,
			Detail: func() string {
				if !ippure.OK {
					return "出口检测未完成：" + ippure.Error
				}
				if expExit != "" && ippure.IP != expExit {
					return fmt.Sprintf("当前出口 %s，与预期 %s 不一致", ippure.IP, expExit)
				}
				return fmt.Sprintf("已锁定 %s（%s）", ippure.IP, ippure.Grade)
			}(),
		},
		{
			ID:     "dns-leak",
			Label:  "代理 DNS 出口核验",
			OK:     dnsLeakStatus == "ok",
			Status: dnsLeakStatus,
			Detail: dnsLeakDetail,
		},
		{
			ID:     "ipv6-block",
			Label:  "IPv6 泄漏阻断",
			OK:     ipv6BlockedOK,
			Detail: func() string {
				if ipv6BlockedOK {
					return "公网 IPv6 已强制拦截（仅放行本机与专网）"
				}
				if !st.IPv6Rejected {
					return "未检测到 IPv6 阻断规则，请同步订阅或重启内核"
				}
				return "检测到公网 IPv6 可达，建议检查防泄漏规则"
			}(),
		},
		{
			ID:     "domestic-direct",
			Label:  "国内直连分流",
			OK:     domesticOK,
			Detail: func() string {
				if domesticOK {
					return fmt.Sprintf("经代理规则命中直连（%d ms），国内站点未绕道海外", domesticMs)
				}
				return "国内直连探测超时"
			}(),
		},
		{
			ID:     "kill-switch",
			Label:  "AI/风控熔断守卫",
			OK:     killSwitchOK,
			Detail: func() string {
				if st.ExitGuardBlocked {
					return "出口熔断已触发（SR-EXIT-GUARD = REJECT），正在阻断非预期外网流量"
				}
				if smartActive {
					return fmt.Sprintf("双轨智能分流生效中：AI/风控锁死 %s 并阻断 QUIC，其余外网走极速单跳", exitLabel)
				}
				if splitCfg.Mode == "smart" && !st.FastAvailable {
					return fmt.Sprintf("订阅缺少单跳节点，已自动降级为全局模式（全部外网受 %s 保护）", exitLabel)
				}
				return fmt.Sprintf("全局家宽模式：所有外网受 %s 熔断保护", exitLabel)
			}(),
		},
		{
			ID:     "proxy-conflict",
			Label:  "代理环境与防套娃",
			OK:     !conflictRep.HasConflict,
			Detail: conflictRep.Summary,
		},
	}

	return rep
}
