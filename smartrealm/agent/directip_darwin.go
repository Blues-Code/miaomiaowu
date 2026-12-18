//go:build darwin

package main

import (
	"net"
	"os/exec"
	"strings"
	"syscall"
)

// findPhysicalDefaultIfaceIndex returns the interface index of macOS's physical
// default gateway interface (e.g. en0 / en1, never utun* / lo0) so direct IP
// probing bypasses Clash/Mihomo TUN at the kernel level via IP_BOUND_IF without root.
func findPhysicalDefaultIfaceIndex() int {
	if out, err := exec.Command("route", "-n", "get", "default").Output(); err == nil {
		for _, line := range strings.Split(string(out), "\n") {
			line = strings.TrimSpace(line)
			if strings.HasPrefix(line, "interface:") {
				name := strings.TrimSpace(strings.TrimPrefix(line, "interface:"))
				if name != "" && !strings.HasPrefix(name, "utun") && !strings.HasPrefix(name, "lo") {
					if iface, err := net.InterfaceByName(name); err == nil && iface != nil {
						return iface.Index
					}
				}
			}
		}
	}
	ifaces, err := net.Interfaces()
	if err != nil {
		return 0
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		if !strings.HasPrefix(iface.Name, "en") {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			if ipnet, ok := a.(*net.IPNet); ok && ipnet.IP.To4() != nil && !ipnet.IP.IsLoopback() && !ipnet.IP.IsLinkLocalUnicast() {
				return iface.Index
			}
		}
	}
	return 0
}

func directDialControl() func(network, address string, c syscall.RawConn) error {
	ifIdx := findPhysicalDefaultIfaceIndex()
	if ifIdx <= 0 {
		return nil
	}
	return func(network, address string, c syscall.RawConn) error {
		var sockErr error
		_ = c.Control(func(fd uintptr) {
			if strings.HasPrefix(network, "tcp4") || strings.HasPrefix(network, "udp4") || network == "tcp" {
				sockErr = syscall.SetsockoptInt(int(fd), syscall.IPPROTO_IP, syscall.IP_BOUND_IF, ifIdx)
			}
		})
		return sockErr
	}
}
