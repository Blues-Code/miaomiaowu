//go:build darwin

package main

/*
#cgo CFLAGS: -x objective-c -fobjc-arc
#cgo LDFLAGS: -framework Cocoa -framework WebKit -framework QuartzCore
#include <stdlib.h>

void sr_mac_start(const char *panelURL, const void *iconBytes, int iconLen, const void *appIconBytes, int appIconLen, int autoShow);
void sr_mac_set_icon(const void *iconBytes, int iconLen);
void sr_mac_set_status_mode(int mode);
void sr_mac_set_tooltip(const char *tip);
void sr_mac_open_remote_window(const char *urlStr, const char *title);
void sr_mac_open_remote_desk(const char *urlStr, const char *title);
void sr_mac_set_remote_desk_title(const char *title);
void sr_mac_close_remote_desk(void);
void sr_mac_window_mode(const char *mode);
void sr_mac_show_popover(void);
void sr_mac_show_perm_drag_helper(const char *kind, const char *appPath);
void sr_mac_hide_perm_drag_helper(void);
void sr_mac_notify(const char *title, const char *body);
void sr_mac_stop(void);
void sr_mac_terminate_ready(void);
int sr_mac_quit_app(int pid);
*/
import "C"
import (
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"unsafe"
)

// buildMacAppIconICNS converts the embedded 1024x1024 appIconPNG into a native
// macOS AppIcon.icns inside Contents/Resources using built-in sips + iconutil.
func buildMacAppIconICNS(resourcesDir string) error {
	if len(appIconPNG) == 0 {
		return nil
	}
	tmpDir, err := os.MkdirTemp("", "sr-icns-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmpDir)

	srcPNG := filepath.Join(tmpDir, "app_icon.png")
	if err := os.WriteFile(srcPNG, appIconPNG, 0o644); err != nil {
		return err
	}
	iconsetDir := filepath.Join(tmpDir, "AppIcon.iconset")
	if err := os.MkdirAll(iconsetDir, 0o755); err != nil {
		return err
	}
	sizes := []int{16, 32, 128, 256, 512}
	for _, sz := range sizes {
		out1 := filepath.Join(iconsetDir, fmt.Sprintf("icon_%dx%d.png", sz, sz))
		if err := exec.Command("/usr/bin/sips", "-z", fmt.Sprintf("%d", sz), fmt.Sprintf("%d", sz), srcPNG, "--out", out1).Run(); err != nil {
			return err
		}
		sz2 := sz * 2
		out2 := filepath.Join(iconsetDir, fmt.Sprintf("icon_%dx%d@2x.png", sz, sz))
		if err := exec.Command("/usr/bin/sips", "-z", fmt.Sprintf("%d", sz2), fmt.Sprintf("%d", sz2), srcPNG, "--out", out2).Run(); err != nil {
			return err
		}
	}
	outICNS := filepath.Join(tmpDir, "AppIcon.icns")
	if err := exec.Command("/usr/bin/iconutil", "-c", "icns", iconsetDir, "-o", outICNS).Run(); err != nil {
		return err
	}
	data, err := os.ReadFile(outICNS)
	if err != nil || len(data) < 1024 {
		return err
	}
	dst := filepath.Join(resourcesDir, "AppIcon.icns")
	tmpDst := dst + ".tmp"
	if err := os.WriteFile(tmpDst, data, 0o644); err != nil {
		return err
	}
	return os.Rename(tmpDst, dst)
}

func cloneExeToFreshInode(exePath string) error {
	src, err := os.Open(exePath)
	if err != nil {
		return err
	}
	defer src.Close()
	tmp := exePath + ".resign.tmp"
	dst, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return err
	}
	if _, err := io.Copy(dst, src); err != nil {
		dst.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := dst.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	_ = os.Remove(exePath)
	return os.Rename(tmp, exePath)
}

// syncMacAppBundleMetadata updates Info.plist, localized display names ("灵域"),
// and AppIcon.icns inside an existing macOS .app bundle so hot-upgraded installs
// immediately show the new brand name and icon in Dock, Finder, and Spotlight.
// isMacAppSignedWithCertificate reports whether appDir carries a real certificate signature
// (e.g. "SmartRealm Code Signing" or Developer ID) rather than an ad-hoc signature.
// Such bundles must never be mutated or re-signed ad-hoc at runtime, or macOS TCC would revoke permissions.
func isMacAppSignedWithCertificate(appDir string) bool {
	if appDir == "" {
		return false
	}
	out, err := exec.Command("/usr/bin/codesign", "-dvv", appDir).CombinedOutput()
	if err != nil {
		return false
	}
	return strings.Contains(string(out), "Authority=")
}

func syncMacAppBundleMetadata(appDir, exePath string, detachRunningInode bool) bool {
	if appDir == "" {
		return false
	}
	if isMacAppSignedWithCertificate(appDir) {
		return false
	}
	contentsDir := filepath.Join(appDir, "Contents")
	resDir := filepath.Join(contentsDir, "Resources")
	plistPath := filepath.Join(contentsDir, "Info.plist")
	zhStringsPath := filepath.Join(resDir, "zh-Hans.lproj", "InfoPlist.strings")

	existingPlist, _ := os.ReadFile(plistPath)
	plistStr := string(existingPlist)
	hasBrand := strings.Contains(plistStr, "<string>灵域</string>") &&
		strings.Contains(plistStr, "<key>LSHasLocalizedDisplayName</key>") &&
		strings.Contains(plistStr, "<string>"+agentVersion+"</string>")
	_, zhErr := os.Stat(zhStringsPath)
	if hasBrand && zhErr == nil {
		return false
	}

	_ = os.MkdirAll(resDir, 0o755)
	_ = buildMacAppIconICNS(resDir)

	locContent := "\"CFBundleDisplayName\" = \"灵域\";\n\"CFBundleName\" = \"灵域\";\n"
	for _, lproj := range []string{"zh-Hans.lproj", "zh_CN.lproj", "en.lproj", "Base.lproj"} {
		dir := filepath.Join(resDir, lproj)
		if os.MkdirAll(dir, 0o755) == nil {
			_ = os.WriteFile(filepath.Join(dir, "InfoPlist.strings"), []byte(locContent), 0o644)
		}
	}

	execName := filepath.Base(exePath)
	if execName == "" || execName == "." {
		execName = "SmartRealm"
	}
	newPlist := fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>灵域</string>
  <key>CFBundleExecutable</key>
  <string>%s</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>ai.smartrealm.app</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>灵域</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>%s</string>
  <key>CFBundleVersion</key>
  <string>%s</string>
  <key>LSHasLocalizedDisplayName</key>
  <true/>
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
`, execName, agentVersion, agentVersion)
	_ = os.WriteFile(plistPath, []byte(newPlist), 0o644)

	if detachRunningInode && exePath != "" {
		// Copy binary to a fresh inode so codesign never mutates mapped pages of the running process.
		_ = cloneExeToFreshInode(exePath)
	}
	_ = exec.Command("/usr/bin/xattr", "-dr", "com.apple.quarantine", appDir).Run()
	_ = exec.Command("/usr/bin/codesign", "--force", "--deep", "--sign", "-", appDir).Run()
	_ = exec.Command("/usr/bin/touch", appDir).Run()
	lsreg := "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
	if _, err := os.Stat(lsreg); err == nil {
		_ = exec.Command(lsreg, "-f", appDir).Run()
	}
	return true
}

// syncMacAppBundleIfNeeded self-heals legacy SmartRealm.app bundles on startup
// before Cocoa initializes NSApplication so Dock immediately reflects "灵域" and the new icon.
func syncMacAppBundleIfNeeded() {
	exePath, err := os.Executable()
	if err != nil {
		return
	}
	if resolved, err := filepath.EvalSymlinks(exePath); err == nil && resolved != "" {
		exePath = resolved
	}
	appDir := detectMacAppBundle(exePath)
	if appDir == "" {
		return
	}
	syncMacAppBundleMetadata(appDir, exePath, true)
}

func init() {
	// Ensure goroutine 1 stays pinned to OS thread 0 for Cocoa NSApplication / WKWebView
	runtime.LockOSThread()
}

var (
	macTrayDispatchMu sync.Mutex
	macLastTooltip    string
)

//export srMacOnRemoteDeskClosed
func srMacOnRemoteDeskClosed() {
	go clearAllRemoteDeskSessionsAndNotify()
}

// srMacShouldTerminate is called on the main thread by applicationShouldTerminate and must not block it.
//
//export srMacShouldTerminate
func srMacShouldTerminate() {
	go func() {
		trayMu.Lock()
		trayActive = false
		trayMu.Unlock()
		runAppTerminateHook(appTerminateMaxWait)
		C.sr_mac_terminate_ready()
	}()
}

// quitGUIApp asks a running Mac app to quit normally; false when the PID is not a GUI app.
func quitGUIApp(pid int) bool {
	return C.sr_mac_quit_app(C.int(pid)) != 0
}

func setMacStatusMode(mode int) {
	macTrayDispatchMu.Lock()
	defer macTrayDispatchMu.Unlock()
	trayMu.Lock()
	if trayStatusMode == mode {
		trayMu.Unlock()
		return
	}
	trayStatusMode = mode
	trayMu.Unlock()
	C.sr_mac_set_status_mode(C.int(mode))
}

func setMacTooltip(st trayState) {
	parts := []string{fmt.Sprintf("灵域 · CloudRealm v%s", agentVersion)}
	if st.Remote.Running && st.Remote.ActiveSessions > 0 {
		parts = append(parts, fmt.Sprintf("⚠ 正在被远程控制 (%d)", st.Remote.ActiveSessions))
	}
	if st.Online {
		node := strings.TrimSpace(st.Node)
		if node == "" {
			node = "代理已连接"
		}
		if st.DelayMs > 0 {
			parts = append(parts, fmt.Sprintf("%s (%dms)", node, st.DelayMs))
		} else {
			parts = append(parts, node)
		}
	} else {
		parts = append(parts, "代理待机")
	}
	if st.Mesh.Running {
		if ip := strings.TrimSpace(st.Mesh.SelfIP); ip != "" {
			parts = append(parts, "组网 "+ip)
		} else {
			parts = append(parts, "组网已连接")
		}
	}
	tip := strings.Join(parts, " · ")

	macTrayDispatchMu.Lock()
	defer macTrayDispatchMu.Unlock()
	if macLastTooltip == tip {
		return
	}
	macLastTooltip = tip

	cTip := C.CString(tip)
	defer C.free(unsafe.Pointer(cTip))
	C.sr_mac_set_tooltip(cTip)
}

func openRemoteViewerWindow(targetURL, title string) {
	targetURL = strings.TrimSpace(targetURL)
	if targetURL == "" {
		return
	}
	trayMu.Lock()
	active := trayActive
	trayMu.Unlock()
	if !active {
		openURLInBrowser(targetURL)
		return
	}
	if strings.TrimSpace(title) == "" {
		title = "灵域 远程桌面"
	}
	cURL := C.CString(targetURL)
	cTitle := C.CString(title)
	defer C.free(unsafe.Pointer(cURL))
	defer C.free(unsafe.Pointer(cTitle))
	C.sr_mac_open_remote_window(cURL, cTitle)
}

func openRemoteDeskWindow(urlStr, title string) {
	urlStr = strings.TrimSpace(urlStr)
	if urlStr == "" {
		return
	}
	trayMu.Lock()
	active := trayActive
	trayMu.Unlock()
	if !active {
		openURLInBrowser(urlStr)
		return
	}
	if strings.TrimSpace(title) == "" {
		title = "灵域 远程桌面"
	}
	cURL := C.CString(urlStr)
	cTitle := C.CString(title)
	defer C.free(unsafe.Pointer(cURL))
	defer C.free(unsafe.Pointer(cTitle))
	C.sr_mac_open_remote_desk(cURL, cTitle)
}

func setRemoteDeskTitle(title string) {
	trayMu.Lock()
	active := trayActive
	trayMu.Unlock()
	if !active || strings.TrimSpace(title) == "" {
		return
	}
	cTitle := C.CString(strings.TrimSpace(title))
	defer C.free(unsafe.Pointer(cTitle))
	C.sr_mac_set_remote_desk_title(cTitle)
}

func setWindowDarkTheme(_ string) {}

func closeRemoteDeskWindow() {
	trayMu.Lock()
	active := trayActive
	trayMu.Unlock()
	if active {
		C.sr_mac_close_remote_desk()
	}
}

func setMainWindowMode(mode string) {
	trayMu.Lock()
	active := trayActive
	trayMu.Unlock()
	if !active || strings.TrimSpace(mode) == "" {
		return
	}
	cMode := C.CString(strings.TrimSpace(mode))
	defer C.free(unsafe.Pointer(cMode))
	C.sr_mac_window_mode(cMode)
}

func showTrayPanel() {
	trayMu.Lock()
	active := trayActive
	trayMu.Unlock()
	if active {
		C.sr_mac_show_popover()
	}
}

func showMacPermDragHelper(kind, appPath string) {
	trayMu.Lock()
	active := trayActive
	trayMu.Unlock()
	if !active || strings.TrimSpace(appPath) == "" {
		return
	}
	cKind := C.CString(kind)
	cPath := C.CString(appPath)
	defer C.free(unsafe.Pointer(cKind))
	defer C.free(unsafe.Pointer(cPath))
	C.sr_mac_show_perm_drag_helper(cKind, cPath)
}

func hideMacPermDragHelper() {
	trayMu.Lock()
	active := trayActive
	trayMu.Unlock()
	if active {
		C.sr_mac_hide_perm_drag_helper()
	}
}

func stopTray() {
	trayMu.Lock()
	active := trayActive
	trayActive = false
	trayMu.Unlock()
	if active {
		C.sr_mac_stop()
	}
}

func runWithTray(ctx context.Context, cancel context.CancelFunc, headless bool, serverURL string, cb trayCallbacks, worker func()) {
	if headless {
		worker()
		return
	}

	panelURL, stopPanel := startLocalPanelServer(ctx, cancel, serverURL, cb)
	defer stopPanel()

	trayMu.Lock()
	trayActive = true
	trayIconOnline = -1
	trayStatusMode = -1
	macLastTooltip = ""
	onTrayStatusMode = setMacStatusMode
	onTrayMenuUpdate = setMacTooltip
	trayMu.Unlock()

	setNativeNotifyHook(func(title, body string) bool {
		trayMu.Lock()
		active := trayActive
		trayMu.Unlock()
		if !active {
			return false
		}
		ct := C.CString(title)
		cb := C.CString(body)
		defer C.free(unsafe.Pointer(ct))
		defer C.free(unsafe.Pointer(cb))
		C.sr_mac_notify(ct, cb)
		return true
	})

	go func() {
		worker()
		stopTray()
	}()

	go func() {
		<-ctx.Done()
		stopTray()
	}()

	// Self-heal legacy .app bundle Info.plist / AppIcon.icns BEFORE Cocoa initializes NSApplication
	// so Dock, Finder, and Menu Bar immediately display "灵域" and the new CloudRealm icon.
	syncMacAppBundleIfNeeded()

	cURL := C.CString(panelURL)
	defer C.free(unsafe.Pointer(cURL))
	icon := trayMacOffPNG
	var iconPtr unsafe.Pointer
	if len(icon) > 0 {
		iconPtr = unsafe.Pointer(&icon[0])
	}
	var appIconPtr unsafe.Pointer
	if len(appIconPNG) > 0 {
		appIconPtr = unsafe.Pointer(&appIconPNG[0])
	}
	autoShow := C.int(0)
	if cb.AutoOpenPanel {
		autoShow = C.int(1)
	}
	C.sr_mac_start(cURL, iconPtr, C.int(len(icon)), appIconPtr, C.int(len(appIconPNG)), autoShow)

	trayMu.Lock()
	trayActive = false
	trayMu.Unlock()
	cancel()
}
