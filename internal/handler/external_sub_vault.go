package handler

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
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

func isMaskedSubscriptionURL(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	return trimmed == "" || strings.Contains(trimmed, "••••")
}

type vaultAttemptTracker struct {
	mu       sync.Mutex
	attempts map[string][]time.Time
}

func newVaultAttemptTracker() *vaultAttemptTracker {
	return &vaultAttemptTracker{attempts: make(map[string][]time.Time)}
}

func (t *vaultAttemptTracker) checkBlocked(username string, now time.Time) (bool, int) {
	t.mu.Lock()
	defer t.mu.Unlock()
	cutoff := now.Add(-vaultFailWindowDuration)
	var kept []time.Time
	for _, ts := range t.attempts[username] {
		if ts.After(cutoff) {
			kept = append(kept, ts)
		}
	}
	if len(kept) == 0 {
		delete(t.attempts, username)
		return false, 0
	}
	t.attempts[username] = kept
	if len(kept) >= vaultMaxFailedAttempts {
		wait := int(kept[0].Add(vaultFailWindowDuration).Sub(now).Seconds()) + 1
		if wait < 1 {
			wait = 1
		}
		return true, wait
	}
	return false, 0
}

func (t *vaultAttemptTracker) recordFailure(username string, now time.Time) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.attempts[username] = append(t.attempts[username], now)
}

func (t *vaultAttemptTracker) clear(username string) {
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

func NewExternalSubVaultPasswordHandler(repo *storage.TrafficRepository) http.Handler {
	if repo == nil {
		panic("external sub vault password handler requires repository")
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

func NewExternalSubRevealHandler(repo *storage.TrafficRepository) http.Handler {
	if repo == nil {
		panic("external sub reveal handler requires repository")
	}
	tracker := newVaultAttemptTracker()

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

		now := time.Now()
		if blocked, waitSec := tracker.checkBlocked(username, now); blocked {
			writeError(w, http.StatusTooManyRequests, fmt.Errorf("密保密码错误次数过多，请 %d 秒后重试", waitSec))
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

		if strings.TrimSpace(payload.VaultPassword) == "" ||
			bcrypt.CompareHashAndPassword([]byte(existingHash), []byte(payload.VaultPassword)) != nil {
			tracker.recordFailure(username, now)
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
