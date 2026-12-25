//go:build darwin

package main

/*
#cgo CFLAGS: -x objective-c -fobjc-arc
#cgo LDFLAGS: -framework Cocoa -framework WebKit -framework QuartzCore
#include <stdlib.h>

void sr_mac_start(const char *panelURL, const void *iconBytes, int iconLen, int autoShow);
void sr_mac_set_icon(const void *iconBytes, int iconLen);
void sr_mac_set_tooltip(const char *tip);
void sr_mac_open_remote_window(const char *urlStr, const char *title);
void sr_mac_open_remote_desk(const char *urlStr, const char *title);
void sr_mac_set_remote_desk_title(const char *title);
void sr_mac_close_remote_desk(void);
void sr_mac_window_mode(const char *mode);
void sr_mac_show_popover(void);
void sr_mac_stop(void);
*/
import "C"
import (
	"context"
	"fmt"
	"runtime"
	"strings"
	"unsafe"
)

func init() {
	// Ensure goroutine 1 stays pinned to OS thread 0 for Cocoa NSApplication / WKWebView
	runtime.LockOSThread()
}

func setMacIcon(online bool) {
	trayMu.Lock()
	want := 0
	if online {
		want = 1
	}
	if trayIconOnline == want {
		trayMu.Unlock()
		return
	}
	trayIconOnline = want
	trayMu.Unlock()

	var data []byte
	if online {
		data = trayMacOnPNG
	} else {
		data = trayMacOffPNG
	}
	if len(data) > 0 {
		C.sr_mac_set_icon(unsafe.Pointer(&data[0]), C.int(len(data)))
	}
}

func setMacTooltip(st trayState) {
	var tip string
	if st.Online {
		node := strings.TrimSpace(st.Node)
		if node == "" {
			node = "已连接"
		}
		if st.DelayMs > 0 {
			tip = fmt.Sprintf("SmartRealm v%s · %s (%dms)", agentVersion, node, st.DelayMs)
		} else {
			tip = fmt.Sprintf("SmartRealm v%s · %s", agentVersion, node)
		}
	} else {
		tip = fmt.Sprintf("SmartRealm v%s · 待机中", agentVersion)
	}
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
		title = "SmartRealm 远程桌面"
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
		title = "SmartRealm 远程桌面"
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
	onTrayIconChange = setMacIcon
	onTrayMenuUpdate = setMacTooltip
	trayMu.Unlock()

	go func() {
		worker()
		stopTray()
	}()

	go func() {
		<-ctx.Done()
		stopTray()
	}()

	cURL := C.CString(panelURL)
	defer C.free(unsafe.Pointer(cURL))
	icon := trayMacOffPNG
	var iconPtr unsafe.Pointer
	if len(icon) > 0 {
		iconPtr = unsafe.Pointer(&icon[0])
	}
	autoShow := C.int(0)
	if cb.AutoOpenPanel {
		autoShow = C.int(1)
	}
	C.sr_mac_start(cURL, iconPtr, C.int(len(icon)), autoShow)

	trayMu.Lock()
	trayActive = false
	trayMu.Unlock()
	cancel()
}
