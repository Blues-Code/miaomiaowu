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

// Local Caddy (or Docker host gateway bridge 172.16.0.0/12) overwrites X-Real-IP / X-Forwarded-For with the client IP.
func visitIP(r *http.Request) string {
	peer, err := netip.ParseAddrPort(r.RemoteAddr)
	if err != nil {
		return GetClientIP(r)
	}
	ip := peer.Addr().Unmap()
	if ip.IsLoopback() || ip.IsPrivate() {
		if origin, err := netip.ParseAddr(strings.TrimSpace(r.Header.Get("X-Real-IP"))); err == nil {
			return origin.Unmap().String()
		}
		if xff := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); xff != "" {
			first := strings.TrimSpace(strings.Split(xff, ",")[0])
			if origin, err := netip.ParseAddr(first); err == nil {
				return origin.Unmap().String()
			}
		}
	}
	return ip.String()
}

func (h *SubscriptionHandler) recordVisit(r *http.Request, fid int64, user string) {
	info := subAuthInfoFromContext(r.Context())
	h.recordVisitWithInfo(r, fid, user, info)
}

func (h *SubscriptionHandler) recordVisitWithInfo(r *http.Request, fid int64, user string, info subAuthInfo) {
	client := detectClientTypeFromUA(r.UserAgent())
	if client == "" {
		if info.AuthKind == "desktop_device" {
			client = "cloudrealm"
		} else {
			client = "未知客户端"
		}
	}
	ua := strings.TrimSpace(r.UserAgent())
	if len(ua) > 180 {
		ua = ua[:180]
	}
	v := storage.SubscriptionVisit{
		FID:         fid,
		Username:    user,
		IP:          visitIP(r),
		Client:      client,
		Visited:     time.Now().Unix(),
		AuthKind:    info.AuthKind,
		DeviceID:    info.DeviceID,
		DeviceLabel: info.DeviceLabel,
		UserAgent:   ua,
		Status:      info.VisitStatus,
		Reason:      info.VisitReason,
	}
	if err := h.repo.AddSubscriptionVisit(r.Context(), v); err != nil {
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
