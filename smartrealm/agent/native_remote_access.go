package main

import "net/http"

// 同一份会话授权同时约束 WS、WebRTC 和 HTTP，撤权后也检查排队中的消息。
func (h *nativeRemoteHost) live(s *nativeViewerSession) bool {
	return s != nil && !s.closed.Load() && (h.guard == nil || h.guard.valid(s.grant))
}

func (h *nativeRemoteHost) permits(s *nativeViewerSession, action string) bool {
	if !h.live(s) {
		return false
	}
	if h.guard == nil {
		return true
	}
	p := s.grant.Perms
	switch action {
	case "mouse", "wheel", "key", "text":
		return p.Input
	case "clipboard":
		return p.Clipboard
	case "files":
		return p.Files
	case "host_op":
		return p.System
	case "audio":
		return p.Audio
	case "view", "quality", "ping", "rtc_offer", "rtc_ice", "rtc_active", "hello", "config", "keyframe":
		return true
	default:
		return false
	}
}

// Cookie 只能代表使用该令牌的在线会话，不能借用其他观看端的权限。
// 同一浏览器开多个页面时，HTTP 无法区分页面，只接受共同授权。
func (h *nativeRemoteHost) requireViewer(w http.ResponseWriter, r *http.Request, action string) (*nativeViewerSession, bool) {
	tok := h.requestViewerToken(r, false)
	if tok == "" {
		w.WriteHeader(http.StatusUnauthorized)
		return nil, false
	}
	if h.guard == nil {
		return nil, true
	}
	h.mu.Lock()
	var viewer *nativeViewerSession
	if t := h.viewerTokens[tok]; t != nil && !t.revoked && h.running {
		for _, s := range h.sessions {
			if s.viewerToken != tok {
				continue
			}
			if !h.permits(s, action) {
				viewer = nil
				break
			}
			viewer = s
		}
	}
	h.mu.Unlock()
	if viewer == nil {
		w.WriteHeader(http.StatusForbidden)
		return nil, false
	}
	return viewer, true
}

func (h *nativeRemoteHost) requireDisplayViewer(w http.ResponseWriter, r *http.Request) bool {
	action := "view"
	if r.Method != http.MethodGet {
		action = "host_op"
	}
	viewer, ok := h.requireViewer(w, r, action)
	// 遮罩按当前物理屏布局创建，不能在会话期间更改布局。
	if ok && viewer != nil && viewer.grant.Privacy && action == "host_op" {
		w.WriteHeader(http.StatusForbidden)
		return false
	}
	return ok
}

func (h *nativeRemoteHost) anyPermittedLocked(action string) bool {
	for _, s := range h.sessions {
		if h.permits(s, action) {
			return true
		}
	}
	return false
}
