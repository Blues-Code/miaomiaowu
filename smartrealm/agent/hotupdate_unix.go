//go:build !windows

package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"syscall"
)

func atomicSwapAndRestart(exePath, tmpPath string, beforeExec func()) error {
	if err := os.Chmod(tmpPath, 0o755); err != nil {
		return err
	}
	if runtime.GOOS == "darwin" {
		// Unlink old binary first so the running process keeps its old valid inode
		// intact in memory while the new binary takes the path cleanly.
		_ = os.Remove(exePath)
	}
	if err := os.Rename(tmpPath, exePath); err != nil {
		return err
	}
	if runtime.GOOS == "darwin" {
		// CRITICAL on Apple Silicon / macOS 15+: refresh bundle metadata/icon and re-sign
		// the enclosing .app bundle immediately after replacing Contents/MacOS/<bin> so
		// AMFI/Launch Constraints never kill the updated app with SIGKILL (Code Signature Invalid)!
		if appDir := detectMacAppBundle(exePath); appDir != "" {
			if !syncMacAppBundleMetadata(appDir, exePath, false) {
				_ = exec.Command("/usr/bin/xattr", "-dr", "com.apple.quarantine", appDir).Run()
				_ = exec.Command("/usr/bin/codesign", "--force", "--deep", "--sign", "-", appDir).Run()
			}
		} else {
			_ = exec.Command("/usr/bin/codesign", "--force", "--sign", "-", exePath).Run()
		}
	}
	if beforeExec != nil {
		beforeExec()
	}
	if runtime.GOOS == "darwin" {
		// On macOS, syscall.Exec reuses the same PID and WindowServer drops the
		// NSStatusBar tray icon. Spawn a detached child with a fresh PID instead
		// of relying on LaunchAgent KeepAlive=true (so user Quit / Force Quit is always respected).
		// Also clear any legacy in-memory launchd KeepAlive job after the old PID exits
		// so launchd never enters a 10s respawn/pop-to-front loop.
		cmd := exec.Command("/bin/sh", "-c", `sleep 0.45; /bin/launchctl remove ai.smartrealm.agent >/dev/null 2>&1 || true; exec "$1" run >/dev/null 2>&1`, "_", exePath)
		cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
		_ = cmd.Start()
		os.Exit(0)
	}
	// Replace current process image in-place on Linux/OpenWrt.
	return syscall.Exec(exePath, os.Args, os.Environ())
}

// atomicSwapMacAppAndRestart atomically replaces an entire macOS .app bundle with a
// pre-signed .app bundle (signed with our persistent certificate) without running ad-hoc
// codesign on the user's Mac, so macOS TCC (Accessibility + Screen Recording) stays intact!
func atomicSwapMacAppAndRestart(appDir, newAppDir, targetExe string, beforeExec func()) error {
	_ = exec.Command("/usr/bin/xattr", "-dr", "com.apple.quarantine", newAppDir).Run()
	oldAppDir := appDir + ".old"
	_ = os.RemoveAll(oldAppDir)
	if err := os.Rename(appDir, oldAppDir); err != nil {
		return err
	}
	if err := os.Rename(newAppDir, appDir); err != nil {
		_ = os.Rename(oldAppDir, appDir)
		return err
	}
	_ = os.RemoveAll(oldAppDir)
	_ = os.RemoveAll(filepath.Dir(newAppDir))
	if beforeExec != nil {
		beforeExec()
	}
	cmd := exec.Command("/bin/sh", "-c", `sleep 0.45; /bin/launchctl remove ai.smartrealm.agent >/dev/null 2>&1 || true; exec "$1" run >/dev/null 2>&1`, "_", targetExe)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	_ = cmd.Start()
	os.Exit(0)
	return nil
}
