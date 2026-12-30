//go:build windows

package main

import (
	"context"
	"net"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

// bindCorePort 只在本机地址上试：在所有地址上监听会弹出 Windows 防火墙询问。
func bindCorePort(p corePort) error {
	ln, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(p.port)))
	if err != nil {
		return err
	}
	return ln.Close()
}

// listeningProcessName 找出正在监听端口的程序，找不到返回空。
func listeningProcessName(port int) string {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "netstat", "-ano", "-p", "tcp")
	hideSubprocessWindow(cmd)
	out, _ := cmd.Output()
	for _, line := range strings.Split(string(out), "\n") {
		// 监听中的行对端端口总是 0；状态文字随系统语言变化，不能用来判断。
		f := strings.Fields(line)
		if len(f) < 5 || !strings.HasSuffix(f[1], ":"+strconv.Itoa(port)) || !strings.HasSuffix(f[2], ":0") {
			continue
		}
		if pid, err := strconv.Atoi(f[len(f)-1]); err == nil {
			return scanOSProcessTree()[pid].BaseName
		}
	}
	return ""
}
