//go:build !windows

package main

import (
	"context"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

func scanOSProcessTree() map[int]osProcEntry {
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	out, err := exec.CommandContext(ctx, "ps", "-axo", "pid=,ppid=,comm=").Output()
	if err != nil {
		return nil
	}
	lines := strings.Split(string(out), "\n")
	res := make(map[int]osProcEntry, len(lines))
	for _, line := range lines {
		s := strings.TrimSpace(line)
		if s == "" {
			continue
		}
		fields := strings.Fields(s)
		if len(fields) < 3 {
			continue
		}
		pid, err1 := strconv.Atoi(fields[0])
		ppid, err2 := strconv.Atoi(fields[1])
		if err1 != nil || err2 != nil || pid <= 0 {
			continue
		}
		// Extract everything after the second whitespace field as comm (preserves spaces in macOS .app paths)
		idx1 := strings.Index(s, fields[0])
		rest := strings.TrimSpace(s[idx1+len(fields[0]):])
		idx2 := strings.Index(rest, fields[1])
		comm := strings.TrimSpace(rest[idx2+len(fields[1]):])
		base := strings.ToLower(filepath.Base(comm))
		res[pid] = osProcEntry{
			PID:      pid,
			PPID:     ppid,
			Comm:     comm,
			BaseName: base,
		}
	}
	return res
}

// resolveSocketOwnerPID uses lsof on-demand (ONLY when a live non-guard connection matches a guarded
// descendant's executable name) to identify the exact owning PID for a local TCP/UDP source port.
func resolveSocketOwnerPID(network, srcPort string) int {
	p := strings.TrimSpace(srcPort)
	if p == "" {
		return 0
	}
	portNum, err := strconv.Atoi(p)
	if err != nil || portNum <= 0 || portNum > 65535 {
		return 0
	}
	proto := "TCP"
	if strings.EqualFold(strings.TrimSpace(network), "udp") {
		proto = "UDP"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 800*time.Millisecond)
	defer cancel()
	args := []string{"-nP", "-i" + proto + ":" + p, "-F", "p"}
	out, err := exec.CommandContext(ctx, "lsof", args...).Output()
	if err != nil {
		return 0
	}
	for _, line := range strings.Split(string(out), "\n") {
		if strings.HasPrefix(line, "p") {
			if pid, perr := strconv.Atoi(strings.TrimSpace(line[1:])); perr == nil && pid > 0 {
				return pid
			}
		}
	}
	return 0
}
