//go:build windows

package main

import (
	"os/exec"
	"strconv"
)

// quitGUIApp posts WM_CLOSE; processes without a window simply report an error.
func quitGUIApp(pid int) bool {
	cmd := exec.Command("taskkill", "/PID", strconv.Itoa(pid))
	hideSubprocessWindow(cmd)
	return cmd.Run() == nil
}

// terminatePID: Windows has no gentle signal for windowless processes, so the caller's kill step handles them.
func terminatePID(int) error { return nil }
