//go:build !windows

package main

import (
	"os"
	"strings"

	"golang.org/x/sys/unix"
)

// Walk by directory descriptor so a replaced component cannot redirect
// resource reads through a symlink. O_NONBLOCK avoids waiting on FIFOs.
func openIconFile(path string) *os.File {
	const flags = unix.O_RDONLY | unix.O_CLOEXEC | unix.O_NOFOLLOW | unix.O_NONBLOCK
	dir, err := unix.Open("/", flags|unix.O_DIRECTORY, 0)
	if err != nil {
		return nil
	}
	parts := strings.Split(path[1:], "/")
	for i, name := range parts {
		mode := flags
		if i < len(parts)-1 {
			mode |= unix.O_DIRECTORY
		}
		fd, err := unix.Openat(dir, name, mode, 0)
		unix.Close(dir)
		if err != nil {
			return nil
		}
		dir = fd
	}
	f := os.NewFile(uintptr(dir), path)
	if st, err := f.Stat(); err != nil || !st.Mode().IsRegular() {
		f.Close()
		return nil
	}
	return f
}
