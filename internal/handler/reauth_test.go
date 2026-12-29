package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/pquerna/otp/totp"
	"golang.org/x/crypto/bcrypt"

	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/storage"
)

type reauthFixture struct {
	t      *testing.T
	repo   *storage.TrafficRepository
	tokens *auth.TokenStore
	mux    *http.ServeMux
	hits   int
}

func newReauthFixture(t *testing.T) *reauthFixture {
	t.Helper()
	repo, err := storage.NewTrafficRepository(filepath.Join(t.TempDir(), "t.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { repo.Close() })
	hash, _ := bcrypt.GenerateFromPassword([]byte("correct-password"), bcrypt.MinCost)
	if err := repo.CreateUser(context.Background(), "boss", "", "", string(hash), storage.RoleAdmin, ""); err != nil {
		t.Fatal(err)
	}
	manager, err := auth.NewManager(repo)
	if err != nil {
		t.Fatal(err)
	}
	f := &reauthFixture{t: t, repo: repo, tokens: auth.NewTokenStore(time.Hour), mux: http.NewServeMux()}
	reauth := NewReauth(manager)
	action := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { f.hits++ })
	f.mux.Handle("/reauth", auth.RequireToken(f.tokens, reauth))
	f.mux.Handle("/danger", auth.RequireToken(f.tokens, reauth.Require(action)))
	f.mux.Handle("/settings", auth.RequireToken(f.tokens, reauth.Require(action, http.MethodPut)))
	f.mux.Handle("/password", auth.RequireToken(f.tokens, reauth.LimitProof(NewPasswordHandler(manager))))
	f.mux.Handle("/logout", NewLogoutHandler(f.tokens, repo))
	return f
}

func (f *reauthFixture) session() string {
	token, _, err := f.tokens.Issue("boss")
	if err != nil {
		f.t.Fatal(err)
	}
	return token
}

func (f *reauthFixture) do(method, path, session, ticket, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	r.Header.Set("Cookie", "mmw_session="+session)
	r.Header.Set("Sec-Fetch-Site", "same-origin")
	r.Header.Set(ReauthHeader, ticket)
	w := httptest.NewRecorder()
	f.mux.ServeHTTP(w, r)
	return w
}

func (f *reauthFixture) ticket(session, proof string) string {
	f.t.Helper()
	body, _ := json.Marshal(map[string]string{"proof": proof})
	w := f.do(http.MethodPost, "/reauth", session, "", string(body))
	if w.Code != http.StatusOK {
		f.t.Fatalf("reauth: %d %s", w.Code, w.Body)
	}
	var out struct{ Ticket string }
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil || out.Ticket == "" {
		f.t.Fatalf("ticket: %v %s", err, w.Body)
	}
	return out.Ticket
}

func TestReauthTicketIsSingleUseAndBoundToSession(t *testing.T) {
	f := newReauthFixture(t)
	mine, other := f.session(), f.session()

	w := f.do(http.MethodPost, "/danger", mine, "", "")
	if w.Code != http.StatusForbidden || w.Header().Get(reauthRequiredHeader) != "1" {
		t.Fatalf("no ticket: %d %v", w.Code, w.Header())
	}
	ticket := f.ticket(mine, "correct-password")
	if w := f.do(http.MethodPost, "/danger", other, ticket, ""); w.Code != http.StatusForbidden {
		t.Fatalf("别的会话用了凭证: %d", w.Code)
	}
	if w := f.do(http.MethodPost, "/danger", mine, ticket, ""); w.Code != http.StatusOK || f.hits != 1 {
		t.Fatalf("valid ticket: %d, hits %d", w.Code, f.hits)
	}
	if w := f.do(http.MethodPost, "/danger", mine, ticket, ""); w.Code != http.StatusForbidden {
		t.Fatalf("凭证被重复使用: %d", w.Code)
	}
	// 只限定部分方法时，读取不受影响
	if w := f.do(http.MethodGet, "/settings", mine, "", ""); w.Code != http.StatusOK {
		t.Fatalf("read: %d", w.Code)
	}
	if w := f.do(http.MethodPut, "/settings", mine, "", ""); w.Code != http.StatusForbidden {
		t.Fatalf("write: %d", w.Code)
	}
}

func TestReauthTicketExpires(t *testing.T) {
	a := NewReauth(nil)
	now := time.Now()
	id := a.issue("s", now)
	if a.consume(id, "s", now.Add(reauthTicketTTL+time.Second)) {
		t.Fatal("过期凭证仍可用")
	}
}

func TestReauthAcceptsTOTPOnlyWhenEnabled(t *testing.T) {
	f := newReauthFixture(t)
	ctx := context.Background()
	key, err := auth.GenerateTOTPKey("boss", "x")
	if err != nil {
		t.Fatal(err)
	}
	if err := f.repo.SetUserTOTPSecret(ctx, "boss", key.Secret()); err != nil {
		t.Fatal(err)
	}
	code, _ := totp.GenerateCode(key.Secret(), time.Now())
	s := f.session()
	if w := f.do(http.MethodPost, "/reauth", s, "", `{"proof":"`+code+`"}`); w.Code != http.StatusForbidden {
		t.Fatalf("未启用的验证器被接受: %d", w.Code)
	}
	if err := f.repo.EnableUserTOTP(ctx, "boss", "[]"); err != nil {
		t.Fatal(err)
	}
	f.ticket(s, code)
}

// 所有能核对密码的接口共用一个次数限制。
func TestProofAttemptsAreShared(t *testing.T) {
	f := newReauthFixture(t)
	s := f.session()
	for i := range vaultMaxFailedAttempts {
		w := f.do(http.MethodPost, "/reauth", s, "", `{"proof":"wrong"}`)
		if i%2 == 1 {
			w = f.do(http.MethodPost, "/password", s, "", `{"current_password":"wrong","new_password":"whatever-1"}`)
		}
		if w.Code == http.StatusOK || w.Code == http.StatusUnauthorized {
			t.Fatalf("attempt %d: %d", i, w.Code)
		}
	}
	if w := f.do(http.MethodPost, "/reauth", s, "", `{"proof":"correct-password"}`); w.Code != http.StatusTooManyRequests {
		t.Fatalf("reauth: %d", w.Code)
	}
	if w := f.do(http.MethodPost, "/password", s, "", `{"current_password":"correct-password","new_password":"whatever-1"}`); w.Code != http.StatusTooManyRequests {
		t.Fatalf("password: %d", w.Code)
	}
}

func TestLogoutRevokesSession(t *testing.T) {
	f := newReauthFixture(t)
	s := f.session()
	r := httptest.NewRequest(http.MethodPost, "/logout", nil)
	r.Header.Set("Cookie", "mmw_session="+s)
	r.Header.Set("Sec-Fetch-Site", "cross-site")
	w := httptest.NewRecorder()
	f.mux.ServeHTTP(w, r)
	if w.Code != http.StatusForbidden || !f.tokens.Validate(s) {
		t.Fatalf("外部网页能让用户退出: %d", w.Code)
	}
	w = f.do(http.MethodPost, "/logout", s, "", "")
	if w.Code != http.StatusOK || f.tokens.Validate(s) || len(w.Result().Cookies()) != 2 {
		t.Fatalf("logout: %d %v", w.Code, w.Result().Cookies())
	}
	// 会话已失效也要能清掉 Cookie
	if w = f.do(http.MethodPost, "/logout", s, "", ""); w.Code != http.StatusOK {
		t.Fatalf("again: %d", w.Code)
	}
}
