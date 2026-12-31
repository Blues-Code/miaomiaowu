package handler

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pquerna/otp/totp"
	"golang.org/x/crypto/bcrypt"
	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/captcha"
)

const desktopTestOrigin = "https://console.example:8443"
const desktopTestEndpoint = desktopTestOrigin + "/api/login/desktop"

type desktopTest struct {
	t                *testing.T
	h                *desktopLogin
	key              ed25519.PrivateKey
	entry            desktopRegistryEntry
	reg, id          string
	browser, session *http.Cookie
}

func newDesktopTest(t *testing.T) *desktopTest {
	t.Helper()
	repo, tokens, _, _, fid := setupSubSecurityFixture(t)
	hash, err := bcrypt.GenerateFromPassword([]byte("test-only"), bcrypt.MinCost)
	if err != nil {
		t.Fatal(err)
	}
	if err = repo.UpdateUserPassword(t.Context(), "alice", string(hash)); err != nil {
		t.Fatal(err)
	}
	manager, err := auth.NewManager(repo)
	if err != nil {
		t.Fatal(err)
	}
	previous := GetLoginRateLimiter()
	t.Cleanup(func() { globalLoginRateLimiter = previous })
	h := NewDesktopLoginHandler(manager, tokens, repo, NewLoginRateLimiter(), auth.NewTwoFactorPendingStore(5*time.Minute), captcha.New(repo)).(*desktopLogin)
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	d := &desktopTest{t: t, h: h, key: key, reg: filepath.Join(t.TempDir(), "devices.json"), id: rand.Text(),
		entry: desktopRegistryEntry{Owner: "alice", Public: base64.StdEncoding.EncodeToString(pub), FID: strconv.FormatInt(fid, 10)}}
	t.Setenv("SMARTREALM_DEVICES_FILE", d.reg)
	d.publish()
	return d
}

func (d *desktopTest) publish() {
	b, _ := json.Marshal(map[string]desktopRegistryEntry{"work-mac": d.entry})
	if err := os.WriteFile(d.reg, b, 0600); err != nil {
		d.t.Fatal(err)
	}
}

func (d *desktopTest) call(in desktopRequest, browser bool) *httptest.ResponseRecorder {
	data, _ := json.Marshal(in)
	req := httptest.NewRequest("POST", desktopTestEndpoint, bytes.NewReader(data))
	req.Header.Set("Content-Type", "application/json")
	if browser {
		req.Header.Set("Origin", desktopTestOrigin)
		req.Header.Set("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome/140.0")
		if d.browser != nil {
			req.AddCookie(d.browser)
		}
		if d.session != nil {
			req.AddCookie(d.session)
		}
	}
	w := httptest.NewRecorder()
	d.h.ServeHTTP(w, req)
	return w
}

func (d *desktopTest) signed(action, challenge string) desktopRequest {
	req := desktopRequest{Action: action, Device: "work-mac", ID: d.id, Time: d.h.now().Unix(), Challenge: challenge}
	if action == "start" {
		req.Path = "/checkup"
	}
	msg := fmt.Sprintf("sr-console-v1\n%s\n%s\n%s\n%s\n%d\n%s\n%s", desktopTestOrigin, req.Device, action, d.id, req.Time, req.Path, challenge)
	req.Signature = base64.StdEncoding.EncodeToString(ed25519.Sign(d.key, []byte(msg)))
	return req
}

func (d *desktopTest) agent(action, challenge string) *httptest.ResponseRecorder {
	return d.call(d.signed(action, challenge), false)
}

func (d *desktopTest) web(action string) *httptest.ResponseRecorder {
	return d.call(desktopRequest{ID: d.id, Action: action}, true)
}

func (d *desktopTest) state(w *httptest.ResponseRecorder, state string) map[string]any {
	d.t.Helper()
	var out map[string]any
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &out) != nil || out["state"] != state {
		d.t.Fatalf("expected %s, got HTTP %d: %s", state, w.Code, w.Body)
	}
	return out
}

func (d *desktopTest) launch(origin, ticket string) *httptest.ResponseRecorder {
	form := url.Values{"id": {d.id}, "ticket": {ticket}}
	req := httptest.NewRequest("POST", desktopTestEndpoint, strings.NewReader(form.Encode()))
	req.Header.Set("Origin", origin)
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Sec-Fetch-Mode", "navigate")
	w := httptest.NewRecorder()
	d.h.ServeHTTP(w, req)
	return w
}

func (d *desktopTest) open() {
	d.t.Helper()
	ticket := d.state(d.agent("start", ""), "opening")["ticket"].(string)
	if d.launch("https://malicious.example", ticket).Code != 403 {
		d.t.Fatal("accepted a remote launch")
	}
	res := d.launch("http://127.0.0.1:13227", ticket)
	if res.Code != 303 || res.Header().Get("Location") != "/login?desktop="+d.id {
		d.t.Fatalf("launch %d", res.Code)
	}
	d.browser = res.Result().Cookies()[0]
	if !d.browser.HttpOnly || !d.browser.Secure || d.browser.SameSite != http.SameSiteStrictMode || d.browser.Value == ticket {
		d.t.Fatal("invalid exchange cookie")
	}
	if d.launch("http://127.0.0.1:13227", ticket).Code != 403 {
		d.t.Fatal("ticket replay")
	}
}

func (d *desktopTest) request() desktopRequest {
	d.t.Helper()
	b := d.state(d.web("status"), "pending")
	a := d.state(d.agent("watch", ""), "pending")
	if a["number"] != b["number"] || a["browser"] != "macOS · Chrome" || b["challenge"] != nil || b["ticket"] != nil {
		d.t.Fatal("wrong browser, matching number or exposed challenge")
	}
	return d.signed("approve", a["challenge"].(string))
}

func (d *desktopTest) confirm() {
	d.t.Helper()
	in := d.request()
	in.Password = "test-only"
	d.state(d.call(in, false), "approved")
}

func TestDesktopLoginPersonalEnrollmentAndSingleUse(t *testing.T) {
	d := newDesktopTest(t)
	// Full account login records the new device's public key, but its session is not reused.
	req := httptest.NewRequest("POST", desktopTestOrigin+"/api/login", strings.NewReader(`{"username":"alice","password":"test-only"}`))
	req.Header.Set("X-SR-Login-Public", d.entry.Public)
	w := httptest.NewRecorder()
	NewLoginHandler(d.h.manager, d.h.tokens, d.h.repo, d.h.limiter, d.h.factors).ServeHTTP(w, req)
	if w.Code != 200 {
		t.Fatal(w.Code, w.Body)
	}
	d.h.tokens.Revoke(w.Result().Cookies()[0].Value)
	d.open()
	if d.agent("approve", "").Code != 409 {
		t.Fatal("approved before browser arrived")
	}
	approve := d.request()
	if d.state(d.agent("watch", ""), "pending")["needsPassword"] != false {
		t.Fatal("asked for password after personal enrollment")
	}
	if d.agent("approve", "wrong").Code != 409 {
		t.Fatal("wrong challenge")
	}
	d.state(d.call(approve, false), "approved")
	if d.call(approve, false).Code != 409 {
		t.Fatal("duplicate approval")
	}
	right := d.browser
	d.browser = nil
	if d.web("status").Code != 403 {
		t.Fatal("a URL alone claimed the login")
	}
	d.browser = right
	var wg sync.WaitGroup
	results := make(chan *httptest.ResponseRecorder, 8)
	for range cap(results) {
		wg.Go(func() { results <- d.web("status") })
	}
	wg.Wait()
	close(results)
	count := 0
	for res := range results {
		for _, co := range res.Result().Cookies() {
			if co.Name == "__Host-mmw_session" {
				count++
				name, ok := d.h.tokens.Lookup(co.Value)
				if !ok || name != "alice" || !co.Secure || !co.HttpOnly || strings.Contains(res.Body.String(), co.Value) || !strings.Contains(res.Body.String(), `"path":"/checkup"`) {
					t.Fatal("wrong issued session")
				}
			}
		}
	}
	if count != 1 {
		t.Fatalf("issued %d sessions", count)
	}
}

func TestDesktopLoginBrowserAccountSelection(t *testing.T) {
	for _, name := range []string{"alice", "bob"} {
		t.Run(name, func(t *testing.T) {
			d := newDesktopTest(t)
			token, _, _ := d.h.tokens.Issue(name)
			d.session = &http.Cookie{Name: "__Host-mmw_session", Value: token}
			d.open()
			if name == "alice" {
				w := d.web("status")
				if d.state(w, "signedIn")["path"] != "/checkup" || len(w.Result().Cookies()) != 0 {
					t.Fatal("should reuse same session")
				}
				d.state(d.agent("watch", ""), "done")
				return
			}
			v := d.state(d.web("status"), "switch")
			if v["current"] != "bob" || v["username"] != "alice" {
				t.Fatal("incorrect accounts")
			}
			d.state(d.agent("watch", ""), "switch")
			d.state(d.web("cancel"), "denied")
			if _, ok := d.h.tokens.Lookup(token); !ok {
				t.Fatal("cancel logged the browser out")
			}
			d.id = rand.Text()
			d.open()
			d.state(d.web("status"), "switch")
			d.state(d.web("switch"), "pending")
			d.confirm()
			d.session = nil
			if d.web("status").Code != 409 {
				t.Fatal("browser changed during switch")
			}
		})
	}
}

func (d *desktopTest) enableTOTP() string {
	t := d.t
	t.Helper()
	key, err := auth.GenerateTOTPKey("alice", "test")
	if err != nil {
		t.Fatal(err)
	}
	if err := d.h.repo.SetUserTOTPSecret(t.Context(), "alice", key.Secret()); err != nil {
		t.Fatal(err)
	}
	if err := d.h.repo.EnableUserTOTP(t.Context(), "alice", "[]"); err != nil {
		t.Fatal(err)
	}
	return key.Secret()
}

func TestDesktopLoginOnlyVerifiedNativeLoginRemembersKey(t *testing.T) {
	d := newDesktopTest(t)
	login := NewLoginHandler(d.h.manager, d.h.tokens, d.h.repo, d.h.limiter, d.h.factors)
	post := func(handler http.Handler, path, body, origin string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", desktopTestOrigin+path, strings.NewReader(body))
		req.Header.Set("X-SR-Login-Public", d.entry.Public)
		req.Header.Set("Origin", origin)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		return w
	}
	wantKey := func(want bool) {
		t.Helper()
		if got, err := d.h.repo.DesktopLoginKeyKnown(t.Context(), "alice", d.entry.Public); err != nil || got != want {
			t.Fatalf("remembered = %v, want %v; err = %v", got, want, err)
		}
	}
	const body = `{"username":"alice","password":"test-only"}`
	if post(login, "/api/login", `{"username":"alice","password":"wrong"}`, "").Code != 401 {
		t.Fatal("bad password accepted")
	}
	wantKey(false)
	if post(login, "/api/login", body, desktopTestOrigin).Code != 200 {
		t.Fatal("ordinary browser login failed")
	}
	wantKey(false)
	secret := d.enableTOTP()
	first := post(login, "/api/login", body, "")
	var pending struct {
		Token string `json:"two_factor_token"`
	}
	if json.Unmarshal(first.Body.Bytes(), &pending) != nil || pending.Token == "" {
		t.Fatal("no second factor challenge")
	}
	wantKey(false)
	second := NewTwoFactorLoginHandler(d.h.tokens, d.h.repo, d.h.factors)
	verify := func(code string) int {
		b, _ := json.Marshal(map[string]string{"two_factor_token": pending.Token, "code": code})
		return post(second, "/api/login/2fa", string(b), "").Code
	}
	if verify("bad") != 401 {
		t.Fatal("invalid TOTP accepted")
	}
	wantKey(false)
	code, err := totp.GenerateCode(secret, time.Now())
	if err != nil || verify(code) != 200 {
		t.Fatal("verified login failed")
	}
	wantKey(true)
}

func TestDesktopLoginDeviceCodeRequiresOwnerAndSecondFactor(t *testing.T) {
	d := newDesktopTest(t)
	secret := d.enableTOTP()
	d.open()
	in := d.request()
	p := d.state(d.agent("watch", ""), "pending")
	if p["needsPassword"] != true || p["needsCode"] != true {
		t.Fatal("paired device treated as a personal login")
	}
	if d.call(in, false).Code != 401 {
		t.Fatal("missing password accepted")
	}
	in.Password = "test-only"
	if d.call(in, false).Code != 401 {
		t.Fatal("2FA bypassed")
	}
	code, err := totp.GenerateCode(secret, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	in.Code = code
	d.state(d.call(in, false), "approved")
	if w := d.web("status"); w.Code != 200 || !strings.Contains(w.Body.String(), "signedIn") {
		t.Fatal("no session")
	}
	d.id = rand.Text()
	d.open()
	d.request()
	p = d.state(d.agent("watch", ""), "pending")
	if p["needsPassword"] != false || p["needsCode"] != true {
		t.Fatal("password should not repeat; TOTP must remain")
	}
}

func TestDesktopLoginFailClosed(t *testing.T) {
	for _, op := range []string{"denied", "expired", "revoked", "reset", "unassigned", "rekeyed", "disabled", "owner"} {
		t.Run(op, func(t *testing.T) {
			d := newDesktopTest(t)
			d.open()
			if op == "denied" {
				in := d.request()
				d.state(d.agent("deny", ""), "denied")
				if d.call(in, false).Code != 409 {
					t.Fatal("cancelled flow was approved")
				}
				d.state(d.web("status"), "denied")
				return
			}
			d.confirm()
			var err error
			switch op {
			case "expired":
				d.h.now = func() time.Time { return time.Now().Add(3 * time.Minute) }
				d.state(d.web("status"), "expired")
				return
			case "revoked":
				err = os.Remove(d.reg)
			case "reset":
				err = d.h.repo.UpdateUserPassword(t.Context(), "alice", "replaced")
			case "unassigned":
				err = d.h.repo.SetUserSubscriptions(t.Context(), "alice", nil)
			case "rekeyed":
				d.entry.Public = "different"
				d.publish()
			case "owner":
				d.entry.Owner = ""
				d.publish()
			case "disabled":
				err = d.h.repo.UpdateUserStatus(t.Context(), "alice", false)
			}
			if err != nil {
				t.Fatal(err)
			}
			res := d.web("status")
			if res.Code != 403 || len(res.Result().Cookies()) > 0 {
				t.Fatalf("HTTP %d after %s", res.Code, op)
			}
		})
	}
}

func TestDesktopLoginOriginSignatureAndCaptcha(t *testing.T) {
	d := newDesktopTest(t)
	in := d.signed("start", "")
	in.Path = "/mesh"
	if d.call(in, false).Code != 403 {
		t.Fatal("tampered target")
	}
	d.entry.Owner = ""
	d.publish()
	if d.agent("start", "").Code != 403 {
		t.Fatal("guessed owner from shared subscription")
	}
	d.entry.Owner = "alice"
	d.publish()
	for _, key := range []string{"turnstile_site_key", "turnstile_secret_key"} {
		if err := d.h.repo.SetSystemSetting(t.Context(), key, "fixture"); err != nil {
			t.Fatal(err)
		}
	}
	d.open()
	if d.agent("start", "").Code == 200 {
		t.Fatal("start replayed")
	}
	d.state(d.web("status"), "captcha")
	d.state(d.agent("watch", ""), "verify")
	if d.agent("approve", "").Code != 409 {
		t.Fatal("bypassed captcha")
	}
	req := httptest.NewRequest("POST", desktopTestEndpoint, strings.NewReader(`{"id":"`+d.id+`","action":"status"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", "https://other.example")
	req.AddCookie(d.browser)
	res := httptest.NewRecorder()
	d.h.ServeHTTP(res, req)
	if res.Code != 403 {
		t.Fatal("cross-origin claim")
	}
}

func TestDesktopLoginSwitchOnlyReplacesCurrentSession(t *testing.T) {
	d := newDesktopTest(t)
	old, _, _ := d.h.tokens.Issue("bob")
	other, _, _ := d.h.tokens.Issue("bob")
	d.session = &http.Cookie{Name: "__Host-mmw_session", Value: old}
	d.open()
	d.state(d.web("switch"), "switch") // 首次请求不能跳过提示。
	d.state(d.web("switch"), "pending")
	d.confirm()
	if _, ok := d.h.tokens.Lookup(old); !ok {
		t.Fatal("revoked before successful handoff")
	}
	if d.state(d.web("status"), "signedIn")["switched"] != true {
		t.Fatal("other tabs not notified")
	}
	if _, ok := d.h.tokens.Lookup(old); ok {
		t.Fatal("replaced browser still has a session")
	}
	if user, ok := d.h.tokens.Lookup(other); !ok || user != "bob" {
		t.Fatal("another browser was logged out")
	}
}

func TestDesktopLoginRenameAndLoginLimits(t *testing.T) {
	d := newDesktopTest(t)
	d.open()
	d.confirm()
	d.state(d.web("status"), "signedIn")
	if err := d.h.repo.RenameUser(t.Context(), "alice", "carol"); err != nil {
		t.Fatal(err)
	}
	d.id = rand.Text()
	d.open()
	in := d.request()
	if p := d.state(d.agent("watch", ""), "pending"); p["username"] != "carol" || p["needsPassword"] != false {
		t.Fatal("renamed account lost binding")
	}
	if err := d.h.repo.UpdateUserPassword(t.Context(), "carol", "reset"); err != nil {
		t.Fatal(err)
	}
	if d.call(in, false).Code != 403 {
		t.Fatal("password reset did not invalidate pending approval")
	}
	d.id = rand.Text()
	d.open()
	in = d.request()
	d.h.limiter.UpdateConfig(1, 5, 5)
	if d.call(in, false).Code != 401 || d.call(in, false).Code != 429 {
		t.Fatal("login limiter not enforced")
	}
}
