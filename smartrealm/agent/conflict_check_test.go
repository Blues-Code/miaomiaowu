package main

import (
	"strings"
	"testing"
)

func TestAnalyzeProxyConflictsClean(t *testing.T) {
	rep := analyzeProxyConflicts(proxyConflictInputs{
		CoreRunning:     true,
		SysProxyWanted:  true,
		ManagedCoreDir:  "/Users/test/.cloudrealm/core",
		ManagedMihomoID: 200,
		SelfPID:         100,
		SysProxyEnabled: true,
		SysProxyHost:    "127.0.0.1",
		SysProxyPort:    managedMixedPort,
		Procs: map[int]osProcEntry{
			100: {PID: 100, Comm: "/Applications/SmartRealm.app/Contents/MacOS/smartrealm-agent", BaseName: "smartrealm-agent"},
			200: {PID: 200, Comm: "/Users/test/.cloudrealm/core/mihomo", BaseName: "mihomo"},
			300: {PID: 300, Comm: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", BaseName: "google chrome"},
		},
		Environ: []string{"PATH=/usr/bin", "HTTPS_PROXY=http://127.0.0.1:28933"},
		NowUnix: 1700000000,
	})
	if rep.HasConflict {
		t.Fatalf("expected clean report, got conflict: %+v", rep)
	}
	if rep.Severity != "ok" {
		t.Fatalf("expected severity=ok, got %q", rep.Severity)
	}
}

func TestAnalyzeProxyConflictsDetectsHijackAndDoubleProxy(t *testing.T) {
	rep := analyzeProxyConflicts(proxyConflictInputs{
		CoreRunning:     true,
		SysProxyWanted:  true,
		ManagedCoreDir:  "/Users/test/.cloudrealm/core",
		ManagedMihomoID: 200,
		SelfPID:         100,
		SysProxyEnabled: true,
		SysProxyHost:    "127.0.0.1",
		SysProxyPort:    10808,
		Procs: map[int]osProcEntry{
			200: {PID: 200, Comm: "/Users/test/.cloudrealm/core/mihomo", BaseName: "mihomo"},
			501: {PID: 501, Comm: "/Applications/v2rayN.app/Contents/MacOS/v2rayN", BaseName: "v2rayn"},
			502: {PID: 502, Comm: "/Users/test/Library/Application Support/v2rayN/bin/mihomo/mihomo", BaseName: "mihomo"},
		},
		OpenPorts: []int{10808},
		Environ:   []string{"HTTP_PROXY=http://user:pass@127.0.0.1:7890"},
		NowUnix:   1700000001,
	})
	if !rep.HasConflict {
		t.Fatalf("expected conflict")
	}
	if rep.Severity != "err" {
		t.Fatalf("expected severity=err on hijack, got %q", rep.Severity)
	}
	if !rep.SysProxyHijacked || rep.SysProxyCurrent != "127.0.0.1:10808" {
		t.Fatalf("expected sysProxyHijacked=true with 127.0.0.1:10808, got %+v", rep)
	}
	if len(rep.CompetingProcs) != 2 {
		t.Fatalf("expected 2 competing procs (v2rayN + external mihomo), got %+v", rep.CompetingProcs)
	}
	if len(rep.EnvVars) != 1 || strings.Contains(rep.EnvVars[0], "pass") {
		t.Fatalf("expected redacted env var, got %+v", rep.EnvVars)
	}
}

func TestParseWinProxyServerString(t *testing.T) {
	h, p := parseWinProxyServerString("http=127.0.0.1:28933;https=127.0.0.1:7890")
	if h != "127.0.0.1" || p != 7890 {
		t.Fatalf("expected hijacked port 7890, got %s:%d", h, p)
	}
	h2, p2 := parseWinProxyServerString("127.0.0.1:28933")
	if h2 != "127.0.0.1" || p2 != 28933 {
		t.Fatalf("expected own port 28933, got %s:%d", h2, p2)
	}
}

func TestIsDomesticCNDNSResolver(t *testing.T) {
	cases := []struct {
		geo  string
		ip   string
		leak bool
	}{
		{"United States - Google LLC", "74.125.181.150", false},
		{"Hong Kong - Cloudflare, Inc.", "172.71.210.1", false},
		{"Taiwan - HiNet", "168.95.1.1", false},
		{"China - ChinaNet Jiangsu Province Network", "218.2.2.2", true},
		{"China - Alibaba (US) Technology Co., Ltd.", "223.5.5.5", true},
		{"", "114.114.114.114", true},
		{"China - Tencent Cloud Computing", "119.29.29.29", true},
	}
	for _, tc := range cases {
		if got := isDomesticCNDNSResolver(tc.geo, tc.ip); got != tc.leak {
			t.Fatalf("isDomesticCNDNSResolver(%q, %q) = %v, want %v", tc.geo, tc.ip, got, tc.leak)
		}
	}
}

func TestStripFastHopPrefix(t *testing.T) {
	if got := stripFastHopPrefix("Hop · WgetCloud-🇭🇰 香港 01"); got != "WgetCloud-🇭🇰 香港 01" {
		t.Fatalf("unexpected stripFastHopPrefix: %q", got)
	}
	if got := stripFastHopPrefix("JMS-LA-01"); got != "JMS-LA-01" {
		t.Fatalf("unexpected stripFastHopPrefix: %q", got)
	}
}

func TestStripRouteSuffixIncludesSSFP(t *testing.T) {
	if got := stripRouteSuffix("WgetCloud-🇭🇰 香港 01 → SSFP·Apple"); got != "WgetCloud-🇭🇰 香港 01" {
		t.Fatalf("unexpected SSFP·Apple strip: %q", got)
	}
	if got := stripRouteSuffix("WgetCloud-🇭🇰 香港 01 → SSFP·Windows"); got != "WgetCloud-🇭🇰 香港 01" {
		t.Fatalf("unexpected SSFP·Windows strip: %q", got)
	}
	if got := stripRouteSuffix("WgetCloud-🇭🇰 香港 01 → SmartRealm"); got != "WgetCloud-🇭🇰 香港 01" {
		t.Fatalf("unexpected SmartRealm strip: %q", got)
	}
}

func TestAnalyzeProxyConflictsNoFalsePositiveOnLonePort(t *testing.T) {
	rep := analyzeProxyConflicts(proxyConflictInputs{
		CoreRunning:     true,
		SysProxyWanted:  true,
		ManagedCoreDir:  "/Users/test/.cloudrealm/core",
		ManagedMihomoID: 200,
		SelfPID:         100,
		SysProxyEnabled: true,
		SysProxyHost:    "127.0.0.1",
		SysProxyPort:    managedMixedPort,
		OpenPorts:       []int{7890},
		NowUnix:         1700000002,
	})
	if rep.HasConflict {
		t.Fatalf("expected lone port with no proxy proc/hijack to not raise conflict, got %+v", rep)
	}
}

func TestSpeedtestGenerationIsolationAndDualTrack(t *testing.T) {
	genG, ok := beginTraySpeedtest(speedTrackGuard, []string{"n1", "n2"})
	if !ok {
		t.Fatalf("expected guard speedtest to begin")
	}
	// Second concurrent guard start must be rejected
	if _, ok2 := beginTraySpeedtest(speedTrackGuard, []string{"n1"}); ok2 {
		t.Fatalf("expected duplicate guard speedtest to be rejected")
	}
	// Fast track can run concurrently with guard track
	genF, okF := beginTraySpeedtest(speedTrackFast, []string{"f1"})
	if !okF {
		t.Fatalf("expected fast speedtest to run concurrently with guard")
	}
	markTrayNodeTested(speedTrackGuard, genG, "n1", 120)
	markTrayNodeTested(speedTrackFast, genF, "f1", 80)
	endTraySpeedtest(speedTrackFast, genF)
	// Ending with stale generation must not wipe a newer run
	endTraySpeedtest(speedTrackGuard, genG)
	genG2, ok3 := beginTraySpeedtest(speedTrackGuard, []string{"n1"})
	if !ok3 {
		t.Fatalf("expected new guard run after previous ended")
	}
	endTraySpeedtest(speedTrackGuard, genG) // stale gen — must be ignored
	if _, okDup := beginTraySpeedtest(speedTrackGuard, []string{"n1"}); okDup {
		t.Fatalf("stale endTraySpeedtest wiped newer speedtest run")
	}
	endTraySpeedtest(speedTrackGuard, genG2)
}
