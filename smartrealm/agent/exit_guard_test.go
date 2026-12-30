package main

import (
	"context"
	"errors"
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

func TestMeshDebugLines(t *testing.T) {
	cases := map[string]bool{
		"control: [v1] maproutine: netmap received":                          true,
		`control: [v json]1{"controltime":"x"}`:                              true,
		`monitor: [unexpected] old: {"interfaceips":{}}`:                     true,
		"dns: getting os base config is not supported":                       true,
		"control: map poll failed: timeout":                                  false,
		"controlclient: loggedout: authkey expired, control refused the key": false,
	}
	for line, want := range cases {
		if isMeshDebugLine(line) != want {
			t.Errorf("%q", line)
		}
	}
}
