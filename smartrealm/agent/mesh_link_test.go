package main

import (
	"context"
	"strings"
	"testing"
	"time"
)

const pollErr = `Received error: PollNetMap: Post "https://mesh.example/machine/map": context deadline exceeded`

func TestMeshLineKinds(t *testing.T) {
	cases := []struct {
		line                 string
		debug, link, refused bool
	}{
		{"control: [v1] mapRoutine: netmap received", true, false, false},
		{`monitor: [unexpected] old: {"InterfaceIPs":{}}`, true, false, false},
		{"control: NetInfo: NetInfo{varies=false udp=true}", true, false, false},
		{pollErr, false, true, false},
		{"control: lite map update error after 8.501s: EOF", false, true, false},
		// netcheck 只是测中继延迟，结果再难看也不代表组网断了
		{`netcheck: DNS lookup error for "mesh.example": context canceled`, true, false, false},
		{`netcheck: netcheck.runProbe: named node "999" has no v6 address`, true, false, false},
		{`netcheck: DetectCaptivePortal(found=false)`, true, false, false},
		{"Received error: register request: http 401: unauthorized", false, false, true},
		// 正常登记和真的过期，只差一个值
		{"control: RegisterReq: got response; nodeKeyExpired=false, machineAuthorized=true; authURL=false", false, false, false},
		{"control: RegisterReq: got response; nodeKeyExpired=true, machineAuthorized=true; authURL=false", false, false, true},
		{"control: RegisterReq: got response; nodeKeyExpired=false, machineAuthorized=false; authURL=true", false, false, true},
	}
	for _, c := range cases {
		low := strings.ToLower(c.line)
		if isMeshDebugLine(low) != c.debug || isMeshLinkError(low) != c.link || isMeshAuthRejection(c.line) != c.refused {
			t.Errorf("归类不对：%q", c.line)
		}
	}
}

func TestMeshLinkLog(t *testing.T) {
	const up = `control: [vJSON]1{"controltime":"x"}`
	t0 := time.Date(2026, 12, 30, 16, 40, 0, 0, time.UTC)
	type step struct {
		sec  int
		line string
		want string // 写进日志的那句话的开头
	}
	cases := []struct {
		name  string
		steps []step
	}{
		// 实际日志：控制端每分钟正常回应，中间夹着 netcheck 探测失败，以前每分钟记一次「短暂中断」
		{"netcheck 探测失败不算断线", []step{{0, `netcheck: netcheck.runProbe: named node "999" has no v6 address`, ""}, {20, `netcheck: netcheck.runProbe: named node "999" has no v6 address`, ""}, {45, up, ""}}},
		{"几秒的抖动不记", []step{{0, pollErr, ""}, {3, pollErr, ""}, {5, up, ""}}},
		{"不到一分钟只留一条", []step{{0, pollErr, ""}, {20, pollErr, ""}, {40, up, meshLinkBlipText + "（约 40 秒，失败 2 次，最近一次：" + pollErr}, {100, up, ""}}},
		{"长时间断线只提示一次", []step{{0, pollErr, ""}, {30, pollErr, ""}, {60, pollErr, meshLinkDownText + "（已 1 分钟"}, {90, pollErr, ""}, {240, pollErr, ""}, {390, pollErr, ""}}},
		{"隔很久再断算新的一次", []step{{0, pollErr, ""}, {90, pollErr, meshLinkDownText}, {600, pollErr, ""}, {660, pollErr, meshLinkDownText + "（已 1 分钟"}}},
		{"恢复时说明断了多久", []step{{0, pollErr, ""}, {61, pollErr, meshLinkDownText}, {120, pollErr, ""}, {185, up, meshLinkUpText + "（中断约 3 分钟，失败 3 次）"}, {190, pollErr, ""}}},
	}
	for _, c := range cases {
		l := &meshLinkLog{}
		for _, s := range c.steps {
			got, skip := l.observe(t0.Add(time.Duration(s.sec)*time.Second), s.line)
			if !skip || (s.want == "") != (got == "") || !strings.HasPrefix(got, s.want) {
				t.Errorf("%s：第 %d 秒得到 %q", c.name, s.sec, got)
			}
		}
	}
	if _, skip := (&meshLinkLog{}).observe(t0, "Received error: register request: invalid key"); skip {
		t.Error("身份被拒不能当成网络抖动藏起来")
	}
}

func TestMeshRetry(t *testing.T) {
	now := time.Date(2026, 12, 30, 9, 0, 0, 0, time.UTC)
	var r meshRetry
	if r.due(now, true) {
		t.Error("刚发现没在运行时要先等一下")
	}
	var waits []time.Duration
	for range 8 {
		wait := r.next.Sub(now)
		waits = append(waits, wait)
		if r.due(now.Add(wait-time.Second), true) || !r.due(now.Add(wait), true) {
			t.Fatalf("没按间隔重试：%v", wait)
		}
		now = now.Add(wait)
		r.failed(now)
	}
	want := append(append([]time.Duration(nil), meshRetryDelays...), 5*time.Minute, 5*time.Minute)
	for i := range want {
		if waits[i] != want[i] {
			t.Fatalf("间隔 %v，期望 %v", waits, want)
		}
	}
	if r.due(now.Add(time.Hour), false); r.fails != 0 {
		t.Error("连上或关掉后应重新计数")
	}
}

// 用户关掉组网、切换配置或换新版本时，不能被自动重试又打开；正在进行的连接也要马上中断。
func TestMeshStoppedOnPurposeStaysStopped(t *testing.T) {
	m := newMeshManager("", &AgentConfig{})
	if !m.idle() {
		t.Fatal("刚创建时应允许自动启动")
	}
	ctx, cancel := context.WithCancel(context.Background())
	m.connecting, m.cancelStart = true, cancel
	m.Stop()
	if ctx.Err() == nil {
		t.Error("关闭时没有中断正在进行的连接")
	}
	m.connecting, m.cancelStart = false, nil
	if m.idle() {
		t.Error("主动关闭后还会自动启动")
	}
	m.connecting = true
	if m.Start(context.Background()) == nil {
		t.Error("正在连接时应拒绝重复启动")
	}
	m.connecting = false
	if !m.idle() {
		t.Error("用户又打开后应继续自动重试")
	}
}
