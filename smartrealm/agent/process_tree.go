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
		// Match macOS bundle executable name (e.g. /Applications/Claude.app -> "claude")
		appBase := strings.TrimSuffix(filepath.Base(mLow), ".app")
		if appBase != "" && baseLow != "" {
			if baseLow == appBase || strings.HasPrefix(baseLow, appBase+" ") || strings.HasPrefix(baseLow, appBase+"helper") {
				return true
			}
		}
		return false
	}
	targetNoExt := strings.TrimSuffix(mLow, ".exe")
	baseNoExt := strings.TrimSuffix(baseLow, ".exe")
	return baseLow == mLow || (targetNoExt != "" && baseNoExt == targetNoExt)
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
		label := "Claude"
		if strings.Contains(strings.ToLower(p.Comm), "claude-code") || strings.EqualFold(strings.TrimSuffix(p.BaseName, ".exe"), "claude") {
			label = "Claude Code CLI"
		}
		return guardedParentMatch{
			appID:       "claude-hardlock",
			appName:     label,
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
