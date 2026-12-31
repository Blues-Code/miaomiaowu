//go:build darwin || windows

package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"reflect"
	"strings"
	"sync"
	"testing"
)

func TestPanelAtmosphere(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var mu sync.Mutex
	var saved *atmospherePrefs
	panel, stop := startLocalPanelServer(ctx, cancel, "", trayCallbacks{
		GetAtmosphere: func() *atmospherePrefs {
			mu.Lock()
			defer mu.Unlock()
			return saved
		},
		OnSetAtmosphere: func(p atmospherePrefs) error {
			mu.Lock()
			defer mu.Unlock()
			if p.City == "写入失败" {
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
	post := func(p atmospherePrefs, want int) {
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
	p := atmospherePrefs{Enabled: true, City: "北京", Strength: 80}
	post(p, 200)
	p.Fixed = &fixedScene{Weather: "rain", Minute: 1439, Rise: 300, Set: 1040}
	post(p, 200)
	for _, alter := range []func(*atmospherePrefs){
		func(p *atmospherePrefs) { p.Fixed.Minute++ },
		func(p *atmospherePrefs) { p.Strength = -1 },
		func(p *atmospherePrefs) { p.Strength = 101 },
		func(p *atmospherePrefs) { p.Fixed.Weather = "other" },
		func(p *atmospherePrefs) { p.Fixed.Set = p.Fixed.Rise },
	} {
		bad := p
		scene := *p.Fixed
		bad.Fixed = &scene
		alter(&bad)
		post(bad, 400)
	}
	fail := p
	fail.City = "写入失败"
	post(fail, 500)
	res, err := http.Get(base + "/api/state" + query)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var state trayState
	if err := json.NewDecoder(res.Body).Decode(&state); err != nil || state.Atmosphere == nil || !reflect.DeepEqual(*state.Atmosphere, p) {
		t.Fatalf("两个窗口读取的应是最近一次成功保存的设置: %v %+v", err, state.Atmosphere)
	}
	p.Enabled = false
	post(p, 200)
}
