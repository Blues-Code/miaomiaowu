package handler

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/logger"
	"miaomiaowu/internal/storage"
)

// ParseDeviceLabelFromUA extracts a compact human-readable "OS · Browser" string from User-Agent.
func ParseDeviceLabelFromUA(ua string) string {
	low := strings.ToLower(strings.TrimSpace(ua))
	if low == "" {
		return "未知浏览器"
	}
	osLabel := "桌面设备"
	switch {
	case strings.Contains(low, "iphone"):
		osLabel = "iPhone"
	case strings.Contains(low, "ipad"):
		osLabel = "iPad"
	case strings.Contains(low, "android"):
		osLabel = "Android"
	case strings.Contains(low, "mac os x") || strings.Contains(low, "macintosh"):
		osLabel = "macOS"
	case strings.Contains(low, "windows"):
		osLabel = "Windows"
	case strings.Contains(low, "linux"):
		osLabel = "Linux"
	}

	browser := "浏览器"
	switch {
	case strings.Contains(low, "edg/") || strings.Contains(low, "edge/"):
		browser = "Edge"
	case strings.Contains(low, "opr/") || strings.Contains(low, "opera"):
		browser = "Opera"
	case strings.Contains(low, "firefox/"):
		browser = "Firefox"
	case strings.Contains(low, "micromessenger"):
		browser = "微信内置"
	case strings.Contains(low, "chrome/") || strings.Contains(low, "crios/"):
		browser = "Chrome"
	case strings.Contains(low, "safari/"):
		browser = "Safari"
	case strings.Contains(low, "curl/"):
		browser = "CLI"
	}
	return osLabel + " · " + browser
}

// resolveUserMaxSessions returns the max concurrent web login sessions for username.
// Uses the user's configured max_devices quota (0 = unlimited) so account & device quotas stay consistent.
func resolveUserMaxSessions(ctx context.Context, repo *storage.TrafficRepository, username string) int {
	if repo == nil || strings.TrimSpace(username) == "" {
		return storage.DefaultMaxDevices
	}
	pol, err := repo.GetUserSubscriptionPolicy(ctx, username)
	if err != nil {
		return storage.DefaultMaxDevices
	}
	return pol.MaxDevices
}

// NewLogoutHandler POST /api/logout。不要求已登录：会话过期后也要能清掉浏览器里的 Cookie。
func NewLogoutHandler(tokens *auth.TokenStore, repo *storage.TrafficRepository) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeError(w, http.StatusMethodNotAllowed, errors.New("only POST is supported"))
			return
		}
		if !auth.SameOrigin(r) {
			writeError(w, http.StatusForbidden, errors.New("退出请求不是来自本站页面"))
			return
		}
		if token := auth.SessionTokenFromRequest(r); token != "" {
			tokens.Revoke(token)
			if err := repo.DeleteSession(r.Context(), token); err != nil {
				writeError(w, http.StatusInternalServerError, err)
				return
			}
		}
		auth.ClearSessionCookie(w)
		respondJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})
}

// NewUserSessionsHandler GET /api/user/sessions
func NewUserSessionsHandler(tokens *auth.TokenStore, repo *storage.TrafficRepository) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeError(w, http.StatusMethodNotAllowed, errors.New("only GET is supported"))
			return
		}
		username := auth.UsernameFromContext(r.Context())
		if username == "" {
			writeError(w, http.StatusUnauthorized, errors.New("unauthorized"))
			return
		}
		curTok := auth.SessionTokenFromRequest(r)
		list := tokens.ListUserSessions(username, curTok)
		maxSess := resolveUserMaxSessions(r.Context(), repo, username)
		respondJSON(w, http.StatusOK, map[string]any{
			"username":     username,
			"max_sessions": maxSess,
			"sessions":     list,
		})
	})
}

// NewUserSessionRevokeHandler POST /api/user/sessions/revoke
// Accepts {"session_id":"..."} or {"all_others":true}
func NewUserSessionRevokeHandler(tokens *auth.TokenStore, repo *storage.TrafficRepository) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeError(w, http.StatusMethodNotAllowed, errors.New("only POST is supported"))
			return
		}
		username := auth.UsernameFromContext(r.Context())
		if username == "" {
			writeError(w, http.StatusUnauthorized, errors.New("unauthorized"))
			return
		}
		var req struct {
			SessionID string `json:"session_id"`
			AllOthers bool   `json:"all_others"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
			writeError(w, http.StatusBadRequest, err)
			return
		}
		curTok := auth.SessionTokenFromRequest(r)
		revokedCount := 0
		if req.AllOthers {
			evicted := tokens.RevokeOtherSessions(username, curTok)
			for _, tok := range evicted {
				if repo != nil {
					_ = repo.DeleteSession(r.Context(), tok)
				}
			}
			revokedCount = len(evicted)
			logger.Info("[会话管理] 用户下线了其他全部会话", "username", username, "count", revokedCount)
		} else {
			sid := strings.TrimSpace(req.SessionID)
			if sid == "" {
				writeError(w, http.StatusBadRequest, errors.New("请指定要下线的会话 ID"))
				return
			}
			tok, ok := tokens.RevokeSessionByID(username, sid)
			if !ok {
				writeError(w, http.StatusNotFound, errors.New("会话不存在或已过期"))
				return
			}
			if repo != nil {
				_ = repo.DeleteSession(r.Context(), tok)
			}
			revokedCount = 1
			logger.Info("[会话管理] 用户下线指定会话", "username", username, "session_id", sid)
		}
		respondJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"revoked": revokedCount,
		})
	})
}

// NewAdminSessionsHandler GET /api/admin/users/sessions?username=...
func NewAdminSessionsHandler(tokens *auth.TokenStore, repo *storage.TrafficRepository) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeError(w, http.StatusMethodNotAllowed, errors.New("only GET is supported"))
			return
		}
		target := strings.TrimSpace(r.URL.Query().Get("username"))
		curTok := auth.SessionTokenFromRequest(r)
		list := tokens.ListUserSessions(target, curTok)
		maxSess := 0
		if target != "" {
			maxSess = resolveUserMaxSessions(r.Context(), repo, target)
		}
		respondJSON(w, http.StatusOK, map[string]any{
			"username":     target,
			"max_sessions": maxSess,
			"sessions":     list,
		})
	})
}

// NewAdminSessionRevokeHandler POST /api/admin/users/sessions/revoke
// Accepts {"username":"...", "session_id":"..."} or {"username":"...", "all":true}
func NewAdminSessionRevokeHandler(tokens *auth.TokenStore, repo *storage.TrafficRepository) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeError(w, http.StatusMethodNotAllowed, errors.New("only POST is supported"))
			return
		}
		var req struct {
			Username  string `json:"username"`
			SessionID string `json:"session_id"`
			All       bool   `json:"all"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
			writeError(w, http.StatusBadRequest, err)
			return
		}
		target := strings.TrimSpace(req.Username)
		revoked := 0
		if req.All {
			if target == "" {
				writeError(w, http.StatusBadRequest, errors.New("批量下线必须指定 username"))
				return
			}
			before := len(tokens.ListUserSessions(target, ""))
			tokens.RevokeByUsername(target)
			if repo != nil {
				_ = repo.DeleteUserSessions(r.Context(), target)
			}
			revoked = before
			logger.Info("[会话管理] 管理员强制下线用户全部会话", "target", target, "count", revoked)
		} else {
			sid := strings.TrimSpace(req.SessionID)
			if sid == "" {
				writeError(w, http.StatusBadRequest, errors.New("session_id 必填"))
				return
			}
			tok, ok := tokens.RevokeSessionByID(target, sid)
			if !ok {
				writeError(w, http.StatusNotFound, errors.New("会话不存在或已过期"))
				return
			}
			if repo != nil {
				_ = repo.DeleteSession(r.Context(), tok)
			}
			revoked = 1
			logger.Info("[会话管理] 管理员强制下线指定会话", "target", target, "session_id", sid)
		}
		respondJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"revoked": revoked,
		})
	})
}
