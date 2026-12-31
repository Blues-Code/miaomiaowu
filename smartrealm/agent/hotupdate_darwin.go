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

func waitForPIDExit(pid int, maxWait time.Duration) {
	if pid <= 0 || pid == os.Getpid() {
		return
	}
	deadline := time.Now().Add(maxWait)
	for time.Now().Before(deadline) {
		if err := syscall.Kill(pid, 0); err != nil {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func atomicSwapAndRestart(exePath, tmpPath string, beforeExec func(), reopenWindow bool) error {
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
	if err := spawnUpgradedDarwin(os.Getpid(), exePath, reopenWindow); err != nil {
		return fmt.Errorf("spawn upgraded darwin process: %w", err)
	}
	if beforeExec != nil {
		beforeExec()
	}
	os.Exit(0)
	return nil
}

// spawnUpgradedDarwin launches a detached helper shell that waits for the old PID to fully exit
// (releasing single-instance locks and local ports) before starting the upgraded app.
// When targetExe lives inside a .app bundle, it launches via macOS LaunchServices (`open -n -a`)
// so TCC responsible-process attribution (Screen Recording / Accessibility) belongs cleanly to
// 灵域.app rather than /bin/sh. When reopenWindow is true, passes --show so the main window opens.
func spawnUpgradedDarwin(oldPID int, targetExe string, reopenWindow bool) error {
	showFlag := ""
	if reopenWindow {
		showFlag = "--show"
	}
	appDir := detectMacAppBundle(targetExe)
	script := `old_pid="$1"; exe="$2"; app_dir="$3"; show_flag="$4"; i=0
while kill -0 "$old_pid" 2>/dev/null && [ "$i" -lt 150 ]; do
  sleep 0.1
  i=$((i + 1))
done
/bin/launchctl remove ai.smartrealm.agent >/dev/null 2>&1 || true
if [ -n "$app_dir" ] && [ -d "$app_dir" ]; then
  if [ -n "$show_flag" ]; then
    exec /usr/bin/open -n -a "$app_dir" --args run "$show_flag" >/dev/null 2>&1
  else
    exec /usr/bin/open -n -a "$app_dir" --args run >/dev/null 2>&1
  fi
fi
if [ -n "$show_flag" ]; then
  exec "$exe" run "$show_flag" >/dev/null 2>&1
else
  exec "$exe" run >/dev/null 2>&1
fi`
	cmd := exec.Command("/bin/sh", "-c", script, "_", fmt.Sprintf("%d", oldPID), targetExe, appDir, showFlag)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	return cmd.Start()
}

// stagePlatformSignedApp downloads, verifies, extracts, and smoke-tests the pre-signed 灵域.app bundle
// on macOS without swapping or restarting yet, so the user can explicitly confirm installation.
func stagePlatformSignedApp(ctx context.Context, origins []string, targetVersion, exePath string) (*stagedUpgrade, error) {
	appDir := detectMacAppBundle(exePath)
	if appDir == "" {
		return nil, nil
	}
	tarAsset := fmt.Sprintf("smartrealm-app-darwin-%s.tar.gz", runtime.GOARCH)
	asset, err := downloadVerifiedReleaseAsset(ctx, origins, targetVersion, tarAsset)
	tarBytes, srcHost := asset.Data, asset.Host
	if err != nil || len(tarBytes) == 0 {
		return nil, err
	}
	stageDir := filepath.Join(filepath.Dir(appDir), ".smartrealm-upgrade-stage")
	_ = os.RemoveAll(stageDir)
	if err := os.MkdirAll(stageDir, 0o755); err != nil {
		return nil, fmt.Errorf("mkdir stage: %w", err)
	}
	tarPath := filepath.Join(stageDir, tarAsset)
	if err := os.WriteFile(tarPath, tarBytes, 0o600); err != nil {
		_ = os.RemoveAll(stageDir)
		return nil, fmt.Errorf("write tarball: %w", err)
	}
	if out, err := exec.CommandContext(ctx, "/usr/bin/tar", "-xzf", tarPath, "-C", stageDir).CombinedOutput(); err != nil {
		_ = os.RemoveAll(stageDir)
		return nil, fmt.Errorf("extract tarball: %s (%w)", strings.TrimSpace(string(out)), err)
	}
	_ = os.Remove(tarPath)
	newAppDir := filepath.Join(stageDir, "灵域.app")
	newExe := filepath.Join(newAppDir, "Contents", "MacOS", "SmartRealm")
	setUpgradeProgress(trayUpgradeState{
		Active:        true,
		TargetVersion: targetVersion,
		Stage:         "testing",
		Message:       "正在校验签名并测试新版客户端能否启动…",
		BytesDone:     int64(len(tarBytes)),
		BytesTotal:    int64(len(tarBytes)),
		Percent:       95,
		SourceOrigin:  srcHost,
	})
	smokeCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	out, err := exec.CommandContext(smokeCtx, newExe, "version").CombinedOutput()
	cancel()
	if err != nil || !strings.Contains(string(out), "smartrealm-agent "+targetVersion) {
		_ = os.RemoveAll(stageDir)
		return nil, fmt.Errorf("smoke test failed: %q (%v)", strings.TrimSpace(string(out)), err)
	}
	return &stagedUpgrade{
		Version:   targetVersion,
		Kind:      "mac_app",
		ExePath:   exePath,
		AppDir:    appDir,
		StageDir:  stageDir,
		NewAppDir: newAppDir,
		TotalSize: int64(len(tarBytes)),
		Origin:    srcHost,
	}, nil
}

// commitStagedSignedApp atomically swaps the pre-staged signed 灵域.app bundle and spawns the upgraded app.
func commitStagedSignedApp(st *stagedUpgrade, beforeExec func(), reopenWindow bool) error {
	if st == nil || st.AppDir == "" || st.NewAppDir == "" {
		return fmt.Errorf("invalid staged macOS app")
	}
	if _, err := os.Stat(st.NewAppDir); err != nil {
		return fmt.Errorf("staged app missing: %w", err)
	}
	_ = exec.Command("/usr/bin/xattr", "-dr", "com.apple.quarantine", st.NewAppDir).Run()
	oldAppDir := st.AppDir + ".old"
	_ = os.RemoveAll(oldAppDir)
	if err := os.Rename(st.AppDir, oldAppDir); err != nil {
		return fmt.Errorf("backup old app: %w", err)
	}
	if err := os.Rename(st.NewAppDir, st.AppDir); err != nil {
		_ = os.Rename(oldAppDir, st.AppDir)
		return fmt.Errorf("swap new app: %w", err)
	}
	targetExe := filepath.Join(st.AppDir, "Contents", "MacOS", "SmartRealm")
	// Spawn PID-waiting relaunch helper BEFORE beforeExec() (which invokes stopTray() / NSApp terminate),
	// so rollback stays clean on spawn failure and NSApp terminate can never race ahead of spawning.
	if err := spawnUpgradedDarwin(os.Getpid(), targetExe, reopenWindow); err != nil {
		log.Printf("hot-upgrade: spawn failed (%v), rolling back .app bundle", err)
		_ = os.Rename(st.AppDir, st.NewAppDir)
		_ = os.Rename(oldAppDir, st.AppDir)
		return fmt.Errorf("spawn upgraded app: %w", err)
	}
	_ = os.RemoveAll(oldAppDir)
	if st.StageDir != "" {
		_ = os.RemoveAll(st.StageDir)
	}
	if beforeExec != nil {
		beforeExec()
	}
	os.Exit(0)
	return nil
}
