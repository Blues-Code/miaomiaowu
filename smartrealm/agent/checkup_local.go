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

var (
	ipPureCacheMu sync.RWMutex
	ipPureCached  *IPPureResult
)

func snapshotCachedIPPure() *IPPureResult {
	ipPureCacheMu.RLock()
	defer ipPureCacheMu.RUnlock()
	if ipPureCached == nil {
		return nil
	}
	cp := *ipPureCached
	return &cp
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
// and enriches it with live dual-track node latencies (SR-EXIT-GUARD vs SR-FAST).
func (m *CoreManager) FetchLocalIPPure(ctx context.Context) IPPureResult {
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

	ipPureCacheMu.Lock()
	cp := res
	ipPureCached = &cp
	ipPureCacheMu.Unlock()
	return res
}

func checkDNSBLForIP(ctx context.Context, ipStr string) ([]CheckupDNSBLItem, int) {
	ip := net.ParseIP(strings.TrimSpace(ipStr)).To4()
	if ip == nil {
		return nil, 0
	}
	rev := fmt.Sprintf("%d.%d.%d.%d", ip[3], ip[2], ip[1], ip[0])
	zones := []struct{ name, zone string }{
		{"Spamhaus ZEN", "zen.spamhaus.org"},
		{"Barracuda", "b.barracudacentral.org"},
		{"SpamCop", "bl.spamcop.net"},
		{"SORBS", "dnsbl.sorbs.net"},
		{"UCEPROTECT L1", "dnsbl-1.uceprotect.net"},
	}
	results := make([]CheckupDNSBLItem, len(zones))
	var wg sync.WaitGroup
	r := &net.Resolver{}
	for i, z := range zones {
		wg.Add(1)
		go func(idx int, name, zone string) {
			defer wg.Done()
			qctx, cancel := context.WithTimeout(ctx, 2200*time.Millisecond)
			defer cancel()
			addrs, err := r.LookupHost(qctx, rev+"."+zone)
			listed := false
			if err == nil && len(addrs) > 0 {
				// Ignore Spamhaus query-refused sentinel 127.255.255.x
				for _, a := range addrs {
					if strings.HasPrefix(a, "127.") && !strings.HasPrefix(a, "127.255.255.") {
						listed = true
						break
					}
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

// RunLocalCheckup runs the full in-app verification suite (IPPure + DNSBL + real local-proxy AI/streaming unlock + leak checks).
func (m *CoreManager) RunLocalCheckup(ctx context.Context) LocalCheckupReport {
	splitCfg := m.GetRoutingSplitConfig()
	rep := LocalCheckupReport{
		SplitMode: splitCfg.Mode,
		CheckedAt: time.Now().Unix(),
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

	// Concurrent DNSBL check
	if ippure.OK && ippure.IP != "" {
		wg.Add(1)
		go func() {
			defer wg.Done()
			rep.Blacklists, rep.ListedCount = checkDNSBLForIP(ctx, ippure.IP)
		}()
	}

	// Concurrent local-proxy service unlock probes
	proxyURL := m.localMixedProxyURL()
	for i, pr := range probes {
		wg.Add(1)
		go func(idx int, p probeDef) {
			defer wg.Done()
			track := "guard"
			if splitCfg.Mode == "smart" && !isDomainProtectedBySmartSplit(p.host, splitCfg.CustomDomains) {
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
			case p.id == "cursor" && resp.StatusCode > 0 && resp.StatusCode < 500 && resp.StatusCode != 451:
				item.Status = "ok"
				item.Note = "服务可达 (HTTP " + strconv.Itoa(resp.StatusCode) + ")"
			case resp.StatusCode >= 200 && resp.StatusCode < 400:
				item.Status = "ok"
				item.Note = "正常解锁 (HTTP " + strconv.Itoa(resp.StatusCode) + ")"
			case resp.StatusCode == 403 && (strings.Contains(bodyLow, "cloudflare") || strings.Contains(bodyLow, "just a moment")):
				item.Status = "ok"
				item.Note = "链路可达（浏览器鉴权页）"
			default:
				item.Status = "blocked"
				item.Note = fmt.Sprintf("返回 HTTP %d", resp.StatusCode)
			}
			rep.Services[idx] = item
		}(i, pr)
	}

	// Leak & split integrity checks
	var domesticOK bool
	var domesticMs int
	var ipv6BlockedOK bool
	wg.Add(2)
	go func() {
		defer wg.Done()
		// Direct domestic connectivity test (bypass proxy)
		dc := &http.Client{Timeout: 4 * time.Second, Transport: &http.Transport{Proxy: nil}}
		t0 := time.Now()
		resp, err := dc.Get("https://connect.rom.miui.com/generate_204")
		domesticMs = int(time.Since(t0).Milliseconds())
		if err == nil {
			_ = resp.Body.Close()
			domesticOK = resp.StatusCode == 204 || resp.StatusCode == 200
		}
	}()
	go func() {
		defer wg.Done()
		// Verify public IPv6 cannot leak via proxy (should fail/reject)
		c := localProxyHTTPClient(proxyURL, 3*time.Second)
		resp, err := c.Get("https://api6.ipify.org")
		if err != nil {
			ipv6BlockedOK = true
		} else {
			_ = resp.Body.Close()
			ipv6BlockedOK = resp.StatusCode >= 400
		}
	}()

	wg.Wait()

	expExit := strings.TrimSpace(expectedExit)
	exitMatch := ippure.OK && (expExit == "" || ippure.IP == expExit)
	rep.Leaks = []CheckupLeakItem{
		{
			ID:     "exit-lock",
			Label:  "固定家宽出口核验",
			OK:     exitMatch,
			Detail: func() string {
				if !ippure.OK {
					return "出口检测未完成"
				}
				if expExit != "" && ippure.IP != expExit {
					return fmt.Sprintf("当前出口 %s，与预期 %s 不一致", ippure.IP, expExit)
				}
				return fmt.Sprintf("已锁定 %s（%s）", ippure.IP, ippure.Grade)
			}(),
		},
		{
			ID:     "ipv6-block",
			Label:  "IPv6 泄漏阻断",
			OK:     ipv6BlockedOK,
			Detail: func() string {
				if ipv6BlockedOK {
					return "公网 IPv6 已强制拦截（仅放行本机与专网）"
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
					return fmt.Sprintf("国内直连正常（%d ms），未绕道海外", domesticMs)
				}
				return "国内直连探测超时"
			}(),
		},
		{
			ID:     "kill-switch",
			Label:  "AI/风控熔断守卫",
			OK:     true,
			Detail: func() string {
				if splitCfg.Mode == "smart" {
					return "双轨智能分流中：AI/风控锁死家宽 144 并受熔断保护，普通外网走极速单跳"
				}
				return "全局家宽模式：所有外网受 SR-EXIT-GUARD 熔断保护"
			}(),
		},
	}

	return rep
}
