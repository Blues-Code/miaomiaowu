//go:build windows

package main

import (
	"encoding/base64"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"unicode/utf16"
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
	k32DLL                  = windows.NewLazySystemDLL("kernel32.dll")
	procCreatePseudoConsole = k32DLL.NewProc("CreatePseudoConsole")
	procResizePseudoConsole = k32DLL.NewProc("ResizePseudoConsole")
	procClosePseudoConsole  = k32DLL.NewProc("ClosePseudoConsole")
	procInitAttrList        = k32DLL.NewProc("InitializeProcThreadAttributeList")
	procUpdateAttrList      = k32DLL.NewProc("UpdateProcThreadAttribute")
	procDeleteAttrList      = k32DLL.NewProc("DeleteProcThreadAttributeList")
)

type winConPTY struct {
	mu       sync.Mutex
	hpc      windows.Handle
	inPipe   *os.File
	outPipe  *os.File
	proc     windows.Handle
	thread   windows.Handle
	waitDone chan struct{}
	exited   bool
	closed   bool
}

func packCoord(cols, rows uint16) uintptr {
	if cols == 0 {
		cols = 100
	}
	if rows == 0 {
		rows = 30
	}
	if cols > 32767 {
		cols = 32767
	}
	if rows > 32767 {
		rows = 32767
	}
	return uintptr(uint32(rows)<<16 | uint32(cols))
}

func encodePowerShellCommand(script string) string {
	u16 := utf16.Encode([]rune(script))
	raw := make([]byte, len(u16)*2)
	for i, v := range u16 {
		raw[i*2] = byte(v)
		raw[i*2+1] = byte(v >> 8)
	}
	return base64.StdEncoding.EncodeToString(raw)
}

func startMeshPTY(cols, rows uint16, execCmd string) (meshPTY, error) {
	if procCreatePseudoConsole.Find() != nil {
		return startFallbackWinPipeShell(execCmd)
	}
	p, err := startWindowsConPTY(cols, rows, execCmd)
	if err != nil {
		log.Printf("mesh-ssh: ConPTY unavailable (%v), falling back to hidden pipe shell", err)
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
	// Use UTF-16LE Base64 -EncodedCommand to avoid all PowerShell/MSVC quoting edge cases
	return `"` + shell + `" -NoLogo -NoProfile -EncodedCommand ` + encodePowerShellCommand(execCmd)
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
	r1, _, _ := procCreatePseudoConsole.Call(
		packCoord(cols, rows),
		uintptr(inRead),
		uintptr(outWrite),
		0,
		uintptr(unsafe.Pointer(&hpc)),
	)
	_ = windows.CloseHandle(inRead)
	_ = windows.CloseHandle(outWrite)
	if int32(r1) < 0 {
		_ = windows.CloseHandle(inWrite)
		_ = windows.CloseHandle(outRead)
		return nil, fmt.Errorf("CreatePseudoConsole HRESULT=0x%08x", uint32(r1))
	}

	var attrSize uintptr
	_, _, _ = procInitAttrList.Call(0, 1, 0, uintptr(unsafe.Pointer(&attrSize)))
	if attrSize == 0 {
		attrSize = 64
	}
	// Allocate PROC_THREAD_ATTRIBUTE_LIST off-heap via LocalAlloc to prevent any Go GC UAF
	attrAlloc, err := windows.LocalAlloc(windows.LMEM_FIXED, uint32(attrSize))
	if err != nil || attrAlloc == 0 {
		_, _, _ = procClosePseudoConsole.Call(uintptr(hpc))
		_ = windows.CloseHandle(inWrite)
		_ = windows.CloseHandle(outRead)
		return nil, fmt.Errorf("LocalAlloc attrList failed: %w", err)
	}
	defer func() { _, _ = windows.LocalFree(windows.Handle(attrAlloc)) }()

	r2, _, err2 := procInitAttrList.Call(attrAlloc, 1, 0, uintptr(unsafe.Pointer(&attrSize)))
	if r2 == 0 {
		_, _, _ = procClosePseudoConsole.Call(uintptr(hpc))
		_ = windows.CloseHandle(inWrite)
		_ = windows.CloseHandle(outRead)
		return nil, err2
	}
	defer procDeleteAttrList.Call(attrAlloc)

	r3, _, err3 := procUpdateAttrList.Call(
		attrAlloc,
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
		AttributeList uintptr
	}
	var siEx startupInfoEx
	siEx.StartupInfo.Cb = uint32(unsafe.Sizeof(siEx))
	siEx.AttributeList = attrAlloc
	// 必须带 STARTF_USESTDHANDLES 且三个标准句柄留空，子进程才会用伪终端的输入输出。
	// 不带时，只要客户端自己的标准句柄有效（被计划任务、更新程序等以重定向方式拉起），
	// shell 就会继承这些句柄：命令照常执行，输出却写到别处、输入也读不到，用户看到的终端一片空白。
	siEx.StartupInfo.Flags |= windows.STARTF_USESTDHANDLES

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
		hpc:      hpc,
		inPipe:   os.NewFile(uintptr(inWrite), "conpty-in"),
		outPipe:  os.NewFile(uintptr(outRead), "conpty-out"),
		proc:     pi.Process,
		thread:   pi.Thread,
		waitDone: make(chan struct{}),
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
	r1, _, _ := procResizePseudoConsole.Call(uintptr(w.hpc), packCoord(cols, rows))
	if int32(r1) < 0 {
		return fmt.Errorf("ResizePseudoConsole HRESULT=0x%08x", uint32(r1))
	}
	return nil
}

// Wait owns closing the Win32 process & thread handles after WaitForSingleObject completes,
// avoiding any data race or WaitForSingleObject-on-closed-handle UB with Close().
func (w *winConPTY) Wait() int {
	defer close(w.waitDone)
	w.mu.Lock()
	proc := w.proc
	thread := w.thread
	w.mu.Unlock()
	if proc == 0 {
		return 0
	}
	_, _ = windows.WaitForSingleObject(proc, windows.INFINITE)
	var code uint32
	exitCode := 0
	if err := windows.GetExitCodeProcess(proc, &code); err == nil {
		exitCode = int(code)
	}
	w.mu.Lock()
	w.exited = true
	w.proc = 0
	w.thread = 0
	hpc := w.hpc
	w.hpc = 0
	w.mu.Unlock()

	// Closing hpc signals EOF on outPipe so io.Copy drains all remaining buffered output cleanly!
	if hpc != 0 {
		_, _, _ = procClosePseudoConsole.Call(uintptr(hpc))
	}
	_ = windows.CloseHandle(proc)
	if thread != 0 {
		_ = windows.CloseHandle(thread)
	}
	return exitCode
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
	exited := w.exited
	inPipe := w.inPipe
	outPipe := w.outPipe
	w.mu.Unlock()

	if inPipe != nil {
		_ = inPipe.Close()
	}
	if !exited && proc != 0 {
		_ = windows.TerminateProcess(proc, 0)
	}
	if hpc != 0 {
		// Drain outPipe asynchronously while ClosePseudoConsole flushes conhost.exe so it can never deadlock
		if outPipe != nil {
			go func(r *os.File) {
				_, _ = io.Copy(io.Discard, r)
			}(outPipe)
		}
		_, _, _ = procClosePseudoConsole.Call(uintptr(hpc))
	}
	if outPipe != nil {
		_ = outPipe.Close()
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
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		cmd.Dir = home
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, err
	}
	cmd.Stderr = cmd.Stdout
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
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
