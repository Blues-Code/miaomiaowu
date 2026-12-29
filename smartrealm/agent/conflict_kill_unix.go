//go:build !windows

package main

import "syscall"

func terminatePID(pid int) error { return syscall.Kill(pid, syscall.SIGTERM) }
