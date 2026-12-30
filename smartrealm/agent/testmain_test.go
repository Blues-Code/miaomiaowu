package main

import (
	"fmt"
	"os"
	"sync"
	"testing"
	"time"
)

// TestMain points HOME at a throwaway directory before anything resolves agentDataDir (which caches the first
// value it sees, and even migrates legacy data): tests must never touch the developer's real agent data,
// engine binary or running core.
func TestMain(m *testing.M) {
	if os.Getenv("SR_TEST_HELPER_SLEEP") == "1" { // stand-in for an engine process, see core_trust_test.go
		time.Sleep(30 * time.Second)
		return
	}
	home, err := os.MkdirTemp("", "sr-agent-test-home-*")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	osSetSystemProxy = func(bool, string, int) error { return nil }
	osSetTUNDNS = func(bool) {}
	probeCorePort = func(corePort) error { return nil } // the real ports belong to the engine in use here
	meshControlIPsFunc = func() []string { return nil } // 测试不查真实 DNS，需要时单独替换
	_ = os.Setenv("HOME", home)
	_ = os.Setenv("USERPROFILE", home)
	code := m.Run()
	_ = os.RemoveAll(home)
	os.Exit(code)
}

// useTempDataDir gives one test its own data dir, regardless of what earlier tests cached.
func useTempDataDir(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	agentDataDirOnce = sync.Once{}
	t.Cleanup(func() { agentDataDirOnce = sync.Once{} })
	return home
}
