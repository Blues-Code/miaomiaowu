//go:build windows

package main

import (
	"os"
	"path/filepath"
	"unsafe"

	"golang.org/x/sys/windows"
)

func openIconFile(path string) *os.File {
	// Never pass UNC, device, stream or mapped network paths to a file API.
	if len(filepath.VolumeName(path)) != 2 || len(path) < 4 || !filepath.IsLocal(path[3:]) {
		return nil
	}
	root, err := windows.UTF16PtrFromString(path[:3])
	if err != nil || windows.GetDriveType(root) != windows.DRIVE_FIXED {
		return nil
	}
	const share = windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE | windows.FILE_SHARE_DELETE
	drive, err := windows.CreateFile(root, windows.FILE_TRAVERSE, share, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return nil
	}
	defer windows.CloseHandle(drive)

	// Reject reparses in every component atomically, not via a pre-open stat.
	name, err := windows.NewNTUnicodeString(path[3:])
	if err != nil {
		return nil
	}
	attrs := windows.OBJECT_ATTRIBUTES{
		Length:        uint32(unsafe.Sizeof(windows.OBJECT_ATTRIBUTES{})),
		RootDirectory: drive,
		ObjectName:    name,
		Attributes:    windows.OBJ_CASE_INSENSITIVE | windows.OBJ_DONT_REPARSE,
	}
	var handle windows.Handle
	const opts = windows.FILE_NON_DIRECTORY_FILE | windows.FILE_SYNCHRONOUS_IO_NONALERT | windows.FILE_OPEN_NO_RECALL
	if err := windows.NtCreateFile(&handle, windows.FILE_GENERIC_READ, &attrs, &windows.IO_STATUS_BLOCK{},
		nil, 0, share, windows.FILE_OPEN, opts, 0, 0); err != nil {
		return nil
	}
	// A cloud placeholder can be opened without following a symlink. Do not
	// trigger hydration by reading it.
	var info windows.ByHandleFileInformation
	const skip = windows.FILE_ATTRIBUTE_REPARSE_POINT | windows.FILE_ATTRIBUTE_OFFLINE | windows.FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS
	if windows.GetFileInformationByHandle(handle, &info) != nil || info.FileAttributes&skip != 0 {
		windows.CloseHandle(handle)
		return nil
	}
	return os.NewFile(uintptr(handle), path)
}
