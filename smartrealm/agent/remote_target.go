package main

import (
	"errors"
	"net"
	"net/url"
	"strings"
	"unicode"
)

var errRemoteSelf = errors.New("这是本机，请输入其他设备的 ID")

func compactRemoteID(id string) string {
	return strings.ToUpper(strings.Map(func(r rune) rune {
		if r == '-' || unicode.IsSpace(r) {
			return -1
		}
		return r
	}, id))
}

func isSelfRemoteHost(host, selfIP string) bool {
	host = strings.TrimSuffix(strings.TrimSpace(host), ".")
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(strings.Trim(host, "[]"))
	return ip != nil && (ip.IsLoopback() || ip.IsUnspecified() || ip.Equal(net.ParseIP(selfIP)))
}

// 同账号可有多台设备。完整 ID 按全号比较，不能用机器名、账号或出口 IP 判断。
func isSelfRemoteTarget(selfID, selfIP, deviceID, ip, rawURL string) bool {
	id := compactRemoteID(deviceID)
	if id != "" && (id == compactRemoteID(selfID) || id == normalizePublicDeviceCode(formatDeviceCode(selfID))) {
		return true
	}
	if isSelfRemoteHost(ip, selfIP) || isSelfRemoteHost(deviceID, selfIP) {
		return true
	}
	rawURL = strings.TrimSpace(rawURL)
	if rawURL == "" {
		return false
	}
	if !strings.Contains(rawURL, "://") {
		rawURL = "http://" + rawURL
	}
	u, err := url.Parse(rawURL)
	return err == nil && isSelfRemoteHost(u.Hostname(), selfIP)
}
