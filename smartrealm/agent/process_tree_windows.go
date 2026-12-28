//go:build windows

package main

import (
	"context"
	"strings"
	"syscall"
	"unsafe"
)

const (
	th32csSnapProcess              = 0x00000002
	maxPathWin                     = 260
	processQueryLimitedInformation = 0x1000
)

type winProcessEntry32W struct {
	Size              uint32
	CntUsage          uint32
	ProcessID         uint32
	DefaultHeapID     uintptr
	ModuleID          uint32
	CntThreads        uint32
	ParentProcessID   uint32
	PriorityClassBase int32
	Flags             uint32
	ExeFile           [maxPathWin]uint16
}

func queryWinProcessImagePath(pOpen, pQuery *syscall.LazyProc, pid uint32) string {
	h, _, _ := pOpen.Call(processQueryLimitedInformation, 0, uintptr(pid))
	if h == 0 {
		return ""
	}
	defer syscall.CloseHandle(syscall.Handle(h))
	var buf [1024]uint16
	size := uint32(len(buf))
	r, _, _ := pQuery.Call(h, 0, uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&size)))
	if r == 0 || size == 0 {
		return ""
	}
	return syscall.UTF16ToString(buf[:size])
}

func scanOSProcessTree() map[int]osProcEntry {
	k32 := syscall.NewLazyDLL("kernel32.dll")
	pSnap := k32.NewProc("CreateToolhelp32Snapshot")
	pFirst := k32.NewProc("Process32FirstW")
	pNext := k32.NewProc("Process32NextW")
	pOpen := k32.NewProc("OpenProcess")
	pQuery := k32.NewProc("QueryFullProcessImageNameW")

	h, _, _ := pSnap.Call(th32csSnapProcess, 0)
	if h == 0 || h == ^uintptr(0) {
		return nil
	}
	defer syscall.CloseHandle(syscall.Handle(h))

	var entry winProcessEntry32W
	entry.Size = uint32(unsafe.Sizeof(entry))
	r, _, _ := pFirst.Call(h, uintptr(unsafe.Pointer(&entry)))
	if r == 0 {
		return nil
	}

	res := make(map[int]osProcEntry, 128)
	for {
		name := syscall.UTF16ToString(entry.ExeFile[:])
		pid := int(entry.ProcessID)
		ppid := int(entry.ParentProcessID)
		if pid > 0 && name != "" {
			comm := queryWinProcessImagePath(pOpen, pQuery, entry.ProcessID)
			if comm == "" {
				comm = name
			}
			res[pid] = osProcEntry{
				PID:      pid,
				PPID:     ppid,
				Comm:     comm,
				BaseName: strings.ToLower(name),
			}
		}
		entry.Size = uint32(unsafe.Sizeof(entry))
		r, _, _ = pNext.Call(h, uintptr(unsafe.Pointer(&entry)))
		if r == 0 {
			break
		}
	}
	return res
}

func resolveDescendantSockets(_ context.Context, _ []int) map[string]int {
	return nil
}
