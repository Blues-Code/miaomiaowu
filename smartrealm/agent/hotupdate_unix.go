//go:build !windows && !darwin

package main

import (
	"context"
	"fmt"
	"os"
	"syscall"
	"time"
)

func waitForPIDExit(pid int, maxWait time.Duration) {
	if pid <= 0 || pid == os.Getpid() {
		return
	}
	deadline := time.Now().Add(maxWait)
	for time.Now().Before(deadline) {
		if err := syscall.Kill(pid, 0); err != nil {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func atomicSwapAndRestart(exePath, tmpPath string, beforeExec func(), _ bool) error {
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

func stagePlatformSignedApp(_ context.Context, _ []string, _, _ string) (*stagedUpgrade, error) {
	return nil, nil
}

func commitStagedSignedApp(_ *stagedUpgrade, _ func(), _ bool) error {
	return fmt.Errorf("signed .app swap unsupported on this OS")
}
