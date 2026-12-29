package handler

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/storage"
)

// 手机专属订阅的端到端测试:管理接口签发设备 → 公共入口按 UA 分流 → 登记页上报认领 → 吊销只影响该手机。
// 订阅内容用真实的订阅处理器生成,两个订阅文件的节点名不同(HK / JP),用来断言拉到的是哪一份。

const (
	uaAndroidChrome = "Mozilla/5.0 (Linux; Android 14; 23127PN0CC Build/UKQ1.230804.001) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
	uaIPhoneSafari  = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1"
	uaDesktopChrome = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
	uaClashAndroid  = "ClashMetaForAndroid/2.11.1.Meta"
	uaV2rayNG       = "v2rayNG/1.9.30"
)

type mobileDevFixture struct {
	repo      *storage.TrafficRepository
	dbPath    string
	admin     http.Handler
	public    http.Handler
	subByUser http.Handler // 原有 /api/clash/subscribe(用户 token)
	userToken string
	fid       int64
	otherFile string
}

func newMobileDevFixture(t *testing.T) *mobileDevFixture {
	t.Helper()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "mobile.db")
	repo, err := storage.NewTrafficRepository(dbPath)
	if err != nil {
		t.Fatalf("建库: %v", err)
	}
	t.Cleanup(func() { _ = repo.Close() })
	ctx := context.Background()
	if err := repo.CreateUser(ctx, "boss", "b@t.local", "boss", "h", storage.RoleAdmin, ""); err != nil {
		t.Fatalf("建用户: %v", err)
	}
	baseDir := filepath.Join(dir, "subscribes")
	if err := os.MkdirAll(baseDir, 0o755); err != nil {
		t.Fatal(err)
	}
	files := map[string]string{"main.yaml": "HK-node", "other.yaml": "JP-node"}
	ids := map[string]int64{}
	for name, node := range files {
		body := "proxies:\n  - {name: " + node + ", type: ss, server: 9.9.9.9, port: 443, cipher: aes-128-gcm, password: p}\n"
		if err := os.WriteFile(filepath.Join(baseDir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		sf, err := repo.CreateSubscribeFile(ctx, storage.SubscribeFile{Name: "订阅-" + name, Type: storage.SubscribeTypeCreate, Filename: name})
		if err != nil {
			t.Fatalf("建订阅文件: %v", err)
		}
		ids[name] = sf.ID
	}
	token, err := repo.GetOrCreateUserToken(ctx, "boss")
	if err != nil {
		t.Fatal(err)
	}
	inner := NewSubscriptionHandlerConcrete(repo, baseDir)
	return &mobileDevFixture{
		repo:      repo,
		dbPath:    dbPath,
		admin:     NewMobileDevicesAdminHandler(repo),
		public:    NewMobileSubscriptionHandler(repo, inner, nil),
		subByUser: NewSubscriptionEndpoint(auth.NewTokenStore(0), repo, baseDir),
		userToken: token,
		fid:       ids["main.yaml"],
		otherFile: "other.yaml",
	}
}

// adminDo 以管理员身份调用设备管理接口(RequireAdmin 由 main.go 包裹,这里直接注入用户名)。
func (f *mobileDevFixture) adminDo(method, path, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	r = r.WithContext(auth.ContextWithUsername(r.Context(), "boss"))
	rec := httptest.NewRecorder()
	f.admin.ServeHTTP(rec, r)
	return rec
}

func (f *mobileDevFixture) create(t *testing.T, body string) storage.MobileDevice {
	t.Helper()
	rec := f.adminDo(http.MethodPost, MobileDevicesAdminPrefix, body)
	if rec.Code != http.StatusCreated {
		t.Fatalf("创建设备期望 201,得到 %d: %s", rec.Code, rec.Body.String())
	}
	var resp struct{ Device storage.MobileDevice }
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	return resp.Device
}

func (f *mobileDevFixture) get(token, query, ua string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodGet, MobileSubscriptionPrefix+token+query, nil)
	r.Header.Set("User-Agent", ua)
	rec := httptest.NewRecorder()
	f.public.ServeHTTP(rec, r)
	return rec
}

func (f *mobileDevFixture) report(token, ua, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodPost, MobileSubscriptionPrefix+token+"/report", strings.NewReader(body))
	r.Header.Set("User-Agent", ua)
	rec := httptest.NewRecorder()
	f.public.ServeHTTP(rec, r)
	return rec
}

func (f *mobileDevFixture) device(t *testing.T, id string) storage.MobileDevice {
	t.Helper()
	d, err := f.repo.GetMobileDevice(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	return d
}

// AC1:管理接口的增、查、改名、吊销,以及参数和方法校验。
func TestMobileDeviceAdminLifecycle(t *testing.T) {
	f := newMobileDevFixture(t)

	pair := f.create(t, `{"fid":`+itoa(f.fid)+`,"mode":"pair"}`)
	if pair.Status != storage.MobileStatusPending || pair.Token == "" || pair.ExpiresAt == 0 {
		t.Fatalf("扫码配对应为待认领、带 token 和过期时间: %+v", pair)
	}
	manual := f.create(t, `{"fid":`+itoa(f.fid)+`,"mode":"manual","label":"老婆的手机","platform":"ios","clientHint":"stash"}`)
	if manual.Status != storage.MobileStatusActive || manual.ExpiresAt != 0 || manual.Platform != "ios" {
		t.Fatalf("手动登记应直接可用且不过期: %+v", manual)
	}

	if rec := f.adminDo(http.MethodPost, MobileDevicesAdminPrefix, `{"fid":`+itoa(f.fid)+`,"mode":"manual"}`); rec.Code != http.StatusBadRequest {
		t.Fatalf("手动登记缺名称/平台应 400,得到 %d", rec.Code)
	}
	if rec := f.adminDo(http.MethodPost, MobileDevicesAdminPrefix, `{"fid":999999,"mode":"pair"}`); rec.Code != http.StatusBadRequest {
		t.Fatalf("订阅不存在应 400,得到 %d", rec.Code)
	}

	if rec := f.adminDo(http.MethodPatch, MobileDevicesAdminPrefix+"/"+manual.ID, `{"label":"备用机"}`); rec.Code != http.StatusNoContent {
		t.Fatalf("改名期望 204,得到 %d", rec.Code)
	}
	if got := f.device(t, manual.ID).Label; got != "备用机" {
		t.Fatalf("改名未生效: %q", got)
	}
	if rec := f.adminDo(http.MethodPatch, MobileDevicesAdminPrefix+"/m-missing", `{"label":"x"}`); rec.Code != http.StatusNotFound {
		t.Fatalf("改名不存在的设备应 404,得到 %d", rec.Code)
	}

	rec := f.adminDo(http.MethodGet, MobileDevicesAdminPrefix+"?fid="+itoa(f.fid), "")
	var list struct{ Devices []storage.MobileDevice }
	_ = json.Unmarshal(rec.Body.Bytes(), &list)
	if rec.Code != http.StatusOK || len(list.Devices) != 2 {
		t.Fatalf("列表应有 2 台设备,得到 %d %s", rec.Code, rec.Body.String())
	}

	if rec := f.adminDo(http.MethodDelete, MobileDevicesAdminPrefix+"/"+manual.ID, ""); rec.Code != http.StatusNoContent {
		t.Fatalf("吊销期望 204,得到 %d", rec.Code)
	}
	if rec := f.adminDo(http.MethodDelete, MobileDevicesAdminPrefix+"/"+manual.ID, ""); rec.Code != http.StatusNotFound {
		t.Fatalf("重复吊销应 404,得到 %d", rec.Code)
	}
	rec = f.adminDo(http.MethodGet, MobileDevicesAdminPrefix, "")
	_ = json.Unmarshal(rec.Body.Bytes(), &list)
	if len(list.Devices) != 1 || list.Devices[0].ID != pair.ID {
		t.Fatalf("吊销后列表应只剩配对设备: %s", rec.Body.String())
	}
	if rec := f.adminDo(http.MethodPut, MobileDevicesAdminPrefix, ""); rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("不支持的方法应 405,得到 %d", rec.Code)
	}
}

// AC3:同一链接,浏览器拿到登记页,VPN 客户端拿到订阅内容并完成认领。
func TestMobileEndpointSplitsByUserAgent(t *testing.T) {
	f := newMobileDevFixture(t)
	d := f.create(t, `{"fid":`+itoa(f.fid)+`,"mode":"pair"}`)

	page := f.get(d.Token, "", uaAndroidChrome)
	if page.Code != http.StatusOK || !strings.HasPrefix(page.Header().Get("Content-Type"), "text/html") {
		t.Fatalf("浏览器应拿到登记页: %d %s", page.Code, page.Header().Get("Content-Type"))
	}
	if body := page.Body.String(); !strings.Contains(body, "扫码即登记") || !strings.Contains(body, d.Token) {
		t.Fatalf("登记页内容不对: %.200s", body)
	}
	if got := f.device(t, d.ID); got.Status != storage.MobileStatusPending {
		t.Fatalf("仅打开登记页不应认领(等页面上报): %+v", got)
	}

	sub := f.get(d.Token, "", uaClashAndroid)
	if sub.Code != http.StatusOK || strings.HasPrefix(sub.Header().Get("Content-Type"), "text/html") {
		t.Fatalf("客户端应拿到订阅: %d %s %s", sub.Code, sub.Header().Get("Content-Type"), sub.Body.String())
	}
	if !strings.Contains(sub.Body.String(), "HK-node") {
		t.Fatalf("订阅内容应来自设备绑定的订阅: %.300s", sub.Body.String())
	}
	got := f.device(t, d.ID)
	if got.Status != storage.MobileStatusActive || got.Platform != "android" || got.Client != "clash" || got.PullCount != 1 {
		t.Fatalf("客户端拉取后应完成认领并记录客户端: %+v", got)
	}

	v2 := f.get(d.Token, "", uaV2rayNG)
	if v2.Code != http.StatusOK || strings.HasPrefix(v2.Header().Get("Content-Type"), "text/html") || v2.Body.Len() == 0 {
		t.Fatalf("v2rayNG 应拿到订阅: %d %s", v2.Code, v2.Header().Get("Content-Type"))
	}
}

// AC2:过期未认领、链接被不同平台的手机复用、试图用手机 token 拉别的订阅,都要拦住。
func TestMobilePairCodeGuards(t *testing.T) {
	f := newMobileDevFixture(t)

	expired := f.create(t, `{"fid":`+itoa(f.fid)+`,"mode":"pair"}`)
	expirePair(t, f.dbPath, expired.ID)
	if rec := f.get(expired.Token, "", uaClashAndroid); rec.Code != http.StatusGone {
		t.Fatalf("过期的配对码应 410,得到 %d", rec.Code)
	}
	if rec := f.report(expired.Token, uaAndroidChrome, `{}`); rec.Code != http.StatusGone {
		t.Fatalf("过期的配对码上报应 410,得到 %d", rec.Code)
	}

	d := f.create(t, `{"fid":`+itoa(f.fid)+`,"mode":"pair"}`)
	if rec := f.report(d.Token, uaAndroidChrome, `{}`); rec.Code != http.StatusOK {
		t.Fatalf("首次上报应成功,得到 %d %s", rec.Code, rec.Body.String())
	}
	if rec := f.report(d.Token, uaIPhoneSafari, `{}`); rec.Code != http.StatusConflict {
		t.Fatalf("另一台 iPhone 复用同一个码应 409,得到 %d", rec.Code)
	}
	if rec := f.report(d.Token, uaAndroidChrome, `{"screen":"1080x2400@3"}`); rec.Code != http.StatusOK {
		t.Fatalf("同一台手机刷新页面应允许,得到 %d", rec.Code)
	}

	sub := f.get(d.Token, "?filename="+f.otherFile, uaClashAndroid)
	if sub.Code != http.StatusOK || strings.Contains(sub.Body.String(), "JP-node") || !strings.Contains(sub.Body.String(), "HK-node") {
		t.Fatalf("手机 token 只能拉绑定的订阅,不能被 filename 参数改写: %d %.300s", sub.Code, sub.Body.String())
	}

	if rec := f.get("no-such-token", "", uaClashAndroid); rec.Code != http.StatusNotFound {
		t.Fatalf("不存在的 token 应 404,得到 %d", rec.Code)
	}
}

// AC4:登记页上报机型、系统版本、屏幕;电脑浏览器打开不登记。
func TestMobileReportRecordsPhoneInfo(t *testing.T) {
	f := newMobileDevFixture(t)
	d := f.create(t, `{"fid":`+itoa(f.fid)+`,"mode":"pair"}`)

	if rec := f.report(d.Token, uaDesktopChrome, `{}`); rec.Code != http.StatusBadRequest {
		t.Fatalf("电脑浏览器上报应 400,得到 %d", rec.Code)
	}
	if got := f.device(t, d.ID); got.Status != storage.MobileStatusPending {
		t.Fatalf("电脑浏览器不应认领设备: %+v", got)
	}

	rec := f.report(d.Token, uaAndroidChrome, `{"model":"Redmi K70","platformVersion":"14.0.0","screen":"1440x3200@3.5"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("上报失败: %d %s", rec.Code, rec.Body.String())
	}
	got := f.device(t, d.ID)
	if got.Status != storage.MobileStatusActive || got.Platform != "android" || got.Model != "Redmi K70" ||
		got.OSVersion != "14.0.0" || got.Screen != "1440x3200@3.5" || got.Label != "Android · Redmi K70" || got.EnrolledAt == 0 {
		t.Fatalf("机型信息未按预期记录: %+v", got)
	}

	// 拿不到 UA Client Hints 时(iOS Safari)从 UA 解析系统版本
	ios := f.create(t, `{"fid":`+itoa(f.fid)+`,"mode":"pair"}`)
	if rec := f.report(ios.Token, uaIPhoneSafari, `{"screen":"393x852@3"}`); rec.Code != http.StatusOK {
		t.Fatalf("iPhone 上报失败: %d", rec.Code)
	}
	// iPhone 拿不到机型:按 393x852@3 + iOS 17 推断出候选机型并作为名称
	if got := f.device(t, ios.ID); got.Platform != "ios" || got.OSVersion != "17.5" || got.Label != "iPhone 14 Pro / 15 / 15 Pro" {
		t.Fatalf("iPhone 信息不对: %+v", got)
	}
	// 客户端先拉取(名称只能取客户端名),登记页随后报上机型:自动名称应升级为机型
	late := f.create(t, `{"fid":`+itoa(f.fid)+`,"mode":"pair"}`)
	f.get(late.Token, "", uaV2rayNG)
	if got := f.device(t, late.ID).Label; got != "Android · v2rayng" {
		t.Fatalf("客户端认领后的自动名称不对: %q", got)
	}
	f.report(late.Token, uaAndroidChrome, `{"model":"Redmi K70"}`)
	if got := f.device(t, late.ID).Label; got != "Android · Redmi K70" {
		t.Fatalf("上报机型后自动名称应升级: %q", got)
	}

	// 手动改过的名称不能被覆盖
	if rec := f.adminDo(http.MethodPatch, MobileDevicesAdminPrefix+"/"+late.ID, `{"label":"老婆的手机"}`); rec.Code != http.StatusNoContent {
		t.Fatalf("改名失败: %d", rec.Code)
	}
	f.report(late.Token, uaAndroidChrome, `{"model":"Redmi K80"}`)
	if got := f.device(t, late.ID); got.Label != "老婆的手机" || got.Model != "Redmi K80" {
		t.Fatalf("手动名称应保留、机型照常更新: %+v", got)
	}
}

// AC5:吊销后该手机链接 403,用户主链接不受影响。
func TestMobileRevokeOnlyAffectsThatPhone(t *testing.T) {
	f := newMobileDevFixture(t)
	phone := f.create(t, `{"fid":`+itoa(f.fid)+`,"mode":"manual","label":"测试机","platform":"android"}`)
	other := f.create(t, `{"fid":`+itoa(f.fid)+`,"mode":"manual","label":"另一台","platform":"android"}`)

	if rec := f.get(phone.Token, "", uaClashAndroid); rec.Code != http.StatusOK {
		t.Fatalf("吊销前应可拉取,得到 %d", rec.Code)
	}
	if rec := f.adminDo(http.MethodDelete, MobileDevicesAdminPrefix+"/"+phone.ID, ""); rec.Code != http.StatusNoContent {
		t.Fatalf("吊销失败: %d", rec.Code)
	}
	if rec := f.get(phone.Token, "", uaClashAndroid); rec.Code != http.StatusForbidden {
		t.Fatalf("吊销后应 403,得到 %d", rec.Code)
	}
	if rec := f.get(phone.Token, "", uaAndroidChrome); rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "已被吊销") {
		t.Fatalf("吊销后浏览器打开应显示提示页: %d", rec.Code)
	}
	if rec := f.get(other.Token, "", uaClashAndroid); rec.Code != http.StatusOK {
		t.Fatalf("其他手机不应受影响,得到 %d", rec.Code)
	}

	r := httptest.NewRequest(http.MethodGet, "/api/clash/subscribe?filename=main.yaml&token="+f.userToken, nil)
	r.Header.Set("User-Agent", "mihomo/1.19.0")
	rec := httptest.NewRecorder()
	f.subByUser.ServeHTTP(rec, r)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "HK-node") {
		t.Fatalf("用户主链接不应受影响: %d", rec.Code)
	}
}

func TestParseMobileUA(t *testing.T) {
	cases := []struct{ ua, model, os string }{
		{uaAndroidChrome, "23127PN0CC", "14"},
		{"Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36", "", "10"},
		{"Mozilla/5.0 (Linux; Android 13; SM-S9180 Build/TP1A.220624.014; wv) AppleWebKit/537.36", "SM-S9180", "13"},
		{uaIPhoneSafari, "", "17.5"},
		{uaDesktopChrome, "", ""},
	}
	for _, c := range cases {
		model, os := parseMobileUA(c.ua)
		if model != c.model || os != c.os {
			t.Errorf("parseMobileUA(%.40s) = (%q,%q), 期望 (%q,%q)", c.ua, model, os, c.model, c.os)
		}
	}
	for ua, want := range map[string]bool{uaAndroidChrome: true, uaIPhoneSafari: true, uaClashAndroid: false, uaV2rayNG: false, "curl/8.0": false} {
		if got := isBrowserUA(ua); got != want {
			t.Errorf("isBrowserUA(%q) = %v, 期望 %v", ua, got, want)
		}
	}
}

func itoa(n int64) string { return strconv.FormatInt(n, 10) }

// expirePair 把配对设备的过期时间改到过去,模拟"二维码展示后超过 10 分钟才扫"。
// 直接改库而不是在存储层开测试专用接口,生产代码里不留后门。
func expirePair(t *testing.T, dbPath, id string) {
	t.Helper()
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`UPDATE mobile_devices SET expires_at = ? WHERE id = ?`, time.Now().Add(-time.Minute).Unix(), id); err != nil {
		t.Fatal(err)
	}
}

// AC7:普通用户自助管理手机。只能看到/改名/吊销自己的手机,别人的设备按不存在处理;
// 只能给自己被分配的订阅签发;签出的手机链接能正常拉到订阅。
func TestMobileDeviceUserScope(t *testing.T) {
	f := newMobileDevFixture(t)
	ctx := context.Background()
	for _, u := range []string{"alice", "bob"} {
		if err := f.repo.CreateUser(ctx, u, u+"@t.local", u, "h", storage.RoleUser, ""); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.repo.SetUserSubscriptions(ctx, "alice", []int64{f.fid}); err != nil {
		t.Fatal(err)
	}
	user := NewMobileDevicesUserHandler(f.repo)
	do := func(username, method, path, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r = r.WithContext(auth.ContextWithUsername(r.Context(), username))
		rec := httptest.NewRecorder()
		user.ServeHTTP(rec, r)
		return rec
	}

	rec := do("alice", http.MethodPost, MobileDevicesUserPrefix, `{"fid":`+itoa(f.fid)+`,"mode":"manual","label":"Alice 手机","platform":"android"}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("alice 给自己的订阅加手机应 201,得到 %d %s", rec.Code, rec.Body.String())
	}
	var created struct{ Device storage.MobileDevice }
	_ = json.Unmarshal(rec.Body.Bytes(), &created)
	if created.Device.Owner != "alice" {
		t.Fatalf("设备应归属 alice: %+v", created.Device)
	}

	if rec := do("bob", http.MethodPost, MobileDevicesUserPrefix, `{"fid":`+itoa(f.fid)+`,"mode":"pair"}`); rec.Code != http.StatusForbidden {
		t.Fatalf("bob 无权使用该订阅应 403,得到 %d", rec.Code)
	}
	adminDev := f.create(t, `{"fid":`+itoa(f.fid)+`,"mode":"pair","owner":"boss"}`) // 管理员 boss 名下

	var list struct{ Devices []storage.MobileDevice }
	_ = json.Unmarshal(do("alice", http.MethodGet, MobileDevicesUserPrefix, "").Body.Bytes(), &list)
	if len(list.Devices) != 1 || list.Devices[0].ID != created.Device.ID {
		t.Fatalf("alice 只应看到自己的手机: %+v", list.Devices)
	}
	_ = json.Unmarshal(do("bob", http.MethodGet, MobileDevicesUserPrefix, "").Body.Bytes(), &list)
	if len(list.Devices) != 0 {
		t.Fatalf("bob 不应看到任何手机: %+v", list.Devices)
	}

	for _, attempt := range []struct{ method, body string }{{http.MethodPatch, `{"label":"x"}`}, {http.MethodDelete, ""}} {
		if rec := do("bob", attempt.method, MobileDevicesUserPrefix+"/"+created.Device.ID, attempt.body); rec.Code != http.StatusNotFound {
			t.Fatalf("bob %s alice 的手机应 404,得到 %d", attempt.method, rec.Code)
		}
		if rec := do("alice", attempt.method, MobileDevicesUserPrefix+"/"+adminDev.ID, attempt.body); rec.Code != http.StatusNotFound {
			t.Fatalf("alice %s 管理员的手机应 404,得到 %d", attempt.method, rec.Code)
		}
	}
	if got := f.device(t, created.Device.ID); got.Revoked || got.Label != "Alice 手机" {
		t.Fatalf("越权操作不应生效: %+v", got)
	}

	// alice 的手机链接以 alice 身份拉取订阅
	if rec := f.get(created.Device.Token, "", uaClashAndroid); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "HK-node") {
		t.Fatalf("alice 的手机链接应能拉到订阅: %d", rec.Code)
	}
	if rec := do("alice", http.MethodDelete, MobileDevicesUserPrefix+"/"+created.Device.ID, ""); rec.Code != http.StatusNoContent {
		t.Fatalf("alice 吊销自己的手机应 204,得到 %d", rec.Code)
	}
	if rec := f.get(created.Device.Token, "", uaClashAndroid); rec.Code != http.StatusForbidden {
		t.Fatalf("吊销后应 403,得到 %d", rec.Code)
	}

	// 管理员为专属订阅(仅绑定 alice)代建手机时，应自动归属给 alice，alice 可见且可改名/吊销，bob 仍不可见。
	delegated := f.create(t, `{"fid":`+itoa(f.fid)+`,"mode":"manual","label":"管理员代建手机","platform":"ios"}`)
	if delegated.Owner != "alice" {
		t.Fatalf("管理员给 alice 专属订阅代建的手机应归属 alice, 得到 %q", delegated.Owner)
	}
	_ = json.Unmarshal(do("alice", http.MethodGet, MobileDevicesUserPrefix, "").Body.Bytes(), &list)
	if len(list.Devices) != 1 || list.Devices[0].ID != delegated.ID {
		t.Fatalf("alice 应看到管理员为其订阅代建的手机: %+v", list.Devices)
	}
	if rec := do("alice", http.MethodPatch, MobileDevicesUserPrefix+"/"+delegated.ID, `{"label":"Alice iPhone"}`); rec.Code != http.StatusNoContent {
		t.Fatalf("alice 应能改名自己的手机, 得到 %d", rec.Code)
	}
	if rec := do("bob", http.MethodDelete, MobileDevicesUserPrefix+"/"+delegated.ID, ""); rec.Code != http.StatusNotFound {
		t.Fatalf("bob 不应能吊销 alice 的手机, 得到 %d", rec.Code)
	}
	if rec := do("alice", http.MethodDelete, MobileDevicesUserPrefix+"/"+delegated.ID, ""); rec.Code != http.StatusNoContent {
		t.Fatalf("alice 应能吊销自己的手机, 得到 %d", rec.Code)
	}

	// 管理员视图仍能看到全部
	rec = f.adminDo(http.MethodGet, MobileDevicesAdminPrefix, "")
	_ = json.Unmarshal(rec.Body.Bytes(), &list)
	if len(list.Devices) != 1 || list.Devices[0].ID != adminDev.ID {
		t.Fatalf("管理员列表应包含未吊销的全部设备: %s", rec.Body.String())
	}
}

// AC10:订阅页默认展示一个待扫码二维码,反复打开/刷新页面不应堆出多条待扫码记录。
// 同一用户同一订阅在有效期内复用;被认领、过期、作废后才换新;不同用户/不同订阅互不复用。
func TestMobilePairReuse(t *testing.T) {
	f := newMobileDevFixture(t)
	pair := func() storage.MobileDevice { return f.create(t, `{"fid":`+itoa(f.fid)+`,"mode":"pair"}`) }

	first := pair()
	if again := pair(); again.ID != first.ID || again.Token != first.Token {
		t.Fatalf("有效期内应复用同一个待扫码记录: %s vs %s", first.ID, again.ID)
	}

	// 被 v2rayNG 直接拉取认领后,下一次请求应得到新码
	f.get(first.Token, "", uaV2rayNG)
	second := pair()
	if second.ID == first.ID {
		t.Fatal("认领后应生成新的待扫码记录")
	}

	// 过期后换新
	expirePair(t, f.dbPath, second.ID)
	third := pair()
	if third.ID == second.ID {
		t.Fatal("过期后应生成新的待扫码记录")
	}

	// 作废后换新
	if rec := f.adminDo(http.MethodDelete, MobileDevicesAdminPrefix+"/"+third.ID, ""); rec.Code != http.StatusNoContent {
		t.Fatalf("作废失败: %d", rec.Code)
	}
	if fourth := pair(); fourth.ID == third.ID {
		t.Fatal("作废后应生成新的待扫码记录")
	}

	// 手动登记不受复用影响,每次都是新设备
	m1 := f.create(t, `{"fid":`+itoa(f.fid)+`,"mode":"manual","label":"A","platform":"android"}`)
	m2 := f.create(t, `{"fid":`+itoa(f.fid)+`,"mode":"manual","label":"B","platform":"android"}`)
	if m1.ID == m2.ID {
		t.Fatal("手动登记不应复用")
	}

	// 不同用户之间不复用(alice 拿不到 boss 的待扫码记录)
	ctx := context.Background()
	if err := f.repo.CreateUser(ctx, "alice", "a@t.local", "alice", "h", storage.RoleUser, ""); err != nil {
		t.Fatal(err)
	}
	if err := f.repo.SetUserSubscriptions(ctx, "alice", []int64{f.fid}); err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest(http.MethodPost, MobileDevicesUserPrefix, strings.NewReader(`{"fid":`+itoa(f.fid)+`,"mode":"pair"}`))
	r = r.WithContext(auth.ContextWithUsername(r.Context(), "alice"))
	rec := httptest.NewRecorder()
	NewMobileDevicesUserHandler(f.repo).ServeHTTP(rec, r)
	var resp struct{ Device storage.MobileDevice }
	_ = json.Unmarshal(rec.Body.Bytes(), &resp)
	if rec.Code != http.StatusCreated || resp.Device.Owner != "alice" {
		t.Fatalf("alice 应拿到自己的新待扫码记录: %d %+v", rec.Code, resp.Device)
	}
}

// AC1/AC2/AC6:登记页上报的扩展信息全部入库,越界值被丢弃;安卓型号翻译成产品名并用作名称;
// 再次上报缺失的字段保留旧值;容器内网来源 IP 标记为经本机节点。
func TestMobileReportCollectsDetails(t *testing.T) {
	f := newMobileDevFixture(t)
	d := f.create(t, `{"fid":`+itoa(f.fid)+`,"mode":"pair"}`)

	full := `{"model":"23127PN0CC","platformVersion":"14.0.0","screen":"412x915@3.5","arch":"arm","bitness":"64",
		"cpuCores":8,"memoryGB":8,"gpu":"Adreno (TM) 750","touchPoints":5,"colorDepth":24,"language":"zh-CN",
		"timezone":"Asia/Shanghai","darkMode":true,"network":"wifi","battery":0.87,"charging":false}`
	if rec := f.report(d.Token, uaAndroidChrome, full); rec.Code != http.StatusOK {
		t.Fatalf("上报失败: %d %s", rec.Code, rec.Body.String())
	}
	got := f.device(t, d.ID)
	x := got.Details
	if got.Label != "Android · Xiaomi 14" || x.Brand != "Xiaomi" || x.Product != "Xiaomi 14" {
		t.Fatalf("产品名翻译或命名不对: label=%q details=%+v", got.Label, x)
	}
	if x.CPUCores != 8 || x.MemoryGB != 8 || x.GPU != "Adreno (TM) 750" || x.Arch != "arm" || x.Bitness != "64" ||
		x.TouchPoints != 5 || x.ColorDepth != 24 || x.Language != "zh-CN" || x.Timezone != "Asia/Shanghai" ||
		x.Network != "wifi" || x.Battery == nil || *x.Battery != 87 || x.Charging == nil || *x.Charging ||
		x.DarkMode == nil || !*x.DarkMode || x.Browser != "Chrome" || x.ReportedAt == 0 {
		t.Fatalf("扩展信息未完整入库: %+v", x)
	}

	// 第二次从微信打开:拿不到内存/电量,带了越界的核数;旧的内存、电量应保留,越界值丢弃,浏览器更新为微信
	wechatUA := uaAndroidChrome + " MicroMessenger/8.0.49.2600(0x28003133)"
	if rec := f.report(d.Token, wechatUA, `{"model":"23127PN0CC","cpuCores":9999,"battery":5}`); rec.Code != http.StatusOK {
		t.Fatalf("二次上报失败: %d", rec.Code)
	}
	x = f.device(t, d.ID).Details
	if x.CPUCores != 8 || x.MemoryGB != 8 || x.Battery == nil || *x.Battery != 87 || x.InApp != "微信" {
		t.Fatalf("合并规则不对: %+v", x)
	}

	// 经本机反代、转发头是容器地址,应识别为经本机节点
	req := httptest.NewRequest(http.MethodPost, MobileSubscriptionPrefix+d.Token+"/report", strings.NewReader(`{}`))
	req.Header.Set("User-Agent", uaAndroidChrome)
	req.RemoteAddr = "127.0.0.1:1234"
	req.Header.Set("X-Forwarded-For", "172.18.0.2")
	rec := httptest.NewRecorder()
	f.public.ServeHTTP(rec, req)
	if got := f.device(t, d.ID); got.LastIP != "172.18.0.2" || got.LastIPVia != "local-proxy" {
		t.Fatalf("来源 IP 分类不对: ip=%q via=%q", got.LastIP, got.LastIPVia)
	}
}

// HarmonyOS NEXT (OpenHarmony) 浏览器登记 + iOS V2Box 严格模式直连导入回归测试。
func TestMobileHarmonyOSAndV2BoxStrictMode(t *testing.T) {
	f := newMobileDevFixture(t)
	ctx := context.Background()

	// 开启严格模式：裸链/短链被 403 拦截，但手机专属 /api/mobile/sub/<token> 必须放行
	if _, err := f.repo.SetUserSubscriptionPolicy(ctx, storage.UserSubscriptionPolicy{
		Username:        "boss",
		SubAuthMode:     storage.SubAuthModeStrict,
		MaxDevices:      10,
		MaxIPs24h:       3,
		AutoBlockExcess: true,
	}); err != nil {
		t.Fatalf("设置严格模式失败: %v", err)
	}

	// 1. 华为鸿蒙微信 UA 应识别为 harmonyos 手机而非电脑
	uaHarmonyWeChat := "Mozilla/5.0 (Phone; OpenHarmony 7.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36 ArkWeb/7.0.0.40 Mobile MicroMessenger/8.0.24.51(0xf3801833) WeChat/arm64"
	if got := uaMobilePlatform(uaHarmonyWeChat); got != "harmonyos" {
		t.Fatalf("OpenHarmony UA 应识别为 harmonyos, 得到 %q", got)
	}
	if _, osVer := parseMobileUA(uaHarmonyWeChat); osVer != "7.0" {
		t.Fatalf("OpenHarmony 系统版本解析错误: got=%q want=7.0", osVer)
	}
	if !isBrowserUA(uaHarmonyWeChat) {
		t.Fatal("OpenHarmony 微信 UA 应走登记页分支")
	}

	hDev := f.create(t, `{"fid":`+itoa(f.fid)+`,"mode":"pair"}`)
	page := f.get(hDev.Token, "", uaHarmonyWeChat)
	if page.Code != http.StatusOK || strings.Contains(page.Body.String(), "电脑浏览器打开不会登记设备") {
		t.Fatalf("鸿蒙手机打开登记页不应被当成电脑: code=%d body=%.240s", page.Code, page.Body.String())
	}
	if !strings.Contains(page.Body.String(), "V2Box") {
		t.Fatalf("登记页应包含 V2Box 一键导入项")
	}
	rep := f.report(hDev.Token, uaHarmonyWeChat, `{"screen":"412x915@3"}`)
	if rep.Code != http.StatusOK {
		t.Fatalf("鸿蒙手机上报应成功, 得到 %d: %s", rep.Code, rep.Body.String())
	}
	gotH := f.device(t, hDev.ID)
	if gotH.Status != storage.MobileStatusActive || gotH.Platform != "harmonyos" || gotH.OSVersion != "7.0" || gotH.Label != "HarmonyOS 7.0" {
		t.Fatalf("鸿蒙手机入库状态不对: %+v", gotH)
	}

	// 2. iOS V2Box 直接粘贴手机专属链接：即使账号开启严格模式，也应 200 返回订阅并完成认领
	uaV2BoxIOS := "V2Box 10.2.0/iOS 27.2.1"
	if isBrowserUA(uaV2BoxIOS) {
		t.Fatal("V2Box UA 不应被当成浏览器")
	}
	vDev := f.create(t, `{"fid":`+itoa(f.fid)+`,"mode":"pair"}`)
	sub := f.get(vDev.Token, "", uaV2BoxIOS)
	if sub.Code != http.StatusOK || strings.HasPrefix(sub.Header().Get("Content-Type"), "text/html") || sub.Body.Len() == 0 {
		t.Fatalf("严格模式下 V2Box 使用手机专属链接应 200 返回订阅, 得到 %d %s %s", sub.Code, sub.Header().Get("Content-Type"), sub.Body.String())
	}
	gotV := f.device(t, vDev.ID)
	if gotV.Status != storage.MobileStatusActive || gotV.Platform != "ios" || gotV.Client != "v2box" || gotV.OSVersion != "27.2.1" || gotV.PullCount != 1 {
		t.Fatalf("V2Box 认领信息不对: %+v", gotV)
	}

	// 3. iOS 27 Safari UA 冻结 OS 18_7，应从 Version/27.2 还原真实版本并包含 iPhone 18 Pro 候选
	uaIOS27Safari := "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1"
	if _, ver := parseMobileUA(uaIOS27Safari); ver != "27.2" {
		t.Fatalf("iOS 27 Safari 应还原为 27.2, 得到 %q", ver)
	}
	if rep := f.report(vDev.Token, uaIOS27Safari, `{"screen":"402x874@3"}`); rep.Code != http.StatusOK {
		t.Fatalf("iOS 27 Safari 补报机型失败: %d %s", rep.Code, rep.Body.String())
	}
	gotV2 := f.device(t, vDev.ID)
	// V2Box 先上报了更精确的 27.2.1，不应被 Safari 27.2 降级；候选应包含 iPhone 18 Pro
	if gotV2.OSVersion != "27.2.1" || !strings.Contains(gotV2.Details.Product, "18 Pro") {
		t.Fatalf("iOS 27 版本与机型候选不对: os=%q product=%q cands=%v", gotV2.OSVersion, gotV2.Details.Product, gotV2.Details.ProductCandidates)
	}
}
