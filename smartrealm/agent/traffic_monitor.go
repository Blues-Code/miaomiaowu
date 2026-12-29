package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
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
	Host              string   `json:"host"`
	Track             string   `json:"track"` // guard_ssfp | guard | fast | direct | reject
	HitCount          int      `json:"hitCount"`
	ActiveCount       int      `json:"activeCount"`
	Upload            int64    `json:"upload"`
	Download          int64    `json:"download"`
	FirstSeen         int64    `json:"firstSeen"`
	LastSeen          int64    `json:"lastSeen"`
	Processes         []string `json:"processes"`
	LastRule          string   `json:"lastRule"`
	RawRule           string   `json:"rawRule,omitempty"`
	LastChain         string   `json:"lastChain,omitempty"`
	ClaudeProtected   bool     `json:"claudeProtected,omitempty"`
	ClaudeThirdParty  bool     `json:"claudeThirdParty,omitempty"`
	ClaudeIntercepted int      `json:"claudeIntercepted,omitempty"`
	DescendantOf      string   `json:"descendantOf,omitempty"`
}

// MonitorProcessHost records per-domain telemetry under a specific process/app so the UI
// can expand any app row and inspect every domain that app has requested.
type MonitorProcessHost struct {
	Host              string `json:"host"`
	Track             string `json:"track"` // guard_ssfp | guard | fast | direct | reject
	HitCount          int    `json:"hitCount"`
	ActiveCount       int    `json:"activeCount"`
	Upload            int64  `json:"upload"`
	Download          int64  `json:"download"`
	LastRule          string `json:"lastRule"`
	LastSeen          int64  `json:"lastSeen"`
	ClaudeProtected   bool   `json:"claudeProtected,omitempty"`
	ClaudeThirdParty  bool   `json:"claudeThirdParty,omitempty"`
	ClaudeIntercepted int    `json:"claudeIntercepted,omitempty"`
	DescendantOf      string `json:"descendantOf,omitempty"`
}

type MonitorProcessStat struct {
	Process           string               `json:"process"`
	ProcessPath       string               `json:"processPath,omitempty"`
	GuardHits         int                  `json:"guardHits"`
	FastHits          int                  `json:"fastHits"`
	DirectHits        int                  `json:"directHits"`
	RejectHits        int                  `json:"rejectHits"`
	ActiveCount       int                  `json:"activeCount"`
	LastTrack         string               `json:"lastTrack"`
	LastRule          string               `json:"lastRule"`
	RecentHosts       []string             `json:"recentHosts"`
	Hosts             []MonitorProcessHost `json:"hosts"`
	LastSeen          int64                `json:"lastSeen"`
	ClaudeProtected   bool                 `json:"claudeProtected,omitempty"`
	ClaudeIntercepted int                  `json:"claudeIntercepted,omitempty"`
	DescendantOf      string               `json:"descendantOf,omitempty"`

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
	Enabled     bool                    `json:"enabled"`
	StartedAt   int64                   `json:"startedAt"`
	Summary     TrafficMonitorSummary   `json:"summary"`
	Domains     []MonitorDomainRecord   `json:"domains"`
	Processes   []MonitorProcessStat    `json:"processes"`
	Descendants []DescendantProcessInfo `json:"descendants"`
	Sync        *SecuritySyncStatus     `json:"sync,omitempty"`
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
		SourceIP        string `json:"sourceIP"`
		SourcePort      string `json:"sourcePort"`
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
	mu                 sync.Mutex
	enabled            bool
	startedAt          int64
	seenConns          map[string]connSeenState
	domains            map[string]*MonitorDomainRecord
	processes          map[string]*MonitorProcessStat
	descendants        []DescendantProcessInfo
	customGuardDomains []string
	exemptFastDomains  []string
	controlHost        string
}

func (tm *TrafficMonitor) SetGuardPolicyContext(customGuardDomains, exemptFastDomains []string, controlHost string) {
	tm.mu.Lock()
	defer tm.mu.Unlock()
	tm.customGuardDomains = append([]string(nil), customGuardDomains...)
	tm.exemptFastDomains = append([]string(nil), exemptFastDomains...)
	tm.controlHost = strings.TrimSpace(controlHost)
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
	hasFastGroup := false
	hasFastHop := false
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
			hasFastGroup = true
		case strings.HasPrefix(ch, "Hop ·"):
			hasFastHop = true
		}
	}
	// Internal dialer-proxy outer hops (type=Inner) use bare "Hop · ..." chains to carry outer
	// residential tunnels — never double-count them as user fast-track requests.
	if strings.EqualFold(strings.TrimSpace(c.Metadata.Type), "Inner") && !hasGuard && !hasFastGroup {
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
	if hasFastGroup || hasFastHop {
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
		if strings.Contains(strings.ToLower(p), "(claude|anthropic)") {
			return "Claude 全系铁锁拦截"
		}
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
		if strings.Contains(strings.ToLower(p), "(claude|anthropic)") {
			return "Claude 全系铁锁拦截"
		}
		clean := strings.TrimPrefix(p, "(?i)^")
		clean = strings.TrimSuffix(clean, "$")
		clean = strings.TrimSuffix(clean, `(\.exe)?`)
		clean = strings.ReplaceAll(clean, `\.`, ".")
		if clean != "" {
			return "进程规则 · " + clean
		}
		return "进程规则"
	case rl == "domainsuffix" || rl == "domain" || rl == "domainkeyword" || rl == "domainregex":
		if rl == "domainregex" && strings.Contains(strings.ToLower(p), "ipv6") {
			return "IPv6 防泄漏阻断"
		}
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

// isLocalOrPrivateDest returns true for loopback, RFC1918 LAN, link-local, ULA, or CGNAT/Mesh
// destinations so runtime Claude leak-watchdog never severs local MCP or LAN calls.
func isLocalOrPrivateDest(host, dstIP string) bool {
	checkHost := func(h string) bool {
		lh := strings.ToLower(strings.TrimSpace(h))
		if lh == "" {
			return false
		}
		if lh == "localhost" || strings.HasSuffix(lh, ".local") || strings.HasSuffix(lh, ".localhost") {
			return true
		}
		ip := net.ParseIP(strings.Trim(lh, "[]"))
		if ip == nil {
			return false
		}
		if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsUnspecified() {
			return true
		}
		if ip4 := ip.To4(); ip4 != nil && ip4[0] == 100 && ip4[1] >= 64 && ip4[1] <= 127 {
			return true
		}
		return false
	}
	if checkHost(host) {
		return true
	}
	if host == "" && checkHost(dstIP) {
		return true
	}
	return false
}

// isLeakedClaudeConn returns true if a live Mihomo connection originates from a Claude/Anthropic process
// and is escaping onto a non-guard track (SR-FAST or public DIRECT) instead of SR-EXIT-GUARD.
func isLeakedClaudeConn(c mihomoConnItem, track string) bool {
	if !isClaudeProcess(c.Metadata.Process, c.Metadata.ProcessPath) {
		return false
	}
	if track == "guard_ssfp" || track == "guard" || track == "reject" {
		return false
	}
	if track == "fast" {
		return true
	}
	if track == "direct" {
		return !isLocalOrPrivateDest(c.Metadata.Host, c.Metadata.DestinationIP)
	}
	return false
}

func (tm *TrafficMonitor) SetDescendants(list []DescendantProcessInfo) {
	tm.mu.Lock()
	defer tm.mu.Unlock()
	if len(list) == 0 {
		tm.descendants = nil
		return
	}
	cp := make([]DescendantProcessInfo, len(list))
	copy(cp, list)
	tm.descendants = cp
}

func matchDedicatedDescendant(proc, procPath string, descendants []DescendantProcessInfo) (DescendantProcessInfo, bool) {
	if len(descendants) == 0 {
		return DescendantProcessInfo{}, false
	}
	pLow := strings.ToLower(strings.TrimSpace(proc))
	pathLow := strings.ToLower(strings.TrimSpace(procPath))
	for _, d := range descendants {
		entry := osProcEntry{PID: d.ChildPID, Comm: d.ChildPath, BaseName: strings.ToLower(d.ChildName)}
		if !isDedicatedDescendantBinary(entry) {
			continue
		}
		if pathLow != "" && d.ChildPath != "" && strings.EqualFold(pathLow, d.ChildPath) {
			return d, true
		}
		if pLow != "" && strings.EqualFold(strings.TrimSuffix(pLow, ".exe"), strings.TrimSuffix(strings.ToLower(d.ChildName), ".exe")) {
			return d, true
		}
	}
	return DescendantProcessInfo{}, false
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
		descMatch, isDesc := matchDedicatedDescendant(proc, procPath, tm.descendants)
		claudeProc := isClaudeProcess(proc, procPath) || (isDesc && descMatch.IsClaude)
		descendantOf := ""
		if isDesc {
			descendantOf = descMatch.ParentAppName
		}
		claudeThirdParty := claudeProc && !isAnthropicFirstPartyDomain(host) && !isLocalOrPrivateDest(host, c.Metadata.DestinationIP)
		directClaudeLeak := isLeakedClaudeConn(c, track)
		descLeaked := isDesc && descMatch.NetworkLock &&
			(track == "fast" || (track == "direct" && !isLocalOrPrivateDest(host, c.Metadata.DestinationIP))) &&
			!isDescendantExemptDomain(host, tm.customGuardDomains, tm.exemptFastDomains, tm.controlHost)
		claudeLeaked := directClaudeLeak || descLeaked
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
		if claudeProc {
			rec.ClaudeProtected = true
		}
		if claudeThirdParty {
			rec.ClaudeThirdParty = true
		}
		if claudeLeaked && isNew {
			rec.ClaudeIntercepted++
		}
		if descendantOf != "" && rec.DescendantOf == "" {
			rec.DescendantOf = descendantOf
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
			if claudeProc {
				ps.ClaudeProtected = true
			}
			if claudeLeaked && isNew {
				ps.ClaudeIntercepted++
			}
			if descendantOf != "" {
				ps.DescendantOf = descendantOf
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
			if claudeProc {
				ph.ClaudeProtected = true
			}
			if claudeThirdParty {
				ph.ClaudeThirdParty = true
			}
			if claudeLeaked && isNew {
				ph.ClaudeIntercepted++
			}
			if descendantOf != "" {
				ph.DescendantOf = descendantOf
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
		Enabled:     tm.enabled,
		StartedAt:   tm.startedAt,
		Domains:     make([]MonitorDomainRecord, 0, len(tm.domains)),
		Processes:   make([]MonitorProcessStat, 0, len(tm.processes)),
		Descendants: make([]DescendantProcessInfo, 0, len(tm.descendants)),
	}
	if len(tm.descendants) > 0 {
		snap.Descendants = append(snap.Descendants, tm.descendants...)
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

type lockMatchResult struct {
	locked         bool
	reason         string
	isDirectParent bool
}

func matchLockedNetworkConn(
	c mihomoConnItem,
	track string,
	rules []AppRouteRule,
	descendants []DescendantProcessInfo,
	socketOwners map[string]int,
) (locked bool, reason string) {
	res := evaluateLockedNetworkConn(c, track, rules, descendants, socketOwners, nil, nil, "")
	return res.locked, res.reason
}

func evaluateLockedNetworkConn(
	c mihomoConnItem,
	track string,
	rules []AppRouteRule,
	descendants []DescendantProcessInfo,
	socketOwners map[string]int,
	customGuardDomains []string,
	exemptFastDomains []string,
	controlHost string,
) lockMatchResult {
	if track == "guard_ssfp" || track == "guard" || track == "reject" {
		return lockMatchResult{}
	}
	if track == "direct" && isLocalOrPrivateDest(c.Metadata.Host, c.Metadata.DestinationIP) {
		return lockMatchResult{}
	}
	// Never sever connections to the user's own configured SmartRealm control server.
	if ch := sanitizeDomainEntry(controlHost); ch != "" {
		if h := sanitizeDomainEntry(c.Metadata.Host); h != "" && (h == ch || strings.HasSuffix(h, "."+ch)) {
			return lockMatchResult{}
		}
	}
	// 1. Check explicit per-app rules FIRST (respects user overrides on Claude or any other app)
	procEntry := osProcEntry{
		Comm:     c.Metadata.ProcessPath,
		BaseName: strings.ToLower(strings.TrimSpace(c.Metadata.Process)),
	}
	for _, r := range rules {
		if matchOSProcToAppRule(procEntry, r) {
			if r.Policy == "guard" && ruleNetworkLock(r) {
				return lockMatchResult{locked: true, reason: r.Name + " 网络锁", isDirectParent: true}
			}
			return lockMatchResult{}
		}
	}
	// 2. Default Claude / Anthropic network lock when user has NOT explicitly overridden this app
	if isClaudeProcess(c.Metadata.Process, c.Metadata.ProcessPath) {
		return lockMatchResult{locked: true, reason: "Claude 默认家宽锁", isDirectParent: true}
	}
	// 3. Descendant process match for any guard rule with IncludeChildren + NetworkLock enabled.
	// Benign developer infrastructure (npm/github/docker/pypi/etc. + user exemptFastDomains) is NOT
	// severed on descendant processes so coding agents can build/fetch packages without whack-a-mole kills.
	if len(descendants) == 0 {
		return lockMatchResult{}
	}
	if isDescendantExemptDomain(c.Metadata.Host, customGuardDomains, exemptFastDomains, controlHost) {
		return lockMatchResult{}
	}
	pLow := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(c.Metadata.Process), ".exe"))
	pathLow := strings.ToLower(strings.TrimSpace(c.Metadata.ProcessPath))
	var candidateDescs []DescendantProcessInfo
	for _, d := range descendants {
		if !d.NetworkLock {
			continue
		}
		dBase := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(d.ChildName), ".exe"))
		if (pathLow != "" && d.ChildPath != "" && strings.EqualFold(pathLow, d.ChildPath)) ||
			(pLow != "" && dBase != "" && pLow == dBase) {
			candidateDescs = append(candidateDescs, d)
		}
	}
	if len(candidateDescs) == 0 {
		return lockMatchResult{}
	}
	// If it's a dedicated descendant binary (not shared node/python/curl), match directly by binary path
	for _, d := range candidateDescs {
		entry := osProcEntry{PID: d.ChildPID, Comm: d.ChildPath, BaseName: strings.ToLower(d.ChildName)}
		if isDedicatedDescendantBinary(entry) {
			return lockMatchResult{locked: true, reason: d.ParentAppName + " 派生进程网络锁", isDirectParent: false}
		}
	}
	// For shared runtimes (node/python/curl), verify exact socket-owning PID from the batched PID-scoped map
	if len(socketOwners) > 0 && strings.TrimSpace(c.Metadata.SourcePort) != "" {
		proto := strings.ToLower(strings.TrimSpace(c.Metadata.Network))
		if proto == "" {
			proto = "tcp"
		}
		ownerPID := socketOwners[proto+":"+strings.TrimSpace(c.Metadata.SourcePort)]
		if ownerPID > 0 {
			for _, d := range candidateDescs {
				if d.ChildPID == ownerPID {
					return lockMatchResult{locked: true, reason: d.ParentAppName + " 派生进程网络锁", isDirectParent: false}
				}
			}
		}
	}
	return lockMatchResult{}
}

func (m *CoreManager) enforceNetworkLockOnConns(
	ctx context.Context,
	conns []mihomoConnItem,
	rules []AppRouteRule,
	descendants []DescendantProcessInfo,
	socketResolver func(ctx context.Context, pids []int) map[string]int,
) int {
	if m == nil || len(conns) == 0 {
		return 0
	}
	m.mu.Lock()
	customGuardDomains := append([]string(nil), m.splitCfg.CustomDomains...)
	exemptFastDomains := append([]string(nil), m.splitCfg.ExemptFastDomains...)
	splitMode := normalizeSplitMode(m.splitCfg.Mode)
	controlHost := ""
	if m.cfg != nil && strings.TrimSpace(m.cfg.Server) != "" {
		if u, err := url.Parse(strings.TrimSpace(m.cfg.Server)); err == nil {
			controlHost = u.Hostname()
		}
	}
	m.mu.Unlock()

	// Collect candidate shared-runtime descendant PIDs ONLY if a live non-guard, non-exempt connection actually matches one
	var sharedDescPIDs []int
	if socketResolver != nil && len(descendants) > 0 {
		sharedByName := make(map[string][]int)
		for _, d := range descendants {
			if !d.NetworkLock || d.ChildPID <= 0 {
				continue
			}
			entry := osProcEntry{PID: d.ChildPID, Comm: d.ChildPath, BaseName: strings.ToLower(d.ChildName)}
			if !isDedicatedDescendantBinary(entry) {
				key := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(d.ChildName), ".exe"))
				if key != "" {
					sharedByName[key] = append(sharedByName[key], d.ChildPID)
				}
			}
		}
		if len(sharedByName) > 0 {
			for _, c := range conns {
				if c.ID == "" || strings.TrimSpace(c.Metadata.SourcePort) == "" {
					continue
				}
				track, ok := classifyMihomoConnection(c)
				if !ok || track == "guard_ssfp" || track == "guard" || track == "reject" {
					continue
				}
				if track == "direct" && isLocalOrPrivateDest(c.Metadata.Host, c.Metadata.DestinationIP) {
					continue
				}
				if isDescendantExemptDomain(c.Metadata.Host, customGuardDomains, exemptFastDomains, controlHost) {
					continue
				}
				pKey := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(c.Metadata.Process), ".exe"))
				if pids := sharedByName[pKey]; len(pids) > 0 {
					sharedDescPIDs = append(sharedDescPIDs, pids...)
				}
			}
		}
	}
	var socketOwners map[string]int
	if len(sharedDescPIDs) > 0 && ctx.Err() == nil {
		socketOwners = socketResolver(ctx, sharedDescPIDs)
	}

	ctrlBase := m.controllerBaseURL()
	secret := m.secret
	var severedHosts []string
	severedSet := make(map[string]struct{})
	var autoHealHosts []string
	autoHealSet := make(map[string]struct{})
	closed := 0
	for _, c := range conns {
		if ctx.Err() != nil {
			break
		}
		if c.ID == "" {
			continue
		}
		track, ok := classifyMihomoConnection(c)
		if !ok {
			continue
		}
		match := evaluateLockedNetworkConn(c, track, rules, descendants, socketOwners, customGuardDomains, exemptFastDomains, controlHost)
		if !match.locked {
			continue
		}
		sCtx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
		_, sc, err := clashRequest(sCtx, ctrlBase, secret, http.MethodDelete, "/connections/"+url.PathEscape(c.ID), nil, 1500*time.Millisecond)
		cancel()
		if err == nil && sc >= 200 && sc < 400 {
			closed++
			h := strings.TrimSpace(c.Metadata.Host)
			if h == "" {
				h = strings.TrimSpace(c.Metadata.DestinationIP)
			}
			label := fmt.Sprintf("[%s] %s → %s (%s)", match.reason, strings.TrimSpace(c.Metadata.Process), h, track)
			if _, dup := severedSet[label]; !dup && len(severedHosts) < 6 {
				severedSet[label] = struct{}{}
				severedHosts = append(severedHosts, label)
			}
			// Nominate genuine leaked domain for closed-loop auto-heal into Mihomo SR-EXIT-GUARD rules
			// so subsequent retries enter the residential IP on packet #1 (0ms) instead of looping.
			if splitMode == "smart" {
				if dom := normalizeAutoHealDomain(c.Metadata.Host); dom != "" &&
					!isDomainProtectedBySmartSplit(dom, customGuardDomains) &&
					(match.isDirectParent || !isDescendantExemptDomain(dom, customGuardDomains, exemptFastDomains, controlHost)) {
					if _, dup := autoHealSet[dom]; !dup && len(autoHealHosts) < 6 {
						autoHealSet[dom] = struct{}{}
						autoHealHosts = append(autoHealHosts, dom)
					}
				}
			}
		}
	}
	if closed > 0 {
		if len(autoHealHosts) > 0 && m.cfg != nil && m.cfgPath != "" {
			m.recordSecurityEvent(
				"rule",
				"warn",
				"网络锁已拦截偏离家宽连接",
				fmt.Sprintf("已主动切断 %d 条偏离家宽连接，正在自动写入固定家宽规则（%s）：%s", closed, strings.Join(autoHealHosts, ", "), strings.Join(severedHosts, "；")),
			)
			go func(hosts []string) {
				hCtx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
				defer cancel()
				_, _ = m.AddAutoHealedGuardDomains(hCtx, hosts)
			}(autoHealHosts)
		} else {
			m.recordSecurityEvent(
				"rule",
				"warn",
				"网络锁已拦截偏离家宽连接",
				fmt.Sprintf("已主动切断 %d 条偏离家宽的外网连接：%s", closed, strings.Join(severedHosts, "；")),
			)
		}
	}
	return closed
}

func (m *CoreManager) SampleTrafficMonitorOnce(ctx context.Context) {
	if m == nil {
		return
	}
	baseURL, secret, isBuiltin := m.activeMonitorEndpoint()
	if baseURL == "" {
		return
	}
	m.sampleMu.Lock()
	defer m.sampleMu.Unlock()
	baseURL, secret, isBuiltin = m.activeMonitorEndpoint()
	if baseURL == "" {
		return
	}
	raw, code, err := clashRequest(ctx, baseURL, secret, http.MethodGet, "/connections", nil, 2*time.Second)
	if err != nil || code != http.StatusOK || len(raw) == 0 {
		return
	}
	var payload struct {
		Connections []mihomoConnItem `json:"connections"`
	}
	if json.Unmarshal(raw, &payload) != nil {
		return
	}
	m.mu.Lock()
	rulesSnap := sanitizeAppRules(m.splitCfg.AppRules)
	customGuardDomains := append([]string(nil), m.splitCfg.CustomDomains...)
	exemptFastDomains := append([]string(nil), m.splitCfg.ExemptFastDomains...)
	controlHost := ""
	if m.cfg != nil && strings.TrimSpace(m.cfg.Server) != "" {
		if u, err := url.Parse(strings.TrimSpace(m.cfg.Server)); err == nil {
			controlHost = u.Hostname()
		}
	}
	m.mu.Unlock()
	descendants := resolveGuardedDescendants(scanOSProcessTree(), rulesSnap)
	if m.monitor != nil {
		m.monitor.SetGuardPolicyContext(customGuardDomains, exemptFastDomains, controlHost)
		m.monitor.SetDescendants(descendants)
		if m.monitor.IsEnabled() {
			m.monitor.IngestConnections(payload.Connections, time.Now().Unix())
		}
	}
	// Active Network Lock severing & auto-heal run ONLY on the SmartRealm built-in core;
	// external v2rayN/Clash mode stays 100% read-only telemetry so we never interfere with external proxies.
	if isBuiltin {
		m.enforceNetworkLockOnConns(ctx, payload.Connections, rulesSnap, descendants, resolveDescendantSockets)
	}
	m.lastSampleAt = time.Now()
}

func (m *CoreManager) StartTrafficMonitorLoop(ctx context.Context) {
	if m == nil {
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
				if m.HasActiveMonitorEndpoint() && !m.IsCustomProfileActive() {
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
			Domains:     []MonitorDomainRecord{},
			Processes:   []MonitorProcessStat{},
			Descendants: []DescendantProcessInfo{},
		}
	}
	if m.monitor.IsEnabled() && m.HasActiveMonitorEndpoint() && !m.IsCustomProfileActive() {
		m.sampleMu.Lock()
		fresh := time.Since(m.lastSampleAt) < 800*time.Millisecond
		m.sampleMu.Unlock()
		if !fresh {
			sCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
			m.SampleTrafficMonitorOnce(sCtx)
			cancel()
		}
	}
	snap := m.monitor.Snapshot()
	st := m.SecuritySyncStatus()
	snap.Sync = &st
	return snap
}

func (m *CoreManager) ControlTrafficMonitor(ctx context.Context, action string) TrafficMonitorSnapshot {
	if m == nil || m.monitor == nil {
		return TrafficMonitorSnapshot{
			Domains:     []MonitorDomainRecord{},
			Processes:   []MonitorProcessStat{},
			Descendants: []DescendantProcessInfo{},
		}
	}
	switch strings.ToLower(strings.TrimSpace(action)) {
	case "start", "enable", "on":
		m.monitor.SetEnabled(true)
		m.SampleTrafficMonitorOnce(ctx)
		_ = m.SaveSecurityStateNow()
	case "stop", "disable", "off":
		m.monitor.SetEnabled(false)
		_ = m.SaveSecurityStateNow()
	case "clear", "reset":
		// Flush unsent deltas to Web server BEFORE clearing local display so server analytics lose zero data
		sCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
		_ = m.SyncSecurityToCloud(sCtx)
		cancel()
		m.monitor.Clear()
		m.resetMonitorSyncWatermarks()
		if m.monitor.IsEnabled() {
			m.SampleTrafficMonitorOnce(ctx)
		}
		_ = m.SaveSecurityStateNow()
	}
	snap := m.monitor.Snapshot()
	st := m.SecuritySyncStatus()
	snap.Sync = &st
	return snap
}
