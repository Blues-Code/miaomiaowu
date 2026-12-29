package handler

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/storage"
)

type providerFixture struct {
	repo      *storage.TrafficRepository
	tokens    *auth.TokenStore
	subDir    string
	fid       int64
	userToken string // alice
	bossToken string // 管理员,代理集合的所有者
	configID  int64
	serve     http.Handler
}

func writeProviderFile(t *testing.T, subDir, providerURL string) {
	t.Helper()
	content := `proxies:
  - {name: HK, type: ss, server: 9.9.9.9, port: 443, cipher: aes-128-gcm, password: p}
proxy-providers:
  airport:
    type: http
    url: ` + providerURL + `
    interval: 3600
proxy-groups:
  - {name: PROXY, type: select, use: [airport], proxies: [HK]}
rules:
  - MATCH,PROXY
`
	if err := os.WriteFile(filepath.Join(subDir, "alice.yaml"), []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

// newProviderFixture 管理员 boss 有一个代理集合,分给 alice 的订阅文件引用了它,并带着 boss 的 token(旧格式)。
func newProviderFixture(t *testing.T) *providerFixture {
	t.Helper()
	repo, tokens, subDir, userTok, fid := setupSubSecurityFixture(t)
	ctx := context.Background()
	// 用独立的防护器:既不受其他测试封禁的 IP 影响,也能验证失效票据不会封掉整个出口 IP。
	old := globalBruteForceProtector
	t.Cleanup(func() { globalBruteForceProtector = old })
	NewBruteForceProtectorWithConfig(true, 3, 10, 10)
	if err := repo.CreateUser(ctx, "boss", "", "", "h", storage.RoleAdmin, ""); err != nil {
		t.Fatal(err)
	}
	bossTok, err := repo.GetOrCreateUserToken(ctx, "boss")
	if err != nil {
		t.Fatal(err)
	}
	f := &providerFixture{repo: repo, tokens: tokens, subDir: subDir, fid: fid, userToken: userTok, bossToken: bossTok,
		serve: NewProxyProviderServeHandler(repo, tokens)}
	f.configID = f.newConfig(t, "boss")
	writeProviderFile(t, subDir, fmt.Sprintf("https://panel.example/api/proxy-provider/%d?token=%s", f.configID, bossTok))
	return f
}

func (f *providerFixture) newConfig(t *testing.T, owner string) int64 {
	t.Helper()
	ctx := context.Background()
	extID, err := f.repo.CreateExternalSubscription(ctx, storage.ExternalSubscription{Username: owner, Name: "机场", URL: fmt.Sprintf("https://airport.example/%d", time.Now().UnixNano())})
	if err != nil {
		t.Fatal(err)
	}
	id, err := f.repo.CreateProxyProviderConfig(ctx, &storage.ProxyProviderConfig{Username: owner, ExternalSubscriptionID: extID, Name: "airport-" + owner, Type: "http", Interval: 3600, ProcessMode: "mmw"})
	if err != nil {
		t.Fatal(err)
	}
	GetProxyProviderCache().Set(id, &CacheEntry{ConfigID: id, FetchedAt: time.Now(), Interval: 3600, NodeCount: 1,
		YAMLData: []byte("proxies:\n  - {name: SmartRealm-hk, type: vless, server: 198.51.100.10, port: 443, uuid: " + sharedLandingUUID + "}\n")})
	t.Cleanup(func() { GetProxyProviderCache().Delete(id) })
	return id
}

func (f *providerFixture) get(target string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodGet, target, nil)
	r.RemoteAddr = "203.0.113.77:40000"
	r.Header.Set("User-Agent", "clash.meta")
	w := httptest.NewRecorder()
	f.serve.ServeHTTP(w, r)
	return w
}

func (f *providerFixture) policy(t *testing.T, p storage.UserSubscriptionPolicy) {
	t.Helper()
	p.Username = "alice"
	if _, err := f.repo.SetUserSubscriptionPolicy(context.Background(), p); err != nil {
		t.Fatal(err)
	}
}

var providerURLLine = regexp.MustCompile(`url:\s*["']?(\S+?)["']?\n`)

func providerURL(t *testing.T, w *httptest.ResponseRecorder) string {
	t.Helper()
	if w.Code != http.StatusOK {
		t.Fatalf("拉订阅: %d %s", w.Code, w.Body.String())
	}
	m := providerURLLine.FindStringSubmatch(w.Body.String())
	if m == nil {
		t.Fatalf("订阅里没有代理集合地址:\n%s", w.Body.String())
	}
	return m[1]
}

func (f *providerFixture) noTokens(t *testing.T, body string) {
	t.Helper()
	if strings.Contains(body, f.bossToken) || strings.Contains(body, f.userToken) || strings.Contains(body, "token=") {
		t.Fatalf("下发内容带有用户 token:\n%s", body)
	}
}

func TestPhoneProviderURLCarriesNoUserToken(t *testing.T) {
	f := newProviderFixture(t)
	phone := newPhone(t, f.repo, f.subDir, f.fid, deviceUUID)
	f.policy(t, storage.UserSubscriptionPolicy{SubAuthMode: storage.SubAuthModeStrict, MaxDevices: 5, MaxIPs24h: 2})

	w := phoneGet(f.repo, f.subDir, phone.Token, "", "clash.meta")
	target := providerURL(t, w)
	f.noTokens(t, w.Body.String())
	if strings.Contains(w.Body.String(), phone.Token) {
		t.Fatal("代理集合地址不应带设备 token 本身")
	}
	got := f.get(target)
	if got.Code != http.StatusOK || strings.Contains(got.Body.String(), sharedLandingUUID) || !strings.Contains(got.Body.String(), deviceUUID) {
		t.Fatalf("严格模式下已授权手机应能取到代理集合,且用自己的 UUID: %d %s", got.Code, got.Body.String())
	}

	// 票据只对这一个代理集合、这一台设备有效。
	other := f.newConfig(t, "boss")
	u, _ := url.Parse(target)
	forged := map[string]string{
		"换成别的代理集合": strings.Replace(target, fmt.Sprintf("/%d?", f.configID), fmt.Sprintf("/%d?", other), 1),
	}
	for param, value := range map[string]string{"user": "boss", "kind": "link", "device": "m-0", "fid": "999", "ticket": "00"} {
		q := u.Query()
		q.Set(param, value)
		forged["篡改 "+param] = u.Scheme + "://" + u.Host + u.Path + "?" + q.Encode()
	}
	for what, link := range forged {
		if got := f.get(link); got.Code != http.StatusUnauthorized {
			t.Errorf("%s: %d", what, got.Code)
		}
	}

	if err := f.repo.RevokeMobileDevice(context.Background(), phone.ID); err != nil {
		t.Fatal(err)
	}
	if got := f.get(target); got.Code != http.StatusUnauthorized {
		t.Fatalf("吊销后票据应失效: %d", got.Code)
	}
}

func TestDesktopProviderTicketFollowsRegistry(t *testing.T) {
	f := newProviderFixture(t)
	t.Setenv("SMARTREALM_DEVICE_SUB_SECRET", "s3cret")
	registry := filepath.Join(t.TempDir(), "devices.json")
	t.Setenv("SMARTREALM_DEVICES_FILE", registry)
	if err := os.WriteFile(registry, []byte(fmt.Sprintf(`{"mac-1":{"fid":"%d","owner":"alice"}}`, f.fid)), 0o600); err != nil {
		t.Fatal(err)
	}
	f.policy(t, storage.UserSubscriptionPolicy{SubAuthMode: storage.SubAuthModeStrict, MaxDevices: 5, MaxIPs24h: 2})
	exp := time.Now().Unix() + 600
	fid := fmt.Sprint(f.fid)
	link := fmt.Sprintf("https://panel.example/api/clash/subscribe?filename=alice.yaml&dev=mac-1&fid=%s&user=alice&exp=%d&sig=%s",
		fid, exp, SignDesktopDeviceSubParams([]byte("s3cret"), "mac-1", fid, "alice", exp))

	// 改名不影响已签发的链接:签名里仍是旧名。
	if err := f.repo.RenameUser(context.Background(), "alice", "alicia"); err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest(http.MethodGet, link, nil)
	r.Header.Set("User-Agent", "CloudRealm-Agent/2.3.1")
	w := httptest.NewRecorder()
	NewSubscriptionEndpoint(f.tokens, f.repo, f.subDir).ServeHTTP(w, r)
	target := providerURL(t, w)
	f.noTokens(t, w.Body.String())
	if got := f.get(target); got.Code != http.StatusOK {
		t.Fatalf("桌面设备取代理集合: %d %s", got.Code, got.Body.String())
	}
	if err := os.WriteFile(registry, []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := f.get(target); got.Code != http.StatusUnauthorized {
		t.Fatalf("设备从登记表移除后票据应失效: %d", got.Code)
	}
}

func TestProviderObeysNakedLinkPolicy(t *testing.T) {
	f := newProviderFixture(t)
	ctx := context.Background()
	r := httptest.NewRequest(http.MethodGet, "https://panel.example/api/clash/subscribe?filename=alice.yaml&token="+f.userToken, nil)
	r.RemoteAddr = "203.0.113.77:40000"
	r.Header.Set("User-Agent", "clash.meta")
	w := httptest.NewRecorder()
	NewSubscriptionEndpoint(f.tokens, f.repo, f.subDir).ServeHTTP(w, r)
	target := providerURL(t, w)
	if strings.Contains(w.Body.String(), f.bossToken) {
		t.Fatal("裸链接也不能带代理集合所有者的 token")
	}
	mine := f.newConfig(t, "alice")
	legacy := fmt.Sprintf("https://panel.example/api/proxy-provider/%d?token=%s", mine, f.userToken)
	for what, link := range map[string]string{"票据": target, "旧地址": legacy} {
		if got := f.get(link); got.Code != http.StatusOK {
			t.Fatalf("%s应可用: %d %s", what, got.Code, got.Body.String())
		}
	}
	if got := f.get(fmt.Sprintf("https://panel.example/api/proxy-provider/%d?token=%s", f.configID, f.userToken)); got.Code != http.StatusNotFound {
		t.Fatalf("自己的 token 不能取别人的代理集合: %d", got.Code)
	}

	// 严格模式禁止裸链接,代理集合不能成为旁路。
	f.policy(t, storage.UserSubscriptionPolicy{SubAuthMode: storage.SubAuthModeStrict, MaxDevices: 5, MaxIPs24h: 2})
	for what, link := range map[string]string{"票据": target, "旧地址": legacy} {
		if got := f.get(link); got.Code != http.StatusForbidden {
			t.Errorf("严格模式下%s: %d", what, got.Code)
		}
	}
	visits, err := f.repo.ListUserVisitStats24h(ctx, time.Now().Add(-time.Hour).Unix())
	if err != nil || visits["alice"].BlockedPulls < 2 {
		t.Fatalf("被拦截的代理集合请求应有记录: %+v %v", visits["alice"], err)
	}

	f.policy(t, storage.UserSubscriptionPolicy{SubAuthMode: storage.SubAuthModeMonitored, MaxDevices: 5, MaxIPs24h: 2})
	if _, err := f.repo.ResetUserToken(ctx, "alice"); err != nil {
		t.Fatal(err)
	}
	if got := f.get(target); got.Code != http.StatusUnauthorized {
		t.Fatalf("重置 token 后旧票据应失效: %d", got.Code)
	}
}

func TestProviderSigningScope(t *testing.T) {
	f := newProviderFixture(t)
	phone := newPhone(t, f.repo, f.subDir, f.fid, "")
	h := NewSubscriptionHandlerConcrete(f.repo, f.subDir)
	sign := func(content string) string {
		r := httptest.NewRequest(http.MethodGet, "https://panel.example/x", nil)
		r = r.WithContext(withSubAuthInfo(r.Context(), subAuthInfo{AuthKind: "mobile_device", DeviceID: phone.ID, AllowedFID: f.fid}))
		return string(h.signProxyProviderURLs(r, []byte(content), filepath.Join(f.subDir, "alice.yaml"), "alice", f.fid))
	}
	mine, foreign := f.newConfig(t, "alice"), f.newConfig(t, "boss")

	if got := sign(fmt.Sprintf("url: /api/proxy-provider/%d", mine)); !strings.HasPrefix(got, "url: https://panel.example/api/proxy-provider/") || !strings.Contains(got, "ticket=") {
		t.Errorf("自己的相对地址应补全并签发: %s", got)
	}
	// 用户自己写的模板里出现别人的编号,不能借此拿到票据。
	if got := sign(fmt.Sprintf("url: https://panel.example/api/proxy-provider/%d", foreign)); strings.Contains(got, "ticket=") {
		t.Errorf("不应为未授权的代理集合签发: %s", got)
	}
	// 其他站点的地址不是本站代理集合,更不能把票据发过去。
	other := fmt.Sprintf("url: https://other.example/api/proxy-provider/%d?token=abc", mine)
	if got := sign(other); got != other {
		t.Errorf("其他站点的地址应保持原样: %s", got)
	}
	// 其他形式夹带的用户 token 也不能出现在设备配置里。
	if got := sign("url: https://panel.example/api/clash/subscribe?token=" + f.bossToken); strings.Contains(got, f.bossToken) {
		t.Errorf("设备配置夹带用户 token: %s", got)
	}
}

func TestProviderPreviewWithPanelSession(t *testing.T) {
	f := newProviderFixture(t)
	session := func(user string) string {
		token, _, err := f.tokens.Issue(user)
		if err != nil {
			t.Fatal(err)
		}
		return token
	}
	for user, want := range map[string]int{"boss": http.StatusOK, "alice": http.StatusNotFound} {
		r := httptest.NewRequest(http.MethodGet, fmt.Sprintf("/api/proxy-provider/%d", f.configID), nil)
		r.Header.Set("User-Agent", "Mozilla/5.0 (Macintosh) AppleWebKit/605 Safari/605")
		r.Header.Set(auth.AuthHeader, session(user))
		w := httptest.NewRecorder()
		f.serve.ServeHTTP(w, r)
		if w.Code != want {
			t.Errorf("%s 预览: %d, 期望 %d", user, w.Code, want)
		}
	}
}

func TestSavedFileKeepsNoProviderToken(t *testing.T) {
	f := newProviderFixture(t)
	r := httptest.NewRequest(http.MethodPut, "https://panel.example/x", nil)
	save := func(s string) string { return string(removeProviderTokens(r, f.repo, []byte(s))) }
	bare := fmt.Sprintf("url: /api/proxy-provider/%d", f.configID)
	for _, in := range []string{
		fmt.Sprintf("url: https://panel.example/api/proxy-provider/%d?token=%s", f.configID, f.bossToken),
		fmt.Sprintf("url: https://mirror.example/api/proxy-provider/%d?token=%s", f.configID, f.bossToken),
		fmt.Sprintf("url: https://panel.example/api/proxy-provider/%d?token=", f.configID),
		bare,
	} {
		if got := save(in); got != bare {
			t.Errorf("%s 保存为 %s", in, got)
		}
	}
	other := "url: https://other.example/api/proxy-provider/9?token=abc"
	if got := save(other); got != other {
		t.Errorf("其他站点的地址应保持原样: %s", got)
	}

	// 改成相对路径后,订阅仍能拿到可用的代理集合地址。
	writeProviderFile(t, f.subDir, strings.TrimPrefix(bare, "url: "))
	h := NewSubscriptionHandlerConcrete(f.repo, f.subDir)
	phone := newPhone(t, f.repo, f.subDir, f.fid, "")
	req := httptest.NewRequest(http.MethodGet, "https://panel.example/x", nil)
	req = req.WithContext(withSubAuthInfo(req.Context(), subAuthInfo{AuthKind: "mobile_device", DeviceID: phone.ID, AllowedFID: f.fid}))
	path := filepath.Join(f.subDir, "alice.yaml")
	raw, _ := os.ReadFile(path)
	m := providerURLLine.FindSubmatch(h.signProxyProviderURLs(req, raw, path, "alice", f.fid))
	if m == nil {
		t.Fatal("没有代理集合地址")
	}
	if w := f.get(string(m[1])); w.Code != http.StatusOK {
		t.Fatalf("票据不可用: %d %s", w.Code, w.Body.String())
	}
}
