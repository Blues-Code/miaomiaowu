package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
)

// SessionMeta carries optional client metadata attached to an authenticated session.
type SessionMeta struct {
	SessionID   string
	IP          string
	UserAgent   string
	DeviceLabel string
	CreatedAt   time.Time
	LastSeen    time.Time
}

// SessionInfo is the safe public view of an active session (never exposes the raw bearer token).
type SessionInfo struct {
	ID          string    `json:"id"`
	Username    string    `json:"username"`
	IP          string    `json:"ip"`
	DeviceLabel string    `json:"device_label"`
	UserAgent   string    `json:"user_agent,omitempty"`
	CreatedAt   time.Time `json:"created_at"`
	LastSeen    time.Time `json:"last_seen"`
	ExpiresAt   time.Time `json:"expires_at"`
	Current     bool      `json:"current"`
}

type session struct {
	id          string
	username    string
	ip          string
	userAgent   string
	deviceLabel string
	createdAt   time.Time
	lastSeen    time.Time
	expiry      time.Time
}

func deriveSessionID(token string) string {
	sum := sha256.Sum256([]byte("sr-sess-id:" + token))
	return hex.EncodeToString(sum[:8])
}

type contextKey string

const (
	userContextKey contextKey = "miaomiaowu/auth/username"
)

const AuthHeader = "MM-Authorization"

type TokenStore struct {
	mu     sync.RWMutex
	tokens map[string]session
	ttl    time.Duration
}

func NewTokenStore(ttl time.Duration) *TokenStore {
	if ttl <= 0 {
		ttl = 24 * time.Hour
	}
	return &TokenStore{
		tokens: make(map[string]session),
		ttl:    ttl,
	}
}

func (s *TokenStore) Issue(username string) (string, time.Time, error) {
	return s.IssueWithTTL(username, s.ttl)
}

// IssueWithTTL creates a new token for the specified username with a custom TTL.
func (s *TokenStore) IssueWithTTL(username string, ttl time.Duration) (string, time.Time, error) {
	token, _, expiry, err := s.IssueSession(username, ttl, SessionMeta{})
	return token, expiry, err
}

// IssueSession creates a new session token with attached client metadata and returns (token, sessionID, expiry, err).
func (s *TokenStore) IssueSession(username string, ttl time.Duration, meta SessionMeta) (string, string, time.Time, error) {
	username = strings.TrimSpace(username)
	if username == "" {
		return "", "", time.Time{}, errors.New("username is required")
	}

	if ttl <= 0 {
		ttl = s.ttl
	}

	token, err := randomToken(32)
	if err != nil {
		return "", "", time.Time{}, err
	}

	now := time.Now()
	expiry := now.Add(ttl)
	sid := strings.TrimSpace(meta.SessionID)
	if sid == "" {
		sid = deriveSessionID(token)
	}
	createdAt := meta.CreatedAt
	if createdAt.IsZero() {
		createdAt = now
	}
	lastSeen := meta.LastSeen
	if lastSeen.IsZero() {
		lastSeen = now
	}

	s.mu.Lock()
	s.tokens[token] = session{
		id:          sid,
		username:    username,
		ip:          strings.TrimSpace(meta.IP),
		userAgent:   strings.TrimSpace(meta.UserAgent),
		deviceLabel: strings.TrimSpace(meta.DeviceLabel),
		createdAt:   createdAt,
		lastSeen:    lastSeen,
		expiry:      expiry,
	}
	s.mu.Unlock()

	return token, sid, expiry, nil
}

func (s *TokenStore) Validate(token string) bool {
	_, ok := s.Lookup(token)
	return ok
}

func (s *TokenStore) Revoke(token string) {
	token = strings.TrimSpace(token)
	if token == "" {
		return
	}

	s.mu.Lock()
	delete(s.tokens, token)
	s.mu.Unlock()
}

func (s *TokenStore) RevokeAll() {
	s.mu.Lock()
	s.tokens = make(map[string]session)
	s.mu.Unlock()
}

// LoadSession adds a session to the in-memory store. Used to restore sessions from database on startup.
func (s *TokenStore) LoadSession(token, username string, expiry time.Time) {
	s.LoadSessionWithMeta(token, username, expiry, SessionMeta{})
}

// LoadSessionWithMeta restores a persisted session along with its IP/device metadata.
func (s *TokenStore) LoadSessionWithMeta(token, username string, expiry time.Time, meta SessionMeta) {
	token = strings.TrimSpace(token)
	username = strings.TrimSpace(username)
	if token == "" || username == "" {
		return
	}

	// Skip expired sessions
	now := time.Now()
	if now.After(expiry) {
		return
	}

	sid := strings.TrimSpace(meta.SessionID)
	if sid == "" {
		sid = deriveSessionID(token)
	}
	createdAt := meta.CreatedAt
	if createdAt.IsZero() {
		createdAt = now
	}
	lastSeen := meta.LastSeen
	if lastSeen.IsZero() {
		lastSeen = createdAt
	}

	s.mu.Lock()
	s.tokens[token] = session{
		id:          sid,
		username:    username,
		ip:          strings.TrimSpace(meta.IP),
		userAgent:   strings.TrimSpace(meta.UserAgent),
		deviceLabel: strings.TrimSpace(meta.DeviceLabel),
		createdAt:   createdAt,
		lastSeen:    lastSeen,
		expiry:      expiry,
	}
	s.mu.Unlock()
}

// EnforceMaxSessions evicts the oldest active sessions for username when count exceeds maxSessions.
// Returns the evicted raw tokens so the caller can also delete them from persistent storage.
func (s *TokenStore) EnforceMaxSessions(username string, maxSessions int) []string {
	username = strings.TrimSpace(username)
	if username == "" || maxSessions <= 0 {
		return nil
	}
	now := time.Now()
	s.mu.Lock()
	defer s.mu.Unlock()

	type entry struct {
		token string
		sess  session
	}
	var active []entry
	for tok, sess := range s.tokens {
		if sess.username != username {
			continue
		}
		if now.After(sess.expiry) {
			delete(s.tokens, tok)
			continue
		}
		active = append(active, entry{token: tok, sess: sess})
	}
	if len(active) <= maxSessions {
		return nil
	}
	// Evict least-recently-used / oldest sessions first.
	sort.Slice(active, func(i, j int) bool {
		if !active[i].sess.lastSeen.Equal(active[j].sess.lastSeen) {
			return active[i].sess.lastSeen.Before(active[j].sess.lastSeen)
		}
		return active[i].sess.createdAt.Before(active[j].sess.createdAt)
	})
	excess := len(active) - maxSessions
	evicted := make([]string, 0, excess)
	for i := 0; i < excess; i++ {
		delete(s.tokens, active[i].token)
		evicted = append(evicted, active[i].token)
	}
	return evicted
}

// ListUserSessions returns all non-expired active sessions for username (newest active first).
func (s *TokenStore) ListUserSessions(username, currentToken string) []SessionInfo {
	username = strings.TrimSpace(username)
	currentToken = strings.TrimSpace(currentToken)
	now := time.Now()

	s.mu.Lock()
	defer s.mu.Unlock()

	out := make([]SessionInfo, 0)
	for tok, sess := range s.tokens {
		if username != "" && sess.username != username {
			continue
		}
		if now.After(sess.expiry) {
			delete(s.tokens, tok)
			continue
		}
		sid := sess.id
		if sid == "" {
			sid = deriveSessionID(tok)
		}
		out = append(out, SessionInfo{
			ID:          sid,
			Username:    sess.username,
			IP:          sess.ip,
			DeviceLabel: sess.deviceLabel,
			UserAgent:   sess.userAgent,
			CreatedAt:   sess.createdAt,
			LastSeen:    sess.lastSeen,
			ExpiresAt:   sess.expiry,
			Current:     currentToken != "" && tok == currentToken,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Current != out[j].Current {
			return out[i].Current
		}
		return out[i].LastSeen.After(out[j].LastSeen)
	})
	return out
}

// RevokeSessionByID revokes one session matching username (if non-empty) and opaque sessionID.
func (s *TokenStore) RevokeSessionByID(username, sessionID string) (string, bool) {
	username = strings.TrimSpace(username)
	sessionID = strings.TrimSpace(sessionID)
	if sessionID == "" {
		return "", false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for tok, sess := range s.tokens {
		if username != "" && sess.username != username {
			continue
		}
		sid := sess.id
		if sid == "" {
			sid = deriveSessionID(tok)
		}
		if sid == sessionID {
			delete(s.tokens, tok)
			return tok, true
		}
	}
	return "", false
}

// RevokeOtherSessions revokes every session belonging to username except keepToken.
func (s *TokenStore) RevokeOtherSessions(username, keepToken string) []string {
	username = strings.TrimSpace(username)
	keepToken = strings.TrimSpace(keepToken)
	if username == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var evicted []string
	for tok, sess := range s.tokens {
		if sess.username == username && tok != keepToken {
			delete(s.tokens, tok)
			evicted = append(evicted, tok)
		}
	}
	return evicted
}

// SessionTokenFromRequest extracts the caller's bearer token from header or query param.
func SessionTokenFromRequest(r *http.Request) string {
	if r == nil {
		return ""
	}
	if tok := strings.TrimSpace(r.Header.Get(AuthHeader)); tok != "" {
		return tok
	}
	return strings.TrimSpace(r.URL.Query().Get("token"))
}

// UpdateUsername rewrites in-memory sessions from oldUsername to newUsername.
func (s *TokenStore) UpdateUsername(oldUsername, newUsername string) {
	oldUsername = strings.TrimSpace(oldUsername)
	newUsername = strings.TrimSpace(newUsername)
	if oldUsername == "" || newUsername == "" || oldUsername == newUsername {
		return
	}

	s.mu.Lock()
	for token, sess := range s.tokens {
		if sess.username == oldUsername {
			sess.username = newUsername
			s.tokens[token] = sess
		}
	}
	s.mu.Unlock()
}

// RevokeByUsername 删除某个用户的全部内存会话。用于停用/删除用户时立即断开其登录态
// —— 否则(RequireToken 只查内存、不复查用户是否仍存在/启用)该用户的 token 会一直有效到过期。
func (s *TokenStore) RevokeByUsername(username string) {
	username = strings.TrimSpace(username)
	if username == "" {
		return
	}
	s.mu.Lock()
	for token, sess := range s.tokens {
		if sess.username == username {
			delete(s.tokens, token)
		}
	}
	s.mu.Unlock()
}

// Lookup returns the username associated with the provided token if the session is valid.
func (s *TokenStore) Lookup(token string) (string, bool) {
	token = strings.TrimSpace(token)
	if token == "" {
		return "", false
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	session, ok := s.tokens[token]
	if !ok {
		return "", false
	}

	now := time.Now()
	if now.After(session.expiry) {
		delete(s.tokens, token)
		return "", false
	}

	if now.Sub(session.lastSeen) > 30*time.Second {
		session.lastSeen = now
		s.tokens[token] = session
	}

	return session.username, true
}

func ContextWithUsername(ctx context.Context, username string) context.Context {
	return context.WithValue(ctx, userContextKey, username)
}

// UsernameFromContext retrieves the authenticated username from the request context.
func UsernameFromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	username, _ := ctx.Value(userContextKey).(string)
	return username
}

// UsernameOrDefault returns the username if present, otherwise returns the provided fallback value.
func UsernameOrDefault(ctx context.Context, fallback string) string {
	if name := UsernameFromContext(ctx); name != "" {
		return name
	}
	return fallback
}

func randomToken(length int) (string, error) {
	buf := make([]byte, length)
	if _, err := io.ReadFull(rand.Reader, buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

func RequireToken(store *TokenStore, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Try header first
		token := strings.TrimSpace(r.Header.Get(AuthHeader))
		// Fallback to query parameter (for SSE which doesn't support custom headers)
		if token == "" {
			token = strings.TrimSpace(r.URL.Query().Get("token"))
		}
		if username, ok := store.Lookup(token); ok {
			ctx := ContextWithUsername(r.Context(), username)
			next.ServeHTTP(w, r.WithContext(ctx))
			return
		}

		WriteUnauthorizedResponse(w)
	})
}

// UserRepository provides user information for authorization checks.
type UserRepository interface {
	GetUser(ctx context.Context, username string) (User, error)
}

// User represents basic user information needed for authorization.
type User struct {
	Username string
	Role     string
	IsActive bool
}

// RequireAdmin ensures the authenticated user has admin role.
func RequireAdmin(store *TokenStore, repo UserRepository, next http.Handler) http.Handler {
	return RequireToken(store, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		username := UsernameFromContext(r.Context())
		if username == "" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":"forbidden"}`))
			return
		}

		user, err := repo.GetUser(r.Context(), username)
		if err != nil || user.Role != "admin" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":"forbidden"}`))
			return
		}

		next.ServeHTTP(w, r)
	}))
}

func WriteUnauthorizedResponse(w http.ResponseWriter) {
	if w == nil {
		return
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusUnauthorized)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"code": http.StatusUnauthorized,
		"msg":  "无效凭据",
	})
}
