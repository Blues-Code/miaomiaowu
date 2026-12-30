package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestReleaseDowngradeGate(t *testing.T) {
	active := func(v string, err error) func() (string, error) { return func() (string, error) { return v, err } }
	for name, tc := range map[string]struct {
		cand   string
		allow  bool
		active func() (string, error)
		ok     bool
	}{
		"newer":                        {"v2.7.0", false, nil, true},
		"same":                         {"v2.6.5", false, nil, true},
		"replayed old release":         {"v2.6.1", false, active("v2.6.5", nil), false},
		"old while server unreachable": {"v2.6.1", false, active("", errors.New("offline")), false},
		"admin rollback":               {"v2.6.1", false, active("v2.6.1", nil), true},
		"rollback to another version":  {"v2.5.0", false, active("v2.6.1", nil), false},
		"explicit override":            {"v2.6.1", true, nil, true},
		"unknown version":              {"garbage", true, nil, false},
	} {
		if err := checkReleaseDowngrade("v2.6.5", tc.cand, tc.allow, tc.active); (err == nil) != tc.ok {
			t.Errorf("%s: err=%v, want ok=%v", name, err, tc.ok)
		}
	}
}

// signedReleaseServer serves /agent/* signed with a throwaway key.
func signedReleaseServer(t *testing.T, bin string, body []byte, tamper bool) (url, pubHex, pubPEM string) {
	t.Helper()
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	sum := sha256.Sum256(body)
	sums := "0000  decoy-" + bin + "\n" + hex.EncodeToString(sum[:]) + "  " + bin + "\n"
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, []byte(sums)))
	if tamper {
		sums = strings.Replace(sums, "decoy", "DECOY", 1)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/agent/SHA256SUMS.txt":
			fmt.Fprint(w, sums)
		case "/agent/SHA256SUMS.txt.sig":
			fmt.Fprint(w, sig)
		case "/agent/" + bin:
			_, _ = w.Write(body)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	der := append([]byte{0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00}, pub...)
	return srv.URL, hex.EncodeToString(pub), base64.StdEncoding.EncodeToString(der)
}

func fakeAgent(ver string, rollbackOK bool, marker string) []byte {
	code := 1
	if rollbackOK {
		code = 0
	}
	return []byte(fmt.Sprintf("#!/bin/sh\nprintf '%%s\\n' \"$*\" >> '%s'\ncase \"$1\" in\n version) echo 'smartrealm-agent v%s (test/test)';;\n release-allowed) exit %d;;\n verify-release) exit 1;;\nesac\n", marker, ver, code))
}

func TestShellInstallersVerifyBeforeRunningAndRefuseDowngrade(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell only")
	}
	for _, script := range []string{"upgrade.sh", "install.sh"} {
		for name, tc := range map[string]struct {
			installed, offered string
			tamper, rollback   bool
			env                string
			ok                 bool
		}{
			"upgrade":        {"2.6.5", "2.7.0", false, false, "", true},
			"downgrade":      {"2.6.10", "2.6.9", false, false, "", false},
			"admin rollback": {"2.6.10", "2.6.9", false, true, "", true},
			"override":       {"2.6.10", "2.6.9", false, false, "SR_ALLOW_DOWNGRADE=1", true},
			"bad signature":  {"2.6.5", "2.7.0", true, false, "", false},
		} {
			t.Run(script+"/"+name, func(t *testing.T) {
				home := t.TempDir()
				stub := filepath.Join(home, "stub")
				target := filepath.Join(home, ".local", "bin", "smartrealm-agent")
				ranNew := filepath.Join(home, "ran-new")
				for _, d := range []string{stub, filepath.Dir(target)} {
					if err := os.MkdirAll(d, 0o755); err != nil {
						t.Fatal(err)
					}
				}
				// Never touch the developer's real service managers.
				for _, c := range []string{"systemctl", "launchctl", "nohup"} {
					_ = os.WriteFile(filepath.Join(stub, c), []byte("#!/bin/sh\nexit 1\n"), 0o755)
				}
				if err := os.WriteFile(target, fakeAgent(tc.installed, tc.rollback, filepath.Join(home, "ran-old")), 0o755); err != nil {
					t.Fatal(err)
				}
				bin := fmt.Sprintf("smartrealm-agent-%s-%s", runtime.GOOS, runtime.GOARCH)
				url, pubHex, pubPEM := signedReleaseServer(t, bin, fakeAgent(tc.offered, false, ranNew), tc.tamper)
				src, err := os.ReadFile(script)
				if err != nil {
					t.Fatal(err)
				}
				txt := strings.ReplaceAll(string(src), releaseVerifyPubKeyHex, pubHex)
				txt = strings.ReplaceAll(txt, "MCowBQYDK2VwAyEAiilhajmpY4aoM56uN/saQIxtFf6Hzq1aJCZTDzYWvh0=", pubPEM)
				if txt == string(src) {
					t.Fatal("pinned key not found in script")
				}
				p := filepath.Join(home, script)
				if err := os.WriteFile(p, []byte(txt), 0o755); err != nil {
					t.Fatal(err)
				}
				cmd := exec.Command("bash", p, "--server", url, "--token", "SR-test", "--no-run")
				cmd.Env = append([]string{"HOME=" + home, "PATH=" + stub + ":/usr/bin:/bin:/usr/sbin:/sbin"}, strings.Fields(tc.env)...)
				out, err := cmd.CombinedOutput()
				if (err == nil) != tc.ok {
					t.Fatalf("err=%v want ok=%v\n%s", err, tc.ok, out)
				}
				now, _ := os.ReadFile(target)
				if strings.Contains(string(now), "v"+tc.offered+" ") != tc.ok {
					t.Fatalf("installed binary wrong\n%s", out)
				}
				if _, err := os.Stat(ranNew); tc.tamper && err == nil {
					t.Fatal("unverified binary was executed")
				}
			})
		}
	}
}

func psVerifierBlock(t *testing.T, file string) string {
	t.Helper()
	raw, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	_, rest, ok1 := strings.Cut(string(raw), "# --- BEGIN SmartRealm release verifier")
	block, tail, ok2 := strings.Cut(rest, "# --- END SmartRealm release verifier ---")
	if !ok1 || !ok2 {
		t.Fatalf("%s: verifier block missing", file)
	}
	verify, install := strings.Index(tail, "Assert-SrRelease $SumsPath"), strings.Index(tail, "Assert-SrNoDowngrade $Tmp")
	if move := strings.Index(tail, `"install-program"`); verify < 0 || install < verify || move < install {
		t.Fatalf("%s must verify, then check for a downgrade, then install", file)
	}
	return block
}

func findPowerShell(t *testing.T) string {
	t.Helper()
	pwsh := os.Getenv("SR_TEST_PWSH")
	if pwsh == "" {
		for _, c := range []string{"powershell", "pwsh"} {
			if p, err := exec.LookPath(c); err == nil {
				pwsh = p
				break
			}
		}
	}
	if pwsh == "" {
		t.Skip("no PowerShell available")
	}
	return pwsh
}

func TestPowerShellVerifier(t *testing.T) {
	block := psVerifierBlock(t, "install.ps1")
	if !strings.Contains(block, releaseVerifyPubKeyHex) {
		t.Fatal("install.ps1 must contain the pinned release key")
	}
	pwsh := findPowerShell(t)
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	dir := t.TempDir()
	art := []byte("artifact")
	sum := sha256.Sum256(art)
	const name = "smartrealm-agent-windows-amd64.exe"
	good := hex.EncodeToString(sum[:]) + "  " + name + "\n"
	sig := ed25519.Sign(priv, []byte(good))
	flip := func(i int) []byte { c := append([]byte(nil), sig...); c[i] ^= 1; return c }
	other := strings.Repeat("0", 64) + "  " + name + "\n" // correctly signed, wrong hash
	renamed := hex.EncodeToString(sum[:]) + "  x" + name + "\n"
	var script strings.Builder
	script.WriteString("$ErrorActionPreference='Stop'\n#" + strings.Replace(block, releaseVerifyPubKeyHex, hex.EncodeToString(pub), 1) + "\n")
	cases := []struct {
		name, sums string
		sig        []byte
		ok         bool
	}{
		{"valid", good, sig, true},
		{"flipped R", good, flip(3), false},
		{"flipped S", good, flip(40), false},
		{"edited manifest", strings.ToUpper(good), sig, false},
		{"wrong hash", other, ed25519.Sign(priv, []byte(other)), false},
		{"other file name", renamed, ed25519.Sign(priv, []byte(renamed)), false},
		{"short signature", good, sig[:63], false},
	}
	artPath := filepath.Join(dir, "a.exe")
	_ = os.WriteFile(artPath, art, 0o600)
	for i, c := range cases {
		sp, gp := filepath.Join(dir, fmt.Sprintf("s%d", i)), filepath.Join(dir, fmt.Sprintf("g%d", i))
		_ = os.WriteFile(sp, []byte(c.sums), 0o600)
		_ = os.WriteFile(gp, []byte(base64.StdEncoding.EncodeToString(c.sig)+"\n"), 0o600)
		fmt.Fprintf(&script, "try { Assert-SrRelease '%s' '%s' '%s' '%s'; 'CASE%d=ok' } catch { \"CASE%d=no $_\" }\n", sp, gp, artPath, name, i, i)
	}
	p := filepath.Join(dir, "t.ps1")
	_ = os.WriteFile(p, []byte(script.String()), 0o600)
	out, err := exec.Command(pwsh, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", p).CombinedOutput()
	if err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	for i, c := range cases {
		if got := strings.Contains(string(out), fmt.Sprintf("CASE%d=ok", i)); got != c.ok || !strings.Contains(string(out), fmt.Sprintf("CASE%d=", i)) {
			t.Errorf("%s: accepted=%v want %v\n%s", c.name, got, c.ok, out)
		}
	}
}

// Runs the administrator part of install.ps1 with shell scripts as programs.
func TestPowerShellProgramStep(t *testing.T) {
	pwsh := findPowerShell(t)
	if runtime.GOOS == "windows" {
		t.Skip("uses shell scripts as programs")
	}
	const bin = "smartrealm-agent-windows-amd64.exe"
	for name, tc := range map[string]struct {
		installed, offered string
		tamper, ok         bool
	}{
		"first install": {"", "2.7.0", false, true},
		"upgrade":       {"2.6.5", "2.7.0", false, true},
		"downgrade":     {"2.6.10", "2.6.9", false, false},
		"bad signature": {"2.6.5", "2.7.0", true, false},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			target, ran := filepath.Join(dir, "SmartRealm.exe"), filepath.Join(dir, "ran")
			if tc.installed != "" {
				_ = os.WriteFile(target, fakeAgent(tc.installed, false, filepath.Join(dir, "old")), 0o755)
			}
			url, pubHex, _ := signedReleaseServer(t, bin, fakeAgent(tc.offered, false, ran), tc.tamper)
			src, err := os.ReadFile("install.ps1")
			if err != nil {
				t.Fatal(err)
			}
			txt := string(src)
			for old, repl := range map[string]string{
				releaseVerifyPubKeyHex:                            pubHex,
				`$Target  = Join-Path $Root "app\SmartRealm.exe"`: fmt.Sprintf("$Root = '%s'; $Target = '%s'", dir, target),
				"Assert-SrNoDowngrade $Tmp (Get-SrInstalled)":     "chmod 755 $Tmp; Assert-SrNoDowngrade $Tmp (Get-SrInstalled)",
				`[Environment]::GetFolderPath("ProgramFiles")`:    "'/'",
				" -WindowStyle Hidden":                            "",
				"Start-Sleep -Seconds 8":                          "",
			} {
				if !strings.Contains(txt, old) {
					t.Fatalf("install.ps1 no longer contains %q", old)
				}
				txt = strings.ReplaceAll(txt, old, repl)
			}
			p := filepath.Join(dir, "install.ps1")
			_ = os.WriteFile(p, []byte(txt), 0o600)
			cmd := exec.Command(pwsh, "-NoProfile", "-File", p)
			cmd.Env = append(os.Environ(), "SR_STEP=program", "SR_SERVER="+url, `SR_DIR=D:\My Apps\`)
			out, err := cmd.CombinedOutput()
			if (err == nil) != tc.ok {
				t.Fatalf("err=%v want ok=%v\n%s", err, tc.ok, out)
			}
			calls, _ := os.ReadFile(ran)
			if strings.Contains(string(calls), "install-program") != tc.ok || strings.Contains(string(calls), `--dir D:\My Apps\\.`) != tc.ok || (tc.tamper && len(calls) > 0) {
				t.Fatalf("new program was called with %q\n%s", calls, out)
			}
			if left, _ := filepath.Glob(filepath.Join(dir, ".install-*")); len(left) > 0 {
				t.Fatalf("left behind: %v", left)
			}
		})
	}
}
