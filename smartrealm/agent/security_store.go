package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	securityStateSchema  = 1
	maxCheckupHistory    = 30
	maxPersistedEvents   = 200
	securitySaveInterval = 15 * time.Second
	securitySyncInterval = 60 * time.Second
)

type domainSyncWatermark struct {
	HitCount          int   `json:"hitCount"`
	Upload            int64 `json:"upload"`
	Download          int64 `json:"download"`
	ClaudeIntercepted int   `json:"claudeIntercepted"`
}

type appSyncWatermark struct {
	GuardHits         int   `json:"guardHits"`
	FastHits          int   `json:"fastHits"`
	DirectHits        int   `json:"directHits"`
	RejectHits        int   `json:"rejectHits"`
	ClaudeIntercepted int   `json:"claudeIntercepted"`
	Upload            int64 `json:"upload"`
	Download          int64 `json:"download"`
}

type SecuritySyncStatus struct {
	Persisted       bool   `json:"persisted"`
	LastSavedAt     int64  `json:"lastSavedAt"`
	LastSyncedAt    int64  `json:"lastSyncedAt"`
	LastSyncError   string `json:"lastSyncError,omitempty"`
	CloudConfigured bool   `json:"cloudConfigured"`
}

type CheckupStoreResponse struct {
	Latest  *LocalCheckupReport  `json:"latest"`
	History []LocalCheckupReport `json:"history"`
	Sync    SecuritySyncStatus   `json:"sync"`
}

type persistedSecurityState struct {
	Schema           int                            `json:"schema"`
	SavedAt          int64                          `json:"savedAt"`
	MonitorEnabled   bool                           `json:"monitorEnabled"`
	MonitorStartedAt int64                          `json:"monitorStartedAt"`
	Domains          []MonitorDomainRecord          `json:"domains"`
	Processes        []MonitorProcessStat           `json:"processes"`
	LatestIPPure     *IPPureResult                  `json:"latestIppure,omitempty"`
	LatestCheckup    *LocalCheckupReport            `json:"latestCheckup,omitempty"`
	CheckupHistory   []LocalCheckupReport           `json:"checkupHistory,omitempty"`
	Events           []securityEventItem            `json:"events,omitempty"`
	DomainWatermarks map[string]domainSyncWatermark `json:"domainWatermarks,omitempty"`
	AppWatermarks    map[string]appSyncWatermark    `json:"appWatermarks,omitempty"`
	LastCheckupSync   int64                          `json:"lastCheckupSync,omitempty"`
	LastEventSyncTs   int64                          `json:"lastEventSyncTs,omitempty"`
	LastEventSyncSigs []string                       `json:"lastEventSyncSigs,omitempty"`
	LastCloudSyncAt   int64                          `json:"lastCloudSyncAt,omitempty"`
}

func securityEventSig(ev securityEventItem) string {
	return fmt.Sprintf("%d|%s|%s|%s", ev.Time, ev.Kind, ev.Title, ev.Detail)
}

func (m *CoreManager) securityStatePath() string {
	if m == nil || strings.TrimSpace(m.cfgPath) == "" {
		return ""
	}
	return filepath.Join(filepath.Dir(m.cfgPath), "security_state.json")
}

// Hydrate restores persisted domain & process telemetry into TrafficMonitor on agent startup.
// Historical entries start with ActiveCount=0 so live dots reflect only current connections.
func (tm *TrafficMonitor) Hydrate(enabled bool, startedAt int64, domains []MonitorDomainRecord, processes []MonitorProcessStat) {
	if tm == nil {
		return
	}
	tm.mu.Lock()
	defer tm.mu.Unlock()
	tm.enabled = enabled
	if startedAt > 0 {
		tm.startedAt = startedAt
	}
	tm.domains = make(map[string]*MonitorDomainRecord, len(domains))
	for _, d := range domains {
		if strings.TrimSpace(d.Host) == "" || strings.TrimSpace(d.Track) == "" {
			continue
		}
		cp := d
		cp.ActiveCount = 0
		cp.Processes = append([]string{}, d.Processes...)
		tm.domains[d.Track+"|"+d.Host] = &cp
	}
	tm.processes = make(map[string]*MonitorProcessStat, len(processes))
	for _, p := range processes {
		if strings.TrimSpace(p.Process) == "" && strings.TrimSpace(p.ProcessPath) == "" {
			continue
		}
		cp := p
		cp.ActiveCount = 0
		cp.RecentHosts = append([]string{}, p.RecentHosts...)
		cp.hostMap = make(map[string]*MonitorProcessHost, len(p.Hosts))
		for _, h := range p.Hosts {
			hcp := h
			hcp.ActiveCount = 0
			cp.hostMap[h.Track+"|"+h.Host] = &hcp
		}
		cp.Hosts = nil
		pKey := strings.ToLower(strings.TrimSpace(p.ProcessPath))
		if pKey == "" {
			pKey = "name|" + strings.ToLower(strings.TrimSpace(p.Process))
		}
		tm.processes[pKey] = &cp
	}
}

func (m *CoreManager) LoadSecurityState() {
	if m == nil {
		return
	}
	path := m.securityStatePath()
	if path == "" {
		return
	}
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) == 0 {
		return
	}
	var st persistedSecurityState
	if err := json.Unmarshal(raw, &st); err != nil {
		log.Printf("security-store: failed to parse %s: %v", path, err)
		return
	}
	if m.monitor != nil {
		m.monitor.Hydrate(st.MonitorEnabled, st.MonitorStartedAt, st.Domains, st.Processes)
	}
	if st.LatestIPPure != nil && st.LatestIPPure.OK {
		setCachedIPPure(*st.LatestIPPure)
	}
	m.mu.Lock()
	if len(st.Events) > 0 {
		ev := st.Events
		if len(ev) > maxPersistedEvents {
			ev = ev[:maxPersistedEvents]
		}
		m.secEvents = append([]securityEventItem(nil), ev...)
	}
	if st.LatestCheckup != nil && st.LatestCheckup.CheckedAt > 0 {
		cp := *st.LatestCheckup
		m.latestCheckup = &cp
	}
	if len(st.CheckupHistory) > 0 {
		hist := st.CheckupHistory
		if len(hist) > maxCheckupHistory {
			hist = hist[:maxCheckupHistory]
		}
		m.checkupHistory = append([]LocalCheckupReport(nil), hist...)
		if m.latestCheckup == nil && len(m.checkupHistory) > 0 {
			cp := m.checkupHistory[0]
			m.latestCheckup = &cp
		}
	}
	if len(st.DomainWatermarks) > 0 {
		m.domainWatermarks = st.DomainWatermarks
	} else {
		m.domainWatermarks = make(map[string]domainSyncWatermark)
	}
	if len(st.AppWatermarks) > 0 {
		m.appWatermarks = st.AppWatermarks
	} else {
		m.appWatermarks = make(map[string]appSyncWatermark)
	}
	m.lastCheckupSync = st.LastCheckupSync
	m.lastEventSyncTs = st.LastEventSyncTs
	m.lastEventSyncSigs = make(map[string]struct{}, len(st.LastEventSyncSigs))
	for _, sg := range st.LastEventSyncSigs {
		m.lastEventSyncSigs[sg] = struct{}{}
	}
	m.lastCloudSyncAt = st.LastCloudSyncAt
	m.lastStateSavedAt = st.SavedAt
	m.mu.Unlock()
	log.Printf("security-store: restored %d domains, %d processes, %d checkups, %d events from disk",
		len(st.Domains), len(st.Processes), len(st.CheckupHistory), len(st.Events))
}

func (m *CoreManager) SaveSecurityStateNow() error {
	if m == nil {
		return nil
	}
	path := m.securityStatePath()
	if path == "" {
		return nil
	}
	m.secStoreMu.Lock()
	defer m.secStoreMu.Unlock()
	if accountWiped.Load() {
		return errAccountWiped
	}

	var monSnap TrafficMonitorSnapshot
	if m.monitor != nil {
		monSnap = m.monitor.Snapshot()
	}
	nowTs := time.Now().Unix()
	ipp := snapshotCachedIPPure()

	m.mu.Lock()
	var latestChk *LocalCheckupReport
	if m.latestCheckup != nil {
		cp := *m.latestCheckup
		latestChk = &cp
	}
	hist := append([]LocalCheckupReport(nil), m.checkupHistory...)
	evs := append([]securityEventItem(nil), m.secEvents...)
	if len(evs) > maxPersistedEvents {
		evs = evs[:maxPersistedEvents]
	}
	dw := make(map[string]domainSyncWatermark, len(m.domainWatermarks))
	for k, v := range m.domainWatermarks {
		dw[k] = v
	}
	aw := make(map[string]appSyncWatermark, len(m.appWatermarks))
	for k, v := range m.appWatermarks {
		aw[k] = v
	}
	lastChkSync := m.lastCheckupSync
	lastEvSync := m.lastEventSyncTs
	lastEvSigs := make([]string, 0, len(m.lastEventSyncSigs))
	for sg := range m.lastEventSyncSigs {
		lastEvSigs = append(lastEvSigs, sg)
	}
	lastCloud := m.lastCloudSyncAt
	m.mu.Unlock()

	st := persistedSecurityState{
		Schema:            securityStateSchema,
		SavedAt:           nowTs,
		MonitorEnabled:    monSnap.Enabled,
		MonitorStartedAt:  monSnap.StartedAt,
		Domains:           monSnap.Domains,
		Processes:         monSnap.Processes,
		LatestIPPure:      ipp,
		LatestCheckup:     latestChk,
		CheckupHistory:    hist,
		Events:            evs,
		DomainWatermarks:  dw,
		AppWatermarks:     aw,
		LastCheckupSync:   lastChkSync,
		LastEventSyncTs:   lastEvSync,
		LastEventSyncSigs: lastEvSigs,
		LastCloudSyncAt:   lastCloud,
	}
	raw, err := json.Marshal(st)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	m.mu.Lock()
	m.lastStateSavedAt = nowTs
	m.mu.Unlock()
	return nil
}

func (m *CoreManager) recordCheckupSnapshot(rep LocalCheckupReport) {
	if m == nil || rep.CheckedAt <= 0 {
		return
	}
	m.mu.Lock()
	cp := rep
	m.latestCheckup = &cp
	nextHist := make([]LocalCheckupReport, 0, maxCheckupHistory)
	nextHist = append(nextHist, rep)
	for _, old := range m.checkupHistory {
		if old.CheckedAt == rep.CheckedAt {
			continue
		}
		nextHist = append(nextHist, old)
		if len(nextHist) >= maxCheckupHistory {
			break
		}
	}
	m.checkupHistory = nextHist
	m.mu.Unlock()
	_ = m.SaveSecurityStateNow()
}

func (m *CoreManager) SecuritySyncStatus() SecuritySyncStatus {
	if m == nil {
		return SecuritySyncStatus{}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	configured := m.cfg != nil &&
		strings.TrimSpace(m.cfg.Server) != "" &&
		strings.TrimSpace(m.cfg.DeviceID) != "" &&
		strings.TrimSpace(m.cfg.PrivateKey) != ""
	return SecuritySyncStatus{
		Persisted:       m.lastStateSavedAt > 0,
		LastSavedAt:     m.lastStateSavedAt,
		LastSyncedAt:    m.lastCloudSyncAt,
		LastSyncError:   m.lastCloudSyncErr,
		CloudConfigured: configured,
	}
}

func (m *CoreManager) CheckupStoreSnapshot() CheckupStoreResponse {
	if m == nil {
		return CheckupStoreResponse{History: []LocalCheckupReport{}}
	}
	m.mu.Lock()
	var latest *LocalCheckupReport
	if m.latestCheckup != nil {
		cp := *m.latestCheckup
		latest = &cp
	}
	hist := make([]LocalCheckupReport, len(m.checkupHistory))
	copy(hist, m.checkupHistory)
	m.mu.Unlock()
	return CheckupStoreResponse{
		Latest:  latest,
		History: hist,
		Sync:    m.SecuritySyncStatus(),
	}
}

// resetMonitorSyncWatermarks clears per-domain/app delta watermarks after an explicit local "清空统计"
// (always called AFTER flushing pending deltas to cloud so zero data is lost).
func (m *CoreManager) resetMonitorSyncWatermarks() {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.domainWatermarks = make(map[string]domainSyncWatermark)
	m.appWatermarks = make(map[string]appSyncWatermark)
	m.mu.Unlock()
}

// SyncSecurityToCloud pushes incremental domain/app deltas, unsynced checkup snapshots, and
// security audit events to the SmartRealm overview server under Ed25519 device authentication.
// Watermarks only advance after HTTP 200 so transient offline windows never drop telemetry.
func (m *CoreManager) SyncSecurityToCloud(ctx context.Context) error {
	if m == nil {
		return nil
	}
	if accountWiped.Load() {
		return errAccountWiped
	}
	// Never upload telemetry or checkups when running an unmanaged external subscription or without SmartRealm subscription.
	if allowed, _ := m.SmartRealmServicesAllowed(); !allowed {
		return nil
	}
	m.secSyncMu.Lock()
	defer m.secSyncMu.Unlock()

	m.mu.Lock()
	cfg := m.cfg
	if cfg == nil || strings.TrimSpace(cfg.Server) == "" || strings.TrimSpace(cfg.DeviceID) == "" || strings.TrimSpace(cfg.PrivateKey) == "" {
		m.mu.Unlock()
		return nil
	}
	cfgCopy := *cfg
	rulesSnap := sanitizeAppRules(m.splitCfg.AppRules)
	splitMode := normalizeSplitMode(m.splitCfg.Mode)
	ssfpOn := m.ssfpEnabled && m.ssfpAvailable

	var latestChk *LocalCheckupReport
	if m.latestCheckup != nil && m.latestCheckup.CheckedAt > m.lastCheckupSync {
		cp := *m.latestCheckup
		latestChk = &cp
	}
	lastEvTs := m.lastEventSyncTs
	var pendingEvents []securityEventItem
	maxEvTs := lastEvTs
	for _, ev := range m.secEvents {
		if ev.Time <= 0 {
			continue
		}
		if ev.Time < lastEvTs {
			continue
		}
		if ev.Time == lastEvTs {
			if _, seen := m.lastEventSyncSigs[securityEventSig(ev)]; seen {
				continue
			}
		}
		pendingEvents = append(pendingEvents, ev)
		if ev.Time > maxEvTs {
			maxEvTs = ev.Time
		}
	}
	if len(pendingEvents) > 120 {
		pendingEvents = pendingEvents[:120]
	}
	curDomWM := make(map[string]domainSyncWatermark, len(m.domainWatermarks))
	for k, v := range m.domainWatermarks {
		curDomWM[k] = v
	}
	curAppWM := make(map[string]appSyncWatermark, len(m.appWatermarks))
	for k, v := range m.appWatermarks {
		curAppWM[k] = v
	}
	m.mu.Unlock()

	var monSnap TrafficMonitorSnapshot
	if m.monitor != nil {
		monSnap = m.monitor.Snapshot()
	}

	// Build incremental domain deltas
	domDeltas := make([]map[string]any, 0, 32)
	nextDomWM := make(map[string]domainSyncWatermark, len(monSnap.Domains))
	for _, d := range monSnap.Domains {
		key := d.Track + "|" + d.Host
		wm := curDomWM[key]
		dh := d.HitCount - wm.HitCount
		if dh < 0 {
			dh = d.HitCount
		}
		du := d.Upload - wm.Upload
		if du < 0 {
			du = d.Upload
		}
		dd := d.Download - wm.Download
		if dd < 0 {
			dd = d.Download
		}
		di := d.ClaudeIntercepted - wm.ClaudeIntercepted
		if di < 0 {
			di = d.ClaudeIntercepted
		}
		nextDomWM[key] = domainSyncWatermark{
			HitCount:          d.HitCount,
			Upload:            d.Upload,
			Download:          d.Download,
			ClaudeIntercepted: d.ClaudeIntercepted,
		}
		if dh == 0 && du == 0 && dd == 0 && di == 0 {
			continue
		}
		domDeltas = append(domDeltas, map[string]any{
			"host":             d.Host,
			"track":            d.Track,
			"hitDelta":         dh,
			"uploadDelta":      du,
			"downloadDelta":    dd,
			"interceptedDelta": di,
			"firstSeen":        d.FirstSeen,
			"lastSeen":         d.LastSeen,
			"processes":        d.Processes,
			"lastRule":         d.LastRule,
			"claudeProtected":  d.ClaudeProtected,
			"claudeThirdParty": d.ClaudeThirdParty,
			"descendantOf":     d.DescendantOf,
		})
		if len(domDeltas) >= 250 {
			break
		}
	}

	// Map active descendants per parent name for app telemetry
	descByParent := make(map[string][]string)
	for _, d := range monSnap.Descendants {
		k := strings.ToLower(strings.TrimSpace(d.ParentAppName))
		if k != "" {
			descByParent[k] = appendUniqueFront(descByParent[k], d.ChildName, 10)
		}
	}

	// Build incremental app/process deltas
	appDeltas := make([]map[string]any, 0, 24)
	nextAppWM := make(map[string]appSyncWatermark, len(monSnap.Processes))
	for _, p := range monSnap.Processes {
		pKey := strings.ToLower(strings.TrimSpace(p.ProcessPath))
		if pKey == "" {
			pKey = "name|" + strings.ToLower(strings.TrimSpace(p.Process))
		}
		var totalUp, totalDown int64
		topHosts := make([]string, 0, 8)
		for _, h := range p.Hosts {
			totalUp += h.Upload
			totalDown += h.Download
			if len(topHosts) < 8 {
				topHosts = append(topHosts, h.Host)
			}
		}
		wm := curAppWM[pKey]
		dg := maxInt(0, p.GuardHits-wm.GuardHits)
		if p.GuardHits < wm.GuardHits {
			dg = p.GuardHits
		}
		df := maxInt(0, p.FastHits-wm.FastHits)
		if p.FastHits < wm.FastHits {
			df = p.FastHits
		}
		ddir := maxInt(0, p.DirectHits-wm.DirectHits)
		if p.DirectHits < wm.DirectHits {
			ddir = p.DirectHits
		}
		dr := maxInt(0, p.RejectHits-wm.RejectHits)
		if p.RejectHits < wm.RejectHits {
			dr = p.RejectHits
		}
		di := maxInt(0, p.ClaudeIntercepted-wm.ClaudeIntercepted)
		if p.ClaudeIntercepted < wm.ClaudeIntercepted {
			di = p.ClaudeIntercepted
		}
		du := totalUp - wm.Upload
		if du < 0 {
			du = totalUp
		}
		dd := totalDown - wm.Download
		if dd < 0 {
			dd = totalDown
		}
		nextAppWM[pKey] = appSyncWatermark{
			GuardHits:         p.GuardHits,
			FastHits:          p.FastHits,
			DirectHits:        p.DirectHits,
			RejectHits:        p.RejectHits,
			ClaudeIntercepted: p.ClaudeIntercepted,
			Upload:            totalUp,
			Download:          totalDown,
		}
		if dg+df+ddir+dr+di == 0 && du == 0 && dd == 0 {
			continue
		}
		pol := "default"
		incCh := false
		netLk := false
		if p.ClaudeProtected || isClaudeProcess(p.Process, p.ProcessPath) {
			pol = "guard"
			incCh = true
			netLk = true
		} else {
			entry := osProcEntry{Comm: p.ProcessPath, BaseName: strings.ToLower(p.Process)}
			for _, r := range rulesSnap {
				if matchOSProcToAppRule(entry, r) {
					pol = r.Policy
					incCh = ruleIncludeChildren(r)
					netLk = ruleNetworkLock(r)
					break
				}
			}
		}
		appDeltas = append(appDeltas, map[string]any{
			"processKey":       pKey,
			"processName":      p.Process,
			"processPath":      p.ProcessPath,
			"policy":           pol,
			"includeChildren":  incCh,
			"networkLock":      netLk,
			"claudeProtected":  p.ClaudeProtected,
			"guardDelta":       dg,
			"fastDelta":        df,
			"directDelta":      ddir,
			"rejectDelta":      dr,
			"interceptedDelta": di,
			"uploadDelta":      du,
			"downloadDelta":    dd,
			"domainCount":      len(p.Hosts),
			"topHosts":         topHosts,
			"descendants":      descByParent[strings.ToLower(strings.TrimSpace(p.Process))],
			"lastSeen":         p.LastSeen,
		})
		if len(appDeltas) >= 120 {
			break
		}
	}

	if latestChk == nil && len(domDeltas) == 0 && len(appDeltas) == 0 && len(pendingEvents) == 0 {
		return nil
	}

	payload := map[string]any{
		"kind":         "securitySync",
		"agentVersion": agentVersion,
		"splitMode":    splitMode,
		"ssfpEnabled":  ssfpOn,
		"expectedExit": expectedExit,
	}
	if latestChk != nil {
		payload["checkup"] = latestChk
	}
	if len(domDeltas) > 0 {
		payload["domainDeltas"] = domDeltas
	}
	if len(appDeltas) > 0 {
		payload["appDeltas"] = appDeltas
	}
	if len(pendingEvents) > 0 {
		payload["events"] = pendingEvents
	}

	body, code, err := cfgCopy.signedPost(ctx, payload, 10*time.Second)
	if err != nil || code != http.StatusOK {
		errMsg := fmt.Sprintf("HTTP %d", code)
		if err != nil {
			errMsg = err.Error()
		} else if len(body) > 0 {
			errMsg = fmt.Sprintf("HTTP %d: %s", code, strings.TrimSpace(string(body)))
		}
		m.mu.Lock()
		m.lastCloudSyncErr = truncateRunes(errMsg, 120, true)
		m.mu.Unlock()
		return fmt.Errorf("securitySync failed: %s", errMsg)
	}

	nowTs := time.Now().Unix()
	m.mu.Lock()
	if m.domainWatermarks == nil {
		m.domainWatermarks = make(map[string]domainSyncWatermark)
	}
	for k, v := range nextDomWM {
		m.domainWatermarks[k] = v
	}
	if m.appWatermarks == nil {
		m.appWatermarks = make(map[string]appSyncWatermark)
	}
	for k, v := range nextAppWM {
		m.appWatermarks[k] = v
	}
	if latestChk != nil && latestChk.CheckedAt > m.lastCheckupSync {
		m.lastCheckupSync = latestChk.CheckedAt
	}
	if len(pendingEvents) > 0 {
		if maxEvTs > m.lastEventSyncTs {
			m.lastEventSyncTs = maxEvTs
			m.lastEventSyncSigs = make(map[string]struct{})
		} else if m.lastEventSyncSigs == nil {
			m.lastEventSyncSigs = make(map[string]struct{})
		}
		for _, ev := range pendingEvents {
			if ev.Time == m.lastEventSyncTs {
				m.lastEventSyncSigs[securityEventSig(ev)] = struct{}{}
			}
		}
	}
	m.lastCloudSyncAt = nowTs
	m.lastCloudSyncErr = ""
	m.mu.Unlock()

	_ = m.SaveSecurityStateNow()
	return nil
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

// StartSecuritySyncLoop persists security telemetry locally every 15s and uploads incremental deltas
// to the SmartRealm web server every 60s.
func (m *CoreManager) StartSecuritySyncLoop(ctx context.Context) {
	if m == nil {
		return
	}
	go func() {
		saveTk := time.NewTicker(securitySaveInterval)
		syncTk := time.NewTicker(securitySyncInterval)
		defer saveTk.Stop()
		defer syncTk.Stop()
		// Initial delayed sync 12s after boot so restored unsent deltas catch up promptly
		initTimer := time.NewTimer(12 * time.Second)
		defer initTimer.Stop()
		for {
			select {
			case <-ctx.Done():
				_ = m.SaveSecurityStateNow()
				return
			case <-saveTk.C:
				_ = m.SaveSecurityStateNow()
			case <-initTimer.C:
				sCtx, cancel := context.WithTimeout(ctx, 12*time.Second)
				_ = m.SyncSecurityToCloud(sCtx)
				cancel()
			case <-syncTk.C:
				sCtx, cancel := context.WithTimeout(ctx, 12*time.Second)
				_ = m.SyncSecurityToCloud(sCtx)
				cancel()
			}
		}
	}()
}
