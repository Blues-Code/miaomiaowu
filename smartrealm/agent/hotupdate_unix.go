//go:build !windows && !darwin

package main

import (
	"context"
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
	// Replace current process image in-place on Linux/OpenWrt.
	return syscall.Exec(exePath, os.Args, os.Environ())
}

func tryPlatformSignedAppUpgrade(_ context.Context, _, _, _ string, _ func()) (bool, error) {
	return false, nil
}
