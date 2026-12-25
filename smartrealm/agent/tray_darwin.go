//go:build darwin

package main

/*
#cgo CFLAGS: -x objective-c -fobjc-arc
#cgo LDFLAGS: -framework Cocoa -framework WebKit
#include <stdlib.h>

void sr_mac_start(const char *panelURL, const void *iconBytes, int iconLen, int autoShow, int showMenuBar);
void sr_mac_set_icon(const void *iconBytes, int iconLen);
void sr_mac_set_tooltip(const char *tip);
void sr_mac_update_menu(const char *title, const char *detail, int sysProxyOn, int tunOn, int remoteOn);
void sr_mac_set_menubar_visible(int visible);
void sr_mac_open_remote_window(const char *urlStr, const char *title);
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

func setMacMenuState(st trayState) {
	var tip, title, detail string
	if st.Online {
		node := strings.TrimSpace(st.Node)
		if node == "" {
			node = "已连接"
		}
		title = "●  " + node
		var parts []string
		if st.DelayMs > 0 {
			parts = append(parts, fmt.Sprintf("%d ms", st.DelayMs))
			tip = fmt.Sprintf("SmartRealm v%s · %s (%dms)", agentVersion, node, st.DelayMs)
		} else {
			tip = fmt.Sprintf("SmartRealm v%s · %s", agentVersion, node)
		}
		if st.ExitIP != "" {
			parts = append(parts, "出口 "+st.ExitIP)
		}
		if len(parts) > 0 {
			detail = "    " + strings.Join(parts, " · ")
		} else {
			detail = "    加速链路运行中"
		}
	} else {
		title = "○  代理未开启"
		detail = "    打开主窗口即可一键开启加速"
		tip = fmt.Sprintf("SmartRealm v%s · 待机中", agentVersion)
	}

	cTip := C.CString(tip)
	cTitle := C.CString(title)
	cDetail := C.CString(detail)
	defer C.free(unsafe.Pointer(cTip))
	defer C.free(unsafe.Pointer(cTitle))
	defer C.free(unsafe.Pointer(cDetail))

	sysOn := C.int(0)
	if st.Core.SystemProxy {
		sysOn = 1
	}
	tunOn := C.int(0)
	if st.Core.TunEnabled {
		tunOn = 1
	}
	remOn := C.int(0)
	if st.Remote.Running {
		remOn = 1
	}
	C.sr_mac_set_tooltip(cTip)
	C.sr_mac_update_menu(cTitle, cDetail, sysOn, tunOn, remOn)
}

func setMenuBarVisible(visible bool) {
	trayMu.Lock()
	active := trayActive
	trayMu.Unlock()
	if !active {
		return
	}
	v := C.int(0)
	if visible {
		v = 1
	}
	C.sr_mac_set_menubar_visible(v)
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
	onTrayMenuUpdate = setMacMenuState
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
	showMenuBar := C.int(1)
	if cb.HideMenuBar {
		showMenuBar = C.int(0)
	}
	C.sr_mac_start(cURL, iconPtr, C.int(len(icon)), autoShow, showMenuBar)

	trayMu.Lock()
	trayActive = false
	trayMu.Unlock()
	cancel()
}
