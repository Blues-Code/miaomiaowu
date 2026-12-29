package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/pquerna/otp"
	"github.com/pquerna/otp/totp"
)

func GenerateTOTPKey(username, issuer string) (*otp.Key, error) {
	return totp.Generate(totp.GenerateOpts{
		Issuer:      issuer,
		AccountName: username,
	})
}

func ValidateTOTPCode(secret, code string) bool {
	return totp.Validate(code, secret)
}

func GenerateRecoveryCodes(count int) (plain, hashed []string, err error) {
	plain = make([]string, count)
	hashed = make([]string, count)
	for i := range count {
		buf := make([]byte, 6)
		if _, err := rand.Read(buf); err != nil {
			return nil, nil, fmt.Errorf("generate recovery code: %w", err)
		}
		code := strings.ToLower(hex.EncodeToString(buf))[:8]
		plain[i] = code
		h := sha256.Sum256([]byte(code))
		hashed[i] = hex.EncodeToString(h[:])
	}
	return plain, hashed, nil
}

func ValidateRecoveryCode(code string, hashedCodes []string) (bool, []string) {
	h := sha256.Sum256([]byte(strings.ToLower(strings.TrimSpace(code))))
	target := hex.EncodeToString(h[:])
	for i, hc := range hashedCodes {
		if hc == target {
			remaining := make([]string, 0, len(hashedCodes)-1)
			remaining = append(remaining, hashedCodes[:i]...)
			remaining = append(remaining, hashedCodes[i+1:]...)
			return true, remaining
		}
	}
	return false, hashedCodes
}

type twoFactorPending struct {
	username   string
	rememberMe bool
	expiry     time.Time
	attempts   int
}

const (
	// maxTwoFactorAttempts 单个待验证令牌允许的尝试次数，用完须重新输入密码。
	maxTwoFactorAttempts = 5
	// 令牌可以靠重新登录无限领取，所以还要按账号限制：窗口内累计这么多次未通过就锁到窗口结束。
	maxTwoFactorUserAttempts = 10
	twoFactorUserWindow      = time.Hour
)

var (
	ErrTwoFactorTokenInvalid = errors.New("invalid or expired 2FA token")
	ErrTwoFactorLocked       = errors.New("两步验证尝试次数过多，请一小时后再试")
)

type twoFactorUserAttempts struct {
	count int
	first time.Time
}

type TwoFactorPendingStore struct {
	mu      sync.Mutex
	pending map[string]twoFactorPending
	users   map[string]twoFactorUserAttempts
	ttl     time.Duration
	now     func() time.Time
}

func NewTwoFactorPendingStore(ttl time.Duration) *TwoFactorPendingStore {
	return &TwoFactorPendingStore{
		pending: make(map[string]twoFactorPending),
		users:   make(map[string]twoFactorUserAttempts),
		ttl:     ttl,
		now:     time.Now,
	}
}

func (s *TwoFactorPendingStore) Issue(username string, rememberMe bool) (string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	token := base64.RawURLEncoding.EncodeToString(buf)

	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	for t, p := range s.pending {
		if now.After(p.expiry) {
			delete(s.pending, t)
		}
	}
	for u, a := range s.users {
		if now.Sub(a.first) > twoFactorUserWindow {
			delete(s.users, u)
		}
	}
	s.pending[token] = twoFactorPending{
		username:   username,
		rememberMe: rememberMe,
		expiry:     now.Add(s.ttl),
	}
	return token, nil
}

// TwoFactorAttempt 是一次已计数的验证机会。
type TwoFactorAttempt struct {
	Username   string
	RememberMe bool
	// Last 表示该令牌的机会已用完，这次再失败须重新登录。
	Last bool
}

// Attempt 在核对验证码之前调用，先计数再验证，并发请求也不会超过上限。
// 验证通过后调用 Consume 清零。
func (s *TwoFactorPendingStore) Attempt(token string) (TwoFactorAttempt, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	p, exists := s.pending[token]
	if !exists || now.After(p.expiry) || p.attempts >= maxTwoFactorAttempts {
		delete(s.pending, token)
		return TwoFactorAttempt{}, ErrTwoFactorTokenInvalid
	}
	user := s.users[p.username]
	if user.count == 0 || now.Sub(user.first) > twoFactorUserWindow {
		user = twoFactorUserAttempts{first: now}
	}
	if user.count >= maxTwoFactorUserAttempts {
		return TwoFactorAttempt{}, ErrTwoFactorLocked
	}
	p.attempts++
	user.count++
	s.pending[token] = p
	s.users[p.username] = user
	return TwoFactorAttempt{Username: p.username, RememberMe: p.rememberMe, Last: p.attempts >= maxTwoFactorAttempts}, nil
}

// Consume 在验证通过后作废令牌并清零该账号的计数。令牌已被另一请求用掉时返回 false。
func (s *TwoFactorPendingStore) Consume(token string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, exists := s.pending[token]
	if !exists {
		return false
	}
	delete(s.pending, token)
	delete(s.users, p.username)
	return true
}
