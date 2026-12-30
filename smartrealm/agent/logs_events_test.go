//go:build darwin || windows

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// 组网对时占了日志的大多数：不能出现在事件里，也不能把真正的事件挤掉，但原始日志要照常保留。
func TestEventsSkipMeshTimeSyncAndLookFurtherBack(t *testing.T) {
	agentDataDir()
	prev := agentDataDirPath
	agentDataDirPath = t.TempDir()
	t.Cleanup(func() { agentDataDirPath = prev })

	lines := []string{"2026/12/30 08:00:00 core: built-in mihomo started"}
	for i := 0; i < 60; i++ {
		lines = append(lines, fmt.Sprintf(`2026/12/30 09:%02d:00 tsnet: control: [vJSON]1{"controltime":"2026-12-30T01:%02d:00Z"}`, i, i))
	}
	lines = append(lines, "2026/12/30 10:00:00 received control job id=abc action=select node=示例 日本 01 smart=true")
	if err := os.WriteFile(filepath.Join(agentDataDirPath, "agent.log"), []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	_, events, raw := readFormattedAgentLogs(20)
	if len(raw) != 20 || !strings.Contains(raw[0].Raw, "received control job") {
		t.Fatalf("原始日志应为最近 20 行、新的在前，实际 %d 行，首行 %q", len(raw), raw[0].Raw)
	}
	if len(events) != 2 {
		t.Fatalf("应只剩 2 条事件，实际 %d 条：%+v", len(events), events)
	}
	if events[0].Detail != "示例 日本 01" {
		t.Fatalf("云端指令应显示节点名，实际 %q", events[0].Detail)
	}
	if events[1].Module != "proxy" {
		t.Fatalf("较早的内核启动事件应保留，实际 %+v", events[1])
	}
}

func TestControlJobNode(t *testing.T) {
	for body, want := range map[string]string{
		"received control job id=a action=select node=JP 01 smart=false": "JP 01",
		"received control job id=a action=refreshSub node= smart=false":  "",
		"received control job id=a action=refreshSub":                    "",
	} {
		if got := controlJobNode(body); got != want {
			t.Errorf("%q → %q，期望 %q", body, got, want)
		}
	}
}

func TestParseOneAgentLogLineEventWording(t *testing.T) {
	const ts = "2026/12/30 10:00:00 "
	cases := []struct {
		body   string
		noise  bool
		level  string
		title  string
		detail string
	}{
		{"tsnet: control: [v1] mapRoutine: netmap received: state:synchronized", true, "info", "组网内部状态", ""},
		{"tsnet: Received error: PollNetMap: Post \"https://mesh.example/machine/map\": context deadline exceeded", true, "info", "组网自动重连", ""},
		{"tsnet: netcheck: netcheck: DNS lookup error for \"mesh.example\" (node \"999\" region 999): context canceled", true, "info", "组网内部状态", ""},
		{"tsnet: control: register failed: invalid key", false, "err", "设备互联组网异常", "control: register failed: invalid key"},
		{"tsnet: 组网连接中断，正在自动重连（已 1 分钟，最近一次：Received error: EOF）", false, "warn", "组网连接中断，正在自动重连", "已 1 分钟，最近一次：Received error: EOF"},
		{"tsnet: 组网连接已恢复（中断约 3 分钟，失败 9 次）", false, "ok", "组网连接已恢复", "中断约 3 分钟，失败 9 次"},
		{"tsnet: 组网没连上，会自动重试：context deadline exceeded", false, "warn", "组网没连上，会自动重试", "context deadline exceeded"},
		{"exit-guard: 经 SmartRealm 检测出口失败（连续 1 次）：EOF", false, "warn", "固定出口暂时没有回应", "经 SmartRealm 检测出口失败（连续 1 次）：EOF"},
		{"security: routing split updated mode=smart apps=1", false, "ok", "分流设置已更新", ""},
		{"exit-guard: [核验通过] 实测出口 192.0.2.10", false, "ok", "固定出口核验通过", "实测出口 192.0.2.10"},
	}
	for _, c := range cases {
		it := parseOneAgentLogLine(ts + c.body)
		if it.Noise != c.noise || it.Level != c.level || it.Title != c.title || it.Detail != c.detail {
			t.Errorf("%q → %+v", c.body, it)
		}
	}
}
