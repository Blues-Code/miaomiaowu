//go:build darwin

package main

import (
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
)

func hideSubprocessWindow(cmd *exec.Cmd) {
	// no-op on macOS
}

func listActiveMacNetworkServices() []string {
	out, err := exec.Command("networksetup", "-listallnetworkservices").Output()
	if err != nil {
		return []string{"Wi-Fi"}
	}
	var services []string
	for _, line := range strings.Split(string(out), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "An asterisk") || strings.HasPrefix(line, "*") {
			continue
		}
		lower := strings.ToLower(line)
		if strings.Contains(lower, "bluetooth") || strings.Contains(lower, "thunderbolt bridge") || strings.Contains(lower, "iphone usb") {
			continue
		}
		services = append(services, line)
	}
	if len(services) == 0 {
		return []string{"Wi-Fi"}
	}
	return services
}

func ensureSystemProxyBypassHosts(hosts ...string) bool {
	// macOS tsnet does not query WinHTTP; system proxy bypass is applied in setSystemProxy.
	return false
}

// setMacTUNDNS directs macOS system DNS to Mihomo's TUN virtual subnet (198.18.0.2)
// when TUN mode is active so DNS queries never leak out en0 to a LAN router (192.168.x.1)
// where ISP/GFW DNS poisoning returns fake IPs (e.g. Facebook IPs for chatgpt.com).
// When TUN is disabled or stopped, restores DHCP automatic DNS ("empty").
func setMacTUNDNS(enable bool) {
	services := listActiveMacNetworkServices()
	for _, svc := range services {
		if enable {
			_ = exec.Command("networksetup", "-setdnsservers", svc, "198.18.0.2").Run()
		} else {
			_ = exec.Command("networksetup", "-setdnsservers", svc, "empty").Run()
		}
	}
	_ = exec.Command("dscacheutil", "-flushcache").Run()
}

func setSystemProxy(enable bool, host string, port int) error {
	services := listActiveMacNetworkServices()
	bypass := []string{
		"127.0.0.1", "localhost", "*.local",
		"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10",
		"*.cmcm.com",
	}
	bypass = append(bypass, managedProxyBypassHosts()...)
	portStr := strconv.Itoa(port)
	var firstErr error
	for _, svc := range services {
		if enable {
			if err := exec.Command("networksetup", "-setwebproxy", svc, host, portStr).Run(); err != nil && firstErr == nil {
				firstErr = err
			}
			_ = exec.Command("networksetup", "-setsecurewebproxy", svc, host, portStr).Run()
			_ = exec.Command("networksetup", "-setsocksfirewallproxy", svc, host, portStr).Run()
			_ = exec.Command("networksetup", "-setwebproxystate", svc, "on").Run()
			_ = exec.Command("networksetup", "-setsecurewebproxystate", svc, "on").Run()
			_ = exec.Command("networksetup", "-setsocksfirewallproxystate", svc, "on").Run()
			args := append([]string{"-setproxybypassdomains", svc}, bypass...)
			_ = exec.Command("networksetup", args...).Run()
		} else {
			_ = exec.Command("networksetup", "-setwebproxystate", svc, "off").Run()
			_ = exec.Command("networksetup", "-setsecurewebproxystate", svc, "off").Run()
			_ = exec.Command("networksetup", "-setsocksfirewallproxystate", svc, "off").Run()
		}
	}
	return firstErr
}

// ensureTUNPrivilege checks whether mihomo already has root+setuid so it can create utun
// without prompting again; otherwise triggers a single native macOS admin authorization prompt.
func ensureTUNPrivilege(binPath string) error {
	st, err := os.Stat(binPath)
	if err != nil {
		return err
	}
	if st.Mode()&os.ModeSetuid != 0 {
		if stat, ok := st.Sys().(*syscall.Stat_t); ok && stat.Uid == 0 {
			return nil
		}
	}
	escaped := strings.ReplaceAll(binPath, `'`, `'\''`)
	script := fmt.Sprintf(`do shell script "chown root:wheel '%s' && chmod u+s '%s'" with administrator privileges`, escaped, escaped)
	out, err := exec.Command("osascript", "-e", script).CombinedOutput()
	if err != nil {
		return fmt.Errorf("macOS 管理员授权失败: %s (%v)", strings.TrimSpace(string(out)), err)
	}
	return nil
}

// stopExternalV2rayN gracefully asks v2rayN.app to quit so it releases TUN and system proxy cleanly.
func stopExternalV2rayN() {
	_ = exec.Command("osascript", "-e", `tell application "v2rayN" to quit`).Run()
}
