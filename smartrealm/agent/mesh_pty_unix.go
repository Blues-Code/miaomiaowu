//go:build darwin || linux

package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
)

type meshPTY interface {
	Read(p []byte) (int, error)
	Write(p []byte) (int, error)
	Resize(cols, rows uint16) error
	Wait() int
	Close() error
}

type unixMeshPTY struct {
	ptmx *os.File
	cmd  *exec.Cmd
}

func openUnixPTY() (ptmx *os.File, pts *os.File, err error) {
	ptmx, err = os.OpenFile("/dev/ptmx", os.O_RDWR, 0)
	if err != nil {
		return nil, nil, err
	}
	defer func() {
		if err != nil {
			_ = ptmx.Close()
		}
	}()

	sname, err := ptsName(ptmx)
	if err != nil {
		return nil, nil, err
	}
	if err = unlockPTY(ptmx); err != nil {
		return nil, nil, err
	}
	pts, err = os.OpenFile(sname, os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		return nil, nil, err
	}
	return ptmx, pts, nil
}

func ptsName(ptmx *os.File) (string, error) {
	if runtime.GOOS == "darwin" {
		// TIOCPTYGNAME = 0x40807453
		var buf [128]byte
		_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, ptmx.Fd(), uintptr(0x40807453), uintptr(unsafe.Pointer(&buf[0])))
		if errno != 0 {
			return "", errno
		}
		for i, b := range buf {
			if b == 0 {
				return string(buf[:i]), nil
			}
		}
		return "", errors.New("pty name unterminated")
	}
	// Linux TIOCGPTN = 0x80045430
	var n uint32
	_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, ptmx.Fd(), uintptr(0x80045430), uintptr(unsafe.Pointer(&n)))
	if errno != 0 {
		return "", errno
	}
	return fmt.Sprintf("/dev/pts/%d", n), nil
}

func unlockPTY(ptmx *os.File) error {
	if runtime.GOOS == "darwin" {
		// TIOCPTYGRANT = 0x20007454, TIOCPTYUNLK = 0x20007452
		if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, ptmx.Fd(), uintptr(0x20007454), 0); errno != 0 {
			return errno
		}
		if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, ptmx.Fd(), uintptr(0x20007452), 0); errno != 0 {
			return errno
		}
		return nil
	}
	// Linux TIOCSPTLCK = 0x40045431
	var zero int32
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, ptmx.Fd(), uintptr(0x40045431), uintptr(unsafe.Pointer(&zero))); errno != 0 {
		return errno
	}
	return nil
}

func defaultUnixShell() string {
	if s := strings.TrimSpace(os.Getenv("SHELL")); s != "" {
		if st, err := os.Stat(s); err == nil && !st.IsDir() {
			return s
		}
	}
	for _, cand := range []string{"/bin/zsh", "/bin/bash", "/bin/sh"} {
		if st, err := os.Stat(cand); err == nil && !st.IsDir() {
			return cand
		}
	}
	return "/bin/sh"
}

func startMeshPTY(cols, rows uint16, execCmd string) (meshPTY, error) {
	ptmx, pts, err := openUnixPTY()
	if err != nil {
		return nil, err
	}

	if cols == 0 {
		cols = 100
	}
	if rows == 0 {
		rows = 30
	}
	_ = unix.IoctlSetWinsize(int(ptmx.Fd()), unix.TIOCSWINSZ, &unix.Winsize{
		Row: rows,
		Col: cols,
	})

	shell := defaultUnixShell()
	var cmd *exec.Cmd
	if strings.TrimSpace(execCmd) != "" {
		cmd = exec.Command(shell, "-lc", execCmd)
	} else {
		cmd = exec.Command(shell, "-l")
	}
	if home, herr := os.UserHomeDir(); herr == nil && home != "" {
		cmd.Dir = home
	}
	env := append([]string{}, os.Environ()...)
	env = append(env, "TERM=xterm-256color", "COLORTERM=truecolor", "LANG=en_US.UTF-8")
	cmd.Env = env
	cmd.Stdin = pts
	cmd.Stdout = pts
	cmd.Stderr = pts
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setsid:  true,
		Setctty: true,
		Ctty:    0,
	}

	if err := cmd.Start(); err != nil {
		_ = pts.Close()
		_ = ptmx.Close()
		return nil, err
	}
	_ = pts.Close()
	return &unixMeshPTY{ptmx: ptmx, cmd: cmd}, nil
}

func (u *unixMeshPTY) Read(p []byte) (int, error) {
	return u.ptmx.Read(p)
}

func (u *unixMeshPTY) Write(p []byte) (int, error) {
	return u.ptmx.Write(p)
}

func (u *unixMeshPTY) Resize(cols, rows uint16) error {
	if cols == 0 || rows == 0 {
		return nil
	}
	return unix.IoctlSetWinsize(int(u.ptmx.Fd()), unix.TIOCSWINSZ, &unix.Winsize{
		Row: rows,
		Col: cols,
	})
}

func (u *unixMeshPTY) Wait() int {
	err := u.cmd.Wait()
	if err == nil {
		return 0
	}
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		return ee.ExitCode()
	}
	return 1
}

func (u *unixMeshPTY) Close() error {
	if u.cmd != nil && u.cmd.Process != nil {
		_ = u.cmd.Process.Kill()
	}
	if u.ptmx != nil {
		return u.ptmx.Close()
	}
	return nil
}
