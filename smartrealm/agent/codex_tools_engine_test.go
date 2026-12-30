//go:build !windows

package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// 被 TestRealEngineRoutesCodexTools 复制改名后当作子进程运行：经代理访问一次，状态码写到标准输出。
func TestCodexToolHelper(t *testing.T) {
	target := os.Getenv("SR_TEST_FETCH")
	if target == "" {
		t.Skip("仅作为子进程使用")
	}
	proxy, _ := url.Parse(os.Getenv("SR_TEST_PROXY"))
	client := http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{Proxy: http.ProxyURL(proxy)}}
	resp, err := client.Get(target)
	if err != nil {
		fmt.Println("FETCH=error")
		return
	}
	defer resp.Body.Close()
	fmt.Printf("FETCH=%d\n", resp.StatusCode)
}

// Set SR_TEST_MIHOMO to a mihomo binary：用真实内核确认同一个域名因程序不同而走不同线路。
// 固定出口与极速线路都指向 REJECT，所以能访问到就说明走了直连。只用回环端口。
func TestRealEngineRoutesCodexTools(t *testing.T) {
	bin := os.Getenv("SR_TEST_MIHOMO")
	if bin == "" {
		t.Skip("SR_TEST_MIHOMO not set")
	}
	web := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	defer web.Close()
	webURL, _ := url.Parse(web.URL)
	mixed, ctrl := testFreePort(t), testFreePort(t)
	// 测试域名都解析到本机，会先命中局域网直连规则，所以去掉那几条，只看应用与域名规则。
	var kept []string
	for _, l := range buildSmartSplitRuleLines(codexSplit("corp.example", "google.com")) {
		if !strings.Contains(l, "IP-CIDR") {
			kept = append(kept, l)
		}
	}
	rules := strings.Join(kept, "\n")
	startRealEngine(t, bin, t.TempDir(), fmt.Sprintf(`log-level: warning
mixed-port: %d
external-controller: 127.0.0.1:%d
find-process-mode: strict
hosts: {'+.corp.example': 127.0.0.1, '+.google.com': 127.0.0.1, 'other.example': 127.0.0.1}
dns: {enable: true, use-hosts: true, nameserver: ['127.0.0.1:1']}
proxy-groups:
  - {name: SR-EXIT-GUARD, type: select, proxies: [REJECT]}
  - {name: SR-FAST, type: select, proxies: [REJECT]}
rules:
%s
  - MATCH,SR-FAST
`, mixed, ctrl, rules))

	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(self)
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	for _, tc := range []struct {
		name, path, host string
		direct           bool
	}{
		{"Codex 自带 git 访问白名单域名", "codex-runtimes/deps/git/git-remote-https", "git.corp.example", true},
		{"Codex 自带 git 访问其他域名", "codex-runtimes/deps/git/git-remote-https", "other.example", false},
		{"Codex 自带 git 访问白名单下的核心域名", "codex-runtimes/deps/git/git-remote-https", "gemini.google.com", false},
		{"Codex 主程序访问白名单域名", "codex-runtimes/bin/codex", "git.corp.example", false},
		{"Codex 目录里不认识的程序", "codex-runtimes/bin/codex-code-mode-host", "git.corp.example", false},
		{"系统 git 访问白名单域名", "usr/bin/git", "git.corp.example", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			exe := filepath.Join(root, filepath.FromSlash(tc.path))
			if _, err := os.Stat(exe); err != nil {
				if err := os.MkdirAll(filepath.Dir(exe), 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(exe, raw, 0o755); err != nil {
					t.Fatal(err)
				}
			}
			cmd := exec.Command(exe, "-test.run=^TestCodexToolHelper$", "-test.v")
			cmd.Env = append(os.Environ(),
				fmt.Sprintf("SR_TEST_FETCH=http://%s:%s/", tc.host, webURL.Port()),
				fmt.Sprintf("SR_TEST_PROXY=http://127.0.0.1:%d", mixed))
			out, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("%v\n%s", err, out)
			}
			if got := strings.Contains(string(out), "FETCH=204"); got != tc.direct {
				t.Fatalf("直连=%v，期望 %v\n%s", got, tc.direct, out)
			}
		})
	}
}
