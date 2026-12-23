//go:build !windows

package main

import (
	"os"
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
		// NSStatusBar tray icon. Exiting cleanly lets LaunchAgent (KeepAlive=true)
		// spawn a fresh PID immediately with the menu bar icon intact.
		os.Exit(0)
	}
	// Replace current process image in-place on Linux/OpenWrt.
	return syscall.Exec(exePath, os.Args, os.Environ())
}
