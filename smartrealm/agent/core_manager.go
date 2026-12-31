package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	managedCtrlPort       = 28932
	// maxSubscriptionBytes: larger ones are refused, never cut off.
	maxSubscriptionBytes       = 4 << 20
	maxCustomSubscriptionBytes = 8 << 20
	// coreLogLevelLine: at "info" the engine writes every visited domain and the program behind it to disk.
	coreLogLevelLine = "log-level: warning\n"
	// coreRestartTimeout covers waiting for another start in progress and for the ports, the start itself and a
	// possible retry.
	coreRestartTimeout    = 60*time.Second + portLingerLimit
	managedControllerAddr = "127.0.0.1:28932"
	managedMixedPort      = 28933
	managedControllerURL  = "http://" + managedControllerAddr
	exitGuardGroupName    = "SR-EXIT-GUARD"
	exitProbeGroupName    = "SR-EXIT-PROBE"
)

type securityEventItem struct {
	Time   int64  `json:"time"`
	Kind   string `json:"kind"`  // "ssfp" | "guard" | "rule" | "conn"
	Level  string `json:"level"` // "ok" | "info" | "warn" | "err"
	Title  string `json:"title"`
	Detail string `json:"detail,omitempty"`
}

type coreEngineStatus struct {
	Mode               string `json:"mode"`          // "builtin" | "external" | "stopped"
	CoreInstalled      bool   `json:"coreInstalled"` // mihomo binary exists
	CoreRunning        bool   `json:"coreRunning"`   // managed mihomo subprocess alive
	Downloading        bool   `json:"downloading"`   // currently downloading mihomo
	SystemProxy        bool   `json:"systemProxy"`   // OS HTTP/SOCKS system proxy enabled
	TunEnabled         bool   `json:"tunEnabled"`    // mihomo TUN virtual NIC enabled
	AllowLAN           bool   `json:"allowLan"`      // allow LAN devices to share proxy
	MixedPort          int    `json:"mixedPort"`
	LastError          string `json:"lastError,omitempty"`
	Waiting            string `json:"waiting,omitempty"` // 启动比平时久时，告诉用户在等什么
	ExitGuardBlocked   bool   `json:"exitGuardBlocked,omitempty"`
	ExitGuardReason    string `json:"exitGuardReason,omitempty"`
	ExitGuardLastIP    string `json:"exitGuardLastIP,omitempty"`
	ExitGuardLastAt    int64  `json:"exitGuardLastAt,omitempty"`
	ExitGuardProbeMs   int    `json:"exitGuardProbeMs,omitempty"`
	ExitGuardProbePath string `json:"exitGuardProbePath,omitempty"`
	ExitGuardTarget    string `json:"exitGuardTarget,omitempty"`
	ExpectedExit       string `json:"expectedExit,omitempty"`
	SSFPAvailable      bool   `json:"ssfpAvailable,omitempty"`
	SSFPEnabled        bool   `json:"ssfpEnabled,omitempty"`
	SSFPGroup          string `json:"ssfpGroup,omitempty"`
	ActiveExitNode     string        `json:"activeExitNode,omitempty"`
	IPv6Rejected       bool          `json:"ipv6Rejected,omitempty"`
	MeshBypassGuard    bool          `json:"meshBypassGuard,omitempty"`
	SplitMode          string        `json:"splitMode,omitempty"` // "smart" | "global"
	DomesticDirect     bool          `json:"domesticDirect"`      // 国内网站自动直连：网络锁放过命中国内规则的 AI 子进程
	FastAvailable      bool          `json:"fastAvailable,omitempty"`
	FastActiveNode     string        `json:"fastActiveNode,omitempty"`
	CustomDomainCount  int                  `json:"customDomainCount,omitempty"`
	AppRuleCount       int                  `json:"appRuleCount,omitempty"`
	IPPure             *IPPureResult        `json:"ippure,omitempty"`
	Conflicts          *ProxyConflictReport `json:"conflicts,omitempty"`
	Update             coreUpdateStatus     `json:"update"`
}

type CoreManager struct {
	proxyPort int // 仅测试用：真实内核测试要避开本机正在用的端口，0 表示 managedMixedPort
	mu               sync.Mutex
	startMu          sync.Mutex // held while the engine is started or replaced, see lockStart
	updMu            sync.Mutex // held while an engine update is prepared or applied
	nodesMu     sync.Mutex // 串行化自己节点的增删，见 local_nodes.go
	yamlMu           sync.Mutex
	probeMu          sync.Mutex
	sampleMu         sync.Mutex
	secStoreMu         sync.Mutex
	secSyncMu          sync.Mutex
	conflictMu         sync.Mutex
	conflictCached     *ProxyConflictReport
	conflictCheckedAt  time.Time
	conflictRefreshing bool
	lastSampleAt       time.Time
	latestCheckup    *LocalCheckupReport
	checkupHistory   []LocalCheckupReport
	domainWatermarks map[string]domainSyncWatermark
	appWatermarks    map[string]appSyncWatermark
	lastCheckupSync   int64
	lastEventSyncTs   int64
	lastEventSyncSigs map[string]struct{}
	lastCloudSyncAt   int64
	lastCloudSyncErr string
	lastStateSavedAt int64
	cfgPath          string
	cfg              *AgentConfig
	cmd              *exec.Cmd
	running          bool
	reloadingTUN     bool
	downloading      bool
	sysProxyOn       bool
	tunOn            bool
	allowLanOn       bool
	meshRouteOn      bool
	lastLocalDNSKey  string
	ssfpAvailable    bool
	ssfpEnabled      bool
	fastAvailable    bool
	fastActiveNode   string
	ipv6Rejected     bool
	meshBypassGuard  bool
	splitCfg         RoutingSplitConfig
	activeExitNode   string
	exitGuardBlocked bool
	exitGuardReason  string
	exitGuardLastIP  string
	exitGuardLastAt  int64
	exitGuardProbeMs int
	exitOutage       exitOutage
	exitRefreshAt    time.Time // 上次因检测失败让线路组重新测速的时刻
	lastProbeLogAt       time.Time
	rulesLoggedOnce      bool
	secEvents            []securityEventItem
	crashCount           int
	smartRealmSubState   string
	smartRealmSubErr     string
	smartRealmSubMissing bool
	smartRealmNodeCount  int
	smartRealmUpdatedAt  int64
	customActiveGroup    string
	customAvailGroups    []string
	onProfileChange      func(activeID string)
	lastStartAt      time.Time
	lastErr          string
	waiting          string // why a start in progress takes longer, see waitCorePorts
	secret           string
	ctrlURL          string
	detached         bool
	stopCh           chan struct{}
	exited           chan struct{} // closed when the current engine process has ended
	stopSeq          int           // number of deliberate stops
	coreUpd          coreUpdateStatus
	coreUpdID        string // what is prepared, see preparedCoreUpdate
	tunRun           string // 由管理员助手启动的内核的请求编号，空表示不是，见 tun_helper.go
	tunLog           atomic.Bool // 最近一次由管理员助手启动，日志在受保护目录
	tunAuthMu        sync.Mutex  // 同一时间只弹一个管理员确认窗口
	helperHome       string      // 只在管理员助手里设置，见 ownFilesDir
	engineInUse      bool   // the engine has run since the last deliberate stop, see coreSwapAllowed
	monitor          *TrafficMonitor
	extClashURL      string
	extClashSecret   string
	geoSiteMu        sync.Mutex
	geoSite          geoSiteCache
	autoHealMu       sync.Mutex
	autoHealLastAt   time.Time
	autoHealedCount  int
}

// SetExternalClashEndpoint registers or clears an active external Clash/v2rayN controller URL
// for read-only domain/app traffic telemetry sampling (never mutates external proxy configs or kills connections).
func (m *CoreManager) SetExternalClashEndpoint(baseURL, secret string) {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.extClashURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	m.extClashSecret = strings.TrimSpace(secret)
	m.mu.Unlock()
}

func (m *CoreManager) activeMonitorEndpoint() (baseURL, secret string, isBuiltin bool) {
	if m == nil {
		return "", "", false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.activeMonitorEndpointLocked()
}

func (m *CoreManager) activeMonitorEndpointLocked() (baseURL, secret string, isBuiltin bool) {
	if m.running {
		cURL := m.ctrlURL
		if cURL == "" {
			cURL = managedControllerURL
		}
		return strings.TrimRight(cURL, "/"), m.secret, true
	}
	if m.extClashURL != "" {
		return m.extClashURL, m.extClashSecret, false
	}
	return "", "", false
}

func (m *CoreManager) HasActiveMonitorEndpoint() bool {
	baseURL, _, _ := m.activeMonitorEndpoint()
	return baseURL != ""
}

var managedExitIPProbeEndpoints = []struct {
	host string
	url  string
}{
	{host: "api.ipify.org", url: "https://api.ipify.org"},
	{host: "ipv4.icanhazip.com", url: "https://ipv4.icanhazip.com"},
	{host: "ifconfig.me", url: "https://ifconfig.me/ip"},
}

func isExitProbeRuleLine(trimmed string) bool {
	for _, ep := range managedExitIPProbeEndpoints {
		if trimmed == "- DOMAIN,"+ep.host+","+exitProbeGroupName {
			return true
		}
	}
	return false
}

func containsExitProbeHost(lowLine string) bool {
	for _, ep := range managedExitIPProbeEndpoints {
		if strings.Contains(lowLine, ep.host) {
			return true
		}
	}
	return false
}

func ssfpTargetGroupForOS() string {
	if runtime.GOOS == "windows" {
		return "SSFP · Windows"
	}
	return "SSFP · Apple"
}

func newCoreManager(cfgPath string, cfg *AgentConfig) *CoreManager {
	secret := strings.TrimSpace(cfg.ManagedSecret)
	if secret == "" {
		var b [12]byte
		_, _ = rand.Read(b[:])
		secret = "sr-" + hex.EncodeToString(b[:])
		cfg.ManagedSecret = secret
		_ = saveConfig(cfgPath, cfg)
	}
	cm := &CoreManager{
		cfgPath:     cfgPath,
		cfg:         cfg,
		secret:      secret,
		tunOn:       cfg.ManagedTUN,
		allowLanOn:  cfg.ManagedAllowLAN,
		meshRouteOn: cfg.effectiveMeshMode() == "builtin",
		ssfpEnabled: cfg.SSFPMode,
		splitCfg: RoutingSplitConfig{
			Mode:              normalizeSplitMode(cfg.SplitMode),
			CustomDomains:     sanitizeCustomDomains(cfg.CustomExitDomains),
			ExemptFastDomains: sanitizeCustomDomains(cfg.ExemptFastDomains),
			DirectDomains:     loadDirectDomains(cfg.DirectDomains, cfg.DisabledGroups...),
			LocalRules:        loadLocalRules(cfg.LocalRules),
			DisabledGroups:    sanitizeDisabledGroups(cfg.DisabledGroups),
			AppRules:          sanitizeAppRules(cfg.AppRules),
			CustomDomainOrigins: cloneDomainOrigins(cfg.CustomDomainOrigins),
		},
		monitor:          newTrafficMonitor(),
		domainWatermarks: make(map[string]domainSyncWatermark),
		appWatermarks:    make(map[string]appSyncWatermark),
	}
	cm.LoadSecurityState()
	return cm
}

func (m *CoreManager) SetOnProfileChange(fn func(activeID string)) {
	m.mu.Lock()
	m.onProfileChange = fn
	m.mu.Unlock()
}

func (m *CoreManager) coreDir() string {
	return filepath.Join(agentDataDir(), "core")
}

func (m *CoreManager) binaryPath() string {
	name := "mihomo"
	if runtime.GOOS == "windows" {
		name = "mihomo.exe"
	}
	return filepath.Join(m.coreDir(), name)
}

func (m *CoreManager) configYAMLPath() string {
	return filepath.Join(m.coreDir(), "config.yaml")
}

// ownFilesDir 放本进程自己写的日志和记录：客户端用用户目录，管理员助手用受保护目录。
func (m *CoreManager) ownFilesDir() string {
	if m.helperHome != "" {
		return m.helperHome
	}
	return m.coreDir()
}

func (m *CoreManager) logFilePath() string {
	return filepath.Join(m.ownFilesDir(), "mihomo.log")
}

func (m *CoreManager) pidFilePath() string {
	return filepath.Join(m.coreDir(), "mihomo.pid")
}

func (m *CoreManager) controllerBaseURL() string {
	if m != nil && strings.TrimSpace(m.ctrlURL) != "" {
		return strings.TrimRight(strings.TrimSpace(m.ctrlURL), "/")
	}
	return managedControllerURL
}

func (m *CoreManager) queryProxyGroupNow(ctx context.Context, groupName string) (string, bool) {
	raw, code, err := clashRequest(ctx, m.controllerBaseURL(), m.secret, http.MethodGet, "/proxies/"+url.PathEscape(groupName), nil, 3*time.Second)
	if err != nil || code != http.StatusOK {
		return "", false
	}
	var resp struct {
		Now string `json:"now"`
	}
	if json.Unmarshal(raw, &resp) != nil {
		return "", false
	}
	return strings.TrimSpace(resp.Now), true
}

// startAdoptedWatchdog monitors an adopted (cross-upgrade) Mihomo process whose cmd is nil,
// automatically restarting it Fail-Closed if it ever crashes unexpectedly later.
func (m *CoreManager) startAdoptedWatchdog(stopCh chan struct{}) {
	go func() {
		tk := time.NewTicker(5 * time.Second)
		defer tk.Stop()
		miss := 0
		for {
			select {
			case <-stopCh:
				return
			case <-tk.C:
			}
			m.mu.Lock()
			stillAdopted := m.running && m.cmd == nil && m.tunRun == "" && !m.detached && m.cfg != nil && m.cfg.ManagedEnabled
			wasTun := m.tunOn
			m.mu.Unlock()
			if !stillAdopted {
				return
			}
			pCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			alive := clashControllerAlive(pCtx, m.controllerBaseURL(), m.secret)
			cancel()
			if alive {
				miss = 0
				continue
			}
			miss++
			if miss < 2 {
				continue
			}
			m.mu.Lock()
			if m.detached || !m.running || m.cmd != nil || m.tunRun != "" || !m.cfg.ManagedEnabled {
				m.mu.Unlock()
				return
			}
			m.running = false
			m.mu.Unlock()
			log.Printf("core: adopted mihomo exited unexpectedly — auto-restarting to protect exit IP ...")
			rCtx, rCancel := context.WithTimeout(context.Background(), coreRestartTimeout)
			if rerr := m.Start(rCtx); rerr != nil {
				log.Printf("core: adopted mihomo auto-restart failed: %v", rerr)
				if wasTun {
					osSetTUNDNS(false)
				}
			}
			rCancel()
			return
		}
	}()
}

// AdoptIfRunning seamlessly takes over an already-running managed Mihomo instance
// (e.g. preserved across a SmartRealm hot-upgrade) with zero network interruption.
func (m *CoreManager) AdoptIfRunning(ctx context.Context) bool {
	if !m.cfg.ManagedEnabled || !m.IsInstalled() {
		return false
	}
	ctrlBase := m.controllerBaseURL()
	if !clashControllerAlive(ctx, ctrlBase, m.secret) {
		return false
	}
	m.mu.Lock()
	if m.stopCh != nil {
		select {
		case <-m.stopCh:
		default:
			close(m.stopCh)
		}
	}
	stopCh := make(chan struct{})
	m.stopCh = stopCh
	m.detached = false
	m.running = true
	m.engineInUse = true
	m.sysProxyOn = !m.cfg.DisableManagedSysProxy
	tunOn := m.tunOn
	meshOn := m.meshRouteOn
	m.lastErr = ""
	m.mu.Unlock()

	if !m.cfg.DisableManagedSysProxy {
		_ = ensureSystemProxyBypassHosts(managedProxyBypassHosts()...)
	}
	if m.IsCustomProfileActive() {
		// Older versions passed third-party settings through unfiltered: re-sanitize and reload only if that
		// actually changes the live config.
		m.yamlMu.Lock()
		before, _ := os.ReadFile(m.configYAMLPath())
		if err := m.rewriteTUNInYAMLLocked(tunOn); err != nil {
			log.Printf("core: re-sanitize custom profile failed: %v", err)
		} else if after, _ := os.ReadFile(m.configYAMLPath()); string(after) != string(before) {
			if err := m.pushConfigYAMLLocked(ctx); err != nil {
				log.Printf("core: reload sanitized custom profile failed: %v", err)
			}
		}
		m.yamlMu.Unlock()
		if tunOn {
			osSetTUNDNS(true)
		}
		if m.exitGroupsManaged() {
			if raw, rerr := os.ReadFile(m.configYAMLPath()); rerr == nil {
				m.detectSSFPAvailability(string(raw))
			}
			_ = m.reapplyExitGroups(ctx)
		}
		m.startAdoptedWatchdog(stopCh)
		log.Printf("core: adopted live built-in mihomo in unmanaged custom profile mode (zero SmartRealm rules)")
		return true
	}

	if raw, rerr := os.ReadFile(m.configYAMLPath()); rerr == nil {
		rawStr := string(raw)
		m.detectSSFPAvailability(rawStr)
		missingBypass := false
		// 必须认带标记的那条：旧版本写下的无标记同名规则排在自定义名单之后，不算数，见 mesh_infra_route.go。
		for _, bh := range managedProxyBypassHosts(managedWebRTCStunHosts()...) {
			if !strings.Contains(rawStr, "DOMAIN,"+bh+",DIRECT "+splitRuleMarker) {
				missingBypass = true
				break
			}
		}
		// 控制端 IP 解析成功或换了地址后，要把新的排除项写进 TUN 配置。
		if tunOn && !missingBypass {
			for _, ex := range meshControlRouteExcludes() {
				if !configHasRouteExclude(rawStr, ex) {
					missingBypass = true
					break
				}
			}
		}
		m.mu.Lock()
		hasAppRules := len(m.splitCfg.AppRules) > 0
		m.mu.Unlock()
		localDNSNow := localSystemDNSFunc()
		needsLocalDNSRewrite := tunOn && len(localDNSNow) > 0 && (strings.Contains(rawStr, "- system\n") || strings.Contains(rawStr, "- system\r\n") || strings.Contains(rawStr, "[system"))
		// 旧版本写的配置里没有指向本机的 geox-url，补上之后才能单独热更新分流数据。
		missingGeoURL := m.secret != "" && !strings.Contains(rawStr, geoDataPathPrefix+geoDataToken(m.secret))
		needsReload := missingBypass || missingGeoURL ||
			needsLocalDNSRewrite ||
			(tunOn && strings.Contains(rawStr, "- 192.168.0.0/16") && !strings.Contains(rawStr, splitRuleMarker)) ||
			(meshOn && !strings.Contains(rawStr, "SR-MESH")) ||
			(strings.Contains(rawStr, "allow-lan: true") && !strings.Contains(rawStr, lanGuardSourceCond)) ||
			(strings.Contains(rawStr, "SmartRealm") && (!strings.Contains(rawStr, exitGuardGroupName) || !strings.Contains(rawStr, exitProbeGroupName) || !strings.Contains(rawStr, "DOMAIN,api.ipify.org,"+exitProbeGroupName) || !strings.Contains(rawStr, claudeHardLockNameRegex) || !strings.Contains(rawStr, ipv6DomainRejectRegex))) ||
			!strings.Contains(rawStr, "IP-CIDR6,::1/128,DIRECT,no-resolve") ||
			(hasAppRules && !strings.Contains(rawStr, "find-process-mode: strict")) ||
			(strings.Contains(rawStr, ssfpTargetGroupForOS()) && !strings.Contains(rawStr, `"`+ssfpTargetGroupForOS()+`"`))
		if needsReload {
			m.yamlMu.Lock()
			if m.rewriteTUNInYAMLLocked(tunOn) == nil {
				if updated, uerr := os.ReadFile(m.configYAMLPath()); uerr == nil {
					_, _, _ = clashRequest(ctx, ctrlBase, m.secret, http.MethodPut, "/configs?force=true", map[string]string{
						"payload": string(updated),
					}, 8*time.Second)
				}
			}
			m.yamlMu.Unlock()
			m.syncTUNInterface(ctx)
		} else if tunOn {
			m.mu.Lock()
			m.lastLocalDNSKey = strings.Join(localDNSNow, ",")
			m.mu.Unlock()
		}
	}

	// Preserve a tripped Exit Guard kill-switch (SR-EXIT-GUARD == REJECT) across hot-upgrade!
	// And avoid redundant PUT /proxies calls when live Mihomo groups already match desired state.
	liveGuard, hasGuard := m.queryProxyGroupNow(ctx, exitGuardGroupName)
	liveProbe, hasProbe := m.queryProxyGroupNow(ctx, exitProbeGroupName)
	if hasGuard && strings.EqualFold(liveGuard, "REJECT") {
		m.mu.Lock()
		m.exitGuardBlocked = true
		if m.exitGuardReason == "" {
			m.exitGuardReason = "熔断拒网保护持续生效中（等待出口恢复验证）"
		}
		m.mu.Unlock()
		log.Printf("core: preserved active Exit Guard REJECT kill-switch across hot-upgrade")
	}
	wantActive := m.desiredActiveExitGroup()
	m.mu.Lock()
	wantGuard := wantActive
	if m.exitGuardBlocked {
		wantGuard = "REJECT"
	}
	m.mu.Unlock()
	if !hasGuard || !hasProbe || liveGuard != wantGuard || liveProbe != wantActive {
		_ = m.reapplyExitGroups(ctx)
	} else {
		m.refreshActiveExitNode(ctx)
	}
	if tunOn {
		osSetTUNDNS(true)
	}
	m.startAdoptedWatchdog(stopCh)
	log.Printf("core: adopted live built-in mihomo after hot-upgrade (zero network drop, guard=%s)", wantGuard)
	return true
}

// DetachForHotUpgrade leaves the running managed Mihomo process, system proxy, TUN, and
// Exit Guard kill-switch completely untouched during a binary hot-upgrade so active network
// connections stay alive with zero real-IP exposure.
func (m *CoreManager) DetachForHotUpgrade() {
	// Persist security telemetry + checkup snapshots to disk before hot-upgrade process handover
	_ = m.SaveSecurityStateNow()
	sCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	_ = m.SyncSecurityToCloud(sCtx)
	cancel()

	m.mu.Lock()
	stopCh := m.stopCh
	m.detached = true
	m.cmd = nil
	m.tunRun = ""
	m.stopCh = nil
	m.running = false
	m.sysProxyOn = false
	m.mu.Unlock()
	if stopCh != nil {
		select {
		case <-stopCh:
		default:
			close(stopCh)
		}
	}
	log.Printf("core: detached live built-in mihomo for zero-drop hot-upgrade handover")
}

func (m *CoreManager) coreAssetName() string {
	return fmt.Sprintf("mihomo-%s-%s.gz", runtime.GOOS, runtime.GOARCH)
}

func (m *CoreManager) ControllerURL() string {
	return managedControllerURL
}

func (m *CoreManager) ControllerSecret() string {
	return m.secret
}

func (m *CoreManager) geoSitePath() string {
	return filepath.Join(m.coreDir(), "GeoSite.dat")
}

func (m *CoreManager) countryMMDBPath() string {
	return filepath.Join(m.coreDir(), "Country.mmdb")
}

func (m *CoreManager) IsInstalled() bool {
	st, err := os.Stat(m.binaryPath())
	if err != nil || st.IsDir() || st.Size() <= 1<<20 {
		return false
	}
	if _, err := os.Stat(m.geoSitePath()); err != nil {
		return false
	}
	if _, err := os.Stat(m.countryMMDBPath()); err != nil {
		return false
	}
	return true
}

func (m *CoreManager) IsRunning() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.running || m.reloadingTUN
}

func (m *CoreManager) IsReloadingTUN() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.reloadingTUN
}

func (m *CoreManager) Status(externalActive bool) coreEngineStatus {
	m.mu.Lock()
	defer m.mu.Unlock()
	effectiveRunning := m.running || m.reloadingTUN
	mode := "stopped"
	if effectiveRunning {
		mode = "builtin"
	} else if externalActive {
		mode = "external"
	}
	ssfpOn := m.ssfpEnabled && m.ssfpAvailable
	probePath := "SmartRealm"
	if ssfpOn {
		probePath = ssfpTargetGroupForOS()
	}
	guardTarget := probePath
	if m.exitGuardBlocked {
		guardTarget = "REJECT"
	}
	update := m.coreUpd
	if m.cfg != nil {
		update.Auto = m.cfg.AutoCoreUpdate
		update.Scheduled = m.coreUpdID != "" && m.cfg.CoreUpdateScheduled == m.coreUpdID
	}
	if m.coreUpdID != "" {
		update.Blocked = m.coreUpdateBlocked(m.tunOn)
	}
	return coreEngineStatus{
		Update:             update,
		Mode:               mode,
		CoreInstalled:      m.IsInstalled(),
		CoreRunning:        effectiveRunning,
		Downloading:        m.downloading,
		SystemProxy:        m.sysProxyOn,
		TunEnabled:         m.tunOn,
		AllowLAN:           m.allowLanOn,
		MixedPort:          managedMixedPort,
		LastError:          m.lastErr,
		Waiting:            m.waiting,
		ExitGuardBlocked:   m.exitGuardBlocked,
		ExitGuardReason:    m.exitGuardReason,
		ExitGuardLastIP:    m.exitGuardLastIP,
		ExitGuardLastAt:    m.exitGuardLastAt,
		ExitGuardProbeMs:   m.exitGuardProbeMs,
		ExitGuardProbePath: probePath,
		ExitGuardTarget:    guardTarget,
		ExpectedExit:       m.cfg.effectiveExpectedExit(),
		SSFPAvailable:      m.ssfpAvailable,
		SSFPEnabled:        ssfpOn,
		SSFPGroup:          ssfpTargetGroupForOS(),
		ActiveExitNode:     m.activeExitNode,
		IPv6Rejected:       m.ipv6Rejected,
		MeshBypassGuard:    m.meshBypassGuard,
		SplitMode:          normalizeSplitMode(m.splitCfg.Mode),
		DomesticDirect:     m.cfg == nil || !m.cfg.DisableDomesticDirect,
		FastAvailable:      m.fastAvailable,
		FastActiveNode:     m.fastActiveNode,
		CustomDomainCount:  len(m.splitCfg.CustomDomains),
		AppRuleCount:       len(m.splitCfg.AppRules),
		IPPure:             snapshotCachedIPPure(),
		Conflicts:          m.snapshotProxyConflicts(),
	}
}

// SetFastTrackState records whether the SR-FAST single-hop group is usable and which hop it is on.
func (m *CoreManager) SetFastTrackState(available bool, activeNode string) {
	m.mu.Lock()
	m.fastAvailable = available
	m.fastActiveNode = activeNode
	m.mu.Unlock()
}

func (m *CoreManager) GetRoutingSplitConfig() RoutingSplitConfig {
	m.mu.Lock()
	defer m.mu.Unlock()
	domains := make([]string, len(m.splitCfg.CustomDomains))
	copy(domains, m.splitCfg.CustomDomains)
	exempt := make([]string, len(m.splitCfg.ExemptFastDomains))
	copy(exempt, m.splitCfg.ExemptFastDomains)
	direct := make([]string, len(m.splitCfg.DirectDomains))
	copy(direct, m.splitCfg.DirectDomains)
	apps := make([]AppRouteRule, len(m.splitCfg.AppRules))
	copy(apps, m.splitCfg.AppRules)
	return RoutingSplitConfig{
		Mode:              normalizeSplitMode(m.splitCfg.Mode),
		CustomDomains:     domains,
		ExemptFastDomains: exempt,
		DirectDomains:     direct,
		AppRules:          apps,
		LocalRules:        append([]LocalRule(nil), m.splitCfg.LocalRules...),
		DisabledGroups:    append([]string(nil), m.splitCfg.DisabledGroups...),
		CustomDomainOrigins: cloneDomainOrigins(m.splitCfg.CustomDomainOrigins),
	}
}

// SetRoutingSplitConfig updates per-device smart split / custom high-trust domains / Antify-style app rules,
// validates the candidate YAML against live Mihomo BEFORE committing config.yaml/config.json (atomic rollback on error),
// preserves any tripped Exit Guard REJECT state with zero fail-open window, and severs stale overseas connections.
func (m *CoreManager) SetRoutingSplitConfig(ctx context.Context, next RoutingSplitConfig) error {
	next.LocalRules, next.DisabledGroups = nil, nil // 只能经 SetLocalRules 修改
	return m.applyRoutingSplit(ctx, next, nil)
}

// applyRoutingSplit 保存并生效分流设置。fresh 给出这次新加入固定出口名单的域名来源，
// 只有网络锁和管理端下发会传；其余新域名一律记为用户手动添加。
func (m *CoreManager) applyRoutingSplit(ctx context.Context, next RoutingSplitConfig, fresh map[string]DomainOrigin) error {
	// 用户自己写的规则对任何订阅都能用，不要求先有家宽出口；其他设置仍要求。
	protected, why := m.ProtectionAllowed()
	if !protected && next.LocalRules == nil {
		return errors.New(why)
	}
	nextDirect := sanitizeCustomDomains(next.DirectDomains)

	m.yamlMu.Lock()
	defer m.yamlMu.Unlock()

	// 要沿用的旧值必须在拿到 yamlMu 之后读取：并发的另一次保存可能刚改过它们。
	prev := m.GetRoutingSplitConfig()
	clean := RoutingSplitConfig{
		Mode:              normalizeSplitMode(next.Mode),
		CustomDomains:     sanitizeCustomDomains(next.CustomDomains),
		ExemptFastDomains: prev.ExemptFastDomains,
		DirectDomains:     prev.DirectDomains,
		AppRules:          sanitizeAppRules(next.AppRules),
	}
	if next.ExemptFastDomains != nil {
		clean.ExemptFastDomains = sanitizeCustomDomains(next.ExemptFastDomains)
	}
	if next.DirectDomains != nil {
		clean.DirectDomains = nextDirect
	}
	clean.LocalRules, clean.DisabledGroups = prev.LocalRules, prev.DisabledGroups
	if next.DisabledGroups != nil {
		clean.DisabledGroups = sanitizeDisabledGroups(next.DisabledGroups)
	}
	if next.LocalRules != nil {
		var err error
		if clean.LocalRules, err = validateLocalRules(next.LocalRules, clean.DisabledGroups); err != nil {
			return err
		}
	}
	// 重新打开内置名单时，白名单里原来允许的域名可能变得不允许，也要在这里拦住并说明。
	if next.DirectDomains != nil || next.DisabledGroups != nil {
		if err := checkDirectDomains(clean.DirectDomains, clean.DisabledGroups...); err != nil {
			return err
		}
	}
	clean.CustomDomainOrigins = nextDomainOrigins(prev.CustomDomains, prev.CustomDomainOrigins, clean.CustomDomains, fresh)

	rawBytes, readErr := os.ReadFile(m.configYAMLPath())
	hasYAML := readErr == nil && len(rawBytes) > 0
	if readErr != nil && !os.IsNotExist(readErr) {
		return fmt.Errorf("读取代理配置文件失败: %w", readErr)
	}
	// 没选家宽出口的外部订阅里没有选路组，下面凡是和选路组有关的步骤都跳过。
	managed := m.exitGroupsManaged()
	if hasYAML && managed {
		m.detectSSFPAvailability(string(rawBytes))
	}

	m.mu.Lock()
	fastAvail := m.fastAvailable
	tunOn := m.tunOn
	allowLAN := m.allowLanOn
	meshRoute := m.meshRouteOn
	blocked := m.exitGuardBlocked
	running := m.running
	secret := m.secret
	m.mu.Unlock()

	local, localRaw, lerr := m.activeLocalExit()
	if lerr != nil {
		return lerr
	}
	if !managed && hasYAML {
		if localRaw, lerr = m.activeCustomRaw(); lerr != nil {
			return lerr
		}
	}
	// 只改自己的规则时不检查这一项：没有极速线路，智能分流会自动按全局家宽生成，不影响规则生效。
	if clean.Mode == "smart" && hasYAML && !fastAvail && local == nil && next.LocalRules == nil {
		return errors.New("当前订阅未包含单跳极速节点（Hop · ...），请先同步最新订阅后再开启智能分流")
	}

	var merged string
	if hasYAML {
		if local != nil || !managed {
			// 外部订阅必须从原文重新生成：磁盘上的配置已改写过，订阅原来的规则去向找不回来。
			if localRaw, readErr = m.withLocalNodes(localRaw); readErr != nil {
				return readErr
			}
			if merged, readErr = buildCustomMihomoYAML(localRaw, local, managedControllerAddr, secret, m.mixedPort(), tunOn, allowLAN, meshRoute, clean, blocked); readErr != nil {
				return readErr
			}
		} else {
			merged = buildManagedMihomoYAMLFull(string(rawBytes), managedControllerAddr, secret, managedMixedPort, tunOn, allowLAN, meshRoute, clean, blocked)
		}
		if next.LocalRules != nil {
			if err := m.validateConfig(merged); err != nil {
				return err
			}
		}
		if running {
			// Validate & apply on live Mihomo BEFORE persisting to disk so a bad config can NEVER corrupt config.yaml.
			respBody, code, rerr := clashRequest(ctx, m.controllerBaseURL(), secret, http.MethodPut, "/configs?force=true", map[string]string{
				"payload": merged,
			}, 10*time.Second)
			if rerr != nil || code < 200 || code >= 300 {
				return fmt.Errorf("重载分流配置失败 (HTTP %d): %s %v", code, strings.TrimSpace(string(respBody)), rerr)
			}
		}
		tmp := m.configYAMLPath() + ".tmp"
		if err := os.WriteFile(tmp, []byte(merged), 0o600); err != nil {
			return fmt.Errorf("写入代理配置失败: %w", err)
		}
		if err := os.Rename(tmp, m.configYAMLPath()); err != nil {
			_ = os.Remove(tmp)
			return fmt.Errorf("更新代理配置失败: %w", err)
		}
		if managed {
			m.detectSSFPAvailability(merged)
		}
		m.syncTUNInterface(ctx)
	}

	m.mu.Lock()
	m.splitCfg = clean
	m.cfg.SplitMode = clean.Mode
	m.cfg.CustomExitDomains = append([]string(nil), clean.CustomDomains...)
	m.cfg.ExemptFastDomains = append([]string(nil), clean.ExemptFastDomains...)
	m.cfg.DirectDomains = append([]string(nil), clean.DirectDomains...)
	m.cfg.CustomDomainOrigins = cloneDomainOrigins(clean.CustomDomainOrigins)
	m.cfg.AppRules = append([]AppRouteRule(nil), clean.AppRules...)
	m.cfg.LocalRules = append([]LocalRule(nil), clean.LocalRules...)
	m.cfg.DisabledGroups = append([]string(nil), clean.DisabledGroups...)
	cfgSnap := *m.cfg
	m.mu.Unlock()

	if err := saveConfig(m.cfgPath, &cfgSnap); err != nil {
		return err
	}
	invalidateCachedIPPure()

	if next.LocalRules != nil {
		m.recordSecurityEvent("rule", "ok", "自定义规则已生效", fmt.Sprintf("启用 %d 条规则，关闭 %d 份内置名单", len(enabledLocalRules(clean.LocalRules)), len(clean.DisabledGroups)))
		if running && hasYAML {
			if managed {
				if gerr := m.reapplyExitGroups(ctx); gerr != nil && blocked {
					_ = m.reapplyExitGroups(ctx) // 熔断期间必须保持断开，重试一次
				}
			}
			m.severProxiedConnections(ctx) // 旧连接还走着原来的线路，断开后按新规则重连
		}
		return nil
	}
	if running && hasYAML {
		if gerr := m.reapplyExitGroups(ctx); gerr != nil && blocked {
			// Retry once if Kill-Switch is tripped to guarantee REJECT stays enforced.
			_ = m.reapplyExitGroups(ctx)
		}
		// Sever BOTH SR-EXIT-GUARD and SR-FAST connections (plus DIRECT connections matching newly guarded rules)
		// so smart<->global switches and newly added guard domains/apps take effect immediately with zero stale leaks.
		var guardRules []AppRouteRule
		for _, r := range clean.AppRules {
			if r.Policy == "guard" {
				guardRules = append(guardRules, r)
			}
		}
		// 白名单域名即使也在固定出口名单里，正确走法仍是直连，不能当作"漏出的连接"切断。
		direct := guardLockPolicy{direct: clean.DirectDomains, off: clean.DisabledGroups}
		guardHosts := make([]string, 0, len(clean.CustomDomains))
		for _, d := range clean.CustomDomains {
			if !direct.whitelisted(d) {
				guardHosts = append(guardHosts, d)
			}
		}
		closed := m.severNonLocalConnections(ctx, secret, true, guardHosts, guardRules)
		m.refreshActiveExitNode(ctx)
		modeLabel := "全局家宽模式"
		if clean.Mode == "smart" {
			modeLabel = "双轨智能分流（AI/风控必走固定出口 · 其余极速单跳）"
		}
		m.recordSecurityEvent("rule", "ok", "分流规则已热更新", fmt.Sprintf("%s · %d 条应用规则 · %d 个固定出口域名 · %d 个直连白名单域名 · 已切流 %d 条旧连接", modeLabel, len(clean.AppRules), len(clean.CustomDomains), len(clean.DirectDomains), closed))
		log.Printf("security: routing split updated mode=%s apps=%d domains=%d direct=%d severed=%d", clean.Mode, len(clean.AppRules), len(clean.CustomDomains), len(clean.DirectDomains), closed)
	}
	return nil
}

// AddAutoHealedGuardDomains promotes leaked non-dev domains into CustomDomains and hot-reloads Mihomo
// so subsequent retries enter SR-EXIT-GUARD on packet #1 (0ms) instead of triggering repeated kills.
func (m *CoreManager) AddAutoHealedGuardDomains(ctx context.Context, hosts []autoHealNominee) ([]string, error) {
	if m == nil || len(hosts) == 0 {
		return nil, nil
	}
	if allowed, _ := m.ProtectionAllowed(); !allowed {
		return nil, nil
	}
	m.autoHealMu.Lock()
	defer m.autoHealMu.Unlock()
	if m.autoHealedCount >= 24 {
		return nil, nil
	}
	if !m.autoHealLastAt.IsZero() && time.Since(m.autoHealLastAt) < 12*time.Second {
		return nil, nil
	}

	cur := m.GetRoutingSplitConfig()
	if normalizeSplitMode(cur.Mode) != "smart" {
		return nil, nil
	}
	existing := make(map[string]struct{}, len(cur.CustomDomains))
	for _, d := range cur.CustomDomains {
		existing[d] = struct{}{}
	}
	// 提名到写入之间，用户可能刚把域名加入白名单；这里再核对一次，不让自动规则盖过用户的选择。
	policy := guardLockPolicy{direct: cur.DirectDomains, off: cur.DisabledGroups}
	origins := make(map[string]DomainOrigin, len(hosts))
	var added []string
	for _, n := range hosts {
		dom := normalizeAutoHealDomain(n.Host)
		if dom == "" || policy.whitelisted(dom) {
			continue
		}
		if _, dup := existing[dom]; dup || isDomainProtectedBySmartSplit(dom, cur.CustomDomains, cur.DisabledGroups...) {
			continue
		}
		existing[dom] = struct{}{}
		cur.CustomDomains = append(cur.CustomDomains, dom)
		origins[dom] = DomainOrigin{Source: domainOriginAuto, App: n.App}
		added = append(added, dom)
		if len(added) >= 6 || m.autoHealedCount+len(added) >= 24 {
			break
		}
	}
	if len(added) == 0 {
		return nil, nil
	}
	// 这里只新增固定出口域名，另外两份名单传 nil 沿用现值，避免覆盖用户同时做的修改。
	cur.DirectDomains, cur.ExemptFastDomains, cur.LocalRules, cur.DisabledGroups = nil, nil, nil, nil
	if err := m.applyRoutingSplit(ctx, cur, origins); err != nil {
		return nil, err
	}
	m.autoHealLastAt = time.Now()
	m.autoHealedCount += len(added)
	m.recordSecurityEvent(
		"rule",
		"ok",
		"网络锁已自动回拉至家宽规则",
		fmt.Sprintf("已自动将偏离域名写入固定家宽规则并热生效（下次建连 0ms 直入家宽）：%s", strings.Join(added, ", ")),
	)
	return added, nil
}

// ApplyRemoteDomainDisposition handles an admin Web one-click disposition ("guard" | "exempt")
// for a flagged domain on this device.
func (m *CoreManager) ApplyRemoteDomainDisposition(ctx context.Context, domain, disposition string) error {
	dom := normalizeAutoHealDomain(domain)
	if dom == "" {
		return errors.New("invalid domain")
	}
	cur := m.GetRoutingSplitConfig()
	filterOut := func(list []string, target string) []string {
		out := make([]string, 0, len(list))
		for _, item := range list {
			if !strings.EqualFold(item, target) {
				out = append(out, item)
			}
		}
		return out
	}
	switch strings.ToLower(strings.TrimSpace(disposition)) {
	case "guard":
		// 白名单优先级更高，不移出的话"锁入家宽"不会生效；被上级域名覆盖时只能由用户自己决定，报错说明。
		cur.DirectDomains = filterOut(cur.DirectDomains, dom)
		if (guardLockPolicy{direct: cur.DirectDomains, off: cur.DisabledGroups}).whitelisted(dom) {
			return fmt.Errorf("%s 的上级域名在直连白名单中，请先在客户端移出后再锁入固定家宽", dom)
		}
		cur.ExemptFastDomains = filterOut(cur.ExemptFastDomains, dom)
		cur.CustomDomains = append(filterOut(cur.CustomDomains, dom), dom)
		cur.LocalRules, cur.DisabledGroups = nil, nil
		if err := m.applyRoutingSplit(ctx, cur, map[string]DomainOrigin{dom: {Source: domainOriginAdmin}}); err != nil {
			return err
		}
		m.recordSecurityEvent("rule", "ok", "管理端已将域名锁入固定家宽", fmt.Sprintf("管理端远程下发：%s 已加入固定家宽规则并热生效", dom))
		return nil
	case "exempt":
		// 动作名沿用旧协议。v2.7.1 起写入与客户端界面相同的直连白名单；核心域名由保存时的校验拒绝。
		cur.CustomDomains = filterOut(cur.CustomDomains, dom)
		cur.ExemptFastDomains = filterOut(cur.ExemptFastDomains, dom)
		cur.DirectDomains = append(filterOut(cur.DirectDomains, dom), dom)
		if err := m.SetRoutingSplitConfig(ctx, cur); err != nil {
			return err
		}
		m.recordSecurityEvent("rule", "ok", "管理端已将域名加入直连白名单", fmt.Sprintf("管理端远程下发：%s 及其子域名改为直连，网络锁不再切断", dom))
		return nil
	default:
		return errors.New("unsupported disposition")
	}
}

// ListAppCandidates discovers installed desktop apps, active Mihomo processes, and recently
// monitored processes so apps that made recent requests are always visible and inspectable.
func (m *CoreManager) ListAppCandidates(ctx context.Context) []AppCandidate {
	var activeProcs []string
	seen := make(map[string]struct{})
	addProc := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		lp := strings.ToLower(p)
		if _, ok := seen[lp]; ok {
			return
		}
		seen[lp] = struct{}{}
		activeProcs = append(activeProcs, p)
	}
	if m != nil && m.IsRunning() {
		if raw, code, err := clashRequest(ctx, m.controllerBaseURL(), m.secret, http.MethodGet, "/connections", nil, 3*time.Second); err == nil && code == http.StatusOK && len(raw) > 0 {
			var payload struct {
				Connections []struct {
					Metadata struct {
						Process string `json:"process"`
					} `json:"metadata"`
				} `json:"connections"`
			}
			if json.Unmarshal(raw, &payload) == nil {
				for _, c := range payload.Connections {
					addProc(c.Metadata.Process)
				}
			}
		}
	}
	if m != nil && m.monitor != nil {
		snap := m.monitor.Snapshot()
		for _, ps := range snap.Processes {
			addProc(ps.Process)
		}
	}
	return scanInstalledAppCandidates(activeProcs)
}

func (m *CoreManager) recordSecurityEvent(kind, level, title, detail string) {
	ev := securityEventItem{
		Time:   time.Now().Unix(),
		Kind:   kind,
		Level:  level,
		Title:  title,
		Detail: detail,
	}
	m.mu.Lock()
	m.secEvents = append(m.secEvents, ev)
	if len(m.secEvents) > 120 {
		m.secEvents = m.secEvents[len(m.secEvents)-120:]
	}
	m.mu.Unlock()
}

func (m *CoreManager) SecurityEvents() []securityEventItem {
	m.mu.Lock()
	n := len(m.secEvents)
	out := make([]securityEventItem, n)
	for i := 0; i < n; i++ {
		out[i] = m.secEvents[n-1-i]
	}
	m.mu.Unlock()
	return out
}

func (m *CoreManager) ClearSecurityEvents() {
	m.mu.Lock()
	m.secEvents = nil
	m.mu.Unlock()
	_ = m.SaveSecurityStateNow()
}

func (m *CoreManager) setError(err error) {
	m.mu.Lock()
	if err != nil {
		m.lastErr = err.Error()
	} else {
		m.lastErr = ""
	}
	m.mu.Unlock()
}

// directCoreHTTPClient bypasses any system proxy so core downloads & subscription fetches
// work cleanly via domestic mesh.smartrealm.net even before any VPN is running.
func directCoreHTTPClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Timeout: timeout,
		Transport: &http.Transport{
			Proxy:                 nil,
			DialContext:           (&net.Dialer{Timeout: 8 * time.Second}).DialContext,
			TLSHandshakeTimeout:   8 * time.Second,
			ResponseHeaderTimeout: 15 * time.Second,
			DisableKeepAlives:     true,
		},
	}
}

// EnsureBinary downloads the managed mihomo binary if not already present, verified against the offline
// Ed25519-signed core manifest. Already installed cores are left alone, see PrepareCoreUpdate for newer ones.
func (m *CoreManager) EnsureBinary(ctx context.Context) error {
	if m.IsInstalled() {
		return nil
	}
	m.mu.Lock()
	if m.downloading {
		m.mu.Unlock()
		return errors.New("正在下载内置代理内核，请稍候")
	}
	m.downloading = true
	m.lastErr = ""
	m.mu.Unlock()
	defer func() {
		m.mu.Lock()
		m.downloading = false
		m.mu.Unlock()
	}()

	if err := os.MkdirAll(m.coreDir(), 0o700); err != nil {
		return err
	}

	client := directCoreHTTPClient(120 * time.Second)
	manifest, err := m.fetchCoreManifest(ctx, client)
	if err != nil {
		return err
	}
	defer m.refreshCoreVersion()
	install := func(asset, destPath string, perm os.FileMode) error {
		gz, err := manifest.assetSum(asset)
		if err != nil {
			return err
		}
		raw, err := manifest.fetchAsset(ctx, client, asset)
		if err != nil {
			return err
		}
		if err := writeCoreFileAtomic(destPath, raw, perm); err != nil {
			return fmt.Errorf("写入 %s 失败: %w", asset, err)
		}
		a := coreAsset{name: asset, path: destPath, perm: perm}
		if err := writeCoreRecord(a.installRecord(), coreRecord{Gz: gz, Raw: sha256Hex(raw)}); err != nil {
			log.Printf("core: %v", err)
		}
		log.Printf("core: installed signature-verified %s", filepath.Base(destPath))
		return nil
	}

	if st, err := os.Stat(m.binaryPath()); err != nil || st.IsDir() || st.Size() <= 1<<20 {
		if err := install(m.coreAssetName(), m.binaryPath(), 0o755); err != nil {
			return err
		}
	}
	if _, err := os.Stat(m.geoSitePath()); err != nil {
		if err := install("GeoSite.dat.gz", m.geoSitePath(), 0o644); err != nil {
			return err
		}
	}
	if _, err := os.Stat(m.countryMMDBPath()); err != nil {
		if err := install("Country.mmdb.gz", m.countryMMDBPath(), 0o644); err != nil {
			return err
		}
	}
	return nil
}

// FetchSubscriptionURL asks the SmartRealm overview server (using Ed25519-signed direct POST)
// for this device's personal subscription URL if not yet cached.
func (m *CoreManager) FetchSubscriptionURL(ctx context.Context) (string, error) {
	if u := strings.TrimSpace(m.cfg.SubURL); u != "" {
		return u, nil
	}
	host := detectComputerName()
	if host == "" {
		host = runtime.GOOS + "-" + runtime.GOARCH
	}
	msg := map[string]any{
		"kind":         "access",
		"computer":     host,
		"agentVersion": "v" + agentVersion,
	}
	body, code, err := m.cfg.signedPost(ctx, msg, 10*time.Second)
	if err != nil || code != http.StatusOK {
		return "", fmt.Errorf("获取设备订阅地址失败 (HTTP %d, err=%v)", code, err)
	}
	var ack struct {
		SubURL string `json:"subUrl"`
	}
	if err := jsonUnmarshalHelper(body, &ack); err != nil || strings.TrimSpace(ack.SubURL) == "" {
		m.SetSmartRealmSubState("missing", "服务端未返回设备订阅地址，请检查账号订阅", true)
		return "", errors.New("服务端未返回设备订阅地址，请在管理后台确认设备已绑定订阅")
	}
	m.cfg.SubURL = strings.TrimSpace(ack.SubURL)
	m.SetSmartRealmSubState("ready", "", false)
	_ = saveConfig(m.cfgPath, m.cfg)
	return m.cfg.SubURL, nil
}

// SyncSubscription downloads the Clash/Mihomo YAML and writes config.yaml with managed controller/port/TUN settings.
// Retries across domestic + primary origins (and built-in proxy if running) so transient 502s or v2rayN teardown resets never break sync.
func (m *CoreManager) SyncSubscription(ctx context.Context, overrideURL string) error {
	if m.cfg.LocalOnly {
		return errLocalNoSubscription
	}
	subURL := strings.TrimSpace(overrideURL)
	if subURL == "" {
		var err error
		subURL, err = m.FetchSubscriptionURL(ctx)
		if err != nil {
			return err
		}
	} else if subURL != m.cfg.SubURL {
		m.cfg.SubURL = subURL
		_ = saveConfig(m.cfgPath, m.cfg)
	}

	// Build candidate URLs: primary subURL + alternate origin (mesh.smartrealm.net <-> cfg.Server)
	candidates := []string{subURL}
	if u, perr := url.Parse(subURL); perr == nil && u.Host != "" {
		cn := strings.TrimRight(strings.TrimSpace(cnEntryOrigin), "/")
		sv := strings.TrimRight(strings.TrimSpace(m.cfg.Server), "/")
		for _, altOrigin := range []string{cn, sv} {
			if altOrigin == "" {
				continue
			}
			if au, aerr := url.Parse(altOrigin); aerr == nil && au.Host != "" && !strings.EqualFold(au.Host, u.Host) {
				u2 := *u
				u2.Scheme = au.Scheme
				u2.Host = au.Host
				candidates = append(candidates, u2.String())
			}
		}
	}

	clients := []*http.Client{directCoreHTTPClient(20 * time.Second)}
	if m.IsRunning() {
		if pu, perr := url.Parse(fmt.Sprintf("http://127.0.0.1:%d", managedMixedPort)); perr == nil {
			clients = append(clients, &http.Client{
				Timeout: 20 * time.Second,
				Transport: &http.Transport{
					Proxy:                 http.ProxyURL(pu),
					DialContext:           (&net.Dialer{Timeout: 8 * time.Second}).DialContext,
					TLSHandshakeTimeout:   8 * time.Second,
					ResponseHeaderTimeout: 15 * time.Second,
					DisableKeepAlives:     true,
				},
			})
		}
	}

	var raw []byte
	var lastErr error
	refreshedStaleURL := false
	for attempt := 0; attempt < 3 && len(raw) == 0; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Duration(attempt) * 800 * time.Millisecond):
			}
		}
		gotAuthRejected := false
		for _, candURL := range candidates {
			for _, cli := range clients {
				req, err := http.NewRequestWithContext(ctx, http.MethodGet, candURL, nil)
				if err != nil {
					lastErr = err
					continue
				}
				req.Header.Set("User-Agent", "ClashMeta/1.18 SmartRealm-Agent/"+agentVersion)
				resp, err := cli.Do(req)
				if err != nil {
					lastErr = fmt.Errorf("拉取订阅配置失败: %w", err)
					continue
				}
				body, rerr := io.ReadAll(io.LimitReader(resp.Body, maxSubscriptionBytes+1))
				resp.Body.Close()
				if len(body) > maxSubscriptionBytes {
					lastErr = fmt.Errorf("订阅内容超过 %d MB，未使用", maxSubscriptionBytes>>20)
					continue
				}
				if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
					gotAuthRejected = true
					lastErr = fmt.Errorf("拉取订阅配置返回 HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
					continue
				}
				if resp.StatusCode != http.StatusOK {
					lastErr = fmt.Errorf("拉取订阅配置返回 HTTP %d", resp.StatusCode)
					continue
				}
				if rerr != nil {
					lastErr = rerr
					continue
				}
				text := string(body)
				if len(body) < 128 || !strings.Contains(text, "proxies:") || !strings.Contains(text, "rules:") {
					lastErr = errors.New("订阅内容格式无效，缺少 proxies 或 rules")
					continue
				}
				raw = body
				lastErr = nil
				break
			}
			if len(raw) > 0 {
				break
			}
		}
		// If cached device-signed subscription URL expired or naked token was rotated/blocked,
		// fetch a fresh Ed25519-backed device-signed URL from server and retry once immediately.
		if len(raw) == 0 && gotAuthRejected && !refreshedStaleURL && overrideURL == "" {
			refreshedStaleURL = true
			m.cfg.SubURL = ""
			if freshURL, ferr := m.FetchSubscriptionURL(ctx); ferr == nil && freshURL != "" {
				candidates = []string{freshURL}
				if u, perr := url.Parse(freshURL); perr == nil && u.Host != "" {
					cn := strings.TrimRight(strings.TrimSpace(cnEntryOrigin), "/")
					sv := strings.TrimRight(strings.TrimSpace(m.cfg.Server), "/")
					for _, altOrigin := range []string{cn, sv} {
						if altOrigin == "" {
							continue
						}
						if au, aerr := url.Parse(altOrigin); aerr == nil && au.Host != "" && !strings.EqualFold(au.Host, u.Host) {
							u2 := *u
							u2.Scheme = au.Scheme
							u2.Host = au.Host
							candidates = append(candidates, u2.String())
						}
					}
				}
			}
		}
	}
	if len(raw) == 0 {
		if lastErr != nil {
			return lastErr
		}
		return errors.New("拉取订阅配置失败")
	}
	text := string(raw)

	m.mu.Lock()
	customActive := m.cfg.IsCustomProfileActive()
	tunEnabled := m.tunOn
	allowLan := m.allowLanOn
	meshRoute := m.meshRouteOn
	splitCfg := m.splitCfg
	blocked := m.exitGuardBlocked
	m.mu.Unlock()

	// Check before anything on disk is replaced: with a broken subscription the last good one stays in use.
	merged := buildManagedMihomoYAMLFull(text, managedControllerAddr, m.secret, managedMixedPort, tunEnabled, allowLan, meshRoute, splitCfg, blocked)
	if err := m.validateConfig(merged); err != nil {
		err = fmt.Errorf("新订阅没有启用：%w", err)
		m.mu.Lock()
		m.smartRealmSubErr = err.Error()
		m.mu.Unlock()
		return err
	}

	// Always cache raw SmartRealm YAML for fast switching back from custom profiles
	_ = os.MkdirAll(m.profilesDir(), 0o700)
	if err := writeCoreFileAtomic(m.smartRealmRawYAMLPath(), raw, 0o600); err != nil {
		return fmt.Errorf("保存订阅失败: %w", err)
	}
	m.mu.Lock()
	m.smartRealmNodeCount = countYAMLProxies(text)
	m.smartRealmUpdatedAt = time.Now().Unix()
	m.smartRealmSubState = "ready"
	m.smartRealmSubErr = ""
	m.smartRealmSubMissing = false
	m.mu.Unlock()

	// Never overwrite the active custom third-party config.yaml when user is using an external subscription!
	if customActive {
		log.Printf("core: cached SmartRealm subscription update in background without touching active custom profile")
		return nil
	}

	if err := m.writeConfigYAML(merged); err != nil {
		return err
	}
	m.detectSSFPAvailability(merged)
	log.Printf("core: synced subscription profile (%d bytes, tun=%v)", len(merged), tunEnabled)
	return nil
}

func (m *CoreManager) writeConfigYAML(yaml string) error {
	m.yamlMu.Lock()
	defer m.yamlMu.Unlock()
	if err := os.MkdirAll(m.coreDir(), 0o700); err != nil {
		return err
	}
	return writeCoreFileAtomic(m.configYAMLPath(), []byte(yaml), 0o600)
}

// managedWebRTCStunHosts lists public STUN hosts used by WebRTC NAT traversal.
// They must bypass Fake-IP and route DIRECT so P2P UDP never detours through overseas proxies.
func managedWebRTCStunHosts() []string {
	return []string{
		"stun.miwifi.com",
		"stun.chat.bilibili.com",
		"stun.hitv.com",
		"stun.cloudflare.com",
	}
}

// buildManagedMihomoYAML strips conflicting top-level keys from upstream Clash YAML,
// injects DIRECT + fake-ip-filter bypasses for domestic SmartRealm mesh/control hosts and WebRTC STUN hosts,
// optionally injects transparent SR-MESH routing (100.64.0.0/10 -> 127.0.0.1:28935 tsnet SOCKS5),
// and prepends SmartRealm's deterministic ports, controller, secret, ipv6: false anti-blackhole, allow-lan, and TUN block.
func buildManagedMihomoYAML(raw, ctrlAddr, secret string, mixedPort int, tunEnable bool, allowLan bool, meshRouteEnable bool, splitOpt ...RoutingSplitConfig) string {
	var splitCfg RoutingSplitConfig
	if len(splitOpt) > 0 {
		splitCfg = splitOpt[0]
	}
	return buildManagedMihomoYAMLFull(raw, ctrlAddr, secret, mixedPort, tunEnable, allowLan, meshRouteEnable, splitCfg, false)
}

var dnsblFakeIPFilterHosts = []string{
	"*.spamhaus.org",
	"*.barracudacentral.org",
	"*.spamcop.net",
	"*.dronebl.org",
	"*.uceprotect.net",
}

// rewriteNameserverPolicySection resolves Mihomo `system` DNS entries in `dns.nameserver-policy`
// to the real underlying physical NIC / DHCP DNS servers when TUN mode is active on macOS
// (because setSystemTUNDNS points OS DNS to 198.18.0.2, which would otherwise blind `system`
// and cause corporate split-horizon domains to fall back to public DoH and get unreachable WAN IPs).
// When a policy key lists `system` FIRST and private LAN DNS servers exist (e.g. 10.x/172.16.x/192.168.x),
// it replaces that key's server list exclusively with the private local DNS so public DoH cannot race
// and poison internal DNS answers. Extra direct/search domains are also bound to local private DNS.
func rewriteNameserverPolicySection(lines []string, localDNS []string, extraLocalDomains []string) []string {
	if len(localDNS) == 0 {
		return lines
	}
	privLocal := hasPrivateLocalDNS(localDNS)
	out := make([]string, 0, len(lines)+len(extraLocalDomains)*3+8)

	inDns := false
	inPolicy := false
	policyIndent := -1
	policyKeyIndent := -1
	existingPolicyKeys := make(map[string]struct{})

	emitExtraDomains := func() {
		if !privLocal || len(extraLocalDomains) == 0 || policyIndent < 0 {
			return
		}
		kIndent := policyKeyIndent
		if kIndent < 0 {
			kIndent = policyIndent + 2
		}
		keyPrefix := strings.Repeat(" ", kIndent)
		itemPrefix := strings.Repeat(" ", kIndent+2)
		for _, dom := range extraLocalDomains {
			d := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(dom), "+."))
			d = strings.TrimPrefix(d, "*.")
			if d == "" {
				continue
			}
			key := "+." + d
			if _, ok := existingPolicyKeys[key]; ok {
				continue
			}
			if _, ok := existingPolicyKeys[d]; ok {
				continue
			}
			existingPolicyKeys[key] = struct{}{}
			out = append(out, keyPrefix+key+":")
			for _, srv := range localDNS {
				out = append(out, itemPrefix+"- "+srv)
			}
		}
	}

	i := 0
	for i < len(lines) {
		line := lines[i]
		trimmed := strings.TrimSpace(line)
		isTop := len(line) > 0 && line[0] != ' ' && line[0] != '\t' && !strings.HasPrefix(trimmed, "#")
		indent := len(line) - len(strings.TrimLeft(line, " \t"))

		if isTop {
			if inPolicy {
				emitExtraDomains()
				inPolicy = false
			}
			inDns = strings.ToLower(trimmed) == "dns:"
			out = append(out, line)
			i++
			continue
		}

		if inDns && !inPolicy && strings.ToLower(trimmed) == "nameserver-policy:" {
			inPolicy = true
			policyIndent = indent
			policyKeyIndent = -1
			out = append(out, line)
			i++
			continue
		}

		if inPolicy {
			if trimmed != "" && !strings.HasPrefix(trimmed, "#") && indent <= policyIndent {
				emitExtraDomains()
				inPolicy = false
				out = append(out, line)
				i++
				continue
			}
			if trimmed == "" || strings.HasPrefix(trimmed, "#") {
				out = append(out, line)
				i++
				continue
			}
			// A key inside nameserver-policy (e.g. `    +.example.com:` or `    '+.example.com': [system, ...]`)
			if policyKeyIndent < 0 {
				policyKeyIndent = indent
			}
			if indent == policyKeyIndent {
				colonIdx := strings.IndexByte(trimmed, ':')
				if colonIdx <= 0 {
					out = append(out, line)
					i++
					continue
				}
				rawKey := strings.TrimSpace(trimmed[:colonIdx])
				normKey := strings.ToLower(strings.Trim(rawKey, `"'`))
				existingPolicyKeys[normKey] = struct{}{}
				inlineVal := strings.TrimSpace(trimmed[colonIdx+1:])

				// Collect inline or block-list servers for this key
				var items []string
				itemIndent := indent + 2
				nextIdx := i + 1
				if inlineVal != "" {
					if strings.HasPrefix(inlineVal, "[") && strings.HasSuffix(inlineVal, "]") {
						inner := strings.TrimSpace(inlineVal[1 : len(inlineVal)-1])
						for _, tok := range strings.Split(inner, ",") {
							t := strings.TrimSpace(strings.Trim(tok, `"'`))
							if t != "" {
								items = append(items, t)
							}
						}
					} else {
						t := strings.TrimSpace(strings.Trim(inlineVal, `"'`))
						if t != "" {
							items = append(items, t)
						}
					}
				} else {
					for nextIdx < len(lines) {
						nl := lines[nextIdx]
						nt := strings.TrimSpace(nl)
						if nt == "" || strings.HasPrefix(nt, "#") {
							nextIdx++
							continue
						}
						ni := len(nl) - len(strings.TrimLeft(nl, " \t"))
						if ni <= indent {
							break
						}
						if strings.HasPrefix(nt, "-") {
							if len(items) == 0 {
								itemIndent = ni
							}
							val := strings.TrimSpace(strings.TrimPrefix(nt, "-"))
							if cIdx := strings.Index(val, " #"); cIdx >= 0 {
								val = strings.TrimSpace(val[:cIdx])
							}
							val = strings.Trim(val, `"'`)
							if val != "" {
								items = append(items, val)
							}
						}
						nextIdx++
					}
				}

				// Check whether this key uses `system`
				hasSystem := false
				firstIsSystem := false
				for idxItem, it := range items {
					if strings.EqualFold(it, "system") {
						hasSystem = true
						if idxItem == 0 {
							firstIsSystem = true
						}
					}
				}

				if !hasSystem {
					// Emit untouched lines
					for k := i; k < nextIdx; k++ {
						out = append(out, lines[k])
					}
					i = nextIdx
					continue
				}

				var replaced []string
				if firstIsSystem && privLocal {
					// Exclusive local corporate/LAN DNS so public DoH cannot race & poison split-horizon answers
					replaced = append(replaced, localDNS...)
				} else {
					seenSrv := make(map[string]struct{})
					for _, it := range items {
						if strings.EqualFold(it, "system") {
							for _, srv := range localDNS {
								if _, ok := seenSrv[srv]; !ok {
									seenSrv[srv] = struct{}{}
									replaced = append(replaced, srv)
								}
							}
						} else {
							if _, ok := seenSrv[it]; !ok {
								seenSrv[it] = struct{}{}
								replaced = append(replaced, it)
							}
						}
					}
				}

				out = append(out, strings.Repeat(" ", indent)+rawKey+":")
				itemPrefix := strings.Repeat(" ", itemIndent)
				for _, srv := range replaced {
					out = append(out, itemPrefix+"- "+srv)
				}
				i = nextIdx
				continue
			}
		}

		out = append(out, line)
		i++
	}
	if inPolicy {
		emitExtraDomains()
	}
	return out
}

func buildManagedMihomoYAMLFull(raw, ctrlAddr, secret string, mixedPort int, tunEnable bool, allowLan bool, meshRouteEnable bool, splitCfg RoutingSplitConfig, exitGuardBlocked bool) string {
	return buildManagedMihomoYAMLFor(nil, raw, ctrlAddr, secret, mixedPort, tunEnable, allowLan, meshRouteEnable, splitCfg, exitGuardBlocked)
}

// buildManagedMihomoYAMLFor 是托管配置的唯一生成器。local 为 nil 表示官方订阅；
// 不为 nil 时 raw 是 prepareLocalExitProfile 处理过的外部订阅，差异只有极速线路的来源、抗指纹通道和全局模式的域名规则。
func buildManagedMihomoYAMLFor(local *localExitProfile, raw, ctrlAddr, secret string, mixedPort int, tunEnable bool, allowLan bool, meshRouteEnable bool, splitCfg RoutingSplitConfig, exitGuardBlocked bool) string {
	splitCfg.Mode = normalizeSplitMode(splitCfg.Mode)
	hopNames := extractHopProxyNames(raw)
	if local != nil {
		hopNames = []string{local.dailyRoute}
	}
	smartActive := splitCfg.Mode == "smart" && len(hopNames) > 0

	var localDNS []string
	var localDirectDomains []string
	if tunEnable {
		localDNS = localSystemDNSFunc()
		seenDom := make(map[string]struct{})
		addLocalDom := func(rawDom string) {
			d := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(rawDom), "+."))
			d = strings.TrimPrefix(d, "*.")
			d = strings.Trim(d, ".")
			if d == "" || !strings.Contains(d, ".") {
				return
			}
			if _, ok := seenDom[d]; ok {
				return
			}
			seenDom[d] = struct{}{}
			localDirectDomains = append(localDirectDomains, d)
		}
		for _, sd := range localDNSSearchFunc() {
			addLocalDom(sd)
		}
	}

	directHosts := managedProxyBypassHosts(managedWebRTCStunHosts()...)
	fakeIPExtras := append(append([]string(nil), directHosts...), dnsblFakeIPFilterHosts...)
	for _, ld := range localDirectDomains {
		fakeIPExtras = append(fakeIPExtras, "+."+ld)
	}
	normalizedRaw := strings.ReplaceAll(raw, "\r\n", "\n")
	lines := lazyExitGroupLines(strings.Split(normalizedRaw, "\n"))
	if tunEnable && len(localDNS) > 0 {
		lines = rewriteNameserverPolicySection(lines, localDNS, localDirectDomains)
	}
	filtered := make([]string, 0, len(lines)+len(directHosts)*2+16)
	skipIndented := false

	// Pre-scan fake-ip-filter section only (avoid whole-file false positives if host appears elsewhere)
	inFakeIP := false
	fakeIPIndent := -1
	existingFakeIP := make(map[string]struct{})
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		curIndent := len(line) - len(strings.TrimLeft(line, " \t"))
		if strings.ToLower(trimmed) == "fake-ip-filter:" {
			inFakeIP = true
			fakeIPIndent = curIndent
			continue
		}
		if inFakeIP {
			if curIndent <= fakeIPIndent {
				inFakeIP = false
			} else if strings.HasPrefix(trimmed, "-") {
				val := strings.TrimSpace(strings.TrimPrefix(trimmed, "-"))
				val = strings.Trim(val, `"'`)
				existingFakeIP[strings.ToLower(val)] = struct{}{}
			}
		}
	}

	hasSmartRealmGroup := strings.Contains(raw, "name: SmartRealm\n") ||
		strings.Contains(raw, "name: SmartRealm\r") ||
		strings.Contains(raw, "name: SmartRealm,") ||
		strings.Contains(raw, "name: SmartRealm}") ||
		strings.Contains(raw, "name: 'SmartRealm'") ||
		strings.Contains(raw, `name: "SmartRealm"`) ||
		strings.Contains(raw, "name: "+exitGuardGroupName)
	siteHost := extractHostFromOrigin(siteOrigin)
	inRulesSection := false
	inDnsSection := false
	hasDnsSection := false

	for idx, line := range lines {
		trimmed := strings.TrimSpace(line)
		isTopLevel := len(line) > 0 && line[0] != ' ' && line[0] != '\t' && !strings.HasPrefix(trimmed, "#")
		if isTopLevel {
			skipIndented = false
			lower := strings.ToLower(trimmed)
			inRulesSection = (lower == "rules:")
			inDnsSection = (lower == "dns:")
			if inDnsSection {
				hasDnsSection = true
			}
			if strings.HasPrefix(lower, "mixed-port:") ||
				strings.HasPrefix(lower, "port:") ||
				strings.HasPrefix(lower, "socks-port:") ||
				strings.HasPrefix(lower, "external-controller:") ||
				strings.HasPrefix(lower, "secret:") ||
				strings.HasPrefix(lower, "allow-lan:") ||
				strings.HasPrefix(lower, "ipv6:") ||
				strings.HasPrefix(lower, "log-level:") ||
				strings.HasPrefix(lower, "find-process-mode:") ||
				isManagedGeoKey(lower) {
				continue
			}
			// geox-url 由客户端统一指向本机，订阅里的不用，见 core_data_update.go。
			if strings.HasPrefix(lower, "tun:") || strings.HasPrefix(lower, "sniffer:") || strings.HasPrefix(lower, "geox-url:") {
				skipIndented = true
				continue
			}
		} else if skipIndented {
			if trimmed == "" || line[0] == ' ' || line[0] == '\t' {
				continue
			}
			skipIndented = false
		}
		// Strip any upstream dns.ipv6 setting so we always enforce dns.ipv6: false below dns:
		if inDnsSection && !isTopLevel && strings.HasPrefix(strings.ToLower(trimmed), "ipv6:") {
			continue
		}
		// Strip previously injected SR-MESH / SR-EXIT-GUARD / SR-EXIT-PROBE / SR-FAST / smart-split / IPv6 lines so rewrites are 100% idempotent.
		if strings.Contains(trimmed, "name: "+meshSocksProxyName+",") ||
			strings.Contains(trimmed, ","+meshSocksProxyName+",no-resolve") ||
			strings.Contains(trimmed, "name: "+exitGuardGroupName+",") ||
			strings.Contains(trimmed, "name: "+exitProbeGroupName+",") ||
			isSmartSplitManagedLine(trimmed) ||
			isPlainMeshInfraRuleLine(trimmed, directHosts) ||
			isLANGuardRuleLine(trimmed) ||
			isExitProbeRuleLine(trimmed) ||
			strings.Contains(trimmed, ipv6DomainRejectRegex) ||
			(strings.Contains(trimmed, "DOMAIN-REGEX") && strings.Contains(trimmed, `6\.ipw\.cn`) && strings.Contains(trimmed, ",REJECT")) ||
			trimmed == "- IP-CIDR6,::1/128,DIRECT,no-resolve" ||
			trimmed == "- IP-CIDR6,fe80::/10,DIRECT,no-resolve" ||
			trimmed == "- IP-CIDR6,fc00::/7,DIRECT,no-resolve" ||
			trimmed == "- IP-CIDR6,::/0,REJECT,no-resolve" {
			continue
		}

		outLine := line
		// Restore or pause blanket UDP/443 QUIC block reversibly when toggling smart <-> global mode.
		const pausedQuicPrefix = "# sr-split-paused-quic: "
		if inRulesSection && !isTopLevel {
			if strings.HasPrefix(trimmed, pausedQuicPrefix) {
				if !smartActive {
					outLine = "  " + strings.TrimPrefix(trimmed, pausedQuicPrefix)
				} else {
					filtered = append(filtered, outLine)
					continue
				}
			} else if smartActive && strings.Contains(strings.ToUpper(trimmed), "AND,((NETWORK,UDP),(DST-PORT,443)),REJECT") {
				filtered = append(filtered, "  "+pausedQuicPrefix+trimmed)
				continue
			}
		}

		// Route user traffic through SR-EXIT-GUARD (Fail-Closed Kill-Switch), while keeping
		// probe/control domains exempt so auto-recovery can verify the expected exit IP.
		// In smart split mode, MATCH routes to SR-FAST (single-hop airport) while high-trust AI/risk
		// domains & pinned apps above route strictly to SR-EXIT-GUARD.
		if hasSmartRealmGroup && inRulesSection && !isTopLevel && strings.HasPrefix(trimmed, "-") {
			lowLine := strings.ToLower(trimmed)
			isMatchRule := strings.HasPrefix(lowLine, "- match,") || strings.HasPrefix(lowLine, "- 'match,") || strings.HasPrefix(lowLine, `- "match,`)
			if isMatchRule {
				if smartActive {
					outLine = "  - MATCH," + fastTrackGroupName
				} else {
					outLine = "  - MATCH," + exitGuardGroupName
				}
			} else {
				isProbeExempt := containsExitProbeHost(lowLine) ||
					strings.Contains(lowLine, "www.gstatic.com") ||
					(siteHost != "" && strings.Contains(lowLine, siteHost))
				if !isProbeExempt && strings.Contains(outLine, ",SmartRealm") {
					outLine = strings.Replace(outLine, ",SmartRealm", ","+exitGuardGroupName, 1)
				}
			}
		}
		filtered = append(filtered, outLine)

		lowerTrim := strings.ToLower(trimmed)
		if isTopLevel && lowerTrim == "dns:" {
			dnsIndent := "  "
			for j := idx + 1; j < len(lines); j++ {
				nxt := lines[j]
				nt := strings.TrimSpace(nxt)
				if nt == "" || strings.HasPrefix(nt, "#") {
					continue
				}
				if nxt[0] != ' ' && nxt[0] != '\t' {
					break
				}
				dnsIndent = nxt[:len(nxt)-len(strings.TrimLeft(nxt, " \t"))]
				break
			}
			filtered = append(filtered, dnsIndent+"ipv6: false")
		}
		if isTopLevel && lowerTrim == "proxies:" && meshRouteEnable {
			meshUser, meshPass := meshSocksCredential()
			filtered = append(filtered, fmt.Sprintf("  - {name: %s, type: socks5, server: 127.0.0.1, port: %d, username: %s, password: %s, udp: false}", meshSocksProxyName, meshSocksPort, meshUser, meshPass))
		}
		if isTopLevel && lowerTrim == "proxy-groups:" && hasSmartRealmGroup {
			probeProxies := []string{"SmartRealm"}
			if local == nil && strings.Contains(raw, "SSFP · Apple") {
				probeProxies = append(probeProxies, `"SSFP · Apple"`)
			}
			if local == nil && strings.Contains(raw, "SSFP · Windows") {
				probeProxies = append(probeProxies, `"SSFP · Windows"`)
			}
			var egProxies []string
			if exitGuardBlocked {
				// Fail-closed by construction: when the Kill-Switch is tripped, put REJECT first
				// so PUT /configs?force=true NEVER opens a fail-open window.
				egProxies = append([]string{"REJECT"}, probeProxies...)
			} else {
				egProxies = append(append([]string(nil), probeProxies...), "REJECT")
			}
			filtered = append(filtered,
				fmt.Sprintf("  - {name: %s, type: select, proxies: [%s]}", exitProbeGroupName, strings.Join(probeProxies, ", ")),
				fmt.Sprintf("  - {name: %s, type: select, proxies: [%s]}", exitGuardGroupName, strings.Join(egProxies, ", ")),
			)
			if len(hopNames) > 0 {
				filtered = append(filtered,
					fmt.Sprintf("  - {name: %s, type: url-test, url: \"http://www.gstatic.com/generate_204\", interval: 180, tolerance: 50, lazy: true, proxies: [%s]}", fastTrackGroupName, quoteYAMLStrings(hopNames)),
				)
			}
		}
		if isTopLevel && lowerTrim == "rules:" {
			if hasSmartRealmGroup {
				for _, ep := range managedExitIPProbeEndpoints {
					filtered = append(filtered, "  - DOMAIN,"+ep.host+","+exitProbeGroupName)
				}
			}
			if meshRouteEnable {
				filtered = append(filtered,
					"  - IP-CIDR,100.64.0.0/10,"+meshSocksProxyName+",no-resolve",
					"  - IP-CIDR6,fd7a:115c:a1e0::/48,"+meshSocksProxyName+",no-resolve",
				)
			}
			filtered = append(filtered,
				"  - IP-CIDR6,::1/128,DIRECT,no-resolve",
				"  - IP-CIDR6,fe80::/10,DIRECT,no-resolve",
				"  - IP-CIDR6,fc00::/7,DIRECT,no-resolve",
				"  - IP-CIDR6,::/0,REJECT,no-resolve",
				"  - "+yamlSingleQuote("DOMAIN-REGEX,"+ipv6DomainRejectRegex+",REJECT"),
			)
			// 组网控制端/STUN 直连规则必须排在应用锁定和自定义域名规则之前，见 mesh_infra_route.go。
			filtered = append(filtered, meshInfraRuleLines(directHosts)...)
			// 内核下载分流数据时也走这些规则，本机客户端必须直连，见 core_data_update.go。
			filtered = append(filtered, "  - "+loopbackDirectRule+" "+splitRuleMarker)
			// 客户端自己的 UDP（组网打洞、远程桌面媒体）不进代理节点，见 mesh_infra_route.go。
			filtered = append(filtered, "  - "+yamlSingleQuote(selfUDPDirectRule)+" "+splitRuleMarker)
			// Inject smart-split per-app & high-trust domain rules BEFORE China/upstream rules so
			// pinned apps (Claude/Cursor/etc.) and AI/risk domains are 100% locked to SR-EXIT-GUARD.
			// LAN private CIDRs + unconditional Claude hard-lock are prepended inside both builders.
			if smartActive && hasSmartRealmGroup {
				filtered = append(filtered, buildSmartSplitRuleLines(splitCfg)...)
			} else if local != nil {
				// 外部订阅自带的国内直连等规则不受我们控制，全局模式也要生成高信任域名和固定出口名单，不能被它们抢先命中。
				filtered = append(filtered, buildLocalGlobalRuleLines(splitCfg)...)
			} else if hasSmartRealmGroup {
				// Global mode always enforces Claude hard-lock + honors explicit guard/direct per-app rules (never "fast").
				filtered = append(filtered, buildGlobalAppRuleLines(splitCfg)...)
			}
		} else if len(fakeIPExtras) > 0 && lowerTrim == "fake-ip-filter:" {
			indent := line[:len(line)-len(strings.TrimLeft(line, " \t"))] + "  "
			for _, h := range fakeIPExtras {
				if _, ok := existingFakeIP[strings.ToLower(h)]; !ok {
					filtered = append(filtered, indent+"- '"+h+"'")
				}
			}
		}
	}

	var b strings.Builder
	fmt.Fprintf(&b, "mixed-port: %d\n", mixedPort)
	if allowLan {
		b.WriteString("allow-lan: true\n")
	} else {
		b.WriteString("allow-lan: false\n")
	}
	b.WriteString("ipv6: false\n")
	b.WriteString("find-process-mode: strict\n")
	b.WriteString(coreLogLevelLine)
	b.WriteString("sniffer:\n")
	b.WriteString("  enable: true\n")
	b.WriteString("  parse-pure-ip: true\n")
	b.WriteString("  sniff:\n")
	b.WriteString("    TLS:\n")
	b.WriteString("      ports: [443]\n")
	b.WriteString("    QUIC:\n")
	b.WriteString("      ports: [443]\n")
	fmt.Fprintf(&b, "external-controller: %s\n", ctrlAddr)
	if secret != "" {
		fmt.Fprintf(&b, "secret: %s\n", secret)
	}
	b.WriteString(geoxURLSection(secret))
	if tunEnable {
		excludes := []string{"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "fc00::/7", "fe80::/10"}
		if !meshRouteEnable {
			excludes = append(excludes, "100.64.0.0/10", "fd7a:115c:a1e0::/48")
		}
		// Ensure discovered upstream local DNS servers outside RFC1918 also bypass TUN directly
		// so Mihomo DNS queries to corporate/ISP local resolvers never loop back into utun.
		for _, srv := range localDNS {
			if !isRFC1918IPv4(srv) && isValidUpstreamDNSIP(srv) {
				if ip := net.ParseIP(srv); ip != nil && ip.To4() != nil {
					excludes = append(excludes, ip.To4().String()+"/32")
				}
			}
		}
		// 组网控制端不进 TUN，直接走物理网卡，内核重载/熔断都不影响组网，见 mesh_infra_route.go。
		excludes = append(excludes, meshControlRouteExcludes()...)
		writeTUNSection(&b, "gVisor", excludes, tunUsesDescriptor())
		// If the upstream subscription YAML omits a top-level dns: section (e.g. minimal templates),
		// inject a safe fake-ip DNS block with explicit fake-ip-filter bypasses so domestic control/STUN hosts
		// never get hijacked into 198.18.0.x Fake-IPs.
		if !hasDnsSection && len(fakeIPExtras) > 0 {
			b.WriteString("dns:\n")
			b.WriteString("  enable: true\n")
			b.WriteString("  ipv6: false\n")
			b.WriteString("  enhanced-mode: fake-ip\n")
			b.WriteString("  fake-ip-range: 198.18.0.1/16\n")
			b.WriteString("  default-nameserver:\n")
			b.WriteString("    - 223.5.5.5\n")
			b.WriteString("    - 119.29.29.29\n")
			b.WriteString("  nameserver:\n")
			b.WriteString("    - 223.5.5.5\n")
			b.WriteString("    - 119.29.29.29\n")
			b.WriteString("  fake-ip-filter:\n")
			b.WriteString("    - '*.lan'\n")
			b.WriteString("    - '*.local'\n")
			for _, h := range fakeIPExtras {
				b.WriteString("    - '" + h + "'\n")
			}
		}
	} else {
		b.WriteString("tun:\n")
		b.WriteString("  enable: false\n")
	}
	b.WriteString(strings.Join(filtered, "\n"))
	if allowLan {
		return injectLANGuard(b.String())
	}
	return b.String()
}

// Start launches the managed mihomo subprocess and enables OS system proxy (unless TUN is active or disabled).
func (m *CoreManager) Start(ctx context.Context) error {
	stops := m.stopCount()
	if err := m.lockStart(ctx); err != nil {
		return err
	}
	defer m.startMu.Unlock()
	m.mu.Lock()
	running := m.running
	m.mu.Unlock()
	if running {
		return nil
	}
	err := m.startLocked(ctx, stops)
	if err != nil && !errors.Is(err, errCoreStopped) {
		m.setError(err)
	}
	return err
}

var errNoLocalConfig = errors.New("本机还没有订阅配置")

// prepareSmartRealmConfig makes sure there is a config.yaml the engine accepts, downloading the subscription
// again if there is none or if it is broken.
func (m *CoreManager) prepareSmartRealmConfig(ctx context.Context) error {
	err := errNoLocalConfig
	if existing, rerr := os.ReadFile(m.configYAMLPath()); rerr == nil && len(existing) >= 128 && isSmartRealmYAML(string(existing)) {
		// Upgrade existing on-disk config.yaml with latest SmartRealm managed rules (e.g. DIRECT mesh bypass).
		m.mu.Lock()
		tunCur := m.tunOn
		m.mu.Unlock()
		_ = m.rewriteTUNInYAML(tunCur)
		current, rerr := os.ReadFile(m.configYAMLPath())
		if rerr != nil {
			return rerr
		}
		err = m.validateConfig(string(current))
	} else if cached, rerr := os.ReadFile(m.smartRealmRawYAMLPath()); rerr == nil && len(cached) > 128 {
		_, err = m.writeActiveProfileConfig(string(cached), false)
	}
	if err == nil {
		return nil
	}
	if !errors.Is(err, errNoLocalConfig) {
		log.Printf("core: %v — downloading the subscription again", err)
	}
	if serr := m.SyncSubscription(ctx, ""); serr != nil {
		if errors.Is(err, errNoLocalConfig) {
			return serr
		}
		return fmt.Errorf("%w（重新下载订阅也没有成功：%v）", err, serr)
	}
	return nil
}

func (m *CoreManager) startLocked(ctx context.Context, stops int) error {
	m.setError(nil)
	if err := m.EnsureBinary(ctx); err != nil {
		return err
	}
	if err := m.ensureProtectedEngine(ctx); err != nil {
		return err
	}
	isCustom := m.IsCustomProfileActive()
	if isCustom {
		cp := m.cfg.ActiveCustomProfile()
		if cp == nil {
			return errors.New("当前选中的外部订阅不存在")
		}
		rawBytes, rerr := os.ReadFile(m.customRawYAMLPath(cp.ID))
		if rerr != nil {
			if cp.URL != "" {
				var fetched string
				fetched, rerr = fetchExternalSubscriptionYAML(ctx, cp.URL, false)
				if rerr == nil {
					rawBytes = []byte(fetched)
					_ = os.MkdirAll(m.profilesDir(), 0o700)
					_ = os.WriteFile(m.customRawYAMLPath(cp.ID), rawBytes, 0o600)
				}
			}
		}
		if rerr != nil {
			return fmt.Errorf("读取外部订阅配置失败: %w", rerr)
		}
		if _, werr := m.writeActiveProfileConfig(string(rawBytes), true); werr != nil {
			return werr
		}
	} else if err := m.prepareSmartRealmConfig(ctx); err != nil {
		return err
	}

	m.mu.Lock()
	tunEnabled := m.tunOn
	m.mu.Unlock()

	if tunEnabled {
		if err := m.ensureCoreTUNPrivilege(ctx, false); err != nil {
			log.Printf("core: TUN privilege unavailable (%v) — falling back to System Proxy mode", err)
			m.mu.Lock()
			m.tunOn = false
			m.cfg.ManagedTUN = false
			m.mu.Unlock()
			_ = saveConfig(m.cfgPath, m.cfg)
			_ = m.rewriteTUNInYAML(false)
			tunEnabled = false
		} else {
			_ = m.rewriteTUNInYAML(true) // how the interface is opened depends on the authorization
		}
	}

	err := m.launchEngine(ctx, stops, m.coreSwapAllowed())
	if tunEnabled && needsTUNHelper(true) && startFailedWithTUN(ctx, err) {
		// 只退回这一次，不改用户的设置：下次启动再试 TUN。
		log.Printf("core: engine did not start with TUN (%v) — using the system proxy for now", err)
		m.recordSecurityEvent("guard", "warn", "TUN 没有启动，暂时改用系统代理", err.Error())
		m.stopProcessOnly()
		m.mu.Lock()
		m.tunOn = false
		m.mu.Unlock()
		tunEnabled = false
		if err = m.rewriteTUNInYAML(false); err == nil {
			err = m.launchEngine(ctx, stops, false)
		}
	}
	if err != nil {
		m.mu.Lock()
		managed := m.cfg.ManagedEnabled
		m.mu.Unlock()
		if managed {
			// Preserve system proxy fail-closed pin when recovering a managed core.
			m.stopProcessOnly()
		} else {
			m.Stop()
		}
		return err
	}

	// Ensure at least one takeover mode (System Proxy or TUN) is enabled when starting built-in core,
	// so closing v2rayN never leaves built-in Mihomo running with neither System Proxy nor TUN active.
	wantSysProxy := !m.cfg.DisableManagedSysProxy || !tunEnabled
	if wantSysProxy {
		if err := osSetSystemProxy(true, "127.0.0.1", managedMixedPort); err != nil {
			log.Printf("core: osSetSystemProxy(true) warning: %v", err)
		} else {
			m.mu.Lock()
			m.sysProxyOn = true
			m.cfg.DisableManagedSysProxy = false
			m.mu.Unlock()
		}
	}

	if tunEnabled {
		osSetTUNDNS(true)
	}
	if m.exitGroupsManaged() {
		if raw, rerr := os.ReadFile(m.configYAMLPath()); rerr == nil {
			m.detectSSFPAvailability(string(raw))
		}
		_ = m.reapplyExitGroups(ctx)
	}
	m.mu.Lock()
	stopped := m.stopSeq != stops
	if !stopped {
		m.cfg.ManagedEnabled = true
	}
	m.mu.Unlock()
	if stopped { // stopped by the user in this very moment: take the settings made above back as well
		m.Stop()
		return errCoreStopped
	}
	_ = saveConfig(m.cfgPath, m.cfg)
	log.Printf("core: built-in mihomo started (controller=%s mixed=%d sysProxy=%v tun=%v)",
		managedControllerAddr, managedMixedPort, m.sysProxyOn, tunEnabled)
	return nil
}

// spawnProcess starts the engine unless it has been stopped on purpose since stops was read. Caller holds startMu.
func (m *CoreManager) spawnProcess(stops int) error {
	m.mu.Lock()
	tun := m.tunOn
	m.mu.Unlock()
	if needsTUNHelper(tun) {
		return m.spawnThroughTUNHelper(stops)
	}
	m.tunLog.Store(false)
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.stopSeq != stops {
		return errCoreStopped
	}

	if err := os.MkdirAll(m.coreDir(), 0o700); err != nil {
		return err
	}
	// Clean up any orphaned managed mihomo from a previous crashed/upgraded/migrated instance
	// so ports 28932/28933 are never stolen by a stale process.
	if m.killOrphanCores() > 0 {
		time.Sleep(150 * time.Millisecond)
	}
	cmd, err := m.coreCommand(m.tunOn)
	if err != nil {
		return fmt.Errorf("准备内置内核启动参数失败: %w", err)
	}
	logF, err := m.openCoreLog()
	if err != nil {
		return err
	}

	cmd.Stdout = logF
	cmd.Stderr = logF
	detachSubprocess(cmd, true)

	if err := cmd.Start(); err != nil {
		// On Windows, a restricted parent Job Object may reject CREATE_BREAKAWAY_FROM_JOB;
		// retry with CREATE_NEW_PROCESS_GROUP + CREATE_NO_WINDOW so launch never fails.
		if runtime.GOOS == "windows" {
			first := cmd
			cmd = exec.Command(first.Path, first.Args[1:]...)
			cmd.Env, cmd.Dir = first.Env, first.Dir
			cmd.Stdout = logF
			cmd.Stderr = logF
			detachSubprocess(cmd, false)
			err = cmd.Start()
		}
		if err != nil {
			logF.Close()
			return fmt.Errorf("启动内置内核进程失败: %w", err)
		}
	}
	_ = os.WriteFile(m.pidFilePath(), []byte(fmt.Sprintf("%d", cmd.Process.Pid)), 0o600)

	stopCh, exited := make(chan struct{}), make(chan struct{})
	m.exited = exited
	m.detached = false
	m.cmd = cmd
	m.running = true
	m.engineInUse = true
	m.lastStartAt = time.Now()
	m.stopCh = stopCh

	go func() {
		err := cmd.Wait()
		logF.Close()
		m.forgetCorePID(cmd.Process.Pid)
		m.engineExited(err, stopCh, exited, func() bool {
			if m.cmd != cmd {
				return false
			}
			m.cmd = nil
			return true
		})
	}()
	return nil
}

// engineExited 在内核结束后调用一次：意外退出就按次数拉长间隔重新拉起。forget 在持有 mu 时清掉对这个内核的记录，
// 返回 false 表示已经换成了别的内核。
func (m *CoreManager) engineExited(err error, stopCh, exited chan struct{}, forget func() bool) {
	m.mu.Lock()
	wasExpected := false
	select {
	case <-stopCh:
		wasExpected = true
	default:
	}
	if forget() {
		m.running = false
	}
	wasTun := m.tunOn
	managed := m.cfg.ManagedEnabled
	if !wasExpected { // stopping it on purpose must not delay the recovery from a real crash later
		if time.Since(m.lastStartAt) >= 30*time.Second {
			m.crashCount = 0
		}
		m.crashCount++
	}
	attempt, seq := m.crashCount, m.stopSeq
	m.mu.Unlock()
	close(exited)
	if !wasExpected && managed {
		const maxAutoRestarts = 8
		if attempt > maxAutoRestarts {
			msg := fmt.Errorf("内置内核连续异常退出超过 %d 次，已暂停自动拉起（系统代理保持拒网保护）", maxAutoRestarts)
			m.setError(msg)
			log.Printf("core: %v", msg)
			if wasTun {
				osSetTUNDNS(false)
			}
			return
		}
		backoffs := []time.Duration{1500 * time.Millisecond, 3 * time.Second, 6 * time.Second, 15 * time.Second, 30 * time.Second}
		delay := backoffs[len(backoffs)-1]
		if attempt-1 < len(backoffs) {
			delay = backoffs[attempt-1]
		}
		log.Printf("core: managed mihomo exited unexpectedly (%v) — auto-restarting in %v (attempt %d/%d) to protect exit IP ...", err, delay, attempt, maxAutoRestarts)
		// Keep system proxy pinned to 127.0.0.1:28933 during recovery so browsers fail-closed instead of leaking direct.
		go func() {
			time.Sleep(delay)
			m.mu.Lock()
			stillManaged := m.cfg.ManagedEnabled && m.stopSeq == seq // not stopped on purpose meanwhile
			alreadyRunning := m.running
			m.mu.Unlock()
			if !stillManaged || alreadyRunning {
				return
			}
			rCtx, cancel := context.WithTimeout(context.Background(), coreRestartTimeout)
			defer cancel()
			if rerr := m.Start(rCtx); rerr != nil {
				log.Printf("core: auto-restart attempt %d failed: %v", attempt, rerr)
				if wasTun {
					osSetTUNDNS(false)
				}
			}
		}()
	}
}

// stopProcessOnly terminates only the managed mihomo subprocess without touching OS system proxy settings.
func (m *CoreManager) stopProcessOnly() {
	m.mu.Lock()
	if m.detached {
		m.mu.Unlock()
		return
	}
	cmd := m.cmd
	stopCh := m.stopCh
	exited := m.exited
	m.cmd = nil
	m.tunRun = ""
	m.running = false
	m.stopCh = nil
	m.mu.Unlock()

	if stopCh != nil {
		select {
		case <-stopCh:
		default:
			close(stopCh)
		}
	}
	m.killEngine(cmd, exited)
}

func (m *CoreManager) killEngine(cmd *exec.Cmd, exited <-chan struct{}) {
	m.stopTUNEngine()
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
		select { // its ports and, on Windows, its files are only free afterwards
		case <-exited:
		case <-time.After(3 * time.Second):
		}
	} else {
		m.killRecordedCore()
	}
	_ = os.Remove(m.pidFilePath())
}

// Stop terminates the managed mihomo process and cleanly restores OS system proxy settings.
// When detached for zero-drop hot-upgrade handover, Stop is strictly a no-op so defer hooks
// can never kill the live proxy engine or revert system proxy to direct.
func (m *CoreManager) Stop() {
	_ = m.SaveSecurityStateNow()
	m.mu.Lock()
	if m.detached {
		m.mu.Unlock()
		log.Printf("core: skipping Stop() — built-in mihomo is detached for zero-drop hot-upgrade")
		return
	}
	m.stopSeq++
	m.engineInUse = false
	cmd := m.cmd
	stopCh := m.stopCh
	exited := m.exited
	wasSysProxy := m.sysProxyOn
	wasTun := m.tunOn
	m.cmd = nil
	m.tunRun = ""
	m.running = false
	m.sysProxyOn = false
	m.stopCh = nil
	m.mu.Unlock()

	if stopCh != nil {
		select {
		case <-stopCh:
		default:
			close(stopCh)
		}
	}
	m.killEngine(cmd, exited)
	if wasTun {
		osSetTUNDNS(false)
	}
	if wasSysProxy {
		if err := osSetSystemProxy(false, "", 0); err != nil {
			log.Printf("core: restore system proxy warning: %v", err)
		}
	}
	invalidateCachedIPPure()
	log.Printf("core: built-in mihomo stopped (sysProxy restored=%v)", wasSysProxy)
}

func (m *CoreManager) DisableAndStop() {
	m.mu.Lock()
	m.cfg.ManagedEnabled = false
	m.mu.Unlock()
	_ = saveConfig(m.cfgPath, m.cfg)
	m.Stop()
}

func (m *CoreManager) SetSystemProxy(enable bool) error {
	if enable {
		if err := osSetSystemProxy(true, "127.0.0.1", managedMixedPort); err != nil {
			return err
		}
		m.mu.Lock()
		m.sysProxyOn = true
		m.cfg.DisableManagedSysProxy = false
		m.mu.Unlock()
	} else {
		if err := osSetSystemProxy(false, "", 0); err != nil {
			return err
		}
		m.mu.Lock()
		m.sysProxyOn = false
		m.cfg.DisableManagedSysProxy = true
		m.mu.Unlock()
	}
	_ = saveConfig(m.cfgPath, m.cfg)
	m.invalidateConflictCache()
	return nil
}

func (m *CoreManager) rewriteTUNInYAMLLocked(enable bool) error {
	m.mu.Lock()
	allowLAN := m.allowLanOn
	meshRoute := m.meshRouteOn
	splitCfg := m.splitCfg
	blocked := m.exitGuardBlocked
	isCustom := m.cfg.IsCustomProfileActive()
	localExit := m.cfg.activeLocalExit()
	var customPath string
	if isCustom {
		if cp := m.cfg.ActiveCustomProfile(); cp != nil {
			customPath = m.customRawYAMLPath(cp.ID)
		}
	}
	m.mu.Unlock()

	var raw []byte
	var err error
	if isCustom && customPath != "" {
		raw, err = os.ReadFile(customPath)
	} else if !isCustom {
		// Prefer pristine cached upstream SmartRealm YAML so repeated rewrites (TUN/DNS/split toggles)
		// remain 100% lossless and always preserve original nameserver-policy fallback entries.
		if srRaw, rerr := os.ReadFile(m.smartRealmRawYAMLPath()); rerr == nil && len(srRaw) > 128 && isSmartRealmYAML(string(srRaw)) {
			raw = srRaw
		}
	}
	if len(raw) == 0 {
		raw, err = os.ReadFile(m.configYAMLPath())
	}
	if err != nil {
		return err
	}
	var merged string
	if isCustom {
		var full string
		if full, err = m.withLocalNodes(string(raw)); err != nil {
			return err
		}
		if merged, err = buildCustomMihomoYAML(full, localExit, managedControllerAddr, m.secret, m.mixedPort(), enable, allowLAN, meshRoute, splitCfg, blocked); err != nil {
			return err
		}
	} else {
		merged = buildManagedMihomoYAMLFull(string(raw), managedControllerAddr, m.secret, managedMixedPort, enable, allowLAN, meshRoute, splitCfg, blocked)
		if enable {
			key := strings.Join(localSystemDNSFunc(), ",")
			m.mu.Lock()
			m.lastLocalDNSKey = key
			m.mu.Unlock()
		}
	}
	tmp := m.configYAMLPath() + ".tmp"
	if err := os.WriteFile(tmp, []byte(merged), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, m.configYAMLPath())
}

func (m *CoreManager) rewriteTUNInYAML(enable bool) error {
	m.yamlMu.Lock()
	defer m.yamlMu.Unlock()
	return m.rewriteTUNInYAMLLocked(enable)
}

// SetMeshRouting toggles transparent 100.64.0.0/10 -> SR-MESH (tsnet SOCKS5) routing in Mihomo.
func (m *CoreManager) SetMeshRouting(ctx context.Context, enable bool) {
	if m.IsCustomProfileActive() {
		return
	}
	m.mu.Lock()
	changed := m.meshRouteOn != enable
	m.meshRouteOn = enable
	tunOn := m.tunOn
	running := m.running
	m.mu.Unlock()
	m.yamlMu.Lock()
	defer m.yamlMu.Unlock()
	if !changed && running {
		if raw, err := os.ReadFile(m.configYAMLPath()); err == nil {
			hasMesh := strings.Contains(string(raw), "name: "+meshSocksProxyName+",")
			_, meshPass := meshSocksCredential()
			if hasMesh == enable && (!enable || strings.Contains(string(raw), meshPass)) {
				return
			}
		}
	}
	if err := m.rewriteTUNInYAMLLocked(tunOn); err != nil {
		return
	}
	if running {
		if updated, err := os.ReadFile(m.configYAMLPath()); err == nil {
			_, _, _ = clashRequest(ctx, m.controllerBaseURL(), m.secret, http.MethodPut, "/configs?force=true", map[string]string{
				"payload": string(updated),
			}, 8*time.Second)
			m.syncTUNInterface(ctx)
			_ = m.reapplyExitGroups(ctx)
			log.Printf("core: reloaded mihomo transparent mesh routing (enabled=%v, socks=127.0.0.1:%d)", enable, meshSocksPort)
		}
	}
}

// StartLocalDNSWatchLoop monitors changes in the host's physical DHCP/system DNS servers
// while TUN mode is active (e.g., moving between office Ethernet and home Wi-Fi) and
// hot-reloads Mihomo's nameserver-policy without dropping connections.
func (m *CoreManager) StartLocalDNSWatchLoop(ctx context.Context) {
	if runtime.GOOS != "darwin" {
		return
	}
	go func() {
		tk := time.NewTicker(15 * time.Second)
		defer tk.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tk.C:
			}
			m.mu.Lock()
			active := m.running && m.tunOn && !m.reloadingTUN && !m.cfg.IsCustomProfileActive()
			prevKey := m.lastLocalDNSKey
			m.mu.Unlock()
			if !active {
				continue
			}
			curKey := strings.Join(localSystemDNSFunc(), ",")
			if curKey == prevKey {
				continue
			}
			log.Printf("core: local physical DNS changed (%q -> %q) — hot-reloading Mihomo split-horizon DNS", prevKey, curKey)
			m.yamlMu.Lock()
			if err := m.rewriteTUNInYAMLLocked(true); err == nil {
				if updated, rerr := os.ReadFile(m.configYAMLPath()); rerr == nil {
					rCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
					_, _, _ = clashRequest(rCtx, m.controllerBaseURL(), m.secret, http.MethodPut, "/configs?force=true", map[string]string{
						"payload": string(updated),
					}, 8*time.Second)
					cancel()
					m.syncTUNInterface(ctx)
					rCtx, cancel = context.WithTimeout(ctx, 8*time.Second)
					_ = m.reapplyExitGroups(rCtx)
					cancel()
				}
			}
			m.yamlMu.Unlock()
		}
	}()
}

// restartEngine restarts only the Mihomo subprocess in-place, for a TUN toggle or an engine update,
// while preserving coreRunning=true, OS System Proxy, and IPPure cache so the UI never flickers offline.
// update also switches to a prepared engine; only a user who agreed to the interruption may ask for that.
func (m *CoreManager) restartEngine(ctx context.Context, stops int, tun, update bool) error {
	if err := m.lockStart(ctx); err != nil {
		return err
	}
	defer m.startMu.Unlock()
	return m.restartEngineLocked(ctx, stops, tun, update)
}

func (m *CoreManager) restartEngineLocked(ctx context.Context, stops int, tun, update bool) error {
	m.mu.Lock()
	m.reloadingTUN = true
	m.mu.Unlock()
	defer func() {
		m.mu.Lock()
		m.reloadingTUN = false
		m.mu.Unlock()
	}()

	m.stopProcessOnly()
	if err := m.launchEngine(ctx, stops, update); err != nil {
		if errors.Is(err, errCoreStopped) {
			return err
		}
		m.stopProcessOnly()
		if tun {
			osSetTUNDNS(false)
		}
		m.setError(err)
		return err
	}

	if tun {
		osSetTUNDNS(true)
	}
	if m.exitGroupsManaged() {
		if raw, rerr := os.ReadFile(m.configYAMLPath()); rerr == nil {
			m.detectSSFPAvailability(string(raw))
		}
		_ = m.reapplyExitGroups(ctx)
	}
	m.setError(nil)
	log.Printf("core: seamlessly restarted built-in mihomo (tun=%v, sysProxy=%v)", tun, m.sysProxyOn)
	return nil
}

func (m *CoreManager) SetTUN(ctx context.Context, enable bool) error {
	stops := m.stopCount()
	if enable {
		if err := m.EnsureBinary(ctx); err != nil {
			return err
		}
		if err := m.ensureCoreTUNPrivilege(ctx, true); err != nil {
			return fmt.Errorf("TUN 授权未完成: %w", err)
		}
	}
	return m.applyTUN(ctx, stops, enable)
}

// applyTUN 保存设置并重启内核使其生效；开启失败时恢复原来的联网方式。
func (m *CoreManager) applyTUN(ctx context.Context, stops int, enable bool) error {
	m.mu.Lock()
	m.tunOn = enable
	m.cfg.ManagedTUN = enable
	wasRunning := m.running
	m.mu.Unlock()
	m.invalidateConflictCache()
	_ = saveConfig(m.cfgPath, m.cfg)

	if !enable {
		osSetTUNDNS(false)
	}
	if err := m.rewriteTUNInYAML(enable); err != nil {
		return err
	}
	if !wasRunning {
		return nil
	}
	err := m.restartEngine(ctx, stops, enable, false)
	if !enable || !startFailedWithTUN(ctx, err) {
		return err
	}
	// 内核带着 TUN 起不来：换回原来的方式，不能让人因为开了个开关就断网。
	m.mu.Lock()
	m.tunOn, m.cfg.ManagedTUN = false, false
	m.mu.Unlock()
	_ = saveConfig(m.cfgPath, m.cfg)
	if rerr := m.rewriteTUNInYAML(false); rerr != nil {
		return errors.Join(err, rerr)
	}
	if rerr := m.restartEngine(ctx, stops, false, false); rerr != nil {
		return errors.Join(err, rerr)
	}
	return fmt.Errorf("TUN 没能打开，已恢复原来的联网方式: %w", err)
}

func (m *CoreManager) SetAllowLAN(ctx context.Context, enable bool) error {
	m.mu.Lock()
	m.allowLanOn = enable
	m.cfg.ManagedAllowLAN = enable
	wasRunning := m.running
	tunOn := m.tunOn
	cfgSnap := *m.cfg
	m.mu.Unlock()
	if err := saveConfig(m.cfgPath, &cfgSnap); err != nil {
		return err
	}
	m.yamlMu.Lock()
	defer m.yamlMu.Unlock()
	rewriteErr := m.rewriteTUNInYAMLLocked(tunOn)
	if !wasRunning {
		return rewriteErr
	}
	// A full reload (not just PATCH allow-lan) is required: the LAN guard rules must be live before the
	// mixed port starts accepting other machines.
	err := rewriteErr
	if err == nil {
		err = m.pushConfigYAMLLocked(ctx)
	}
	if err != nil && !enable {
		// Closing the port matters more than the rules: fall back to the minimal switch.
		_, sc, perr := clashRequest(ctx, m.controllerBaseURL(), m.secret, http.MethodPatch, "/configs", map[string]any{
			"allow-lan": false,
		}, 4*time.Second)
		if perr == nil && sc < 400 {
			return nil
		}
	}
	if err != nil {
		return fmt.Errorf("切换局域网共享代理失败: %w", err)
	}
	if m.exitGroupsManaged() {
		_ = m.reapplyExitGroups(ctx)
	}
	return nil
}

// pushConfigYAMLLocked hot-reloads the on-disk config into the running core (caller holds yamlMu).
func (m *CoreManager) pushConfigYAMLLocked(ctx context.Context) error {
	m.awaitTUNProviders()
	updated, err := os.ReadFile(m.configYAMLPath())
	if err != nil {
		return err
	}
	body, sc, err := clashRequest(ctx, m.controllerBaseURL(), m.secret, http.MethodPut, "/configs?force=true", map[string]string{
		"payload": string(updated),
	}, 8*time.Second)
	if err != nil {
		return err
	}
	if sc < 200 || sc >= 300 {
		return fmt.Errorf("HTTP %d: %s", sc, strings.TrimSpace(string(body)))
	}
	m.syncTUNInterface(ctx)
	return nil
}

// ReloadSubscription fetches the subscription and loads it into the running engine. Connections in use stay on the
// node they were opened with, even when the new subscription no longer has it; only new ones follow the new content.
func (m *CoreManager) ReloadSubscription(ctx context.Context, overrideURL string) error {
	if err := m.SyncSubscription(ctx, overrideURL); err != nil {
		return err
	}
	if !m.IsRunning() || m.IsCustomProfileActive() { // a third-party profile in use is not affected
		return nil
	}
	m.yamlMu.Lock()
	raw, err := os.ReadFile(m.configYAMLPath())
	if err != nil {
		m.yamlMu.Unlock()
		return err
	}
	respBody, sc, err := clashRequest(ctx, m.controllerBaseURL(), m.secret, http.MethodPut, "/configs?force=true", map[string]string{
		"payload": string(raw),
	}, 10*time.Second)
	if err != nil || sc < 200 || sc >= 300 {
		m.yamlMu.Unlock()
		return fmt.Errorf("热重载内置内核配置失败 (HTTP %d): %s %v", sc, strings.TrimSpace(string(respBody)), err)
	}
	m.syncTUNInterface(ctx)
	_ = m.reapplyExitGroups(ctx)
	m.yamlMu.Unlock()
	invalidateCachedIPPure()
	log.Printf("core: hot-reloaded built-in mihomo profile (%d bytes)", len(raw))
	return nil
}

// preflightEngine starts the engine without taking over any traffic and checks that it serves the proxy group.
func (m *CoreManager) preflightEngine(ctx context.Context, stops int) error {
	if err := m.lockStart(ctx); err != nil {
		return err
	}
	defer m.startMu.Unlock()
	m.mu.Lock()
	running := m.running
	m.mu.Unlock()
	if running {
		return nil
	}
	err := m.launchEngine(ctx, stops, m.coreSwapAllowed())
	for deadline := time.Now().Add(coreReadyTimeout); err == nil; time.Sleep(250 * time.Millisecond) {
		if _, gerr := readGroupState(ctx, m.controllerBaseURL(), m.secret, m.cfg.ProxyGroup); gerr == nil {
			return nil
		} else if time.Now().After(deadline) {
			err = gerr
		}
	}
	m.Stop()
	return fmt.Errorf("内置内核预启动自检失败，已自动保留原 v2rayN 不受影响: %w", err)
}

// MigrateFromExternal performs a safe, near-zero-downtime cutover from external v2rayN
// to SmartRealm's built-in managed mihomo core:
// 1. Pre-downloads & SHA256-verifies mihomo + GeoSite.dat + Country.mmdb while v2rayN is still online.
// 2. Syncs latest subscription YAML on isolated ports (28932/28933).
// 3. Starts built-in mihomo & verifies controller + SmartRealm proxy group BEFORE touching v2rayN.
// 4. Gracefully quits v2rayN, waits briefly for it to release proxy/TUN, then enables OS System Proxy.
func (m *CoreManager) MigrateFromExternal(ctx context.Context) error {
	stops := m.stopCount()
	m.setError(nil)
	log.Println("core: starting one-click migration from external v2rayN to built-in core ...")

	if err := m.EnsureBinary(ctx); err != nil {
		m.setError(err)
		return err
	}
	if err := m.SyncSubscription(ctx, ""); err != nil {
		// If a valid cached config.yaml already exists on disk, don't abort cutover on transient network/502 error
		if cached, rerr := os.ReadFile(m.configYAMLPath()); rerr == nil && len(cached) > 256 && strings.Contains(string(cached), "proxies:") {
			log.Printf("core: subscription sync warning during migration (%v) — continuing with cached profile", err)
		} else {
			m.setError(err)
			return err
		}
	}

	// Start built-in mihomo in System Proxy mode first (zero elevation prompts)
	if err := m.preflightEngine(ctx, stops); err != nil {
		m.setError(err)
		return err
	}

	log.Println("core: built-in mihomo pre-flight OK — gracefully stopping external v2rayN ...")
	stopExternalV2rayN()
	// Wait briefly for v2rayN to release its system proxy / TUN before applying ours
	time.Sleep(1800 * time.Millisecond)

	if err := osSetSystemProxy(true, "127.0.0.1", managedMixedPort); err != nil {
		log.Printf("core: migration setSystemProxy warning: %v", err)
	} else {
		m.mu.Lock()
		m.sysProxyOn = true
		m.cfg.DisableManagedSysProxy = false
		m.mu.Unlock()
	}

	if raw, rerr := os.ReadFile(m.configYAMLPath()); rerr == nil {
		m.detectSSFPAvailability(string(raw))
	}
	_ = m.reapplyExitGroups(ctx)
	m.mu.Lock()
	m.cfg.ManagedEnabled = true
	cfgSnap := *m.cfg
	m.mu.Unlock()
	_ = saveConfig(m.cfgPath, &cfgSnap)
	log.Printf("core: one-click migration completed (built-in mihomo active on 127.0.0.1:%d, ManagedEnabled=true)", managedMixedPort)
	return nil
}

// StartExitGuardLoop continuously verifies that the built-in Mihomo exit IP matches expectedExit.
// Fail-closed Kill-Switch: on explicit IP mismatch (immediate) or a lasting outage (see exit_guard.go),
// switches SR-EXIT-GUARD to REJECT and severs active overseas connections so traffic never leaks.
func (m *CoreManager) StartExitGuardLoop(ctx context.Context) {
	// 编译期没有写入出口的构建（别人自己编译或用外部订阅）也要启动循环：
	// 期望出口可能在运行时由用户设置，没有设置时每一轮 triggerExitGuardProbe 会直接返回。
	go func() {
		// Brief grace period on cold boot so Mihomo finishes initial url-test
		select {
		case <-ctx.Done():
			return
		case <-time.After(6 * time.Second):
		}
		for {
			// Guard adopted Mihomo (where m.cmd == nil after hot-upgrade) against silent process exit.
			m.mu.Lock()
			adopted := m.running && m.cmd == nil && m.tunRun == ""
			managed := m.cfg.ManagedEnabled
			secret := m.secret
			m.mu.Unlock()
			if adopted && managed {
				cCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
				alive := clashControllerAlive(cCtx, m.controllerBaseURL(), secret)
				cancel()
				if !alive {
					log.Printf("core: adopted mihomo process disappeared — restarting to maintain fail-closed exit guard")
					m.mu.Lock()
					if m.cmd == nil && m.tunRun == "" {
						m.running = false
					}
					m.mu.Unlock()
					rCtx, rCancel := context.WithTimeout(ctx, coreRestartTimeout)
					if rerr := m.Start(rCtx); rerr != nil {
						log.Printf("core: adopted mihomo recovery start failed: %v", rerr)
					}
					rCancel()
				}
			}

			m.TriggerExitGuardProbe(ctx)
			m.mu.Lock()
			blocked := m.exitGuardBlocked
			fails := m.exitOutage.fails
			m.mu.Unlock()
			interval := 20 * time.Second
			if blocked || fails > 0 {
				interval = 8 * time.Second
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(interval):
			}
		}
	}()
}

// TriggerExitGuardProbe runs one synchronous fail-closed exit-IP verification cycle.
func (m *CoreManager) TriggerExitGuardProbe(ctx context.Context) (string, bool) {
	return m.triggerExitGuardProbe(ctx, false)
}

// TriggerExitGuardProbeManual runs one user-initiated exit-IP verification cycle and always records a security log entry.
func (m *CoreManager) TriggerExitGuardProbeManual(ctx context.Context) (string, bool) {
	return m.triggerExitGuardProbe(ctx, true)
}

func (m *CoreManager) triggerExitGuardProbe(ctx context.Context, manual bool) (string, bool) {
	m.probeMu.Lock()
	defer m.probeMu.Unlock()
	m.mu.Lock()
	local := m.cfg.activeLocalExit()
	exp := m.cfg.effectiveExpectedExit()
	learns := local != nil || m.cfg.learnsExit()
	m.mu.Unlock()
	if (m.IsCustomProfileActive() && local == nil) || (!m.IsCustomProfileActive() && !m.HasSmartRealmSubscription()) {
		m.mu.Lock()
		m.exitGuardBlocked = false
		m.exitGuardReason = ""
		m.exitOutage = exitOutage{}
		m.mu.Unlock()
		return "", false
	}
	// 正在换内核时没有内核可测，测了只会误报出口熔断。
	if !m.IsRunning() || m.IsReloadingTUN() || (exp == "" && !learns) {
		return "", false
	}
	if exp == "" && local == nil {
		return m.adoptSelfExitIP(ctx)
	}
	if exp == "" {
		// 用户没填期望出口：第一次探测成功时记下观测到的 IP，之后以它为准。
		return m.adoptLocalExitIP(ctx, *local)
	}
	m.refreshActiveExitNode(ctx)
	probePath := m.desiredActiveExitGroup()
	t0 := time.Now()
	pCtx, cancel := context.WithTimeout(ctx, exitProbeTimeout)
	gotIP, err := m.probeManagedExitIP(pCtx)
	cancel()
	if errors.Is(ctx.Err(), context.Canceled) {
		return "", false // 程序正在退出，不是出口的问题
	}
	probeMs := int(time.Since(t0).Milliseconds())
	now := time.Now()

	if err == nil && gotIP == exp {
		m.mu.Lock()
		wasBlocked := m.exitGuardBlocked
		m.exitOutage = exitOutage{}
		m.exitGuardLastIP = gotIP
		m.exitGuardLastAt = now.Unix()
		m.exitGuardProbeMs = probeMs
		activeNode := m.activeExitNode
		shouldLog := manual || wasBlocked || m.lastProbeLogAt.IsZero() || now.Sub(m.lastProbeLogAt) >= 3*time.Minute
		if shouldLog {
			m.lastProbeLogAt = now
		}
		m.mu.Unlock()
		if wasBlocked {
			m.setExitGuardBlocked(ctx, false, "", gotIP)
		}
		if shouldLog {
			nodeSuffix := ""
			if activeNode != "" {
				nodeSuffix = " · 节点 " + activeNode
			}
			pathLabel := "标准加速通道"
			if strings.Contains(probePath, "SSFP") {
				if runtime.GOOS == "windows" {
					pathLabel = "抗指纹 · Windows 通道"
				} else {
					pathLabel = "抗指纹 · 苹果通道"
				}
			}
			detail := fmt.Sprintf("经「%s」实测出口 %s，与固定出口一致（耗时 %dms%s）", pathLabel, gotIP, probeMs, nodeSuffix)
			m.recordSecurityEvent("guard", "ok", "固定出口核验通过", detail)
			log.Printf("exit-guard: [核验通过] %s", detail)
		}
		return gotIP, false
	}

	if err == nil && gotIP != "" && gotIP != exp {
		// Explicit wrong exit IP: ZERO tolerance, trip immediately!
		reason := fmt.Sprintf("检测到出口 IP 偏离（当前 %s ≠ 固定出口 %s），已强制 REJECT 拒网防止泄漏", gotIP, exp)
		m.mu.Lock()
		m.exitGuardLastIP = gotIP
		m.exitGuardLastAt = now.Unix()
		m.exitGuardProbeMs = probeMs
		m.mu.Unlock()
		m.setExitGuardBlocked(ctx, true, reason, gotIP)
		return gotIP, true
	}

	// 连不上：持续够久才熔断，判定见 exit_guard.go。已经熔断的继续保持，直到检测通过。
	m.mu.Lock()
	trip := m.exitOutage.add(t0, now, m.lastStartAt)
	outage := m.exitOutage
	blocked := m.exitGuardBlocked
	m.exitGuardLastAt = now.Unix()
	m.exitGuardProbeMs = probeMs
	refresh := exitRefreshDue(outage.fails, m.exitRefreshAt, now)
	if refresh {
		m.exitRefreshAt = now
	}
	m.mu.Unlock()
	if refresh {
		// 先换线再判断：下一轮检测（8 秒后）就能走到新线路上。放后台做，不拖慢这一轮的熔断判定。
		go m.refreshExitGroup(ctx, probePath)
	}
	if !blocked && !manual { // 熔断期间每 8 秒测一次，不必每次都写；手动检测下面另有记录
		log.Printf("exit-guard: 经 %s 检测出口失败（连续 %d 次）：%v", probePath, outage.fails, err)
	}
	if trip {
		reason := fmt.Sprintf("固定出口 %s 已有 %d 秒连不上（%s），走家宽的网站先暂停，恢复后自动放行", exp, int(now.Sub(outage.since).Seconds()), exitProbeErrorText(err))
		m.setExitGuardBlocked(ctx, true, reason, "")
	}
	if trip || blocked {
		return "", true
	}
	if manual {
		detail := fmt.Sprintf("经 %s 探测失败（%v），已记录告警并准备二次复检", probePath, err)
		m.recordSecurityEvent("guard", "warn", "出口探测暂未响应", detail)
		log.Printf("exit-guard: [探测异常] %s", detail)
	}
	return "", false
}

func (m *CoreManager) setExitGuardBlocked(ctx context.Context, blocked bool, reason, lastIP string) {
	m.mu.Lock()
	prev := m.exitGuardBlocked
	m.exitGuardBlocked = blocked
	m.exitGuardReason = reason
	if lastIP != "" {
		m.exitGuardLastIP = lastIP
	}
	secret := m.secret
	m.mu.Unlock()

	target := m.desiredActiveExitGroup()
	if blocked {
		target = "REJECT"
	}
	_, _, err := clashRequest(ctx, m.controllerBaseURL(), secret, http.MethodPut, "/proxies/"+exitGuardGroupName, map[string]any{
		"name": target,
	}, 4*time.Second)
	if err != nil {
		log.Printf("exit-guard: switch %s -> %s warning: %v", exitGuardGroupName, target, err)
	}
	if blocked {
		closed := m.severExitGuardConnections(ctx, secret)
		if !prev {
			detail := fmt.Sprintf("%s（已强制切断 %d 条外网活跃连接）", reason, closed)
			m.recordSecurityEvent("guard", "err", "出口熔断拒网已触发", detail)
			log.Printf("exit-guard: [KILL-SWITCH TRIPPED] %s", detail)
		}
	} else if prev {
		detail := fmt.Sprintf("固定出口 %s 校验通过，SR-EXIT-GUARD 已恢复放行至 %s", lastIP, target)
		m.recordSecurityEvent("guard", "ok", "出口熔断已自动解除", detail)
		log.Printf("exit-guard: [RECOVERED] %s", detail)
	}
}

// severExitGuardConnections closes active connections routed through SR-EXIT-GUARD,
// leaving local/domestic DIRECT and SR-MESH (SSH/remote desktop) sessions untouched.
func (m *CoreManager) severExitGuardConnections(ctx context.Context, secret string) int {
	return m.severNonLocalConnections(ctx, secret, false, nil, nil)
}

// severNonLocalConnections closes active connections on SR-EXIT-GUARD (and optionally SR-FAST
// plus DIRECT connections matching newly guarded domains/processes), while strictly preserving
// SR-MESH (SSH/remote desktop), SR-EXIT-PROBE, and loopback connections.
func (m *CoreManager) severNonLocalConnections(ctx context.Context, secret string, severFast bool, extraGuardHosts []string, extraGuardRules []AppRouteRule) int {
	m.mu.Lock()
	off := append([]string(nil), m.splitCfg.DisabledGroups...)
	m.mu.Unlock()
	ctrlBase := m.controllerBaseURL()
	raw, status, err := clashRequest(ctx, ctrlBase, secret, http.MethodGet, "/connections", nil, 3*time.Second)
	if err != nil || status != http.StatusOK || len(raw) == 0 {
		return 0
	}
	var payload struct {
		Connections []struct {
			ID       string   `json:"id"`
			Chains   []string `json:"chains"`
			Metadata struct {
				Host        string `json:"host"`
				Process     string `json:"process"`
				ProcessPath string `json:"processPath"`
			} `json:"metadata"`
		} `json:"connections"`
	}
	if json.Unmarshal(raw, &payload) != nil {
		return 0
	}
	var toClose []string
	for _, c := range payload.Connections {
		if strings.TrimSpace(c.ID) == "" {
			continue
		}
		preserve := false
		shouldClose := false
		isDirect := true
		for _, ch := range c.Chains {
			if ch == meshSocksProxyName || ch == exitProbeGroupName {
				preserve = true
				break
			}
			if ch == exitGuardGroupName {
				shouldClose = true
				isDirect = false
			} else if severFast && (ch == fastTrackGroupName || strings.HasPrefix(ch, "Hop · ")) {
				shouldClose = true
				isDirect = false
			} else if ch != "DIRECT" && ch != "REJECT" && ch != "REJECT-DROP" {
				isDirect = false
			}
		}
		if preserve {
			continue
		}
		if !shouldClose && isDirect && severFast {
			host := strings.ToLower(strings.TrimSpace(c.Metadata.Host))
			proc := strings.TrimSpace(c.Metadata.Process)
			procPath := strings.TrimSpace(c.Metadata.ProcessPath)
			if host != "" && isDomainProtectedBySmartSplit(host, extraGuardHosts, off...) {
				shouldClose = true
			} else if (proc != "" || procPath != "") && !isLocalOrPrivateDest(host, "") {
				if isClaudeProcess(proc, procPath) {
					shouldClose = true
				} else {
					entry := osProcEntry{Comm: procPath, BaseName: strings.ToLower(proc)}
					for _, r := range extraGuardRules {
						if matchOSProcToAppRule(entry, r) {
							shouldClose = true
							break
						}
					}
				}
			}
		}
		if shouldClose {
			toClose = append(toClose, c.ID)
		}
	}
	if len(toClose) == 0 {
		return 0
	}
	sem := make(chan struct{}, 8)
	var wg sync.WaitGroup
	for _, id := range toClose {
		wg.Add(1)
		sem <- struct{}{}
		go func(connID string) {
			defer wg.Done()
			defer func() { <-sem }()
			_, _, _ = clashRequest(ctx, ctrlBase, secret, http.MethodDelete, "/connections/"+url.PathEscape(connID), nil, 2*time.Second)
		}(id)
	}
	wg.Wait()
	return len(toClose)
}

// SeverGuardConnections lets the user manually flush existing overseas connections (both guard and fast tracks)
// so they immediately re-dial on the current exit/split policy.
func (m *CoreManager) SeverGuardConnections(ctx context.Context) int {
	m.mu.Lock()
	running := m.running
	secret := m.secret
	m.mu.Unlock()
	if !running {
		return 0
	}
	closed := m.severNonLocalConnections(ctx, secret, true, nil, nil)
	target := m.desiredActiveExitGroup()
	detail := fmt.Sprintf("手动断开 %d 条旧外网连接，后续新连接立即命中 %s", closed, target)
	m.recordSecurityEvent("conn", "info", "外网旧连接已切流", detail)
	log.Printf("security: [切流] %s", detail)
	return closed
}

func (m *CoreManager) refreshActiveExitNode(ctx context.Context) {
	m.mu.Lock()
	running := m.running
	fastAvail := m.fastAvailable
	m.mu.Unlock()
	if !running {
		return
	}
	group := m.desiredActiveExitGroup()
	if nowNode, ok := m.queryProxyGroupNow(ctx, group); ok && nowNode != "" {
		m.mu.Lock()
		m.activeExitNode = nowNode
		m.mu.Unlock()
	}
	if fastAvail {
		if fastNow, ok := m.queryProxyGroupNow(ctx, fastTrackGroupName); ok && fastNow != "" {
			m.mu.Lock()
			m.fastActiveNode = fastNow
			m.mu.Unlock()
		}
	}
}

func (m *CoreManager) detectSSFPAvailability(yamlText string) {
	avail := strings.Contains(yamlText, ssfpTargetGroupForOS())
	fastAvail := len(extractHopProxyNames(yamlText)) > 0 || strings.Contains(yamlText, "name: "+fastTrackGroupName+",")
	ipv6Rej := strings.Contains(yamlText, "IP-CIDR6,::/0,REJECT,no-resolve")
	meshGuard := strings.Contains(yamlText, ","+meshSocksProxyName+",no-resolve")
	m.mu.Lock()
	avail = avail && !m.cfg.IsCustomProfileActive()
	m.ssfpAvailable = avail
	m.fastAvailable = fastAvail
	m.ipv6Rejected = ipv6Rej
	m.meshBypassGuard = meshGuard
	firstLoad := !m.rulesLoggedOnce
	if firstLoad {
		m.rulesLoggedOnce = true
	}
	ssfpOn := m.ssfpEnabled && avail
	m.mu.Unlock()
	if firstLoad {
		modeDesc := "标准加速模式（原生加密 :443）"
		if ssfpOn {
			switch runtime.GOOS {
			case "windows":
				modeDesc = "抗指纹模式（Windows 画像 :8388）"
			case "darwin":
				modeDesc = "抗指纹模式（苹果画像 :8388）"
			default:
				modeDesc = "抗指纹模式（抗指纹通道 :8388）"
			}
		}
		ipv6Txt := "IPv6 阻断已生效"
		if !ipv6Rej {
			ipv6Txt = "IPv6 阻断未启用"
		}
		meshTxt := "异地组网直通已生效"
		if !meshGuard {
			meshTxt = "异地组网未开启"
		}
		detail := fmt.Sprintf("当前模式：%s · 固定出口熔断与独立探测已就绪 · %s · %s", modeDesc, ipv6Txt, meshTxt)
		m.recordSecurityEvent("rule", "ok", "本地安全与防泄漏规则已加载", detail)
		log.Printf("security: [规则加载] %s", detail)
	}
}

func (m *CoreManager) desiredActiveExitGroup() string {
	m.mu.Lock()
	en := m.ssfpEnabled && m.ssfpAvailable
	m.mu.Unlock()
	if en {
		return ssfpTargetGroupForOS()
	}
	return "SmartRealm"
}

// reapplyExitGroups synchronizes both SR-EXIT-PROBE and SR-EXIT-GUARD in Mihomo
// after hot-reloads, startup, adoption, or SSFP toggles, preserving any active REJECT lock.
func (m *CoreManager) reapplyExitGroups(ctx context.Context) error {
	m.mu.Lock()
	running := m.running
	blocked := m.exitGuardBlocked
	secret := m.secret
	m.mu.Unlock()
	if !running {
		return nil
	}
	active := m.desiredActiveExitGroup()
	ctrlBase := m.controllerBaseURL()
	_, _, probeErr := clashRequest(ctx, ctrlBase, secret, http.MethodPut, "/proxies/"+exitProbeGroupName, map[string]any{
		"name": active,
	}, 4*time.Second)
	if probeErr != nil {
		log.Printf("core: probe group %s -> %s warning: %v", exitProbeGroupName, active, probeErr)
	}
	guardTarget := active
	if blocked {
		guardTarget = "REJECT"
	}
	_, _, guardErr := clashRequest(ctx, ctrlBase, secret, http.MethodPut, "/proxies/"+exitGuardGroupName, map[string]any{
		"name": guardTarget,
	}, 4*time.Second)
	if guardErr == nil {
		log.Printf("core: exit groups synced (%s=%s, %s=%s)", exitProbeGroupName, active, exitGuardGroupName, guardTarget)
	}
	m.refreshActiveExitNode(ctx)
	if guardErr != nil {
		return guardErr
	}
	return probeErr
}

// errSSFPNotInSubscription：订阅已经是最新的，里面仍然没有本机系统对应的抗指纹通道。
var errSSFPNotInSubscription = errors.New("你的订阅里没有适合这台电脑的抗指纹通道，请联系管理员开通")

// SetSSFPMode toggles per-device SSFP anti-fingerprint + RTT-shaping exit group on this client only.
func (m *CoreManager) SetSSFPMode(ctx context.Context, enable bool) error {
	if allowed, why := m.SmartRealmServicesAllowed(); !allowed {
		return errors.New(why)
	}
	hasChannel := func() bool {
		if raw, err := os.ReadFile(m.configYAMLPath()); err == nil {
			m.detectSSFPAvailability(string(raw))
		}
		m.mu.Lock()
		defer m.mu.Unlock()
		return m.ssfpAvailable
	}
	// 本机没有这个通道，多半只是订阅旧了：先同步一次再看，不让用户自己去找「同步订阅」。
	if !hasChannel() && enable {
		if err := m.ReloadSubscription(ctx, ""); err != nil {
			return fmt.Errorf("本机订阅里还没有抗指纹通道，同步最新订阅也没有成功：%w", err)
		}
		if !hasChannel() {
			return errSSFPNotInSubscription
		}
	}
	m.mu.Lock()
	m.ssfpEnabled = enable
	m.cfg.SSFPMode = enable
	running := m.running
	secret := m.secret
	cfgSnap := *m.cfg
	m.mu.Unlock()
	_ = saveConfig(m.cfgPath, &cfgSnap)
	invalidateCachedIPPure()
	if err := m.reapplyExitGroups(ctx); err != nil {
		return err
	}
	closed := 0
	if running {
		closed = m.severExitGuardConnections(ctx, secret)
	}
	if enable {
		prof := "抗指纹通道"
		switch runtime.GOOS {
		case "windows":
			prof = "Windows 画像"
		case "darwin":
			prof = "苹果画像"
		}
		detail := fmt.Sprintf("本机已切入落地机抗指纹通道（%s · 独立端口 :8388），并已断开 %d 条旧外网连接，新流量立即生效", prof, closed)
		m.recordSecurityEvent("ssfp", "ok", "已开启本机抗指纹伪装模式", detail)
		log.Printf("security: [SSFP开启] %s", detail)
	} else {
		detail := fmt.Sprintf("本机已切回标准加速通道（:443），并已断开 %d 条旧外网连接，不再经由抗指纹端口", closed)
		m.recordSecurityEvent("ssfp", "info", "已切回标准加速链路", detail)
		log.Printf("security: [SSFP关闭] %s", detail)
	}
	if running {
		go func() {
			pCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			m.TriggerExitGuardProbeManual(pCtx)
		}()
	}
	return nil
}
