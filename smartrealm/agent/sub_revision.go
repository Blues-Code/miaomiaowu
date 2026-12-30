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

// subStep 是收到服务器报的订阅版本后要做的事。
type subStep int

const (
	subNothing  subStep = iota
	subRemember         // 只记下版本，不打扰用户
	subTell             // 在用别的代理软件：提醒用户自己去更新
	subLoad             // 在用内置内核：下载并换上，做完必须调用 finish 或 cancel
)

// next 决定收到版本 rev 后做什么。
//   - seen：上次从服务器听说的版本，只用来避免重复提醒；
//   - loaded：内置内核真正换上的版本，为空表示不清楚。
//
// 两者必须分开记：代理没开或在用别的代理软件时，听说了新版本但并没有下载。
// 如果这时就当作已经换上，之后打开内置内核会一直用旧配置，新增的线路和通道永远不出现。
func (s *subRevisionSync) next(seen, loaded, rev string, builtin bool, now time.Time) subStep {
	switch {
	case rev == "":
		return subNothing
	case builtin && s.begin(loaded, rev, now):
		return subLoad
	case builtin || rev == seen:
		return subNothing
	case seen == "":
		return subRemember
	}
	return subTell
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
