package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// 即使内置了发布站，本地模式的账号操作、自动恢复和静默升级也不应联系它。
func TestLocalModeNeverContactsServer(t *testing.T) {
	useTempDataDir(t)
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		t.Errorf("访问了服务器：%s", r.URL)
	}))
	defer srv.Close()
	oldCN, oldSite, oldExit := cnEntryOrigin, siteOrigin, expectedExit
	t.Cleanup(func() { cnEntryOrigin, siteOrigin, expectedExit = oldCN, oldSite, oldExit })
	cnEntryOrigin, siteOrigin = srv.URL, srv.URL

	path := filepath.Join(t.TempDir(), "config.json")
	if err := createLocalConfig(path); err != nil {
		t.Fatal(err)
	}
	if err := createLocalConfig(path); err == nil {
		t.Fatal("已有设置时不应覆盖")
	}
	cfg, err := loadConfig(path)
	if err != nil {
		t.Fatal(err)
	}
	if o := cfg.detachOfficial(); o.site != srv.URL || o.cnEntry != srv.URL {
		t.Fatalf("登录要用的地址没保存下来: %+v", o)
	}
	cm := newCoreManager(path, cfg)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	for _, kind := range []string{"access", "peersRemote", "meshKey", "securitySync", "wait", "status"} {
		if _, _, err := cfg.signedPost(ctx, map[string]any{"kind": kind}, time.Second); err == nil {
			t.Errorf("%s 应直接失败", kind)
		}
	}
	if err := cm.Start(ctx); err == nil {
		t.Error("没有内核也没有订阅时启动应报错")
	}
	if err := cm.SyncSubscription(ctx, ""); err != errLocalNoSubscription {
		t.Errorf("应提示导入订阅，得到 %v", err)
	}
	_ = cm.SyncSecurityToCloud(ctx)
	if err := performHotUpgrade(ctx, cfg, "v99.0.0", true, nil); err != nil {
		t.Errorf("本地模式应忽略静默安装：%v", err)
	}
	if err := cm.PrepareCoreUpdate(ctx, false); err != nil {
		t.Errorf("未开启的后台检查应直接跳过：%v", err)
	}
	// 未配置发布站的构建既不能从账号地址下载，也不能把内置日志当成在线检查。
	offline := *cfg
	offline.localUpdateOrigins = nil
	if _, err := stageHotUpgrade(ctx, &offline, "v99.0.0"); err != errNoUpdateSource {
		t.Errorf("未配置更新源时不应下载：%v", err)
	}
	feed := &releaseFeed{origins: offline.updateOrigins()}
	if _, _, err := feed.check(ctx); err != errNoUpdateSource {
		t.Errorf("没有更新源应直接返回未配置，得到 %v", err)
	}
	if ok, _, _ := cm.RemoteServiceAllowed(); ok {
		t.Error("没填自建中转时远控不可用")
	}
	if ok, _, _ := cm.MeshServiceAllowed(); ok {
		t.Error("没填自建 Headscale 时组网不可用")
	}
	if snap := cm.ProfilesSnapshot(); !snap.LocalOnly || len(snap.Profiles) != 0 {
		t.Errorf("本地模式不应列出官方订阅: %+v", snap)
	}
	if err := cm.SetLocalRules(ctx, []LocalRule{{Kind: "domain", Value: "a.example", Target: "direct"}}, []string{"openai"}); err != nil {
		t.Errorf("没有订阅、没有网络也应能保存规则: %v", err)
	}
	if hits.Load() != 0 {
		t.Fatalf("共 %d 次请求", hits.Load())
	}
}

// 从本地模式登录后，用户自己的订阅和规则还在，身份换成登记得到的。
func TestSignInFromLocalModeKeepsSettings(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.json")
	if err := createLocalConfig(path); err != nil {
		t.Fatal(err)
	}
	cfg, _ := loadConfig(path)
	cfg.CustomProfiles = []SubscriptionProfile{{ID: "custom-1", LocalExit: &LocalExitConfig{Enabled: true, Node: "HOME"}}}
	cfg.ActiveProfileID = "custom-1"
	cfg.DirectDomains = []string{"corp.example"}
	if err := saveConfig(path, cfg); err != nil {
		t.Fatal(err)
	}
	got := keepLocalSettings(path, &AgentConfig{Server: "https://s.example", DeviceID: "new", PrivateKey: "k", FID: "f"})
	if got.LocalOnly || got.Server != "https://s.example" || got.DeviceID != "new" || got.PrivateKey != "k" {
		t.Fatalf("身份没换: %+v", got)
	}
	if len(got.CustomProfiles) != 1 || got.CustomProfiles[0].LocalExit == nil || len(got.DirectDomains) != 1 || got.ActiveProfileID != "" {
		t.Fatalf("本地设置丢了: %+v", got)
	}
}

func TestBundledCoreFileStaysInsideLimits(t *testing.T) {
	p := filepath.Join(t.TempDir(), "x")
	if err := os.WriteFile(p, []byte("12345"), 0o600); err != nil {
		t.Fatal(err)
	}
	if raw, err := fetchCoreFile(context.Background(), nil, bundledCorePrefix+p, 5); err != nil || string(raw) != "12345" {
		t.Fatalf("%q %v", raw, err)
	}
	if _, err := fetchCoreFile(context.Background(), nil, bundledCorePrefix+p, 4); err == nil || !strings.Contains(err.Error(), "大小") {
		t.Fatalf("超过上限应拒绝: %v", err)
	}
}
