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
	"fmt"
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
	oldKey, oldCN := coreReleasePubKeyHex, cnEntryOrigin
	coreReleasePubKeyHex, cnEntryOrigin = hex.EncodeToString(pub), ""
	defer func() { coreReleasePubKeyHex, cnEntryOrigin = oldKey, oldCN }()

	sum := func(b []byte) string { h := sha256.Sum256(b); return hex.EncodeToString(h[:]) }
	sign := func(s string) string { return base64.StdEncoding.EncodeToString(ed25519.Sign(priv, []byte(s))) }
	release := func(serial int, sums string) string {
		return fmt.Sprintf("cloudrealm-core-v1 serial=%d manifest=%s\n", serial, sum([]byte(sums)))
	}
	asset := (&CoreManager{}).coreAssetName()
	raw := bytes.Repeat([]byte("engine"), 1000)
	gz, evilGz := gzBytes(t, raw), gzBytes(t, []byte("evil"))
	good := sum(gz) + "  " + asset + "\n"
	evil := sum(evilGz) + "  " + asset + "\n"
	other := sum(gz) + "  old/" + asset + "\n"
	const seen = 100 // serial this installation already knows

	for name, tc := range map[string]struct {
		release, sig, sums string
		body               []byte
		ok                 bool
	}{
		"signed":                       {release(seen, good), sign(release(seen, good)), good, gz, true},
		"newer":                        {release(seen+1, good), sign(release(seen+1, good)), good, gz, true},
		"replayed older release":       {release(seen-1, good), sign(release(seen-1, good)), good, gz, false},
		"serial raised by server":      {release(seen, good), sign(release(seen-1, good)), good, gz, false},
		"signature not published":      {release(seen, good), "", good, gz, false},
		"manifest swapped by server":   {release(seen, good), sign(release(seen, good)), evil, evilGz, false},
		"asset swapped by server":      {release(seen, good), sign(release(seen, good)), good, evilGz, false},
		"signed manifest, no release":  {good, sign(good), good, gz, false},
		"only a similarly named asset": {release(seen, other), sign(release(seen, other)), other, gz, false},
	} {
		t.Run(name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/agent/core/SHA256SUMS.txt":
					_, _ = w.Write([]byte(tc.sums))
				case "/agent/core/core-release.txt":
					_, _ = w.Write([]byte(tc.release))
				case "/agent/core/core-release.txt.sig":
					if tc.sig == "" {
						http.NotFound(w, r)
						return
					}
					_, _ = w.Write([]byte(tc.sig))
				case "/agent/core/" + asset:
					_, _ = w.Write(tc.body)
				default:
					http.NotFound(w, r)
				}
			}))
			defer srv.Close()
			cm := newCoreManager(filepath.Join(useTempDataDir(t), "config.json"), &AgentConfig{Server: srv.URL})
			serialFile := filepath.Join(cm.coreDir(), coreSerialName)
			if err := os.MkdirAll(cm.coreDir(), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(serialFile, []byte(strconv.Itoa(seen)), 0o600); err != nil {
				t.Fatal(err)
			}
			got, err := cm.fetchVerifiedCoreBinary(context.Background())
			if (err == nil) != tc.ok || (tc.ok && !bytes.Equal(got, raw)) {
				t.Fatalf("err=%v len=%d, want ok=%v", err, len(got), tc.ok)
			}
			want := seen
			if name == "newer" {
				want++
			}
			if b, _ := os.ReadFile(serialFile); strings.TrimSpace(string(b)) != strconv.Itoa(want) {
				t.Fatalf("remembered serial %q, want %d", b, want)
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

// 主镜像（国内入口）断线时，发布清单和文件都要能从备用镜像拿到；文件照样按签名清单校验。
func TestCoreDownloadFallsBackToMirror(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	oldKey, oldCN := coreReleasePubKeyHex, cnEntryOrigin
	defer func() { coreReleasePubKeyHex, cnEntryOrigin = oldKey, oldCN }()
	coreReleasePubKeyHex = hex.EncodeToString(pub)

	asset := (&CoreManager{}).coreAssetName()
	raw := bytes.Repeat([]byte("engine"), 1000)
	gz := gzBytes(t, raw)
	h := sha256.Sum256(gz)
	sums := hex.EncodeToString(h[:]) + "  " + asset + "\n"
	sh := sha256.Sum256([]byte(sums))
	release := fmt.Sprintf("cloudrealm-core-v1 serial=1 manifest=%s\n", hex.EncodeToString(sh[:]))
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, []byte(release)))

	serve := func(broken func(path string) bool, body []byte) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if broken(r.URL.Path) {
				// 模拟中途被掐断：直接关掉连接，客户端拿到 EOF
				if hj, ok := w.(http.Hijacker); ok {
					if c, _, err := hj.Hijack(); err == nil {
						_ = c.Close()
						return
					}
				}
				http.Error(w, "broken", http.StatusBadGateway)
				return
			}
			switch r.URL.Path {
			case "/agent/core/SHA256SUMS.txt":
				_, _ = w.Write([]byte(sums))
			case "/agent/core/core-release.txt":
				_, _ = w.Write([]byte(release))
			case "/agent/core/core-release.txt.sig":
				_, _ = w.Write([]byte(sig))
			case "/agent/core/" + asset:
				_, _ = w.Write(body)
			default:
				http.NotFound(w, r)
			}
		}))
	}
	never := func(string) bool { return false }
	for name, tc := range map[string]struct {
		primaryBroken func(string) bool
		primaryBody   []byte
		mirrorBody    []byte
		ok            bool
	}{
		"primary manifest EOF":     {func(string) bool { return true }, gz, gz, true},
		"primary asset EOF":        {func(p string) bool { return strings.HasSuffix(p, asset) }, gz, gz, true},
		"primary asset tampered":   {never, gzBytes(t, []byte("evil")), gz, true},
		"every mirror tampered":    {never, gzBytes(t, []byte("evil")), gzBytes(t, []byte("evil")), false},
		"primary down, mirror bad": {func(string) bool { return true }, gz, gzBytes(t, []byte("evil")), false},
	} {
		t.Run(name, func(t *testing.T) {
			primary := serve(tc.primaryBroken, tc.primaryBody)
			defer primary.Close()
			mirror := serve(never, tc.mirrorBody)
			defer mirror.Close()
			cnEntryOrigin = primary.URL
			cm := newCoreManager(filepath.Join(useTempDataDir(t), "config.json"), &AgentConfig{Server: mirror.URL})
			got, err := cm.fetchVerifiedCoreBinary(context.Background())
			if (err == nil) != tc.ok || (tc.ok && !bytes.Equal(got, raw)) {
				t.Fatalf("err=%v len=%d, want ok=%v", err, len(got), tc.ok)
			}
		})
	}
}
