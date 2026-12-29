package handler

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// stubCheckup 替换外部数据源。dns 决定每次黑名单查询的结果。
func stubCheckup(t *testing.T, intel func(context.Context) checkupIPInfo, dns func(host string) ([]string, error)) {
	t.Helper()
	oldIntel, oldPure, oldDNS := ipIntelSource, ipPureSource, dnsblLookup
	t.Cleanup(func() { ipIntelSource, ipPureSource, dnsblLookup = oldIntel, oldPure, oldDNS })
	ipIntelSource = func(ctx context.Context, _ string) checkupIPInfo { return intel(ctx) }
	ipPureSource = func(context.Context, string) *checkupIPPureInfo { return nil }
	dnsblLookup = func(_ context.Context, host string) ([]string, error) { return dns(host) }
}

func ipQuality(ctx context.Context, ip string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodGet, "/api/checkup/ip-quality?ip="+ip, nil).WithContext(ctx)
	w := httptest.NewRecorder()
	NewCheckupHandler().ServeHTTP(w, r)
	return w
}

var (
	okIntel  = func(context.Context) checkupIPInfo { return checkupIPInfo{Source: "stub", Country: "HK"} }
	nxDomain = func(string) ([]string, error) { return nil, &net.DNSError{IsNotFound: true} }
	dnsDown  = func(string) ([]string, error) { return nil, &net.DNSError{IsTimeout: true} }
)

func TestIPQualityFailureIsNotCachedAsClean(t *testing.T) {
	stubCheckup(t, okIntel, dnsDown)
	if w := ipQuality(context.Background(), "198.51.100.21"); w.Code != http.StatusServiceUnavailable {
		t.Fatalf("黑名单全部查询失败: %d %s", w.Code, w.Body.String())
	}
	stubCheckup(t, func(context.Context) checkupIPInfo { return checkupIPInfo{} }, nxDomain)
	if w := ipQuality(context.Background(), "198.51.100.21"); w.Code != http.StatusServiceUnavailable {
		t.Fatalf("没有情报来源: %d %s", w.Code, w.Body.String())
	}
	// 数据源恢复后立即得到真实结果,之前的失败没有进缓存。
	stubCheckup(t, okIntel, func(string) ([]string, error) { return []string{"127.0.0.2"}, nil })
	if w := ipQuality(context.Background(), "198.51.100.21"); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"listed":true`) {
		t.Fatalf("恢复后: %d %s", w.Code, w.Body.String())
	}
}

func TestIPQualityIgnoresCallerCancellation(t *testing.T) {
	stubCheckup(t, func(ctx context.Context) checkupIPInfo {
		if ctx.Err() != nil {
			return checkupIPInfo{}
		}
		return okIntel(ctx)
	}, nxDomain)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if w := ipQuality(ctx, "198.51.100.22"); w.Code != http.StatusOK {
		t.Fatalf("访客断开不应影响共享结果: %d %s", w.Code, w.Body.String())
	}
}

func TestDNSBLOnlyNXDOMAINIsClean(t *testing.T) {
	stubCheckup(t, okIntel, func(host string) ([]string, error) {
		switch {
		case strings.HasSuffix(host, "dnsbl.dronebl.org"):
			return nil, errors.New("i/o timeout")
		case strings.HasSuffix(host, "dnsbl-1.uceprotect.net"):
			return []string{"127.255.255.254"}, nil // 拒绝查询
		}
		return nil, &net.DNSError{IsNotFound: true}
	})
	results, failed := checkDNSBLs(context.Background(), "198.51.100.23")
	if strings.Join(failed, ",") != "DroneBL,UCEPROTECT-L1" {
		t.Fatalf("查询失败的名单 = %v", failed)
	}
	for _, r := range results {
		if r.Listed || r.Provider == "DroneBL" {
			t.Fatalf("结果 = %+v", results)
		}
	}
	if w := ipQuality(context.Background(), "198.51.100.23"); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "2 个黑名单查询失败") {
		t.Fatalf("部分失败应注明: %d %s", w.Code, w.Body.String())
	}
}

func TestUnlockAllTimeoutsAreNotCached(t *testing.T) {
	reset := func() {
		unlockCacheMu.Lock()
		unlockCachedItems, unlockCacheExpires = nil, unlockCacheExpires.AddDate(-1, 0, 0)
		unlockCacheMu.Unlock()
	}
	old := unlockChecksFn
	t.Cleanup(func() { unlockChecksFn = old; reset() })
	reset()
	status, calls := "timeout", 0
	unlockChecksFn = func(ctx context.Context) []unlockItem {
		calls++
		if ctx.Err() != nil {
			t.Error("检测不应跟着访客的连接取消")
		}
		return []unlockItem{{ID: "a", Status: status}}
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	runUnlockChecksCached(ctx)
	status = "ok"
	for i := 0; i < 2; i++ {
		if items, _ := runUnlockChecksCached(context.Background()); len(items) != 1 || items[0].Status != "ok" {
			t.Fatalf("第 %d 次结果 = %+v", i+1, items)
		}
	}
	if calls != 2 {
		t.Fatalf("检测了 %d 次, 期望 2 次(超时不缓存,成功缓存)", calls)
	}
}
