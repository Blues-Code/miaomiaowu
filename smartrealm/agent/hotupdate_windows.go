//go:build windows

package main

import (
	"context"
	"fmt"
	"log"
	"os"
	"os/exec"
	"syscall"
	"time"
)

func waitForPIDExit(pid int, maxWait time.Duration) {
	if pid <= 0 || pid == os.Getpid() {
		return
	}
	const synchronize = 0x00100000
	h, err := syscall.OpenProcess(synchronize, false, uint32(pid))
	if err != nil {
		return
	}
	defer syscall.CloseHandle(h)
	ms := uint32(maxWait.Milliseconds())
	if ms == 0 {
		ms = 10000
	}
	_, _ = syscall.WaitForSingleObject(h, ms)
}

func atomicSwapAndRestart(exePath, tmpPath string, beforeExec func(), reopenWindow bool) error {
	oldPath := exePath + ".old"
	_ = os.Remove(oldPath)
	if err := os.Rename(exePath, oldPath); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, exePath); err != nil {
		// Rollback if move fails
		_ = os.Rename(oldPath, exePath)
		return err
	}
	startErr := startReplacement(exePath, beforeExec, reopenWindow)
	// Roll back binary if all spawn attempts failed
	_ = os.Remove(exePath)
	_ = os.Rename(oldPath, exePath)
	return startErr
}

// startReplacement starts the new program and ends this one; it only returns if that failed.
func startReplacement(exePath string, beforeExec func(), reopenWindow bool) error {
	args := []string{"run", "--wait-pid", fmt.Sprintf("%d", os.Getpid())}
	if reopenWindow {
		args = append(args, "--show")
	}
	args = append(args, preserveConfigArgs(os.Args[1:])...)

	const (
		createNoWindow  = 0x08000000
		detachedProcess = 0x00000008
	)
	var startErr error
	for attempt := 0; attempt < 6; attempt++ {
		cmd := exec.Command(exePath, args...)
		cmd.SysProcAttr = &syscall.SysProcAttr{
			HideWindow:    true,
			CreationFlags: syscall.CREATE_NEW_PROCESS_GROUP | createNoWindow | detachedProcess,
		}
		if startErr = cmd.Start(); startErr == nil {
			log.Printf("hot-upgrade: spawned new Windows process pid=%d (reopen=%v, waiting for old pid=%d)", cmd.Process.Pid, reopenWindow, os.Getpid())
			if beforeExec != nil {
				beforeExec()
			}
			os.Exit(0)
			return nil
		}
		log.Printf("hot-upgrade: Windows spawn attempt %d failed: %v", attempt+1, startErr)
		// Windows Defender real-time scan can briefly lock a freshly renamed .exe
		time.Sleep(600 * time.Millisecond)
	}
	return startErr
}

func stagePlatformSignedApp(_ context.Context, _ []string, _, _ string) (*stagedUpgrade, error) {
	return nil, nil
}

func commitStagedSignedApp(_ *stagedUpgrade, _ func(), _ bool) error {
	return fmt.Errorf("signed .app swap unsupported on windows")
}
