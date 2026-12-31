package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/storage"
)

func newTestRepoForSessions(t *testing.T) *storage.TrafficRepository {
	t.Helper()
	dbPath := filepath.Join(t.TempDir(), "test.db")
	repo, err := storage.NewTrafficRepository(dbPath)
	if err != nil {
		t.Fatalf("NewTrafficRepository: %v", err)
	}
	t.Cleanup(func() { _ = repo.Close() })
	return repo
}

func TestSessionConcurrencyLimitAndRevoke(t *testing.T) {
	repo := newTestRepoForSessions(t)
	ctx := context.Background()
	if err := repo.CreateUser(ctx, "alice", "alice@test.local", "Alice", "hash", storage.RoleUser, ""); err != nil {
		t.Fatalf("create user: %v", err)
	}
	if _, err := repo.SetUserSubscriptionPolicy(ctx, storage.UserSubscriptionPolicy{
		Username:    "alice",
		SubAuthMode: storage.SubAuthModeStrict,
		MaxDevices:  2, // max 2 concurrent web sessions
		MaxIPs24h:   2,
	}); err != nil {
		t.Fatalf("set policy: %v", err)
	}

	tokens := auth.NewTokenStore(24 * time.Hour)
	alice, err := repo.GetUser(ctx, "alice")
	if err != nil {
		t.Fatalf("get user: %v", err)
	}

	login := func(ua, ip string) string {
		req := httptest.NewRequest(http.MethodPost, "/api/login", nil)
		req.Header.Set("User-Agent", ua)
		req.RemoteAddr = "127.0.0.1:1234"
		req.Header.Set("X-Real-IP", ip)
		rec := httptest.NewRecorder()
		issueLoginSession(rec, req, tokens, repo, alice, false)
		if rec.Code != http.StatusOK {
			t.Fatalf("login failed: %d %s", rec.Code, rec.Body.String())
		}
		cookies := rec.Result().Cookies()
		if len(cookies) != 1 || !cookies[0].HttpOnly || strings.Contains(rec.Body.String(), cookies[0].Value) {
			t.Fatalf("令牌只能出现在 HttpOnly Cookie 里: %v %s", cookies, rec.Body.String())
		}
		return cookies[0].Value
	}

	t1 := login("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0", "1.1.1.1")
	time.Sleep(15 * time.Millisecond)
	t2 := login("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edg/131.0", "2.2.2.2")
	time.Sleep(15 * time.Millisecond)
	t3 := login("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Safari/604.1", "3.3.3.3")

	items, unread, err := repo.ListNotificationsForUser(ctx, "alice", 10)
	if err != nil || unread != 3 || len(items) != 3 || items[0].Title != "新设备登录，已自动下线较早会话" || items[1].Title != "账号新登录" || items[2].Category != "security" {
		t.Fatalf("每次成功登录应收到一条安全通知: %+v err=%v", items, err)
	}

	if tokens.Validate(t1) {
		t.Fatal("expected oldest session t1 to be evicted when exceeding max_sessions=2")
	}
	if !tokens.Validate(t2) || !tokens.Validate(t3) {
		t.Fatal("expected newest 2 sessions t2 and t3 to remain valid")
	}

	// Verify GET /api/user/sessions lists 2 sessions with current=true for t3
	listReq := httptest.NewRequest(http.MethodGet, "/api/user/sessions", nil)
	listReq.Header.Set(auth.AuthHeader, t3)
	listRec := httptest.NewRecorder()
	auth.RequireToken(tokens, NewUserSessionsHandler(tokens, repo)).ServeHTTP(listRec, listReq)
	if listRec.Code != http.StatusOK {
		t.Fatalf("list sessions status=%d body=%s", listRec.Code, listRec.Body.String())
	}
	var listResp struct {
		MaxSessions int                `json:"max_sessions"`
		Sessions    []auth.SessionInfo `json:"sessions"`
	}
	if err := json.Unmarshal(listRec.Body.Bytes(), &listResp); err != nil {
		t.Fatalf("decode list: %v", err)
	}
	if listResp.MaxSessions != 2 || len(listResp.Sessions) != 2 {
		t.Fatalf("expected max=2 len=2, got %+v", listResp)
	}
	if !listResp.Sessions[0].Current || listResp.Sessions[0].DeviceLabel != "iPhone · Safari" {
		t.Fatalf("expected current iPhone session first, got %+v", listResp.Sessions[0])
	}

	// Revoke all others from t3 -> t2 dies, t3 stays valid
	revReq := httptest.NewRequest(http.MethodPost, "/api/user/sessions/revoke", bytes.NewBufferString(`{"all_others":true}`))
	revReq.Header.Set(auth.AuthHeader, t3)
	revRec := httptest.NewRecorder()
	auth.RequireToken(tokens, NewUserSessionRevokeHandler(tokens, repo)).ServeHTTP(revRec, revReq)
	if revRec.Code != http.StatusOK {
		t.Fatalf("revoke others status=%d body=%s", revRec.Code, revRec.Body.String())
	}
	if tokens.Validate(t2) {
		t.Fatal("expected t2 to be revoked")
	}
	if !tokens.Validate(t3) {
		t.Fatal("expected current session t3 to stay valid")
	}
}

func TestNotificationsBroadcastAndPerUserRead(t *testing.T) {
	repo := newTestRepoForSessions(t)
	ctx := context.Background()
	_ = repo.CreateUser(ctx, "admin", "a@test.local", "Admin", "h", storage.RoleAdmin, "")
	_ = repo.CreateUser(ctx, "bob", "b@test.local", "Bob", "h", storage.RoleUser, "")
	_ = repo.CreateUser(ctx, "carol", "c@test.local", "Carol", "h", storage.RoleUser, "")

	tokens := auth.NewTokenStore(time.Hour)
	adminTok, _, _ := tokens.Issue("admin")
	bobTok, _, _ := tokens.Issue("bob")
	carolTok, _, _ := tokens.Issue("carol")
	userRepo := auth.NewRepositoryAdapter(repo)

	// 1. Admin broadcasts announcement to all
	bcReq := httptest.NewRequest(http.MethodPost, "/api/admin/notifications/broadcast", bytes.NewBufferString(`{"title":"系统维护公告","body":"今晚 23:00 升级节点","level":"info"}`))
	bcReq.Header.Set(auth.AuthHeader, adminTok)
	bcRec := httptest.NewRecorder()
	auth.RequireAdmin(tokens, userRepo, NewAdminNotificationBroadcastHandler(repo)).ServeHTTP(bcRec, bcReq)
	if bcRec.Code != http.StatusOK {
		t.Fatalf("broadcast status=%d body=%s", bcRec.Code, bcRec.Body.String())
	}

	// 2. Targeted notification only for bob
	EmitSystemNotification(repo, "bob", "security", "warn", "异常登录提醒", "检测到新 IP 登录", "/settings")

	listFor := func(tok string) (int, []storage.Notification) {
		req := httptest.NewRequest(http.MethodGet, "/api/notifications", nil)
		req.Header.Set(auth.AuthHeader, tok)
		rec := httptest.NewRecorder()
		auth.RequireToken(tokens, NewNotificationsListHandler(repo)).ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("list notifications status=%d body=%s", rec.Code, rec.Body.String())
		}
		var out struct {
			Unread int                    `json:"unread_count"`
			Items  []storage.Notification `json:"items"`
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		return out.Unread, out.Items
	}

	bobUnread, bobItems := listFor(bobTok)
	carolUnread, carolItems := listFor(carolTok)
	if bobUnread != 2 || len(bobItems) != 2 {
		t.Fatalf("expected bob unread=2 items=2, got unread=%d items=%d", bobUnread, len(bobItems))
	}
	if carolUnread != 1 || len(carolItems) != 1 {
		t.Fatalf("expected carol unread=1 items=1 (only broadcast), got unread=%d items=%d", carolUnread, len(carolItems))
	}

	// 3. Bob marks all read -> Carol's broadcast must still be unread!
	rdReq := httptest.NewRequest(http.MethodPost, "/api/notifications/read", bytes.NewBufferString(`{"all":true}`))
	rdReq.Header.Set(auth.AuthHeader, bobTok)
	rdRec := httptest.NewRecorder()
	auth.RequireToken(tokens, NewNotificationsReadHandler(repo)).ServeHTTP(rdRec, rdReq)
	if rdRec.Code != http.StatusOK {
		t.Fatalf("mark read status=%d", rdRec.Code)
	}
	bobUnread2, _ := listFor(bobTok)
	carolUnread2, _ := listFor(carolTok)
	if bobUnread2 != 0 || carolUnread2 != 1 {
		t.Fatalf("expected bob=0 carol=1 after bob marks read, got bob=%d carol=%d", bobUnread2, carolUnread2)
	}
}
