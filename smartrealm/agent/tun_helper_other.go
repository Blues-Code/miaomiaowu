//go:build !windows

package main

import (
	"context"
	"errors"
	"os/exec"
	"syscall"
)

// 其他系统不需要管理员助手（macOS 见 core_trust_darwin.go）。写成变量是为了在这里也能测试助手的流程。
var (
	needsTUNHelper   = func(bool) bool { return false }
	runTUNHelperTask = func() error { return errWindowsOnly }
)

func tunHelperHome(m *CoreManager) string { return m.coreDir() }

func tunProcessAlive(pid int) bool { return !errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) }

func cleanTUNHome() {}

func bindToThisProcess(*exec.Cmd) error { return nil }

func (m *CoreManager) refreshTUNProviders() {}

func (m *CoreManager) awaitTUNProviders() {}

func (m *CoreManager) installProtectedEngine(context.Context, string) error { return errWindowsOnly }

func (m *CoreManager) tunNeedsConfirmation() bool { return false }

func cmdTUNEngine() error { return errWindowsOnly }

func cmdTUNAuthorize([]string) error { return errWindowsOnly }
