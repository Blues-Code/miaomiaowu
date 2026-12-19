package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"strings"

	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/storage"
)

const mandatory2FAEnvKey = "SMARTREALM_REQUIRE_2FA"

// IsMandatory2FAEnabled returns true when全员强制 2FA is active via env.
func IsMandatory2FAEnabled() bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv(mandatory2FAEnvKey)))
	return v == "1" || v == "true" || v == "yes" || v == "on"
}

func isUserSubjectToMandatory2FA(user storage.User) bool {
	return IsMandatory2FAEnabled() && user.Role == storage.RoleAdmin
}

func userSecondFactorStatus(ctx context.Context, repo *storage.TrafficRepository, username string) (user storage.User, totpEnabled bool, passkeyCount int, err error) {
	user, err = repo.GetUser(ctx, username)
	if err != nil {
		return storage.User{}, false, 0, err
	}
	passkeyCount, err = repo.CountWebAuthnCredentials(ctx, username)
	if err != nil {
		return user, user.TOTPEnabled, 0, err
	}
	return user, user.TOTPEnabled, passkeyCount, nil
}

func isMandatory2FAExemptAPIPath(path string) bool {
	switch path {
	case "/api/login",
		"/api/login/2fa",
		"/api/login/recovery",
		"/api/login/passkey/begin",
		"/api/login/passkey/finish",
		"/api/captcha/config",
		"/api/public/panel-wallpaper",
		"/api/clash/subscribe",
		"/api/speedtest/tester/ws",
		"/api/user/profile",
		"/api/user/2fa/status",
		"/api/user/2fa/setup",
		"/api/user/2fa/verify-setup",
		"/api/user/passkey",
		"/api/user/passkey/register/begin",
		"/api/user/passkey/register/finish":
		return true
	}
	// 手机专属订阅入口由设备 token 鉴权,手机端没有面板登录态,不能被强制 2FA 拦下
	if strings.HasPrefix(path, "/api/setup/") || strings.HasPrefix(path, "/api/proxy-provider/") || strings.HasPrefix(path, MobileSubscriptionPrefix) {
		return true
	}
	return false
}

// Mandatory2FAMiddleware blocks authenticated panel API calls for ADMIN users
// who have neither TOTP nor Passkey bound when SMARTREALM_REQUIRE_2FA=1.
// Regular users are exempt (they may still optionally enable 2FA in Settings),
// and subscription pull endpoints remain accessible uninterrupted.
func Mandatory2FAMiddleware(next http.Handler, tokens *auth.TokenStore, repo *storage.TrafficRepository) http.Handler {
	if next == nil || tokens == nil || repo == nil {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !IsMandatory2FAEnabled() || r.Method == http.MethodOptions {
			next.ServeHTTP(w, r)
			return
		}

		path := r.URL.Path
		if !strings.HasPrefix(path, "/api/") || isMandatory2FAExemptAPIPath(path) {
			next.ServeHTTP(w, r)
			return
		}

		token := strings.TrimSpace(r.Header.Get(auth.AuthHeader))
		if token == "" {
			token = strings.TrimSpace(r.URL.Query().Get("token"))
		}
		if token == "" {
			next.ServeHTTP(w, r)
			return
		}

		username, ok := tokens.Lookup(token)
		if !ok {
			next.ServeHTTP(w, r)
			return
		}

		user, totpEnabled, passkeyCount, err := userSecondFactorStatus(r.Context(), repo, username)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err)
			return
		}

		if isUserSubjectToMandatory2FA(user) && !totpEnabled && passkeyCount == 0 {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusPreconditionRequired)
			_ = json.NewEncoder(w).Encode(map[string]string{
				"error": "管理员账号已开启强制双因素认证 (2FA)，请先绑定验证器或 Passkey 后再继续操作",
				"code":  "REQUIRE_2FA_SETUP",
			})
			return
		}

		next.ServeHTTP(w, r)
	})
}
