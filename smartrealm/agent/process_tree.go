package main

import (
	"path/filepath"
	"sort"
	"strings"
)

type osProcEntry struct {
	PID      int
	PPID     int
	Comm     string // full executable path or argv0/comm from OS
	BaseName string // lowercase basename (e.g. "claude.exe", "python", "chrome-devtools-mcp")
}

// DescendantProcessInfo represents a live OS child/descendant process spawned by a guarded app
// with IncludeChildren enabled (and unconditionally for all Claude/Anthropic processes).
type DescendantProcessInfo struct {
	ParentAppID   string `json:"parentAppId"`
	ParentAppName string `json:"parentAppName"`
	ChildPID      int    `json:"childPid"`
	ChildName     string `json:"childName"`
	ChildPath     string `json:"childPath,omitempty"`
	IsClaude      bool   `json:"isClaude,omitempty"`
	NetworkLock   bool   `json:"networkLock,omitempty"`
}

// genericShellOrUtilBasenames are ultra-common short-lived OS utilities/shells that should not be
// globally pinned by binary path alone (they are instead verified per-PID via socket ownership).
var genericShellOrUtilBasenames = map[string]bool{
	"sh": true, "bash": true, "zsh": true, "fish": true, "dash": true, "csh": true,
	"sleep": true, "grep": true, "egrep": true, "fgrep": true, "rg": true, "ugrep": true,
	"awk": true, "sed": true, "tr": true, "wc": true, "cat": true, "head": true, "tail": true,
	"cut": true, "sort": true, "uniq": true, "find": true, "xargs": true, "tee": true,
	"jq": true, "timeout": true, "env": true, "login": true, "sudo": true, "ps": true,
	"lsof": true, "ls": true, "cp": true, "mv": true, "rm": true, "mkdir": true,
	"mihomo": true, "smartrealm": true, "smartrealm-agent": true,
}

func isGenericShellOrUtil(base string) bool {
	b := strings.ToLower(strings.Trim(strings.TrimSpace(base), "()"))
	b = strings.TrimSuffix(b, ".exe")
	return b == "" || genericShellOrUtilBasenames[b]
}

// isDedicatedDescendantBinary returns true if a descendant executable path is dedicated to an app/MCP tool
// (not a shared OS utility or system shell) so it is safe to highlight & inspect aggressively.
func isDedicatedDescendantBinary(p osProcEntry) bool {
	if isGenericShellOrUtil(p.BaseName) {
		return false
	}
	b := strings.ToLower(strings.TrimSuffix(p.BaseName, ".exe"))
	switch b {
	case "node", "python", "python3", "curl", "wget", "git", "ssh", "nc", "uv", "bun", "deno", "npm", "npx":
		// Shared runtimes: only considered "dedicated" when living inside an app/MCP private directory
		lowPath := strings.ToLower(p.Comm)
		return strings.Contains(lowPath, ".app/") ||
			strings.Contains(lowPath, "/.claude/") ||
			strings.Contains(lowPath, "/.codex/") ||
			strings.Contains(lowPath, "/claude/") ||
			strings.Contains(lowPath, "/codex/") ||
			strings.Contains(lowPath, "@anthropic-ai") ||
			strings.Contains(lowPath, "@openai")
	default:
		return true
	}
}

func matchOSProcToAppRule(p osProcEntry, r AppRouteRule) bool {
	mLow := strings.ToLower(strings.TrimRight(strings.TrimSpace(r.Match), `/\`))
	if mLow == "" {
		return false
	}
	commLow := strings.ToLower(strings.TrimSpace(p.Comm))
	baseLow := strings.ToLower(strings.TrimSpace(p.BaseName))
	if r.MatchBy == "path" {
		if commLow != "" && (commLow == mLow || strings.HasPrefix(commLow, mLow+"/") || strings.HasPrefix(commLow, mLow+`\`)) {
			return true
		}
		// Only fall back to basename matching when we don't have a full executable path from another bundle/CLI
		if !strings.ContainsAny(commLow, `/\`) {
			appBase := strings.TrimSuffix(filepath.Base(mLow), ".app")
			if appBase != "" && baseLow != "" {
				if baseLow == appBase || strings.HasPrefix(baseLow, appBase+" helper") || strings.HasPrefix(baseLow, appBase+"helper") {
					return true
				}
			}
		}
		return false
	}
	// If a full path belongs to a macOS .app bundle, do not confuse its executable with a standalone CLI rule
	// unless the rule name itself explicitly targets that process inside a bundle.
	if strings.Contains(commLow, ".app/") && strings.EqualFold(strings.TrimSuffix(mLow, ".exe"), "claude") {
		return false
	}
	targetNoExt := strings.TrimSuffix(mLow, ".exe")
	baseNoExt := strings.TrimSuffix(baseLow, ".exe")
	return baseLow == mLow || (targetNoExt != "" && baseNoExt == targetNoExt)
}

func extractMacAppBundlePath(comm string) (bundlePath, appName string, ok bool) {
	low := strings.ToLower(comm)
	idx := strings.Index(low, ".app/")
	if idx < 0 {
		if strings.HasSuffix(low, ".app") {
			idx = len(low) - 4
		} else {
			return "", "", false
		}
	}
	bp := comm[:idx+4]
	name := strings.TrimSuffix(filepath.Base(bp), ".app")
	return bp, name, name != ""
}

type guardedParentMatch struct {
	appID       string
	appName     string
	isClaude    bool
	networkLock bool
}

func matchGuardedRootProc(p osProcEntry, rules []AppRouteRule) (guardedParentMatch, bool) {
	// 1. Unconditional Claude / Anthropic root match (always includeChildren=true & networkLock=true)
	if isClaudeProcess(p.BaseName, p.Comm) {
		for _, r := range rules {
			if isClaudeAppRule(r) && matchOSProcToAppRule(p, r) {
				return guardedParentMatch{
					appID:       r.ID,
					appName:     r.Name,
					isClaude:    true,
					networkLock: true,
				}, true
			}
		}
		if bp, appName, ok := extractMacAppBundlePath(p.Comm); ok {
			return guardedParentMatch{
				appID:       "path|" + strings.ToLower(bp),
				appName:     appName,
				isClaude:    true,
				networkLock: true,
			}, true
		}
		return guardedParentMatch{
			appID:       "name|claude",
			appName:     "Claude Code CLI",
			isClaude:    true,
			networkLock: true,
		}, true
	}

	// 2. Explicit user/preset guard rules with IncludeChildren enabled
	for _, r := range rules {
		if r.Policy != "guard" || !ruleIncludeChildren(r) {
			continue
		}
		if matchOSProcToAppRule(p, r) {
			return guardedParentMatch{
				appID:       r.ID,
				appName:     r.Name,
				isClaude:    false,
				networkLock: ruleNetworkLock(r),
			}, true
		}
	}
	return guardedParentMatch{}, false
}

// resolveGuardedDescendants walks the live OS process tree and finds every descendant process
// spawned by a Claude process or any guard AppRouteRule with IncludeChildren enabled.
func resolveGuardedDescendants(procs map[int]osProcEntry, rules []AppRouteRule) []DescendantProcessInfo {
	if len(procs) == 0 {
		return nil
	}
	roots := make(map[int]guardedParentMatch)
	for pid, p := range procs {
		if m, ok := matchGuardedRootProc(p, rules); ok {
			roots[pid] = m
		}
	}
	if len(roots) == 0 {
		return nil
	}

	out := make([]DescendantProcessInfo, 0, 16)
	for pid, p := range procs {
		// Skip processes that are themselves direct Claude/guarded roots (already covered by root rules)
		if _, isRoot := roots[pid]; isRoot {
			continue
		}
		if isGenericShellOrUtil(p.BaseName) {
			continue
		}
		cur := p.PPID
		visited := 0
		for cur > 1 && visited < 16 {
			if m, ok := roots[cur]; ok {
				childName := strings.TrimSpace(filepath.Base(p.Comm))
				if childName == "" || childName == "." {
					childName = p.BaseName
				}
				// Skip generic wrapper exec binaries that belong to another host IDE (e.g. orca-provider-exec)
				if strings.EqualFold(childName, "orca-provider-exec") {
					break
				}
				out = append(out, DescendantProcessInfo{
					ParentAppID:   m.appID,
					ParentAppName: m.appName,
					ChildPID:      pid,
					ChildName:     childName,
					ChildPath:     p.Comm,
					IsClaude:      m.isClaude,
					NetworkLock:   m.networkLock,
				})
				break
			}
			parent, exists := procs[cur]
			if !exists || parent.PPID == cur {
				break
			}
			cur = parent.PPID
			visited++
		}
	}

	sort.Slice(out, func(i, j int) bool {
		if out[i].IsClaude != out[j].IsClaude {
			return out[i].IsClaude
		}
		if out[i].ParentAppName != out[j].ParentAppName {
			return out[i].ParentAppName < out[j].ParentAppName
		}
		if out[i].ChildName != out[j].ChildName {
			return out[i].ChildName < out[j].ChildName
		}
		return out[i].ChildPID < out[j].ChildPID
	})
	return out
}

// parseLsofDescendantSockets parses `lsof -nP -a -p <pids> -i -F pnP` output into a map of
// "<proto>:<localPort>" -> owning PID, reading ONLY the local endpoint (before "->") so loopback
// proxy peers like mihomo can never hijack PID attribution.
func parseLsofDescendantSockets(raw string) map[string]int {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	out := make(map[string]int)
	curPID := 0
	curProto := ""
	for _, line := range strings.Split(raw, "\n") {
		if len(line) < 2 {
			continue
		}
		switch line[0] {
		case 'p':
			curPID = 0
			curProto = ""
			for _, ch := range line[1:] {
				if ch < '0' || ch > '9' {
					curPID = 0
					break
				}
				curPID = curPID*10 + int(ch-'0')
			}
		case 'P':
			curProto = strings.ToLower(strings.TrimSpace(line[1:]))
		case 'n':
			if curPID <= 0 {
				continue
			}
			endpoint := strings.TrimSpace(line[1:])
			if idx := strings.Index(endpoint, "->"); idx >= 0 {
				endpoint = endpoint[:idx]
			}
			// Extract local port after the last ':' (handles IPv4 "127.0.0.1:54321" and IPv6 "[::1]:54321")
			colon := strings.LastIndex(endpoint, ":")
			if colon < 0 || colon+1 >= len(endpoint) {
				continue
			}
			port := strings.TrimSpace(endpoint[colon+1:])
			if port == "" || port == "*" {
				continue
			}
			proto := curProto
			if proto == "" {
				proto = "tcp"
			}
			out[proto+":"+port] = curPID
		}
	}
	return out
}

