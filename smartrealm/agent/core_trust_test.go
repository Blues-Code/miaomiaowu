package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func gzBytes(t *testing.T, raw []byte) []byte {
	t.Helper()
	var b bytes.Buffer
	w := gzip.NewWriter(&b)
	if _, err := w.Write(raw); err != nil {
		t.Fatal(err)
	}
	_ = w.Close()
	return b.Bytes()
}

func TestCoreDownloadRequiresSignedManifest(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	oldKey := coreReleasePubKeyHex
	coreReleasePubKeyHex = hex.EncodeToString(pub)
	defer func() { coreReleasePubKeyHex = oldKey }()

	asset := (&CoreManager{}).coreAssetName()
	raw := bytes.Repeat([]byte("engine"), 1000)
	gz := gzBytes(t, raw)
	sum := sha256.Sum256(gz)
	hash := hex.EncodeToString(sum[:])
	good := hash + "  " + asset + "\n"
	sign := func(s string) string { return base64.StdEncoding.EncodeToString(ed25519.Sign(priv, []byte(s))) }
	evilGz := gzBytes(t, []byte("evil"))
	evilSum := sha256.Sum256(evilGz)

	for name, tc := range map[string]struct {
		sums, sig string
		body      []byte
		ok        bool
	}{
		"signed":                       {good, sign(good), gz, true},
		"signature not published":      {good, "", gz, false},
		"manifest swapped by server":   {hex.EncodeToString(evilSum[:]) + "  " + asset + "\n", sign(good), evilGz, false},
		"asset swapped by server":      {good, sign(good), evilGz, false},
		"only a similarly named asset": {hash + "  old/" + asset + "\n", sign(hash + "  old/" + asset + "\n"), gz, false},
	} {
		t.Run(name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case strings.HasSuffix(r.URL.Path, "/SHA256SUMS.txt"):
					_, _ = w.Write([]byte(tc.sums))
				case strings.HasSuffix(r.URL.Path, ".sig") && tc.sig != "":
					_, _ = w.Write([]byte(tc.sig))
				case strings.HasSuffix(r.URL.Path, "/"+asset):
					_, _ = w.Write(tc.body)
				default:
					http.NotFound(w, r)
				}
			}))
			defer srv.Close()
			cli := &http.Client{Timeout: 5 * time.Second}
			var got []byte
			sm, err := fetchSignedCoreManifest(context.Background(), cli, []string{srv.URL + "/agent/core/"})
			if err == nil {
				got, err = sm.fetchAsset(context.Background(), cli, asset)
			}
			if (err == nil) != tc.ok || (tc.ok && !bytes.Equal(got, raw)) {
				t.Fatalf("err=%v len=%d, want ok=%v", err, len(got), tc.ok)
			}
		})
	}
}

// startHelper runs a copy of the test binary that only sleeps (see TestMain).
func startHelper(t *testing.T, exe string, extra ...string) *exec.Cmd {
	t.Helper()
	cmd := exec.Command(exe, extra...)
	cmd.Env = append(os.Environ(), "SR_TEST_HELPER_SLEEP=1")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill() })
	return cmd
}

func exited(cmd *exec.Cmd, wait time.Duration) bool {
	done := make(chan struct{})
	go func() { _ = cmd.Wait(); close(done) }()
	select {
	case <-done:
		return true
	case <-time.After(wait):
		return false
	}
}

func TestOnlyOwnCoreProcessesAreKilled(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cm := newCoreManager(filepath.Join(useTempDataDir(t), "config.json"), &AgentConfig{})
	bin := cm.binaryPath()
	if err := os.MkdirAll(filepath.Dir(bin), 0o700); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(self)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(bin, raw, 0o755); err != nil {
		t.Fatal(err)
	}
	defer os.Remove(bin)
	defer os.Remove(cm.pidFilePath())

	// An unrelated program that mentions our path in its arguments and owns the PID we once recorded.
	other := startHelper(t, self, "-test.v", bin)
	time.Sleep(300 * time.Millisecond)
	if err := os.WriteFile(cm.pidFilePath(), []byte(strconv.Itoa(other.Process.Pid)), 0o600); err != nil {
		t.Fatal(err)
	}
	if pid := cm.managedMihomoPID(); pid != 0 {
		t.Errorf("reused PID %d reported as our core", pid)
	}
	cm.killRecordedCore()
	cm.killOrphanCores()
	if exited(other, 700*time.Millisecond) {
		t.Fatal("killed an unrelated process")
	}

	own := startHelper(t, bin)
	time.Sleep(300 * time.Millisecond)
	if n := cm.killOrphanCores(); n != 1 || !exited(own, 3*time.Second) {
		t.Fatalf("orphaned core survived (killed=%d)", n)
	}
	cm.forgetCorePID(own.Process.Pid)
	if cm.readCorePIDFile() == 0 {
		t.Fatal("pid file of another process must be kept")
	}
	cm.forgetCorePID(other.Process.Pid)
	if cm.readCorePIDFile() != 0 {
		t.Fatal("pid file must disappear with its process")
	}
}

func TestUnbindBlocksAllLaterAccountWrites(t *testing.T) {
	defer accountWiped.Store(false)
	tmp := useTempDataDir(t)
	cfgPath := filepath.Join(tmp, "config.json")
	cfg := &AgentConfig{DeviceID: "dev", PrivateKey: "secret"}
	cm := newCoreManager(cfgPath, cfg)
	if err := saveConfig(cfgPath, cfg); err != nil {
		t.Fatal(err)
	}
	if err := cm.SaveSecurityStateNow(); err != nil {
		t.Fatal(err)
	}
	statePath, trafficPath := cm.securityStatePath(), trafficFilePath()
	cm.BlockAccountPersistence()
	cleanupAccountDataOnUnbind(cfgPath)
	_ = os.Remove(statePath)
	_ = os.Remove(trafficPath)

	_ = saveConfig(cfgPath, cfg)
	_ = cm.SaveSecurityStateNow()
	trafficMu.Lock()
	saveTrafficTotalsLocked()
	trafficMu.Unlock()
	for _, p := range []string{cfgPath, statePath, trafficPath} {
		if _, err := os.Stat(p); err == nil {
			t.Errorf("%s was recreated after unbind", p)
		}
	}
}
