package main

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// fakePanel 模拟后台的登录、订阅、领码和注销接口。
type fakePanel struct {
	twoFactor, setup2FA bool
	subs                string
	pairDetail          string
	loginStatus         int
	loginError          string
	logout              chan string
	pairedFID           string
	loginPublic         string
}

func (p *fakePanel) start(t *testing.T) string {
	t.Helper()
	p.logout = make(chan string, 4)
	reply := func(w http.ResponseWriter, status int, v any) {
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(v)
	}
	signIn := func(w http.ResponseWriter) {
		http.SetCookie(w, &http.Cookie{Name: "__Host-mmw_session", Value: "sess", Path: "/", Secure: true, HttpOnly: true})
		reply(w, 200, map[string]any{"username": "demo"})
	}
	authed := func(h http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("MM-Authorization") != "sess" {
				reply(w, 401, map[string]string{"error": "unauthorized"})
				return
			}
			h(w, r)
		}
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/api/login", func(w http.ResponseWriter, r *http.Request) {
		p.loginPublic = r.Header.Get("X-SR-Login-Public")
		var in struct{ Username, Password string }
		_ = json.NewDecoder(r.Body).Decode(&in)
		switch {
		case p.loginStatus != 0:
			reply(w, p.loginStatus, map[string]string{"error": p.loginError})
		case in.Username != "demo" || in.Password != " pass ":
			reply(w, 401, map[string]string{"error": "invalid credentials"})
		case p.twoFactor:
			reply(w, 200, map[string]any{"requires_2fa": true, "two_factor_token": "tf"})
		default:
			signIn(w)
		}
	})
	mux.HandleFunc("/api/login/2fa", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-SR-Login-Public") != p.loginPublic {
			t.Error("两步验证期间更换了设备公钥")
		}
		var in struct {
			Token string `json:"two_factor_token"`
			Code  string `json:"code"`
		}
		_ = json.NewDecoder(r.Body).Decode(&in)
		switch {
		case in.Token != "tf" || in.Code == "999999":
			reply(w, 401, map[string]string{"error": "尝试次数过多,请重新登录"})
		case in.Code != "123456":
			reply(w, 401, map[string]string{"error": "invalid 2FA code"})
		default:
			signIn(w)
		}
	})
	mux.HandleFunc("/api/user/profile", authed(func(w http.ResponseWriter, _ *http.Request) {
		reply(w, 200, map[string]any{"require_2fa_setup": p.setup2FA})
	}))
	mux.HandleFunc("/api/subscriptions", authed(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"subscriptions":` + p.subs + `}`))
	}))
	mux.HandleFunc("/api/smartrealm/overview", authed(func(w http.ResponseWriter, r *http.Request) {
		var in struct{ Action, FID string }
		_ = json.NewDecoder(r.Body).Decode(&in)
		if in.Action != "device_pair" || p.pairDetail != "" {
			reply(w, 200, map[string]any{"ok": false, "detail": p.pairDetail})
			return
		}
		p.pairedFID = in.FID
		reply(w, 200, map[string]any{"ok": true, "data": map[string]any{"token": "SR-demo"}})
	}))
	mux.HandleFunc("/api/logout", func(w http.ResponseWriter, r *http.Request) {
		p.logout <- r.Header.Get("MM-Authorization")
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv.URL
}

func (p *fakePanel) wantLogout(t *testing.T) {
	t.Helper()
	select {
	case got := <-p.logout:
		if got != "sess" {
			t.Fatalf("注销用的令牌不对：%q", got)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("登录没有注销")
	}
}

const (
	oneSub  = `[{"id":7,"name":"示例订阅"}]`
	twoSubs = `[{"id":7,"name":"甲"},{"id":8,"name":""}]`
)

var demoLogin = loginEnrollRequest{Step: "login", Username: " demo ", Password: " pass ", Label: "电脑"}

func TestLoginEnrollWindowSwitch(t *testing.T) {
	panel := fakePanel{twoFactor: true, subs: twoSubs}
	l := newLoginEnroller(panel.start(t), nil)
	defer l.reset()
	ctx := context.Background()
	for _, flow := range []string{"main", "popover"} {
		req := demoLogin
		req.Flow = flow
		if res, err := l.submit(ctx, req); err != nil || res.Step != loginStepCode {
			t.Fatalf("%s: %+v %v", flow, res, err)
		}
	}
	for _, step := range []string{loginStepCode, "cancel", loginStepPick} {
		res, err := l.submit(ctx, loginEnrollRequest{Step: step, Flow: "main", Code: "123456", FID: "7"})
		if err == nil || res.Step != loginStepAccount || l.twoFactor == "" {
			t.Fatalf("旧窗口操作 %s 影响了新登录: %+v %v", step, res, err)
		}
	}
	if res, err := l.submit(ctx, loginEnrollRequest{Step: loginStepCode, Flow: "popover", Code: "123456"}); err != nil || res.Step != loginStepPick {
		t.Fatalf("新窗口不能继续选订阅: %+v %v", res, err)
	}
}

func TestLoginEnrollSteps(t *testing.T) {
	cases := []struct {
		name     string
		panel    fakePanel
		steps    []loginEnrollRequest
		wantStep string
		wantErr  string // 最后一步应包含的报错，空表示成功
		wantFID  string // 用哪个订阅领的码
		logout   bool
	}{
		{"只有一个订阅直接激活", fakePanel{subs: oneSub}, []loginEnrollRequest{demoLogin}, "done", "", "7", true},
		{"多个订阅先选", fakePanel{subs: twoSubs}, []loginEnrollRequest{demoLogin}, "pick", "", "", false},
		{"选中后激活", fakePanel{subs: twoSubs}, []loginEnrollRequest{demoLogin, {Step: "pick", FID: "8"}}, "done", "", "8", true},
		{"不能选名单外的订阅", fakePanel{subs: twoSubs}, []loginEnrollRequest{demoLogin, {Step: "pick", FID: "9"}}, "pick", "请选择", "", false},
		{"设备已满时可以换订阅", fakePanel{subs: twoSubs, pairDetail: "设备已满"}, []loginEnrollRequest{demoLogin, {Step: "pick", FID: "7"}}, "pick", "设备已满", "", false},
		{"唯一订阅设备已满", fakePanel{subs: oneSub, pairDetail: "设备已满"}, []loginEnrollRequest{demoLogin}, "login", "设备已满", "", true},
		{"两步验证通过", fakePanel{subs: oneSub, twoFactor: true}, []loginEnrollRequest{demoLogin, {Step: "code", Code: "123 456"}}, "done", "", "7", true},
		{"验证码填错可重填", fakePanel{subs: oneSub, twoFactor: true}, []loginEnrollRequest{demoLogin, {Step: "code", Code: "000000"}}, "code", "验证码不对", "", false},
		{"验证码试错过多要重新登录", fakePanel{subs: oneSub, twoFactor: true}, []loginEnrollRequest{demoLogin, {Step: "code", Code: "999999"}}, "login", "重新登录", "", false},
		{"没登录不能填验证码", fakePanel{}, []loginEnrollRequest{{Step: "code", Code: "123456"}}, "login", "过期", "", false},
		{"没登录不能选订阅", fakePanel{}, []loginEnrollRequest{{Step: "pick", FID: "7"}}, "login", "过期", "", false},
		{"取消后注销", fakePanel{subs: twoSubs}, []loginEnrollRequest{demoLogin, {Step: "cancel"}}, "login", "", "", true},
		{"密码错误", fakePanel{}, []loginEnrollRequest{{Step: "login", Username: "demo", Password: "x"}}, "login", "账号或密码不对", "", false},
		{"没填密码", fakePanel{}, []loginEnrollRequest{{Step: "login", Username: "demo"}}, "login", "请输入", "", false},
		{"尝试过多", fakePanel{loginStatus: 429, loginError: "too many"}, []loginEnrollRequest{demoLogin}, "login", "尝试过多", "", false},
		{"需要人机验证", fakePanel{loginStatus: 400, loginError: "captcha verification failed"}, []loginEnrollRequest{demoLogin}, "login", "激活码", "", false},
		{"没有订阅", fakePanel{subs: "[]"}, []loginEnrollRequest{demoLogin}, "login", "没有分配订阅", "", true},
		{"必须先设两步验证", fakePanel{subs: oneSub, setup2FA: true}, []loginEnrollRequest{demoLogin}, "login", "先设置两步验证", "", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			panel := tc.panel
			activated := ""
			l := newLoginEnroller(panel.start(t), func(token, _, _ string, _ ed25519.PrivateKey) error { activated = token; return nil })
			var res loginEnrollResult
			var err error
			for _, step := range tc.steps {
				res, err = l.submit(context.Background(), step)
			}
			if res.Step != tc.wantStep {
				t.Fatalf("停在 %q，应为 %q（err=%v）", res.Step, tc.wantStep, err)
			}
			if (err == nil) != (tc.wantErr == "") || (err != nil && !strings.Contains(err.Error(), tc.wantErr)) {
				t.Fatalf("报错 %v，应包含 %q", err, tc.wantErr)
			}
			if panel.pairedFID != tc.wantFID || (activated != "") != (tc.wantStep == "done") {
				t.Fatalf("领码订阅 %q，激活码 %q", panel.pairedFID, activated)
			}
			if tc.logout {
				panel.wantLogout(t)
				if l.session != "" || l.subs != nil {
					t.Fatal("结束后内存里还留着登录状态")
				}
			}
		})
	}
}

// 激活本身失败时，也要退回登录并注销。
func TestLoginEnrollActivateFailure(t *testing.T) {
	panel := fakePanel{subs: oneSub}
	l := newLoginEnroller(panel.start(t), func(string, string, string, ed25519.PrivateKey) error {
		// 激活后客户端会重启，注销必须在这之前已经到达后台。
		if len(panel.logout) != 1 {
			t.Error("激活前没有先注销")
		}
		return errors.New("激活失败")
	})
	res, err := l.submit(context.Background(), demoLogin)
	if err == nil || res.Step != "login" {
		t.Fatalf("得到 %+v %v", res, err)
	}
	panel.wantLogout(t)
}

// 密码只能发给配置的 https 主站：明文地址不发，跳转也不跟。
func TestLoginEnrollKeepsPasswordOnServer(t *testing.T) {
	for server, want := range map[string]bool{
		"https://console.example.com": true, "http://console.example.com": false, "http://127.0.0.1:1": true, "": false,
	} {
		if got := secureLoginServer(server); got != want {
			t.Errorf("%q 得到 %v", server, got)
		}
	}
	leaked := false
	other := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { leaked = true }))
	defer other.Close()
	front := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, other.URL, http.StatusTemporaryRedirect)
	}))
	defer front.Close()
	if _, err := newLoginEnroller(front.URL, nil).submit(context.Background(), demoLogin); err == nil || leaked {
		t.Fatalf("不应跟随跳转：err=%v leaked=%v", err, leaked)
	}
}

func TestLoginEnrollBindsVerifiedKey(t *testing.T) {
	for _, twoFactor := range []bool{false, true} {
		panel := fakePanel{subs: oneSub, twoFactor: twoFactor}
		var activated bool
		l := newLoginEnroller(panel.start(t), func(_, _, _ string, key ed25519.PrivateKey) error {
			if len(key) != ed25519.PrivateKeySize || panel.loginPublic != base64.StdEncoding.EncodeToString(key.Public().(ed25519.PublicKey)) {
				t.Fatal("登记与账号登录使用了不同的密钥")
			}
			activated = true
			return nil
		})
		if _, err := l.submit(t.Context(), demoLogin); err != nil {
			t.Fatal(err)
		}
		if twoFactor {
			if _, err := l.submit(t.Context(), loginEnrollRequest{Step: "code", Code: "123456"}); err != nil {
				t.Fatal(err)
			}
		}
		if !activated || l.key != nil || l.session != "" {
			t.Fatal("未完成激活或保留了临时登录信息")
		}
		panel.wantLogout(t)
	}
}
