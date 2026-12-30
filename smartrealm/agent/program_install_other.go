//go:build !windows

package main

import (
	"errors"
	"os"
)

func upgradeStagingPath(exePath string) (string, error) { return exePath + ".new", nil }

func commitBinaryUpgrade(st *stagedUpgrade, beforeExec func(), interactive bool) error {
	return atomicSwapAndRestart(st.ExePath, st.TmpPath, beforeExec, interactive)
}

func handOverToProtectedProgram() bool { return false }

func adoptProtectedProgram() {}

func runsWithoutWriteAccess() bool { return false }

// 只有 Windows 能自选安装目录，其他系统的数据总在用户目录。
func dataDirPlaces(home string) (want string, others []string) {
	return migrateLegacyDataDir(home), nil
}

func createPrivateDir(dir string) error { return os.MkdirAll(dir, 0o700) }

func stopEngineIn(string) {}

var errWindowsOnly = errors.New("只在 Windows 上可用")

func cmdInstallProgram([]string) error { return errWindowsOnly }

func cmdApplyUpdate() error { return errWindowsOnly }

func cmdUninstallProgram() error { return errWindowsOnly }
