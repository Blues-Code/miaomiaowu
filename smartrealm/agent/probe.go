package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"strconv"
	"sync"
	"time"
)

const latencyURL = "https://www.gstatic.com/generate_204"

// Set by the deployment build; a server-provided target must agree with it.
var expectedExit string

func (c *AgentConfig) resolveProxy(ctx context.Context, base string) error {
	return c.resolveProxyWithSecret(ctx, base, c.effectiveClashSecret(), false)
}

func (c *AgentConfig) resolveProxyWithSecret(ctx context.Context, base, secret string, forceController bool) error {
	proxyStr := c.ProxyURL
	if forceController || proxyStr == "" {
		raw, code, err := clashRequest(ctx, base, secret, "GET", "/configs", nil, 3*time.Second)
		var ports struct {
			Mixed int `json:"mixed-port"`
			Socks int `json:"socks-port"`
			HTTP  int `json:"port"`
		}
		if err != nil || code != 200 || json.Unmarshal(raw, &ports) != nil {
			return errors.New("cannot read Mihomo proxy ports; set --proxy")
		}
		api, err := url.Parse(base)
		if err != nil {
			return err
		}
		port, scheme := ports.Mixed, "socks5h"
		if port == 0 {
			port = ports.Socks
		}
		if port == 0 {
			port, scheme = ports.HTTP, "http"
		}
		if port < 1 || port > 65535 {
			return errors.New("no active Mihomo proxy port; set --proxy")
		}
		proxyStr = scheme + "://" + net.JoinHostPort(api.Hostname(), strconv.Itoa(port))
		if !forceController {
			c.ProxyURL = proxyStr
		}
	}
	u, err := url.Parse(proxyStr)
	if err != nil || u.Hostname() == "" || (u.Scheme != "socks5" && u.Scheme != "socks5h" && u.Scheme != "http" && u.Scheme != "https") {
		return errors.New("invalid proxy URL")
	}
	c.transport = &http.Transport{Proxy: http.ProxyURL(u), ForceAttemptHTTP2: true, IdleConnTimeout: 30 * time.Second}
	return nil
}

func noRedirect(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

func measurePair(ctx context.Context, tr *http.Transport, endpoint string) (int, int, error) {
	fresh := tr.Clone()
	defer fresh.CloseIdleConnections()
	client := http.Client{Transport: fresh, Timeout: 6 * time.Second, CheckRedirect: noRedirect}
	var first net.Conn
	var ms [2]int
	for i := range ms {
		var got httptrace.GotConnInfo
		trace := &httptrace.ClientTrace{GotConn: func(info httptrace.GotConnInfo) { got = info }}
		req, err := http.NewRequestWithContext(httptrace.WithClientTrace(ctx, trace), "GET", endpoint, nil)
		if err != nil {
			return ms[0], 0, err
		}
		start := time.Now()
		resp, err := client.Do(req)
		if err != nil {
			return ms[0], 0, err
		}
		_, err = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		if err != nil || resp.StatusCode != 204 || got.Conn == nil || got.Reused != (i == 1) || (i == 1 && got.Conn != first) {
			return ms[0], 0, errors.New("expected 204 and same connection on second request")
		}
		first = got.Conn
		ms[i] = max(1, int(time.Since(start).Milliseconds()))
	}
	return ms[0], ms[1], nil
}

// exitIP 查询当前出口 IPv4。与熔断检测共用地址表和竞速逻辑：单个连接在丢包线路上卡住时，
// 只问一个地址会让整次状态上报作废，节点、延迟等数据也跟着丢掉。
func (c *AgentConfig) exitIP(ctx context.Context) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, exitProbeTimeout)
	defer cancel()
	client := &http.Client{Transport: c.transport, CheckRedirect: noRedirect}
	urls := make([]string, 0, len(managedExitIPProbeEndpoints))
	for _, ep := range managedExitIPProbeEndpoints {
		urls = append(urls, ep.url)
	}
	return firstExitIP(ctx, urls, exitProbeStagger, func(ctx context.Context, u string) (string, error) {
		ip, err := fetchExitIP(ctx, client, u)
		if err == nil && net.ParseIP(ip).To4() == nil {
			return "", errors.New("invalid exit response")
		}
		return ip, err
	})
}

type pathStep func(context.Context, int) (int, error)

func runPath(ctx context.Context, check func() error, step pathStep) ([16]int, error) {
	var times [16]int
	for offset := 0; offset < 16; offset += 4 {
		if err := check(); err != nil {
			return times, err
		}
		var wg sync.WaitGroup
		var errs [4]error
		for i := range 4 {
			wg.Add(1)
			go func() { defer wg.Done(); times[offset+i], errs[i] = step(ctx, offset+i) }()
		}
		wg.Wait()
		if err := errors.Join(errs[:]...); err != nil {
			return times, err
		}
	}
	return times, check()
}

func (c *AgentConfig) measurePath(ctx context.Context, base, id, target string) error {
	if target == "" {
		target = expectedExit
	}
	if net.ParseIP(target).To4() == nil || (expectedExit != "" && target != expectedExit) {
		return errors.New("missing or conflicting exit pin")
	}
	ctx, cancel := context.WithTimeout(ctx, 82*time.Second)
	defer cancel()
	initial, err := readGroupState(ctx, base, c.effectiveClashSecret(), c.ProxyGroup)
	if err != nil {
		return err
	}
	check := func() error {
		current, err := readGroupState(ctx, base, c.effectiveClashSecret(), c.ProxyGroup)
		if err != nil || current.nowRaw != initial.nowRaw || current.fixedClean != initial.fixedClean {
			return errors.New("route changed during full path")
		}
		return nil
	}
	verify := func() error {
		ip, err := c.exitIP(ctx)
		if err != nil || ip != target {
			return errors.New("full path exit mismatch")
		}
		return check()
	}
	if err := verify(); err != nil {
		return err
	}
	times, err := runPath(ctx, check, func(ctx context.Context, i int) (int, error) {
		start := time.Now()
		b, code, err := c.signedPost(ctx, map[string]any{"kind": "pathStep", "id": id, "index": i}, 12*time.Second)
		ms := max(1, int(time.Since(start).Milliseconds()))
		var reply struct {
			Index *int
			Exit  string
		}
		if err != nil || code != 200 || json.Unmarshal(b, &reply) != nil || reply.Index == nil || *reply.Index != i || reply.Exit != target {
			return 0, fmt.Errorf("invalid path step %d (HTTP %d)", i, code)
		}
		return ms, nil
	})
	if err != nil {
		return err
	}
	if err := verify(); err != nil {
		return err
	}
	_, code, err := c.signedPost(ctx, map[string]any{"kind": "pathFinish", "id": id, "times": times, "ip": target, "node": stripRouteSuffix(initial.nowRaw)}, 10*time.Second)
	if err != nil || code != 200 {
		return fmt.Errorf("path finish failed (HTTP %d): %v", code, err)
	}
	return nil
}
