package handler

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/bcrypt"

	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/storage"
)

const (
	maskedURLToken          = "••••••"
	vaultMaxFailedAttempts  = 5
	vaultFailWindowDuration = 5 * time.Minute
)

// MaskExternalSubscriptionURL hides path tokens and query parameters while preserving
// only the scheme and host so operators can still identify the upstream provider.
func MaskExternalSubscriptionURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return maskedURLToken
	}
	base := parsed.Scheme + "://" + parsed.Host
	if parsed.RawQuery != "" || parsed.Fragment != "" {
		return base + "/" + maskedURLToken + "?•••"
	}
	if parsed.Path != "" && parsed.Path != "/" {
		return base + "/" + maskedURLToken
	}
	return base + "/" + maskedURLToken
}

// redactURLError 去掉 HTTP 客户端错误里的完整地址。这类错误会写日志、返回给前端,
// 而 *url.Error 的文本带着含 token 的订阅地址。
func redactURLError(err error) error {
	var ue *url.Error
	if !errors.As(err, &ue) {
		return err
	}
	return &url.Error{Op: ue.Op, URL: MaskExternalSubscriptionURL(ue.URL), Err: ue.Err}
}

func isMaskedSubscriptionURL(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	return trimmed == "" || strings.Contains(trimmed, "••••")
}

// VaultAttemptTracker 限制密保相关口令的尝试次数。查看明文与修改密保两个接口必须共用同一个实例:
// 后者同样接受密保密码和登录密码,分开计数等于多给一倍的猜测机会。
type VaultAttemptTracker struct {
	mu       sync.Mutex
	attempts map[string][]time.Time
}

func NewVaultAttemptTracker() *VaultAttemptTracker {
	return &VaultAttemptTracker{attempts: make(map[string][]time.Time)}
}

// begin 登记一次尝试,已达上限时返回需要等待的秒数。
// 先登记、成功后再清零:校验口令要几十毫秒,若失败后才计数,并发请求可以一次绕过上限。
func (t *VaultAttemptTracker) begin(username string, now time.Time) (int, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	cutoff := now.Add(-vaultFailWindowDuration)
	var kept []time.Time
	for _, ts := range t.attempts[username] {
		if ts.After(cutoff) {
			kept = append(kept, ts)
		}
	}
	if len(kept) >= vaultMaxFailedAttempts {
		t.attempts[username] = kept
		return int(kept[0].Add(vaultFailWindowDuration).Sub(now).Seconds()) + 1, false
	}
	t.attempts[username] = append(kept, now)
	return 0, true
}

// allow 是 begin 的 HTTP 包装,超限时写出 429。
func (t *VaultAttemptTracker) allow(w http.ResponseWriter, username string) bool {
	wait, ok := t.begin(username, time.Now())
	if !ok {
		w.Header().Set("Retry-After", strconv.Itoa(wait))
		writeError(w, http.StatusTooManyRequests, fmt.Errorf("密码错误次数过多，请 %d 秒后重试", wait))
	}
	return ok
}

func (t *VaultAttemptTracker) clear(username string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	delete(t.attempts, username)
}

func NewExternalSubVaultStatusHandler(repo *storage.TrafficRepository) http.Handler {
	if repo == nil {
		panic("external sub vault status handler requires repository")
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeError(w, http.StatusMethodNotAllowed, errors.New("method not allowed"))
			return
		}
		configured, err := repo.HasAdminVaultPassword(r.Context())
		if err != nil {
			writeError(w, http.StatusInternalServerError, err)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"configured": configured,
		})
	})
}

func NewExternalSubVaultPasswordHandler(repo *storage.TrafficRepository, tracker *VaultAttemptTracker) http.Handler {
	if repo == nil || tracker == nil {
		panic("external sub vault password handler requires repository and attempt tracker")
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeError(w, http.StatusMethodNotAllowed, errors.New("method not allowed"))
			return
		}
		username := auth.UsernameFromContext(r.Context())
		if strings.TrimSpace(username) == "" {
			writeError(w, http.StatusUnauthorized, errors.New("unauthorized"))
			return
		}

		var payload struct {
			LoginPassword        string `json:"login_password"`
			CurrentVaultPassword string `json:"current_vault_password"`
			NewVaultPassword     string `json:"new_vault_password"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			writeError(w, http.StatusBadRequest, err)
			return
		}

		newPwd := strings.TrimSpace(payload.NewVaultPassword)
		if len(newPwd) < 6 {
			writeError(w, http.StatusBadRequest, errors.New("密保密码长度至少需要 6 位"))
			return
		}

		existingHash, err := repo.GetAdminVaultPasswordHash(r.Context())
		if err != nil {
			writeError(w, http.StatusInternalServerError, err)
			return
		}

		verifyLogin := func(loginPwd string) bool {
			if strings.TrimSpace(loginPwd) == "" {
				return false
			}
			user, err := repo.GetUser(r.Context(), username)
			if err != nil {
				return false
			}
			return bcrypt.CompareHashAndPassword([]byte(user.PasswordHash), []byte(loginPwd)) == nil
		}

		if !tracker.allow(w, username) {
			return
		}
		if existingHash == "" {
			// First-time setup requires verifying the admin's login password.
			if !verifyLogin(payload.LoginPassword) {
				writeError(w, http.StatusForbidden, errors.New("管理员登录密码验证失败"))
				return
			}
		} else {
			// Updating allows either current vault password or admin login password (for reset).
			validCurrent := strings.TrimSpace(payload.CurrentVaultPassword) != "" &&
				bcrypt.CompareHashAndPassword([]byte(existingHash), []byte(payload.CurrentVaultPassword)) == nil
			if !validCurrent && !verifyLogin(payload.LoginPassword) {
				writeError(w, http.StatusForbidden, errors.New("原密保密码或管理员登录密码错误"))
				return
			}
		}

		tracker.clear(username)

		hash, err := bcrypt.GenerateFromPassword([]byte(newPwd), bcrypt.DefaultCost)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err)
			return
		}
		if err := repo.SetAdminVaultPasswordHash(r.Context(), string(hash)); err != nil {
			writeError(w, http.StatusInternalServerError, err)
			return
		}

		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"configured": true,
			"message":    "密保密码已更新",
		})
	})
}

func NewExternalSubRevealHandler(repo *storage.TrafficRepository, tracker *VaultAttemptTracker) http.Handler {
	if repo == nil || tracker == nil {
		panic("external sub reveal handler requires repository and attempt tracker")
	}

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeError(w, http.StatusMethodNotAllowed, errors.New("method not allowed"))
			return
		}
		username := auth.UsernameFromContext(r.Context())
		if strings.TrimSpace(username) == "" {
			writeError(w, http.StatusUnauthorized, errors.New("unauthorized"))
			return
		}

		var payload struct {
			ID            int64  `json:"id"`
			VaultPassword string `json:"vault_password"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			writeError(w, http.StatusBadRequest, err)
			return
		}
		if payload.ID <= 0 {
			writeError(w, http.StatusBadRequest, errors.New("subscription id is required"))
			return
		}

		existingHash, err := repo.GetAdminVaultPasswordHash(r.Context())
		if err != nil {
			writeError(w, http.StatusInternalServerError, err)
			return
		}
		if existingHash == "" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": "请先设置管理员密保密码",
				"code":  "VAULT_NOT_CONFIGURED",
			})
			return
		}

		if !tracker.allow(w, username) {
			return
		}
		if strings.TrimSpace(payload.VaultPassword) == "" ||
			bcrypt.CompareHashAndPassword([]byte(existingHash), []byte(payload.VaultPassword)) != nil {
			writeError(w, http.StatusForbidden, errors.New("密保密码错误"))
			return
		}
		tracker.clear(username)

		sub, err := repo.GetExternalSubscription(r.Context(), payload.ID, username)
		if err != nil {
			if errors.Is(err, storage.ErrExternalSubscriptionNotFound) {
				writeError(w, http.StatusNotFound, errors.New("subscription not found"))
				return
			}
			writeError(w, http.StatusInternalServerError, err)
			return
		}

		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id":   sub.ID,
			"name": sub.Name,
			"url":  sub.URL,
		})
	})
}
