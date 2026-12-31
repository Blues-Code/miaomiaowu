package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

func TestUpdateSourceOwnership(t *testing.T) {
	const primary = "https://account.example.com"
	const mirror = "https://mirror.example.com"
	const own = "https://own.example.org"
	const independent = "https://updates.example.org"
	old := updateOrigin
	t.Cleanup(func() { updateOrigin = old })
	for _, tc := range []struct {
		name                     string
		local, self              bool
		cn, site, server, source string
		want                     []string
	}{
		{"本地", true, false, mirror, primary, "", "", []string{mirror, primary}},
		{"镜像去重", true, false, primary + "/", primary, "", "", []string{primary}},
		{"无账号独立发布站", true, false, "", "", "", independent, []string{independent}},
		{"开源未配置", true, false, "", "", "", "", nil},
		{"拒绝错误发布地址而不是改连内置站", true, false, mirror, primary, "", "http://example.org", nil},
		{"已登录", false, false, mirror, primary, primary, "", []string{mirror, primary}},
		{"登录与发布分开", false, false, mirror, primary, primary, independent, []string{independent}},
		{"自建不回退", false, true, mirror, primary, own, independent, []string{own}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			useOrigins(t, tc.cn, tc.site, "")
			updateOrigin = tc.source
			cfg := &AgentConfig{LocalOnly: tc.local, SelfHosted: tc.self, Server: tc.server}
			cfg.detachOfficial()
			if got := cfg.updateOrigins(); !slices.Equal(got, tc.want) {
				t.Fatalf("发布源 %v，期望 %v", got, tc.want)
			}
			origin, err := cfg.installerOrigin()
			if len(tc.want) == 0 {
				if !errors.Is(err, errNoUpdateSource) {
					t.Fatalf("没有安装来源：%q %v", origin, err)
				}
			} else {
				want := tc.server
				if tc.local || (!tc.self && tc.source != "") {
					want = tc.want[0]
				}
				if err != nil || origin != want {
					t.Fatalf("安装来源 %q，期望 %q：%v", origin, want, err)
				}
			}
			if (tc.local || tc.self) && (cnEntryOrigin != "" || siteOrigin != "" || cfg.Server != tc.server) {
				t.Fatal("发布源泄漏到账号服务")
			}
			if tc.local {
				for _, base := range (&CoreManager{cfg: cfg}).coreDownloadBases() {
					if !strings.HasPrefix(base, bundledCorePrefix) {
						t.Fatalf("首次装机意外联网：%s", base)
					}
				}
				if len(tc.want) > 0 {
					helper := &CoreManager{cfg: cfg, helperHome: t.TempDir()}
					if bases := helper.coreDownloadBases(); len(bases) == 0 || bases[0] != tc.want[0]+"/agent/core/" {
						t.Fatalf("受保护的内核应从相同发布源重新验签：%v", bases)
					}
				}
			}
		})
	}
}

func TestSignedUpdateFeed(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	old := releaseVerifyPubKeyHex
	releaseVerifyPubKeyHex = hex.EncodeToString(pub)
	t.Cleanup(func() { releaseVerifyPubKeyHex = old })
	var hits atomic.Int32
	var mode atomic.Value
	mode.Store("v9.9.9")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.Method != http.MethodGet || r.URL.RawQuery != "" || r.ContentLength != 0 ||
			r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" ||
			strings.Contains(fmt.Sprint(r.Header), "test-device") {
			t.Errorf("更新请求带有多余数据：%s %s", r.Method, r.URL.Path)
		}
		v := mode.Load().(string)
		notes := []byte(fmt.Sprintf(`{"schema":1,"releases":[{"version":%q,"title":"签名记录","items":[]}]}`, v))
		if v == "empty" {
			notes = []byte(`{"schema":1,"releases":[]}`)
		}
		sums := []byte(sha256Hex(notes) + "  release-notes.json\n")
		switch r.URL.Path {
		case "/agent/SHA256SUMS.txt":
			_, _ = w.Write(sums)
		case "/agent/SHA256SUMS.txt.sig":
			_, _ = w.Write([]byte(base64.StdEncoding.EncodeToString(ed25519.Sign(priv, sums))))
		case "/agent/release-notes.json":
			if v == "tamper" {
				notes = []byte(`{"releases":[{"version":"v10.0.0"}]}`)
			}
			_, _ = w.Write(notes)
		default:
			t.Errorf("请求了非公开文件 %s", r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	useOrigins(t, srv.URL, srv.URL, "")
	cfg := &AgentConfig{LocalOnly: true, DeviceID: "test-device", Label: "test-device"}
	cfg.detachOfficial()
	f := &releaseFeed{origins: cfg.updateOrigins()}
	if list, src := f.snapshot(); src != "embedded" || len(list) == 0 || hits.Load() != 0 || f.lastChecked() != 0 {
		t.Fatal("打开日志不应联网或标记已检查")
	}
	version, available, err := f.check(t.Context())
	if err != nil || version != "v9.9.9" || !available || f.lastChecked() == 0 {
		t.Fatalf("检查结果 %q %v %v", version, available, err)
	}
	if list, src := f.snapshot(); !strings.HasPrefix(src, "signed-remote:") || len(list) < 2 || list[0].Title != "签名记录" || hits.Load() != 3 {
		t.Fatalf("版本和日志应共用一次签名检查：%q %d 次请求", src, hits.Load())
	}
	f.checkedAt = 123
	for _, bad := range []string{"tamper", "empty", "invalid"} {
		mode.Store(bad)
		if _, ok, err := f.check(t.Context()); err == nil || ok {
			t.Fatalf("不该接受 %s", bad)
		}
		if list, _ := f.snapshot(); list[0].Version != "v9.9.9" || f.latestVersion() != "v9.9.9" || f.lastChecked() != 123 {
			t.Fatal("失败不应更新检查时间或覆盖上次成功结果")
		}
	}
	mode.Store("v" + agentVersion)
	if v, ok, err := f.check(t.Context()); err != nil || ok || v != "v"+agentVersion || f.lastChecked() == 123 {
		t.Fatalf("当前版本 %s %t %v", v, ok, err)
	}
	if cfg.Server != "" || !cfg.LocalOnly || cfg.LocalAutoCheck {
		t.Fatal("手动检查改变了账号或后台偏好")
	}
	registered := &releaseFeed{origins: (&AgentConfig{Server: srv.URL, DeviceID: "test-device"}).updateOrigins()}
	if list, src := registered.snapshot(); src != "embedded" || list[0].Title == "签名记录" {
		t.Fatal("发布站缓存不能串到另一账号")
	}
	if _, _, err := registered.check(t.Context()); err != nil {
		t.Fatalf("已登录设备的手动检查也不应依赖设备签名：%v", err)
	}
	registered.announced("v9.8.7")
	if registered.latestVersion() != "v9.8.7" {
		t.Fatal("已登录设备仍应接受心跳通知")
	}
}

type countReleaseRequests struct{ calls atomic.Int32 }

func (rt *countReleaseRequests) RoundTrip(r *http.Request) (*http.Response, error) {
	rt.calls.Add(1)
	return nil, errors.New("模拟断网")
}

// 用虚拟时间跨过启动延时、内核首次检查和多个检查周期；不用等待真实的 24 小时。
func TestLocalBackgroundCheckOptIn(t *testing.T) {
	path := filepath.Join(useTempDataDir(t), "config.json")
	useOrigins(t, "", "https://releases.example.org", "")
	cfg, err := newLocalConfig()
	if err != nil {
		t.Fatal(err)
	}
	cfg.detachOfficial()
	m := newCoreManager(path, cfg)
	rt := &countReleaseRequests{}
	old := http.DefaultTransport
	http.DefaultTransport = rt
	defer func() { http.DefaultTransport = old }()
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		f := startUpdateChecks(ctx, m)
		time.Sleep(25 * time.Hour)
		if rt.calls.Load() != 0 || m.localAutoCheck() {
			t.Fatal("本地模式未经授权就检查了更新")
		}
		if err := f.setLocalAutoCheck(ctx, m, true); err != nil {
			t.Fatal(err)
		}
		saved, err := loadConfig(path)
		if err != nil || !saved.LocalAutoCheck || saved.Server != "" || saved.DisableAutoUpgrade {
			t.Fatalf("偏好未独立保存：%v", err)
		}
		if raw, err := os.ReadFile(path); err != nil || strings.Contains(string(raw), "releases.example.org") {
			t.Fatal("公开发布源不应写入本机配置")
		}
		time.Sleep(25 * time.Hour)
		if rt.calls.Load() != 2 || f.lastChecked() != 0 {
			t.Fatalf("希望启动及次日各请求一次，实际 %d", rt.calls.Load())
		}
		if err := f.setLocalAutoCheck(ctx, m, false); err != nil {
			t.Fatal(err)
		}
		time.Sleep(25 * time.Hour)
		if rt.calls.Load() != 2 || m.localAutoCheck() {
			t.Fatal("关闭后仍在后台检查")
		}
		saved, err = loadConfig(path)
		if err != nil || saved.LocalAutoCheck {
			t.Fatal("关闭后未持久化")
		}
		if err := performHotUpgrade(ctx, cfg, "v9.9.9", false, nil); err != nil || rt.calls.Load() != 2 {
			t.Fatal("本地模式不应静默升级")
		}
		m.cfgPath = filepath.Join(path, "invalid")
		if err := f.setLocalAutoCheck(ctx, m, true); err == nil || m.localAutoCheck() {
			t.Fatal("保存失败应回滚，并保持关闭")
		}
		time.Sleep(25 * time.Hour)
		if rt.calls.Load() != 2 {
			t.Fatal("保存失败后不应启动任务")
		}
	})
}
