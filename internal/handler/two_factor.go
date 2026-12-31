package handler

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/logger"
	"miaomiaowu/internal/notify"
	"miaomiaowu/internal/storage"
)

func NewTwoFactorLoginHandler(tokens *auth.TokenStore, repo *storage.TrafficRepository, tfStore *auth.TwoFactorPendingStore) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeError(w, http.StatusMethodNotAllowed, errors.New("only POST is supported"))
			return
		}

		var payload struct {
			TwoFactorToken string `json:"two_factor_token"`
			Code           string `json:"code"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			writeError(w, http.StatusBadRequest, err)
			return
		}

		attempt, err := tfStore.Attempt(payload.TwoFactorToken)
		if err != nil {
			writeTwoFactorAttemptError(w, err)
			return
		}

		user, err := repo.GetUser(r.Context(), attempt.Username)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err)
			return
		}

		if !auth.ValidateTOTPCode(user.TOTPSecret, strings.TrimSpace(payload.Code)) {
			if attempt.Last {
				writeError(w, http.StatusUnauthorized, errors.New("尝试次数过多,请重新登录"))
				return
			}
			writeError(w, http.StatusUnauthorized, errors.New("invalid 2FA code"))
			return
		}

		if !tfStore.Consume(payload.TwoFactorToken) {
			writeTwoFactorAttemptError(w, auth.ErrTwoFactorTokenInvalid)
			return
		}
		issueLoginSession(w, r, tokens, repo, user, attempt.RememberMe)
	})
}

func writeTwoFactorAttemptError(w http.ResponseWriter, err error) {
	status := http.StatusUnauthorized
	if errors.Is(err, auth.ErrTwoFactorLocked) {
		status = http.StatusTooManyRequests
	}
	writeError(w, status, err)
}

func NewRecoveryLoginHandler(tokens *auth.TokenStore, repo *storage.TrafficRepository, tfStore *auth.TwoFactorPendingStore) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeError(w, http.StatusMethodNotAllowed, errors.New("only POST is supported"))
			return
		}

		var payload struct {
			TwoFactorToken string `json:"two_factor_token"`
			RecoveryCode   string `json:"recovery_code"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			writeError(w, http.StatusBadRequest, err)
			return
		}

		attempt, err := tfStore.Attempt(payload.TwoFactorToken)
		if err != nil {
			writeTwoFactorAttemptError(w, err)
			return
		}

		user, err := repo.GetUser(r.Context(), attempt.Username)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err)
			return
		}

		hashedCodes, err := parseRecoveryCodes(user.RecoveryCodes)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err)
			return
		}

		valid, _ := auth.ValidateRecoveryCode(payload.RecoveryCode, hashedCodes)
		if !valid {
			if attempt.Last {
				writeError(w, http.StatusUnauthorized, errors.New("尝试次数过多,请重新登录"))
				return
			}
			writeError(w, http.StatusUnauthorized, errors.New("invalid recovery code"))
			return
		}

		if !tfStore.Consume(payload.TwoFactorToken) {
			writeTwoFactorAttemptError(w, auth.ErrTwoFactorTokenInvalid)
			return
		}

		if err := repo.DisableUserTOTP(r.Context(), attempt.Username); err != nil {
			logger.Warn("[2FA] 恢复码重设失败", "username", attempt.Username, "error", err)
		}

		issueLoginSession(w, r, tokens, repo, user, attempt.RememberMe)
	})
}

func NewTwoFactorStatusHandler(repo *storage.TrafficRepository) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeError(w, http.StatusMethodNotAllowed, errors.New("only GET is supported"))
			return
		}

		username := auth.UsernameFromContext(r.Context())
		user, err := repo.GetUser(r.Context(), username)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err)
			return
		}

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]bool{
			"enabled": user.TOTPEnabled,
		})
	})
}

func NewTwoFactorSetupHandler(manager *auth.Manager, repo *storage.TrafficRepository) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeError(w, http.StatusMethodNotAllowed, errors.New("only POST is supported"))
			return
		}

		username := auth.UsernameFromContext(r.Context())

		var payload struct {
			Password string `json:"password"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			writeError(w, http.StatusBadRequest, err)
			return
		}

		if err := manager.ValidatePassword(r.Context(), username, payload.Password); err != nil {
			writeError(w, http.StatusUnauthorized, errors.New("invalid password"))
			return
		}

		key, err := auth.GenerateTOTPKey(username, "SmartRealm")
		if err != nil {
			writeError(w, http.StatusInternalServerError, err)
			return
		}

		if err := repo.SetUserTOTPSecret(r.Context(), username, key.Secret()); err != nil {
			writeError(w, http.StatusInternalServerError, err)
			return
		}

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{
			"secret": key.Secret(),
			"url":    key.URL(),
		})
	})
}

func NewTwoFactorVerifySetupHandler(repo *storage.TrafficRepository) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeError(w, http.StatusMethodNotAllowed, errors.New("only POST is supported"))
			return
		}

		username := auth.UsernameFromContext(r.Context())
		user, err := repo.GetUser(r.Context(), username)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err)
			return
		}

		if user.TOTPSecret == "" {
			writeError(w, http.StatusBadRequest, errors.New("2FA setup not initiated"))
			return
		}

		var payload struct {
			Code string `json:"code"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			writeError(w, http.StatusBadRequest, err)
			return
		}

		if !auth.ValidateTOTPCode(user.TOTPSecret, strings.TrimSpace(payload.Code)) {
			writeError(w, http.StatusUnauthorized, errors.New("invalid 2FA code"))
			return
		}

		plain, hashed, err := auth.GenerateRecoveryCodes(8)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err)
			return
		}

		hashedJSON, _ := json.Marshal(hashed)
		if err := repo.EnableUserTOTP(r.Context(), username, string(hashedJSON)); err != nil {
			writeError(w, http.StatusInternalServerError, err)
			return
		}

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string][]string{
			"recovery_codes": plain,
		})
	})
}

func NewTwoFactorDisableHandler(manager *auth.Manager, repo *storage.TrafficRepository) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeError(w, http.StatusMethodNotAllowed, errors.New("only POST is supported"))
			return
		}

		username := auth.UsernameFromContext(r.Context())
		user, err := repo.GetUser(r.Context(), username)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err)
			return
		}

		if !user.TOTPEnabled {
			writeError(w, http.StatusBadRequest, errors.New("2FA is not enabled"))
			return
		}

		if isUserSubjectToMandatory2FA(user) {
			passkeyCount, countErr := repo.CountWebAuthnCredentials(r.Context(), username)
			if countErr != nil {
				writeError(w, http.StatusInternalServerError, countErr)
				return
			}
			if passkeyCount == 0 {
				writeError(w, http.StatusBadRequest, errors.New("管理员账号已开启强制 2FA，请先绑定 Passkey 后再关闭验证器应用"))
				return
			}
		}

		var payload struct {
			Code string `json:"code"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			writeError(w, http.StatusBadRequest, err)
			return
		}

		if !auth.ValidateTOTPCode(user.TOTPSecret, strings.TrimSpace(payload.Code)) {
			writeError(w, http.StatusUnauthorized, errors.New("invalid 2FA code"))
			return
		}

		if err := repo.DisableUserTOTP(r.Context(), username); err != nil {
			writeError(w, http.StatusInternalServerError, err)
			return
		}

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{"status": "disabled"})
	})
}

func issueLoginSession(w http.ResponseWriter, r *http.Request, tokens *auth.TokenStore, repo *storage.TrafficRepository, user storage.User, rememberMe bool) {
	expiry, ok := createLoginSession(w, r, tokens, repo, user, rememberMe)
	if !ok {
		return
	}
	// 只有客户端用账号完成登录时登记本机公钥。激活码、已有会话、网页授权都不能登记新公钥。
	if repo != nil && (r.URL.Path == "/api/login" || r.URL.Path == "/api/login/2fa") {
		rememberLoginDesktop(r, repo, user)
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(loginResponse{
		ExpiresAt: expiry,
		Username:  user.Username,
		Email:     user.Email,
		Nickname:  user.Nickname,
		Avatar:    user.AvatarURL,
		Role:      user.Role,
		IsAdmin:   user.Role == storage.RoleAdmin,
	})
}

// 密码、Passkey 和桌面授权走同一套会话签发、并发上限、通知、审计及 Cookie 策略。
func createLoginSession(w http.ResponseWriter, r *http.Request, tokens *auth.TokenStore, repo *storage.TrafficRepository, user storage.User, rememberMe bool) (time.Time, bool) {
	if !auth.SameOrigin(r) {
		writeError(w, http.StatusForbidden, errors.New("登录请求不是来自本站页面。如果面板在反向代理后面，请让它转发原始的 Host"))
		return time.Time{}, false
	}
	var ttl time.Duration
	if rememberMe {
		ttl = 30 * 24 * time.Hour
	} else {
		ttl = 24 * time.Hour
	}

	clientIP := GetClientIP(r)
	ua := strings.TrimSpace(r.UserAgent())
	devLabel := ParseDeviceLabelFromUA(ua)
	now := time.Now()

	token, sessionID, expiry, err := tokens.IssueSession(user.Username, ttl, auth.SessionMeta{
		IP:          clientIP,
		UserAgent:   ua,
		DeviceLabel: devLabel,
		CreatedAt:   now,
		LastSeen:    now,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return time.Time{}, false
	}

	if repo != nil {
		if err := repo.CreateSessionWithMeta(r.Context(), token, user.Username, expiry, storage.SessionMeta{
			SessionID:   sessionID,
			IP:          clientIP,
			UserAgent:   ua,
			DeviceLabel: devLabel,
			LastSeen:    now,
		}); err != nil {
			logger.Warn("[认证] 会话持久化失败", "username", user.Username, "error", err)
		}
	}

	// Enforce per-user concurrent web session limit (auto-evict oldest idle sessions).
	loginTitle := "账号新登录"
	loginBody := fmt.Sprintf("设备「%s」（IP: %s）刚刚登录。如非本人操作，请立即撤销会话并修改密码。", devLabel, clientIP)
	maxSess := resolveUserMaxSessions(r.Context(), repo, user.Username)
	if maxSess > 0 {
		if evicted := tokens.EnforceMaxSessions(user.Username, maxSess); len(evicted) > 0 {
			for _, oldTok := range evicted {
				if repo != nil {
					_ = repo.DeleteSession(r.Context(), oldTok)
				}
			}
			logger.Info("[会话管理] 超过单账号并发会话上限，已自动下线最早会话",
				"username", user.Username,
				"max_sessions", maxSess,
				"evicted", len(evicted),
			)
			loginTitle = "新设备登录，已自动下线较早会话"
			loginBody = fmt.Sprintf("设备「%s」（IP: %s）刚刚登录。因账号同时在线上限为 %d 台，系统已自动下线 %d 个较早会话；如非本人操作请立即修改密码。", devLabel, clientIP, maxSess, len(evicted))
		}
	}

	EmitSystemNotification(repo, user.Username, "security", "warn", loginTitle, loginBody, "/settings")

	logger.Info("🔐 [LOGIN_OK] 登录成功",
		"username", user.Username,
		"client_ip", clientIP,
		"device", devLabel,
		"remember_me", rememberMe,
		"expires_at", expiry.Format("2006-01-02 15:04:05"))

	if n := GetNotifier(); n != nil {
		go n.Send(r.Context(), notify.Event{
			Type:    notify.EventLogin,
			Title:   "登录通知",
			Message: fmt.Sprintf("用户 `%s` 登录成功\n设备: %s\nIP: `%s`", user.Username, devLabel, clientIP),
		})
	}

	auth.SetSessionCookie(w, r, token, expiry)
	return expiry, true
}

func parseRecoveryCodes(raw string) ([]string, error) {
	var codes []string
	if err := json.Unmarshal([]byte(raw), &codes); err != nil {
		return nil, fmt.Errorf("parse recovery codes: %w", err)
	}
	return codes, nil
}
