package main

import (
	"context"
	"golang.org/x/sys/windows"
	"runtime"
	"unsafe"
)

// RegisterHotKey 绑定调用线程。让 WM_HOTKEY 独立于 WebView 的焦点和消息队列。
func watchRemoteEmergency(ctx context.Context, g *remoteGuard) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	const id = 0x5352
	const ctrlShiftNoRepeat = 0x4006
	const vkF12 = 0x7b
	const wmHotKey = 0x0312
	ok, _, _ := winUser32.NewProc("RegisterHotKey").Call(0, id, ctrlShiftNoRepeat, vkF12)
	if ok == 0 {
		return
	}
	defer winUser32.NewProc("UnregisterHotKey").Call(0, id)
	emergencyKeyReady.Store(true)
	defer emergencyKeyReady.Store(false)
	thread := windows.GetCurrentThreadId()
	stop := context.AfterFunc(ctx, func() { winUser32.NewProc("PostThreadMessageW").Call(uintptr(thread), 0x12, 0, 0) })
	defer stop()
	get := winUser32.NewProc("GetMessageW")
	var msg struct {
		hwnd           uintptr
		message        uint32
		wparam, lparam uintptr
		time           uint32
		x, y           int32
		private        uint32
	}
	for ctx.Err() == nil {
		ret, _, _ := get.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(ret) <= 0 {
			return
		}
		if msg.message == wmHotKey && msg.wparam == id {
			go g.emergency()
		}
	}
}
