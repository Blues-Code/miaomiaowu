//go:build windows

package main

import (
	"os"
	"os/exec"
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
	cmd := exec.Command(exePath, os.Args[1:]...)
	if err := cmd.Start(); err != nil {
		return err
	}
	os.Exit(0)
	return nil
}
