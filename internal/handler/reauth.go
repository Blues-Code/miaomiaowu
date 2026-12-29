package handler

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/logger"
	"miaomiaowu/internal/storage"
)

const (
	// ReauthHeader 携带再次确认身份后得到的一次性凭证。
	ReauthHeader = "X-Reauth-Ticket"
	// reauthRequiredHeader 告诉前端该弹出确认框。放在响应头里，是因为下载接口的响应体按二进制读取。
	reauthRequiredHeader = "X-Reauth-Required"
	reauthTicketTTL      = 2 * time.Minute
)

// Reauth 让高危操作在登录之外再确认一次身份：只拿到登录态的人不能导出备份、改账号或替换程序。
// 确认通过后发一张凭证，绑定当前会话，用一次就作废。
type Reauth struct {
	manager  *auth.Manager
	attempts *VaultAttemptTracker

	mu      sync.Mutex
	tickets map[string]reauthTicket
}

type reauthTicket struct {
	session string
	expires time.Time
}

func NewReauth(manager *auth.Manager) *Reauth {
	return &Reauth{manager: manager, attempts: NewVaultAttemptTracker(), tickets: map[string]reauthTicket{}}
}

// ServeHTTP 处理 POST /api/user/reauth：{"proof": 登录密码，或已启用的验证器的 6 位验证码}。
func (a *Reauth) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, errors.New("only POST is supported"))
		return
	}
	var body struct {
		Proof string `json:"proof"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&body); err != nil || body.Proof == "" {
		writeBadRequest(w, "请输入登录密码或验证码")
		return
	}
	username := auth.UsernameFromContext(r.Context())
	if !a.attempts.allow(w, username) {
		return
	}
	user, err := a.manager.User(r.Context(), username)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	if !a.verify(r, user, body.Proof) {
		logger.Warn("[再次确认身份] 密码或验证码错误", "username", username, "client_ip", GetClientIP(r))
		// 不用 401：前端把 401 当作登录过期
		writeError(w, http.StatusForbidden, errors.New("密码或验证码错误"))
		return
	}
	a.attempts.clear(username)
	w.Header().Set("Cache-Control", "no-store")
	respondJSON(w, http.StatusOK, map[string]string{"ticket": a.issue(auth.SessionTokenFromRequest(r), time.Now())})
}

func (a *Reauth) verify(r *http.Request, user storage.User, proof string) bool {
	if user.TOTPEnabled && auth.ValidateTOTPCode(user.TOTPSecret, strings.TrimSpace(proof)) {
		return true
	}
	return a.manager.ValidatePassword(r.Context(), user.Username, proof) == nil
}

func (a *Reauth) issue(session string, now time.Time) string {
	a.mu.Lock()
	defer a.mu.Unlock()
	for id, t := range a.tickets {
		if now.After(t.expires) {
			delete(a.tickets, id)
		}
	}
	id := rand.Text()
	a.tickets[id] = reauthTicket{session: session, expires: now.Add(reauthTicketTTL)}
	return id
}

func (a *Reauth) consume(id, session string, now time.Time) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	t, ok := a.tickets[id]
	if !ok || t.session != session {
		return false
	}
	delete(a.tickets, id)
	return !now.After(t.expires)
}

// Require 要求请求带有凭证，须套在登录检查之内。methods 为空表示全部方法。
func (a *Reauth) Require(next http.Handler, methods ...string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		needed := len(methods) == 0 || slices.Contains(methods, r.Method)
		if needed && !a.consume(r.Header.Get(ReauthHeader), auth.SessionTokenFromRequest(r), time.Now()) {
			w.Header().Set(reauthRequiredHeader, "1")
			writeError(w, http.StatusForbidden, errors.New("该操作需要再次确认身份"))
			return
		}
		next.ServeHTTP(w, r)
	})
}

// LimitProof 给其他核对密码或验证码的接口套上同一个次数限制，否则可以绕到那里去猜。
func (a *Reauth) LimitProof(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		username := auth.UsernameFromContext(r.Context())
		if !a.attempts.allow(w, username) {
			return
		}
		rec := &StatusRecorder{ResponseWriter: w, StatusCode: http.StatusOK}
		next.ServeHTTP(rec, r)
		if rec.StatusCode < http.StatusBadRequest {
			a.attempts.clear(username)
		}
	})
}
