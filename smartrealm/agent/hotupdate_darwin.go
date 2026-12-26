//go:build darwin

package main

import (
	"context"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
)

func atomicSwapAndRestart(exePath, tmpPath string, beforeExec func()) error {
	if err := os.Chmod(tmpPath, 0o755); err != nil {
		return err
	}
	// Unlink old binary first so the running process keeps its old valid inode
	// intact in memory while the new binary takes the path cleanly.
	_ = os.Remove(exePath)
	if err := os.Rename(tmpPath, exePath); err != nil {
		return err
	}
	// Refresh bundle metadata/icon ONLY when not already signed with our persistent certificate,
	// so we never overwrite a persistent cert with ad-hoc signing and revoke macOS TCC.
	if appDir := detectMacAppBundle(exePath); appDir != "" {
		if !isMacAppSignedWithCertificate(appDir) && !syncMacAppBundleMetadata(appDir, exePath, false) {
			_ = exec.Command("/usr/bin/xattr", "-dr", "com.apple.quarantine", appDir).Run()
			_ = exec.Command("/usr/bin/codesign", "--force", "--deep", "--sign", "-", appDir).Run()
		}
	} else {
		_ = exec.Command("/usr/bin/codesign", "--force", "--sign", "-", exePath).Run()
	}
	if beforeExec != nil {
		beforeExec()
	}
	cmd := exec.Command("/bin/sh", "-c", `sleep 0.45; /bin/launchctl remove ai.smartrealm.agent >/dev/null 2>&1 || true; exec "$1" run >/dev/null 2>&1`, "_", exePath)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("spawn upgraded darwin process: %w", err)
	}
	os.Exit(0)
	return nil
}

// tryPlatformSignedAppUpgrade downloads and atomically swaps the pre-signed 灵域.app bundle
// on macOS so our persistent Code Signing certificate stays intact and macOS TCC never revokes permissions.
// Returns (true, nil) when handled; returns (false, err) to let caller fall back cleanly.
func tryPlatformSignedAppUpgrade(ctx context.Context, server, targetVersion, exePath string, beforeExec func()) (bool, error) {
	appDir := detectMacAppBundle(exePath)
	if appDir == "" {
		return false, nil
	}
	tarAsset := fmt.Sprintf("smartrealm-app-darwin-%s.tar.gz", runtime.GOARCH)
	tarBytes, err := downloadVerifiedReleaseAsset(ctx, server, targetVersion, tarAsset)
	if err != nil || len(tarBytes) == 0 {
		return false, err
	}
	stageDir := filepath.Join(filepath.Dir(appDir), ".smartrealm-upgrade-stage")
	_ = os.RemoveAll(stageDir)
	defer func() { _ = os.RemoveAll(stageDir) }()

	if err := os.MkdirAll(stageDir, 0o755); err != nil {
		return false, fmt.Errorf("mkdir stage: %w", err)
	}
	tarPath := filepath.Join(stageDir, tarAsset)
	if err := os.WriteFile(tarPath, tarBytes, 0o600); err != nil {
		return false, fmt.Errorf("write tarball: %w", err)
	}
	if out, err := exec.CommandContext(ctx, "/usr/bin/tar", "-xzf", tarPath, "-C", stageDir).CombinedOutput(); err != nil {
		return false, fmt.Errorf("extract tarball: %s (%w)", strings.TrimSpace(string(out)), err)
	}
	newAppDir := filepath.Join(stageDir, "灵域.app")
	newExe := filepath.Join(newAppDir, "Contents", "MacOS", "SmartRealm")
	setUpgradeProgress(trayUpgradeState{
		Active:        true,
		TargetVersion: targetVersion,
		Stage:         "testing",
		Message:       "正在校验签名并运行新版本自检…",
		Percent:       95,
	})
	smokeCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	out, err := exec.CommandContext(smokeCtx, newExe, "version").CombinedOutput()
	cancel()
	if err != nil || !strings.Contains(string(out), "smartrealm-agent "+targetVersion) {
		return false, fmt.Errorf("smoke test failed: %q (%v)", strings.TrimSpace(string(out)), err)
	}

	setUpgradeProgress(trayUpgradeState{
		Active:        true,
		TargetVersion: targetVersion,
		Stage:         "restarting",
		Message:       "验签通过，正在保持系统授权并平滑重启…",
		Percent:       100,
	})
	_ = exec.Command("/usr/bin/xattr", "-dr", "com.apple.quarantine", newAppDir).Run()
	oldAppDir := appDir + ".old"
	_ = os.RemoveAll(oldAppDir)
	if err := os.Rename(appDir, oldAppDir); err != nil {
		return false, fmt.Errorf("backup old app: %w", err)
	}
	if err := os.Rename(newAppDir, appDir); err != nil {
		_ = os.Rename(oldAppDir, appDir)
		return false, fmt.Errorf("swap new app: %w", err)
	}
	targetExe := filepath.Join(appDir, "Contents", "MacOS", "SmartRealm")
	cmd := exec.Command("/bin/sh", "-c", `sleep 0.45; /bin/launchctl remove ai.smartrealm.agent >/dev/null 2>&1 || true; exec "$1" run >/dev/null 2>&1`, "_", targetExe)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		// Roll back atomically so the user is never left with a dead app
		log.Printf("hot-upgrade: spawn failed (%v), rolling back .app bundle", err)
		_ = os.Rename(appDir, newAppDir)
		_ = os.Rename(oldAppDir, appDir)
		return false, fmt.Errorf("spawn upgraded app: %w", err)
	}
	if beforeExec != nil {
		beforeExec()
	}
	_ = os.RemoveAll(oldAppDir)
	_ = os.RemoveAll(stageDir)
	os.Exit(0)
	return true, nil
}
