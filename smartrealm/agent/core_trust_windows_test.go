//go:build windows

package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func TestElevatedEngineRunsFromProtectedDirectory(t *testing.T) {
	root, elevated := t.TempDir(), true
	oldRoot, oldElevated := protectedRoot, processElevated
	protectedRoot = func() (string, error) { return root, nil }
	processElevated = func() bool { return elevated }
	defer func() { protectedRoot, processElevated = oldRoot, oldElevated }()
	t.Setenv("CLASH_POST_UP", "calc.exe")
	t.Setenv("SAFE_PATHS", `C:\`)

	cm := newCoreManager(filepath.Join(useTempDataDir(t), "config.json"), &AgentConfig{})
	put := func(p, body string, age time.Duration) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		at := time.Now().Add(-age)
		if err := os.Chtimes(p, at, at); err != nil {
			t.Fatal(err)
		}
	}
	put(cm.binaryPath(), "tampered engine", 0)
	put(cm.geoSitePath(), "geo", 0)
	put(cm.countryMMDBPath(), "mmdb", 0)
	put(cm.configYAMLPath(), "cfg", 0)
	put(cm.cacheDBPath(), "own", time.Minute)
	put(filepath.Join(cm.coreDir(), "providers", "files", "a.yaml"), "p", 0)

	// No verified engine yet and no server to get one from: never fall back to the user's copy.
	if err := cm.ensureProtectedEngine(context.Background()); err == nil {
		t.Fatal("installed an engine out of nowhere")
	}
	if cmd, err := cm.coreCommand(true); err == nil {
		t.Fatalf("started %v", cmd.Args)
	}
	put(protectedEnginePath(), "engine", 0)
	for i := 0; i < 2; i++ {
		if err := cm.ensureProtectedEngine(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	home := protectedEngineHome()
	if !strings.HasPrefix(home, root) {
		t.Fatal(home)
	}
	sd, err := windows.GetNamedSecurityInfo(home, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("permissions: %s", sd)
	if dacl, _, err := sd.DACL(); err != nil || dacl == nil || dacl.AceCount != 3 {
		t.Fatalf("unexpected permissions: %s (%v)", sd, err)
	}

	cmd, err := cm.coreCommand(true)
	if err != nil {
		t.Fatal(err)
	}
	if cmd.Path != protectedEnginePath() || cmd.Dir != home || strings.Contains(strings.Join(cmd.Args, " "), cm.coreDir()) {
		t.Fatalf("%v in %s", cmd.Args, cmd.Dir)
	}
	if env := strings.Join(cmd.Env, " "); env == "" || strings.Contains(env, "CLASH") || strings.Contains(env, "SAFE_PATHS") {
		t.Fatalf("environment: %q", env)
	}
	for name, want := range map[string]string{"config.yaml": "cfg", "cache.db": "own", `providers\files\a.yaml`: "p", "GeoSite.dat": "geo"} {
		if raw, _ := os.ReadFile(filepath.Join(home, name)); string(raw) != want {
			t.Fatalf("%s: %q", name, raw)
		}
	}

	// Back to a normal start: own engine, with the node selected while elevated.
	put(filepath.Join(home, "cache.db"), "tun", -time.Minute)
	elevated = false
	cmd, err = cm.coreCommand(false)
	if err != nil || cmd.Path != cm.binaryPath() || cmd.Env != nil {
		t.Fatalf("%v %v", cmd, err)
	}
	if raw, _ := os.ReadFile(cm.cacheDBPath()); string(raw) != "tun" {
		t.Fatalf("selection lost: %q", raw)
	}
	wipePrivilegedEngineHome()
	if left, _ := os.ReadDir(home); len(left) != 0 {
		t.Fatalf("left behind: %v", left)
	}
}

func TestSecureDirRefusesFiles(t *testing.T) {
	p := filepath.Join(t.TempDir(), "x")
	if err := os.WriteFile(p, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := secureDir(p, sddlShared); err == nil {
		t.Fatal("accepted a file")
	}
}
