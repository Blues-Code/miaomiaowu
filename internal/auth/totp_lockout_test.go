package auth

import (
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// 单个令牌的机会用完即作废，迫使重新输入密码。
func TestTwoFactorTokenAttemptsAreLimited(t *testing.T) {
	s := NewTwoFactorPendingStore(time.Minute)
	tok, err := s.Issue("bob", true)
	if err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= maxTwoFactorAttempts; i++ {
		a, err := s.Attempt(tok)
		if err != nil || a.Username != "bob" || !a.RememberMe || a.Last != (i == maxTwoFactorAttempts) {
			t.Fatalf("attempt %d = %+v, %v", i, a, err)
		}
	}
	if _, err := s.Attempt(tok); !errors.Is(err, ErrTwoFactorTokenInvalid) {
		t.Fatalf("exhausted token: %v", err)
	}
}

// 知道密码的人可以反复登录领新令牌，累计次数仍受账号上限约束；并发也不能绕过。
func TestTwoFactorAttemptsAreLimitedPerUser(t *testing.T) {
	s := NewTwoFactorPendingStore(time.Minute)
	now := time.Now()
	s.now = func() time.Time { return now }

	var allowed atomic.Int32
	var wg sync.WaitGroup
	for range 50 {
		tok, err := s.Issue("bob", false)
		if err != nil {
			t.Fatal(err)
		}
		for range 10 {
			wg.Go(func() {
				if _, err := s.Attempt(tok); err == nil {
					allowed.Add(1)
				}
			})
		}
	}
	wg.Wait()
	if n := allowed.Load(); n != maxTwoFactorUserAttempts {
		t.Fatalf("allowed %d attempts, want %d", n, maxTwoFactorUserAttempts)
	}

	other, _ := s.Issue("alice", false)
	if _, err := s.Attempt(other); err != nil {
		t.Fatalf("other user affected: %v", err)
	}

	now = now.Add(twoFactorUserWindow + time.Second)
	tok, _ := s.Issue("bob", false)
	if _, err := s.Attempt(tok); err != nil {
		t.Fatalf("after window: %v", err)
	}
	if !s.Consume(tok) || s.Consume(tok) {
		t.Fatal("token must be consumable exactly once")
	}
	if len(s.users) != 0 {
		t.Fatalf("success should clear the counter: %v", s.users)
	}
}
