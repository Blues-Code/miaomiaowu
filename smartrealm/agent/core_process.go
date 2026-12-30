package main

import (
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
)

// processExePath returns the executable path of a live process ("" when unknown).
func processExePath(pid int, procs map[int]osProcEntry) string {
	if runtime.GOOS == "linux" { // ps truncates comm to 15 chars there
		p, err := os.Readlink("/proc/" + strconv.Itoa(pid) + "/exe")
		if err != nil {
			return ""
		}
		return strings.TrimSuffix(p, " (deleted)")
	}
	return procs[pid].Comm
}

// isManagedCorePath reports whether p is exactly one of OUR engine binaries. A mihomo from another client,
// or an unrelated process that merely mentions the path in its arguments, never matches.
func (m *CoreManager) isManagedCorePath(p string) bool {
	if p == "" || !filepath.IsAbs(p) {
		return false
	}
	own := []string{m.binaryPath()}
	own = append(own, privilegedCorePaths()...)
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		for _, d := range []string{".cloudrealm", ".smartrealm-agent"} { // 数据搬走前启动的内核还在这里运行
			own = append(own, filepath.Join(home, d, "core", filepath.Base(m.binaryPath())))
		}
	}
	p = filepath.Clean(p)
	for _, o := range own {
		cands := []string{filepath.Clean(o)}
		if r, err := filepath.EvalSymlinks(o); err == nil {
			cands = append(cands, r)
		}
		for _, c := range cands {
			if p == c || (runtime.GOOS != "linux" && strings.EqualFold(p, c)) {
				return true
			}
		}
	}
	return false
}

func (m *CoreManager) readCorePIDFile() int {
	raw, err := os.ReadFile(m.pidFilePath())
	if err != nil {
		return 0
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
	if err != nil || pid <= 0 {
		return 0
	}
	return pid
}

// killRecordedCore kills the PID from the pid file only while it still is our engine: after a reboot or crash
// the OS may have given the same PID to any other program.
func (m *CoreManager) killRecordedCore() {
	pid := m.readCorePIDFile()
	if pid <= 0 || pid == os.Getpid() || !m.isManagedCorePath(processExePath(pid, scanOSProcessTree())) {
		return
	}
	if proc, err := os.FindProcess(pid); err == nil {
		_ = proc.Kill()
	}
}

// killOrphanCores stops leftover engines from a crashed/upgraded instance so their ports are free again.
func (m *CoreManager) killOrphanCores() (killed int) {
	procs := scanOSProcessTree()
	for pid, p := range procs {
		if pid == os.Getpid() || !strings.HasPrefix(p.BaseName, "mihomo") || !m.isManagedCorePath(processExePath(pid, procs)) {
			continue
		}
		if proc, err := os.FindProcess(pid); err == nil && proc.Kill() == nil {
			killed++
		}
	}
	return killed
}

// forgetCorePID removes the pid file if it still names this (already exited) process.
func (m *CoreManager) forgetCorePID(pid int) {
	if m.readCorePIDFile() == pid {
		_ = os.Remove(m.pidFilePath())
	}
}
