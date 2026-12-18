//go:build !darwin

package main

import "syscall"

func directDialControl() func(network, address string, c syscall.RawConn) error {
	return nil
}
