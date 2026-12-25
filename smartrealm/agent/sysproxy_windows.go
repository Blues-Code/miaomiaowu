//go:build windows

package main

import (
	"errors"
	"fmt"
	"os/exec"
	"syscall"
)

const (
	winInetSettingsChanged = 39
	winInetRefresh         = 37
)

func hideSubprocessWindow(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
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

func setSystemProxy(enable bool, host string, port int) error {
	const key = `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`
	if enable {
		server := fmt.Sprintf("%s:%d", host, port)
		override := "localhost;127.*;10.*;172.16.*;172.17.*;172.18.*;172.19.*;172.20.*;172.21.*;172.22.*;172.23.*;172.24.*;172.25.*;172.26.*;172.27.*;172.28.*;172.29.*;172.30.*;172.31.*;192.168.*;100.64.*;*.cmcm.com;<local>"
		if err := runHiddenReg("add", key, "/v", "ProxyServer", "/t", "REG_SZ", "/d", server, "/f"); err != nil {
			return err
		}
		if err := runHiddenReg("add", key, "/v", "ProxyOverride", "/t", "REG_SZ", "/d", override, "/f"); err != nil {
			return err
		}
		if err := runHiddenReg("add", key, "/v", "ProxyEnable", "/t", "REG_DWORD", "/d", "1", "/f"); err != nil {
			return err
		}
	} else {
		if err := runHiddenReg("add", key, "/v", "ProxyEnable", "/t", "REG_DWORD", "/d", "0", "/f"); err != nil {
			return err
		}
	}
	notifyWinINetProxyChange()
	return nil
}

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
