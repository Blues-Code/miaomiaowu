package main

import (
	"errors"
	"log"
	"net"
	"strconv"
	"strings"
	"time"
)

// Overridable so tests never touch the real OS proxy settings.
var (
	readSystemProxyStateFn = readSystemProxyState
	setSystemProxyFn       = setSystemProxy
)

func isLoopbackProxyHost(host string) bool {
	h := strings.ToLower(strings.Trim(strings.TrimSpace(host), "[]"))
	if h == "localhost" {
		return true
	}
	ip := net.ParseIP(h)
	return ip != nil && ip.IsLoopback()
}

// isLoopbackPortDead is true only when loopback actively refuses the port on every address family.
// The long timeout matters on Windows, where a refused loopback connect takes about two seconds.
func isLoopbackPortDead(port int) bool {
	results := make(chan bool, 2)
	for _, host := range []string{"127.0.0.1", "::1"} {
		go func(h string) {
			conn, err := net.DialTimeout("tcp", net.JoinHostPort(h, strconv.Itoa(port)), 3*time.Second)
			if err == nil {
				_ = conn.Close()
				results <- false
				return
			}
			var ne net.Error
			results <- !(errors.As(err, &ne) && ne.Timeout())
		}(host)
	}
	a, b := <-results, <-results
	return a && b
}

// clearDeadLoopbackSystemProxy turns the OS proxy off only if it points to a loopback port nobody serves
// (all browsing would fail). Remote/corporate proxies and live local clients are never touched. Our own port
// is skipped unless includeOwn: a managed core that is merely down keeps it pinned on purpose (fail-closed).
func clearDeadLoopbackSystemProxy(includeOwn bool) bool {
	enabled, host, port := readSystemProxyStateFn()
	if !enabled || port <= 0 || !isLoopbackProxyHost(host) || (isOwnLoopbackProxy(host, port) && !includeOwn) || !isLoopbackPortDead(port) {
		return false
	}
	if err := setSystemProxyFn(false, "", 0); err != nil {
		log.Printf("sysproxy: clearing dead proxy %s:%d failed: %v", host, port, err)
		return false
	}
	log.Printf("sysproxy: cleared stale system proxy %s:%d (nothing listening)", host, port)
	return true
}

// healStaleLoopbackSystemProxy restores networking on startup after a crash or forced kill left the OS proxy
// pointing at our port while the built-in core is switched off.
func healStaleLoopbackSystemProxy(managedEnabled bool) {
	if managedEnabled {
		return
	}
	if enabled, host, port := readSystemProxyStateFn(); enabled && isOwnLoopbackProxy(host, port) {
		clearDeadLoopbackSystemProxy(true)
	}
}
