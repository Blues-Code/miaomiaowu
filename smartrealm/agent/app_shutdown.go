package main

import (
	"log"
	"sync"
	"sync/atomic"
	"time"
)

// appTerminateMaxWait bounds how long quitting / logging out may be held up by network cleanup.
const appTerminateMaxWait = 8 * time.Second

var (
	appTerminateMu   sync.Mutex
	appTerminateHook func()

	// processHandover is set once this process hands the live engine to a successor (hot-upgrade / relaunch /
	// unbind): from then on quitting must NOT tear down the proxy, TUN or DNS.
	processHandover atomic.Bool
)

// setAppTerminateHook registers the cleanup that must finish before the desktop app may exit.
func setAppTerminateHook(fn func()) {
	appTerminateMu.Lock()
	appTerminateHook = fn
	appTerminateMu.Unlock()
}

// runAppTerminateHook runs the registered cleanup, waiting at most maxWait. Returns false on timeout.
func runAppTerminateHook(maxWait time.Duration) bool {
	appTerminateMu.Lock()
	fn := appTerminateHook
	appTerminateMu.Unlock()
	if fn == nil || processHandover.Load() {
		return true
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		fn()
	}()
	select {
	case <-done:
		return true
	case <-time.After(maxWait):
		log.Printf("quit: network cleanup did not finish within %v — exiting anyway", maxWait)
		return false
	}
}
