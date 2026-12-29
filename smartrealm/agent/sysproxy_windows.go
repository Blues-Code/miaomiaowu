//go:build windows

package main

import (
	"errors"
	"fmt"
	"os/exec"
	"strings"
	"syscall"
)

const (
	winInetSettingsChanged = 39
	winInetRefresh         = 37
	winInetRegKey          = `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`
)

func hideSubprocessWindow(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
}

// detachSubprocess isolates managed mihomo into its own Windows process group (and breaks away
// from parent Job Objects when permitted) so hot-upgrade parent exit never terminates mihomo.exe.
func detachSubprocess(cmd *exec.Cmd, breakaway bool) {
	const (
		createNoWindow         = 0x08000000
		createBreakawayFromJob = 0x01000000
	)
	flags := uint32(syscall.CREATE_NEW_PROCESS_GROUP | createNoWindow)
	if breakaway {
		flags |= createBreakawayFromJob
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: flags,
	}
}

func notifyWinINetProxyChange() {
	wininet := syscall.NewLazyDLL("wininet.dll")
	proc := wininet.NewProc("InternetSetOptionW")
	_, _, _ = proc.Call(0, winInetSettingsChanged, 0, 0)
	_, _, _ = proc.Call(0, winInetRefresh, 0, 0)
}

func runHiddenReg(args ...string) error {
	cmd := exec.Command("reg", args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("reg %v: %s (%w)", args, string(out), err)
	}
	return nil
}

func queryHiddenRegValue(valueName string) (string, bool) {
	cmd := exec.Command("reg", "query", winInetRegKey, "/v", valueName)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	out, err := cmd.CombinedOutput()
	if err != nil {
		return "", false
	}
	for _, line := range strings.Split(string(out), "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(strings.ToLower(line), strings.ToLower(valueName)) {
			continue
		}
		// Format: "<Name>    REG_SZ|REG_DWORD    <Data>"
		fields := strings.Fields(line)
		if len(fields) >= 3 {
			idx := strings.Index(line, fields[1])
			if idx >= 0 {
				rest := strings.TrimSpace(line[idx+len(fields[1]):])
				return rest, true
			}
			return fields[2], true
		}
		if len(fields) == 2 {
			return "", true
		}
	}
	return "", false
}

// ensureSystemProxyBypassHosts ensures that when Windows System Proxy (ProxyEnable=1) is active
// — whether managed by our built-in Mihomo or external v2rayN/Clash — the given domestic mesh hosts
// are included in ProxyOverride so WinHTTP / tshttpproxy dials them directly instead of stalling.
func ensureSystemProxyBypassHosts(hosts ...string) bool {
	if len(hosts) == 0 {
		return false
	}
	enableVal, ok := queryHiddenRegValue("ProxyEnable")
	if !ok {
		return false
	}
	ev := strings.ToLower(strings.TrimSpace(enableVal))
	if ev != "0x1" && ev != "1" {
		return false
	}
	existing, _ := queryHiddenRegValue("ProxyOverride")
	if strings.TrimSpace(existing) == "" {
		existing = baseWindowsProxyOverride
	}
	merged, changed := mergeWindowsProxyOverride(existing, hosts)
	if !changed {
		return false
	}
	if err := runHiddenReg("add", winInetRegKey, "/v", "ProxyOverride", "/t", "REG_SZ", "/d", merged, "/f"); err != nil {
		return false
	}
	notifyWinINetProxyChange()
	return true
}

func setSystemProxy(enable bool, host string, port int) error {
	if enable {
		server := fmt.Sprintf("%s:%d", host, port)
		override := defaultWindowsProxyOverride(managedProxyBypassHosts())
		if err := runHiddenReg("add", winInetRegKey, "/v", "ProxyServer", "/t", "REG_SZ", "/d", server, "/f"); err != nil {
			return err
		}
		if err := runHiddenReg("add", winInetRegKey, "/v", "ProxyOverride", "/t", "REG_SZ", "/d", override, "/f"); err != nil {
			return err
		}
		if err := runHiddenReg("add", winInetRegKey, "/v", "ProxyEnable", "/t", "REG_DWORD", "/d", "1", "/f"); err != nil {
			return err
		}
	} else {
		if err := runHiddenReg("add", winInetRegKey, "/v", "ProxyEnable", "/t", "REG_DWORD", "/d", "0", "/f"); err != nil {
			return err
		}
	}
	notifyWinINetProxyChange()
	return nil
}

func setSystemTUNDNS(_ bool)              {}
func healStaleSystemTUNDNS(_ bool)        {}
func discoverLocalSystemDNSServers() []string { return nil }
func discoverLocalDNSSearchDomains() []string { return nil }

func ensureTUNPrivilege(binPath string) error {
	// Check whether current process has Administrator privileges (required by Wintun)
	cmd := exec.Command("net", "session")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	if err := cmd.Run(); err != nil {
		return errors.New("Windows TUN 模式需要以管理员身份运行 SmartRealm Agent（系统代理模式无需管理员权限）")
	}
	return nil
}

// stopExternalV2rayN gracefully closes v2rayN on Windows so it releases system proxy cleanly.
func stopExternalV2rayN() {
	cmd := exec.Command("taskkill", "/IM", "v2rayN.exe", "/T")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	if err := cmd.Run(); err != nil {
		cmd2 := exec.Command("taskkill", "/IM", "v2rayN.exe", "/F", "/T")
		cmd2.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
		_ = cmd2.Run()
	}
}

func readSystemProxyState() (enabled bool, host string, port int) {
	enableVal, ok := queryHiddenRegValue("ProxyEnable")
	if !ok {
		return false, "", 0
	}
	ev := strings.ToLower(strings.TrimSpace(enableVal))
	if ev != "0x1" && ev != "1" {
		return false, "", 0
	}
	rawServer, _ := queryHiddenRegValue("ProxyServer")
	h, p := parseWinProxyServerString(rawServer)
	return true, h, p
}
