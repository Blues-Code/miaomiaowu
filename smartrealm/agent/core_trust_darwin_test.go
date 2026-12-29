//go:build darwin

package main

import (
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strings"
	"testing"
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
	root := filepath.Join(tmp, "Cloud Realm")
	dir := filepath.Join(root, "core", "501")
	run := func(launcher stagedFile) ([]byte, error) {
		script := privilegedInstallScript(launcher, root, dir, u.Username)
		if strings.Count(script, "chown root:wheel") != 2 {
			t.Fatal("directories and launcher must become root-owned")
		}
		return exec.Command("/bin/sh", "-c", strings.ReplaceAll(script, "chown root:wheel", "true")).CombinedOutput()
	}
	bad := launcher
	bad.sha256Hex = strings.Repeat("0", 64)
	if out, err := run(bad); err == nil {
		t.Fatalf("mismatching launcher accepted: %s", out)
	}
	if _, err := os.Stat(filepath.Join(dir, "bin")); err == nil {
		t.Fatal("mismatching launcher was installed")
	}
	legacy := filepath.Join(dir, "mihomo")
	if err := os.WriteFile(legacy, nil, 0o755); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if out, err := run(launcher); err != nil {
			t.Fatalf("install failed: %v %s", err, out)
		}
	}
	for name, want := range map[string]os.FileMode{
		"":                          0o700 | os.ModeDir,
		"bin":                       0o755 | os.ModeDir,
		"bin/" + macTUNLauncherName: 0o755 | os.ModeSetuid,
	} {
		st, err := os.Lstat(filepath.Join(dir, name))
		if err != nil || st.Mode() != want {
			t.Fatalf("%q: mode %v, want %v (err=%v)", name, st, want, err)
		}
	}
	if left, _ := os.ReadDir(dir); len(left) != 1 {
		t.Fatalf("only bin/ may remain: %v", left)
	}
	if isRootOwnedAndSealed(filepath.Join(dir, "bin", macTUNLauncherName), false) {
		t.Fatal("a user-owned file must never count as privileged")
	}
	if isRootOwnedAndSealed("/tmp", true) || !isRootOwnedAndSealed("/usr/bin", true) {
		t.Fatal("ownership check is wrong")
	}
}

func TestCoreCommandNeverMixesTUNStyles(t *testing.T) {
	ready := false
	tunUsesDescriptor = func() bool { return ready }
	defer func() { tunUsesDescriptor = isTUNLauncherReady }()
	cm := newCoreManager(filepath.Join(useTempDataDir(t), "config.json"), &AgentConfig{})
	if err := os.MkdirAll(cm.coreDir(), 0o700); err != nil {
		t.Fatal(err)
	}
	write := func(tun, descriptor bool) {
		t.Helper()
		var b strings.Builder
		if tun {
			writeTUNSection(&b, "gVisor", []string{"10.0.0.0/8", "fc00::/7"}, descriptor)
		}
		if err := os.WriteFile(cm.configYAMLPath(), []byte("mode: rule\n"+b.String()), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	engine := " -d " + cm.coreDir() + " -f " + cm.configYAMLPath()
	expect := func(tun bool, want string) {
		t.Helper()
		cmd, err := cm.coreCommand(tun)
		if want == "" {
			if err == nil {
				t.Fatalf("started %v", cmd.Args)
			}
			return
		}
		if err != nil || strings.Join(cmd.Args, " ") != want {
			t.Fatalf("got %v (%v), want %s", cmd, err, want)
		}
	}

	write(false, false)
	expect(false, cm.binaryPath()+engine)
	write(true, false)
	expect(true, cm.binaryPath()+engine)
	write(true, true)
	expect(true, "") // descriptor 3 would be an arbitrary file of the engine
	expect(false, "")
	ready = true
	expect(true, privilegedLauncherPath()+" 10.0.0.0/8,fc00::/7 "+cm.binaryPath()+engine)
	if key, _ := os.ReadFile(cm.tunKeyPath()); string(key) != "10.0.0.0/8,fc00::/7" {
		t.Fatalf("routes not recorded: %q", key)
	}
	write(true, false)
	expect(true, "")
}

func TestCopyRegularFiles(t *testing.T) {
	src, dst := filepath.Join(t.TempDir(), "p"), filepath.Join(t.TempDir(), "q")
	if err := os.MkdirAll(filepath.Join(src, "files"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(src, "files", "a"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("/etc/passwd", filepath.Join(src, "link")); err != nil {
		t.Fatal(err)
	}
	if err := copyRegularFiles(src, dst); err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(filepath.Join(dst, "files", "a"))
	if _, err := os.Lstat(filepath.Join(dst, "link")); string(raw) != "x" || err == nil {
		t.Fatal("must copy files and skip links")
	}
	if hasForeignOwner(dst) || !hasForeignOwner("/usr/bin/true") {
		t.Fatal("owner check is wrong")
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
