package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/crypto/bcrypt"

	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/storage"
)

func setupMandatory2FATest(t *testing.T) (*storage.TrafficRepository, *auth.TokenStore, string, string) {
	t.Helper()
	dbPath := filepath.Join(t.TempDir(), "test.db")
	repo, err := storage.NewTrafficRepository(dbPath)
	if err != nil {
		t.Fatalf("open test db: %v", err)
	}
	t.Cleanup(func() { _ = repo.Close() })

	hash, err := bcrypt.GenerateFromPassword([]byte("SecretPass123!"), bcrypt.MinCost)
	if err != nil {
		t.Fatalf("hash password: %v", err)
	}
	ctx := context.Background()
	if err := repo.CreateUser(ctx, "admin1", "", "Admin", string(hash), storage.RoleAdmin, ""); err != nil {
		t.Fatalf("create admin: %v", err)
	}
	if err := repo.CreateUser(ctx, "user1", "", "User", string(hash), storage.RoleUser, ""); err != nil {
		t.Fatalf("create user: %v", err)
	}

	tokens := auth.NewTokenStore(time.Hour)
	adminTok, _, err := tokens.Issue("admin1")
	if err != nil {
		t.Fatalf("issue admin token: %v", err)
	}
	userTok, _, err := tokens.Issue("user1")
	if err != nil {
		t.Fatalf("issue user token: %v", err)
	}
	return repo, tokens, adminTok, userTok
}

func TestMandatory2FAMiddleware(t *testing.T) {
	t.Setenv(mandatory2FAEnvKey, "1")
	repo, tokens, adminTok, userTok := setupMandatory2FATest(t)

	okHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	wrapped := Mandatory2FAMiddleware(okHandler, tokens, repo)

	// 1. Both unbound admin and unbound regular user are blocked (428) on panel APIs.
	for _, tc := range []struct {
		name  string
		path  string
		token string
	}{
		{"admin_users", "/api/admin/users", adminTok},
		{"user_routing", "/api/user/routing", userTok},
		{"subscriptions", "/api/subscriptions", userTok},
	} {
		req := httptest.NewRequest(http.MethodGet, tc.path, nil)
		req.Header.Set(auth.AuthHeader, tc.token)
		rec := httptest.NewRecorder()
		wrapped.ServeHTTP(rec, req)
		if rec.Code != http.StatusPreconditionRequired {
			t.Fatalf("%s: expected 428, got %d (%s)", tc.name, rec.Code, rec.Body.String())
		}
		var body map[string]string
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || body["code"] != "REQUIRE_2FA_SETUP" {
			t.Fatalf("%s: expected REQUIRE_2FA_SETUP, got %s", tc.name, rec.Body.String())
		}
	}

	// 2. Onboarding endpoints and subscription pull URLs remain allowed.
	for _, path := range []string{
		"/api/user/profile",
		"/api/user/2fa/setup",
		"/api/user/2fa/verify-setup",
		"/api/user/passkey/register/begin",
		"/api/clash/subscribe",
		"/api/login",
		"/short123",
	} {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Header.Set(auth.AuthHeader, userTok)
		rec := httptest.NewRecorder()
		wrapped.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("exempt path %s: expected 200, got %d", path, rec.Code)
		}
	}

	// 3. Once TOTP is enabled for user1, panel APIs immediately unlock.
	ctx := context.Background()
	if err := repo.SetUserTOTPSecret(ctx, "user1", "JBSWY3DPEHPK3PXP"); err != nil {
		t.Fatalf("set secret: %v", err)
	}
	if err := repo.EnableUserTOTP(ctx, "user1", "[]"); err != nil {
		t.Fatalf("enable totp: %v", err)
	}
	req := httptest.NewRequest(http.MethodGet, "/api/subscriptions", nil)
	req.Header.Set(auth.AuthHeader, userTok)
	rec := httptest.NewRecorder()
	wrapped.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("after TOTP bound: expected 200, got %d", rec.Code)
	}

	// 4. Once Passkey is registered for admin1, admin APIs immediately unlock.
	if err := repo.CreateWebAuthnCredential(ctx, storage.WebAuthnCredential{
		Username:     "admin1",
		CredentialID: "cred-1",
		Credential:   "{}",
		Name:         "MacBook",
	}); err != nil {
		t.Fatalf("create passkey: %v", err)
	}
	req = httptest.NewRequest(http.MethodGet, "/api/admin/users", nil)
	req.Header.Set(auth.AuthHeader, adminTok)
	rec = httptest.NewRecorder()
	wrapped.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("after Passkey bound: expected 200, got %d", rec.Code)
	}
}

func TestMandatory2FAProfileAndDisableGuard(t *testing.T) {
	t.Setenv(mandatory2FAEnvKey, "1")
	repo, _, _, _ := setupMandatory2FATest(t)

	// Unbound profile shows require_2fa_setup = true
	profileHandler := NewProfileHandler(repo)
	req := httptest.NewRequest(http.MethodGet, "/api/user/profile", nil)
	req = req.WithContext(auth.ContextWithUsername(req.Context(), "user1"))
	rec := httptest.NewRecorder()
	profileHandler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("profile expected 200, got %d", rec.Code)
	}
	var prof profileResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &prof); err != nil {
		t.Fatalf("decode profile: %v", err)
	}
	if !prof.Mandatory2FA || !prof.Require2FASetup {
		t.Fatalf("expected mandatory_2fa=true and require_2fa_setup=true, got %+v", prof)
	}

	// Bind TOTP -> disable must be rejected while passkeyCount == 0
	ctx := context.Background()
	_ = repo.SetUserTOTPSecret(ctx, "user1", "JBSWY3DPEHPK3PXP")
	_ = repo.EnableUserTOTP(ctx, "user1", "[]")

	disableHandler := NewTwoFactorDisableHandler(nil, repo)
	dreq := httptest.NewRequest(http.MethodPost, "/api/user/2fa/disable", nil)
	dreq = dreq.WithContext(auth.ContextWithUsername(dreq.Context(), "user1"))
	drec := httptest.NewRecorder()
	disableHandler.ServeHTTP(drec, dreq)
	if drec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 blocking disabling last 2FA factor, got %d (%s)", drec.Code, drec.Body.String())
	}
}
