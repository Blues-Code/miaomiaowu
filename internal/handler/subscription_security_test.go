package handler

import (
	"context"
	"encoding/json"
	"fmt"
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

func setupSubSecurityFixture(t *testing.T) (*storage.TrafficRepository, *auth.TokenStore, string, string, int64) {
	t.Helper()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "traffic.db")
	repo, err := storage.NewTrafficRepository(dbPath)
	if err != nil {
		t.Fatalf("new repo: %v", err)
	}
	t.Cleanup(func() { _ = repo.Close() })

	if err := repo.CreateUser(context.Background(), "alice", "alice@example.com", "Alice", "hash", storage.RoleUser, ""); err != nil {
		t.Fatalf("create user: %v", err)
	}
	subDir := filepath.Join(dir, "subscribes")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatalf("mkdir subscribes: %v", err)
	}
	sampleYAML := `proxies:
  - name: SmartRealm-alice
    type: vless
    server: 198.51.100.10
    port: 443
    uuid: 11111111-1111-1111-1111-111111111111
  - name: Airport-HK-01
    type: vless
    server: hk.example.net
    port: 443
    uuid: 22222222-2222-2222-2222-222222222222
proxy-groups:
  - name: PROXY
    type: select
    proxies:
      - SmartRealm-alice
      - Airport-HK-01
rules:
  - MATCH,PROXY
`
	if err := os.WriteFile(filepath.Join(subDir, "alice.yaml"), []byte(sampleYAML), 0o644); err != nil {
		t.Fatalf("write yaml: %v", err)
	}
	sf, err := repo.CreateSubscribeFile(context.Background(), storage.SubscribeFile{
		Name:                "Alice Sub",
		Filename:            "alice.yaml",
		Type:                storage.SubscribeTypeCreate,
		AutoSyncCustomRules: false,
	})
	if err != nil {
		t.Fatalf("create subscribe file: %v", err)
	}
	if err := repo.SetUserSubscriptions(context.Background(), "alice", []int64{sf.ID}); err != nil {
		t.Fatalf("assign sub: %v", err)
	}
	tok, err := repo.GetOrCreateUserToken(context.Background(), "alice")
	if err != nil {
		t.Fatalf("user token: %v", err)
	}
	return repo, auth.NewTokenStore(time.Hour), subDir, tok, sf.ID
}

func TestVisitIPResolvesBehindDockerBridge(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/api/clash/subscribe", nil)
	req.RemoteAddr = "172.19.0.1:54321"
	req.Header.Set("X-Real-IP", "203.0.113.45")
	if got := GetClientIP(req); got != "203.0.113.45" {
		t.Fatalf("expected 203.0.113.45 behind docker bridge, got %q", got)
	}

	req2 := httptest.NewRequest(http.MethodGet, "/api/clash/subscribe", nil)
	req2.RemoteAddr = "198.51.100.7:12345"
	req2.Header.Set("X-Real-IP", "1.2.3.4") // untrusted public peer must NOT spoof X-Real-IP
	if got := GetClientIP(req2); got != "198.51.100.7" {
		t.Fatalf("expected direct public peer IP, got %q", got)
	}
}

func TestStrictModeBlocksNakedAllowsSignedDesktopAndMobile(t *testing.T) {
	repo, tokens, subDir, userTok, fid := setupSubSecurityFixture(t)
	ep := NewSubscriptionEndpoint(tokens, repo, subDir)

	secret := "test-device-sub-secret-xyz"
	t.Setenv("SMARTREALM_DEVICE_SUB_SECRET", secret)
	regPath := filepath.Join(t.TempDir(), "devices.json")
	t.Setenv("SMARTREALM_DEVICES_FILE", regPath)
	regData := fmt.Sprintf(`{"dev-mac-1":{"fid":"%d","label":"Alice MacBook","owner":"alice","os":"darwin"}}`, fid)
	if err := os.WriteFile(regPath, []byte(regData), 0o600); err != nil {
		t.Fatalf("write registry: %v", err)
	}

	// Switch alice to strict mode
	if _, err := repo.SetUserSubscriptionPolicy(context.Background(), storage.UserSubscriptionPolicy{
		Username:    "alice",
		SubAuthMode: storage.SubAuthModeStrict,
		MaxDevices:  3,
		MaxIPs24h:   2,
	}); err != nil {
		t.Fatalf("set policy: %v", err)
	}

	// 1. Naked user token link MUST be blocked with 403 and logged as blocked_strict
	reqNaked := httptest.NewRequest(http.MethodGet, "/api/clash/subscribe?filename=alice.yaml&token="+userTok, nil)
	reqNaked.RemoteAddr = "172.19.0.1:40001"
	reqNaked.Header.Set("X-Real-IP", "203.0.113.99")
	reqNaked.Header.Set("User-Agent", "ClashMeta/1.18")
	recNaked := httptest.NewRecorder()
	ep.ServeHTTP(recNaked, reqNaked)
	if recNaked.Code != http.StatusForbidden {
		t.Fatalf("expected 403 in strict mode for naked token, got %d: %s", recNaked.Code, recNaked.Body.String())
	}

	// 2. Signed desktop device URL MUST succeed even in strict mode!
	exp := time.Now().Unix() + 600
	fidStr := fmt.Sprintf("%d", fid)
	sig := SignDesktopDeviceSubParams([]byte(secret), "dev-mac-1", fidStr, "alice", exp)
	devURL := fmt.Sprintf("/api/clash/subscribe?filename=alice.yaml&dev=dev-mac-1&fid=%s&user=alice&exp=%d&sig=%s", fidStr, exp, sig)
	reqDev := httptest.NewRequest(http.MethodGet, devURL, nil)
	reqDev.RemoteAddr = "172.19.0.1:40002"
	reqDev.Header.Set("X-Real-IP", "203.0.113.10")
	reqDev.Header.Set("User-Agent", "CloudRealm-Agent/2.3.1")
	recDev := httptest.NewRecorder()
	ep.ServeHTTP(recDev, reqDev)
	if recDev.Code != http.StatusOK {
		t.Fatalf("expected 200 for signed desktop device in strict mode, got %d: %s", recDev.Code, recDev.Body.String())
	}

	// 3. Revoke dev-mac-1 in devices.json -> same signed URL must be immediately rejected with 403!
	if err := os.WriteFile(regPath, []byte(`{}`), 0o600); err != nil {
		t.Fatalf("clear registry: %v", err)
	}
	recRevoked := httptest.NewRecorder()
	ep.ServeHTTP(recRevoked, reqDev)
	if recRevoked.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for revoked desktop device, got %d", recRevoked.Code)
	}

	// 4. Temporary naked allow window allows naked pull until expiry!
	if _, err := repo.SetUserSubscriptionPolicy(context.Background(), storage.UserSubscriptionPolicy{
		Username:        "alice",
		SubAuthMode:     storage.SubAuthModeStrict,
		MaxDevices:      3,
		MaxIPs24h:       2,
		NakedAllowUntil: time.Now().Unix() + 600,
	}); err != nil {
		t.Fatalf("set temp allow: %v", err)
	}
	recTemp := httptest.NewRecorder()
	ep.ServeHTTP(recTemp, reqNaked)
	if recTemp.Code != http.StatusOK {
		t.Fatalf("expected 200 during temporary naked allow window, got %d", recTemp.Code)
	}

	// Verify visits recorded with real public IP, authKind, and status
	visits, err := repo.SubscriptionVisits(context.Background())
	if err != nil {
		t.Fatalf("list visits: %v", err)
	}
	var sawBlocked, sawDesktop bool
	for _, v := range visits {
		if v.Status == "blocked_strict" && v.IP == "203.0.113.99" {
			sawBlocked = true
		}
		if v.AuthKind == "desktop_device" && v.DeviceID == "dev-mac-1" && v.DeviceLabel == "Alice MacBook" && v.IP == "203.0.113.10" {
			sawDesktop = true
		}
	}
	if !sawBlocked || !sawDesktop {
		b, _ := json.Marshal(visits)
		t.Fatalf("expected both blocked_strict and desktop_device visits, got %s", string(b))
	}
}

func TestMonitoredModeMultiIPAutoBlock(t *testing.T) {
	repo, tokens, subDir, userTok, _ := setupSubSecurityFixture(t)
	ep := NewSubscriptionEndpoint(tokens, repo, subDir)

	if _, err := repo.SetUserSubscriptionPolicy(context.Background(), storage.UserSubscriptionPolicy{
		Username:        "alice",
		SubAuthMode:     storage.SubAuthModeMonitored,
		MaxDevices:      5,
		MaxIPs24h:       2,
		AutoBlockExcess: true,
	}); err != nil {
		t.Fatalf("set policy: %v", err)
	}

	pullFrom := func(ip string) int {
		req := httptest.NewRequest(http.MethodGet, "/api/clash/subscribe?filename=alice.yaml&token="+userTok, nil)
		req.RemoteAddr = "172.19.0.1:50000"
		req.Header.Set("X-Real-IP", ip)
		req.Header.Set("User-Agent", "ClashMeta/1.18")
		rec := httptest.NewRecorder()
		ep.ServeHTTP(rec, req)
		return rec.Code
	}

	if code := pullFrom("198.51.100.1"); code != http.StatusOK {
		t.Fatalf("1st IP should pass, got %d", code)
	}
	if code := pullFrom("198.51.100.2"); code != http.StatusOK {
		t.Fatalf("2nd IP should pass, got %d", code)
	}
	if code := pullFrom("198.51.100.1"); code != http.StatusOK {
		t.Fatalf("repeat of 1st IP should still pass, got %d", code)
	}
	if code := pullFrom("198.51.100.3"); code != http.StatusForbidden {
		t.Fatalf("3rd distinct IP should be blocked (limit 2), got %d", code)
	}
}

func TestApplyDeviceCredentialOverrideOnlyTouchesLandingProxy(t *testing.T) {
	t.Setenv("SMARTREALM_EXIT_IP", "198.51.100.10")
	in := []byte(`proxies:
  - name: SmartRealm-alice
    type: vless
    server: 198.51.100.10
    port: 443
    uuid: 11111111-1111-1111-1111-111111111111
  - name: Airport-HK-01
    type: vless
    server: hk.example.net
    port: 443
    uuid: 22222222-2222-2222-2222-222222222222
`)
	out := string(applyDeviceCredentialOverride(in, "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"))
	if !strings.Contains(out, "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee") {
		t.Fatalf("expected landing proxy uuid to be overridden, got:\n%s", out)
	}
	if strings.Contains(out, "11111111-1111-1111-1111-111111111111") {
		t.Fatalf("old landing proxy uuid should be replaced, got:\n%s", out)
	}
	if !strings.Contains(out, "22222222-2222-2222-2222-222222222222") {
		t.Fatalf("airport proxy uuid must NOT be modified, got:\n%s", out)
	}
}

func TestMobileDeviceCreationEnforcesMaxDevicesQuota(t *testing.T) {
	repo, _, _, _, fid := setupSubSecurityFixture(t)
	regPath := filepath.Join(t.TempDir(), "devices.json")
	t.Setenv("SMARTREALM_DEVICES_FILE", regPath)
	// Alice already has 1 enrolled desktop device
	if err := os.WriteFile(regPath, []byte(fmt.Sprintf(`{"desk-1":{"fid":"%d","owner":"alice"}}`, fid)), 0o600); err != nil {
		t.Fatalf("write reg: %v", err)
	}
	if _, err := repo.SetUserSubscriptionPolicy(context.Background(), storage.UserSubscriptionPolicy{
		Username:    "alice",
		SubAuthMode: storage.SubAuthModeStrict,
		MaxDevices:  2, // 1 desktop + max 1 mobile
		MaxIPs24h:   3,
	}); err != nil {
		t.Fatalf("set policy: %v", err)
	}

	h := NewMobileDevicesUserHandler(repo)
	createOne := func(label string) int {
		body := fmt.Sprintf(`{"fid":%d,"mode":"manual","label":"%s","platform":"ios"}`, fid, label)
		req := httptest.NewRequest(http.MethodPost, MobileDevicesUserPrefix, strings.NewReader(body))
		req = req.WithContext(auth.ContextWithUsername(req.Context(), "alice"))
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec.Code
	}
	if code := createOne("iPhone 1"); code != http.StatusCreated {
		t.Fatalf("expected 1st mobile (total 2/2) to succeed, got %d", code)
	}
	if code := createOne("iPhone 2"); code != http.StatusForbidden {
		t.Fatalf("expected 2nd mobile (total 3/2) to be rejected by quota, got %d", code)
	}
}

func writeDesktopRegistry(t *testing.T, raw string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "devices.json")
	if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
		t.Fatalf("write registry: %v", err)
	}
	t.Setenv("SMARTREALM_DEVICES_FILE", path)
}

func TestDesktopDevicesFollowRegisteredOwner(t *testing.T) {
	repo, _, _, _, fid := setupSubSecurityFixture(t)
	ctx := context.Background()
	if err := repo.CreateUser(ctx, "boss", "", "", "x", storage.RoleAdmin, ""); err != nil {
		t.Fatal(err)
	}
	if err := repo.RenameUser(ctx, "alice", "alice2"); err != nil {
		t.Fatal(err)
	}
	writeDesktopRegistry(t, fmt.Sprintf(`{
		"by-owner":{"fid":"%[1]d","owner":"alice"},
		"by-admin":{"fid":"%[1]d","owner":"boss"},
		"no-owner":{"fid":"%[1]d"},
		"unknown":{"fid":"999999"}}`, fid))

	got := desktopDevicesByUser(ctx, repo)
	if len(got["alice2"]) != 2 || len(got["boss"]) != 1 || len(got) != 2 {
		t.Fatalf("unexpected attribution: %v", got)
	}

	// 订阅再分给第二个普通用户后,没有归属记录的设备不再算到任何人头上。
	if err := repo.CreateUser(ctx, "bob", "", "", "x", storage.RoleUser, ""); err != nil {
		t.Fatal(err)
	}
	if err := repo.AssignSubscriptionToUser(ctx, "bob", fid); err != nil {
		t.Fatal(err)
	}
	if got = desktopDevicesByUser(ctx, repo); len(got["alice2"]) != 1 || len(got["bob"]) != 0 {
		t.Fatalf("shared subscription must not attribute ownerless device: %v", got)
	}
}

func TestAdminIsExemptFromDeviceQuota(t *testing.T) {
	repo, _, _, _, fid := setupSubSecurityFixture(t)
	ctx := context.Background()
	if err := repo.CreateUser(ctx, "boss", "", "", "x", storage.RoleAdmin, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.SetUserSubscriptionPolicy(ctx, storage.UserSubscriptionPolicy{Username: "boss", MaxDevices: 1, MaxIPs24h: 3}); err != nil {
		t.Fatal(err)
	}
	writeDesktopRegistry(t, fmt.Sprintf(`{"d1":{"fid":"%[1]d","owner":"boss"},"d2":{"fid":"%[1]d","owner":"boss"}}`, fid))
	body := fmt.Sprintf(`{"fid":%d,"mode":"manual","label":"iPhone","platform":"ios","owner":"boss"}`, fid)
	req := httptest.NewRequest(http.MethodPost, MobileDevicesAdminPrefix, strings.NewReader(body))
	req = req.WithContext(auth.ContextWithUsername(req.Context(), "boss"))
	rec := httptest.NewRecorder()
	NewMobileDevicesAdminHandler(repo).ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("admin must not hit the device quota, got %d: %s", rec.Code, rec.Body.String())
	}
}

// 删除账号不清理桌面登记表,名下还有电脑的名字不能再分配,否则新账号会接手这些电脑。
func TestUsernameWithDesktopDevicesCannotBeReassigned(t *testing.T) {
	repo, tokens, _, _, _ := setupSubSecurityFixture(t)
	ctx := context.Background()
	create := func(name string) int {
		rec := httptest.NewRecorder()
		NewUserCreateHandler(repo).ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/", strings.NewReader(fmt.Sprintf(`{"username":%q}`, name))))
		return rec.Code
	}
	rename := func(from, to string) int {
		req := httptest.NewRequest(http.MethodPut, "/", strings.NewReader(fmt.Sprintf(`{"username":%q}`, to)))
		rec := httptest.NewRecorder()
		NewUserSettingsHandler(repo, tokens).ServeHTTP(rec, req.WithContext(auth.ContextWithUsername(req.Context(), from)))
		return rec.Code
	}
	writeDesktopRegistry(t, `{"d1":{"fid":"1","owner":"ghost"},"d2":{"fid":"1","owner":"alice"}}`)

	if code := create("ghost"); code != http.StatusConflict {
		t.Fatalf("create: expected 409, got %d", code)
	}
	if code := rename("alice", "ghost"); code != http.StatusConflict {
		t.Fatalf("rename: expected 409, got %d", code)
	}
	// 自己的旧名仍可改回。
	if code := rename("alice", "alice2"); code != http.StatusOK {
		t.Fatalf("rename away: got %d", code)
	}
	if code := rename("alice2", "alice"); code != http.StatusOK {
		t.Fatalf("rename back: got %d", code)
	}
	writeDesktopRegistry(t, `{}`)
	if code := create("ghost"); code != http.StatusOK && code != http.StatusCreated {
		t.Fatalf("create after revoke: got %d", code)
	}
	if _, err := repo.GetUser(ctx, "ghost"); err != nil {
		t.Fatal(err)
	}
}
