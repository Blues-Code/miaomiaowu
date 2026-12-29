package main

// 本文件在 smartrealm/signal 与 smartrealm/relay 两个独立模块中保持逐字节一致
// (host_identity_test.go 会校验),修改时请同步两份。

import (
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

const maxIPRateEntries = 10000

type rateWindow struct {
	count int
	reset time.Time
}

func parseTrustedProxies(raw string) []*net.IPNet {
	if strings.TrimSpace(raw) == "" {
		raw = "127.0.0.1/32,::1/128"
	}
	var out []*net.IPNet
	for _, tok := range strings.Split(raw, ",") {
		tok = strings.TrimSpace(tok)
		if tok == "" {
			continue
		}
		if !strings.Contains(tok, "/") {
			if ip := net.ParseIP(tok); ip != nil {
				if ip.To4() != nil {
					tok += "/32"
				} else {
					tok += "/128"
				}
			}
		}
		if _, cidr, err := net.ParseCIDR(tok); err == nil {
			out = append(out, cidr)
		}
	}
	return out
}

func ipInNets(host string, nets []*net.IPNet) bool {
	ip := net.ParseIP(strings.TrimSpace(host))
	if ip == nil {
		return false
	}
	for _, cidr := range nets {
		if cidr.Contains(ip) {
			return true
		}
	}
	return false
}

// clientIPFrom only trusts forwarding headers when RemoteAddr is a configured trusted reverse
// proxy. X-Forwarded-For is preferred over X-Real-IP: proxies append to (or overwrite) the former
// by default, while a client-supplied X-Real-IP passes through Caddy untouched.
func clientIPFrom(r *http.Request, trusted []*net.IPNet) string {
	peerHost := r.RemoteAddr
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil && host != "" {
		peerHost = host
	}
	if !ipInNets(peerHost, trusted) {
		return peerHost
	}
	if xff := strings.Join(r.Header.Values("X-Forwarded-For"), ","); strings.TrimSpace(xff) != "" {
		parts := strings.Split(xff, ",")
		// Walk right-to-left to pick the rightmost untrusted client hop
		for i := len(parts) - 1; i >= 0; i-- {
			ip := net.ParseIP(strings.TrimSpace(parts[i]))
			if ip == nil {
				break // 不可信代理之外的内容可能由客户端伪造
			}
			if !ipInNets(ip.String(), trusted) {
				return ip.String()
			}
		}
		return peerHost
	}
	if ip := net.ParseIP(strings.TrimSpace(r.Header.Get("X-Real-IP"))); ip != nil {
		return ip.String()
	}
	return peerHost
}

// ipBucket 把 IPv6 归并到 /64,避免单个用户用海量 IPv6 地址绕过按 IP 的限制。
func ipBucket(raw string) string {
	ip := net.ParseIP(raw)
	if ip == nil || ip.To4() != nil {
		return raw
	}
	return ip.Mask(net.CIDRMask(64, 128)).String() + "/64"
}

type ipRateLimiter struct {
	mu   sync.Mutex
	hits map[string]*rateWindow
}

func (l *ipRateLimiter) allow(ip string, limit int, window time.Duration) bool {
	key := ipBucket(ip)
	now := time.Now()
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.hits == nil {
		l.hits = map[string]*rateWindow{}
	}
	rw := l.hits[key]
	if rw == nil || now.After(rw.reset) {
		if len(l.hits) >= maxIPRateEntries {
			l.pruneLocked(now)
			// Still full: evict a small arbitrary batch to bound memory
			dropped := 0
			for k := range l.hits {
				if len(l.hits) < maxIPRateEntries || dropped >= 512 {
					break
				}
				delete(l.hits, k)
				dropped++
			}
		}
		l.hits[key] = &rateWindow{count: 1, reset: now.Add(window)}
		return true
	}
	rw.count++
	return rw.count <= limit
}

func (l *ipRateLimiter) pruneLocked(now time.Time) {
	for k, v := range l.hits {
		if now.After(v.reset) {
			delete(l.hits, k)
		}
	}
}

func (l *ipRateLimiter) prune() {
	l.mu.Lock()
	l.pruneLocked(time.Now())
	l.mu.Unlock()
}

// ipConcurrency 限制单个来源同时占用的名额,防止一台机器占满全局容量。
type ipConcurrency struct {
	mu    sync.Mutex
	inUse map[string]int
}

// acquire 成功时返回幂等的释放函数,超限返回 nil。
func (c *ipConcurrency) acquire(ip string, limit int) func() {
	key := ipBucket(ip)
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.inUse == nil {
		c.inUse = map[string]int{}
	}
	if c.inUse[key] >= limit {
		return nil
	}
	c.inUse[key]++
	var once sync.Once
	return func() {
		once.Do(func() {
			c.mu.Lock()
			defer c.mu.Unlock()
			if c.inUse[key]--; c.inUse[key] <= 0 {
				delete(c.inUse, key)
			}
		})
	}
}
