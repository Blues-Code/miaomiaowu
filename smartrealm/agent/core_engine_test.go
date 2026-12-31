//go:build !windows

package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// fakeEngine is a shell script that behaves like mihomo as far as the agent is concerned. A configuration
// containing "BROKEN", or the text given in refuses, is not accepted.
func fakeEngine(version, refuses string, starts bool) []byte {
	run := `echo $$ > "$2/alive"; echo x >> "$2/starts"; exec sleep 30`
	if !starts {
		run = `echo 'time="x" level=fatal msg="cannot start '` + version + `'"'; exit 1`
	}
	if refuses == "" {
		refuses = "BROKEN"
	}
	script := `#!/bin/sh
case "$1" in
-v) echo "Mihomo Meta ` + version + ` darwin arm64 with go1.26"; exit 0;;
-t) if grep -q -e BROKEN -e "` + refuses + `" "$5"; then
      echo 'time="x" level=error msg="rules[0] [MATCH,Nope] error: proxy [Nope] not found"'
      echo "configuration file $5 test failed"; exit 1; fi
    exit 0;;
esac
grep -q -e BROKEN -e "` + refuses + `" "$4" && { echo 'time="x" level=fatal msg="Parse config error: broken"'; exit 1; }
` + run + "\n"
	return append([]byte(script), []byte(strings.Repeat("#", 1<<20+1))...) // IsInstalled wants more than 1 MiB
}

type coreRig struct {
	*CoreManager
	t       *testing.T
	priv    ed25519.PrivateKey
	mu      sync.Mutex
	files   map[string][]byte
	sub     string
	fetches atomic.Int32
	serial  int
}

const rigSubscription = `proxies:
  - {name: a, type: direct}
proxy-groups:
  - {name: SmartRealm, type: select, proxies: [a]}
rules:
  - MATCH,SmartRealm
# %s padding so that the content is long enough to be taken for a real subscription ------------------------
`

// newCoreRig sets up an installed fake engine, a download server with a signed manifest and the engine's
// controller, which answers exactly while the engine process lives.
func newCoreRig(t *testing.T) *coreRig {
	t.Helper()
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	oldKey, oldCN := coreReleasePubKeyHex, cnEntryOrigin
	coreReleasePubKeyHex, cnEntryOrigin = hex.EncodeToString(pub), ""
	t.Cleanup(func() { coreReleasePubKeyHex, cnEntryOrigin = oldKey, oldCN })

	r := &coreRig{t: t, priv: priv, files: map[string][]byte{}, sub: fmt.Sprintf(rigSubscription, "v1")}
	home := useTempDataDir(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		r.mu.Lock()
		body, ok := r.files[req.URL.Path]
		sub := r.sub
		r.mu.Unlock()
		switch {
		case req.URL.Path == "/sub":
			_, _ = w.Write([]byte(sub))
		case ok:
			if strings.HasSuffix(req.URL.Path, ".gz") {
				r.fetches.Add(1)
			}
			_, _ = w.Write(body)
		default:
			http.NotFound(w, req)
		}
	}))
	t.Cleanup(srv.Close)
	ctrl := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if r.enginePID() == 0 {
			http.Error(w, "down", http.StatusServiceUnavailable)
			return
		}
		_, _ = w.Write([]byte(`{}`))
	}))
	t.Cleanup(ctrl.Close)

	r.CoreManager = newCoreManager(filepath.Join(home, "config.json"), &AgentConfig{Server: srv.URL, SubURL: srv.URL + "/sub", MeshMode: "off"})
	r.ctrlURL = ctrl.URL
	r.publish(fakeEngine("v1", "", true), "geo1")
	t.Cleanup(r.Stop)
	return r
}

// publish signs a new core release.
func (r *coreRig) publish(engine []byte, geosite string) {
	r.t.Helper()
	files := map[string][]byte{}
	sums := ""
	for name, raw := range map[string][]byte{r.coreAssetName(): engine, "GeoSite.dat.gz": []byte(geosite), "Country.mmdb.gz": []byte("mmdb")} {
		gz := gzBytes(r.t, raw)
		files["/agent/core/"+name] = gz
		sums += sha256Hex(gz) + "  " + name + "\n"
	}
	r.serial++
	release := fmt.Sprintf("cloudrealm-core-v1 serial=%d manifest=%s\n", r.serial, sha256Hex([]byte(sums)))
	files["/agent/core/SHA256SUMS.txt"] = []byte(sums)
	files["/agent/core/core-release.txt"] = []byte(release)
	files["/agent/core/core-release.txt.sig"] = []byte(base64.StdEncoding.EncodeToString(ed25519.Sign(r.priv, []byte(release))))
	r.mu.Lock()
	r.files = files
	r.mu.Unlock()
}

func (r *coreRig) setSub(s string) {
	r.mu.Lock()
	r.sub = s
	r.mu.Unlock()
}

func (r *coreRig) enginePID() int {
	raw, _ := os.ReadFile(filepath.Join(r.coreDir(), "alive"))
	pid, _ := strconv.Atoi(strings.TrimSpace(string(raw)))
	if pid <= 0 || syscall.Kill(pid, 0) != nil {
		return 0
	}
	return pid
}

func (r *coreRig) starts() int {
	raw, _ := os.ReadFile(filepath.Join(r.coreDir(), "starts"))
	return strings.Count(string(raw), "x")
}

func (r *coreRig) mustStart() {
	r.t.Helper()
	if err := r.Start(context.Background()); err != nil {
		r.t.Fatal(err)
	}
}

func (r *coreRig) installed() string {
	r.t.Helper()
	v, err := r.coreVersion(r.enginePath())
	if err != nil {
		r.t.Fatal(err)
	}
	return v
}

func (r *coreRig) noLeftovers() {
	r.t.Helper()
	for _, a := range r.coreAssets() {
		for _, p := range []string{a.newPath(), a.newRecord(), a.oldPath()} {
			if _, err := os.Stat(p); err == nil {
				r.t.Errorf("%s left behind", filepath.Base(p))
			}
		}
	}
	if left, _ := filepath.Glob(filepath.Join(r.coreDir(), "check-*")); len(left) > 0 {
		r.t.Errorf("left behind: %v", left)
	}
}

func TestConcurrentStartsRunOneEngine(t *testing.T) {
	r := newCoreRig(t)
	r.mustStart() // installs
	r.Stop()
	before := r.starts()
	var wg sync.WaitGroup
	for range 5 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := r.Start(context.Background()); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	if n := r.starts() - before; n != 1 || r.enginePID() == 0 {
		t.Fatalf("engine started %d times, alive=%v", n, r.enginePID() != 0)
	}
}

func TestStopDuringStartWins(t *testing.T) {
	r := newCoreRig(t)
	r.mustStart()
	r.Stop()
	if err := r.lockStart(context.Background()); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- r.Start(context.Background()) }()
	time.Sleep(100 * time.Millisecond) // Start now waits for the lock
	r.DisableAndStop()
	r.startMu.Unlock()
	if err := <-done; err == nil || r.IsRunning() || r.cfg.ManagedEnabled {
		t.Fatalf("err=%v running=%v managed=%v", err, r.IsRunning(), r.cfg.ManagedEnabled)
	}
}

func TestBrokenSubscriptionKeepsLastGoodOne(t *testing.T) {
	r := newCoreRig(t)
	r.mustStart()
	good, _ := os.ReadFile(r.configYAMLPath())
	goodRaw, _ := os.ReadFile(r.smartRealmRawYAMLPath())

	for name, sub := range map[string]string{
		"refused by the engine": strings.Replace(r.sub, "v1", "BROKEN", 1),
		"too large":             r.sub + strings.Repeat("#", maxSubscriptionBytes),
	} {
		r.setSub(sub)
		if err := r.SyncSubscription(context.Background(), ""); err == nil {
			t.Fatalf("%s: accepted", name)
		} else if name == "refused by the engine" && !strings.Contains(err.Error(), "proxy [Nope] not found") {
			t.Fatalf("reason missing: %v", err)
		}
		cfg, _ := os.ReadFile(r.configYAMLPath())
		raw, _ := os.ReadFile(r.smartRealmRawYAMLPath())
		if string(cfg) != string(good) || string(raw) != string(goodRaw) {
			t.Fatalf("%s: files on disk were replaced", name)
		}
	}
	if r.ProfilesSnapshot().SmartRealmError == "" {
		t.Error("reason not shown")
	}
	r.Stop()
	r.mustStart() // the old one still works
	r.noLeftovers()
}

func TestStartRepairsBrokenConfigOnDisk(t *testing.T) {
	r := newCoreRig(t)
	r.mustStart()
	r.Stop()
	broken := strings.Replace(r.sub, "v1", "BROKEN", 1)
	if err := os.WriteFile(r.smartRealmRawYAMLPath(), []byte(broken), 0o600); err != nil { // by an older version
		t.Fatal(err)
	}
	r.setSub(broken)
	t0 := time.Now()
	err := r.Start(context.Background())
	if err == nil || !strings.Contains(err.Error(), "proxy [Nope] not found") || time.Since(t0) > 8*time.Second {
		t.Fatalf("want the reason and quickly, got %v after %v", err, time.Since(t0))
	}
	r.setSub(fmt.Sprintf(rigSubscription, "v2")) // fixed on the server
	r.mustStart()
}

func TestEngineCrashAtStartIsReportedAtOnce(t *testing.T) {
	r := newCoreRig(t)
	r.publish(fakeEngine("v1", "", false), "geo1")
	t0 := time.Now()
	err := r.Start(context.Background())
	if err == nil || !strings.Contains(err.Error(), "cannot start v1") || time.Since(t0) > 8*time.Second {
		t.Fatalf("got %v after %v", err, time.Since(t0))
	}
	if r.IsRunning() {
		t.Fatal("reported as running")
	}
}

func TestCoreUpdateIsPreparedThenAppliedAtNextStart(t *testing.T) {
	r := newCoreRig(t)
	r.mustStart()
	n := r.fetches.Load()
	if err := r.PrepareCoreUpdate(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	if r.fetches.Load() != n || r.Status(false).Update.Available != "" {
		t.Fatal("downloaded although nothing is new")
	}

	r.publish(fakeEngine("v2", "", true), "geo2")
	pid := r.enginePID()
	if err := r.PrepareCoreUpdate(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	if u := r.Status(false).Update; u.Version != "v1" || u.Available != "v2" || u.Busy != "" || r.enginePID() != pid || r.installed() != "v1" {
		t.Fatalf("preparing must not touch the running engine: %+v", u)
	}
	n = r.fetches.Load()
	if err := r.PrepareCoreUpdate(context.Background(), false); err != nil || r.fetches.Load() != n {
		t.Fatalf("prepared files downloaded again: %v", err)
	}
	r.SetAutoCoreUpdate(true)
	r.Stop()
	r.mustStart()
	if u := r.Status(false).Update; u.Version != "v2" || u.Available != "" {
		t.Fatalf("%+v", u)
	}
	if geo, _ := os.ReadFile(r.geoSitePath()); string(geo) != "geo2" {
		t.Fatalf("geo data not updated: %s", geo)
	}
	r.noLeftovers()
}

func TestApplyCoreUpdateNow(t *testing.T) {
	r := newCoreRig(t)
	if _, err := r.ApplyCoreUpdate(context.Background()); err == nil {
		t.Fatal("nothing installed yet")
	}
	r.mustStart()
	if v, err := r.ApplyCoreUpdate(context.Background()); err != nil || v != "" {
		t.Fatalf("already newest: %q %v", v, err)
	}
	r.publish(fakeEngine("v2", "", true), "geo1")
	if v, err := r.ApplyCoreUpdate(context.Background()); err != nil || v != "v2" || r.installed() != "v2" || r.enginePID() == 0 {
		t.Fatalf("%q %v", v, err)
	}
	r.noLeftovers()

	r.Stop()
	r.publish(fakeEngine("v3", "", true), "geo1")
	if _, err := r.ApplyCoreUpdate(context.Background()); err == nil || r.IsRunning() {
		t.Fatalf("a stopped engine must stay stopped: %v", err)
	}
	if err := r.ScheduleCoreUpdate(true); err != nil {
		t.Fatal(err)
	}
	r.mustStart()
	if r.installed() != "v3" {
		t.Fatal("not applied at the next start")
	}
}

func TestCoreIsNeverSwitchedWithoutConsentOrWhileInUse(t *testing.T) {
	r := newCoreRig(t)
	r.mustStart()
	if err := r.ScheduleCoreUpdate(true); err == nil {
		t.Fatal("nothing to agree to yet")
	}
	r.publish(fakeEngine("v2", "", true), "geo2")
	if err := r.PrepareCoreUpdate(context.Background(), true); err != nil {
		t.Fatal(err)
	}
	restart := func(want, why string) {
		t.Helper()
		r.Stop()
		r.mustStart()
		if got := r.installed(); got != want {
			t.Fatalf("%s: running %s, want %s", why, got, want)
		}
	}
	if u := r.Status(false).Update; u.Auto || u.Scheduled || u.Available != "v2" {
		t.Fatalf("must be off by default: %+v", u)
	}
	restart("v1", "no consent")
	if err := r.ScheduleCoreUpdate(true); err != nil || !r.Status(false).Update.Scheduled {
		t.Fatal("consent not recorded", err)
	}
	if err := r.ScheduleCoreUpdate(false); err != nil || r.Status(false).Update.Scheduled {
		t.Fatal("consent not withdrawn", err)
	}
	restart("v1", "consent withdrawn")
	if err := r.ScheduleCoreUpdate(true); err != nil {
		t.Fatal(err)
	}
	r.publish(fakeEngine("v3", "", true), "geo2")
	if err := r.PrepareCoreUpdate(context.Background(), true); err != nil {
		t.Fatal(err)
	}
	restart("v1", "consent was for v2")

	r.SetAutoCoreUpdate(true)
	if err := r.restartEngine(context.Background(), r.stopCount(), false, false); err != nil || r.installed() != "v1" { // as for a TUN toggle
		t.Fatalf("switched while in use: %v", err)
	}
	pid := r.enginePID()
	_ = syscall.Kill(pid, syscall.SIGKILL)
	for end := time.Now().Add(10 * time.Second); r.enginePID() == 0 || r.enginePID() == pid; time.Sleep(50 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("no recovery after a crash")
		}
	}
	if r.installed() != "v1" {
		t.Fatal("switched during crash recovery")
	}
	restart("v3", "automatic updates on")
}

func TestCoreUpdateIsAnnouncedOnce(t *testing.T) {
	r := newCoreRig(t)
	r.mustStart()
	var said []string
	notify := func(title, body string) { said = append(said, title+body) }
	r.announceCoreUpdate(notify)
	r.publish(fakeEngine("v1", "", true), "geo2")
	if err := r.PrepareCoreUpdate(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	r.announceCoreUpdate(notify)
	if u := r.Status(false).Update; len(said) != 0 || !u.DataOnly || u.Available != "" {
		t.Fatalf("new data files are not worth an interruption: %v %+v", said, u)
	}
	r.publish(fakeEngine("v2", "", true), "geo2")
	if err := r.PrepareCoreUpdate(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	r.announceCoreUpdate(notify)
	r.announceCoreUpdate(notify)
	if len(said) != 1 || !strings.Contains(said[0], "v2") || !strings.Contains(said[0], "不会自动更换") {
		t.Fatalf("%v", said)
	}
	r.publish(fakeEngine("v3", "", true), "geo2")
	if err := r.PrepareCoreUpdate(context.Background(), true); err != nil { // by the user, who sees the result
		t.Fatal(err)
	}
	if r.announceCoreUpdate(notify); len(said) != 1 {
		t.Fatalf("%v", said)
	}
}

func TestBackgroundDownloadIsSlow(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(make([]byte, 60<<10)) }))
	defer srv.Close()
	client := &http.Client{Transport: slowTransport{http.DefaultTransport, 200 << 10}}
	t0 := time.Now()
	raw, err := fetchCoreFile(context.Background(), client, srv.URL, 1<<20)
	if d := time.Since(t0); err != nil || len(raw) != 60<<10 || d < 250*time.Millisecond || d > 3*time.Second {
		t.Fatalf("len=%d err=%v after %v", len(raw), err, d)
	}
}

func TestCoreUpdateThatDoesNotStartIsUndone(t *testing.T) {
	r := newCoreRig(t)
	r.mustStart()
	r.publish(fakeEngine("v2", "", false), "geo2")
	if _, err := r.ApplyCoreUpdate(context.Background()); err == nil || !strings.Contains(err.Error(), "cannot start v2") {
		t.Fatalf("err=%v", err)
	}
	if geo, _ := os.ReadFile(r.geoSitePath()); r.installed() != "v1" || string(geo) != "geo1" || r.enginePID() == 0 || !r.IsRunning() {
		t.Fatal("previous engine not running again")
	}
	r.noLeftovers()
	n := r.fetches.Load()
	if err := r.PrepareCoreUpdate(context.Background(), false); err != nil || r.fetches.Load() != n || r.Status(false).Update.Available != "" {
		t.Fatalf("the same broken release is tried again: %v", err)
	}
	r.publish(fakeEngine("v3", "", true), "geo2")
	if v, err := r.ApplyCoreUpdate(context.Background()); err != nil || v != "v3" {
		t.Fatalf("a fixed release must work: %q %v", v, err)
	}
}

func TestCoreUpdateRefusingCurrentConfigIsNotPrepared(t *testing.T) {
	r := newCoreRig(t)
	r.mustStart()
	r.publish(fakeEngine("v2", "MATCH", true), "geo1")
	pid := r.enginePID()
	if _, err := r.ApplyCoreUpdate(context.Background()); err == nil || !strings.Contains(err.Error(), "不兼容") {
		t.Fatalf("err=%v", err)
	}
	if r.enginePID() != pid || r.Status(false).Update.Error == "" {
		t.Fatal("the running engine must not be interrupted")
	}
	r.noLeftovers()
}

func TestCoreUpdateNeedsSignature(t *testing.T) {
	r := newCoreRig(t)
	r.mustStart()
	r.publish(fakeEngine("v2", "", true), "geo1")
	_, r.priv, _ = ed25519.GenerateKey(rand.Reader)
	r.publish(fakeEngine("evil", "", true), "geo1")
	if _, err := r.ApplyCoreUpdate(context.Background()); err == nil || r.installed() != "v1" {
		t.Fatalf("err=%v installed=%s", err, r.installed())
	}
	r.noLeftovers()
}

func TestInterruptedCoreSwitchIsRolledBack(t *testing.T) {
	r := newCoreRig(t)
	r.mustStart()
	r.publish(fakeEngine("v2", "", true), "geo1")
	if err := r.PrepareCoreUpdate(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	r.Stop()
	if len(r.swapStagedCore()) != 1 || r.installed() != "v2" { // and here the computer loses power
		t.Fatal("not switched")
	}
	r.mustStart()
	if r.installed() != "v1" {
		t.Fatal("an unconfirmed engine is still in use")
	}
	if v, err := r.ApplyCoreUpdate(context.Background()); err != nil || v != "v2" {
		t.Fatalf("%q %v", v, err)
	}
	r.noLeftovers()
}

func TestEngineInstalledByOlderVersionGetsRecord(t *testing.T) {
	r := newCoreRig(t)
	r.mustStart()
	for _, a := range r.coreAssets() {
		_ = os.Remove(a.installRecord())
	}
	if err := r.PrepareCoreUpdate(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	r.noLeftovers()
	n := r.fetches.Load()
	if err := r.PrepareCoreUpdate(context.Background(), false); err != nil || r.fetches.Load() != n {
		t.Fatalf("compared by download more than once: %v", err)
	}
}

func TestProfileSwitchFailureRestoresConfig(t *testing.T) {
	r := newCoreRig(t)
	r.mustStart()
	good, _ := os.ReadFile(r.configYAMLPath())
	third := "proxies:\n  - {name: b, type: direct}\nproxy-groups:\n  - {name: G, type: select, proxies: [b]}\nrules:\n  - MATCH,G\n"
	if _, err := r.ImportCustomProfile(context.Background(), "bad", "", strings.Replace(third, "MATCH,G", "MATCH,BROKEN", 1), false); err == nil {
		t.Fatal("profile the engine refuses was imported")
	}
	p, err := r.ImportCustomProfile(context.Background(), "x", "", third, false)
	if err != nil {
		t.Fatal(err)
	}
	r.Stop()
	if err := r.lockStart(context.Background()); err != nil { // makes the start fail after the file was written
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	err = r.SwitchProfile(ctx, p.ID)
	r.startMu.Unlock()
	cfg, _ := os.ReadFile(r.configYAMLPath())
	if err == nil || r.IsCustomProfileActive() || string(cfg) != string(good) {
		t.Fatalf("err=%v custom=%v restored=%v", err, r.IsCustomProfileActive(), string(cfg) == string(good))
	}
}

func TestCoreLogStaysSmall(t *testing.T) {
	r := newCoreRig(t)
	if err := os.MkdirAll(r.coreDir(), 0o700); err != nil {
		t.Fatal(err)
	}
	f, err := r.openCoreLog()
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	line := strings.Repeat("x", 1023) + "\n"
	for range coreLogMaxBytes/1024 + 10 {
		_, _ = f.WriteString(line)
	}
	r.trimCoreLog()
	_, _ = f.WriteString("last line\n") // the engine keeps writing to the same handle
	raw, _ := os.ReadFile(r.logFilePath())
	if len(raw) > coreLogKeepBytes+4096 || !strings.HasPrefix(string(raw), coreLogMarker) || !strings.HasSuffix(string(raw), "x\nlast line\n") {
		t.Fatalf("len=%d head=%q tail=%q", len(raw), raw[:40], raw[len(raw)-20:])
	}
	if g, err := r.openCoreLog(); err != nil {
		t.Fatal(err)
	} else {
		g.Close()
	}
	if prev, _ := os.ReadFile(r.prevLogFilePath()); len(prev) != len(raw) {
		t.Fatal("log of the previous run not kept")
	}
}

func TestSubRevisionRetry(t *testing.T) {
	var s subRevisionSync
	now := time.Unix(1000, 0)
	if s.begin("a", "a", now) || !s.begin("a", "b", now) || s.begin("a", "b", now) {
		t.Fatal("one attempt at a time, only for a changed revision")
	}
	if !s.finish("b", context.DeadlineExceeded, now) || s.begin("a", "b", now.Add(time.Minute)) {
		t.Fatal("first failure is reported, then wait")
	}
	later := now.Add(subRevisionRetry)
	if !s.begin("a", "b", later) || s.finish("b", context.DeadlineExceeded, later) {
		t.Fatal("tried again without a second notification")
	}
	if !s.begin("a", "c", later) || s.finish("c", nil, later) {
		t.Fatal("a newer revision does not have to wait")
	}
}

func TestGeoCheckStagesWithoutApplying(t *testing.T) {
	r := newCoreRig(t)
	r.mustStart()
	r.publish(fakeEngine("v1", "", true), "geo2")
	if err := r.PrepareCoreUpdate(context.Background(), true); err != nil {
		t.Fatal(err)
	}
	u := r.Status(false).Update
	if !u.Data.Ready || !u.DataOnly || u.Available != "" || u.Data.GeoIPVersion == "" || u.CheckedAt == 0 {
		t.Fatalf("应只提示分流数据更新：%+v", u)
	}
	if got, err := os.ReadFile(r.geoSitePath()); err != nil || string(got) != "geo1" {
		t.Fatalf("检查时替换了正在使用的数据：%q %v", got, err)
	}
}

func TestLocalSignedCoreAndGeoUpdate(t *testing.T) {
	r := newCoreRig(t)
	ctx := t.Context()
	if err := r.EnsureBinary(ctx); err != nil {
		t.Fatal(err)
	}
	useOrigins(t, "", r.cfg.Server, "")
	r.cfg.Server, r.cfg.SubURL, r.cfg.LocalOnly = "", "", true
	r.cfg.detachOfficial()
	profile, err := r.ImportCustomProfile(ctx, "本地测试", "", fmt.Sprintf(rigSubscription, "local"), true)
	if err != nil {
		t.Fatal(err)
	}
	r.publish(fakeEngine("v2", "", true), "geo2")
	hits := r.fetches.Load()
	if err := r.PrepareCoreUpdate(ctx, false); err != nil || r.fetches.Load() != hits || r.Status(false).Update.CheckedAt != 0 {
		t.Fatal("关闭后台检查时不应下载或标记已检查")
	}
	if err := r.PrepareCoreUpdate(ctx, true); err != nil {
		t.Fatal(err)
	}
	if u := r.Status(false).Update; u.Available != "v2" || !u.Data.Ready || u.CheckedAt == 0 || r.installed() != "v1" {
		t.Fatalf("应备好新版内核和数据，不自动更换：%+v", u)
	}
	if _, err := r.ApplyDataUpdate(ctx); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(r.geoSitePath()); err != nil || string(got) != "geo2" || r.installed() != "v1" {
		t.Fatal("单独应用分流数据不应更换内核")
	}
	r.cfg.LocalAutoCheck = true
	r.publish(fakeEngine("v2", "", true), "geo3")
	if err := r.PrepareCoreUpdate(ctx, false); err != nil || !r.Status(false).Update.Data.Ready {
		t.Fatalf("主动开启后应能在后台准备分流数据：%v", err)
	}
	if u := r.Status(false).Update; u.Auto || u.Scheduled {
		t.Fatal("允许后台检查不等于允许自动更换内核")
	}
	if err := r.ScheduleCoreUpdate(true); err != nil {
		t.Fatal(err)
	}
	// 导入并激活订阅时已经启动了 v1，预约更换不能中断这次运行。
	if !r.IsRunning() || r.installed() != "v1" {
		t.Fatal("预约后应继续使用原内核")
	}
	r.Stop()
	r.mustStart()
	if r.installed() != "v2" || r.cfg.ActiveProfileID != profile.ID || !r.cfg.LocalOnly {
		t.Fatal("按安排启动时应换上新内核，保留本地身份和所选订阅")
	}
}

func TestBundledGeoDataCannotConfirmOnlineFreshness(t *testing.T) {
	r := newCoreRig(t)
	dir := t.TempDir()
	for path, body := range r.files {
		dest := filepath.Join(dir, path)
		if err := os.MkdirAll(filepath.Dir(dest), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(dest, body, 0600); err != nil {
			t.Fatal(err)
		}
	}
	r.cfg.Server = bundledCorePrefix + dir
	if err := r.EnsureBinary(context.Background()); err != nil {
		t.Fatalf("离线安装失败：%v", err)
	}
	if err := r.PrepareCoreUpdate(context.Background(), true); err == nil || r.Status(false).Update.CheckedAt != 0 {
		t.Fatal("仅有安装包不能确认发布源是否有新数据")
	}
}
