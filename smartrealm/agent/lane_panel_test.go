//go:build darwin || windows

package main

import (
	"bufio"
	"context"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestLaneTrafficPanelStream(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	seen := make(chan context.Context, 1)
	panel, stop := startLocalPanelServer(ctx, cancel, "https://example.invalid", trayCallbacks{
		SampleLanes: func(ctx context.Context, s *laneSampler) *laneSnapshot {
			select {
			case seen <- ctx:
			default:
			}
			return s.sample(laneSource{profile: smartRealmProfileID, managed: true, builtin: true}, time.Now(), nil, true)
		},
	})
	defer stop()
	u, err := url.Parse(panel)
	if err != nil {
		t.Fatal(err)
	}
	u.Path = "/api/lanes"
	client := http.Client{Timeout: 5 * time.Second}
	res, err := client.Get(u.Scheme + "://" + u.Host + u.Path)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusForbidden || len(seen) != 0 {
		t.Fatal("未授权请求不应读取流量")
	}
	res, err = client.Get(u.String())
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.Header.Get("Content-Type") != "text/event-stream" || res.Header.Get("Cache-Control") != "no-store" {
		t.Fatal(res.Header)
	}
	rd := bufio.NewReader(res.Body)
	for _, prefix := range []string{"data: null\n", "\n", `data: {"profile":"smartrealm"`} {
		if line, err := rd.ReadString('\n'); err != nil || !strings.HasPrefix(line, prefix) {
			t.Fatalf("%q %v", line, err)
		}
	}
	stream := <-seen
	res.Body.Close()
	select {
	case <-stream.Done():
	case <-time.After(2 * time.Second):
		t.Fatal("关闭窗口未取消流量读取")
	}
}
