//go:build !windows

package main

import (
	"context"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// bindCorePort 用和内核相同的方式占一下端口再立刻放开，只占不监听，所以不会弹出防火墙询问。
func bindCorePort(p corePort) error {
	family, addr := syscall.AF_INET, syscall.Sockaddr(&syscall.SockaddrInet4{Port: p.port, Addr: [4]byte{127, 0, 0, 1}})
	if p.wildcard {
		family, addr = syscall.AF_INET6, &syscall.SockaddrInet6{Port: p.port}
	}
	fd, err := syscall.Socket(family, syscall.SOCK_STREAM, 0)
	if err != nil && p.wildcard { // 系统关闭了 IPv6
		family, addr = syscall.AF_INET, &syscall.SockaddrInet4{Port: p.port}
		fd, err = syscall.Socket(family, syscall.SOCK_STREAM, 0)
	}
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
	_ = syscall.SetsockoptInt(fd, syscall.SOL_SOCKET, syscall.SO_REUSEADDR, 1)
	if family == syscall.AF_INET6 {
		_ = syscall.SetsockoptInt(fd, syscall.IPPROTO_IPV6, syscall.IPV6_V6ONLY, 0)
	}
	return syscall.Bind(fd, addr)
}

// listeningProcessName 找出正在监听端口的程序。其他用户的程序看不到，返回空。
func listeningProcessName(port int) string {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	out, _ := exec.CommandContext(ctx, "lsof", "-nP", "-iTCP:"+strconv.Itoa(port), "-sTCP:LISTEN", "-Fc").Output()
	for _, line := range strings.Split(string(out), "\n") {
		if name, ok := strings.CutPrefix(line, "c"); ok && name != "" {
			return strings.TrimSpace(strings.ReplaceAll(name, `\x20`, " "))
		}
	}
	return ""
}
