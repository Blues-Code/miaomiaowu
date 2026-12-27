//go:build windows

package main

import (
	"errors"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

type meshPTY interface {
	Read(p []byte) (int, error)
	Write(p []byte) (int, error)
	Resize(cols, rows uint16) error
	Wait() int
	Close() error
}

const procThreadAttributePseudoconsole = 0x00020016

var (
	k32DLL                    = windows.NewLazySystemDLL("kernel32.dll")
	procCreatePseudoConsole   = k32DLL.NewProc("CreatePseudoConsole")
	procResizePseudoConsole   = k32DLL.NewProc("ResizePseudoConsole")
	procClosePseudoConsole    = k32DLL.NewProc("ClosePseudoConsole")
	procInitAttrList          = k32DLL.NewProc("InitializeProcThreadAttributeList")
	procUpdateAttrList        = k32DLL.NewProc("UpdateProcThreadAttribute")
	procDeleteAttrList        = k32DLL.NewProc("DeleteProcThreadAttributeList")
)

type winConPTY struct {
	mu      sync.Mutex
	hpc     windows.Handle
	inPipe  *os.File
	outPipe *os.File
	proc    windows.Handle
	thread  windows.Handle
	closed  bool
}

type winCoord struct {
	X int16
	Y int16
}

func packCoord(cols, rows uint16) uintptr {
	if cols == 0 {
		cols = 100
	}
	if rows == 0 {
		rows = 30
	}
	return uintptr(uint32(rows)<<16 | uint32(cols))
}

func startMeshPTY(cols, rows uint16, execCmd string) (meshPTY, error) {
	if procCreatePseudoConsole.Find() != nil {
		return startFallbackWinPipeShell(execCmd)
	}
	p, err := startWindowsConPTY(cols, rows, execCmd)
	if err != nil {
		return startFallbackWinPipeShell(execCmd)
	}
	return p, nil
}

func buildWinShellCommandLine(execCmd string) string {
	shell := "powershell.exe"
	if p, err := exec.LookPath("pwsh.exe"); err == nil && p != "" {
		shell = p
	} else if p, err := exec.LookPath("powershell.exe"); err == nil && p != "" {
		shell = p
	} else {
		shell = "cmd.exe"
	}
	if strings.TrimSpace(execCmd) == "" {
		if strings.HasSuffix(strings.ToLower(shell), "cmd.exe") {
			return shell
		}
		return `"` + shell + `" -NoLogo`
	}
	if strings.HasSuffix(strings.ToLower(shell), "cmd.exe") {
		return shell + ` /C ` + execCmd
	}
	return `"` + shell + `" -NoLogo -NoProfile -Command ` + syscall.EscapeArg(execCmd)
}

func startWindowsConPTY(cols, rows uint16, execCmd string) (meshPTY, error) {
	var inRead, inWrite windows.Handle
	var outRead, outWrite windows.Handle
	if err := windows.CreatePipe(&inRead, &inWrite, nil, 0); err != nil {
		return nil, err
	}
	if err := windows.CreatePipe(&outRead, &outWrite, nil, 0); err != nil {
		_ = windows.CloseHandle(inRead)
		_ = windows.CloseHandle(inWrite)
		return nil, err
	}

	var hpc windows.Handle
	r1, _, callErr := procCreatePseudoConsole.Call(
		packCoord(cols, rows),
		uintptr(inRead),
		uintptr(outWrite),
		0,
		uintptr(unsafe.Pointer(&hpc)),
	)
	_ = windows.CloseHandle(inRead)
	_ = windows.CloseHandle(outWrite)
	if r1 != 0 {
		_ = windows.CloseHandle(inWrite)
		_ = windows.CloseHandle(outRead)
		if callErr != nil && callErr != windows.ERROR_SUCCESS {
			return nil, callErr
		}
		return nil, errors.New("CreatePseudoConsole failed")
	}

	var attrSize uintptr
	_, _, _ = procInitAttrList.Call(0, 1, 0, uintptr(unsafe.Pointer(&attrSize)))
	if attrSize == 0 {
		attrSize = 64
	}
	attrBuf := make([]byte, attrSize)
	attrPtr := unsafe.Pointer(&attrBuf[0])
	r2, _, err2 := procInitAttrList.Call(uintptr(attrPtr), 1, 0, uintptr(unsafe.Pointer(&attrSize)))
	if r2 == 0 {
		_, _, _ = procClosePseudoConsole.Call(uintptr(hpc))
		_ = windows.CloseHandle(inWrite)
		_ = windows.CloseHandle(outRead)
		return nil, err2
	}
	defer procDeleteAttrList.Call(uintptr(attrPtr))

	r3, _, err3 := procUpdateAttrList.Call(
		uintptr(attrPtr),
		0,
		uintptr(procThreadAttributePseudoconsole),
		uintptr(hpc),
		unsafe.Sizeof(hpc),
		0,
		0,
	)
	if r3 == 0 {
		_, _, _ = procClosePseudoConsole.Call(uintptr(hpc))
		_ = windows.CloseHandle(inWrite)
		_ = windows.CloseHandle(outRead)
		return nil, err3
	}

	type startupInfoEx struct {
		StartupInfo   windows.StartupInfo
		AttributeList unsafe.Pointer
	}
	var siEx startupInfoEx
	siEx.StartupInfo.Cb = uint32(unsafe.Sizeof(siEx))
	siEx.AttributeList = attrPtr

	cmdLine := buildWinShellCommandLine(execCmd)
	cmdUTF16, err := windows.UTF16PtrFromString(cmdLine)
	if err != nil {
		_, _, _ = procClosePseudoConsole.Call(uintptr(hpc))
		_ = windows.CloseHandle(inWrite)
		_ = windows.CloseHandle(outRead)
		return nil, err
	}
	var dirPtr *uint16
	if home, herr := os.UserHomeDir(); herr == nil && home != "" {
		dirPtr, _ = windows.UTF16PtrFromString(home)
	}

	var pi windows.ProcessInformation
	flags := uint32(windows.EXTENDED_STARTUPINFO_PRESENT)
	err = windows.CreateProcess(
		nil,
		cmdUTF16,
		nil,
		nil,
		false,
		flags,
		nil,
		dirPtr,
		&siEx.StartupInfo,
		&pi,
	)
	if err != nil {
		_, _, _ = procClosePseudoConsole.Call(uintptr(hpc))
		_ = windows.CloseHandle(inWrite)
		_ = windows.CloseHandle(outRead)
		return nil, err
	}

	return &winConPTY{
		hpc:     hpc,
		inPipe:  os.NewFile(uintptr(inWrite), "conpty-in"),
		outPipe: os.NewFile(uintptr(outRead), "conpty-out"),
		proc:    pi.Process,
		thread:  pi.Thread,
	}, nil
}

func (w *winConPTY) Read(p []byte) (int, error) {
	return w.outPipe.Read(p)
}

func (w *winConPTY) Write(p []byte) (int, error) {
	return w.inPipe.Write(p)
}

func (w *winConPTY) Resize(cols, rows uint16) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.hpc == 0 {
		return nil
	}
	_, _, _ = procResizePseudoConsole.Call(uintptr(w.hpc), packCoord(cols, rows))
	return nil
}

func (w *winConPTY) Wait() int {
	if w.proc == 0 {
		return 0
	}
	_, _ = windows.WaitForSingleObject(w.proc, windows.INFINITE)
	var code uint32
	if err := windows.GetExitCodeProcess(w.proc, &code); err == nil {
		return int(code)
	}
	return 0
}

func (w *winConPTY) Close() error {
	w.mu.Lock()
	if w.closed {
		w.mu.Unlock()
		return nil
	}
	w.closed = true
	hpc := w.hpc
	w.hpc = 0
	proc := w.proc
	w.proc = 0
	thread := w.thread
	w.thread = 0
	w.mu.Unlock()

	if hpc != 0 {
		_, _, _ = procClosePseudoConsole.Call(uintptr(hpc))
	}
	if w.inPipe != nil {
		_ = w.inPipe.Close()
	}
	if w.outPipe != nil {
		_ = w.outPipe.Close()
	}
	if proc != 0 {
		_ = windows.TerminateProcess(proc, 0)
		_ = windows.CloseHandle(proc)
	}
	if thread != 0 {
		_ = windows.CloseHandle(thread)
	}
	return nil
}

// Fallback pipe-based shell if ConPTY is unavailable (e.g. legacy Windows < 1809).
type winPipeShell struct {
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	stdout io.ReadCloser
}

func startFallbackWinPipeShell(execCmd string) (meshPTY, error) {
	var cmd *exec.Cmd
	if strings.TrimSpace(execCmd) != "" {
		cmd = exec.Command("cmd.exe", "/C", execCmd)
	} else {
		cmd = exec.Command("cmd.exe")
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		cmd.Dir = home
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	cmd.Stderr = cmd.Stdout
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	return &winPipeShell{cmd: cmd, stdin: stdin, stdout: stdout}, nil
}

func (p *winPipeShell) Read(b []byte) (int, error)  { return p.stdout.Read(b) }
func (p *winPipeShell) Write(b []byte) (int, error) { return p.stdin.Write(b) }
func (p *winPipeShell) Resize(uint16, uint16) error { return nil }
func (p *winPipeShell) Wait() int {
	if err := p.cmd.Wait(); err != nil {
		return 1
	}
	return 0
}
func (p *winPipeShell) Close() error {
	_ = p.stdin.Close()
	if p.cmd != nil && p.cmd.Process != nil {
		_ = p.cmd.Process.Kill()
	}
	return nil
}
