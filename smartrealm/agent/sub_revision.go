package main

import (
	"sync"
	"time"
)

const subRevisionRetry = 5 * time.Minute

// subRevisionSync decides when a subscription change reported by the server has to be loaded. A revision only
// counts as applied once the engine really uses it; until then it is tried again.
type subRevisionSync struct {
	mu      sync.Mutex
	busy    bool
	failed  string // last revision that could not be loaded
	retryAt time.Time
}

// begin reports whether rev should be loaded now. If so, finish must follow.
func (s *subRevisionSync) begin(applied, rev string, now time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.busy || rev == applied || (rev == s.failed && now.Before(s.retryAt)) {
		return false
	}
	s.busy = true
	return true
}

// finish reports whether the user should be told: once per revision that fails.
func (s *subRevisionSync) finish(rev string, err error, now time.Time) (notify bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.busy = false
	if err == nil {
		s.failed = ""
		return false
	}
	notify = rev != s.failed
	s.failed, s.retryAt = rev, now.Add(subRevisionRetry)
	return notify
}

// cancel ends an attempt that was interrupted and says nothing about the revision.
func (s *subRevisionSync) cancel() {
	s.mu.Lock()
	s.busy = false
	s.mu.Unlock()
}
