package main

import (
	"net"
	"sync/atomic"
	"testing"
	"time"
)

func TestTerminateHookIsBoundedAndSkippedDuringHandover(t *testing.T) {
	defer func() { setAppTerminateHook(nil); processHandover.Store(false) }()
	if !runAppTerminateHook(time.Second) {
		t.Fatal("no hook must not delay quitting")
	}
	var ran atomic.Int32
	setAppTerminateHook(func() { ran.Add(1) })
	if !runAppTerminateHook(time.Second) || ran.Load() != 1 {
		t.Fatal("cleanup must finish before the app may exit")
	}
	processHandover.Store(true)
	if !runAppTerminateHook(time.Second) || ran.Load() != 1 {
		t.Fatal("a hot-upgrade handover must not tear down the live proxy")
	}
	processHandover.Store(false)
	block := make(chan struct{})
	defer close(block)
	setAppTerminateHook(func() { <-block })
	start := time.Now()
	if runAppTerminateHook(100*time.Millisecond) || time.Since(start) > 2*time.Second {
		t.Fatal("a stuck cleanup must not block logout")
	}
}

// fakeSystemProxy replaces the OS proxy accessors and records writes.
func fakeSystemProxy(t *testing.T, enabled bool, host string, port int) *[]bool {
	t.Helper()
	oldRead, oldSet := readSystemProxyStateFn, setSystemProxyFn
	t.Cleanup(func() { readSystemProxyStateFn, setSystemProxyFn = oldRead, oldSet })
	writes := &[]bool{}
	readSystemProxyStateFn = func() (bool, string, int) { return enabled, host, port }
	setSystemProxyFn = func(on bool, _ string, _ int) error { *writes = append(*writes, on); return nil }
	return writes
}

func deadLoopbackPort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	return ln.Addr().(*net.TCPAddr).Port
}

func TestSystemProxyIsOnlyClearedWhenDead(t *testing.T) {
	live, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer live.Close()
	livePort, dead := live.Addr().(*net.TCPAddr).Port, deadLoopbackPort(t)
	for name, tc := range map[string]struct {
		enabled bool
		host    string
		port    int
		cleared bool
	}{
		"dead third-party port":  {true, "127.0.0.1", dead, true},
		"dead via localhost":     {true, "localhost", dead, true},
		"live third-party proxy": {true, "127.0.0.1", livePort, false},
		"corporate proxy":        {true, "proxy.corp.example", dead, false},
		"LAN proxy":              {true, "192.168.1.9", dead, false},
		"proxy off":              {false, "127.0.0.1", dead, false},
		"own pinned port":        {true, "127.0.0.1", managedMixedPort, false},
	} {
		writes := fakeSystemProxy(t, tc.enabled, tc.host, tc.port)
		if got := clearDeadLoopbackSystemProxy(false); got != tc.cleared || (len(*writes) == 1) != tc.cleared {
			t.Errorf("%s: cleared=%v writes=%v, want %v", name, got, *writes, tc.cleared)
		}
	}
	// Startup heal never touches foreign proxies nor the intentional fail-closed pin of a managed core.
	writes := fakeSystemProxy(t, true, "127.0.0.1", dead)
	healStaleLoopbackSystemProxy(false)
	fakeOwn := fakeSystemProxy(t, true, "127.0.0.1", managedMixedPort)
	healStaleLoopbackSystemProxy(true)
	if len(*writes)+len(*fakeOwn) != 0 {
		t.Fatalf("startup heal overreached: %v %v", *writes, *fakeOwn)
	}
	if isLoopbackPortDead(managedMixedPort) {
		healStaleLoopbackSystemProxy(false)
		if len(*fakeOwn) != 1 || (*fakeOwn)[0] {
			t.Fatalf("stale own proxy not cleared: %v", *fakeOwn)
		}
	}
}

func TestStopCompetingProcsEscalatesAndRechecksIdentity(t *testing.T) {
	type proc struct{ diesOn string }
	procs := map[int]*proc{1: {"quit"}, 2: {"term"}, 3: {"kill"}, 4: {"never"}, 5: {"reused"}}
	var log []string
	hit := func(stage string, pid int) {
		log = append(log, stage+string(rune('0'+pid)))
		if p := procs[pid]; p != nil && p.diesOn == stage {
			delete(procs, pid)
		}
	}
	left := stopCompetingProcs([]competingTarget{{1, "a"}, {2, "b"}, {3, "c"}, {4, "d"}, {5, "e"}}, competingProcOps{
		alive:   func(t competingTarget) bool { return procs[t.pid] != nil && t.pid != 5 },
		quitApp: func(pid int) bool { hit("quit", pid); return pid == 1 },
		term:    func(pid int) error { hit("term", pid); return nil },
		kill:    func(pid int) error { hit("kill", pid); return nil },
		sleep:   func(time.Duration) {},
	})
	if len(left) != 1 || left[0].pid != 4 {
		t.Fatalf("survivors = %v", left)
	}
	want := "quit1 quit2 quit3 quit4 term2 term3 term4 kill3 kill4"
	if got := joinWords(log); got != want {
		t.Fatalf("signals = %q, want %q", got, want)
	}
}

func joinWords(in []string) string {
	out := ""
	for i, s := range in {
		if i > 0 {
			out += " "
		}
		out += s
	}
	return out
}

func TestRepairSystemProxyAfterKill(t *testing.T) {
	cm := &CoreManager{}
	writes := fakeSystemProxy(t, true, "127.0.0.1", 7890)
	cm.repairSystemProxyAfterKill(true, true)
	if len(*writes) != 1 || !(*writes)[0] {
		t.Fatalf("running core must take the proxy back: %v", *writes)
	}
	writes = fakeSystemProxy(t, true, "proxy.corp.example", 8080)
	cm.repairSystemProxyAfterKill(false, false)
	if len(*writes) != 0 {
		t.Fatalf("corporate proxy cleared: %v", *writes)
	}
}
