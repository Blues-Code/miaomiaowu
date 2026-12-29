package handler

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/storage"
)

const (
	sharedLandingUUID = "11111111-1111-1111-1111-111111111111"
	airportUUID       = "22222222-2222-2222-2222-222222222222"
	deviceUUID        = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
)

// newPhone 登记一台归 alice 的手机。xuiUUID 由 Python 侧直接写库,这里照做。
func newPhone(t *testing.T, repo *storage.TrafficRepository, subDir string, fid int64, xuiUUID string) storage.MobileDevice {
	t.Helper()
	d, err := repo.CreateMobileDevice(context.Background(), storage.MobileDeviceCreate{FID: fid, Owner: "alice", Label: "手机", Platform: "ios"})
	if err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", filepath.Join(filepath.Dir(subDir), "traffic.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`UPDATE mobile_devices SET xui_uuid = ? WHERE id = ?`, xuiUUID, d.ID); err != nil {
		t.Fatal(err)
	}
	return d
}

func phoneGet(repo *storage.TrafficRepository, subDir, token, query, ua string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodGet, "https://panel.example"+MobileSubscriptionPrefix+token+query, nil)
	r.Header.Set("User-Agent", ua)
	r.RemoteAddr = "203.0.113.77:40000"
	w := httptest.NewRecorder()
	NewMobileSubscriptionHandler(repo, NewSubscriptionHandlerConcrete(repo, subDir), nil).ServeHTTP(w, r)
	return w
}

// 吊销手机靠的是它自己的落地 UUID。任何客户端格式里出现共享 UUID,都意味着吊销后仍能连接。
func TestPhoneGetsOwnCredentialInEveryFormat(t *testing.T) {
	repo, _, subDir, _, fid := setupSubSecurityFixture(t)
	phone := newPhone(t, repo, subDir, fid, deviceUUID)
	for _, format := range []string{"clash", "clashmeta", "clash-to-shadowrocket", "shadowrocket", "sing-box", "loon", "clash-to-loon", "qx", "surge", "clash-to-surge", "surfboard", "v2ray", "uri", "stash", "egern"} {
		t.Run(format, func(t *testing.T) {
			w := phoneGet(repo, subDir, phone.Token, "?t="+format, "SomeClient/1.0")
			if w.Code != http.StatusOK {
				t.Fatalf("状态码 %d: %s", w.Code, w.Body.String())
			}
			body := w.Body.String()
			if raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(body)); err == nil {
				body = string(raw)
			}
			if strings.Contains(body, sharedLandingUUID) {
				t.Fatalf("下发了共享 UUID:\n%s", body)
			}
			// 部分格式(surge / surfboard)不支持 vless,节点会整个被去掉;其余格式必须带设备自己的 UUID。
			if strings.Contains(body, "198.51.100.10") && !strings.Contains(body, deviceUUID) {
				t.Fatalf("缺少设备专属 UUID:\n%s", body)
			}
			if strings.Contains(body, "hk.example.net") && !strings.Contains(body, airportUUID) {
				t.Fatalf("机场节点的 UUID 不应被改:\n%s", body)
			}
			switch format {
			case "clash", "clash-to-shadowrocket", "sing-box", "loon", "v2ray", "uri":
				if !strings.Contains(body, deviceUUID) {
					t.Fatalf("落地节点缺失:\n%s", body)
				}
			}
		})
	}
}

func createLandingNodes(t *testing.T, repo *storage.TrafficRepository) {
	t.Helper()
	ctx := context.Background()
	if err := repo.CreateUser(ctx, "boss", "", "", "h", storage.RoleAdmin, ""); err != nil {
		t.Fatal(err)
	}
	for name, cfg := range map[string]string{
		"SmartRealm-alice": `{"name":"SmartRealm-alice","type":"vless","server":"198.51.100.10","port":443,"uuid":"` + sharedLandingUUID + `","tls":true}`,
		"Airport-HK-01":    `{"name":"Airport-HK-01","type":"vless","server":"hk.example.net","port":443,"uuid":"` + airportUUID + `","tls":true}`,
	} {
		if _, err := repo.CreateNode(ctx, storage.Node{Username: "boss", NodeName: name, Protocol: "vless", ParsedConfig: "{}", ClashConfig: cfg, Enabled: true}); err != nil {
			t.Fatal(err)
		}
	}
}

func TestRawOutputUsesDeviceCredential(t *testing.T) {
	links := "vless://" + sharedLandingUUID + "@198.51.100.10:443#landing\nvless://" + airportUUID + "@hk.example.net:443#hk\n"
	for name, content := range map[string]string{
		"链接列表":   links,
		"base64": base64.StdEncoding.EncodeToString([]byte(links)),
		"yaml":   "proxies:\n  - {name: SmartRealm-x, type: vless, server: 198.51.100.10, port: 443, uuid: " + sharedLandingUUID + "}\n# " + airportUUID + "\n",
	} {
		t.Run(name, func(t *testing.T) {
			repo, _, subDir, _, fid := setupSubSecurityFixture(t)
			createLandingNodes(t, repo)
			phone := newPhone(t, repo, subDir, fid, deviceUUID)
			file, err := repo.GetSubscribeFileByID(context.Background(), fid)
			if err != nil {
				t.Fatal(err)
			}
			file.RawOutput = true
			if _, err := repo.UpdateSubscribeFile(context.Background(), file); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(subDir, "alice.yaml"), []byte(content), 0o600); err != nil {
				t.Fatal(err)
			}
			body := phoneGet(repo, subDir, phone.Token, "", "SomeClient/1.0").Body.String()
			if raw, err := base64.StdEncoding.DecodeString(body); err == nil {
				body = string(raw)
			}
			if strings.Contains(body, sharedLandingUUID) || !strings.Contains(body, deviceUUID) {
				t.Fatalf("原始输出没有换成设备凭证:\n%s", body)
			}
			if name != "yaml" && !strings.Contains(body, airportUUID) {
				t.Fatalf("机场 UUID 不应改变:\n%s", body)
			}
		})
	}
}

func TestTemplateOutputUsesDeviceCredential(t *testing.T) {
	repo, _, subDir, _, _ := setupSubSecurityFixture(t)
	createLandingNodes(t, repo)
	t.Chdir(t.TempDir())
	if err := os.Mkdir("rule_templates", 0o755); err != nil {
		t.Fatal(err)
	}
	h := NewSubscriptionHandlerConcrete(repo, subDir)
	ctx := withSubAuthInfo(context.Background(), subAuthInfo{AuthKind: "mobile_device", XuiUUID: deviceUUID})
	for name, tpl := range map[string]string{
		"a.lcf":  "[Proxy]\n\n[Rule]\nFINAL,DIRECT\n",
		"a.qx":   "[server_local]\n\n[filter_local]\nfinal, direct\n",
		"a.json": `{"outbounds":[{"type":"direct","tag":"direct"}]}`,
		"a.yaml": "proxies:\nproxy-groups:\n  - name: PROXY\n    type: select\n    include-all-proxies: true\nrules:\n  - MATCH,PROXY\n",
	} {
		t.Run(name, func(t *testing.T) {
			if err := os.WriteFile(filepath.Join("rule_templates", name), []byte(tpl), 0o600); err != nil {
				t.Fatal(err)
			}
			out, err := h.generateFromTemplate(ctx, "alice", storage.SubscribeFile{Name: "t", TemplateFilename: name})
			if err != nil {
				t.Fatal(err)
			}
			if body := string(out); strings.Contains(body, sharedLandingUUID) || !strings.Contains(body, deviceUUID) || !strings.Contains(body, airportUUID) {
				t.Fatalf("模板直出的凭证不对:\n%s", body)
			}
		})
	}
}

// Xray 输出要按手机的公网入口去找最优节点,不带 IP 时 lookupBest 直接放弃。
func TestXrayOutputLooksUpBestNodeByClientIP(t *testing.T) {
	repo, _, subDir, _, fid := setupSubSecurityFixture(t)
	yamlText := `proxies:
  - {name: HK-01, type: ss, server: hk1.example.net, port: 443, cipher: aes-128-gcm, password: p}
  - {name: HK-02, type: ss, server: hk2.example.net, port: 443, cipher: aes-128-gcm, password: p}
  - {name: HK-01 → SmartRealm, type: vless, server: 198.51.100.10, port: 443, uuid: ` + sharedLandingUUID + `, dialer-proxy: HK-01}
  - {name: HK-02 → SmartRealm, type: vless, server: 198.51.100.10, port: 443, uuid: ` + sharedLandingUUID + `, dialer-proxy: HK-02}
proxy-groups:
  - {name: PROXY, type: select, proxies: [HK-01 → SmartRealm, HK-02 → SmartRealm]}
rules:
  - MATCH,PROXY
`
	if err := os.WriteFile(filepath.Join(subDir, "alice.yaml"), []byte(yamlText), 0o600); err != nil {
		t.Fatal(err)
	}
	phone := newPhone(t, repo, subDir, fid, deviceUUID)
	old := bestHTTP
	defer func() { bestHTTP = old }()
	asked := ""
	bestHTTP = &http.Client{Transport: followProbe(func(r *http.Request) (*http.Response, error) {
		var req struct{ IP string }
		_ = json.NewDecoder(r.Body).Decode(&req)
		asked = req.IP
		return &http.Response{StatusCode: http.StatusNotFound, Body: io.NopCloser(strings.NewReader("{}"))}, nil
	})}
	w := phoneGet(repo, subDir, phone.Token, "", "v2rayNG/1.9.0")
	if w.Code != http.StatusOK || !strings.HasPrefix(w.Header().Get("Content-Type"), "application/json") {
		t.Fatalf("应返回 Xray JSON: %d %s", w.Code, w.Header().Get("Content-Type"))
	}
	if asked != "203.0.113.77" {
		t.Fatalf("查询最优节点用的 IP = %q", asked)
	}
	if body := w.Body.String(); strings.Contains(body, sharedLandingUUID) || !strings.Contains(body, deviceUUID) {
		t.Fatalf("Xray 输出没有换成设备凭证:\n%s", body)
	}
}

func TestCancelPendingEndpoint(t *testing.T) {
	f := newMobileDevFixture(t)
	if err := f.repo.CreateUser(context.Background(), "alice", "", "", "h", storage.RoleUser, ""); err != nil {
		t.Fatal(err)
	}
	pair := func() storage.MobileDevice {
		return f.create(t, `{"fid":`+itoa(f.fid)+`,"mode":"pair"}`)
	}
	cancel := func(id string) string {
		t.Helper()
		rec := f.adminDo(http.MethodPost, MobileDevicesAdminPrefix+"/"+id+"/cancel-pending", "")
		if rec.Code != http.StatusOK {
			t.Fatalf("状态码 %d: %s", rec.Code, rec.Body.String())
		}
		return strings.TrimSpace(rec.Body.String())
	}

	// 对话框关闭前手机刚好扫码成功:清理请求不能吊销它。
	claimed := pair()
	if rec := f.report(claimed.Token, "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1", `{}`); rec.Code != http.StatusOK {
		t.Fatalf("登记失败: %d %s", rec.Code, rec.Body.String())
	}
	if got := cancel(claimed.ID); got != `{"cancelled":false}` {
		t.Fatalf("已登记的手机: %s", got)
	}
	if rec := f.get(claimed.Token, "", "clash.meta"); rec.Code != http.StatusOK {
		t.Fatalf("已登记的手机应继续可用: %d", rec.Code)
	}

	p := pair()
	// 普通用户不能取消别人的配对码。
	r := httptest.NewRequest(http.MethodPost, MobileDevicesUserPrefix+"/"+p.ID+"/cancel-pending", nil)
	rec := httptest.NewRecorder()
	NewMobileDevicesUserHandler(f.repo).ServeHTTP(rec, r.WithContext(auth.ContextWithUsername(r.Context(), "alice")))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("取消别人的配对码: %d", rec.Code)
	}
	if got := cancel(p.ID); got != `{"cancelled":true}` {
		t.Fatalf("待扫码记录: %s", got)
	}
	if rec := f.get(p.Token, "", "clash.meta"); rec.Code != http.StatusForbidden {
		t.Fatalf("取消后的链接: %d", rec.Code)
	}
}

func TestUsernameConflictMessages(t *testing.T) {
	repo := newMeshRepo(t, "alice", "bob")
	ctx := context.Background()
	if err := repo.RenameUser(ctx, "alice", "alicia"); err != nil {
		t.Fatal(err)
	}
	rename := NewUserSettingsHandler(repo, auth.NewTokenStore(time.Hour))
	create := NewUserCreateHandler(repo)
	for _, tc := range []struct{ name, msg string }{{"Alice", "已保留"}, {"ALICIA", "已存在"}} {
		body := `{"username":"` + tc.name + `","password":"Passw0rd!23"}`
		for what, h := range map[string]http.Handler{"改名": rename, "新建": create} {
			for _, method := range []string{http.MethodPut, http.MethodPost} {
				r := httptest.NewRequest(method, "/", strings.NewReader(body))
				rec := httptest.NewRecorder()
				h.ServeHTTP(rec, r.WithContext(auth.ContextWithUsername(ctx, "bob")))
				if rec.Code == http.StatusMethodNotAllowed {
					continue
				}
				if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), tc.msg) {
					t.Errorf("%s为 %s: %d %s", what, tc.name, rec.Code, rec.Body.String())
				}
			}
		}
	}
}

// 组网成员由固定映射决定:把名字改成能规范化成别人成员名的样子,看到的仍是自己的设备。
func TestMeshUserStaysIsolatedAfterRename(t *testing.T) {
	hs := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/user":
			_, _ = w.Write([]byte(`{"users":[{"id":"1","name":"wei"},{"id":"2","name":"lei"}]}`))
		case "/api/v1/node":
			_, _ = w.Write([]byte(`{"nodes":[{"id":"101","givenName":"wei-secret-mac","user":{"name":"wei"}},{"id":"202","givenName":"lei-mac","user":{"name":"lei"}}]}`))
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	defer hs.Close()
	t.Setenv("SMARTREALM_MESH_URL", hs.URL)
	t.Setenv("SMARTREALM_MESH_API_KEY", "test-key")
	repo := newMeshRepo(t, "wei", "lei")
	if err := repo.RenameUser(context.Background(), "lei", "wei_"); err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest(http.MethodGet, "/api/mesh/overview", nil)
	rec := httptest.NewRecorder()
	NewMeshUserHandler(repo).ServeHTTP(rec, r.WithContext(auth.ContextWithUsername(r.Context(), "wei_")))
	if rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), "wei-secret-mac") || !strings.Contains(rec.Body.String(), "lei-mac") {
		t.Fatalf("改名后看到了别人的设备: %d %s", rec.Code, rec.Body.String())
	}
}

func TestSilentModeAllowsPhoneHeartbeat(t *testing.T) {
	m := &SilentModeManager{repo: newMeshRepo(t)}
	if !m.isAllowedPath(MobilePingPrefix + "device-token") {
		t.Fatal("静默模式不能拦手机心跳")
	}
}
