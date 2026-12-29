package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/crypto/bcrypt"

	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/storage"
)

func TestExternalSubMaskingAndVaultReveal(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "vault.db")
	repo, err := storage.NewTrafficRepository(dbPath)
	if err != nil {
		t.Fatalf("new repo: %v", err)
	}
	defer repo.Close()

	ctx := context.Background()
	loginHash, err := bcrypt.GenerateFromPassword([]byte("AdminLogin#123"), bcrypt.MinCost)
	if err != nil {
		t.Fatalf("hash: %v", err)
	}
	if err := repo.CreateUser(ctx, "admin", "admin@example.com", "Admin", string(loginHash), storage.RoleAdmin, ""); err != nil {
		t.Fatalf("create user: %v", err)
	}

	rawURL := "https://airport.example.com/api/v1/client/subscribe?token=super-secret-token-999"
	subID, err := repo.CreateExternalSubscription(ctx, storage.ExternalSubscription{
		Username: "admin",
		Name:     "TestAirport",
		URL:      rawURL,
	})
	if err != nil {
		t.Fatalf("create external sub: %v", err)
	}

	// 1. GET list must mask URL and never return the secret token.
	listHandler := NewExternalSubscriptionsHandler(repo, t.TempDir())
	req := httptest.NewRequest(http.MethodGet, "/api/user/external-subscriptions", nil)
	req = req.WithContext(auth.ContextWithUsername(req.Context(), "admin"))
	rec := httptest.NewRecorder()
	listHandler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("list status=%d body=%s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "super-secret-token-999") {
		t.Fatalf("GET list leaked plaintext token: %s", rec.Body.String())
	}
	var listResp []externalSubscriptionResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &listResp); err != nil || len(listResp) != 1 {
		t.Fatalf("unmarshal list: err=%v len=%d", err, len(listResp))
	}
	if !listResp[0].URLMasked || !strings.HasPrefix(listResp[0].URL, "https://airport.example.com/") {
		t.Fatalf("unexpected masked url: %+v", listResp[0])
	}

	// 2. PUT with empty/masked URL must preserve original URL in DB.
	putReq := httptest.NewRequest(
		http.MethodPut,
		"/api/user/external-subscriptions?id=1",
		strings.NewReader(`{"name":"TestAirport","url":"","traffic_mode":"both"}`),
	)
	putReq = putReq.WithContext(auth.ContextWithUsername(putReq.Context(), "admin"))
	putRec := httptest.NewRecorder()
	listHandler.ServeHTTP(putRec, putReq)
	if putRec.Code != http.StatusOK {
		t.Fatalf("put status=%d body=%s", putRec.Code, putRec.Body.String())
	}
	stored, err := repo.GetExternalSubscription(ctx, subID, "admin")
	if err != nil || stored.URL != rawURL {
		t.Fatalf("PUT overwrote URL: got=%q want=%q err=%v", stored.URL, rawURL, err)
	}

	// 3. Reveal before setting vault password returns 409 VAULT_NOT_CONFIGURED.
	attempts := NewVaultAttemptTracker()
	revealHandler := NewExternalSubRevealHandler(repo, attempts)
	revReq := httptest.NewRequest(http.MethodPost, "/api/admin/external-subscriptions/reveal", strings.NewReader(`{"id":1,"vault_password":"abc"}`))
	revReq = revReq.WithContext(auth.ContextWithUsername(revReq.Context(), "admin"))
	revRec := httptest.NewRecorder()
	revealHandler.ServeHTTP(revRec, revReq)
	if revRec.Code != http.StatusConflict {
		t.Fatalf("expected 409 before vault setup, got %d %s", revRec.Code, revRec.Body.String())
	}

	// 4. Set vault password with valid admin login password.
	pwdHandler := NewExternalSubVaultPasswordHandler(repo, attempts)
	setReq := httptest.NewRequest(
		http.MethodPost,
		"/api/admin/external-subscriptions/vault-password",
		strings.NewReader(`{"login_password":"AdminLogin#123","new_vault_password":"VaultSecret#888"}`),
	)
	setReq = setReq.WithContext(auth.ContextWithUsername(setReq.Context(), "admin"))
	setRec := httptest.NewRecorder()
	pwdHandler.ServeHTTP(setRec, setReq)
	if setRec.Code != http.StatusOK {
		t.Fatalf("set vault password failed: %d %s", setRec.Code, setRec.Body.String())
	}

	// 5. Wrong vault password returns 403.
	badReq := httptest.NewRequest(http.MethodPost, "/api/admin/external-subscriptions/reveal", strings.NewReader(`{"id":1,"vault_password":"wrong-password"}`))
	badReq = badReq.WithContext(auth.ContextWithUsername(badReq.Context(), "admin"))
	badRec := httptest.NewRecorder()
	revealHandler.ServeHTTP(badRec, badReq)
	if badRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for wrong vault password, got %d %s", badRec.Code, badRec.Body.String())
	}

	// 6. Correct vault password returns full plaintext URL with Cache-Control: no-store.
	okReq := httptest.NewRequest(http.MethodPost, "/api/admin/external-subscriptions/reveal", strings.NewReader(`{"id":1,"vault_password":"VaultSecret#888"}`))
	okReq = okReq.WithContext(auth.ContextWithUsername(okReq.Context(), "admin"))
	okRec := httptest.NewRecorder()
	revealHandler.ServeHTTP(okRec, okReq)
	if okRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on reveal, got %d %s", okRec.Code, okRec.Body.String())
	}
	if okRec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("missing Cache-Control: no-store")
	}
	var revResp struct {
		ID  int64  `json:"id"`
		URL string `json:"url"`
	}
	if err := json.Unmarshal(okRec.Body.Bytes(), &revResp); err != nil || revResp.URL != rawURL {
		t.Fatalf("reveal mismatch: err=%v resp=%+v", err, revResp)
	}
}
