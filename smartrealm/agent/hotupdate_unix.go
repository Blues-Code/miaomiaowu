//go:build !windows

package main

import (
	"os"
	"os/exec"
	"runtime"
	"syscall"
)

func atomicSwapAndRestart(exePath, tmpPath string, beforeExec func()) error {
	if err := os.Chmod(tmpPath, 0o755); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, exePath); err != nil {
		return err
	}
	if beforeExec != nil {
		beforeExec()
	}
	if runtime.GOOS == "darwin" {
		// On macOS, syscall.Exec reuses the same PID and WindowServer drops the
		// NSStatusBar tray icon. Spawn a detached child with a fresh PID instead
		// of relying on LaunchAgent KeepAlive=true (so user Quit / Force Quit is always respected).
		cmd := exec.Command("/bin/sh", "-c", `sleep 0.45; exec "$1" run >/dev/null 2>&1`, "_", exePath)
		cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
		_ = cmd.Start()
		os.Exit(0)
	}
	// Replace current process image in-place on Linux/OpenWrt.
	return syscall.Exec(exePath, os.Args, os.Environ())
}
