package main

import (
	"net/http"
	"strings"
	"time"
)

const (
	loginBodyLimit   = 64 << 10
	loginReadTimeout = 15 * time.Second
	defaultBodyLimit = 32 << 20
	restoreBodyLimit = 101 << 20 // 恢复接口自身限制为 100MB
)

// bodyLimitFor 按路径给请求体设上限。各处理函数可以再收紧，这里兜底，保证没有遗漏。
func bodyLimitFor(path string) int64 {
	switch {
	case path == "/api/login", strings.HasPrefix(path, "/api/login/"), path == "/api/setup/init":
		return loginBodyLimit
	case path == "/api/setup/restore-backup", path == "/api/admin/backup/restore":
		return restoreBodyLimit
	}
	return defaultBodyLimit
}

// withHardening 给所有响应加安全响应头，并限制请求体大小。
func withHardening(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "no-referrer") // 订阅地址里带凭据，不能随跳转带给别的站点

		limit := bodyLimitFor(r.URL.Path)
		if limit == loginBodyLimit {
			// 未登录就能访问的接口，不允许慢慢发请求体占住连接
			_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(loginReadTimeout))
		}
		if r.Body != nil && r.Body != http.NoBody {
			r.Body = http.MaxBytesReader(w, r.Body, limit)
		}
		next.ServeHTTP(w, r)
	})
}
