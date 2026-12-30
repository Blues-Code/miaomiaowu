//go:build darwin || windows

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseOneAgentLogLineFiltersMagicsockDiscoNoise(t *testing.T) {
	discoPing := "2026/12/28 11:01:59 tsnet: magicsock: disco: failed to send ping tx=d8bc4adcd6eb padding=0 to 10.61.8.116:54311: write udp4 0.0.0.0:58712->10.61.8.116:54311: sendto: no route to host"
	item := parseOneAgentLogLine(discoPing)
	if !item.Noise {
		t.Fatalf("expected magicsock disco ping failure to be marked Noise=true, got %+v", item)
	}
	if item.Level == "err" || item.Level == "warn" {
		t.Fatalf("expected magicsock disco ping failure not to be err/warn, got level=%s", item.Level)
	}

	discoPong := "2026/12/28 11:01:59 tsnet: magicsock: disco: failed to send pong tx=d50634c2a663 to 10.61.8.116:54311: write udp4 ..."
	itemPong := parseOneAgentLogLine(discoPong)
	if !itemPong.Noise || itemPong.Level == "err" {
		t.Fatalf("expected magicsock disco pong failure to be Noise, got %+v", itemPong)
	}

	realMeshErr := "2026/12/28 11:02:00 tsnet: controlclient: register failed: invalid key"
	itemErr := parseOneAgentLogLine(realMeshErr)
	if itemErr.Noise {
		t.Fatalf("expected real tsnet controlclient error not to be Noise, got %+v", itemErr)
	}
	if itemErr.Module != "mesh" || itemErr.Level != "err" {
		t.Fatalf("expected real tsnet error to be module=mesh level=err, got %+v", itemErr)
	}
}

func TestClearAgentLogGroupPreservesInodeAndFiltersAccurately(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "agent.log")

	sample := strings.Join([]string{
		"2026/12/28 10:00:01 core: built-in mihomo started",
		"2026/12/28 10:00:02 remote: native darwin remote host ready needsScreen=false",
		"2026/12/28 10:00:03 tsnet: embedded mesh connected ip=100.64.0.4",
		"2026/12/28 10:00:04 tsnet: controlclient: register failed: invalid key",
		"2026/12/28 10:00:05 security: 核验通过 出口正常",
		"2026/12/28 10:00:06 hot-upgrade: new release v2.6.5 detected (current v2.6.4)",
		"2026/12/28 10:00:07 tsnet: magicsock: disco: failed to send ping tx=abc to 10.61.8.116:54311: no route",
	}, "\n") + "\n"
	if err := os.WriteFile(logPath, []byte(sample), 0o600); err != nil {
		t.Fatalf("write sample log: %v", err)
	}
	beforeStat, err := os.Stat(logPath)
	if err != nil {
		t.Fatalf("stat before: %v", err)
	}

	agentLogMu.Lock()
	prevFile, prevPath := agentLogFile, agentLogPath
	agentLogFile = nil
	agentLogPath = logPath
	agentLogMu.Unlock()
	t.Cleanup(func() {
		agentLogMu.Lock()
		agentLogFile = prevFile
		agentLogPath = prevPath
		agentLogMu.Unlock()
	})

	// 1. Invalid group fails
	if _, _, err := clearAgentLogGroup("invalid-group"); err == nil {
		t.Fatal("expected error for invalid log group")
	}

	// 2. Clear only "err" group -> removes only the real controlclient error (not disco noise, not ok events)
	removed, remaining, err := clearAgentLogGroup("err")
	if err != nil {
		t.Fatalf("clear err group: %v", err)
	}
	if removed != 1 || remaining != 6 {
		t.Fatalf("expected removed=1 remaining=6, got removed=%d remaining=%d", removed, remaining)
	}
	afterStat, err := os.Stat(logPath)
	if err != nil {
		t.Fatalf("stat after err clear: %v", err)
	}
	if !os.SameFile(beforeStat, afterStat) {
		t.Fatal("expected in-place rewrite to preserve exact file inode")
	}

	// 3. Clear "mesh" group -> removes embedded mesh connected, leaves proxy/remote/security/upgrade/noise
	removed, remaining, err = clearAgentLogGroup("mesh")
	if err != nil {
		t.Fatalf("clear mesh group: %v", err)
	}
	if removed != 1 || remaining != 5 {
		t.Fatalf("expected removed=1 remaining=5, got removed=%d remaining=%d", removed, remaining)
	}

	// 4. Clear "security" group
	removed, remaining, err = clearAgentLogGroup("security")
	if err != nil {
		t.Fatalf("clear security group: %v", err)
	}
	if removed != 1 || remaining != 4 {
		t.Fatalf("expected removed=1 remaining=4, got removed=%d remaining=%d", removed, remaining)
	}

	// 5. Clear "all" truncates completely while preserving inode
	removed, remaining, err = clearAgentLogGroup("all")
	if err != nil {
		t.Fatalf("clear all: %v", err)
	}
	if removed != 4 || remaining != 0 {
		t.Fatalf("expected removed=4 remaining=0, got removed=%d remaining=%d", removed, remaining)
	}
	raw, _ := os.ReadFile(logPath)
	if len(raw) != 0 {
		t.Fatalf("expected empty file after clear all, got %q", string(raw))
	}
	finalStat, err := os.Stat(logPath)
	if err != nil || !os.SameFile(beforeStat, finalStat) {
		t.Fatal("expected clear all to preserve exact file inode")
	}
}

func TestPanelServerClearLogsEndpoints(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "agent.log")
	sample := strings.Join([]string{
		"2026/12/28 10:00:01 core: built-in mihomo started",
		"2026/12/28 10:00:02 tsnet: controlclient: register failed: invalid key",
		"2026/12/28 10:00:03 security: 核验通过 出口正常",
	}, "\n") + "\n"
	if err := os.WriteFile(logPath, []byte(sample), 0o600); err != nil {
		t.Fatalf("write sample log: %v", err)
	}

	agentLogMu.Lock()
	prevFile, prevPath := agentLogFile, agentLogPath
	agentLogFile = nil
	agentLogPath = logPath
	agentLogMu.Unlock()
	t.Cleanup(func() {
		agentLogMu.Lock()
		agentLogFile = prevFile
		agentLogPath = prevPath
		agentLogMu.Unlock()
	})

	ctx, cancel := context.WithCancel(context.Background())
	panelURL, stop := startLocalPanelServer(ctx, cancel, "https://example.invalid", trayCallbacks{})
	defer stop()

	u, err := url.Parse(panelURL)
	if err != nil {
		t.Fatalf("parse panel url: %v", err)
	}
	tok := u.Query().Get("t")
	base := u.Scheme + "://" + u.Host

	postJSON := func(path string, body string) *http.Response {
		req, err := http.NewRequest(http.MethodPost, base+path+"?t="+tok, bytes.NewBufferString(body))
		if err != nil {
			t.Fatalf("new req: %v", err)
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("do %s: %v", path, err)
		}
		return resp
	}

	// 1. /api/logs/clear with group=err
	resp := postJSON("/api/logs/clear", `{"group":"err"}`)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on /api/logs/clear group=err, got %d", resp.StatusCode)
	}
	var out struct {
		OK        bool   `json:"ok"`
		Group     string `json:"group"`
		Removed   int    `json:"removed"`
		Remaining int    `json:"remaining"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode /api/logs/clear: %v", err)
	}
	if !out.OK || out.Group != "err" || out.Removed != 1 || out.Remaining != 2 {
		t.Fatalf("unexpected /api/logs/clear response: %+v", out)
	}

	// 2. /api/action with action=clearLogs group=proxy (backward compatibility)
	resp2 := postJSON("/api/action", `{"action":"clearLogs","group":"proxy"}`)
	defer resp2.Body.Close()
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on /api/action clearLogs, got %d", resp2.StatusCode)
	}
	out = struct {
		OK        bool   `json:"ok"`
		Group     string `json:"group"`
		Removed   int    `json:"removed"`
		Remaining int    `json:"remaining"`
	}{}
	if err := json.NewDecoder(resp2.Body).Decode(&out); err != nil {
		t.Fatalf("decode /api/action clearLogs: %v", err)
	}
	if !out.OK || out.Group != "proxy" || out.Removed != 1 || out.Remaining != 1 {
		t.Fatalf("unexpected /api/action clearLogs response: %+v", out)
	}

	// 3. Invalid group returns 400
	respBad := postJSON("/api/logs/clear", `{"group":"bogus"}`)
	defer respBad.Body.Close()
	if respBad.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 on invalid group, got %d", respBad.StatusCode)
	}

	// 4. Empty body on /api/logs/clear clears all remaining logs
	respAll := postJSON("/api/logs/clear", ``)
	defer respAll.Body.Close()
	if respAll.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on empty-body /api/logs/clear, got %d", respAll.StatusCode)
	}
	out = struct {
		OK        bool   `json:"ok"`
		Group     string `json:"group"`
		Removed   int    `json:"removed"`
		Remaining int    `json:"remaining"`
	}{}
	if err := json.NewDecoder(respAll.Body).Decode(&out); err != nil {
		t.Fatalf("decode empty-body clear: %v", err)
	}
	if !out.OK || out.Group != "all" || out.Removed != 1 || out.Remaining != 0 {
		t.Fatalf("unexpected empty-body clear response: %+v", out)
	}
}

// 看到哪一条要存在本机：面板每次启动端口都变，存在浏览器里重启就丢了。
func TestPanelServerLogsSeen(t *testing.T) {
	useTempDataDir(t)
	if err := os.MkdirAll(agentDataDir(), 0o700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	panelURL, stop := startLocalPanelServer(ctx, cancel, "https://example.invalid", trayCallbacks{})
	defer stop()
	u, err := url.Parse(panelURL)
	if err != nil {
		t.Fatal(err)
	}
	post := func(query, body string) int {
		resp, err := http.Post(u.Scheme+"://"+u.Host+"/api/logs/seen"+query, "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp.StatusCode
	}
	tok := "?t=" + u.Query().Get("t")
	const at = "2026-12-30 16:40:37"
	if c := post("", `{"at":"`+at+`"}`); c != http.StatusForbidden {
		t.Errorf("没带令牌得到 %d", c)
	}
	if c := post(tok, `{"at":"../x"}`); c != http.StatusBadRequest {
		t.Errorf("格式不对得到 %d", c)
	}
	if c := post(tok, `{"at":"`+at+`"}`); c != http.StatusOK {
		t.Fatalf("保存得到 %d", c)
	}
	resp, err := http.Get(u.Scheme + "://" + u.Host + "/api/logs" + tok)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var out struct{ Seen string }
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil || out.Seen != at {
		t.Fatalf("读回 %q %v", out.Seen, err)
	}
}

// 客户端运行时日志一直开着。以前测试都在没打开的情况下清空，漏掉了 Windows 拒绝清空的问题。
func TestClearLogWhileItIsBeingWritten(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "agent.log")
	defer setupAgentLogFile(filepath.Join(dir, "config.json"))()
	write := func(line string) {
		if _, err := (lockedLogWriter{}).Write([]byte(line + "\n")); err != nil {
			t.Fatal(err)
		}
	}
	const mesh, core = "2026/12/28 10:00:03 tsnet: embedded mesh connected ip=100.64.0.4", "2026/12/28 10:00:01 core: built-in mihomo started"
	for _, c := range []struct{ group, want string }{
		{"mesh", core + "\nafter\n"},
		{"all", "after\n"},
	} {
		write(mesh)
		write(core)
		if _, _, err := clearAgentLogGroup(c.group); err != nil {
			t.Fatalf("清空 %s：%v", c.group, err)
		}
		write("after") // 清空后接着写，不能写到原来的位置去
		if raw, _ := os.ReadFile(p); string(raw) != c.want {
			t.Fatalf("清空 %s 后是 %q，应为 %q", c.group, raw, c.want)
		}
		if err := os.Truncate(p, 0); err != nil {
			t.Fatal(err)
		}
	}
}
