package handler

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/logger"
	"miaomiaowu/internal/storage"
)

// EmitSystemNotification best-effort persists an in-app & desktop notification without failing the caller.
func EmitSystemNotification(repo *storage.TrafficRepository, username, category, level, title, body, actionURL string) {
	if repo == nil || strings.TrimSpace(title) == "" {
		return
	}
	_, err := repo.CreateNotification(context.Background(), storage.Notification{
		Username:  strings.TrimSpace(username),
		Category:  category,
		Level:     level,
		Title:     strings.TrimSpace(title),
		Body:      strings.TrimSpace(body),
		ActionURL: strings.TrimSpace(actionURL),
		CreatedBy: "system",
	})
	if err != nil {
		logger.Warn("[通知中心] 写入站内通知失败", "title", title, "error", err)
	}
}

// NewNotificationsListHandler GET /api/notifications?limit=40
func NewNotificationsListHandler(repo *storage.TrafficRepository) http.Handler {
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
		limit := 40
		if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
			if n, err := strconv.Atoi(raw); err == nil && n > 0 && n <= 300 {
				limit = n
			}
		}
		items, unread, err := repo.ListNotificationsForUser(r.Context(), username, limit)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err)
			return
		}
		respondJSON(w, http.StatusOK, map[string]any{
			"unread_count": unread,
			"items":        items,
		})
	})
}

// NewNotificationsReadHandler POST /api/notifications/read
// Accepts {"id": 123} or {"all": true}
func NewNotificationsReadHandler(repo *storage.TrafficRepository) http.Handler {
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
			ID  int64 `json:"id"`
			All bool  `json:"all"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
			writeError(w, http.StatusBadRequest, err)
			return
		}
		if req.All {
			if err := repo.MarkAllNotificationsRead(r.Context(), username); err != nil {
				writeError(w, http.StatusInternalServerError, err)
				return
			}
		} else if req.ID > 0 {
			if err := repo.MarkNotificationRead(r.Context(), username, req.ID); err != nil {
				writeError(w, http.StatusInternalServerError, err)
				return
			}
		} else {
			writeError(w, http.StatusBadRequest, errors.New("请指定 id 或 all=true"))
			return
		}
		_, unread, _ := repo.ListNotificationsForUser(r.Context(), username, 1)
		respondJSON(w, http.StatusOK, map[string]any{
			"ok":           true,
			"unread_count": unread,
		})
	})
}

// NewAdminNotificationBroadcastHandler POST /api/admin/notifications/broadcast
// Publishes an announcement (empty username = all users) or targeted notice visible on Web & Desktop Agent.
func NewAdminNotificationBroadcastHandler(repo *storage.TrafficRepository) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeError(w, http.StatusMethodNotAllowed, errors.New("only POST is supported"))
			return
		}
		adminUser := auth.UsernameFromContext(r.Context())
		var req struct {
			Username  string `json:"username"`
			Category  string `json:"category"`
			Level     string `json:"level"`
			Title     string `json:"title"`
			Body      string `json:"body"`
			ActionURL string `json:"action_url"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&req); err != nil {
			writeError(w, http.StatusBadRequest, err)
			return
		}
		title := strings.TrimSpace(req.Title)
		if title == "" {
			writeError(w, http.StatusBadRequest, errors.New("公告标题不能为空"))
			return
		}
		if len([]rune(title)) > 80 {
			writeError(w, http.StatusBadRequest, errors.New("公告标题请控制在 80 字以内"))
			return
		}
		body := strings.TrimSpace(req.Body)
		if len([]rune(body)) > 1000 {
			writeError(w, http.StatusBadRequest, errors.New("公告内容请控制在 1000 字以内"))
			return
		}
		cat := strings.TrimSpace(req.Category)
		if cat == "" {
			cat = "announcement"
		}
		created, err := repo.CreateNotification(r.Context(), storage.Notification{
			Username:  strings.TrimSpace(req.Username),
			Category:  cat,
			Level:     req.Level,
			Title:     title,
			Body:      body,
			ActionURL: strings.TrimSpace(req.ActionURL),
			CreatedBy: adminUser,
		})
		if err != nil {
			writeError(w, http.StatusBadRequest, err)
			return
		}
		logger.Info("[通知中心] 管理员发布站内公告",
			"admin", adminUser,
			"target", created.Username,
			"id", created.ID,
			"title", created.Title,
		)
		respondJSON(w, http.StatusOK, map[string]any{
			"ok":           true,
			"notification": created,
		})
	})
}

// NewAdminNotificationDeleteHandler DELETE /api/admin/notifications?id=123
func NewAdminNotificationDeleteHandler(repo *storage.TrafficRepository) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodDelete && r.Method != http.MethodPost {
			writeError(w, http.StatusMethodNotAllowed, errors.New("only DELETE or POST is supported"))
			return
		}
		var id int64
		if raw := strings.TrimSpace(r.URL.Query().Get("id")); raw != "" {
			id, _ = strconv.ParseInt(raw, 10, 64)
		}
		if id <= 0 && r.Body != nil {
			var req struct {
				ID int64 `json:"id"`
			}
			_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req)
			id = req.ID
		}
		if id <= 0 {
			writeError(w, http.StatusBadRequest, errors.New("id 必填"))
			return
		}
		if err := repo.DeleteNotification(r.Context(), id); err != nil {
			writeError(w, http.StatusInternalServerError, err)
			return
		}
		respondJSON(w, http.StatusOK, map[string]any{"ok": true})
	})
}
