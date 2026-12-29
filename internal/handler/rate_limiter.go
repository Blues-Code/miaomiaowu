package handler

import (
	"errors"
	"sync"
	"time"

	"miaomiaowu/internal/logger"
)

// 使用英文错误消息, 防止老外看不懂
var ErrRateLimited = errors.New("rate limit exceeded")

var globalLoginRateLimiter *LoginRateLimiter

func GetLoginRateLimiter() *LoginRateLimiter {
	return globalLoginRateLimiter
}

type attemptInfo struct {
	count     int
	firstTime time.Time
	lockUntil time.Time
}

type LoginRateLimiter struct {
	mu              sync.RWMutex            // 保护下面的配置项
	attemptsMu      sync.Mutex              // 保护两张计数表，检查与记账必须在同一次加锁内完成
	ipAttempts      map[string]*attemptInfo // limitKey(IP)
	accountAttempts map[string]*attemptInfo // username
	maxAttempts     int
	windowDuration  time.Duration
	lockDuration    time.Duration
	skipLocalIP     bool
}

func NewLoginRateLimiter() *LoginRateLimiter {
	l := &LoginRateLimiter{
		ipAttempts:      map[string]*attemptInfo{},
		accountAttempts: map[string]*attemptInfo{},
		maxAttempts:     5,
		windowDuration:  time.Hour,
		lockDuration:    time.Hour,
		skipLocalIP:     true,
	}
	globalLoginRateLimiter = l
	return l
}

func NewLoginRateLimiterWithConfig(maxAttempts, windowMinutes, lockMinutes int) *LoginRateLimiter {
	l := &LoginRateLimiter{
		ipAttempts:      map[string]*attemptInfo{},
		accountAttempts: map[string]*attemptInfo{},
		maxAttempts:     maxAttempts,
		windowDuration:  time.Duration(windowMinutes) * time.Minute,
		lockDuration:    time.Duration(lockMinutes) * time.Minute,
		skipLocalIP:     true,
	}
	globalLoginRateLimiter = l
	return l
}

func (l *LoginRateLimiter) UpdateConfig(maxAttempts, windowMinutes, lockMinutes int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.maxAttempts = maxAttempts
	l.windowDuration = time.Duration(windowMinutes) * time.Minute
	l.lockDuration = time.Duration(lockMinutes) * time.Minute
}

func (l *LoginRateLimiter) getConfig() (int, time.Duration, time.Duration) {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return l.maxAttempts, l.windowDuration, l.lockDuration
}

func (l *LoginRateLimiter) SetSkipLocalIP(skip bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.skipLocalIP = skip
}

func (l *LoginRateLimiter) shouldSkipIP(ip string) bool {
	l.mu.RLock()
	skip := l.skipLocalIP
	l.mu.RUnlock()
	return skip && IsLocalOrPrivateIP(ip)
}

// Check 只检查是否已被限制，不计数。
func (l *LoginRateLimiter) Check(ip, username string) error {
	l.attemptsMu.Lock()
	defer l.attemptsMu.Unlock()
	return l.checkLocked(ip, username, time.Now())
}

// Attempt 检查并立即计一次尝试；验证通过后调用 RecordSuccess 清零。
func (l *LoginRateLimiter) Attempt(ip, username string) error {
	l.attemptsMu.Lock()
	defer l.attemptsMu.Unlock()
	now := time.Now()
	if err := l.checkLocked(ip, username, now); err != nil {
		return err
	}
	l.recordLocked(ip, username, now)
	return nil
}

func (l *LoginRateLimiter) RecordFailure(ip, username string) {
	l.attemptsMu.Lock()
	defer l.attemptsMu.Unlock()
	l.recordLocked(ip, username, time.Now())
}

func (l *LoginRateLimiter) RecordSuccess(ip, username string) {
	l.attemptsMu.Lock()
	defer l.attemptsMu.Unlock()
	delete(l.ipAttempts, limitKey(ip))
	delete(l.accountAttempts, username)
}

func (l *LoginRateLimiter) checkLocked(ip, username string, now time.Time) error {
	if !l.shouldSkipIP(ip) {
		if err := l.checkAttempts(l.ipAttempts, limitKey(ip), now); err != nil {
			logger.Warn("🚫🚫🚫 [RATE_LIMIT] 登录被限制（IP）", "ip", ip, "username", username)
			return err
		}
	}
	if username != "" {
		if err := l.checkAttempts(l.accountAttempts, username, now); err != nil {
			logger.Warn("🚫🚫🚫 [RATE_LIMIT] 登录被限制（账户）", "ip", ip, "username", username)
			return err
		}
	}
	return nil
}

func (l *LoginRateLimiter) recordLocked(ip, username string, now time.Time) {
	if !l.shouldSkipIP(ip) {
		l.recordAttempt(l.ipAttempts, limitKey(ip), now)
	}
	if username != "" {
		l.recordAttempt(l.accountAttempts, username, now)
	}
}

func (l *LoginRateLimiter) checkAttempts(store map[string]*attemptInfo, key string, now time.Time) error {
	maxAttempts, windowDuration, lockDuration := l.getConfig()
	info := store[key]
	if info == nil {
		return nil
	}
	if info.expired(now, windowDuration) {
		delete(store, key)
		return nil
	}
	if !info.lockUntil.IsZero() {
		return ErrRateLimited
	}
	if info.count >= maxAttempts {
		info.lockUntil = now.Add(lockDuration)
		return ErrRateLimited
	}
	return nil
}

func (i *attemptInfo) expired(now time.Time, window time.Duration) bool {
	if !i.lockUntil.IsZero() {
		return !now.Before(i.lockUntil)
	}
	return now.Sub(i.firstTime) > window
}

// loginAttemptSweepSize 超过这个条数时，新增记录前先清掉过期的，免得随机用户名把内存撑大。
const loginAttemptSweepSize = 4096

func (l *LoginRateLimiter) recordAttempt(store map[string]*attemptInfo, key string, now time.Time) {
	_, windowDuration, _ := l.getConfig()
	if info := store[key]; info != nil && !info.expired(now, windowDuration) {
		info.count++
		return
	}
	if len(store) >= loginAttemptSweepSize {
		for k, info := range store {
			if info.expired(now, windowDuration) {
				delete(store, k)
			}
		}
	}
	store[key] = &attemptInfo{count: 1, firstTime: now}
}
