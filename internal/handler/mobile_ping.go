package handler

import (
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"miaomiaowu/internal/storage"
)

// MobilePingPrefix 手机 VPN 活跃心跳（204 No Content）路径前缀。
// 手机订阅里把 url-test / burstObservatory 的 probe URL 指向 /api/mobile/ping/<token>，
// 手机开启 VPN 后每隔 60s 测速自动触发一次轻量 204 心跳，服务端纯内存记录，
// 零 SQLite 写锁争抢，即可实时感知每台手机当前是否处于 VPN 在线状态。
const MobilePingPrefix = "/api/mobile/ping/"

const (
	mobilePingOnlineWindow = 180 // 3 分钟内有 204 探测心跳即视为 VPN 实时在线
	mobilePingCacheTTL     = 5 * time.Minute
)

type mobileTokenCacheEntry struct {
	deviceID  string
	expiresAt time.Time
}

type mobilePingState struct {
	mu       sync.RWMutex
	lastPing map[string]int64
	tokens   map[string]mobileTokenCacheEntry
}

var globalMobilePing = &mobilePingState{
	lastPing: map[string]int64{},
	tokens:   map[string]mobileTokenCacheEntry{},
}

// MobilePingStatus 返回指定手机最近的 VPN 204 心跳时间戳及是否实时在线。
func MobilePingStatus(deviceID string, now int64) (lastPing int64, online bool) {
	globalMobilePing.mu.RLock()
	lastPing = globalMobilePing.lastPing[deviceID]
	globalMobilePing.mu.RUnlock()
	return lastPing, lastPing > 0 && now-lastPing <= mobilePingOnlineWindow
}

// InvalidateMobilePing 在设备被吊销或删除时立刻清除内存缓存与在线状态。
func InvalidateMobilePing(deviceID string) {
	if deviceID == "" {
		return
	}
	globalMobilePing.mu.Lock()
	delete(globalMobilePing.lastPing, deviceID)
	for tok, ent := range globalMobilePing.tokens {
		if ent.deviceID == deviceID {
			delete(globalMobilePing.tokens, tok)
		}
	}
	globalMobilePing.mu.Unlock()
}

// recordMobilePing 记录某台手机一次活跃 VPN 探测心跳。
func recordMobilePing(token, deviceID string, now time.Time) {
	globalMobilePing.mu.Lock()
	globalMobilePing.lastPing[deviceID] = now.Unix()
	if token != "" {
		globalMobilePing.tokens[token] = mobileTokenCacheEntry{
			deviceID:  deviceID,
			expiresAt: now.Add(mobilePingCacheTTL),
		}
	}
	globalMobilePing.mu.Unlock()
}

// NewMobilePingHandler 处理 GET/HEAD /api/mobile/ping/<token>，返回 204 No Content。
func NewMobilePingHandler(repo *storage.TrafficRepository) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		token := strings.Trim(strings.TrimPrefix(r.URL.Path, MobilePingPrefix), "/")
		if token == "" || strings.Contains(token, "/") || len(token) > 64 {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		now := time.Now()

		// 热路径：5 分钟内命中的合法设备 token 直接纯内存打点，零 SQLite 访问
		globalMobilePing.mu.RLock()
		cached, ok := globalMobilePing.tokens[token]
		globalMobilePing.mu.RUnlock()

		var deviceID string
		if ok && now.Before(cached.expiresAt) {
			deviceID = cached.deviceID
		} else {
			dev, err := repo.GetMobileDeviceByToken(r.Context(), token)
			if err != nil {
				w.WriteHeader(mobileStatusOf(err))
				return
			}
			deviceID = dev.ID
		}

		recordMobilePing(token, deviceID, now)
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusNoContent)
	})
}

// buildMobilePingURL 为手机订阅构造指向本站的 204 心跳探测地址。
func buildMobilePingURL(r *http.Request, token string) string {
	host := strings.TrimSpace(r.Header.Get("X-Forwarded-Host"))
	if host == "" {
		host = strings.TrimSpace(r.Host)
	}
	if host == "" || token == "" {
		return ""
	}
	scheme := strings.TrimSpace(r.Header.Get("X-Forwarded-Proto"))
	if scheme == "" {
		if r.TLS != nil {
			scheme = "https"
		} else {
			scheme = "https"
		}
	}
	return scheme + "://" + host + MobilePingPrefix + url.PathEscape(token)
}
