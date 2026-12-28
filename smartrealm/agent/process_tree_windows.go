//go:build windows

package main

import (
	"context"
	"strings"
	"syscall"
	"unsafe"
)

const (
	th32csSnapProcess = 0x00000002
	maxPathWin        = 260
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

func scanOSProcessTree() map[int]osProcEntry {
	k32 := syscall.NewLazyDLL("kernel32.dll")
	pSnap := k32.NewProc("CreateToolhelp32Snapshot")
	pFirst := k32.NewProc("Process32FirstW")
	pNext := k32.NewProc("Process32NextW")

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
			res[pid] = osProcEntry{
				PID:      pid,
				PPID:     ppid,
				Comm:     name,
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
