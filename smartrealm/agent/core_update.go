package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// Engine updates. The signed core manifest (see core_trust.go) decides what the current engine is, so users can
// only ever update to files the operator has published and signed.
//
// A new file is downloaded and tried out next to the one in use and only takes its place when the engine is
// (re)started, see launchEngine. For an engine "mihomo" the files are:
//
//	mihomo.new             prepared file, valid only together with
//	mihomo.new.json        its record
//	mihomo.old             previous file while a start with the new one has not succeeded yet
//	mihomo.installed.json  record of the file in use
//	mihomo.rejected.json   record of an update that did not work on this computer

const (
	coreUpdateInterval   = 24 * time.Hour
	coreUpdateRetry      = time.Hour
	coreUpdateFirstDelay = 3 * time.Minute
)

var errCoreUpdateBusy = errors.New("正在处理内核更新，请稍候")

type coreRecord struct {
	Gz      string `json:"gz"`  // SHA-256 of the published .gz, as in the manifest
	Raw     string `json:"raw"` // SHA-256 of the unpacked file
	Version string `json:"version,omitempty"`
	Reason  string `json:"reason,omitempty"` // only for rejected files
}

// coreUpdateStatus is what the settings page shows.
type coreUpdateStatus struct {
	Version   string `json:"version,omitempty"`   // engine in use
	Available string `json:"available,omitempty"` // prepared engine
	Busy      string `json:"busy,omitempty"`      // "checking" | "applying"
	CheckedAt int64  `json:"checkedAt,omitempty"`
	Blocked   string `json:"blocked,omitempty"`
	Error     string `json:"error,omitempty"`
}

type coreAsset struct {
	name string // in the manifest
	path string
	perm os.FileMode
}

func (m *CoreManager) coreAssets() []coreAsset {
	return []coreAsset{
		{m.coreAssetName(), m.enginePath(), 0o755},
		{"GeoSite.dat.gz", m.geoSitePath(), 0o644},
		{"Country.mmdb.gz", m.countryMMDBPath(), 0o644},
	}
}

// sibling inserts a suffix before the extension: Windows only runs files ending in .exe.
func (a coreAsset) sibling(suffix string) string {
	ext := filepath.Ext(a.path)
	return strings.TrimSuffix(a.path, ext) + suffix + ext
}

func (a coreAsset) newPath() string       { return a.sibling(".new") }
func (a coreAsset) oldPath() string       { return a.sibling(".old") }
func (a coreAsset) newRecord() string     { return a.path + ".new.json" }
func (a coreAsset) installRecord() string { return a.path + ".installed.json" }
func (a coreAsset) rejectRecord() string  { return a.path + ".rejected.json" }

func (a coreAsset) dropPrepared() {
	_ = os.Remove(a.newRecord())
	_ = os.Remove(a.newPath())
}

// prepared returns the record of a complete prepared file.
func (a coreAsset) prepared() (coreRecord, bool) {
	r, ok := readCoreRecord(a.newRecord())
	return r, ok && fileSHA256(a.newPath()) == r.Raw
}

func readCoreRecord(path string) (r coreRecord, ok bool) {
	raw, err := os.ReadFile(path)
	return r, err == nil && json.Unmarshal(raw, &r) == nil && r.Gz != "" && r.Raw != ""
}

func writeCoreRecord(path string, r coreRecord) error {
	raw, err := json.Marshal(r)
	if err != nil {
		return err
	}
	return writeCoreFileAtomic(path, raw, 0o600)
}

func sha256Hex(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

func fileSHA256(path string) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return ""
	}
	return hex.EncodeToString(h.Sum(nil))
}

func (m *CoreManager) setCoreUpdateError(msg string) {
	m.mu.Lock()
	m.coreUpd.Error = msg
	m.mu.Unlock()
}

func (m *CoreManager) setCoreUpdateBusy(busy string) {
	m.mu.Lock()
	m.coreUpd.Busy = busy
	m.mu.Unlock()
}

var coreVersionPattern = regexp.MustCompile(`(?m)^Mihomo(?: Meta)? (\S+)`)

// coreVersion asks an engine file for its version; an error means it does not run on this computer.
func (m *CoreManager) coreVersion(engine string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	out, err := m.engineTool(ctx, engine, "-v").Output()
	if err != nil {
		return "", err
	}
	v := coreVersionPattern.FindSubmatch(out)
	if v == nil {
		return "", errors.New("无法识别版本")
	}
	return string(v[1]), nil
}

// refreshCoreVersion updates the installed and the prepared version for the settings page.
func (m *CoreManager) refreshCoreVersion() {
	engine := m.coreAssets()[0]
	version, available := "", ""
	if _, err := os.Stat(engine.path); err == nil {
		if version, err = m.coreVersion(engine.path); err != nil {
			log.Printf("core: engine version unknown: %v", err)
		}
	}
	if r, ok := engine.prepared(); ok {
		available = r.Version
	}
	m.mu.Lock()
	m.coreUpd.Version, m.coreUpd.Available = version, available
	m.mu.Unlock()
}

// PrepareCoreUpdate compares the installed files with the signed manifest and downloads what is newer. Nothing in
// use is touched. manual also gives updates another chance that did not work before.
func (m *CoreManager) PrepareCoreUpdate(ctx context.Context, manual bool) error {
	if !m.updMu.TryLock() {
		return errCoreUpdateBusy
	}
	defer m.updMu.Unlock()
	return m.prepareCoreUpdateLocked(ctx, manual)
}

func (m *CoreManager) prepareCoreUpdateLocked(ctx context.Context, manual bool) (err error) {
	assets := m.coreAssets()
	for _, a := range assets {
		if _, serr := os.Stat(a.path); serr != nil {
			return errors.New("内置内核还没有安装，首次启动时会自动下载最新版")
		}
	}
	m.setCoreUpdateBusy("checking")
	defer func() {
		m.refreshCoreVersion()
		m.mu.Lock()
		m.coreUpd.Busy = ""
		if err == nil {
			m.coreUpd.CheckedAt = time.Now().Unix()
		} else if manual {
			m.coreUpd.Error = err.Error()
		}
		m.mu.Unlock()
	}()
	if manual {
		m.setCoreUpdateError("")
		for _, a := range assets {
			_ = os.Remove(a.rejectRecord())
		}
	}
	client := directCoreHTTPClient(5 * time.Minute)
	sm, err := m.fetchCoreManifest(ctx, client)
	if err != nil {
		return err
	}
	for _, a := range assets {
		if err := m.prepareAsset(ctx, client, sm, a); err != nil {
			return err
		}
	}
	return nil
}

func (m *CoreManager) prepareAsset(ctx context.Context, client *http.Client, sm *signedCoreManifest, a coreAsset) error {
	want, err := sm.assetSum(a.name)
	if err != nil {
		return err
	}
	if r, ok := a.prepared(); ok && r.Gz == want {
		return nil
	}
	// startMu: a start in progress may be about to use what is removed here.
	if err := m.lockStart(ctx); err != nil {
		return err
	}
	a.dropPrepared()
	m.startMu.Unlock()

	installedRaw := fileSHA256(a.path)
	if r, ok := readCoreRecord(a.installRecord()); ok && r.Gz == want && r.Raw == installedRaw {
		return nil
	}
	if r, ok := readCoreRecord(a.rejectRecord()); ok && r.Gz == want {
		return nil
	}
	raw, err := sm.fetchAsset(ctx, client, a.name)
	if err != nil {
		return err
	}
	rec := coreRecord{Gz: want, Raw: sha256Hex(raw)}
	if rec.Raw == installedRaw { // installed before there were records
		return writeCoreRecord(a.installRecord(), rec)
	}
	if err := writeCoreFileAtomic(a.newPath(), raw, a.perm); err != nil {
		return fmt.Errorf("保存新内核失败: %w", err)
	}
	if a.path == m.enginePath() {
		if err := m.tryPreparedEngine(a, &rec); err != nil {
			_ = os.Remove(a.newPath())
			rec.Reason = err.Error()
			_ = writeCoreRecord(a.rejectRecord(), rec)
			m.setCoreUpdateError(rec.Reason)
			return err
		}
	}
	if err := writeCoreRecord(a.newRecord(), rec); err != nil {
		_ = os.Remove(a.newPath())
		return err
	}
	log.Printf("core: prepared %s %s for the next engine start", a.name, rec.Version)
	return nil
}

// tryPreparedEngine makes sure the new engine runs here and accepts the configuration in use.
func (m *CoreManager) tryPreparedEngine(a coreAsset, rec *coreRecord) (err error) {
	if rec.Version, err = m.coreVersion(a.newPath()); err != nil {
		return fmt.Errorf("新内核无法在这台电脑上运行: %w", err)
	}
	if cfg, rerr := os.ReadFile(m.configYAMLPath()); rerr == nil && m.validateConfig(string(cfg)) == nil {
		if err := m.validateConfigWith(a.newPath(), string(cfg)); err != nil {
			return fmt.Errorf("新内核 %s 与当前订阅不兼容，暂不更换: %w", rec.Version, err)
		}
	}
	return nil
}

type coreSwap struct {
	coreAsset
	rec coreRecord
}

// swapStagedCore puts prepared files in place while no engine is running. The caller has to commit or revert the
// result. Caller holds startMu.
func (m *CoreManager) swapStagedCore() (swaps []coreSwap) {
	m.mu.Lock()
	tun := m.tunOn
	m.mu.Unlock()
	blocked := m.coreUpdateBlocked(tun) != ""
	for _, a := range m.coreAssets() {
		if a.path == "" {
			continue
		}
		// The agent ended before the last switch was confirmed: go back to the file known to work.
		if _, err := os.Stat(a.oldPath()); err == nil {
			m.stopLeftoverCores()
			if err := os.Rename(a.oldPath(), a.path); err != nil {
				log.Printf("core: restoring %s failed: %v", filepath.Base(a.path), err)
				continue
			}
		}
		rec, ok := a.prepared()
		if !ok || blocked {
			continue
		}
		m.stopLeftoverCores()
		if err := a.swapIn(); err != nil {
			log.Printf("core: switching to the prepared %s failed: %v", filepath.Base(a.path), err)
			continue
		}
		swaps = append(swaps, coreSwap{a, rec})
	}
	return swaps
}

// swapIn keeps a copy instead of renaming the file in use, so that there is an engine at every moment and no
// setuid file of an older version is left over.
func (a coreAsset) swapIn() error {
	cur, err := os.ReadFile(a.path)
	if err != nil {
		return err
	}
	if err := writeCoreFileAtomic(a.oldPath(), cur, a.perm); err != nil {
		return err
	}
	if err := os.Rename(a.newPath(), a.path); err != nil {
		_ = os.Remove(a.oldPath())
		return err
	}
	return nil
}

// stopLeftoverCores waits until no engine of ours runs any more: Windows cannot replace the file of a running one.
func (m *CoreManager) stopLeftoverCores() {
	for i := 0; i < 20 && m.killOrphanCores() > 0; i++ {
		time.Sleep(100 * time.Millisecond)
	}
}

func commitCoreSwaps(swaps []coreSwap) {
	for _, s := range swaps {
		if err := writeCoreRecord(s.installRecord(), s.rec); err != nil {
			log.Printf("core: %v", err)
		}
		_ = os.Remove(s.newRecord())
		_ = os.Remove(s.oldPath())
	}
}

// revertCoreSwaps restores the previous files; the new ones are prepared again.
func revertCoreSwaps(swaps []coreSwap) {
	for _, s := range swaps {
		if err := os.Rename(s.path, s.newPath()); err != nil {
			log.Printf("core: %v", err)
		}
		if err := os.Rename(s.oldPath(), s.path); err != nil {
			log.Printf("core: restoring %s failed: %v", filepath.Base(s.path), err)
		}
	}
}

func rejectCoreSwaps(swaps []coreSwap, reason string) {
	for _, s := range swaps {
		s.rec.Reason = reason
		if err := writeCoreRecord(s.rejectRecord(), s.rec); err != nil {
			log.Printf("core: %v", err)
		}
		s.dropPrepared()
	}
}

// ApplyCoreUpdate switches to the newest published engine right away, which interrupts connections for a moment.
// It returns the version now in use, "" if that already was the newest one.
func (m *CoreManager) ApplyCoreUpdate(ctx context.Context) (string, error) {
	stops := m.stopCount()
	if !m.updMu.TryLock() {
		return "", errCoreUpdateBusy
	}
	defer m.updMu.Unlock()
	engine := m.coreAssets()[0]
	target, ok := engine.prepared()
	if !ok {
		if err := m.prepareCoreUpdateLocked(ctx, true); err != nil {
			return "", err
		}
		if target, ok = engine.prepared(); !ok {
			m.mu.Lock()
			defer m.mu.Unlock()
			if m.coreUpd.Error != "" {
				return "", errors.New(m.coreUpd.Error)
			}
			return "", nil
		}
	}
	m.mu.Lock()
	tun, running := m.tunOn, m.running
	m.mu.Unlock()
	if why := m.coreUpdateBlocked(tun); why != "" {
		return "", errors.New(why)
	}
	if !running {
		return "", errors.New("内置内核没有在运行，下次启动时会自动换成 " + target.Version)
	}
	m.setCoreUpdateBusy("applying")
	defer m.setCoreUpdateBusy("")
	if err := m.restartEngine(ctx, stops, tun); err != nil {
		return "", err
	}
	if r, ok := readCoreRecord(engine.installRecord()); !ok || r.Gz != target.Gz {
		m.mu.Lock()
		defer m.mu.Unlock()
		if m.coreUpd.Error == "" {
			return "", errors.New("内核没有更换成功，仍在使用原来的版本")
		}
		return "", errors.New(m.coreUpd.Error)
	}
	return target.Version, nil
}

// StartCoreUpdateLoop prepares new engine releases in the background. It never restarts the engine by itself.
func (m *CoreManager) StartCoreUpdateLoop(ctx context.Context) {
	go func() {
		m.refreshCoreVersion()
		wait := coreUpdateFirstDelay
		for {
			select {
			case <-ctx.Done():
				return
			case <-time.After(wait):
			}
			wait = coreUpdateInterval
			if !m.IsInstalled() || !m.cfg.ManagedEnabled {
				wait = coreUpdateRetry
				continue
			}
			if err := m.PrepareCoreUpdate(ctx, false); err != nil {
				log.Printf("core: background update check: %v", err)
				wait = coreUpdateRetry
			}
		}
	}()
}
