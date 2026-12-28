package main

import (
	"context"
	"encoding/json"
	"net/http"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	maxMonitorDomains      = 500
	maxMonitorProcesses    = 200
	maxMonitorProcessHosts = 60
)

type MonitorDomainRecord struct {
	Host        string   `json:"host"`
	Track       string   `json:"track"` // guard_ssfp | guard | fast | direct | reject
	HitCount    int      `json:"hitCount"`
	ActiveCount int      `json:"activeCount"`
	Upload      int64    `json:"upload"`
	Download    int64    `json:"download"`
	FirstSeen   int64    `json:"firstSeen"`
	LastSeen    int64    `json:"lastSeen"`
	Processes   []string `json:"processes"`
	LastRule    string   `json:"lastRule"`
	RawRule     string   `json:"rawRule,omitempty"`
	LastChain   string   `json:"lastChain,omitempty"`
}

// MonitorProcessHost records per-domain telemetry under a specific process/app so the UI
// can expand any app row and inspect every domain that app has requested.
type MonitorProcessHost struct {
	Host        string `json:"host"`
	Track       string `json:"track"` // guard_ssfp | guard | fast | direct | reject
	HitCount    int    `json:"hitCount"`
	ActiveCount int    `json:"activeCount"`
	Upload      int64  `json:"upload"`
	Download    int64  `json:"download"`
	LastRule    string `json:"lastRule"`
	LastSeen    int64  `json:"lastSeen"`
}

type MonitorProcessStat struct {
	Process     string               `json:"process"`
	ProcessPath string               `json:"processPath,omitempty"`
	GuardHits   int                  `json:"guardHits"`
	FastHits    int                  `json:"fastHits"`
	DirectHits  int                  `json:"directHits"`
	RejectHits  int                  `json:"rejectHits"`
	ActiveCount int                  `json:"activeCount"`
	LastTrack   string               `json:"lastTrack"`
	LastRule    string               `json:"lastRule"`
	RecentHosts []string             `json:"recentHosts"`
	Hosts       []MonitorProcessHost `json:"hosts"`
	LastSeen    int64                `json:"lastSeen"`

	hostMap map[string]*MonitorProcessHost
}

type TrafficMonitorSummary struct {
	Guard  int `json:"guard"`
	Fast   int `json:"fast"`
	Direct int `json:"direct"`
	Reject int `json:"reject"`
	Total  int `json:"total"`
}

type TrafficMonitorSnapshot struct {
	Enabled   bool                  `json:"enabled"`
	StartedAt int64                 `json:"startedAt"`
	Summary   TrafficMonitorSummary `json:"summary"`
	Domains   []MonitorDomainRecord `json:"domains"`
	Processes []MonitorProcessStat  `json:"processes"`
}

type mihomoConnItem struct {
	ID          string   `json:"id"`
	Upload      int64    `json:"upload"`
	Download    int64    `json:"download"`
	Chains      []string `json:"chains"`
	Rule        string   `json:"rule"`
	RulePayload string   `json:"rulePayload"`
	Metadata    struct {
		Host            string `json:"host"`
		DestinationIP   string `json:"destinationIP"`
		DestinationPort string `json:"destinationPort"`
		Process         string `json:"process"`
		ProcessPath     string `json:"processPath"`
		Type            string `json:"type"`
		Network         string `json:"network"`
	} `json:"metadata"`
}

type connSeenState struct {
	upload   int64
	download int64
}

type TrafficMonitor struct {
	mu        sync.Mutex
	enabled   bool
	startedAt int64
	seenConns map[string]connSeenState
	domains   map[string]*MonitorDomainRecord
	processes map[string]*MonitorProcessStat
}

func newTrafficMonitor() *TrafficMonitor {
	return &TrafficMonitor{
		enabled:   true,
		startedAt: time.Now().Unix(),
		seenConns: make(map[string]connSeenState),
		domains:   make(map[string]*MonitorDomainRecord),
		processes: make(map[string]*MonitorProcessStat),
	}
}

func (tm *TrafficMonitor) IsEnabled() bool {
	tm.mu.Lock()
	defer tm.mu.Unlock()
	return tm.enabled
}

func (tm *TrafficMonitor) SetEnabled(enable bool) {
	tm.mu.Lock()
	defer tm.mu.Unlock()
	if enable && !tm.enabled {
		tm.enabled = true
		if tm.startedAt == 0 {
			tm.startedAt = time.Now().Unix()
		}
	} else if !enable {
		tm.enabled = false
	}
}

func (tm *TrafficMonitor) Clear() {
	tm.mu.Lock()
	defer tm.mu.Unlock()
	tm.seenConns = make(map[string]connSeenState)
	tm.domains = make(map[string]*MonitorDomainRecord)
	tm.processes = make(map[string]*MonitorProcessStat)
	tm.startedAt = time.Now().Unix()
}

// classifyMihomoConnection classifies a Mihomo connection into a logical track.
// Returns ("", false) for internal dialer-proxy outer hops (type=Inner without SR-EXIT-GUARD/SR-FAST),
// exit-guard probes (SR-EXIT-PROBE), and mesh tunnel traffic (SR-MESH).
func classifyMihomoConnection(c mihomoConnItem) (track string, include bool) {
	hasGuard := false
	hasSSFP := false
	hasFast := false
	hasReject := false
	for _, ch := range c.Chains {
		switch {
		case ch == exitProbeGroupName || ch == meshSocksProxyName:
			return "", false
		case ch == "REJECT" || ch == "REJECT-DROP":
			hasReject = true
		case strings.Contains(ch, "SSFP"):
			hasSSFP = true
			hasGuard = true
		case ch == exitGuardGroupName || ch == "SmartRealm":
			hasGuard = true
		case ch == fastTrackGroupName:
			hasFast = true
		}
	}
	if strings.EqualFold(strings.TrimSpace(c.Metadata.Type), "Inner") && !hasGuard && !hasFast {
		return "", false
	}
	if hasReject {
		return "reject", true
	}
	if hasSSFP {
		return "guard_ssfp", true
	}
	if hasGuard {
		return "guard", true
	}
	if hasFast {
		return "fast", true
	}
	return "direct", true
}

var reAppFromRule = regexp.MustCompile(`([^/\\]+)\.app`)

func formatMihomoRuleLabel(rule, payload string) string {
	r := strings.TrimSpace(rule)
	p := strings.TrimSpace(payload)
	rl := strings.ToLower(r)
	switch {
	case rl == "processpathregex" || rl == "processpath":
		if m := reAppFromRule.FindStringSubmatch(strings.ReplaceAll(p, `\.`, ".")); len(m) == 2 {
			return "应用规则 · " + m[1]
		}
		clean := strings.Trim(strings.TrimPrefix(p, "(?i)^"), "/.*$")
		clean = strings.ReplaceAll(clean, `\.`, ".")
		if base := filepath.Base(clean); base != "" && base != "." {
			return "应用规则 · " + base
		}
		return "应用规则"
	case rl == "processname" || rl == "processnameregex":
		clean := strings.TrimPrefix(p, "(?i)^")
		clean = strings.TrimSuffix(clean, "$")
		clean = strings.ReplaceAll(clean, `\.`, ".")
		if clean != "" {
			return "进程规则 · " + clean
		}
		return "进程规则"
	case rl == "domainsuffix" || rl == "domain" || rl == "domainkeyword":
		if p != "" {
			return "域名规则 · " + p
		}
		return "域名规则"
	case rl == "and" && strings.Contains(strings.ToUpper(p), "UDP") && strings.Contains(p, "443"):
		return "QUIC 防绕过拦截"
	case rl == "match":
		return "默认兜底"
	case rl == "geoip" || rl == "ipcidr" || rl == "ipcidr6":
		if p != "" {
			return "地区/IP · " + p
		}
		return "地区/IP 规则"
	case r == "":
		return "默认规则"
	default:
		if p != "" && len(p) <= 36 {
			return r + " · " + p
		}
		return r
	}
}

func appendUniqueFront(list []string, val string, maxLen int) []string {
	val = strings.TrimSpace(val)
	if val == "" {
		return list
	}
	out := make([]string, 0, len(list)+1)
	out = append(out, val)
	for _, x := range list {
		if !strings.EqualFold(x, val) {
			out = append(out, x)
			if len(out) >= maxLen {
				break
			}
		}
	}
	return out
}

func (tm *TrafficMonitor) IngestConnections(conns []mihomoConnItem, now int64) {
	tm.mu.Lock()
	defer tm.mu.Unlock()
	if !tm.enabled {
		return
	}
	if now == 0 {
		now = time.Now().Unix()
	}

	for _, d := range tm.domains {
		d.ActiveCount = 0
	}
	for _, p := range tm.processes {
		p.ActiveCount = 0
		for _, ph := range p.hostMap {
			ph.ActiveCount = 0
		}
	}

	activeSeen := make(map[string]connSeenState, len(conns))

	for _, c := range conns {
		track, ok := classifyMihomoConnection(c)
		if !ok {
			continue
		}
		host := strings.ToLower(strings.TrimSpace(c.Metadata.Host))
		if host == "" {
			host = strings.TrimSpace(c.Metadata.DestinationIP)
		}
		if host == "" {
			continue
		}
		proc := strings.TrimSpace(c.Metadata.Process)
		procPath := strings.TrimSpace(c.Metadata.ProcessPath)
		ruleLabel := formatMihomoRuleLabel(c.Rule, c.RulePayload)
		rawRule := strings.TrimSpace(c.Rule)
		if rp := strings.TrimSpace(c.RulePayload); rp != "" {
			rawRule += ":" + rp
		}

		var isNew bool
		var dUp, dDown int64
		if c.ID != "" {
			if prev, exists := tm.seenConns[c.ID]; exists {
				if c.Upload > prev.upload {
					dUp = c.Upload - prev.upload
				}
				if c.Download > prev.download {
					dDown = c.Download - prev.download
				}
			} else {
				isNew = true
				dUp = c.Upload
				dDown = c.Download
			}
			activeSeen[c.ID] = connSeenState{upload: c.Upload, download: c.Download}
		} else {
			isNew = true
			dUp = c.Upload
			dDown = c.Download
		}

		chainParts := make([]string, 0, len(c.Chains))
		for i := len(c.Chains) - 1; i >= 0; i-- {
			ch := c.Chains[i]
			if ch != exitGuardGroupName && ch != fastTrackGroupName {
				chainParts = append(chainParts, ch)
			}
		}
		chainStr := strings.Join(chainParts, " → ")

		// 1. Update Domain+Track record
		domKey := track + "|" + host
		rec, exists := tm.domains[domKey]
		if !exists {
			rec = &MonitorDomainRecord{
				Host:      host,
				Track:     track,
				FirstSeen: now,
				Processes: []string{},
			}
			tm.domains[domKey] = rec
		}
		rec.ActiveCount++
		rec.LastSeen = now
		if isNew {
			rec.HitCount++
		}
		rec.Upload += dUp
		rec.Download += dDown
		if proc != "" {
			rec.Processes = appendUniqueFront(rec.Processes, proc, 6)
		}
		if ruleLabel != "" {
			rec.LastRule = ruleLabel
		}
		if rawRule != "" {
			rec.RawRule = rawRule
		}
		if chainStr != "" {
			rec.LastChain = chainStr
		}

		// 2. Update Process/Path live stats + per-process full host details
		if proc != "" || procPath != "" {
			pKey := strings.ToLower(procPath)
			if pKey == "" {
				pKey = "name|" + strings.ToLower(proc)
			}
			ps, pExists := tm.processes[pKey]
			if !pExists {
				ps = &MonitorProcessStat{
					Process:     proc,
					ProcessPath: procPath,
					RecentHosts: []string{},
					hostMap:     make(map[string]*MonitorProcessHost),
				}
				tm.processes[pKey] = ps
			}
			if ps.Process == "" && proc != "" {
				ps.Process = proc
			}
			if ps.ProcessPath == "" && procPath != "" {
				ps.ProcessPath = procPath
			}
			ps.ActiveCount++
			ps.LastSeen = now
			ps.LastTrack = track
			if ruleLabel != "" {
				ps.LastRule = ruleLabel
			}
			ps.RecentHosts = appendUniqueFront(ps.RecentHosts, host, 8)
			if isNew {
				switch track {
				case "guard_ssfp", "guard":
					ps.GuardHits++
				case "fast":
					ps.FastHits++
				case "direct":
					ps.DirectHits++
				case "reject":
					ps.RejectHits++
				}
			}

			// Record full per-host detail under this process
			if ps.hostMap == nil {
				ps.hostMap = make(map[string]*MonitorProcessHost)
			}
			ph, phExists := ps.hostMap[domKey]
			if !phExists {
				ph = &MonitorProcessHost{
					Host:  host,
					Track: track,
				}
				ps.hostMap[domKey] = ph
			}
			ph.ActiveCount++
			ph.LastSeen = now
			if isNew {
				ph.HitCount++
			}
			ph.Upload += dUp
			ph.Download += dDown
			if ruleLabel != "" {
				ph.LastRule = ruleLabel
			}
			if len(ps.hostMap) > maxMonitorProcessHosts {
				var oldestKey string
				var oldestTs int64 = 1<<62 - 1
				for hk, hv := range ps.hostMap {
					if hv.LastSeen < oldestTs {
						oldestTs = hv.LastSeen
						oldestKey = hk
					}
				}
				if oldestKey != "" {
					delete(ps.hostMap, oldestKey)
				}
			}
		}
	}

	tm.seenConns = activeSeen

	if len(tm.domains) > maxMonitorDomains {
		type kv struct {
			k  string
			ts int64
		}
		items := make([]kv, 0, len(tm.domains))
		for k, v := range tm.domains {
			items = append(items, kv{k: k, ts: v.LastSeen})
		}
		sort.Slice(items, func(i, j int) bool { return items[i].ts < items[j].ts })
		drop := len(tm.domains) - maxMonitorDomains
		for i := 0; i < drop; i++ {
			delete(tm.domains, items[i].k)
		}
	}
	if len(tm.processes) > maxMonitorProcesses {
		type kv struct {
			k  string
			ts int64
		}
		items := make([]kv, 0, len(tm.processes))
		for k, v := range tm.processes {
			items = append(items, kv{k: k, ts: v.LastSeen})
		}
		sort.Slice(items, func(i, j int) bool { return items[i].ts < items[j].ts })
		drop := len(tm.processes) - maxMonitorProcesses
		for i := 0; i < drop; i++ {
			delete(tm.processes, items[i].k)
		}
	}
}

func (tm *TrafficMonitor) Snapshot() TrafficMonitorSnapshot {
	tm.mu.Lock()
	defer tm.mu.Unlock()
	snap := TrafficMonitorSnapshot{
		Enabled:   tm.enabled,
		StartedAt: tm.startedAt,
		Domains:   make([]MonitorDomainRecord, 0, len(tm.domains)),
		Processes: make([]MonitorProcessStat, 0, len(tm.processes)),
	}
	for _, d := range tm.domains {
		cp := *d
		cp.Processes = append([]string{}, d.Processes...)
		snap.Domains = append(snap.Domains, cp)
		switch d.Track {
		case "guard_ssfp", "guard":
			snap.Summary.Guard++
		case "fast":
			snap.Summary.Fast++
		case "direct":
			snap.Summary.Direct++
		case "reject":
			snap.Summary.Reject++
		}
		snap.Summary.Total++
	}
	sort.Slice(snap.Domains, func(i, j int) bool {
		if snap.Domains[i].LastSeen != snap.Domains[j].LastSeen {
			return snap.Domains[i].LastSeen > snap.Domains[j].LastSeen
		}
		return snap.Domains[i].HitCount > snap.Domains[j].HitCount
	})
	for _, p := range tm.processes {
		cp := *p
		cp.hostMap = nil
		cp.RecentHosts = append([]string{}, p.RecentHosts...)
		cp.Hosts = make([]MonitorProcessHost, 0, len(p.hostMap))
		for _, ph := range p.hostMap {
			cp.Hosts = append(cp.Hosts, *ph)
		}
		sort.Slice(cp.Hosts, func(i, j int) bool {
			if cp.Hosts[i].LastSeen != cp.Hosts[j].LastSeen {
				return cp.Hosts[i].LastSeen > cp.Hosts[j].LastSeen
			}
			return cp.Hosts[i].HitCount > cp.Hosts[j].HitCount
		})
		snap.Processes = append(snap.Processes, cp)
	}
	sort.Slice(snap.Processes, func(i, j int) bool {
		return snap.Processes[i].LastSeen > snap.Processes[j].LastSeen
	})
	return snap
}

func (m *CoreManager) SampleTrafficMonitorOnce(ctx context.Context) {
	if m == nil || m.monitor == nil || !m.monitor.IsEnabled() || !m.IsRunning() {
		return
	}
	raw, code, err := clashRequest(ctx, m.controllerBaseURL(), m.secret, http.MethodGet, "/connections", nil, 2*time.Second)
	if err != nil || code != http.StatusOK || len(raw) == 0 {
		return
	}
	var payload struct {
		Connections []mihomoConnItem `json:"connections"`
	}
	if json.Unmarshal(raw, &payload) != nil {
		return
	}
	m.monitor.IngestConnections(payload.Connections, time.Now().Unix())
}

func (m *CoreManager) StartTrafficMonitorLoop(ctx context.Context) {
	if m == nil || m.monitor == nil {
		return
	}
	go func() {
		tk := time.NewTicker(1800 * time.Millisecond)
		defer tk.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tk.C:
				if m.monitor.IsEnabled() && m.IsRunning() {
					sCtx, cancel := context.WithTimeout(ctx, 2500*time.Millisecond)
					m.SampleTrafficMonitorOnce(sCtx)
					cancel()
				}
			}
		}
	}()
}

func (m *CoreManager) TrafficMonitorSnapshot(ctx context.Context) TrafficMonitorSnapshot {
	if m == nil || m.monitor == nil {
		return TrafficMonitorSnapshot{
			Domains:   []MonitorDomainRecord{},
			Processes: []MonitorProcessStat{},
		}
	}
	if m.monitor.IsEnabled() && m.IsRunning() {
		sCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		m.SampleTrafficMonitorOnce(sCtx)
		cancel()
	}
	return m.monitor.Snapshot()
}

func (m *CoreManager) ControlTrafficMonitor(ctx context.Context, action string) TrafficMonitorSnapshot {
	if m == nil || m.monitor == nil {
		return TrafficMonitorSnapshot{
			Domains:   []MonitorDomainRecord{},
			Processes: []MonitorProcessStat{},
		}
	}
	switch strings.ToLower(strings.TrimSpace(action)) {
	case "start", "enable", "on":
		m.monitor.SetEnabled(true)
		m.SampleTrafficMonitorOnce(ctx)
	case "stop", "disable", "off":
		m.monitor.SetEnabled(false)
	case "clear", "reset":
		m.monitor.Clear()
		if m.monitor.IsEnabled() {
			m.SampleTrafficMonitorOnce(ctx)
		}
	}
	return m.monitor.Snapshot()
}
