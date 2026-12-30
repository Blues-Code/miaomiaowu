package main

import (
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const lazyGroupSample = `proxies:
  - {name: a, type: direct}
proxy-groups:
  - name: SmartRealm
    type: url-test
    proxies: [a]
    url: BASE/active
    interval: 1
    lazy: false
  - name: "SSFP · Apple"
    type: url-test
    proxies: [a]
    url: BASE/idle
    interval: 1
    lazy: false
  - name: Mine
    type: url-test
    proxies: [a]
    url: BASE/mine
    interval: 300
    lazy: false
rules:
  - MATCH,SmartRealm
`

// 只改客户端管理的选路组，别的组和 proxy-groups 以外的内容保持原样，且不改动传入的切片。
func TestLazyExitGroupLines(t *testing.T) {
	in := strings.Split("dns:\n  lazy: false\n"+lazyGroupSample, "\n")
	before := strings.Join(in, "\n")
	got := strings.Join(lazyExitGroupLines(in), "\n")
	if strings.Join(in, "\n") != before {
		t.Fatal("不应修改传入的内容")
	}
	if n := strings.Count(got, "lazy: true"); n != 2 {
		t.Fatalf("应改 2 个组，实际 %d：\n%s", n, got)
	}
	if !strings.Contains(got, "BASE/mine\n    interval: 300\n    lazy: false") || !strings.HasPrefix(got, "dns:\n  lazy: false\n") {
		t.Fatalf("改到了不该改的地方：\n%s", got)
	}
	managed := buildManagedMihomoYAMLFull(lazyGroupSample, "127.0.0.1:1", "sec", 1, false, false, false, RoutingSplitConfig{Mode: "smart"}, false)
	if strings.Count(managed, "lazy: true") < 2 {
		t.Fatalf("托管配置没有应用：\n%s", managed)
	}
}

// 设置 SR_TEST_MIHOMO 后用真实内核验证：有流量的组持续测速，没用到的组停止测速。
func TestLazyExitGroupsWithRealMihomo(t *testing.T) {
	bin := os.Getenv("SR_TEST_MIHOMO")
	if bin == "" {
		t.Skip("SR_TEST_MIHOMO not set")
	}
	var active, idle atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/active":
			active.Add(1)
		case "/idle":
			idle.Add(1)
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := l.Addr().(*net.TCPAddr).Port
	l.Close()
	home := t.TempDir()
	cfg := filepath.Join(home, "config.yaml")
	yaml := strings.Join(lazyExitGroupLines(strings.Split(strings.ReplaceAll(lazyGroupSample, "BASE", srv.URL), "\n")), "\n")
	if err := os.WriteFile(cfg, []byte(fmt.Sprintf("mixed-port: %d\n%s", port, yaml)), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(bin, "-d", home, "-f", cfg)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	cli := &http.Client{Timeout: time.Second, Transport: &http.Transport{
		Proxy: http.ProxyURL(&url.URL{Scheme: "http", Host: fmt.Sprintf("127.0.0.1:%d", port)}), DisableKeepAlives: true}}
	ok := 0
	for end := time.Now().Add(7 * time.Second); time.Now().Before(end); time.Sleep(300 * time.Millisecond) {
		if resp, err := cli.Get(srv.URL + "/traffic"); err == nil {
			resp.Body.Close()
			ok++
		}
	}
	t.Logf("流量 %d 次，使用中的组测速 %d 次，未使用的组 %d 次", ok, active.Load(), idle.Load())
	if ok == 0 || active.Load() < 4 || idle.Load() > 2 {
		t.Fatalf("流量 %d 次，使用中的组测速 %d 次（应持续），未使用的组 %d 次（应停止）", ok, active.Load(), idle.Load())
	}
}
