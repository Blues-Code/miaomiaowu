package main

import (
	"testing"
)

func TestTrafficMonitorClassifiesAndIgnoresInnerDialerHops(t *testing.T) {
	tm := newTrafficMonitor()

	cInner := mihomoConnItem{
		ID:       "inner-1",
		Upload:   1000,
		Download: 2000,
		Chains:   []string{"Hop · JMS-US01"},
	}
	cInner.Metadata.Type = "Inner"
	cInner.Metadata.Host = "99.85.52.144"

	cGuard := mihomoConnItem{
		ID:          "guard-1",
		Upload:      500,
		Download:    1500,
		Chains:      []string{"SSFP · Apple", "SR-EXIT-GUARD"},
		Rule:        "ProcessPathRegex",
		RulePayload: `(?i)^/Applications/Claude\.app/.*`,
	}
	cGuard.Metadata.Type = "TUN"
	cGuard.Metadata.Host = "claude.ai"
	cGuard.Metadata.Process = "Claude Helper"
	cGuard.Metadata.ProcessPath = "/Applications/Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper"

	cFast := mihomoConnItem{
		ID:          "fast-1",
		Upload:      100,
		Download:    800,
		Chains:      []string{"Hop · WgetCloud-HK01", "SR-FAST"},
		Rule:        "Match",
		RulePayload: "",
	}
	cFast.Metadata.Type = "TUN"
	cFast.Metadata.Host = "github.com"
	cFast.Metadata.Process = "git"

	cProbe := mihomoConnItem{
		ID:     "probe-1",
		Chains: []string{"SmartRealm", "SR-EXIT-PROBE"},
	}
	cProbe.Metadata.Host = "api.ipify.org"

	tm.IngestConnections([]mihomoConnItem{cInner, cGuard, cFast, cProbe}, 1000)

	// Second poll: guard-1 grew by +200 up / +500 down; must NOT double-count hit or base bytes.
	cGuard.Upload = 700
	cGuard.Download = 2000
	tm.IngestConnections([]mihomoConnItem{cInner, cGuard}, 1002)

	snap := tm.Snapshot()
	if snap.Summary.Guard != 1 || snap.Summary.Fast != 1 || snap.Summary.Total != 2 {
		t.Fatalf("unexpected summary (Inner & Probe must be excluded): %+v", snap.Summary)
	}
	if len(snap.Domains) != 2 {
		t.Fatalf("expected 2 domain records, got %d", len(snap.Domains))
	}
	var gotClaude *MonitorDomainRecord
	for i := range snap.Domains {
		if snap.Domains[i].Host == "claude.ai" {
			gotClaude = &snap.Domains[i]
		}
	}
	if gotClaude == nil {
		t.Fatal("missing claude.ai domain record")
	}
	if gotClaude.Track != "guard_ssfp" || gotClaude.HitCount != 1 || gotClaude.Upload != 700 || gotClaude.Download != 2000 {
		t.Fatalf("unexpected claude.ai stats: %+v", *gotClaude)
	}
	if gotClaude.LastRule != "应用规则 · Claude" {
		t.Fatalf("expected human rule label '应用规则 · Claude', got %q", gotClaude.LastRule)
	}
	if len(snap.Processes) != 2 {
		t.Fatalf("expected 2 process stats, got %d", len(snap.Processes))
	}
	foundClaudeProc := false
	for _, ps := range snap.Processes {
		if ps.Process == "Claude Helper" {
			foundClaudeProc = true
			if len(ps.Hosts) != 1 || ps.Hosts[0].Host != "claude.ai" || ps.Hosts[0].Download != 2000 || ps.Hosts[0].LastRule != "应用规则 · Claude" {
				t.Fatalf("expected detailed per-process host record for Claude Helper, got %+v", ps.Hosts)
			}
		}
	}
	if !foundClaudeProc {
		t.Fatal("missing Claude Helper process stat")
	}
}
