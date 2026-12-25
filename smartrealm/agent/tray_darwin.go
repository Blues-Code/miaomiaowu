//go:build darwin

package main

/*
#cgo CFLAGS: -x objective-c -fobjc-arc
#cgo LDFLAGS: -framework Cocoa -framework WebKit
#include <stdlib.h>

void sr_mac_start(const char *panelURL, const void *iconBytes, int iconLen, int autoShow);
void sr_mac_set_icon(const void *iconBytes, int iconLen);
void sr_mac_set_tooltip(const char *tip);
void sr_mac_show_popover(void);
void sr_mac_stop(void);
*/
import "C"
import (
	"context"
	"fmt"
	"runtime"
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
		if st.DelayMs > 0 {
			tip = fmt.Sprintf("SmartRealm v%s · %s (%dms)", agentVersion, st.Node, st.DelayMs)
		} else {
			tip = fmt.Sprintf("SmartRealm v%s · %s", agentVersion, st.Node)
		}
	} else {
		tip = fmt.Sprintf("SmartRealm v%s · 待机中", agentVersion)
	}
	cs := C.CString(tip)
	defer C.free(unsafe.Pointer(cs))
	C.sr_mac_set_tooltip(cs)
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
