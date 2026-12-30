//go:build windows

package main

import (
	"bytes"
	"strings"
	"sync"
	"testing"
	"time"
)

// readPTYUntil 持续读伪终端输出，直到出现 want 或超时。读在后台进行，超时后由调用方关闭伪终端让读返回。
func readPTYUntil(t *testing.T, p meshPTY, want string, timeout time.Duration) string {
	t.Helper()
	var (
		mu  sync.Mutex
		buf bytes.Buffer
	)
	go func() {
		b := make([]byte, 4096)
		for {
			n, err := p.Read(b)
			mu.Lock()
			buf.Write(b[:n])
			mu.Unlock()
			if err != nil {
				return
			}
		}
	}()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		mu.Lock()
		got := buf.String()
		mu.Unlock()
		if strings.Contains(got, want) {
			return got
		}
		time.Sleep(100 * time.Millisecond)
	}
	mu.Lock()
	defer mu.Unlock()
	return buf.String()
}

// go test 的标准输出本身就是管道，正好是「客户端被以重定向方式拉起」的情形：
// 子进程若继承了这些句柄，命令能执行但输出不进伪终端，这里就读不到标记。
func TestConPTYShowsOutputWhenParentStdioRedirected(t *testing.T) {
	if procCreatePseudoConsole.Find() != nil {
		t.Skip("系统不支持 ConPTY")
	}
	t.Run("exec", func(t *testing.T) {
		p, err := startWindowsConPTY(120, 30, "Write-Output ('sr-conpty-'+'exec'); Start-Sleep -Milliseconds 800")
		if err != nil {
			t.Fatal(err)
		}
		defer p.Close()
		if got := readPTYUntil(t, p, "sr-conpty-exec", 30*time.Second); !strings.Contains(got, "sr-conpty-exec") {
			t.Fatalf("命令输出没有进伪终端，读到 %q", got)
		}
	})
	t.Run("interactive", func(t *testing.T) {
		p, err := startWindowsConPTY(120, 30, "")
		if err != nil {
			t.Fatal(err)
		}
		defer p.Close()
		// 拼接后才出现标记，避免把回显的命令本身当成结果。
		if _, err := p.Write([]byte("Write-Output ('sr-conpty-'+'shell')\r")); err != nil {
			t.Fatal(err)
		}
		if got := readPTYUntil(t, p, "sr-conpty-shell", 30*time.Second); !strings.Contains(got, "sr-conpty-shell") {
			t.Fatalf("交互 shell 没有响应输入，读到 %q", got)
		}
	})
}
