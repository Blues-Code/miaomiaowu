package handler

import (
	"encoding/json"
	"miaomiaowu/internal/logger"
	"miaomiaowu/internal/storage"
	"net/http"
	"net/netip"
	"strings"
	"time"
)

// Local Caddy overwrites X-Real-IP with its TCP peer.
func visitIP(r *http.Request) string {
	peer, err := netip.ParseAddrPort(r.RemoteAddr)
	if err != nil {
		return ""
	}
	ip := peer.Addr().Unmap()
	if ip.IsLoopback() {
		if origin, err := netip.ParseAddr(strings.TrimSpace(r.Header.Get("X-Real-IP"))); err == nil {
			return origin.Unmap().String()
		}
	}
	return ip.String()
}

func (h *SubscriptionHandler) recordVisit(r *http.Request, fid int64, user string) {
	client := detectClientTypeFromUA(r.UserAgent())
	if client == "" {
		client = "未知客户端"
	}
	if err := h.repo.AddSubscriptionVisit(r.Context(), storage.SubscriptionVisit{FID: fid, Username: user, IP: visitIP(r), Client: client, Visited: time.Now().Unix()}); err != nil {
		logger.Info("订阅访问记录写入失败", "fid", fid, "error", err)
	}
}

func SubscriptionVisits(repo *storage.TrafficRepository) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "private, no-store")
		if r.Method != http.MethodGet {
			w.WriteHeader(405)
			return
		}
		visits, err := repo.SubscriptionVisits(r.Context())
		if err != nil {
			http.Error(w, "读取订阅访问记录失败", 500)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(visits)
	}
}
