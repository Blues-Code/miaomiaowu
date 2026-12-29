package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"miaomiaowu/internal/logger"
)

// IP 归属地查询。令牌只在服务端使用，由环境变量 IPINFO_TOKEN 提供。

var errGeoIPNotConfigured = errors.New("服务器未配置 IPINFO_TOKEN，无法查询 IP 归属地")

var geoIPEndpoint = "https://api.ipinfo.io/lite/" // 测试时替换

const geoIPFailureTTL = 10 * time.Minute

type geoIPEntry struct {
	country string
	err     error
	until   time.Time // 仅失败结果会过期
}

var geoIPCache sync.Map // ip -> geoIPEntry

// lookupGeoIP 返回 IP 的两位国家代码。失败结果短暂缓存，免得批量操作时逐个等超时。
func lookupGeoIP(ctx context.Context, ip string) (string, error) {
	if cached, ok := geoIPCache.Load(ip); ok {
		if entry := cached.(geoIPEntry); entry.err == nil || time.Now().Before(entry.until) {
			return entry.country, entry.err
		}
	}
	token := strings.TrimSpace(os.Getenv("IPINFO_TOKEN"))
	if token == "" {
		return "", errGeoIPNotConfigured
	}
	country, err := queryGeoIP(ctx, ip, token)
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	geoIPCache.Store(ip, geoIPEntry{country: country, err: err, until: time.Now().Add(geoIPFailureTTL)})
	return country, err
}

func queryGeoIP(ctx context.Context, ip, token string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, geoIPEndpoint+url.PathEscape(ip)+"?token="+url.QueryEscape(token), nil)
	if err != nil {
		return "", errors.New("归属地查询地址无效")
	}
	client := &http.Client{Timeout: 5 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err // 外层错误带完整网址，里面有令牌
		}
		return "", fmt.Errorf("归属地查询失败: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("归属地查询返回 HTTP %d", resp.StatusCode)
	}
	var result struct {
		CountryCode string `json:"country_code"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&result); err != nil {
		return "", fmt.Errorf("归属地响应无法解析: %w", err)
	}
	return strings.ToUpper(result.CountryCode), nil
}

// getGeoIPCountryCode 查询 IP 或域名的国家代码，查不到返回空。
func getGeoIPCountryCode(ipOrHost string) string {
	if ipOrHost == "" {
		return ""
	}
	ip := ipOrHost
	if net.ParseIP(ip) == nil {
		ips, err := net.LookupIP(ipOrHost)
		if err != nil || len(ips) == 0 {
			logger.Info("[GeoIP] 域名解析失败", "domain", ipOrHost, "error", err)
			return ""
		}
		ip = ips[0].String()
	}
	country, err := lookupGeoIP(context.Background(), ip)
	if err != nil && !errors.Is(err, errGeoIPNotConfigured) {
		logger.Info("[GeoIP] 查询失败", "ip", ip, "error", err)
	}
	return country
}

// NewGeoIPHandler 处理 GET /api/admin/geoip?ip=，供节点页添加地区标记。
func NewGeoIPHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeError(w, http.StatusMethodNotAllowed, errors.New("only GET is supported"))
			return
		}
		ip := net.ParseIP(strings.Trim(r.URL.Query().Get("ip"), "[]"))
		if ip == nil || !isPublicRoutableIP(ip) {
			writeBadRequest(w, "请提供公网 IP")
			return
		}
		country, err := lookupGeoIP(r.Context(), ip.String())
		switch {
		case errors.Is(err, errGeoIPNotConfigured):
			writeError(w, http.StatusServiceUnavailable, err)
		case err != nil:
			writeError(w, http.StatusBadGateway, err)
		default:
			respondJSON(w, http.StatusOK, map[string]string{"country_code": country})
		}
	})
}
