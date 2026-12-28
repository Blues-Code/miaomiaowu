//go:build windows

package main

import (
	"sync"
	"syscall"
	"time"
	"unsafe"
)

const (
	winNimAdd       = 0x00000000
	winNimDelete    = 0x00000002
	winNifIcon      = 0x00000002
	winNifInfo      = 0x00000010
	winNiifInfo     = 0x00000001
	winIdiInfo      = 32516
	winNotifyIconID = 0x5352 // "SR"
)

type winNotifyIconDataW struct {
	CbSize           uint32
	HWnd             uintptr
	UID              uint32
	UFlags           uint32
	UCallbackMessage uint32
	HIcon            uintptr
	SzTip            [128]uint16
	DwState          uint32
	DwStateMask      uint32
	SzInfo           [256]uint16
	UTimeoutOrVer    uint32
	SzInfoTitle      [64]uint16
	DwInfoFlags      uint32
	GuidItem         [16]byte
	HBalloonIcon     uintptr
}

var (
	winNotifyMu      sync.Mutex
	winShell32       = syscall.NewLazyDLL("shell32.dll")
	winUser32Notify  = syscall.NewLazyDLL("user32.dll")
	procShellNotifyW = winShell32.NewProc("Shell_NotifyIconW")
	procLoadIconW    = winUser32Notify.NewProc("LoadIconW")
	procGetDesktopW  = winUser32Notify.NewProc("GetDesktopWindow")
)

func init() {
	setNativeNotifyHook(sendWindowsNativeNotification)
}

func copyUTF16Fixed(dst []uint16, src string) {
	u, err := syscall.UTF16FromString(src)
	if err != nil || len(dst) == 0 {
		return
	}
	n := len(u)
	if n > len(dst) {
		n = len(dst) - 1
		copy(dst[:n], u[:n])
		dst[n] = 0
		return
	}
	copy(dst[:n], u[:n])
}

// sendWindowsNativeNotification triggers a native Windows balloon/toast via Shell_NotifyIconW
// directly in-process without spawning powershell.exe.
func sendWindowsNativeNotification(title, body string) bool {
	go func() {
		winNotifyMu.Lock()
		defer winNotifyMu.Unlock()

		hwnd, _, _ := procGetDesktopW.Call()
		hicon, _, _ := procLoadIconW.Call(0, uintptr(winIdiInfo))

		var nid winNotifyIconDataW
		nid.CbSize = uint32(unsafe.Sizeof(nid))
		nid.HWnd = hwnd
		nid.UID = winNotifyIconID
		nid.UFlags = winNifIcon | winNifInfo
		nid.HIcon = hicon
		nid.DwInfoFlags = winNiifInfo
		nid.UTimeoutOrVer = 6000
		copyUTF16Fixed(nid.SzTip[:], "灵域 · CloudRealm")
		copyUTF16Fixed(nid.SzInfoTitle[:], title)
		copyUTF16Fixed(nid.SzInfo[:], body)

		// Remove any stale transient icon first, then show notification and clean up after timeout.
		_, _, _ = procShellNotifyW.Call(winNimDelete, uintptr(unsafe.Pointer(&nid)))
		r, _, _ := procShellNotifyW.Call(winNimAdd, uintptr(unsafe.Pointer(&nid)))
		if r == 0 {
			return
		}
		time.Sleep(6500 * time.Millisecond)
		_, _, _ = procShellNotifyW.Call(winNimDelete, uintptr(unsafe.Pointer(&nid)))
	}()
	return true
}
