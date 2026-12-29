//go:build !windows

package main

import "errors"

func upgradeStagingPath(exePath string) (string, error) { return exePath + ".new", nil }

func commitBinaryUpgrade(st *stagedUpgrade, beforeExec func(), interactive bool) error {
	return atomicSwapAndRestart(st.ExePath, st.TmpPath, beforeExec, interactive)
}

func handOverToProtectedProgram() bool { return false }

func adoptProtectedProgram() {}

func runsWithoutWriteAccess() bool { return false }

var errWindowsOnly = errors.New("只在 Windows 上可用")

func cmdInstallProgram([]string) error { return errWindowsOnly }

func cmdApplyUpdate() error { return errWindowsOnly }

func cmdUninstallProgram() error { return errWindowsOnly }
