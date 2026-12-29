//go:build darwin

package main

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strings"
	"testing"
)

// Runs the real admin script as a normal user (only chown is neutralized) in a temp root.
func TestPrivilegedInstallScriptVerifiesTheRootOwnedCopy(t *testing.T) {
	tmp := t.TempDir()
	u, err := user.Current()
	if err != nil {
		t.Fatal(err)
	}
	staged := filepath.Join(tmp, `sta'ged "x"`)
	if err := os.WriteFile(staged, []byte("#!/bin/sh\necho engine-ok\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(staged)
	sum := sha256.Sum256(raw)
	root := filepath.Join(tmp, "Cloud Realm")
	dest := filepath.Join(root, "core", "501", "mihomo")
	run := func(hash string) ([]byte, error) {
		script := privilegedInstallScript(staged, hash, root, dest, u.Username)
		if strings.Count(script, "chown root:wheel") != 2 {
			t.Fatal("directories and binary must both become root-owned")
		}
		return exec.Command("/bin/sh", "-c", strings.ReplaceAll(script, "chown root:wheel", "true")).CombinedOutput()
	}
	if out, err := run(strings.Repeat("0", 64)); err == nil {
		t.Fatalf("mismatching engine accepted: %s", out)
	}
	if _, err := os.Stat(dest); err == nil {
		t.Fatal("mismatching engine was installed")
	}
	if out, err := run(hex.EncodeToString(sum[:])); err != nil {
		t.Fatalf("install failed: %v %s", err, out)
	}
	st, err := os.Stat(dest)
	if err != nil || st.Mode()&os.ModeSetuid == 0 || st.Mode().Perm() != 0o755 {
		t.Fatalf("unexpected mode %v err=%v", st, err)
	}
	if left, _ := filepath.Glob(filepath.Join(filepath.Dir(dest), ".new.*")); len(left) != 0 {
		t.Fatalf("temp files left: %v", left)
	}
	if isRootOwnedAndSealed(dest, false) {
		t.Fatal("a user-owned file must never count as privileged")
	}
	if isRootOwnedAndSealed("/tmp", true) || !isRootOwnedAndSealed("/usr/bin", true) {
		t.Fatal("ownership check is wrong")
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
