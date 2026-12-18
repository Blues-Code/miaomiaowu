//go:build !windows

package main

import (
	"os"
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
	// Replace current process image in-place (same PID, zero LaunchAgent/systemd churn).
	return syscall.Exec(exePath, os.Args, os.Environ())
}
