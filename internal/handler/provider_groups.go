package handler

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"miaomiaowu/internal/storage"
)

func NewProviderGroupsHandler(repo *storage.TrafficRepository) http.Handler {
	if repo == nil {
		panic("provider groups handler requires repository")
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet:
			groups, err := repo.ListProviderPresetGroups(r.Context())
			if err != nil {
				writeError(w, http.StatusInternalServerError, err)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"groups": groups})

		case http.MethodPost:
			var req struct {
				ID        string   `json:"id"`
				Name      string   `json:"name"`
				Providers []string `json:"providers"`
				SortOrder int      `json:"sort_order"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				writeError(w, http.StatusBadRequest, errors.New("请求格式无效"))
				return
			}
			id := strings.TrimSpace(req.ID)
			if id == "" {
				id = fmt.Sprintf("grp-%d", time.Now().UnixNano())
			}
			saved, err := repo.UpsertProviderPresetGroup(r.Context(), storage.ProviderPresetGroup{
				ID:        id,
				Name:      req.Name,
				Providers: req.Providers,
				SortOrder: req.SortOrder,
			})
			if err != nil {
				writeError(w, http.StatusBadRequest, err)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"group": saved})

		default:
			methodNotAllowed(w, http.MethodGet, http.MethodPost)
		}
	})
}

func NewProviderGroupItemHandler(repo *storage.TrafficRepository) http.Handler {
	if repo == nil {
		panic("provider group item handler requires repository")
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := strings.TrimPrefix(r.URL.Path, "/api/admin/provider-groups/")
		id = strings.TrimSpace(strings.Trim(id, "/"))
		if id == "" {
			writeError(w, http.StatusBadRequest, errors.New("缺少分组 ID"))
			return
		}
		switch r.Method {
		case http.MethodPut:
			var req struct {
				Name      string   `json:"name"`
				Providers []string `json:"providers"`
				SortOrder int      `json:"sort_order"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				writeError(w, http.StatusBadRequest, errors.New("请求格式无效"))
				return
			}
			saved, err := repo.UpsertProviderPresetGroup(r.Context(), storage.ProviderPresetGroup{
				ID:        id,
				Name:      req.Name,
				Providers: req.Providers,
				SortOrder: req.SortOrder,
			})
			if err != nil {
				writeError(w, http.StatusBadRequest, err)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"group": saved})

		case http.MethodDelete:
			if err := repo.DeleteProviderPresetGroup(r.Context(), id); err != nil {
				writeError(w, http.StatusInternalServerError, err)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})

		default:
			methodNotAllowed(w, http.MethodPut, http.MethodDelete)
		}
	})
}
