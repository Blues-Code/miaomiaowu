//go:build windows

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

// 创建 .lnk 快捷方式。
//
// 以前用 PowerShell 的 WScript.Shell：它的 TargetPath 按系统 ANSI 代码页处理，安装目录里只要有代码页之外的字符
// （英文系统上的中文、中文系统上的日文或 emoji 等），就报 "Value does not fall within the expected range"，
// 快捷方式建不出来。这里直接用 Unicode 版的 IShellLinkW + IPersistFile，任何路径都能用，也省掉一次 PowerShell 进程。

// 这里复用 native_remote_windows_dxgi.go 里的 COM 调用工具（procCoCreateInstance、comCall、comRelease）。
var (
	clsidShellLink  = windows.GUID{Data1: 0x00021401, Data4: [8]byte{0xC0, 0, 0, 0, 0, 0, 0, 0x46}}
	iidIShellLinkW  = windows.GUID{Data1: 0x000214F9, Data4: [8]byte{0xC0, 0, 0, 0, 0, 0, 0, 0x46}}
	iidIPersistFile = windows.GUID{Data1: 0x0000010B, Data4: [8]byte{0xC0, 0, 0, 0, 0, 0, 0, 0x46}}
)

// COM 虚表里用到的方法序号（从 IUnknown 的 QueryInterface=0 算起）。
const (
	vtShellLinkSetPath = 20 // IShellLinkW::SetPath
	vtPersistFileSave  = 6  // IPersistFile::Save
)

// hresultErr 把失败的 HRESULT 转成 error，成功（含 S_FALSE）返回 nil。
func hresultErr(hr uintptr) error {
	if int32(hr) < 0 {
		return syscall.Errno(hr)
	}
	return nil
}

// createShortcut 在 link 位置建一个指向 target 的快捷方式，已有的会被覆盖。
func createShortcut(link, target string) error {
	// COM 要求初始化和调用在同一个系统线程上。
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := windows.CoInitializeEx(0, windows.COINIT_APARTMENTTHREADED); err == nil {
		defer windows.CoUninitialize()
	} else if err != syscall.Errno(1) && err != syscall.Errno(0x80010106) {
		// S_FALSE：这个线程已按同样方式初始化过；RPC_E_CHANGED_MODE：已按多线程方式初始化过，快捷方式对象两种都能用。
		// 这两种都照常使用，但不能多调一次 CoUninitialize。
		return fmt.Errorf("COM 初始化失败: %w", err)
	}

	var sl uintptr
	const clsctxInprocServer = 1
	if hr, _, _ := procCoCreateInstance.Call(uintptr(unsafe.Pointer(&clsidShellLink)), 0, clsctxInprocServer,
		uintptr(unsafe.Pointer(&iidIShellLinkW)), uintptr(unsafe.Pointer(&sl))); int32(hr) < 0 {
		return fmt.Errorf("创建快捷方式对象失败: %w", syscall.Errno(hr))
	}
	defer comRelease(&sl)

	targetW, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return err
	}
	linkW, err := windows.UTF16PtrFromString(link)
	if err != nil {
		return err
	}
	if err := hresultErr(comCall(sl, vtShellLinkSetPath, uintptr(unsafe.Pointer(targetW)))); err != nil {
		return fmt.Errorf("设置快捷方式目标失败: %w", err)
	}

	var pf uintptr
	if err := hresultErr(comCall(sl, 0, uintptr(unsafe.Pointer(&iidIPersistFile)), uintptr(unsafe.Pointer(&pf)))); err != nil { // IUnknown::QueryInterface
		return fmt.Errorf("快捷方式无法保存: %w", err)
	}
	defer comRelease(&pf)
	if err := os.MkdirAll(filepath.Dir(link), 0o755); err != nil {
		return err
	}
	if err := hresultErr(comCall(pf, vtPersistFileSave, uintptr(unsafe.Pointer(linkW)), 1)); err != nil {
		return fmt.Errorf("保存快捷方式 %s 失败: %w", link, err)
	}
	return nil
}
