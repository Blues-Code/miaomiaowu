//go:build windows

package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

// programFixture redirects Program Files and ProgramData and signs with a throwaway key. A release is its version text.
func programFixture(t *testing.T) (sign func(body string) ([]byte, string)) {
	t.Helper()
	pf, pd := t.TempDir(), t.TempDir()
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	oldRoot, oldData, oldElevated, oldProbe, oldKey := protectedRoot, programDataRoot, processElevated, probeRelease, releaseVerifyPubKeyHex
	protectedRoot = func() (string, error) { return pf, nil }
	programDataRoot = func() (string, error) { return pd, nil }
	processElevated = func() bool { return true }
	probeRelease = func(_ context.Context, p string) (string, error) {
		raw, err := os.ReadFile(p)
		if err == nil && !strings.HasPrefix(string(raw), "v") {
			err = errors.New("does not start")
		}
		return string(raw), err
	}
	releaseVerifyPubKeyHex = hex.EncodeToString(pub)
	t.Cleanup(func() {
		protectedRoot, programDataRoot, processElevated, probeRelease, releaseVerifyPubKeyHex = oldRoot, oldData, oldElevated, oldProbe, oldKey
	})
	return func(body string) ([]byte, string) {
		sum := sha256.Sum256([]byte(body))
		sums := []byte(hex.EncodeToString(sum[:]) + "  " + windowsAssetName + "\n" + strings.Repeat("ab", 32) + "  install.ps1\n")
		return sums, base64.StdEncoding.EncodeToString(ed25519.Sign(priv, sums))
	}
}

func dropUpdate(t *testing.T, body string, sums []byte, sig string) {
	t.Helper()
	dir, err := updateDir()
	if err != nil {
		t.Fatal(err)
	}
	for name, b := range map[string]string{windowsAssetName: body, "SHA256SUMS.txt": string(sums), "SHA256SUMS.txt.sig": sig} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(b), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

func TestPendingUpdateInstallsOnlyNewerSignedReleases(t *testing.T) {
	sign := programFixture(t)
	if err := ensureProgramDirs(); err != nil {
		t.Fatal(err)
	}
	installed := func() string { raw, _ := os.ReadFile(protectedProgramPath()); return string(raw) }
	if err := os.WriteFile(protectedProgramPath(), []byte("v"+agentVersion), 0o755); err != nil {
		t.Fatal(err)
	}
	const newer = "v999.0.0"
	sums, sig := sign(newer)
	for name, c := range map[string]struct {
		body string
		sums []byte
		sig  string
	}{
		"changed program": {"v999.0.1", sums, sig},
		"changed list":    {newer, append([]byte("x"), sums...), sig},
		"no signature":    {newer, sums, ""},
	} {
		dropUpdate(t, c.body, c.sums, c.sig)
		if err := applyPendingUpdate(); err == nil || installed() != "v"+agentVersion {
			t.Fatalf("%s: err=%v installed=%s", name, err, installed())
		}
	}
	for _, body := range []string{"v0.0.1", "v" + agentVersion, "broken"} { // signed, but not acceptable
		s, g := sign(body)
		dropUpdate(t, body, s, g)
		if err := applyPendingUpdate(); err == nil || installed() != "v"+agentVersion {
			t.Fatalf("%s: err=%v installed=%s", body, err, installed())
		}
	}
	dropUpdate(t, newer, sums, sig)
	if err := applyPendingUpdate(); err != nil || installed() != newer {
		t.Fatalf("err=%v installed=%s", err, installed())
	}
	if _, err := os.Stat(protectedProgramPath() + ".new"); err == nil {
		t.Fatal("staging file left behind")
	}
	if err := cmdApplyUpdate(); err == nil {
		t.Fatal("apply-update must only work from the installed program")
	}
}

func TestPutProgramReplacesARunningProgram(t *testing.T) {
	programFixture(t)
	if err := ensureProgramDirs(); err != nil {
		t.Fatal(err)
	}
	self, err := os.ReadFile(currentExe())
	if err != nil {
		t.Fatal(err)
	}
	ok := func(string) error { return nil }
	if err := putProgram(self, ok); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(protectedProgramPath(), "-test.run=^TestSleepHelper$")
	cmd.Env = append(os.Environ(), "SR_SLEEP_HELPER=1")
	in, _ := cmd.StdinPipe()
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	stop := func() { in.Close(); _ = cmd.Wait() }
	defer stop()
	if err := putProgram([]byte("v2"), func(string) error { return errors.New("no") }); err == nil {
		t.Fatal("refused release was installed")
	}
	if err := putProgram([]byte("v2"), ok); err != nil {
		t.Fatal(err)
	}
	if raw, _ := os.ReadFile(protectedProgramPath()); string(raw) != "v2" {
		t.Fatal("not replaced")
	}
	stop()
	if err := putProgram([]byte("v3"), ok); err != nil {
		t.Fatal(err)
	}
	if left, _ := filepath.Glob(protectedProgramPath() + ".old-*"); len(left) != 1 { // only v2
		t.Fatalf("%v", left)
	}
}

func TestSleepHelper(t *testing.T) {
	if os.Getenv("SR_SLEEP_HELPER") == "1" {
		_, _ = os.Stdin.Read(make([]byte, 1))
	}
}

// Checks the permissions as written down, not as stored: Wine does not keep them.
func TestProgramDirectoryPermissions(t *testing.T) {
	const change = windows.FILE_WRITE_DATA | windows.FILE_APPEND_DATA | windows.DELETE | windows.WRITE_DAC | windows.WRITE_OWNER | windows.GENERIC_WRITE | windows.GENERIC_ALL
	const replace = windows.DELETE | windows.WRITE_DAC | windows.WRITE_OWNER | 0x40 // FILE_DELETE_CHILD
	system, _ := windows.CreateWellKnownSid(windows.WinLocalSystemSid)
	admins, _ := windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid)
	for sddl, forbidden := range map[string]uint32{sddlShared: change, sddlUpdateDir: replace} {
		sd, err := windows.SecurityDescriptorFromString(sddl)
		if err != nil {
			t.Fatal(err)
		}
		owner, _, _ := sd.Owner()
		control, _, _ := sd.Control()
		if owner == nil || !owner.Equals(admins) || control&windows.SE_DACL_PROTECTED == 0 {
			t.Errorf("%s: owner %v, control %x", sddl, owner, control)
		}
		dacl, _, err := sd.DACL()
		if err != nil {
			t.Fatal(err)
		}
		others := 0
		for i := uint32(0); i < uint32(dacl.AceCount); i++ {
			var ace *windows.ACCESS_ALLOWED_ACE
			if err := windows.GetAce(dacl, i, &ace); err != nil {
				t.Fatal(err)
			}
			sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
			if sid.Equals(system) || sid.Equals(admins) {
				continue
			}
			others++
			if ace.Header.AceFlags&windows.INHERIT_ONLY_ACE == 0 && uint32(ace.Mask)&forbidden != 0 {
				t.Errorf("%s: %s has %x", sddl, sid, ace.Mask)
			}
		}
		if others == 0 {
			t.Errorf("%s: normal users cannot read", sddl)
		}
	}
}

func TestStagingAndHandover(t *testing.T) {
	sign := programFixture(t)
	useTempDataDir(t)
	target := protectedProgramPath()
	for _, c := range []struct {
		exe      string
		elevated bool
		beside   bool
	}{{target, true, true}, {target, false, false}, {`C:\Users\u\a.exe`, false, true}} {
		processElevated = func() bool { return c.elevated }
		p, err := upgradeStagingPath(c.exe)
		if err != nil || (p == c.exe+".new") != c.beside || (!c.beside && !strings.HasPrefix(p, agentDataDir())) {
			t.Errorf("%+v: %s %v", c, p, err)
		}
	}
	processElevated = func() bool { return true }
	if handOverToProtectedProgram() {
		t.Fatal("nothing installed, nothing to hand over to")
	}
	if err := ensureProgramDirs(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, []byte("v0.0.1"), 0o755); err != nil {
		t.Fatal(err)
	}
	if handOverToProtectedProgram() {
		t.Fatal("handed over to an older program")
	}

	sums, sig := sign("v1")
	if h, err := signedHash(sums, sig, "install.ps1"); err != nil || h != strings.Repeat("ab", 32) {
		t.Fatal(h, err)
	}
	if _, err := signedHash(append(sums, '\n'), sig, "install.ps1"); err == nil {
		t.Fatal("accepted a changed manifest")
	}
	if err := runElevatedInstaller(&stagedUpgrade{Server: "http://example.invalid", Sums: sums, Sig: sig}); err == nil {
		t.Fatal("accepted plain http")
	}
}
