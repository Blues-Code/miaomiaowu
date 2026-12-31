//go:build darwin || windows

package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// 界面要能区分三种结果：查完了、查失败（带原因）、还在下载。
func TestCheckCoreUpdateWaitsForResult(t *testing.T) {
	release := make(chan struct{})
	defer close(release)
	for name, tc := range map[string]struct {
		check  func() error
		status int
		want   string
	}{
		"成功":     {func() error { return nil }, http.StatusOK, `{"ok":true}`},
		"失败":     {func() error { return errors.New("连不上更新服务器") }, http.StatusBadGateway, `{"error":"连不上更新服务器","ok":false}`},
		"后台已在检查": {func() error { return errCoreUpdateBusy }, http.StatusOK, `{"ok":true,"pending":true}`},
		"仍在跑":    {func() error { <-release; return nil }, http.StatusOK, `{"ok":true,"pending":true}`},
	} {
		t.Run(name, func(t *testing.T) {
			done := make(chan error, 1)
			go func() { done <- tc.check() }()
			rec := httptest.NewRecorder()
			writeCoreCheckResult(rec, context.Background(), done, 200*time.Millisecond)
			if got := strings.TrimSpace(rec.Body.String()); rec.Code != tc.status || got != tc.want {
				t.Fatalf("返回 %d %s", rec.Code, got)
			}
		})
	}
}

// 面板接口：带 wait 的检查返回真实结果；状态里有客户端检查时间；风控域名随分流设置一起给出。
func TestPanelExposesCheckResults(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var offline atomic.Bool
	panelURL, stop := startLocalPanelServer(ctx, cancel, "https://example.invalid", trayCallbacks{
		OnCheckCoreUpdate:  func() error { return errors.New("签名不符") },
		GetUpdateCheckedAt: func() int64 { return 1700000000 },
		GetUpdateSettings:  func() (bool, bool) { return !offline.Load(), false },
		OnCheckUpdate:      func() (string, bool, error) { return "", false, errors.New("无法获取清单") },
	})
	defer stop()
	u, err := url.Parse(panelURL)
	if err != nil {
		t.Fatal(err)
	}
	do := func(method, path, body string) (int, map[string]any) {
		req, _ := http.NewRequest(method, u.Scheme+"://"+u.Host+path+"?t="+u.Query().Get("t"), strings.NewReader(body))
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(resp.Body)
		out := map[string]any{}
		_ = json.Unmarshal(raw, &out)
		return resp.StatusCode, out
	}
	if code, out := do(http.MethodPost, "/api/action", `{"action":"checkCoreUpdate","wait":true}`); code != http.StatusBadGateway || out["error"] != "签名不符" {
		t.Errorf("等待结果的检查应返回失败原因，实际 %d %v", code, out)
	}
	if code, _ := do(http.MethodPost, "/api/action", `{"action":"checkCoreUpdate"}`); code != http.StatusOK {
		t.Errorf("不等结果的检查应立即返回成功，实际 %d", code)
	}
	if _, out := do(http.MethodGet, "/api/state", ""); out["updateCheckedAt"] != float64(1700000000) {
		t.Errorf("状态里没有客户端检查时间：%v", out["updateCheckedAt"])
	}
	if _, out := do(http.MethodGet, "/api/security/routing", ""); len(out["riskDomains"].([]any)) != len(builtinRiskTelemetrySuffixes) {
		t.Errorf("风控域名不完整：%v", out["riskDomains"])
	}
	if code, out := do(http.MethodPost, "/api/action", `{"action":"checkUpdate"}`); code != http.StatusBadGateway || out["error"] != "无法获取清单" {
		t.Errorf("实际检查失败不能当成已是最新：%d %v", code, out)
	}
	offline.Store(true)
	if _, out := do(http.MethodGet, "/api/state", ""); out["updateSourceConfigured"] != false || out["localAutoCheck"] != false {
		t.Error("没有明确标示未配置发布源")
	}
	for _, body := range []string{`{"action":"checkUpdate"}`, `{"action":"checkCoreUpdate","wait":true}`} {
		code, out := do(http.MethodPost, "/api/action", body)
		if code != http.StatusOK || out["skipped"] != "noSource" || out["current"] != "v"+agentVersion || out["updateAvailable"] != nil {
			t.Errorf("未配置应明确跳过，既不报错也不判断最新：%d %v", code, out)
		}
	}
}

func TestPanelOfflineHistoryAndGeoComparison(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	panelURL, stop := startLocalPanelServer(ctx, cancel, "https://example.invalid", trayCallbacks{
		GetReleaseNotes: func() ([]releaseNoteEntry, string) {
			t.Error("本机历史不应请求远端")
			return nil, ""
		},
		OnCompareDataUpstream: func(context.Context) (geoComparison, error) {
			return geoComparison{"same", "different"}, nil
		},
	})
	defer stop()
	u, err := url.Parse(panelURL)
	if err != nil {
		t.Fatal(err)
	}
	base := u.Scheme + "://" + u.Host
	resp, err := http.Get(base + "/api/releases?local=1&t=" + u.Query().Get("t"))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var history struct {
		Releases []releaseNoteEntry
		Source   string
	}
	if err := json.NewDecoder(resp.Body).Decode(&history); err != nil || len(history.Releases) < 2 || history.Releases[0].Version != "v"+agentVersion || history.Source != "embedded" {
		t.Fatalf("离线日志：%v %d %s", err, len(history.Releases), history.Source)
	}
	check, err := http.Post(base+"/api/action?t="+u.Query().Get("t"), "application/json", strings.NewReader(`{"action":"compareDataUpstream"}`))
	if err != nil {
		t.Fatal(err)
	}
	defer check.Body.Close()
	var comparison geoComparison
	if err := json.NewDecoder(check.Body).Decode(&comparison); err != nil || comparison != (geoComparison{"same", "different"}) {
		t.Fatalf("对比结果：%v %+v", err, comparison)
	}
}
