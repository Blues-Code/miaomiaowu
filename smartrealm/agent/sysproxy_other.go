//go:build !darwin && !windows

package main

import (
	"errors"
	"os"
	"os/exec"
	"syscall"
)

func hideSubprocessWindow(cmd *exec.Cmd) {
	// no-op on linux
}

// detachSubprocess puts managed mihomo in its own OS session so hot-upgrade exec/exit never kills it.
func detachSubprocess(cmd *exec.Cmd, _ bool) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
}

func ensureSystemProxyBypassHosts(hosts ...string) bool {
	return false
}

func setSystemProxy(enable bool, host string, port int) error {
	// Linux desktop environments vary widely; managed mixed-port is always listening on 127.0.0.1:28933
	return nil
}

func setSystemTUNDNS(_ bool)              {}
func healStaleSystemTUNDNS(_ bool)        {}
func discoverLocalSystemDNSServers() []string { return nil }
func discoverLocalDNSSearchDomains() []string { return nil }

func ensureTUNPrivilege(binPath string) error {
	if os.Geteuid() == 0 {
		return nil
	}
	return errors.New("Linux TUN mode requires root or CAP_NET_ADMIN")
}

func stopExternalV2rayN() {
	_ = exec.Command("pkill", "-x", "v2rayN").Run()
}

func readSystemProxyState() (enabled bool, host string, port int) {
	return false, "", 0
}
