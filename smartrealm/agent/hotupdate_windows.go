//go:build windows

package main

import (
	"os"
	"os/exec"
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
	var startErr error
	for attempt := 0; attempt < 5; attempt++ {
		cmd := exec.Command(exePath, args...)
		hideSubprocessWindow(cmd)
		if startErr = cmd.Start(); startErr == nil {
			os.Exit(0)
			return nil
		}
		// Windows Defender real-time scan can briefly lock a freshly renamed .exe
		time.Sleep(500 * time.Millisecond)
	}
	return startErr
}
