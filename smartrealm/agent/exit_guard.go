package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// 出口熔断的判定。两种情况要分开看：
//
//   - 出口 IP 变了：流量已经从别处出去，立即熔断，不等第二次。
//   - 暂时连不上：代理组里每条线路的终点都是固定出口，连不上时流量只会失败，不会从别处出去。
//     丢包多的网络里这很常见（重发一次连接请求就要多等 1~3 秒），立刻熔断只会把还能用的连接也切断，
//     所以要连续失败够次数、也持续够久才熔断。
const (
	exitProbeTimeout   = 12 * time.Second // 一次检测的总时限
	exitProbeStagger   = 2500 * time.Millisecond
	exitGuardMinFails  = 3
	exitGuardMinOutage = 30 * time.Second
	// 内核刚启动时节点还没测完；Windows 的 TUN 网卡还要十几秒才就绪，这段时间的失败不算。
	exitGuardStartGrace = 25 * time.Second
)

// exitOutage 记录一段连续的“连不上”。
type exitOutage struct {
	fails int
	since time.Time // 第一次失败的那次检测是什么时候开始的
}

// add 记下一次失败，返回是否该熔断。began 是这次检测的开始时间，engineStart 是内核最近一次启动的时间。
func (o *exitOutage) add(began, now, engineStart time.Time) bool {
	if began.Before(engineStart.Add(exitGuardStartGrace)) {
		*o = exitOutage{}
		return false
	}
	if o.fails == 0 {
		o.since = began
	}
	o.fails++
	return o.fails >= exitGuardMinFails && now.Sub(o.since) >= exitGuardMinOutage
}

// exitProbeErrorText 把检测失败的原因说成用户看得懂的话，原始错误只进日志。
func exitProbeErrorText(err error) string {
	var ne net.Error
	if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &ne) && ne.Timeout()) {
		return "连接超时"
	}
	return "连接中断"
}

// firstExitIP 依次向各地址查询出口 IP：前一个在 stagger 内没有结果就同时问下一个，用最先返回的那个。
// 一个连接卡住时不必等它超时，也不会占掉其他地址的时间。
func firstExitIP(ctx context.Context, urls []string, stagger time.Duration, fetch func(context.Context, string) (string, error)) (string, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	type result struct {
		ip  string
		err error
	}
	results := make(chan result, len(urls))
	next, pending := 0, 0
	start := func() {
		if next >= len(urls) {
			return
		}
		u := urls[next]
		next++
		pending++
		go func() {
			ip, err := fetch(ctx, u)
			results <- result{ip, err}
		}()
	}
	tick := time.NewTicker(stagger)
	defer tick.Stop()
	lastErr := errors.New("exit IP probe failed")
	for start(); pending > 0; {
		select {
		case r := <-results:
			if r.err == nil {
				return r.ip, nil
			}
			pending--
			lastErr = r.err
			start() // 已经失败的不用再等，马上问下一个
		case <-tick.C:
			start()
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}
	return "", lastErr
}

// probeManagedExitIP 经内置内核查询当前的出口 IP。
func (m *CoreManager) probeManagedExitIP(ctx context.Context) (string, error) {
	client := &http.Client{Transport: &http.Transport{
		Proxy:             http.ProxyURL(&url.URL{Scheme: "http", Host: fmt.Sprintf("127.0.0.1:%d", managedMixedPort)}),
		DisableKeepAlives: true,
	}}
	urls := make([]string, 0, len(managedExitIPProbeEndpoints))
	for _, ep := range managedExitIPProbeEndpoints {
		urls = append(urls, ep.url)
	}
	return firstExitIP(ctx, urls, exitProbeStagger, func(ctx context.Context, u string) (string, error) {
		return fetchExitIP(ctx, client, u)
	})
}

func fetchExitIP(ctx context.Context, client *http.Client, u string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "CloudRealm-ExitGuard/"+agentVersion)
	req.Close = true // 每次都新建连接：复用旧连接会测到切换节点之前的出口
	resp, err := client.Do(req)
	if err != nil {
		return "", err // 错误里已经带着地址
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("%s HTTP %d", u, resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 128))
	if err != nil {
		return "", fmt.Errorf("%s: %w", u, err)
	}
	ip := strings.TrimSpace(string(raw))
	if net.ParseIP(ip) == nil {
		return "", fmt.Errorf("%s invalid IP %q", u, ip)
	}
	return ip, nil
}
