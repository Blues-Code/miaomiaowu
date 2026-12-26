//go:build windows

package main

import (
	"context"
	"log"
	"os"
	"os/exec"
	"syscall"
	"time"
)

func atomicSwapAndRestart(exePath, tmpPath string, beforeExec func()) error {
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
	if beforeExec != nil {
		beforeExec()
	}
	args := os.Args[1:]
	if len(args) == 0 {
		// Silent background restart after hot-upgrade (avoid popping an unexpected Edge window)
		args = []string{"run"}
	}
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
			log.Printf("hot-upgrade: spawned new Windows process pid=%d (%s) — exiting old process", cmd.Process.Pid, exePath)
			os.Exit(0)
			return nil
		}
		log.Printf("hot-upgrade: Windows spawn attempt %d failed: %v", attempt+1, startErr)
		// Windows Defender real-time scan can briefly lock a freshly renamed .exe
		time.Sleep(600 * time.Millisecond)
	}
	// Roll back binary if all spawn attempts failed
	_ = os.Remove(exePath)
	_ = os.Rename(oldPath, exePath)
	return startErr
}

func tryPlatformSignedAppUpgrade(_ context.Context, _, _, _ string, _ func()) (bool, error) {
	return false, nil
}
