//go:build windows

package main

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	modShell32Files          = syscall.NewLazyDLL("shell32.dll")
	procSHGetKnownFolderPath = modShell32Files.NewProc("SHGetKnownFolderPath")

	// Windows Known Folder GUIDs (KnownFolders.h)
	folderIDDesktop   = winGUID{0xB4BFCC3A, 0xDB2C, 0x424C, [8]byte{0xB0, 0x29, 0x7F, 0xE9, 0x9A, 0x87, 0xC6, 0x41}}
	folderIDDownloads = winGUID{0x374DE290, 0x123F, 0x4565, [8]byte{0x91, 0x64, 0x39, 0xC4, 0x92, 0x5E, 0x46, 0x7B}}
)

func winKnownFolderPath(folderID *winGUID) string {
	if err := procSHGetKnownFolderPath.Find(); err != nil {
		return ""
	}
	var pathPtr uintptr
	hr, _, _ := procSHGetKnownFolderPath.Call(
		uintptr(unsafe.Pointer(folderID)),
		0,
		0,
		uintptr(unsafe.Pointer(&pathPtr)),
	)
	if !hrSucceeded(hr) || pathPtr == 0 {
		return ""
	}
	defer procCoTaskMemFree.Call(pathPtr)
	s := strings.TrimSpace(winReadWideCString(pathPtr))
	if s == "" || isUNCPath(s) {
		return ""
	}
	if resolved, err := filepath.EvalSymlinks(s); err == nil && resolved != "" {
		s = resolved
	}
	s = filepath.Clean(s)
	if st, err := os.Stat(s); err != nil || !st.IsDir() {
		return ""
	}
	return s
}

// remoteKnownDirs resolves the real Windows Desktop & Downloads directories via SHGetKnownFolderPath
// (correctly handling OneDrive Known Folder Move and custom drive redirection) with home fallback.
func remoteKnownDirs(home string) (desktop, downloads string) {
	desktop = winKnownFolderPath(&folderIDDesktop)
	if desktop == "" {
		cand := filepath.Join(home, "Desktop")
		if st, err := os.Stat(cand); err == nil && st.IsDir() {
			desktop = cand
		}
	}
	downloads = winKnownFolderPath(&folderIDDownloads)
	if downloads == "" {
		cand := filepath.Join(home, "Downloads")
		if st, err := os.Stat(cand); err == nil && st.IsDir() {
			downloads = cand
		}
	}
	return desktop, downloads
}

func setRemoteTempHidden(path string, hidden bool) error {
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	attrs, err := windows.GetFileAttributes(p)
	if err != nil {
		return err
	}
	if (attrs&windows.FILE_ATTRIBUTE_HIDDEN != 0) == hidden {
		return nil
	}
	if hidden {
		attrs = attrs&^windows.FILE_ATTRIBUTE_NORMAL | windows.FILE_ATTRIBUTE_HIDDEN
	} else {
		attrs &^= windows.FILE_ATTRIBUTE_HIDDEN
		if attrs == 0 {
			attrs = windows.FILE_ATTRIBUTE_NORMAL
		}
	}
	return windows.SetFileAttributes(p, attrs)
}
