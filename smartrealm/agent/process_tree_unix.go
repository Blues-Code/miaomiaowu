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

// resolveDescendantSockets performs ONE batched, PID-scoped `lsof` query restricted strictly to
// live candidate descendant PIDs so it never collides with mihomo's own loopback sockets and never
// runs per-connection system-wide scans.
func resolveDescendantSockets(ctx context.Context, pids []int) map[string]int {
	if len(pids) == 0 {
		return nil
	}
	seen := make(map[int]struct{}, len(pids))
	parts := make([]string, 0, len(pids))
	for _, pid := range pids {
		if pid <= 0 {
			continue
		}
		if _, dup := seen[pid]; dup {
			continue
		}
		seen[pid] = struct{}{}
		parts = append(parts, strconv.Itoa(pid))
		if len(parts) >= 48 {
			break
		}
	}
	if len(parts) == 0 {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	lCtx, cancel := context.WithTimeout(ctx, 900*time.Millisecond)
	defer cancel()
	out, err := exec.CommandContext(lCtx, "lsof", "-nP", "-a", "-p", strings.Join(parts, ","), "-i", "-F", "pnP").Output()
	if err != nil && len(out) == 0 {
		return nil
	}
	return parseLsofDescendantSockets(string(out))
}
