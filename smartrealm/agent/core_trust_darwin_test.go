//go:build darwin

package main

import (
	"archive/tar"
	"bytes"
	"io"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func init() { macPrivilegedCoreRoot = "/nonexistent/CloudRealm" }

// Runs the real admin script as a normal user (only chown is neutralized) in a temp root.
func TestPrivilegedInstallScriptVerifiesTheRootOwnedCopy(t *testing.T) {
	tmp := t.TempDir()
	u, err := user.Current()
	if err != nil {
		t.Fatal(err)
	}
	launcher, err := stageFile(tmp, `laun'cher "x"`, []byte("launcher"))
	if err != nil {
		t.Fatal(err)
	}
	core, err := stageFile(tmp, "mihomo", []byte("engine"))
	if err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(tmp, "Cloud Realm")
	dir := filepath.Join(root, "core", "501")
	bin := filepath.Join(dir, "bin")
	t.Cleanup(func() { _ = exec.Command("chflags", "-R", "nouchg", dir).Run() })
	run := func(launcher, core stagedFile) ([]byte, error) {
		script := privilegedInstallScript(launcher, core, root, dir, u.Username)
		if strings.Count(script, "chown root:wheel") != 3 {
			t.Fatal("directories and both binaries must become root-owned")
		}
		return exec.Command("/bin/sh", "-c", strings.ReplaceAll(script, "chown root:wheel", "true")).CombinedOutput()
	}
	bad := func(f stagedFile) stagedFile { f.sha256Hex = strings.Repeat("0", 64); return f }

	if out, err := run(launcher, bad(core)); err == nil {
		t.Fatalf("mismatching engine accepted: %s", out)
	}
	if _, err := os.Stat(bin); err == nil {
		t.Fatal("mismatching engine was installed")
	}
	legacy := filepath.Join(dir, "mihomo")
	if err := os.WriteFile(legacy, nil, 0o755); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ { // the second round replaces an immutable installation
		if out, err := run(launcher, core); err != nil {
			t.Fatalf("install failed: %v %s", err, out)
		}
	}
	if out, err := run(bad(launcher), core); err == nil {
		t.Fatalf("mismatching launcher accepted: %s", out)
	}
	for name, want := range map[string]os.FileMode{
		"":                          0o700 | os.ModeDir,
		"bin":                       0o755 | os.ModeDir,
		"bin/mihomo":                0o700,
		"bin/" + macTUNLauncherName: 0o755 | os.ModeSetuid,
		"run":                       0o755 | os.ModeDir,
		"run/ctl":                   0o700 | os.ModeDir,
	} {
		st, err := os.Lstat(filepath.Join(dir, name))
		if err != nil || st.Mode() != want {
			t.Fatalf("%q: mode %v, want %v (err=%v)", name, st, want, err)
		}
	}
	if err := os.WriteFile(filepath.Join(bin, "mihomo"), []byte("x"), 0o700); err == nil {
		t.Fatal("the installed engine can be overwritten")
	}
	if err := os.Mkdir(filepath.Join(bin, "meta-update"), 0o755); err == nil {
		t.Fatal("files can be added next to the engine")
	}
	if _, err := os.Stat(legacy); err == nil {
		t.Fatal("setuid engine of an older version survived")
	}
	if left, _ := filepath.Glob(filepath.Join(dir, ".new.*")); len(left) != 0 {
		t.Fatalf("temp files left: %v", left)
	}
	if isRootOwnedAndSealed(filepath.Join(bin, "mihomo"), false) {
		t.Fatal("a user-owned file must never count as privileged")
	}
	if isRootOwnedAndSealed("/tmp", true) || !isRootOwnedAndSealed("/usr/bin", true) {
		t.Fatal("ownership check is wrong")
	}
}

func TestTUNLauncherInput(t *testing.T) {
	macPrivilegedCoreRoot = t.TempDir()
	defer func() { macPrivilegedCoreRoot = "/nonexistent/CloudRealm" }()
	cm := newCoreManager(filepath.Join(useTempDataDir(t), "config.json"), &AgentConfig{})
	put := func(p, body string, age time.Duration) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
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
	tunCache := filepath.Join(privilegedEngineHome(), "cache.db")
	put(cm.geoSitePath(), "geo", 0)
	put(cm.countryMMDBPath(), "mmdb", 0)
	put(cm.configYAMLPath(), "cfg", 0)
	put(cm.cacheDBPath(), "own", time.Minute)
	put(filepath.Join(cm.coreDir(), "providers", "files", "a.yaml"), "p", 0)

	entries := func() string {
		raw, err := cm.tunLauncherInput()
		if err != nil {
			t.Fatal(err)
		}
		var out []string
		tr := tar.NewReader(bytes.NewReader(raw))
		for {
			h, err := tr.Next()
			if err == io.EOF {
				return strings.Join(out, " ")
			}
			if err != nil {
				t.Fatal(err)
			}
			body, _ := io.ReadAll(tr)
			out = append(out, h.Name+"="+string(body))
		}
	}
	const fixed = "GeoSite.dat=geo Country.mmdb=mmdb "
	if got := entries(); got != fixed+"cache.db=own providers/files/a.yaml=p config.yaml=cfg" {
		t.Fatalf("got %q", got)
	}
	// The TUN engine ran last: its selections stay, and the normal engine takes them over.
	put(tunCache, "tun", 0)
	if got := entries(); got != fixed+"providers/files/a.yaml=p config.yaml=cfg" {
		t.Fatalf("got %q", got)
	}
	cmd, err := cm.coreCommand(false)
	if err != nil || cmd.Path != cm.binaryPath() {
		t.Fatalf("cmd=%v err=%v", cmd, err)
	}
	if raw, _ := os.ReadFile(cm.cacheDBPath()); string(raw) != "tun" {
		t.Fatalf("selections not taken over: %q", raw)
	}
}

func TestAppleScriptQuoteRoundTrip(t *testing.T) {
	want := `a'b"c\d $HOME ` + "`x`"
	out, err := exec.Command("osascript", "-e", "do shell script "+appleScriptQuote("printf %s "+shellSingleQuote(want))).Output()
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.TrimRight(string(out), "\n"); got != want {
		t.Fatalf("got %q want %q", got, want)
	}
}
