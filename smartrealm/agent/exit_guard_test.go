package main

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestExitOutageTrips(t *testing.T) {
	boot := time.Date(2026, 12, 30, 10, 0, 0, 0, time.UTC)
	at := func(sec int) time.Time { return boot.Add(time.Duration(sec) * time.Second) }
	type probe struct{ began, ended int }
	cases := []struct {
		name   string
		probes []probe
		want   []bool
	}{
		{"丢包网络里两次超时不熔断", []probe{{100, 112}, {120, 132}}, []bool{false, false}},
		{"连续超时三次后熔断", []probe{{100, 112}, {120, 132}, {140, 152}}, []bool{false, false, true}},
		{"很快失败时要持续满三十秒", []probe{{100, 100}, {108, 108}, {116, 116}, {124, 124}, {132, 132}}, []bool{false, false, false, false, true}},
		{"内核刚启动时的失败不算", []probe{{6, 18}, {24, 36}, {44, 56}, {64, 76}, {84, 96}}, []bool{false, false, false, false, true}},
	}
	for _, c := range cases {
		var o exitOutage
		for i, p := range c.probes {
			if got := o.add(at(p.began), at(p.ended), boot); got != c.want[i] {
				t.Errorf("%s：第 %d 次得到 %v", c.name, i+1, got)
			}
		}
	}
	// 旧内核留下的失败次数，不能算到重启后的新内核头上。
	o := exitOutage{fails: 2, since: at(100)}
	if o.add(at(130), at(142), at(125)) || o.fails != 0 {
		t.Errorf("重启后没有重新计数：%+v", o)
	}
}

func TestFirstExitIP(t *testing.T) {
	const ip = "192.0.2.10"
	hang := func(ctx context.Context) (string, error) { <-ctx.Done(); return "", ctx.Err() }
	fail := func(context.Context) (string, error) { return "", errors.New("reset") }
	good := func(context.Context) (string, error) { return ip, nil }
	cases := []struct {
		name string
		by   map[string]func(context.Context) (string, error)
		want string
	}{
		{"第一个卡住时由第二个给出结果", map[string]func(context.Context) (string, error){"a": hang, "b": good, "c": hang}, ip},
		{"前两个都卡住", map[string]func(context.Context) (string, error){"a": hang, "b": hang, "c": good}, ip},
		{"失败后马上换下一个", map[string]func(context.Context) (string, error){"a": fail, "b": fail, "c": good}, ip},
		{"全部失败", map[string]func(context.Context) (string, error){"a": fail, "b": fail, "c": fail}, ""},
		{"全部卡住", map[string]func(context.Context) (string, error){"a": hang, "b": hang, "c": hang}, ""},
	}
	for _, c := range cases {
		ctx, cancel := context.WithTimeout(context.Background(), 400*time.Millisecond)
		got, err := firstExitIP(ctx, []string{"a", "b", "c"}, 20*time.Millisecond, func(ctx context.Context, u string) (string, error) { return c.by[u](ctx) })
		cancel()
		if got != c.want || (err == nil) != (c.want != "") {
			t.Errorf("%s：%q %v", c.name, got, err)
		}
	}
	if got := exitProbeErrorText(context.DeadlineExceeded); got != "连接超时" {
		t.Error(got)
	}
	if got := exitProbeErrorText(errors.New("EOF")); got != "连接中断" {
		t.Error(got)
	}
}

// 检测失败后要让线路组重新测速：第一次失败就做，之后至少隔 exitRefreshMinGap；没有失败（含内核刚启动的宽限期）不做。
func TestExitRefreshDue(t *testing.T) {
	now := time.Date(2026, 12, 30, 10, 0, 0, 0, time.UTC)
	cases := []struct {
		name  string
		fails int
		last  time.Time
		want  bool
	}{
		{"没有失败不重测", 0, time.Time{}, false},
		{"第一次失败马上重测", 1, time.Time{}, true},
		{"刚重测过不重复打满线路", 2, now.Add(-3 * time.Second), false},
		{"隔够了再重测一次", 2, now.Add(-exitRefreshMinGap), true},
		{"熔断期间也继续重测", 9, now.Add(-time.Minute), true},
	}
	for _, c := range cases {
		if got := exitRefreshDue(c.fails, c.last, now); got != c.want {
			t.Errorf("%s：得到 %v，应为 %v", c.name, got, c.want)
		}
	}
}

// 整组测速要打到内核的 /group/<组名>/delay；组名里的空格和中文要转义，超时用我们自己的上限。
func TestExitGroupDelayPath(t *testing.T) {
	got := exitGroupDelayPath("SSFP · Apple")
	for _, want := range []string{"/group/SSFP%20%C2%B7%20Apple/delay?", "url=https%3A%2F%2Fwww.gstatic.com%2Fgenerate_204", "timeout=4000"} {
		if !strings.Contains(got, want) {
			t.Errorf("%q 里没有 %q", got, want)
		}
	}
}

// 用假内核验证：重测请求真的发出去，之后读到的当前线路更新成新选的那条。
func TestRefreshExitGroupAsksCoreToRetest(t *testing.T) {
	var mu sync.Mutex
	var hits []string
	now := "NODE-A"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		hits = append(hits, r.URL.Path)
		switch {
		case strings.HasPrefix(r.URL.Path, "/group/"):
			now = "NODE-B" // 内核重测后换到了更快的线路
			_, _ = w.Write([]byte("{}"))
		default:
			_, _ = w.Write([]byte(`{"now":"` + now + `"}`))
		}
	}))
	defer srv.Close()
	tmp := useTempDataDir(t)
	cm := newCoreManager(filepath.Join(tmp, "config.json"), &AgentConfig{})
	cm.ctrlURL = srv.URL
	cm.running = true

	cm.refreshExitGroup(context.Background(), "SmartRealm")

	mu.Lock()
	defer mu.Unlock()
	if len(hits) == 0 || hits[0] != "/group/SmartRealm/delay" {
		t.Fatalf("没有先请求整组测速：%v", hits)
	}
	cm.mu.Lock()
	defer cm.mu.Unlock()
	if cm.activeExitNode != "NODE-B" {
		t.Errorf("重测后当前线路是 %q，应为 NODE-B", cm.activeExitNode)
	}
}
