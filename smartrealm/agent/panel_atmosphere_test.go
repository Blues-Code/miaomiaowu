//go:build darwin || windows

package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
)

func TestPanelAtmosphere(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var mu sync.Mutex
	var saved *atmospherePrefs
	var fail bool
	panel, stop := startLocalPanelServer(ctx, cancel, "", trayCallbacks{
		GetAtmosphere: func() *atmospherePrefs {
			mu.Lock()
			defer mu.Unlock()
			return saved
		},
		OnSetAtmosphere: func(p atmospherePrefs) error {
			mu.Lock()
			defer mu.Unlock()
			if fail {
				return errors.New("disk error")
			}
			saved = &p
			return nil
		},
	})
	defer stop()
	u, err := url.Parse(panel)
	if err != nil || u.Host == "" {
		t.Fatalf("启动面板失败: %v", err)
	}
	base := u.Scheme + "://" + u.Host
	query := "?t=" + u.Query().Get("t")
	post := func(p any, want int) {
		t.Helper()
		data, _ := json.Marshal(map[string]any{"action": "setAtmosphere", "atmosphere": p})
		resp, err := http.Post(base+"/api/action"+query, "application/json", strings.NewReader(string(data)))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var out struct{ OK bool }
		if json.NewDecoder(resp.Body).Decode(&out) != nil || resp.StatusCode != want || out.OK != (want == 200) {
			t.Fatalf("%+v: got %d ok=%t, want %d", p, resp.StatusCode, out.OK, want)
		}
	}
	post(map[string]any{"enabled": true, "city": "北京", "strength": 80}, 200)
	post(map[string]bool{"enabled": false}, 200)
	post(nil, 400)
	post(map[string]any{}, 400)
	post(map[string]any{"enabled": nil}, 400)
	mu.Lock()
	fail = true
	mu.Unlock()
	post(map[string]bool{"enabled": true}, 500)
	res, err := http.Get(base + "/api/state" + query)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var state trayState
	if err := json.NewDecoder(res.Body).Decode(&state); err != nil || state.Atmosphere == nil || state.Atmosphere.Enabled == nil || *state.Atmosphere.Enabled {
		t.Fatalf("两个窗口读取的应是最近一次成功保存的设置: %v %+v", err, state.Atmosphere)
	}
}
