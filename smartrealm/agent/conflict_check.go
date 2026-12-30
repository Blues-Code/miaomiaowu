package main

import (
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// CompetingProxyProc describes a third-party proxy client or engine running alongside SmartRealm.
type CompetingProxyProc struct {
	Name string `json:"name"`
	PID  int    `json:"pid,omitempty"`
	Path string `json:"path,omitempty"`
}

// ProxyConflictReport summarizes competing proxy software, hijacked OS system proxy settings,
// open third-party proxy ports, and proxy environment variables that can cause double-proxy (套娃)
// or silently bypass SmartRealm's split routing and residential exit guard.
type ProxyConflictReport struct {
	HasConflict      bool                 `json:"hasConflict"`
	Severity         string               `json:"severity"` // "ok" | "warn" | "err"
	Summary          string               `json:"summary"`
	SysProxyHijacked bool                 `json:"sysProxyHijacked,omitempty"`
	SysProxyCurrent  string               `json:"sysProxyCurrent,omitempty"`
	CompetingProcs   []CompetingProxyProc `json:"competingProcs,omitempty"`
	CompetingPorts   []int                `json:"competingPorts,omitempty"`
	EnvVars          []string             `json:"envVars,omitempty"`
	CheckedAt        int64                `json:"checkedAt"`
}

type proxyConflictInputs struct {
	CoreRunning     bool
	SysProxyWanted  bool
	TunEnabled      bool
	ManagedCoreDir  string
	ManagedMihomoID int
	SelfPID         int
	SysProxyEnabled bool
	SysProxyHost    string
	SysProxyPort    int
	Procs           map[int]osProcEntry
	OpenPorts       []int
	Environ         []string
	NowUnix         int64
}

const proxyConflictCacheTTL = 20 * time.Second

var knownCompetingProxyPorts = []int{7890, 7897, 10808, 10809, 6152, 20170, 20171}

// parseWinProxyServerString extracts host and port from Windows Registry ProxyServer values
// such as "127.0.0.1:7890" or "http=127.0.0.1:10809;https=127.0.0.1:10809;socks=127.0.0.1:10808".
func parseWinProxyServerString(raw string) (string, int) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", 0
	}
	parts := strings.Split(s, ";")
	var firstHost string
	var firstPort int
	for _, part := range parts {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		if eq := strings.IndexByte(part, '='); eq > 0 {
			part = strings.TrimSpace(part[eq+1:])
		}
		part = strings.TrimPrefix(part, "http://")
		part = strings.TrimPrefix(part, "https://")
		part = strings.TrimPrefix(part, "socks5://")
		part = strings.TrimPrefix(part, "socks://")
		h, pStr, err := net.SplitHostPort(part)
		if err != nil {
			continue
		}
		p, err := strconv.Atoi(pStr)
		if err != nil || p <= 0 {
			continue
		}
		if !isOwnLoopbackProxy(h, p) {
			return h, p
		}
		if firstHost == "" {
			firstHost, firstPort = h, p
		}
	}
	return firstHost, firstPort
}

func classifyCompetingProxyProc(p osProcEntry, managedCoreDir string) (displayName string, ok bool) {
	comm := strings.TrimSpace(p.Comm)
	commLow := strings.ToLower(filepath.ToSlash(comm))
	if managedCoreDir != "" {
		dirLow := strings.ToLower(filepath.ToSlash(filepath.Clean(managedCoreDir)))
		if strings.HasPrefix(commLow, dirLow+"/") || commLow == dirLow {
			return "", false
		}
	}
	if strings.Contains(commLow, "smartrealm") || strings.Contains(commLow, "cloudrealm") {
		return "", false
	}

	base := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(p.BaseName), ".exe"))
	if base == "" && comm != "" {
		base = strings.ToLower(strings.TrimSuffix(filepath.Base(comm), ".exe"))
	}

	// Match exact known proxy binaries and well-known macOS/Windows GUI app bundles.
	switch base {
	case "v2rayn":
		return "v2rayN", true
	case "mihomo", "clash-meta", "clash.meta", "clash-verge-service", "verge-mihomo":
		return "Mihomo (外部)", true
	case "clash-verge", "clash verge":
		return "Clash Verge", true
	case "clash-nyanpasu", "clash nyanpasu":
		return "Clash Nyanpasu", true
	case "clashx", "clashx pro", "clashx meta":
		return "ClashX", true
	case "clash":
		return "Clash (外部)", true
	case "flclash", "flclashcore":
		return "FlClash", true
	case "hiddify", "hiddifynext", "hiddifycli":
		return "Hiddify", true
	case "sing-box":
		return "sing-box (外部)", true
	case "xray":
		return "Xray (外部)", true
	case "v2ray":
		return "v2ray (外部)", true
	case "surge", "surge-cli":
		return "Surge", true
	case "nekoray", "nekobox", "nekobox_core":
		return "NekoBox", true
	case "shadowsocksx-ng", "ss-local":
		return "Shadowsocks", true
	case "privoxy":
		return "Privoxy", true
	}

	// Check macOS .app bundle names in full path (e.g. /Applications/v2rayN.app/...)
	bundleChecks := []struct {
		substr string
		label  string
	}{
		{"/v2rayn.app/", "v2rayN"},
		{"/clash verge.app/", "Clash Verge"},
		{"/clashx.app/", "ClashX"},
		{"/clashx pro.app/", "ClashX Pro"},
		{"/clashx meta.app/", "ClashX Meta"},
		{"/flclash.app/", "FlClash"},
		{"/hiddify.app/", "Hiddify"},
		{"/surge.app/", "Surge"},
		{"/clash nyanpasu.app/", "Clash Nyanpasu"},
		{"/shadowsocksx-ng.app/", "ShadowsocksX-NG"},
	}
	for _, bc := range bundleChecks {
		if strings.Contains(commLow, bc.substr) {
			return bc.label, true
		}
	}
	return "", false
}

func isOwnLoopbackProxy(host string, port int) bool {
	h := strings.TrimSpace(strings.ToLower(host))
	return (h == "127.0.0.1" || h == "localhost" || h == "::1") && port == managedMixedPort
}

func parseCompetingProxyEnvVars(environ []string) []string {
	keys := map[string]bool{
		"HTTP_PROXY":  true,
		"HTTPS_PROXY": true,
		"ALL_PROXY":   true,
	}
	seen := make(map[string]bool)
	var out []string
	for _, kv := range environ {
		eq := strings.IndexByte(kv, '=')
		if eq <= 0 {
			continue
		}
		k := strings.ToUpper(strings.TrimSpace(kv[:eq]))
		if !keys[k] {
			continue
		}
		val := strings.TrimSpace(kv[eq+1:])
		if val == "" {
			continue
		}
		rawURL := val
		if !strings.Contains(rawURL, "://") {
			rawURL = "http://" + rawURL
		}
		u, err := url.Parse(rawURL)
		if err != nil || u.Host == "" {
			continue
		}
		p, _ := strconv.Atoi(u.Port())
		if isOwnLoopbackProxy(u.Hostname(), p) {
			continue
		}
		// Redact any embedded credentials before reporting.
		sanitized := u.Scheme + "://" + u.Host
		entry := k + "=" + sanitized
		if !seen[entry] {
			seen[entry] = true
			out = append(out, entry)
		}
	}
	sort.Strings(out)
	return out
}

func probeCompetingProxyPorts() []int {
	var mu sync.Mutex
	var wg sync.WaitGroup
	var open []int
	for _, port := range knownCompetingProxyPorts {
		if port == managedMixedPort || port == managedCtrlPort {
			continue
		}
		wg.Add(1)
		go func(p int) {
			defer wg.Done()
			conn, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", p), 80*time.Millisecond)
			if err != nil {
				return
			}
			_ = conn.Close()
			mu.Lock()
			open = append(open, p)
			mu.Unlock()
		}(port)
	}
	wg.Wait()
	sort.Ints(open)
	return open
}

func analyzeProxyConflicts(in proxyConflictInputs) ProxyConflictReport {
	now := in.NowUnix
	if now <= 0 {
		now = time.Now().Unix()
	}
	rep := ProxyConflictReport{
		Severity:  "ok",
		Summary:   "未检测到第三方代理冲突或套娃",
		CheckedAt: now,
	}

	// 1. Check OS System Proxy integrity when built-in core is running.
	if in.CoreRunning {
		if in.SysProxyEnabled {
			if !isOwnLoopbackProxy(in.SysProxyHost, in.SysProxyPort) {
				rep.SysProxyHijacked = true
				if in.SysProxyHost != "" && in.SysProxyPort > 0 {
					rep.SysProxyCurrent = fmt.Sprintf("%s:%d", in.SysProxyHost, in.SysProxyPort)
				} else {
					rep.SysProxyCurrent = "第三方代理"
				}
			}
		} else if in.SysProxyWanted {
			rep.SysProxyHijacked = true
			rep.SysProxyCurrent = fmt.Sprintf("系统代理已关闭（未指向灵域 127.0.0.1:%d）", managedMixedPort)
		}
	}

	// 2. Detect competing proxy processes (excluding our own agent and managed Mihomo).
	seenNames := make(map[string]bool)
	var procs []CompetingProxyProc
	for pid, p := range in.Procs {
		if pid <= 0 || pid == in.SelfPID || (in.ManagedMihomoID > 0 && pid == in.ManagedMihomoID) {
			continue
		}
		name, ok := classifyCompetingProxyProc(p, in.ManagedCoreDir)
		if !ok {
			continue
		}
		key := strings.ToLower(name)
		if seenNames[key] {
			continue
		}
		seenNames[key] = true
		procs = append(procs, CompetingProxyProc{
			Name: name,
			PID:  pid,
			Path: strings.TrimSpace(p.Comm),
		})
	}
	sort.Slice(procs, func(i, j int) bool { return procs[i].Name < procs[j].Name })
	rep.CompetingProcs = procs

	// 3. Competing local proxy ports & env vars.
	if len(in.OpenPorts) > 0 {
		ports := make([]int, len(in.OpenPorts))
		copy(ports, in.OpenPorts)
		sort.Ints(ports)
		rep.CompetingPorts = ports
	}
	rep.EnvVars = parseCompetingProxyEnvVars(in.Environ)

	// 4. Synthesize severity & human-readable Chinese summary.
	var reasons []string
	if rep.SysProxyHijacked {
		if in.SysProxyEnabled {
			reasons = append(reasons, fmt.Sprintf("系统代理被指向 %s（预期 127.0.0.1:%d）", rep.SysProxyCurrent, managedMixedPort))
		} else {
			reasons = append(reasons, rep.SysProxyCurrent)
		}
	}
	if len(rep.CompetingProcs) > 0 {
		names := make([]string, 0, len(rep.CompetingProcs))
		for _, cp := range rep.CompetingProcs {
			names = append(names, cp.Name)
		}
		reasons = append(reasons, "检测到外部代理进程："+strings.Join(names, "、"))
	}
	// Only attach open third-party proxy ports when corroborated by a proxy process,
	// hijacked OS proxy, or proxy env var so unrelated local dev servers on 7890/etc. never false-alarm.
	if len(rep.CompetingPorts) > 0 && (rep.SysProxyHijacked || len(rep.CompetingProcs) > 0 || len(rep.EnvVars) > 0) {
		ps := make([]string, 0, len(rep.CompetingPorts))
		for _, p := range rep.CompetingPorts {
			ps = append(ps, strconv.Itoa(p))
		}
		reasons = append(reasons, "检测到第三方代理监听端口："+strings.Join(ps, "/"))
	}
	if len(rep.EnvVars) > 0 {
		reasons = append(reasons, "检测到外部代理环境变量："+strings.Join(rep.EnvVars, ", "))
	}

	if len(reasons) > 0 {
		rep.HasConflict = true
		if rep.SysProxyHijacked {
			rep.Severity = "err"
		} else {
			rep.Severity = "warn"
		}
		rep.Summary = strings.Join(reasons, "；")
	}
	return rep
}

func (m *CoreManager) managedMihomoPID() int {
	if m == nil {
		return 0
	}
	m.mu.Lock()
	if m.cmd != nil && m.cmd.Process != nil {
		pid := m.cmd.Process.Pid
		m.mu.Unlock()
		return pid
	}
	m.mu.Unlock()
	pid := m.readCorePIDFile()
	if pid <= 0 || !m.isManagedCorePath(processExePath(pid, scanOSProcessTree())) {
		return 0
	}
	return pid
}

// DetectProxyConflicts inspects OS system proxy, competing proxy apps, local proxy ports,
// and proxy environment variables, caching the result for 20s unless force=true.
func (m *CoreManager) DetectProxyConflicts(force bool) ProxyConflictReport {
	if m == nil {
		return ProxyConflictReport{Severity: "ok", Summary: "未检测到第三方代理冲突或套娃", CheckedAt: time.Now().Unix()}
	}
	if !force {
		m.conflictMu.Lock()
		if m.conflictCached != nil && time.Since(m.conflictCheckedAt) < proxyConflictCacheTTL {
			cp := *m.conflictCached
			m.conflictMu.Unlock()
			return cp
		}
		m.conflictMu.Unlock()
	}

	m.mu.Lock()
	coreRunning := m.running
	sysWanted := m.sysProxyOn
	tunOn := m.tunOn
	coreDir := m.coreDir()
	m.mu.Unlock()

	var wg sync.WaitGroup
	var sysEn bool
	var sysHost string
	var sysPort int
	var procs map[int]osProcEntry
	var openPorts []int

	wg.Add(3)
	go func() {
		defer wg.Done()
		sysEn, sysHost, sysPort = readSystemProxyState()
	}()
	go func() {
		defer wg.Done()
		procs = scanOSProcessTree()
	}()
	go func() {
		defer wg.Done()
		openPorts = probeCompetingProxyPorts()
	}()
	wg.Wait()

	rep := analyzeProxyConflicts(proxyConflictInputs{
		CoreRunning:     coreRunning,
		SysProxyWanted:  sysWanted,
		TunEnabled:      tunOn,
		ManagedCoreDir:  coreDir,
		ManagedMihomoID: m.managedMihomoPID(),
		SelfPID:         os.Getpid(),
		SysProxyEnabled: sysEn,
		SysProxyHost:    sysHost,
		SysProxyPort:    sysPort,
		Procs:           procs,
		OpenPorts:       openPorts,
		Environ:         os.Environ(),
		NowUnix:         time.Now().Unix(),
	})

	m.conflictMu.Lock()
	cp := rep
	m.conflictCached = &cp
	m.conflictCheckedAt = time.Now()
	m.conflictMu.Unlock()
	return rep
}

// snapshotProxyConflicts returns the cached proxy conflict report without blocking /api/state,
// triggering an asynchronous refresh when the cache is missing or older than 20s.
func (m *CoreManager) snapshotProxyConflicts() *ProxyConflictReport {
	if m == nil {
		return nil
	}
	m.conflictMu.Lock()
	var cached *ProxyConflictReport
	if m.conflictCached != nil {
		cp := *m.conflictCached
		cached = &cp
	}
	needRefresh := (m.conflictCached == nil || time.Since(m.conflictCheckedAt) >= proxyConflictCacheTTL) && !m.conflictRefreshing
	if needRefresh {
		m.conflictRefreshing = true
	}
	m.conflictMu.Unlock()

	if needRefresh {
		go func() {
			defer func() {
				m.conflictMu.Lock()
				m.conflictRefreshing = false
				m.conflictMu.Unlock()
			}()
			_ = m.DetectProxyConflicts(true)
		}()
	}
	return cached
}

func (m *CoreManager) invalidateConflictCache() {
	if m == nil {
		return
	}
	m.conflictMu.Lock()
	m.conflictCached = nil
	m.conflictCheckedAt = time.Time{}
	m.conflictMu.Unlock()
}

// RepairSystemProxy restores OS system proxy state back to SmartRealm's expected setting
// (127.0.0.1:managedMixedPort when System Proxy is enabled; otherwise clears any hijacked
// third-party OS proxy without overriding the user's deliberate System Proxy OFF choice).
func (m *CoreManager) RepairSystemProxy() (ProxyConflictReport, error) {
	if m == nil || !m.IsRunning() {
		return ProxyConflictReport{}, fmt.Errorf("请先启动内置加速内核后再修复系统代理")
	}
	m.mu.Lock()
	wantSys := m.sysProxyOn
	tunOn := m.tunOn
	m.mu.Unlock()

	var err error
	if !wantSys {
		// System proxy is intentionally off (pure TUN or manual mode): clear third-party hijack without enabling ours.
		err = osSetSystemProxy(false, "", 0)
		if err == nil {
			detail := "已清除第三方占用的系统代理，保持你当前的接管模式设置不变"
			if tunOn {
				detail = "当前为 TUN 全局接管模式，已消除双重代理套娃风险"
			}
			m.recordSecurityEvent("guard", "ok", "已清除被第三方占用的系统代理", detail)
		}
	} else {
		err = osSetSystemProxy(true, "127.0.0.1", managedMixedPort)
		if err == nil {
			m.recordSecurityEvent("guard", "ok", "已修复系统代理指向", fmt.Sprintf("系统代理已恢复至 127.0.0.1:%d", managedMixedPort))
		}
	}
	rep := m.DetectProxyConflicts(true)
	return rep, err
}

// KillCompetingResult summarizes the outcome of terminating third-party VPN/proxy processes.
type KillCompetingResult struct {
	Killed    []string            `json:"killed,omitempty"`
	Failed    []string            `json:"failed,omitempty"`
	Conflicts ProxyConflictReport `json:"conflicts"`
}

// repairSystemProxyAfterKill points the OS proxy back to the built-in core when it is in use; otherwise it only
// removes a leftover setting whose loopback port died with the third-party client.
func (m *CoreManager) repairSystemProxyAfterKill(useOwn, managedEnabled bool) {
	if !useOwn {
		clearDeadLoopbackSystemProxy(!managedEnabled)
		return
	}
	if enabled, host, port := readSystemProxyStateFn(); enabled && !isOwnLoopbackProxy(host, port) {
		_ = setSystemProxyFn(true, "127.0.0.1", managedMixedPort)
	}
}

// KillCompetingProxyProcs terminates detected competing third-party proxy processes safely.
// When targetPID > 0, it strictly verifies that the PID matches a classified competing proxy
// (and kills all processes sharing that same competing proxy name, e.g., GUI + core child)
// so this endpoint can never be abused to terminate arbitrary user processes.
// When targetPID <= 0, it terminates all detected competing proxy processes.
func (m *CoreManager) KillCompetingProxyProcs(targetPID int) (KillCompetingResult, error) {
	if m == nil {
		return KillCompetingResult{}, fmt.Errorf("内核管理器尚未初始化")
	}
	m.mu.Lock()
	coreDir := m.coreDir()
	coreRunning := m.running
	wantSys := m.sysProxyOn
	managedEnabled := m.cfg != nil && m.cfg.ManagedEnabled
	m.mu.Unlock()

	selfPID := os.Getpid()
	managedPID := m.managedMihomoPID()
	procs := scanOSProcessTree()

	// Build candidate list strictly from classifyCompetingProxyProc matches.
	var allCandidates []competingTarget
	targetName := ""
	for pid, p := range procs {
		if pid <= 0 || pid == selfPID || (managedPID > 0 && pid == managedPID) {
			continue
		}
		name, ok := classifyCompetingProxyProc(p, coreDir)
		if !ok {
			continue
		}
		allCandidates = append(allCandidates, competingTarget{pid: pid, name: name})
		if targetPID > 0 && pid == targetPID {
			targetName = name
		}
	}

	var targets []competingTarget
	if targetPID > 0 {
		if targetName == "" {
			rep := m.DetectProxyConflicts(true)
			return KillCompetingResult{Conflicts: rep}, fmt.Errorf("未找到对应的外部代理进程 (PID %d)，可能已退出", targetPID)
		}
		for _, c := range allCandidates {
			if c.pid == targetPID || c.name == targetName {
				targets = append(targets, c)
			}
		}
	} else {
		targets = allCandidates
	}

	if len(targets) == 0 {
		rep := m.DetectProxyConflicts(true)
		return KillCompetingResult{Conflicts: rep}, nil
	}

	sort.Slice(targets, func(i, j int) bool {
		if targets[i].name != targets[j].name {
			return targets[i].name < targets[j].name
		}
		return targets[i].pid < targets[j].pid
	})

	// Quit first so the client can restore the system proxy / TUN routes it changed; kill only what is left.
	left := stopCompetingProcs(targets, competingProcOps{
		alive: func(t competingTarget) bool {
			p, ok := scanOSProcessTree()[t.pid]
			if !ok {
				return false
			}
			name, ok := classifyCompetingProxyProc(p, coreDir)
			return ok && name == t.name
		},
		quitApp: quitGUIApp,
		term:    terminatePID,
		kill:    killPID,
		sleep:   time.Sleep,
	})
	var res KillCompetingResult
	stillAlive := make(map[int]bool, len(left))
	for _, t := range left {
		stillAlive[t.pid] = true
		res.Failed = append(res.Failed, fmt.Sprintf("%s (PID %d)", t.name, t.pid))
	}
	killedNamesSeen := make(map[string]bool)
	for _, t := range targets {
		if !stillAlive[t.pid] && !killedNamesSeen[t.name] {
			killedNamesSeen[t.name] = true
			res.Killed = append(res.Killed, t.name)
		}
	}

	m.repairSystemProxyAfterKill(coreRunning && wantSys, managedEnabled)

	if len(res.Killed) > 0 {
		m.recordSecurityEvent("guard", "ok", "已结束外部代理进程", "已终止："+strings.Join(res.Killed, "、"))
	}
	res.Conflicts = m.DetectProxyConflicts(true)
	if len(res.Killed) == 0 && len(res.Failed) > 0 {
		return res, fmt.Errorf("结束外部代理失败（可能需要管理员权限）：%s", strings.Join(res.Failed, "、"))
	}
	return res, nil
}
