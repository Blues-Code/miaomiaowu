//go:build darwin

package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

func hideSubprocessWindow(cmd *exec.Cmd) {
	// no-op on macOS
}

// detachSubprocess puts a long-lived child (managed mihomo) into its own OS session
// so hot-upgrade restarts or parent exit signals can never terminate the proxy engine.
func detachSubprocess(cmd *exec.Cmd, _ bool) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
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

const macTUNDNSAddr = "198.18.0.2"

func macDNSBackupPath() string {
	return filepath.Join(agentDataDir(), "dns_backup.json")
}

func getMacServiceDNS(svc string) []string {
	out, err := exec.Command("networksetup", "-getdnsservers", svc).Output()
	if err != nil {
		return nil
	}
	var servers []string
	for _, line := range strings.Split(string(out), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.Contains(strings.ToLower(line), "there aren't any") {
			continue
		}
		servers = append(servers, line)
	}
	return servers
}

// setSystemTUNDNS directs macOS system DNS to Mihomo's TUN virtual subnet (198.18.0.2)
// when TUN mode is active so DNS queries never leak out en0 to a LAN router (192.168.x.1)
// where ISP/GFW DNS poisoning returns fake IPs (e.g. Facebook IPs for chatgpt.com).
// Preserves user-configured custom DNS in dns_backup.json and restores it cleanly when TUN stops.
func setSystemTUNDNS(enable bool) {
	services := listActiveMacNetworkServices()
	backupPath := macDNSBackupPath()
	if enable {
		// Back up any non-TUN custom DNS servers before overwriting (never clobber an existing backup).
		if _, err := os.Stat(backupPath); os.IsNotExist(err) {
			backup := make(map[string][]string, len(services))
			for _, svc := range services {
				cur := getMacServiceDNS(svc)
				if len(cur) == 1 && cur[0] == macTUNDNSAddr {
					continue
				}
				backup[svc] = cur // empty slice means DHCP automatic ("empty")
			}
			if raw, err := json.Marshal(backup); err == nil {
				_ = os.MkdirAll(filepath.Dir(backupPath), 0o700)
				_ = os.WriteFile(backupPath, raw, 0o600)
			}
		}
		for _, svc := range services {
			_ = exec.Command("networksetup", "-setdnsservers", svc, macTUNDNSAddr).Run()
		}
	} else {
		var backup map[string][]string
		if raw, err := os.ReadFile(backupPath); err == nil {
			_ = json.Unmarshal(raw, &backup)
		}
		for _, svc := range services {
			if orig, ok := backup[svc]; ok && len(orig) > 0 {
				args := append([]string{"-setdnsservers", svc}, orig...)
				_ = exec.Command("networksetup", args...).Run()
			} else {
				cur := getMacServiceDNS(svc)
				// Only reset services that actually hold our TUN DNS (avoid wiping untouched custom DNS)
				if len(cur) == 1 && cur[0] == macTUNDNSAddr {
					_ = exec.Command("networksetup", "-setdnsservers", svc, "empty").Run()
				}
			}
		}
		_ = os.Remove(backupPath)
	}
	_ = exec.Command("dscacheutil", "-flushcache").Run()
}

// healStaleSystemTUNDNS restores macOS DNS on startup if a previous crash/SIGKILL/reboot
// left 198.18.0.2 persisted while built-in TUN is NOT running.
func healStaleSystemTUNDNS(tunActive bool) {
	if tunActive {
		return
	}
	for _, svc := range listActiveMacNetworkServices() {
		cur := getMacServiceDNS(svc)
		if len(cur) == 1 && cur[0] == macTUNDNSAddr {
			setSystemTUNDNS(false)
			return
		}
	}
}

func discoverPrimaryMacInterface() string {
	cmd := exec.Command("scutil")
	cmd.Stdin = strings.NewReader("show State:/Network/Global/IPv4\n")
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(out), "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "PrimaryInterface") {
			if idx := strings.IndexByte(line, ':'); idx >= 0 {
				return strings.TrimSpace(line[idx+1:])
			}
		}
	}
	return ""
}

// discoverLocalSystemDNSServers returns the underlying physical NIC / DHCP / user-configured DNS servers
// on macOS even while setSystemTUNDNS(true) has pointed system DNS at 198.18.0.2.
// This keeps corporate split-horizon DNS (`nameserver-policy: system`) working seamlessly under TUN mode.
func discoverLocalSystemDNSServers() []string {
	seen := make(map[string]struct{})
	var out []string
	add := func(raw string) {
		s := strings.TrimSpace(raw)
		if !isValidUpstreamDNSIP(s) {
			return
		}
		if _, ok := seen[s]; ok {
			return
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}

	// 1. Primary interface DHCP packet DNS (works even when networksetup overrode DNS to 198.18.0.2)
	if iface := discoverPrimaryMacInterface(); iface != "" {
		if pkt, err := exec.Command("ipconfig", "getpacket", iface).Output(); err == nil {
			servers, _ := parseMacIPConfigPacketDNS(string(pkt))
			for _, s := range servers {
				add(s)
			}
		}
		if len(out) == 0 {
			if opt, err := exec.Command("ipconfig", "getoption", iface, "domain_name_server").Output(); err == nil {
				for _, tok := range strings.Fields(strings.ReplaceAll(string(opt), ",", " ")) {
					add(tok)
				}
			}
		}
	}

	// 2. Backed-up static custom DNS servers saved before setSystemTUNDNS(true)
	if raw, err := os.ReadFile(macDNSBackupPath()); err == nil {
		var backup map[string][]string
		if json.Unmarshal(raw, &backup) == nil {
			for _, servers := range backup {
				for _, s := range servers {
					add(s)
				}
			}
		}
	}

	// 3. Fallback: non-TUN DNS directly configured on active services
	if len(out) == 0 {
		for _, svc := range listActiveMacNetworkServices() {
			for _, s := range getMacServiceDNS(svc) {
				add(s)
			}
		}
	}
	return out
}

func discoverLocalDNSSearchDomains() []string {
	iface := discoverPrimaryMacInterface()
	if iface == "" {
		return nil
	}
	pkt, err := exec.Command("ipconfig", "getpacket", iface).Output()
	if err != nil {
		return nil
	}
	_, doms := parseMacIPConfigPacketDNS(string(pkt))
	return doms
}

func setSystemProxy(enable bool, host string, port int) error {
	services := listActiveMacNetworkServices()
	bypass := []string{
		"127.0.0.1", "localhost", "*.local",
		"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10",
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

func parseMacNetworksetupProxy(out []byte) (enabled bool, host string, port int) {
	for _, raw := range strings.Split(string(out), "\n") {
		line := strings.TrimSpace(raw)
		if idx := strings.IndexByte(line, ':'); idx > 0 {
			k := strings.ToLower(strings.TrimSpace(line[:idx]))
			v := strings.TrimSpace(line[idx+1:])
			switch k {
			case "enabled":
				enabled = strings.EqualFold(v, "yes")
			case "server":
				host = v
			case "port":
				if p, err := strconv.Atoi(v); err == nil && p > 0 {
					port = p
				}
			}
		}
	}
	return enabled, host, port
}

// readSystemProxyState inspects active macOS network services for any enabled HTTP/HTTPS/SOCKS system proxy.
// If any active service points to a non-SmartRealm proxy (hijack/conflict), that entry is returned preferentially.
func readSystemProxyState() (enabled bool, host string, port int) {
	services := listActiveMacNetworkServices()
	var ownFound bool
	var ownHost string
	var ownPort int
	flags := []string{"-getwebproxy", "-getsecurewebproxy", "-getsocksfirewallproxy"}
	for _, svc := range services {
		for _, fl := range flags {
			out, err := exec.Command("networksetup", fl, svc).Output()
			if err != nil {
				continue
			}
			en, h, p := parseMacNetworksetupProxy(out)
			if !en || h == "" || p <= 0 {
				continue
			}
			if !isOwnLoopbackProxy(h, p) {
				return true, h, p
			}
			ownFound = true
			ownHost = h
			ownPort = p
		}
	}
	if ownFound {
		return true, ownHost, ownPort
	}
	return false, "", 0
}
