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
// Replacing the engine cuts every open connection; in TUN mode there is no way around that. So a new file is
// downloaded and tried out next to the one in use, and only takes its place
//   - when the engine has to start anyway, if the user enabled automatic updates or agreed to this one, or
//   - at once, if the user asked for exactly that.
// Restarts while the network is in use (crash recovery, TUN toggle) never switch, to keep them as short as possible.
//
// For an engine "mihomo" the files are:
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
	// Background downloads must not be noticeable, not even on a slow line.
	coreBackgroundBytesPerSec = 256 << 10
)

var errCoreUpdateBusy = errors.New("正在处理内核更新，请稍候")

type coreRecord struct {
	Gz      string `json:"gz"`  // SHA-256 of the published .gz, as in the manifest
	Raw     string `json:"raw"` // SHA-256 of the unpacked file
	Version string `json:"version,omitempty"`
	Reason  string `json:"reason,omitempty"` // only for rejected files
	At      int64  `json:"at,omitempty"`     // 写下这条记录的时间；安装记录里就是换上这份文件的时间
}

// coreUpdateStatus is what the settings page shows.
type coreUpdateStatus struct {
	Version   string `json:"version,omitempty"`   // engine in use
	Available string `json:"available,omitempty"` // prepared engine
	DataOnly  bool   `json:"dataOnly,omitempty"`  // only new GeoSite/Country files are prepared
	Auto      bool   `json:"auto"`                // switch at the next normal start without asking
	Scheduled bool   `json:"scheduled,omitempty"` // the user agreed to switch at the next normal start
	Busy      string `json:"busy,omitempty"`      // "checking" | "applying"
	CheckedAt int64  `json:"checkedAt,omitempty"`
	Blocked   string `json:"blocked,omitempty"`
	Error     string `json:"error,omitempty"`
	// Data 是分流数据（GeoSite/GeoIP）单独的状态，可以不换内核单独更新，见 core_data_update.go。
	Data coreDataStatus `json:"data"`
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
	if r.At == 0 {
		r.At = time.Now().Unix()
	}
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

// preparedCoreUpdate returns what is ready to be switched to: an id that changes with every file, "" if there is
// nothing, and the version of the engine if that is part of it.
func (m *CoreManager) preparedCoreUpdate() (id, version string) {
	for i, a := range m.coreAssets() {
		if r, ok := a.prepared(); ok {
			id += r.Gz[:min(16, len(r.Gz))]
			if i == 0 {
				version = r.Version
			}
		}
	}
	return id, version
}

// refreshCoreVersion updates the installed and the prepared version for the settings page.
func (m *CoreManager) refreshCoreVersion() {
	engine := m.coreAssets()[0]
	version := ""
	if _, err := os.Stat(engine.path); err == nil {
		if version, err = m.coreVersion(engine.path); err != nil {
			log.Printf("core: engine version unknown: %v", err)
		}
	}
	id, available := m.preparedCoreUpdate()
	data := m.dataStatus()
	m.mu.Lock()
	m.coreUpdID = id
	m.coreUpd.Version, m.coreUpd.Available, m.coreUpd.DataOnly = version, available, id != "" && available == ""
	data.Busy, data.Error = m.coreUpd.Data.Busy, m.coreUpd.Data.Error // 进行中的状态由 ApplyDataUpdate 管
	m.coreUpd.Data = data
	m.mu.Unlock()
}

// coreSwapAllowed reports whether a normal start may switch to the prepared files: only when the network has not
// been in use yet, and only with the user's consent.
func (m *CoreManager) coreSwapAllowed() bool {
	id, _ := m.preparedCoreUpdate()
	m.mu.Lock()
	defer m.mu.Unlock()
	return id != "" && !m.engineInUse && (m.cfg.AutoCoreUpdate || m.cfg.CoreUpdateScheduled == id)
}

func (m *CoreManager) SetAutoCoreUpdate(enabled bool) {
	m.mu.Lock()
	m.cfg.AutoCoreUpdate = enabled
	m.mu.Unlock()
	_ = saveConfig(m.cfgPath, m.cfg)
	log.Printf("settings: autoCoreUpdate=%v", enabled)
}

// ScheduleCoreUpdate records or withdraws the consent to switch to the prepared files at the next normal start.
func (m *CoreManager) ScheduleCoreUpdate(enabled bool) error {
	m.mu.Lock()
	id := ""
	if enabled {
		id = m.coreUpdID
	}
	m.cfg.CoreUpdateScheduled = id
	m.mu.Unlock()
	if enabled && id == "" {
		return errors.New("没有等待更换的新内核")
	}
	return saveConfig(m.cfgPath, m.cfg)
}

// announceCoreUpdate tells the user once about every engine that is ready.
func (m *CoreManager) announceCoreUpdate(notify func(title, body string)) {
	m.mu.Lock()
	id, version := m.coreUpdID, m.coreUpd.Available
	auto := m.cfg.AutoCoreUpdate
	known := id == "" || version == "" || m.cfg.CoreUpdateNotified == id
	if !known {
		m.cfg.CoreUpdateNotified = id
	}
	m.mu.Unlock()
	if known {
		return
	}
	_ = saveConfig(m.cfgPath, m.cfg)
	if notify == nil {
		return
	}
	if auto {
		notify("内置内核 "+version+" 已准备好", "下次开机或重新打开灵域时自动换上，现在的网络不受影响。")
	} else {
		notify("内置内核有新版 "+version, "不会自动更换，现在的网络不受影响。请在「总览 → 运行环境与更新」里选择什么时候更新。")
	}
}

// slowTransport limits how fast response bodies are read.
type slowTransport struct {
	http.RoundTripper
	bytesPerSec int
}

func (t slowTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	resp, err := t.RoundTripper.RoundTrip(req)
	if err == nil {
		resp.Body = &slowBody{resp.Body, t.bytesPerSec}
	}
	return resp, err
}

type slowBody struct {
	io.ReadCloser
	bytesPerSec int
}

func (b *slowBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p[:min(len(p), max(1, b.bytesPerSec/20))])
	time.Sleep(time.Duration(n) * time.Second / time.Duration(b.bytesPerSec))
	return n, err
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
	bases := coreUpdateBases(m.cfg.updateOrigins())
	if len(bases) == 0 {
		return errNoUpdateSource
	}
	if !manual && m.cfg.LocalOnly && !m.localAutoCheck() {
		return nil
	}
	assets := m.coreAssets()
	for _, a := range assets {
		if _, serr := os.Stat(a.path); serr != nil {
			return errors.New("内置内核还没有安装，首次启动时会自动下载最新版")
		}
	}
	m.setCoreUpdateBusy("checking")
	defer func() {
		m.refreshCoreVersion()
		if manual { // whoever pressed the button is looking at the result
			m.announceCoreUpdate(nil)
		}
		m.mu.Lock()
		m.coreUpd.Busy = ""
		if err == nil {
			m.coreUpd.CheckedAt = time.Now().Unix()
			// 之后成功检查过，上次分流数据更新失败的提示就过时了，不能一直挂着「需关注」。
			if !m.coreUpd.Data.Busy {
				m.coreUpd.Data.Error = ""
			}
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
	client := directCoreHTTPClient(15 * time.Minute)
	if !manual {
		client.Transport = slowTransport{client.Transport, coreBackgroundBytesPerSec}
	}
	sm, err := m.fetchCoreManifestFromBases(ctx, client, bases)
	if err != nil {
		return err
	}
	// 安装包可以离线装机，但不能证明远端没有新版本，也不能覆盖已暂存的新数据。
	if strings.HasPrefix(sm.base, bundledCorePrefix) {
		return errors.New("未能连接更新源，无法检查新版本")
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

// undoInterruptedSwap goes back to the files known to work if the agent ended before a switch was confirmed.
// Caller holds startMu, no engine is running.
func (m *CoreManager) undoInterruptedSwap() {
	for _, a := range m.coreAssets() {
		if a.path == "" {
			continue
		}
		if _, err := os.Stat(a.oldPath()); err != nil {
			continue
		}
		m.stopLeftoverCores()
		if err := os.Rename(a.oldPath(), a.path); err != nil {
			log.Printf("core: restoring %s failed: %v", filepath.Base(a.path), err)
		}
	}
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
		// 记录里的时间要写换上的这一刻：准备好的记录带的是下载时间，界面上的「更新于」指的是换上的日子。
		rec := s.rec
		rec.At = 0
		if err := writeCoreRecord(s.installRecord(), rec); err != nil {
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
	id, _ := m.preparedCoreUpdate()
	if id == "" {
		if err := m.prepareCoreUpdateLocked(ctx, true); err != nil {
			return "", err
		}
		if id, _ = m.preparedCoreUpdate(); id == "" {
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
		return "", errors.New("内置内核没有在运行，不需要现在更换，请选择下次启动时更新")
	}
	m.setCoreUpdateError("")
	m.setCoreUpdateBusy("applying")
	defer m.setCoreUpdateBusy("")
	if err := m.restartEngine(ctx, stops, tun, true); err != nil {
		return "", err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.coreUpd.Error != "" {
		return "", errors.New(m.coreUpd.Error)
	}
	if m.coreUpdID == id {
		return "", errors.New("内核没有更换成功，仍在使用原来的版本")
	}
	return m.coreUpd.Version, nil
}

// startCoreUpdateLoop prepares new engine releases in the background. It never restarts the engine by itself.
func (m *CoreManager) startCoreUpdateLoop(ctx context.Context) {
	go func() {
		wait := coreUpdateFirstDelay
		for {
			select {
			case <-ctx.Done():
				return
			case <-time.After(wait):
			}
			wait = coreUpdateInterval
			if !m.IsInstalled() || (!m.cfg.LocalOnly && !m.cfg.ManagedEnabled) {
				wait = coreUpdateRetry
				continue
			}
			if err := m.PrepareCoreUpdate(ctx, false); err != nil {
				if ctx.Err() != nil {
					return
				}
				log.Printf("core: background update check: %v", err)
				wait = coreUpdateRetry
			}
			m.announceCoreUpdate(notifyOS)
		}
	}()
}
