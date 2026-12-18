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

func TestMandatory2FAMiddlewareAdminOnly(t *testing.T) {
	t.Setenv(mandatory2FAEnvKey, "1")
	repo, tokens, adminTok, userTok := setupMandatory2FATest(t)

	okHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	wrapped := Mandatory2FAMiddleware(okHandler, tokens, repo)

	// 1. Unbound admin is blocked (428) on panel APIs.
	req := httptest.NewRequest(http.MethodGet, "/api/admin/users", nil)
	req.Header.Set(auth.AuthHeader, adminTok)
	rec := httptest.NewRecorder()
	wrapped.ServeHTTP(rec, req)
	if rec.Code != http.StatusPreconditionRequired {
		t.Fatalf("unbound admin: expected 428, got %d (%s)", rec.Code, rec.Body.String())
	}
	var body map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || body["code"] != "REQUIRE_2FA_SETUP" {
		t.Fatalf("unbound admin: expected REQUIRE_2FA_SETUP, got %s", rec.Body.String())
	}

	// 2. Unbound regular user is NOT forced into 2FA and can freely access panel APIs.
	for _, path := range []string{"/api/user/routing", "/api/subscriptions"} {
		ureq := httptest.NewRequest(http.MethodGet, path, nil)
		ureq.Header.Set(auth.AuthHeader, userTok)
		urec := httptest.NewRecorder()
		wrapped.ServeHTTP(urec, ureq)
		if urec.Code != http.StatusOK {
			t.Fatalf("regular user %s: expected 200, got %d", path, urec.Code)
		}
	}

	// 3. Onboarding endpoints remain allowed for unbound admin.
	for _, path := range []string{
		"/api/user/profile",
		"/api/user/2fa/setup",
		"/api/user/2fa/verify-setup",
		"/api/user/passkey/register/begin",
		"/api/clash/subscribe",
	} {
		ereq := httptest.NewRequest(http.MethodGet, path, nil)
		ereq.Header.Set(auth.AuthHeader, adminTok)
		erec := httptest.NewRecorder()
		wrapped.ServeHTTP(erec, ereq)
		if erec.Code != http.StatusOK {
			t.Fatalf("exempt path %s: expected 200, got %d", path, erec.Code)
		}
	}

	// 4. Once Passkey is registered for admin1, admin APIs immediately unlock.
	ctx := context.Background()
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

func TestMandatory2FAProfileAndDisableGuardAdminOnly(t *testing.T) {
	t.Setenv(mandatory2FAEnvKey, "1")
	repo, _, _, _ := setupMandatory2FATest(t)

	profileHandler := NewProfileHandler(repo)

	// Unbound admin profile shows mandatory_2fa=true, require_2fa_setup=true
	areq := httptest.NewRequest(http.MethodGet, "/api/user/profile", nil)
	areq = areq.WithContext(auth.ContextWithUsername(areq.Context(), "admin1"))
	arec := httptest.NewRecorder()
	profileHandler.ServeHTTP(arec, areq)
	var adminProf profileResponse
	_ = json.Unmarshal(arec.Body.Bytes(), &adminProf)
	if !adminProf.Mandatory2FA || !adminProf.Require2FASetup {
		t.Fatalf("expected admin mandatory_2fa=true & require_2fa_setup=true, got %+v", adminProf)
	}

	// Unbound regular user profile shows mandatory_2fa=false, require_2fa_setup=false
	ureq := httptest.NewRequest(http.MethodGet, "/api/user/profile", nil)
	ureq = ureq.WithContext(auth.ContextWithUsername(ureq.Context(), "user1"))
	urec := httptest.NewRecorder()
	profileHandler.ServeHTTP(urec, ureq)
	var userProf profileResponse
	_ = json.Unmarshal(urec.Body.Bytes(), &userProf)
	if userProf.Mandatory2FA || userProf.Require2FASetup {
		t.Fatalf("expected regular user mandatory_2fa=false & require_2fa_setup=false, got %+v", userProf)
	}

	// Admin with TOTP bound cannot disable their last 2FA factor
	ctx := context.Background()
	_ = repo.SetUserTOTPSecret(ctx, "admin1", "JBSWY3DPEHPK3PXP")
	_ = repo.EnableUserTOTP(ctx, "admin1", "[]")

	disableHandler := NewTwoFactorDisableHandler(nil, repo)
	dreq := httptest.NewRequest(http.MethodPost, "/api/user/2fa/disable", nil)
	dreq = dreq.WithContext(auth.ContextWithUsername(dreq.Context(), "admin1"))
	drec := httptest.NewRecorder()
	disableHandler.ServeHTTP(drec, dreq)
	if drec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 blocking admin disabling last 2FA factor, got %d (%s)", drec.Code, drec.Body.String())
	}
}
