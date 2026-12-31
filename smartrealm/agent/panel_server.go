//go:build darwin || windows

package main

import (
	"context"
	"crypto/rand"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

//go:embed ui_dist/panel.html
var panelUIHTML []byte

//go:embed ui_dist/popover.html
var popoverUIHTML []byte

//go:embed icons/tray_mac_on.png
var trayMacOnPNG []byte

//go:embed icons/tray_mac_off.png
var trayMacOffPNG []byte

//go:embed icons/tray_win_on.ico
var trayWinOnICO []byte

//go:embed icons/tray_win_off.ico
var trayWinOffICO []byte

//go:embed icons/app_icon.ico
var appIconICO []byte

//go:embed icons/app_icon.png
var appIconPNG []byte

type trayRouteItem struct {
	Name     string `json:"name"`
	Provider string `json:"provider"`
	DelayMs  int    `json:"delayMs"`
	Active   bool   `json:"active"`
	Testing  bool   `json:"testing,omitempty"`
}

type trayMeshPeer struct {
	Name          string           `json:"name"`
	IP            string           `json:"ip"`
	OS            string           `json:"os"`
	Online        bool             `json:"online"`
	Self          bool             `json:"self"`
	LinkType      string           `json:"linkType"`
	LatencyMs     int              `json:"latencyMs,omitempty"`
	OSUser        string           `json:"osUser,omitempty"`
	SSHReady      bool             `json:"sshReady,omitempty"`
	DropReady     bool             `json:"dropReady,omitempty"`
	SharedPorts   []meshSharedPort `json:"sharedPorts,omitempty"`
	DeviceID      string           `json:"deviceId,omitempty"`
	RemoteRunning bool             `json:"remoteRunning,omitempty"`
	RemoteURL     string           `json:"remoteUrl,omitempty"`
}

type trayMeshState struct {
	Mode        string                 `json:"mode,omitempty"` // "builtin" | "external"
	Installed   bool                   `json:"installed"`
	Running     bool                   `json:"running"`
	Connecting  bool                   `json:"connecting,omitempty"`
	AwaitingApproval bool              `json:"awaitingApproval,omitempty"`
	State       string                 `json:"state"`
	Account     string                 `json:"account,omitempty"`
	SelfName    string                 `json:"selfName"`
	SelfIP      string                 `json:"selfIP"`
	OnlineCount int                    `json:"onlineCount"`
	TotalCount  int                    `json:"totalCount"`
	Peers       []trayMeshPeer         `json:"peers"`
	SharedPorts []meshSharedPort       `json:"sharedPorts,omitempty"`
	Forwards    []meshPortForwardInfo  `json:"forwards,omitempty"`
	Transfers   []meshFileTransferInfo `json:"transfers,omitempty"`
	DropDir     string                 `json:"dropDir,omitempty"`
	LastError   string                 `json:"lastError,omitempty"`

	TerminalDisabled    bool `json:"terminalDisabled,omitempty"`
	TrustSelfHostedUser bool `json:"trustSelfHostedUser,omitempty"`
}

type trayTaskItem struct {
	ID         string    `json:"id"`
	Action     string    `json:"action"`
	Label      string    `json:"label"`
	Detail     string    `json:"detail"`
	Source     string    `json:"source"`
	Status     string    `json:"status"`
	StartedAt  int64     `json:"startedAt"`
	FinishedAt int64     `json:"finishedAt"`
	DurationMs int64     `json:"durationMs"`
	startedMon time.Time `json:"-"`
}

type trayUpgradeState struct {
	Active         bool   `json:"active"`
	TargetVersion  string `json:"targetVersion,omitempty"`
	Stage          string `json:"stage,omitempty"` // manifest | downloading | verifying | testing | ready | restarting | error
	Message        string `json:"message,omitempty"`
	BytesDone      int64  `json:"bytesDone,omitempty"`
	BytesTotal     int64  `json:"bytesTotal,omitempty"`
	SpeedBytesPerS int64  `json:"speedBytesPerS,omitempty"`
	Percent        int    `json:"percent,omitempty"`
	Error          string `json:"error,omitempty"`
	CanCancel      bool   `json:"canCancel,omitempty"`
	ReadyToInstall bool   `json:"readyToInstall,omitempty"`
	SourceOrigin   string `json:"sourceOrigin,omitempty"`
}

type trayState struct {
	RemoteSecurity         *remoteSecurityView          `json:"remoteSecurity,omitempty"`
	ConsolePrompt *consolePrompt `json:"consolePrompt,omitempty"`
	DefaultLoginAvailable bool `json:"defaultLoginAvailable"`
	WebConsoleAvailable   bool `json:"webConsoleAvailable"`
	NeedsEnroll     bool               `json:"needsEnroll,omitempty"`
	Theme           string             `json:"theme,omitempty"`
	Atmosphere      *atmospherePrefs   `json:"atmosphere,omitempty"`
	MeshMode        string             `json:"meshMode,omitempty"` // off | builtin
	AutoUpgrade       bool               `json:"autoUpgrade"`
	AutoStart         bool               `json:"autoStart"`
	DesktopNotify     bool               `json:"desktopNotify"`
	Notices           []trayNoticeItem   `json:"notices,omitempty"`
	UnreadNoticeCount int                `json:"unreadNoticeCount,omitempty"`
	Online            bool               `json:"online"`
	Version         string             `json:"version"`
	LatestVersion   string             `json:"latestVersion,omitempty"`
	UpdateSourceConfigured bool        `json:"updateSourceConfigured"`
	LocalAutoCheck  bool               `json:"localAutoCheck"`
	UpdateAvailable bool               `json:"updateAvailable,omitempty"`
	UpdateCheckedAt int64              `json:"updateCheckedAt,omitempty"` // 最近一次成功向服务器核对客户端版本的时间
	Upgrade         trayUpgradeState   `json:"upgrade"`
	Node            string             `json:"node"`
	Fixed       string             `json:"fixed"`
	FixedSource string             `json:"fixedSource,omitempty"` // "" | "manual" | "smart"
	DelayMs     int                `json:"delayMs"`
	LossPct     int                `json:"lossPct"`
	JitterMs    int                `json:"jitterMs"`
	DownMbps    float64            `json:"downMbps"`
	ExitIP      string             `json:"exitIP"`
	ServerURL   string             `json:"serverURL"`
	UpSpeed     int64              `json:"upSpeed"`
	DownSpeed   int64              `json:"downSpeed"`
	TrafficUp   int64              `json:"trafficUp"`
	TrafficDown int64              `json:"trafficDown"`
	Routes       []trayRouteItem    `json:"routes"`
	FastNode     string             `json:"fastNode,omitempty"`
	FastFixed    string             `json:"fastFixed,omitempty"`
	FastRoutes   []trayRouteItem    `json:"fastRoutes,omitempty"`
	SpeedTests   map[string]traySpeedProgress `json:"speedTests,omitempty"`
	Mesh         trayMeshState      `json:"mesh"`
	Tasks       []trayTaskItem     `json:"tasks"`
	Core           coreEngineStatus    `json:"core"`
	Remote         remoteAssistStatus  `json:"remote"`
	RemoteSessions []remoteDeskSession `json:"remoteSessions,omitempty"`
	Profiles       ProfilesSnapshot    `json:"profiles"`
}

type remoteDeskSession struct {
	ID        string `json:"id"`
	DeviceID  string `json:"deviceId"`
	IP        string `json:"ip"`
	Name      string `json:"name"`
	EmbedURL  string `json:"embedUrl"`
	StartedAt int64  `json:"startedAt"`
}

type trayCallbacks struct {
	RemoteGuard            *remoteGuard
	ConsoleLogin        *consoleLogin
	LocalWebOrigin      string
	DefaultLoginAvailable bool
	AutoOpenPanel       bool
	NeedsEnroll         func() bool
	OnEnroll            enrollFunc
	OnUseLocal          func() error // 首次打开时选择“本地使用”
	OnLoginEnroll       func(req loginEnrollRequest) (loginEnrollResult, error) // 账号密码登录并激活
	OnMeasure           func()
	OnAll               func()
	OnSelect            func(node string)
	OnAuto              func()
	OnAllFast           func()
	OnSelectFast        func(node string)
	OnAutoFast          func()
	OnRepairSysProxy     func() (ProxyConflictReport, error)
	OnCheckConflicts     func() ProxyConflictReport
	OnKillCompetingProcs func(pid int) (KillCompetingResult, error)
	OnQuit              func()
	OnRelaunch          func()
	OnStartCore         func()
	OnProbeExitGuard       func()
	OnSetSSFPMode          func(enable bool) error
	OnSeverGuardConns      func() int
	GetSecurityEvents      func() []securityEventItem
	OnClearSecurityEvents  func()
	GetRoutingSplit        func(ctx context.Context) (RoutingSplitConfig, []AppCandidate, bool, string)
	OnSetRoutingSplit      func(ctx context.Context, next RoutingSplitConfig) error
	OnAddLocalNodes        func(ctx context.Context, text string) (int, error)
	OnExportSettings       func(private bool) (string, error)
	OnImportSettings       func(ctx context.Context, raw []byte) (SettingsImportResult, error)
	OnDeleteLocalNode      func(ctx context.Context, name string) error
	OnSetLocalRules        func(ctx context.Context, rules []LocalRule, off []string) error
	GetSubscriptionRules   func() (subscriptionRuleList, error)
	OnSetRuleNote          func(profileID, ruleID, note string) error
	GetRoutingDomestic func() (enabled bool, guardDomains []string) // 国内直连开关，以及固定出口名单里的国内域名
	OnFetchIPPure          func(ctx context.Context, refresh bool) IPPureResult
	GetCheckupStore        func() CheckupStoreResponse
	OnRunCheckup           func(ctx context.Context) LocalCheckupReport
	GetTrafficMonitor      func(ctx context.Context) TrafficMonitorSnapshot
	OnControlMonitor       func(ctx context.Context, action string) TrafficMonitorSnapshot
	GetProfiles            func() ProfilesSnapshot
	OnImportProfile        func(ctx context.Context, name, subURL, rawYAML string, activate bool) (SubscriptionProfile, error)
	OnSwitchProfile        func(ctx context.Context, id string) error
	OnSetLocalExit         func(ctx context.Context, in LocalExitConfig) error
	OnSetSelfExit          func(ctx context.Context, ip string) error // 自建订阅的固定出口；ip 为空表示用当前出口
	OnRefreshProfile       func(ctx context.Context, id string) (SubscriptionProfile, error)
	OnDeleteProfile        func(ctx context.Context, id string) error
	OnSelectProfileGroup   func(group string)
	OnConfigSelfHostedRem  func(ctx context.Context, relayURL, relayKey, stun string, keepKey, testOnly bool) (latencyMs int, hosts int, err error)
	OnConfigSelfHostedMesh func(ctx context.Context, controlURL, authKey string, keepKey, testOnly, resetState bool) (latencyMs int, err error)
	OnStopCore          func()
	OnMigrateCore       func()
	OnCheckCoreUpdate   func() error
	OnCompareDataUpstream  func(context.Context) (geoComparison, error)
	OnApplyCoreUpdate   func()
	OnApplyDataUpdate   func() // 只更新分流数据，内核不重启
	OnSetAutoCoreUpdate func(enabled bool)
	OnSetDomesticDirect func(enabled bool) error
	OnScheduleCoreUpdate func(enabled bool) error
	OnToggleSysProxy    func()
	OnToggleTUN         func()
	OnToggleAllowLAN    func()
	GetConnections      func() ([]byte, error)
	SampleLanes            func(context.Context, *laneSampler) *laneSnapshot
	OnCloseAllConns     func() error
	OnRefreshSub        func()
	GetCoreStatus       func() coreEngineStatus
	OnStartMesh         func()
	OnStopMesh          func()
	GetBuiltinMeshState   func() (trayMeshState, bool)
	GetQuickMeshState     func() (bool, string)
	OnMeshPing            func(peerIP string) (any, error)
	OnMeshLocalPorts      func() ([]meshLocalPortCandidate, []meshSharedPort)
	OnMeshSetSharedPorts  func(ports []meshSharedPort) []meshSharedPort
	OnMeshStartForward    func(peerIP, peerName string, remotePort int, label, proto string, openBrowser bool) (meshPortForwardInfo, error)
	OnMeshStopForward     func(id string) bool
	OnMeshOpenTerminal    func(peerIP, peerName, peerOS string) (string, int, bool, error)
	OnMeshSendFile        func(ctx context.Context, peerIP, peerName, fileName, dest string, totalSize int64, body io.Reader) (meshFileTransferInfo, error)
	OnMeshSetDropDir      func(dir string) (string, error)
	OnMeshSettings        func(terminal, trustSelfHosted *bool) error
	OnMeshCancelTransfer  func(id string) bool
	OnMeshClearTransfers  func()
	OnMeshRevealPath      func(path string) error
	OnStartRemote         func()
	OnStopRemote          func()
	OnGrantRemote         func(pane string)
	OnCheckRemotePerm     func()
	OnRotateRemoteCode    func() error
	OnSetRemotePermPass   func(enabled bool, password string) error
	OnSetRemotePolicy     func(sameAccountNoCode *bool, rotatePolicy string) error
	OnKickRemoteSessions  func() error
	GetRemoteStatus       func() remoteAssistStatus
	GetRemoteIdentity     func() (deviceID, meshIP string)
	EnrichMeshPeers       func(peers []trayMeshPeer) []trayMeshPeer
	OnConnectRemote       func(deviceID, meshIP, rawURL, deviceName, code string, allowLegacyHost, quiet bool) (embedURL string, needCode bool, err error)
	OnCloseRemoteSession  func(deviceID string)
	OnSetTheme            func(theme string)
	GetTheme              func() string
	OnSetAtmosphere       func(atmospherePrefs) error
	GetAtmosphere         func() *atmospherePrefs
	OnSetMeshMode         func(mode string)
	GetMeshMode           func() string
	OnSetAutoUpgrade      func(enabled bool)
	GetAutoUpgrade        func() bool
	OnSetDesktopNotify    func(enabled bool)
	GetDesktopNotify      func() bool
	OnSetAutoStart        func(enabled bool) error
	GetAutoStart          func() bool
	GetLatestVersion       func() string
	GetUpdateCheckedAt     func() int64
	GetUpgradeState        func() trayUpgradeState
	GetReleaseNotes        func() ([]releaseNoteEntry, string)
	GetUpdateSettings      func() (configured bool, localAutoCheck bool)
	OnSetLocalAutoCheck    func(enabled bool) error
	OnCheckUpdate          func() (latest string, hasUpdate bool, err error)
	OnApplyUpdate          func() error
	OnConfirmInstallUpdate func() error
	OnCancelUpdate         func() error
	OnUnbindAccount        func() error
}

var (
	trayMu           sync.Mutex
	trayActive       bool
	trayLastState      trayState
	trayNodeDelays     = map[string]int{}
	trayFastNodeDelays = map[string]int{}
	traySpeedRuns      = map[string]*traySpeedRun{}
	traySpeedGen       uint64
	trayTasks          []trayTaskItem
	trayUpSpeed      int64
	trayDownSpeed    int64
	trayPanelURL     string
	trayPanelToken   string
	trayServerURL    string
	trayIconOnline   = -1
	trayStatusMode   = -1
	trayCB           trayCallbacks
	onTrayIconChange func(online bool)
	onTrayStatusMode func(mode int)
	onTrayMenuUpdate func(st trayState)

	meshCacheMu     sync.Mutex
	meshCacheAt     time.Time
	meshCacheData   trayMeshState
	meshFailStreak  int
	meshRefreshing  bool

	remoteDeskMu       sync.Mutex
	remoteDeskList     []remoteDeskSession
	remoteDeskActiveID string
	remoteDeskSeq      int64
)

func getRemoteDeskSnapshot() (int64, string, []remoteDeskSession) {
	remoteDeskMu.Lock()
	defer remoteDeskMu.Unlock()
	cp := make([]remoteDeskSession, len(remoteDeskList))
	copy(cp, remoteDeskList)
	return remoteDeskSeq, remoteDeskActiveID, cp
}

// Local paths stay on the panel origin. The viewer frame never gets panel credentials.
func localTransferHandler(checkTok func(*http.Request) bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		sid := r.Header.Get("X-SR-Transfer-Session")
		if sid == "" || !checkTok(r) || !isSameOriginMutatingRequest(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		_, _, sessions := getRemoteDeskSnapshot()
		for _, session := range sessions {
			if session.ID != sid || session.EmbedURL == "" {
				continue
			}
			switch r.URL.Path {
			case "/api/local-files/list":
				serveTransferList(w, r)
			case "/api/local-files/download":
				serveTransferDownload(w, r)
			case "/api/local-files/upload":
				serveTransferUpload(w, r)
			default:
				http.NotFound(w, r)
			}
			return
		}
		writeRemoteJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "远程会话已结束"})
	}
}

func upsertRemoteDeskSession(deviceID, ip, name, embedURL string) remoteDeskSession {
	remoteDeskMu.Lock()
	defer remoteDeskMu.Unlock()
	label := strings.TrimSpace(name)
	if label == "" {
		label = strings.TrimSpace(ip)
	}
	if label == "" {
		label = strings.TrimSpace(deviceID)
	}
	if label == "" {
		label = "远程设备"
	}
	for i := range remoteDeskList {
		s := &remoteDeskList[i]
		// Device names are not unique. Never let a recycled IP override a known identity.
		match := ip != "" && s.IP == ip
		if deviceID != "" && s.DeviceID != "" {
			match = compactRemoteID(s.DeviceID) == compactRemoteID(deviceID)
		}
		if match {
			if s.DeviceID == "" {
				s.DeviceID = deviceID
			}
			if ip != "" {
				s.IP = ip
			}
			if embedURL != "" {
				s.EmbedURL = embedURL
			}
			if label != "" {
				s.Name = label
			}
			remoteDeskActiveID = s.ID
			remoteDeskSeq++
			return *s
		}
	}
	var rb [4]byte
	_, _ = rand.Read(rb[:])
	s := remoteDeskSession{
		ID:        "rs-" + hex.EncodeToString(rb[:]),
		DeviceID:  strings.TrimSpace(deviceID),
		IP:        strings.TrimSpace(ip),
		Name:      label,
		EmbedURL:  embedURL,
		StartedAt: time.Now().UnixMilli(),
	}
	remoteDeskList = append(remoteDeskList, s)
	remoteDeskActiveID = s.ID
	remoteDeskSeq++
	return s
}

func removeRemoteDeskSession(sessionID string) (int, []remoteDeskSession) {
	remoteDeskMu.Lock()
	defer remoteDeskMu.Unlock()
	if sessionID == "all" || sessionID == "" {
		removed := append([]remoteDeskSession(nil), remoteDeskList...)
		remoteDeskList = nil
		remoteDeskActiveID = ""
		remoteDeskSeq++
		return 0, removed
	}
	var removed []remoteDeskSession
	out := remoteDeskList[:0]
	for _, s := range remoteDeskList {
		if s.ID != sessionID {
			out = append(out, s)
		} else {
			removed = append(removed, s)
		}
	}
	remoteDeskList = out
	if remoteDeskActiveID == sessionID {
		if len(remoteDeskList) > 0 {
			remoteDeskActiveID = remoteDeskList[len(remoteDeskList)-1].ID
		} else {
			remoteDeskActiveID = ""
		}
	}
	remoteDeskSeq++
	return len(remoteDeskList), removed
}

// localPanelOrigin returns the exact loopback origin (e.g. "http://127.0.0.1:54321")
// of the running desktop panel server for strict Content-Security-Policy frame-ancestors enforcement.
func localPanelOrigin() string {
	trayMu.Lock()
	raw := trayPanelURL
	trayMu.Unlock()
	if raw == "" {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return ""
	}
	return u.Scheme + "://" + u.Host
}

func clearAllRemoteDeskSessionsAndNotify() {
	_, removed := removeRemoteDeskSession("all")
	trayMu.Lock()
	cb := trayCB.OnCloseRemoteSession
	trayMu.Unlock()
	if cb != nil {
		if len(removed) == 0 {
			go cb("")
		} else {
			for _, s := range removed {
				if did := strings.TrimSpace(s.DeviceID); did != "" {
					go cb(did)
				}
				if ip := strings.TrimSpace(s.IP); ip != "" {
					go cb(ip)
				}
			}
			go cb("")
		}
	}
}

func clearRemoteDeskSessions() {
	remoteDeskMu.Lock()
	remoteDeskList = nil
	remoteDeskActiveID = ""
	remoteDeskSeq++
	remoteDeskMu.Unlock()
}

func findTailscaleBinaries() []string {
	var candidates []string
	if runtime.GOOS == "darwin" {
		candidates = []string{
			"/Applications/Tailscale.app/Contents/MacOS/Tailscale",
			"/usr/local/bin/tailscale",
			"/opt/homebrew/bin/tailscale",
		}
	} else if runtime.GOOS == "windows" {
		candidates = []string{
			`C:\Program Files\Tailscale\tailscale.exe`,
			`C:\Program Files (x86)\Tailscale\tailscale.exe`,
		}
	}
	if p, err := exec.LookPath("tailscale"); err == nil && p != "" {
		candidates = append(candidates, p)
	}
	seen := map[string]struct{}{}
	out := make([]string, 0, len(candidates))
	for _, p := range candidates {
		clean := filepath.Clean(p)
		if _, ok := seen[clean]; ok {
			continue
		}
		if st, err := os.Stat(clean); err == nil && !st.IsDir() {
			seen[clean] = struct{}{}
			out = append(out, clean)
		}
	}
	return out
}

func firstIPv4(ips []string) string {
	for _, ip := range ips {
		if !strings.Contains(ip, ":") && strings.TrimSpace(ip) != "" {
			return strings.TrimSpace(ip)
		}
	}
	return ""
}

func probeTailscaleBinary(bin string) (trayMeshState, bool, bool) {
	res := trayMeshState{Installed: true, State: "Stopped", Peers: []trayMeshPeer{}}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, "status", "--json")
	cmd.Env = append(os.Environ(), "TAILSCALE_BE_CLI=1")
	out, err := cmd.Output()
	if err != nil || len(out) == 0 {
		if ctx.Err() == context.DeadlineExceeded {
			res.State = "查询超时"
			return res, false, true
		}
		return res, false, false
	}

	var parsed struct {
		BackendState string `json:"BackendState"`
		Self         struct {
			HostName     string   `json:"HostName"`
			OS           string   `json:"OS"`
			Online       bool     `json:"Online"`
			TailscaleIPs []string `json:"TailscaleIPs"`
		} `json:"Self"`
		Peer map[string]struct {
			HostName     string   `json:"HostName"`
			OS           string   `json:"OS"`
			Online       bool     `json:"Online"`
			CurAddr      string   `json:"CurAddr"`
			Relay        string   `json:"Relay"`
			TailscaleIPs []string `json:"TailscaleIPs"`
		} `json:"Peer"`
	}
	if err := json.Unmarshal(out, &parsed); err != nil {
		return res, false, false
	}
	res.State = parsed.BackendState
	if res.State == "" {
		res.State = "Stopped"
	}
	res.Running = parsed.BackendState == "Running"
	res.SelfName = strings.TrimSpace(parsed.Self.HostName)
	res.SelfIP = firstIPv4(parsed.Self.TailscaleIPs)

	if res.SelfIP != "" || res.SelfName != "" {
		selfOn := res.Running
		res.Peers = append(res.Peers, trayMeshPeer{
			Name:     res.SelfName,
			IP:       res.SelfIP,
			OS:       parsed.Self.OS,
			Online:   selfOn,
			Self:     true,
			LinkType: "本机",
		})
		res.TotalCount++
		if selfOn {
			res.OnlineCount++
		}
	}
	for _, p := range parsed.Peer {
		ip := firstIPv4(p.TailscaleIPs)
		link := "离线"
		if p.Online {
			if strings.TrimSpace(p.CurAddr) != "" {
				link = "P2P 直连"
			} else if strings.Contains(strings.ToLower(p.Relay), "cn") || strings.Contains(strings.ToLower(p.Relay), "tencent") {
				link = "国内中继"
			} else if p.Relay != "" {
				link = "中继 " + p.Relay
			} else {
				link = "在线"
			}
			res.OnlineCount++
		}
		res.TotalCount++
		res.Peers = append(res.Peers, trayMeshPeer{
			Name:     strings.TrimSpace(p.HostName),
			IP:       ip,
			OS:       p.OS,
			Online:   p.Online,
			Self:     false,
			LinkType: link,
		})
	}
	return res, true, false
}

func refreshLocalMeshState() trayMeshState {
	bins := findTailscaleBinaries()
	if len(bins) == 0 {
		res := trayMeshState{State: "NotInstalled", Peers: []trayMeshPeer{}}
		meshCacheMu.Lock()
		meshCacheData = res
		meshCacheAt = time.Now()
		meshFailStreak = 0
		meshCacheMu.Unlock()
		return res
	}

	var best trayMeshState
	hasParsed := false
	anyTimeout := false
	for _, bin := range bins {
		st, ok, timedOut := probeTailscaleBinary(bin)
		if timedOut {
			anyTimeout = true
		}
		if ok && st.Running {
			meshCacheMu.Lock()
			meshCacheData = st
			meshCacheAt = time.Now()
			meshFailStreak = 0
			meshCacheMu.Unlock()
			return st
		}
		if ok && !hasParsed {
			best = st
			hasParsed = true
		}
	}

	if !hasParsed {
		best = trayMeshState{Installed: true, State: "Stopped", Peers: []trayMeshPeer{}}
		if anyTimeout {
			best.State = "查询超时，重试中"
		}
	}

	meshCacheMu.Lock()
	defer meshCacheMu.Unlock()
	// Anti-flap debounce: if previously Running, require 2 consecutive misses before flipping offline.
	if meshCacheData.Running && !best.Running {
		meshFailStreak++
		if meshFailStreak < 2 {
			meshCacheAt = time.Now()
			return meshCacheData
		}
	} else {
		meshFailStreak = 0
	}
	meshCacheData = best
	meshCacheAt = time.Now()
	return best
}

func readLocalMeshState() trayMeshState {
	meshCacheMu.Lock()
	hasCache := !meshCacheAt.IsZero()
	fresh := hasCache && time.Since(meshCacheAt) < 10*time.Second
	cached := meshCacheData
	refreshing := meshRefreshing
	if !fresh && !refreshing && hasCache {
		meshRefreshing = true
		meshCacheMu.Unlock()
		go func() {
			defer func() {
				meshCacheMu.Lock()
				meshRefreshing = false
				meshCacheMu.Unlock()
			}()
			_ = refreshLocalMeshState()
		}()
		return cached
	}
	meshCacheMu.Unlock()
	if fresh {
		return cached
	}
	return refreshLocalMeshState()
}

func stripLeadingEmojiAndPunct(s string) string {
	s = strings.TrimSpace(s)
	for len(s) > 0 {
		var r rune
		for _, ch := range s {
			r = ch
			break
		}
		isFlagOrSym := (r >= 0x1F1E6 && r <= 0x1F1FF) || // Regional Indicator flags 🇺🇸🇯🇵🇭🇰
			(r >= 0x1F300 && r <= 0x1FAFF) || // Misc emoji
			(r >= 0x2600 && r <= 0x27BF) ||
			r == 0xFE0F || r == 0x200D || // VS16 / ZWJ
			r == ' ' || r == '\t' || r == '[' || r == '【' || r == '|' || r == '-' || r == '_'
		if !isFlagOrSym {
			break
		}
		s = s[len(string(r)):]
	}
	return strings.TrimSpace(s)
}

func inferRouteProvider(name string) string {
	s := strings.TrimSpace(name)
	if s == "" {
		return "其他"
	}
	low := strings.ToLower(s)
	switch {
	case strings.Contains(low, "wgetcloud"):
		return "WgetCloud"
	case strings.Contains(low, "jms-") || strings.HasPrefix(low, "jms") || strings.Contains(low, " jms"):
		return "JMS"
	case strings.Contains(s, "付总") || strings.HasPrefix(low, "fu-dmit"):
		return "付总"
	}
	clean := stripLeadingEmojiAndPunct(s)
	if i := strings.IndexAny(clean, "-_ ·|/"); i > 0 {
		prefix := strings.TrimSpace(clean[:i])
		if len(prefix) >= 2 && len(prefix) <= 18 {
			return prefix
		}
	}
	return "其他"
}

func updateTraySpeed(up, down int64) {
	trayMu.Lock()
	trayUpSpeed = up
	trayDownSpeed = down
	trayMu.Unlock()
}

func updateTrayNodeDelays(vals map[string]int) {
	if len(vals) == 0 {
		return
	}
	trayMu.Lock()
	for k, v := range vals {
		if v > 0 {
			trayNodeDelays[k] = v
		}
	}
	trayMu.Unlock()
}

func updateTrayFastNodeDelays(vals map[string]int) {
	trayMu.Lock()
	for k, v := range vals {
		if v > 0 {
			trayFastNodeDelays[k] = v
		}
	}
	for i := range trayLastState.FastRoutes {
		if d, ok := trayFastNodeDelays[trayLastState.FastRoutes[i].Name]; ok && isKnownDelay(d) {
			trayLastState.FastRoutes[i].DelayMs = d
		}
	}
	trayMu.Unlock()
}

// traySpeedProgress is the per-track progress exposed to the panel during a full speedtest.
type traySpeedProgress struct {
	Done  int `json:"done"`
	Total int `json:"total"`
}

type traySpeedRun struct {
	gen     uint64
	pending map[string]bool
	done    int
	total   int
}

// beginTraySpeedtest registers a speedtest on one track. It refuses to start a second run on the
// same track; guard and fast tracks are tracked independently so both can run at once.
func beginTraySpeedtest(track string, nodes []string) (uint64, bool) {
	trayMu.Lock()
	defer trayMu.Unlock()
	if _, running := traySpeedRuns[track]; running {
		return 0, false
	}
	traySpeedGen++
	run := &traySpeedRun{gen: traySpeedGen, pending: make(map[string]bool, len(nodes))}
	for _, n := range nodes {
		if n != "" {
			run.pending[n] = true
		}
	}
	run.total = len(run.pending)
	traySpeedRuns[track] = run
	return run.gen, true
}

// markTrayNodeTested records one node result. A non-positive delay is stored as delayTimeout.
func markTrayNodeTested(track string, gen uint64, node string, delayMs int) {
	trayMu.Lock()
	defer trayMu.Unlock()
	run, ok := traySpeedRuns[track]
	if !ok || run.gen != gen {
		return
	}
	if run.pending[node] {
		delete(run.pending, node)
		run.done++
	}
	val := delayMs
	if val <= 0 {
		val = delayTimeout
	}
	cache, routes := trayNodeDelays, trayLastState.Routes
	if track == speedTrackFast {
		cache, routes = trayFastNodeDelays, trayLastState.FastRoutes
	}
	cache[node] = val
	for i := range routes {
		if routes[i].Name == node {
			routes[i].DelayMs = val
		}
	}
}

// endTraySpeedtest clears a run only if it is still the one identified by gen.
func endTraySpeedtest(track string, gen uint64) {
	trayMu.Lock()
	if run, ok := traySpeedRuns[track]; ok && run.gen == gen {
		delete(traySpeedRuns, track)
	}
	trayMu.Unlock()
}

// applySpeedtestOverlay copies routes and marks cached delays and pending nodes. Caller holds trayMu.
func applySpeedtestOverlay(routes []trayRouteItem, cache map[string]int, track string) []trayRouteItem {
	if len(routes) == 0 {
		return routes
	}
	cp := make([]trayRouteItem, len(routes))
	copy(cp, routes)
	run := traySpeedRuns[track]
	for i := range cp {
		if d, ok := cache[cp[i].Name]; ok && isKnownDelay(d) {
			cp[i].DelayMs = d
		}
		cp[i].Testing = run != nil && run.pending[cp[i].Name]
	}
	return cp
}

func updateTrayFastState(fastNode, fastFixed string, routes []trayRouteItem) {
	trayMu.Lock()
	for i := range routes {
		if routes[i].DelayMs > 0 {
			trayFastNodeDelays[routes[i].Name] = routes[i].DelayMs
		} else if d, ok := trayFastNodeDelays[routes[i].Name]; ok && isKnownDelay(d) {
			routes[i].DelayMs = d
		}
		if routes[i].Provider == "" {
			routes[i].Provider = inferRouteProvider(routes[i].Name)
		}
	}
	trayLastState.FastNode = fastNode
	trayLastState.FastFixed = fastFixed
	trayLastState.FastRoutes = routes
	trayMu.Unlock()
}

func computeTrayStatusMode(st trayState) int {
	// 3 = Red (currently being remotely controlled)
	// 2 = Emerald Green (proxy/acceleration online)
	// 1 = Lake Blue (proxy standby, built-in mesh online)
	// 0 = Muted Gray (standby)
	if st.Remote.Running && st.Remote.ActiveSessions > 0 {
		return 3
	}
	if st.Online {
		return 2
	}
	if st.Mesh.Running {
		return 1
	}
	return 0
}

func enrichTrayStateLive(st trayState, cb trayCallbacks) trayState {
	if cb.GetMeshMode != nil {
		st.MeshMode = cb.GetMeshMode()
	}
	if st.MeshMode == "off" {
		st.Mesh = trayMeshState{Mode: "off", Running: false, State: "已关闭"}
	} else if st.MeshMode == "external" {
		meshCacheMu.Lock()
		cached := meshCacheData
		meshCacheMu.Unlock()
		cached.Mode = "external"
		st.Mesh = cached
	} else if cb.GetQuickMeshState != nil {
		running, selfIP := cb.GetQuickMeshState()
		st.Mesh = trayMeshState{Mode: "builtin", Installed: true, Running: running, SelfIP: selfIP}
	} else if cb.GetBuiltinMeshState != nil {
		if bms, ok := cb.GetBuiltinMeshState(); ok {
			st.Mesh = bms
		} else {
			st.Mesh = trayMeshState{Mode: "builtin", Installed: true, Running: false, State: "未连接", LastError: bms.LastError}
		}
	}
	if cb.GetRemoteStatus != nil {
		st.Remote = cb.GetRemoteStatus()
	}
	return st
}

func pushTrayIndicators(st trayState) {
	trayMu.Lock()
	active := trayActive
	cb := trayCB
	iconCb := onTrayIconChange
	modeCb := onTrayStatusMode
	menuCb := onTrayMenuUpdate
	trayMu.Unlock()
	if !active {
		return
	}
	enriched := enrichTrayStateLive(st, cb)
	mode := computeTrayStatusMode(enriched)
	if modeCb != nil {
		modeCb(mode)
	}
	if iconCb != nil {
		iconCb(enriched.Online)
	}
	if menuCb != nil {
		menuCb(enriched)
	}
}

func refreshTrayIndicators() {
	trayMu.Lock()
	active := trayActive
	st := trayLastState
	trayMu.Unlock()
	if !active {
		return
	}
	pushTrayIndicators(st)
}

func updateTrayState(st trayState) {
	trayMu.Lock()
	st.Version = agentVersion
	if st.ServerURL == "" {
		st.ServerURL = trayServerURL
	}
	if st.Online {
		if st.Node != "" && st.DelayMs > 0 {
			trayNodeDelays[st.Node] = st.DelayMs
		}
		for i := range st.Routes {
			if st.Routes[i].DelayMs <= 0 {
				if d, ok := trayNodeDelays[st.Routes[i].Name]; ok && isKnownDelay(d) {
					st.Routes[i].DelayMs = d
				}
			}
			if st.Routes[i].Provider == "" {
				st.Routes[i].Provider = inferRouteProvider(st.Routes[i].Name)
			}
		}
		if len(st.FastRoutes) == 0 && len(trayLastState.FastRoutes) > 0 {
			st.FastNode = trayLastState.FastNode
			st.FastFixed = trayLastState.FastFixed
			st.FastRoutes = trayLastState.FastRoutes
		}
		for i := range st.FastRoutes {
			if st.FastRoutes[i].DelayMs > 0 {
				trayFastNodeDelays[st.FastRoutes[i].Name] = st.FastRoutes[i].DelayMs
			} else if d, ok := trayFastNodeDelays[st.FastRoutes[i].Name]; ok && isKnownDelay(d) {
				st.FastRoutes[i].DelayMs = d
			}
			if st.FastRoutes[i].Provider == "" {
				st.FastRoutes[i].Provider = inferRouteProvider(st.FastRoutes[i].Name)
			}
		}
	} else {
		trayUpSpeed = 0
		trayDownSpeed = 0
		st.FastNode = ""
		st.FastFixed = ""
		st.FastRoutes = nil
	}
	st.UpSpeed = trayUpSpeed
	st.DownSpeed = trayDownSpeed
	trayLastState = st
	active := trayActive
	trayMu.Unlock()

	if active {
		pushTrayIndicators(st)
	}
}

// coreCheckWait 是界面愿意等内核检查的时间。只比对版本通常一两秒；发现新版还要下载几十 MB，
// 那种情况先返回"仍在进行"，下载在后台继续，界面靠内核状态里的 busy 显示进度。
const coreCheckWait = 20 * time.Second

// writeCoreCheckResult 等内核检查有结果后写回响应。检查在自己的 goroutine 里跑，
// 这里超时或界面断开都不会打断它。
func writeCoreCheckResult(w http.ResponseWriter, ctx context.Context, done <-chan error, wait time.Duration) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case err := <-done:
		// 后台已经在检查或下载，不是失败，和等待超时一样按"仍在进行"处理。
		if errors.Is(err, errCoreUpdateBusy) {
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "pending": true})
			return
		}
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	case <-timer.C:
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "pending": true})
	case <-ctx.Done():
	}
}

func taskActionLabel(action string) string {
	switch strings.TrimSpace(action) {
	case "refreshSub":
		return "刷新订阅配置"
	case "startCore":
		return "启动内置代理"
	case "stopCore":
		return "停止内置代理"
	case "migrateCore":
		return "一键迁移至内置内核"
	case "checkCoreUpdate":
		return "检查内核更新"
	case "applyCoreUpdate":
		return "更新内置内核"
	case "applyDataUpdate":
		return "更新分流数据"
	case "startMesh":
		return "连接内置异地组网"
	case "stopMesh":
		return "断开内置异地组网"
	case "startRemote":
		return "开启远程协助"
	case "stopRemote":
		return "关闭远程协助"
	case "connectRemote":
		return "发起远程控制"
	case "toggleSysProxy":
		return "切换系统代理"
	case "toggleTun":
		return "切换 TUN 全局"
	case "toggleAllowLan":
		return "切换局域网共享"
	case "select":
		return "切换家宽线路"
	case "smartSelect":
		return "云端智能择优"
	case "auto":
		return "家宽恢复自动择优"
	case "selectFast":
		return "切换极速单跳节点"
	case "autoFast":
		return "极速单跳自动择优"
	case "allFast":
		return "极速单跳全量测速"
	case "measure":
		return "探测当前线路"
	case "all":
		return "全量测速"
	case "fullPath":
		return "全链路探测"
	case "upgrade":
		return "在线热升级"
	case "connections":
		return "采集实时连接"
	default:
		if action == "" {
			return "执行指令"
		}
		return action
	}
}

func resolveTasksFilePath() string {
	return filepath.Join(agentDataDir(), "tasks.json")
}

func loadTrayTasks() {
	p := resolveTasksFilePath()
	if p == "" {
		return
	}
	raw, err := os.ReadFile(p)
	if err != nil || len(raw) == 0 {
		return
	}
	var loaded []trayTaskItem
	if err := json.Unmarshal(raw, &loaded); err != nil {
		return
	}
	now := time.Now().Unix()
	changed := false
	for i := range loaded {
		if strings.ContainsRune(loaded[i].Detail, '\uFFFD') {
			loaded[i].Detail = strings.ReplaceAll(loaded[i].Detail, "\uFFFD", "")
			changed = true
		}
		if loaded[i].Status == "running" {
			loaded[i].Status = "done"
			if loaded[i].FinishedAt == 0 {
				loaded[i].FinishedAt = now
			}
			changed = true
		}
	}
	if len(loaded) > 30 {
		loaded = loaded[:30]
	}
	trayMu.Lock()
	trayTasks = loaded
	trayMu.Unlock()
	if changed {
		saveTrayTasksLockedCopy(loaded)
	}
}

func saveTrayTasksLockedCopy(items []trayTaskItem) {
	p := resolveTasksFilePath()
	if p == "" {
		return
	}
	_ = os.MkdirAll(filepath.Dir(p), 0o700)
	raw, err := json.Marshal(items)
	if err != nil {
		return
	}
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err == nil {
		_ = os.Rename(tmp, p)
	}
}

func trayTaskStart(id, source, action, detail string) {
	now := time.Now()
	if strings.TrimSpace(id) == "" {
		id = action + "-" + now.Format("150405.000")
	}
	if strings.TrimSpace(source) == "" {
		source = "管理端"
	}
	item := trayTaskItem{
		ID:         id,
		Action:     action,
		Label:      taskActionLabel(action),
		Detail:     strings.TrimSpace(detail),
		Source:     source,
		Status:     "running",
		StartedAt:  now.Unix(),
		startedMon: now,
	}
	trayMu.Lock()
	next := make([]trayTaskItem, 0, 30)
	next = append(next, item)
	for _, old := range trayTasks {
		if old.ID == id {
			continue
		}
		next = append(next, old)
		if len(next) >= 30 {
			break
		}
	}
	trayTasks = next
	cp := append([]trayTaskItem(nil), trayTasks...)
	trayMu.Unlock()
	go saveTrayTasksLockedCopy(cp)
}

func isSubstantiveRemoteAction(action string) bool {
	switch action {
	case "refreshSub", "select", "auto", "upgrade":
		return true
	default:
		return false
	}
}

func trayTaskFinish(id, detail string, err error) {
	now := time.Now()
	var notifyTitle, notifyBody string
	trayMu.Lock()
	for i := range trayTasks {
		if trayTasks[i].ID == id {
			trayTasks[i].FinishedAt = now.Unix()
			if !trayTasks[i].startedMon.IsZero() {
				trayTasks[i].DurationMs = now.Sub(trayTasks[i].startedMon).Milliseconds()
			}
			if err != nil {
				trayTasks[i].Status = "error"
				if d := strings.TrimSpace(err.Error()); d != "" {
					trayTasks[i].Detail = truncateRunes(d, 96, true)
				}
			} else {
				trayTasks[i].Status = "done"
				if d := strings.TrimSpace(detail); d != "" {
					trayTasks[i].Detail = d
				}
			}
			if trayTasks[i].Source == "管理端" && isSubstantiveRemoteAction(trayTasks[i].Action) {
				notifyTitle = "SmartRealm · 收到管理端指令"
				lbl := trayTasks[i].Label
				if trayTasks[i].Detail != "" {
					lbl += "（" + trayTasks[i].Detail + "）"
				}
				if err != nil {
					notifyBody = lbl + " 执行失败"
				} else {
					notifyBody = lbl + " 已完成"
				}
			}
			break
		}
	}
	cp := append([]trayTaskItem(nil), trayTasks...)
	trayMu.Unlock()
	go saveTrayTasksLockedCopy(cp)
	if notifyTitle != "" && notifyBody != "" {
		go notifyOS(notifyTitle, notifyBody)
	}
}

func summarizeTrayRoutesResult(fast bool) string {
	trayMu.Lock()
	defer trayMu.Unlock()
	var routes []trayRouteItem
	var cache map[string]int
	if fast {
		routes = trayLastState.FastRoutes
		cache = trayFastNodeDelays
	} else {
		routes = trayLastState.Routes
		cache = trayNodeDelays
	}
	total := len(routes)
	if total == 0 {
		return ""
	}
	okCnt := 0
	bestName := ""
	bestMs := 0
	for _, r := range routes {
		d := r.DelayMs
		if cd, ok := cache[r.Name]; ok && isKnownDelay(cd) {
			d = cd
		}
		if d > 0 {
			okCnt++
			if bestMs == 0 || d < bestMs {
				bestMs = d
				bestName = r.Name
			}
		}
	}
	if okCnt == 0 {
		return fmt.Sprintf("0/%d 节点可用（全部超时）", total)
	}
	if bestName != "" {
		return fmt.Sprintf("可用 %d/%d · 最优 %s (%dms)", okCnt, total, bestName, bestMs)
	}
	return fmt.Sprintf("可用 %d/%d 节点", okCnt, total)
}

func summarizeTrayCurrentResult(fast bool) string {
	trayMu.Lock()
	defer trayMu.Unlock()
	if fast {
		name := strings.TrimSpace(trayLastState.FastNode)
		if name == "" {
			return ""
		}
		ms := 0
		if cd, ok := trayFastNodeDelays[name]; ok && cd > 0 {
			ms = cd
		} else {
			for _, r := range trayLastState.FastRoutes {
				if r.Name == name && r.DelayMs > 0 {
					ms = r.DelayMs
					break
				}
			}
		}
		if ms > 0 {
			return fmt.Sprintf("当前 %s (%dms)", name, ms)
		}
		return fmt.Sprintf("当前 %s", name)
	}
	name := strings.TrimSpace(trayLastState.Node)
	if name == "" {
		return ""
	}
	ms := trayLastState.DelayMs
	if ms <= 0 {
		if cd, ok := trayNodeDelays[name]; ok && cd > 0 {
			ms = cd
		}
	}
	if ms > 0 {
		return fmt.Sprintf("当前 %s (%dms)", name, ms)
	}
	return fmt.Sprintf("当前 %s", name)
}

func summarizeTraySubResult(customName string, customNodes int) string {
	trayMu.Lock()
	n := len(trayLastState.Routes)
	trayMu.Unlock()
	if customName != "" {
		if customNodes > 0 {
			return fmt.Sprintf("「%s」已更新 · %d 条节点", customName, customNodes)
		}
		return fmt.Sprintf("「%s」已更新", customName)
	}
	if n > 0 {
		return fmt.Sprintf("共 %d 条节点已热重载生效", n)
	}
	return "最新订阅配置已生效"
}

func clearTrayTasks() {
	trayMu.Lock()
	kept := make([]trayTaskItem, 0, 2)
	for _, t := range trayTasks {
		if t.Status == "running" {
			kept = append(kept, t)
		}
	}
	trayTasks = kept
	cp := append([]trayTaskItem(nil), trayTasks...)
	trayMu.Unlock()
	go saveTrayTasksLockedCopy(cp)
}

func snapshotTrayState() trayState {
	trayMu.Lock()
	defer trayMu.Unlock()
	st := trayLastState
	st.Version = agentVersion
	st.UpSpeed = trayUpSpeed
	st.DownSpeed = trayDownSpeed
	loadTrafficTotals()
	st.TrafficUp, st.TrafficDown, _, _ = snapshotTrafficTotals()
	if st.ServerURL == "" {
		st.ServerURL = trayServerURL
	}
	st.Routes = applySpeedtestOverlay(st.Routes, trayNodeDelays, speedTrackGuard)
	st.FastRoutes = applySpeedtestOverlay(st.FastRoutes, trayFastNodeDelays, speedTrackFast)
	if len(traySpeedRuns) > 0 {
		st.SpeedTests = make(map[string]traySpeedProgress, len(traySpeedRuns))
		for track, run := range traySpeedRuns {
			st.SpeedTests[track] = traySpeedProgress{Done: run.done, Total: run.total}
		}
	}
	if len(trayTasks) > 0 {
		cp := make([]trayTaskItem, len(trayTasks))
		copy(cp, trayTasks)
		st.Tasks = cp
	}
	_, _, st.RemoteSessions = getRemoteDeskSnapshot()
	return st
}

func (cb trayCallbacks) updateSettings() (configured, localAutoCheck bool) {
	if cb.GetUpdateSettings != nil {
		return cb.GetUpdateSettings()
	}
	return cb.OnCheckUpdate != nil || cb.OnCheckCoreUpdate != nil, false
}

func (cb trayCallbacks) webConsoleOrigin(serverURL string) string {
	base := strings.TrimSpace(serverURL)
	if base == "" {
		base = strings.TrimSpace(cb.LocalWebOrigin)
	}
	base = strings.TrimRight(base, "/")
	if !validWebURL(base) {
		return ""
	}
	return base
}

func (cb trayCallbacks) openWebConsole(serverURL, path string) error {
	base := cb.webConsoleOrigin(serverURL)
	if base == "" {
		return errors.New("未配置 Web 控制台地址，请在「账号与设置」中登录")
	}
	path = strings.TrimSpace(path)
	if path == "" {
		path = "/"
	}
	if !strings.HasPrefix(path, "/") || strings.HasPrefix(path, "//") || strings.Contains(path, `\`) {
		return errors.New("无效的控制台路径")
	}
	if cb.ConsoleLogin != nil {
		return cb.ConsoleLogin.begin(path, openURLInBrowser)
	}
	return openURLInBrowser(base + path)
}

func validWebURL(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && (u.Scheme == "https" || u.Scheme == "http") && u.Hostname() != "" && u.User == nil
}

func openURLInBrowser(raw string) error {
	// macOS 的 open 同样接受本地路径，不能把 / 或其他文件交给它。
	raw = strings.TrimSpace(raw)
	if !validWebURL(raw) {
		return errors.New("网页地址无效，请检查服务器设置")
	}
	if err := openNativeScheme(raw); err != nil {
		return errors.New("无法启动默认浏览器，请检查系统设置")
	}
	return nil
}

type logEntryItem struct {
	Date   string   `json:"date"`
	Time   string   `json:"time"`
	Module string   `json:"module"`           // proxy | remote | mesh | upgrade | system
	Level  string   `json:"level"`            // ok | info | warn | err
	Tag    string   `json:"tag"`              // 代理 | 远程 | 组网 | 升级 | 系统 | 异常
	Title  string   `json:"title"`            // Human-friendly Chinese summary
	Detail string   `json:"detail,omitempty"` // Secondary explanation
	Raw    string   `json:"raw"`              // Original raw log line
	Steps  []string `json:"steps,omitempty"`  // Coalesced raw lines (e.g. hot-upgrade sequence)
	Noise  bool     `json:"noise,omitempty"`  // Benign framework/restart noise hidden in Events view
}

// logsSeenPath 记录用户看过的最新一条日志的时间，格式同 time.DateTime。
func logsSeenPath() string { return filepath.Join(agentDataDir(), "logs-seen") }

func resolveAgentLogPath() string {
	return filepath.Join(agentDataDir(), "agent.log")
}

// plainLogEvents：含义固定的几种英文日志，直接换成一句中文。match 用小写。
var plainLogEvents = []struct{ match, module, tag, level, title, detail string }{
	{"built-in smartrealm mihomo active at", "proxy", "代理", "ok", "内置代理已就绪", "流量监测与远程控制已恢复"},
	{"pausing telemetry & returning to standby", "proxy", "代理", "info", "代理已停止", "流量监测暂停，等待代理重新启动"},
	{"core: exit groups synced", "proxy", "代理", "ok", "出口线路已同步", ""},
	{"security: routing split updated", "security", "安全", "ok", "分流设置已更新", ""},
}

// splitMeshText 把「结论（详情）」或「结论：详情」拆成标题和详情。
func splitMeshText(s string) (title, detail string) {
	i := strings.IndexAny(s, "（：")
	if i < 0 {
		return s, ""
	}
	_, n := utf8.DecodeRuneInString(s[i:])
	return s[:i], strings.TrimSuffix(s[i+n:], "）")
}

func parseOneAgentLogLine(line string) logEntryItem {
	var dateStr, ts, body string
	// Standard Go log prefix: "2026/12/23 18:10:13 message..."
	if len(line) >= 20 && line[4] == '/' && line[7] == '/' && line[10] == ' ' && line[13] == ':' && line[16] == ':' {
		dateStr = strings.ReplaceAll(line[0:10], "/", "-")
		ts = line[11:19]
		body = strings.TrimSpace(line[20:])
	} else if len(line) >= 20 && line[4] == '-' && line[7] == '-' && line[10] == ' ' && line[13] == ':' && line[16] == ':' {
		// macOS Cocoa NSLog prefix: "2026-12-25 18:04:07.819 SmartRealm[...]"
		dateStr = line[0:10]
		ts = line[11:19]
		body = strings.TrimSpace(line[20:])
	} else {
		body = line
	}

	item := logEntryItem{
		Date:   dateStr,
		Time:   ts,
		Module: "system",
		Level:  "info",
		Tag:    "系统",
		Title:  body,
		Raw:    line,
	}
	lower := strings.ToLower(body)

	for _, p := range plainLogEvents {
		if strings.Contains(lower, p.match) {
			item.Module, item.Tag, item.Level, item.Title, item.Detail = p.module, p.tag, p.level, p.title, p.detail
			return item
		}
	}

	// 1. Benign restart / OS framework / tsnet handshake noise -> keep in Raw terminal, hide in Events timeline
	if strings.Contains(lower, "imkcfrunloopwakeupereliable") ||
		strings.Contains(lower, "imkcfrunloopwakeupreliable") ||
		strings.Contains(lower, "systray error: unable to set tooltip") ||
		(strings.Contains(lower, "incomplete latency pair") && strings.Contains(lower, "context canceled")) ||
		strings.Contains(lower, "hot-upgrade: spawned new windows process") ||
		strings.Contains(lower, "tsnet running state path") ||
		strings.Contains(lower, "tsnet starting with hostname") ||
		strings.Contains(lower, "authloop: state is running") ||
		strings.Contains(lower, "health(warnable=warming-up)") ||
		strings.Contains(lower, "checkcaptiveportalendpoint failed") ||
		strings.Contains(lower, "magicsock: disco: failed to send") ||
		strings.Contains(lower, "magicsock: disco: no route") ||
		strings.Contains(lower, "] auth=machine-") { // 组网网络表的续行，没有 tsnet 前缀
		item.Noise = true
		item.Module = "system"
		item.Level = "info"
		item.Tag = "调试"
		item.Title = "系统内部状态同步"
		item.Detail = body
		return item
	}

	// 2. Remote desktop & control commands
	if strings.HasPrefix(lower, "public-remote:") {
		item.Module = "remote"
		item.Tag = "远程"
		switch {
		case strings.Contains(lower, "host registered on public signaling"):
			item.Level = "ok"
			item.Title = "公网远程通道已就绪"
			item.Detail = "支持脱离异地组网，通过设备 ID 与验证码跨网 P2P / 443 加密连接"
		case strings.Contains(lower, "via webrtc p2p direct"):
			item.Level = "ok"
			item.Title = "已通过公网 P2P 直连建立远程桌面"
			item.Detail = "WebRTC ICE UDP 打洞直连 · DTLS 端到端加密"
		case strings.Contains(lower, "via 443 e2ee relay"):
			item.Level = "ok"
			item.Title = "已通过国内 443 加密中继建立远程桌面"
			item.Detail = "X25519 + ChaCha20-Poly1305 端到端加密兜底"
		case strings.Contains(lower, "host p2p webrtc datachannel opened"):
			item.Level = "ok"
			item.Title = "收到远程连接（公网 P2P 直连）"
			item.Detail = strings.TrimSpace(strings.TrimPrefix(body, "public-remote:"))
		case strings.Contains(lower, "host 443 e2ee relay established"):
			item.Level = "ok"
			item.Title = "收到远程连接（国内 443 加密中继）"
			item.Detail = strings.TrimSpace(strings.TrimPrefix(body, "public-remote:"))
		case strings.Contains(lower, "falling back to 443 e2ee relay"):
			item.Level = "info"
			item.Title = "公网直连未穿透，自动切换国内 443 加密中继"
			item.Detail = "对称 NAT 或防火墙限制，已启用端到端加密中继兜底"
		case strings.Contains(lower, "failed") || strings.Contains(lower, "disconnected"):
			item.Level = "warn"
			item.Title = "公网远程通道重连中"
			item.Detail = strings.TrimSpace(strings.TrimPrefix(body, "public-remote:"))
		default:
			item.Title = "公网远程通道状态更新"
			item.Detail = strings.TrimSpace(strings.TrimPrefix(body, "public-remote:"))
		}
		return item
	}
	if strings.HasPrefix(lower, "remote:") || strings.HasPrefix(lower, "native-remote:") {
		item.Module = "remote"
		item.Tag = "远程"
		switch {
		case strings.Contains(lower, "removed legacy tailremote"):
			item.Level = "ok"
			item.Title = "已切换至灵域原生远程内核"
			item.Detail = "已自动清理旧版第三方组件"
		case strings.Contains(lower, "native ") && strings.Contains(lower, "remote host ready"):
			item.Level = "ok"
			item.Title = "已开启本机原生远程被控服务"
			if strings.Contains(lower, "needsscreen=true") || strings.Contains(lower, "needsaccess=true") {
				item.Level = "warn"
				item.Detail = "待完成系统权限授权（屏幕录制 / 辅助功能）"
			} else {
				item.Detail = "临时验证码已就绪，允许同账号设备远程连接"
			}
		case strings.Contains(lower, "started built-in") && strings.Contains(lower, "host on"):
			item.Noise = true
			item.Level = "ok"
			item.Title = "原生远程监听端口已就绪"
			item.Detail = strings.TrimSpace(strings.TrimPrefix(body, "native-remote:"))
		case strings.Contains(lower, "adopted live tailremote"):
			item.Level = "ok"
			item.Title = "已无感接管远程被控服务"
			item.Detail = "热更后原验证码与远控服务保持在线"
		case strings.Contains(lower, "tailremote started"):
			item.Level = "ok"
			item.Title = "已开启本机远程被控服务"
			if strings.Contains(lower, "needsscreen=true") || strings.Contains(lower, "needsaccess=true") {
				item.Level = "warn"
				item.Detail = "待完成系统权限授权（屏幕录制 / 辅助功能）"
			} else {
				item.Detail = "临时验证码已就绪，允许同账号设备远程连接"
			}
		case strings.Contains(lower, "tailremote stopped") || strings.Contains(lower, "native remote host stopped") || strings.Contains(lower, "host stopped"):
			item.Title = "已关闭本机远程被控服务"
		case strings.Contains(lower, "last viewer disconnected"):
			item.Title = "远程桌面会话已结束"
			item.Detail = "已自动停止采屏，释放后台占用"
		case strings.Contains(lower, "rotated"):
			item.Title = "已刷新本机临时验证码"
		case strings.Contains(lower, "failed") || strings.Contains(lower, "error"):
			item.Level = "err"
			item.Tag = "异常"
			item.Title = "远程桌面服务异常"
			item.Detail = strings.TrimSpace(strings.TrimPrefix(strings.TrimPrefix(body, "remote:"), "native-remote:"))
		default:
			item.Title = "远程服务状态更新"
			item.Detail = strings.TrimSpace(strings.TrimPrefix(strings.TrimPrefix(body, "remote:"), "native-remote:"))
		}
		return item
	}
	if strings.Contains(lower, "viewer bridge") {
		item.Module = "remote"
		item.Level = "ok"
		item.Tag = "远程"
		target := ""
		if idx := strings.Index(body, "->"); idx >= 0 {
			target = strings.TrimSpace(body[idx+2:])
			if host, _, err := net.SplitHostPort(target); err == nil && host != "" {
				target = host
			}
		}
		if target != "" {
			item.Title = "已建立远程桌面连接 → " + target
		} else {
			item.Title = "已建立远程桌面连接"
		}
		item.Detail = "本地加密画面桥接通道就绪"
		return item
	}
	if strings.Contains(lower, "received control job") {
		item.Module = "remote"
		item.Level = "info"
		item.Tag = "远程"
		act := ""
		if idx := strings.Index(body, "action="); idx >= 0 {
			rest := body[idx+len("action="):]
			if sp := strings.IndexByte(rest, ' '); sp >= 0 {
				act = rest[:sp]
			} else {
				act = rest
			}
		}
		item.Title = "收到云端指令：" + taskActionLabel(act)
		item.Detail = controlJobNode(body)
		return item
	}

	// 3. Hot-upgrade events
	if strings.HasPrefix(lower, "hot-upgrade:") {
		item.Module = "upgrade"
		item.Tag = "升级"
		switch {
		case strings.Contains(lower, "new release"):
			item.Title = "检测到新版本，开始下载并验签"
			item.Detail = strings.TrimSpace(strings.TrimPrefix(body, "hot-upgrade:"))
		case strings.Contains(lower, "ed25519 + sha256"):
			item.Level = "ok"
			item.Title = "版本验签与自检通过，准备热重启"
			item.Detail = strings.TrimSpace(strings.TrimPrefix(body, "hot-upgrade:"))
		case strings.Contains(lower, "failed") || strings.Contains(lower, "error"):
			item.Level = "err"
			item.Tag = "异常"
			item.Title = "自动热更新失败"
			item.Detail = strings.TrimSpace(strings.TrimPrefix(body, "hot-upgrade:"))
		default:
			item.Title = "版本更新"
			item.Detail = strings.TrimSpace(strings.TrimPrefix(body, "hot-upgrade:"))
		}
		return item
	}

	// 4. Proxy / Core / Subscription
	if strings.Contains(lower, "external v2rayn/mihomo active") {
		item.Module = "proxy"
		item.Level = "ok"
		item.Tag = "代理"
		addr := ""
		if idx := strings.Index(body, "http://"); idx >= 0 {
			rest := body[idx+len("http://"):]
			if sp := strings.IndexByte(rest, ' '); sp >= 0 {
				addr = rest[:sp]
			} else {
				addr = rest
			}
		}
		item.Title = "已接管本机外部代理"
		if addr != "" {
			item.Detail = "本地端口 " + addr + " · 流量监测与自动测速已恢复"
		} else {
			item.Detail = "流量监测与自动测速已恢复"
		}
		return item
	}
	if strings.HasPrefix(lower, "security:") || strings.HasPrefix(lower, "exit-guard:") {
		item.Module = "security"
		item.Tag = "安全"
		clean := strings.TrimSpace(strings.TrimPrefix(strings.TrimPrefix(body, "security:"), "exit-guard:"))
		// 标题已经写了结论，去掉正文开头重复的 [核验通过]、[RECOVERED]
		if head, rest, ok := strings.Cut(clean, "] "); ok && strings.HasPrefix(head, "[") {
			clean = rest
		}
		switch {
		case strings.Contains(lower, "kill-switch tripped") || strings.Contains(lower, "熔断触发"):
			item.Level = "err"
			item.Tag = "熔断"
			item.Title = "固定出口熔断拒网已触发"
			item.Detail = clean
		case strings.Contains(lower, "recovered") || strings.Contains(lower, "自动解除"):
			item.Level = "ok"
			item.Title = "固定出口熔断已自动解除"
			item.Detail = clean
		case strings.Contains(lower, "ssfp开启"):
			item.Level = "ok"
			item.Title = "已开启本机 SSFP 抗指纹模式"
			item.Detail = clean
		case strings.Contains(lower, "ssfp关闭"):
			item.Level = "info"
			item.Title = "已切回标准 VLESS 出口链路"
			item.Detail = clean
		case strings.Contains(lower, "核验通过"):
			item.Level = "ok"
			item.Title = "固定出口核验通过"
			item.Detail = clean
		case strings.Contains(lower, "检测出口失败"):
			item.Level = "warn"
			item.Title = "固定出口暂时没有回应"
			item.Detail = clean
		case strings.Contains(lower, "规则加载"):
			item.Level = "ok"
			item.Title = "安全加固与防泄漏规则已加载"
			item.Detail = clean
		default:
			item.Level = "info"
			item.Title = "安全加固状态更新"
			item.Detail = clean
		}
		return item
	}
	if strings.HasPrefix(lower, "core:") {
		item.Module = "proxy"
		item.Tag = "代理"
		switch {
		case strings.Contains(lower, "detached live built-in mihomo"):
			item.Level = "info"
			item.Title = "内置代理内核进入热更无感交接"
			item.Detail = "升级期间保持现有网络连接不断开"
		case strings.Contains(lower, "built-in mihomo started") || strings.Contains(lower, "adopted live built-in mihomo"):
			item.Level = "ok"
			item.Title = "内置 Mihomo 加速引擎已就绪"
			item.Detail = strings.TrimSpace(strings.TrimPrefix(body, "core:"))
		case strings.Contains(lower, "built-in mihomo stopped"):
			item.Title = "内置 Mihomo 加速引擎已停止"
		case strings.Contains(lower, "failed") || strings.Contains(lower, "error"):
			item.Level = "err"
			item.Tag = "异常"
			item.Title = "内置加速引擎异常"
			item.Detail = strings.TrimSpace(strings.TrimPrefix(body, "core:"))
		default:
			item.Title = "代理引擎状态变更"
			item.Detail = strings.TrimSpace(strings.TrimPrefix(body, "core:"))
		}
		return item
	}
	if strings.Contains(lower, "refreshsub:") {
		item.Module = "proxy"
		item.Level = "ok"
		item.Tag = "代理"
		item.Title = "订阅节点同步完成"
		item.Detail = body
		return item
	}

	// 5. Mesh / Embedded Private Network
	if strings.HasPrefix(lower, "tsnet:") || strings.HasPrefix(lower, "mesh:") || strings.Contains(lower, "setmeshmode") {
		item.Module = "mesh"
		item.Tag = "组网"
		meshText := strings.TrimSpace(strings.TrimPrefix(body, "tsnet:"))
		switch {
		case strings.HasPrefix(meshText, meshLinkDownText), strings.HasPrefix(meshText, meshStartFailText):
			item.Level = "warn"
			item.Title, item.Detail = splitMeshText(meshText)
		case strings.HasPrefix(meshText, meshLinkUpText):
			item.Level = "ok"
			item.Title, item.Detail = splitMeshText(meshText)
		case isMeshDebugLine(lower):
			item.Noise = true
			item.Title = "组网内部状态"
		case strings.HasPrefix(meshText, meshLinkBlipText), isMeshLinkError(lower):
			// 会自己重连的抖动，以及旧版本留下的逐条重试错误，只留在原始日志里
			item.Noise = true
			item.Title = "组网自动重连"
		case strings.Contains(lower, "embedded mesh connected"):
			item.Level = "ok"
			item.Title = "设备互联已连接"
			ip := ""
			if idx := strings.Index(body, "ip="); idx >= 0 {
				rest := body[idx+3:]
				if sp := strings.IndexAny(rest, " )"); sp >= 0 {
					ip = rest[:sp]
				} else {
					ip = rest
				}
			}
			if ip != "" {
				item.Detail = "本机专网 IP " + ip
			} else {
				item.Detail = "内置加密专网就绪"
			}
		case strings.Contains(lower, "embedded mesh stopped"):
			item.Title = "设备互联已断开"
		case strings.Contains(lower, "failed") || strings.Contains(lower, "error"):
			item.Level = "err"
			item.Tag = "异常"
			item.Title = "设备互联组网异常"
			item.Detail = meshText
		case strings.HasPrefix(lower, "tsnet: control:"):
			// 组网组件自己的调试输出（对时、网络表、端点变化），每分钟好几条，只留在原始日志里
			item.Noise = true
			item.Title = "组网内部状态"
		default:
			item.Level = "ok"
			item.Title = "设备互联状态更新"
			item.Detail = strings.TrimSpace(strings.TrimPrefix(body, "tsnet:"))
		}
		return item
	}

	// 6. Agent lifecycle & settings
	if strings.HasPrefix(lower, "smartrealm-agent v") && strings.Contains(lower, " started ") {
		item.Module = "system"
		item.Level = "ok"
		item.Tag = "系统"
		ver := ""
		parts := strings.Fields(body)
		if len(parts) >= 2 {
			ver = parts[1]
		}
		item.Title = "灵域客户端已启动 " + ver
		if strings.Contains(lower, "autoupgrade=false") {
			item.Detail = "自动更新已关闭（稳定模式）"
		} else {
			item.Detail = "自动更新已开启 · 实时监测运行中"
		}
		return item
	}
	if strings.Contains(lower, "smartrealm-agent stopped cleanly") {
		item.Module = "system"
		item.Title = "灵域客户端已正常退出"
		return item
	}
	if strings.HasPrefix(lower, "settings: autoupgrade=") {
		item.Module = "system"
		item.Tag = "系统"
		if strings.Contains(lower, "true") {
			item.Title = "已开启自动静默更新"
		} else {
			item.Title = "已关闭自动静默更新"
		}
		return item
	}

	// 7. Generic warning / error fallback
	switch {
	case strings.Contains(lower, "failed") || strings.Contains(lower, "error") || strings.Contains(lower, "fatal"):
		item.Level = "err"
		item.Tag = "异常"
		item.Title = "运行发生错误"
		item.Detail = body
	case strings.Contains(lower, "warning") || strings.Contains(lower, "unavailable") || strings.Contains(lower, "skipped") || strings.Contains(lower, "incomplete"):
		item.Level = "warn"
		item.Tag = "异常"
		item.Title = "运行状态告警"
		item.Detail = body
	}
	return item
}

// controlJobNode 取出云端指令要切到的节点名。节点名里可能有空格，所以截到后面的 smart= 为止；
// 指令不涉及节点时返回空，界面只显示标题，完整内容在原始日志里看。
func controlJobNode(body string) string {
	_, rest, ok := strings.Cut(body, " node=")
	if !ok {
		return ""
	}
	if i := strings.LastIndex(rest, " smart="); i >= 0 {
		rest = rest[:i]
	}
	return strings.TrimSpace(rest)
}

var reHotUpgradeRelease = regexp.MustCompile(`new release (v[0-9.]+) detected \(current (v[0-9.]+)\)`)

// eventScanFactor：整理事件时多往前看几倍的行数。日志里大部分是组网对时之类的杂项，
// 只看最后 maxLines 行的话，整理完剩不下几条事件。
const eventScanFactor = 10

// readFormattedAgentLogs 读取日志，返回整理后的事件和最近 maxLines 行原始日志，都是新的在前、各不超过 maxLines 条。
func readFormattedAgentLogs(maxLines int) (string, []logEntryItem, []logEntryItem) {
	logPath := resolveAgentLogPath()
	if logPath == "" {
		return "", nil, nil
	}
	raw, err := os.ReadFile(logPath)
	if err != nil || len(raw) == 0 {
		return logPath, nil, nil
	}
	all := strings.Split(strings.TrimRight(string(raw), "\r\n"), "\n")
	if scan := maxLines * eventScanFactor; len(all) > scan {
		all = all[len(all)-scan:]
	}

	// Parse in chronological order first so we can coalesce hot-upgrade bursts cleanly
	chron := make([]logEntryItem, 0, len(all))
	for _, rawLine := range all {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		chron = append(chron, parseOneAgentLogLine(line))
	}

	// Raw view: reverse chronological (newest first)
	rawItems := make([]logEntryItem, min(len(chron), maxLines))
	for i := range rawItems {
		rawItems[i] = chron[len(chron)-1-i]
	}

	// Coalesced human-friendly Events view (chronological -> then reversed)
	eventsChron := make([]logEntryItem, 0, len(chron))
	for i := 0; i < len(chron); i++ {
		it := chron[i]
		if it.Noise {
			continue
		}
		// Coalesce hot-upgrade burst: "detected" + "Ed25519 OK" + "detached" + "started" + "active/adopted"
		if it.Module == "upgrade" && strings.Contains(strings.ToLower(it.Raw), "new release") {
			steps := []string{it.Raw}
			newVer, oldVer := "", ""
			if m := reHotUpgradeRelease.FindStringSubmatch(it.Raw); len(m) == 3 {
				newVer, oldVer = m[1], m[2]
			}
			adoptedRemote := false
			detachedCore := false
			verifiedOK := false
			endTime := it.Time
			endDate := it.Date
			// Absorb subsequent upgrade-handover lines within next 8 log entries
			j := i + 1
			for j < len(chron) && j <= i+8 {
				nx := chron[j]
				low := strings.ToLower(nx.Raw)
				isPart := nx.Noise ||
					nx.Module == "upgrade" ||
					strings.Contains(low, "detached live built-in mihomo") ||
					strings.Contains(low, "stopped cleanly") ||
					(strings.Contains(low, "smartrealm-agent v") && strings.Contains(low, " started ")) ||
					strings.Contains(low, "external v2rayn/mihomo active") ||
					strings.Contains(low, "adopted live tailremote") ||
					strings.Contains(low, "adopted live built-in mihomo")
				if !isPart {
					break
				}
				if strings.Contains(low, "new release") {
					break
				}
				steps = append(steps, nx.Raw)
				if nx.Time != "" {
					endTime = nx.Time
				}
				if nx.Date != "" {
					endDate = nx.Date
				}
				if strings.Contains(low, "ed25519 + sha256") {
					verifiedOK = true
				}
				if strings.Contains(low, "detached live") || strings.Contains(low, "adopted live built-in") {
					detachedCore = true
				}
				if strings.Contains(low, "adopted live tailremote") {
					adoptedRemote = true
				}
				j++
			}
			i = j - 1
			title := "客户端热更新完成"
			if newVer != "" {
				title = "客户端热更新至 " + newVer
			}
			var dParts []string
			if oldVer != "" {
				dParts = append(dParts, "由 "+oldVer+" 升级")
			}
			if verifiedOK {
				dParts = append(dParts, "Ed25519 验签通过")
			}
			if detachedCore && adoptedRemote {
				dParts = append(dParts, "内核与远程无感接管")
			} else if detachedCore {
				dParts = append(dParts, "代理内核无感交接")
			} else if adoptedRemote {
				dParts = append(dParts, "远程服务无感接管")
			}
			eventsChron = append(eventsChron, logEntryItem{
				Date:   endDate,
				Time:   endTime,
				Module: "upgrade",
				Level:  "ok",
				Tag:    "升级",
				Title:  title,
				Detail: strings.Join(dParts, " · "),
				Raw:    it.Raw,
				Steps:  steps,
			})
			continue
		}
		// Deduplicate back-to-back identical non-error status lines
		if len(eventsChron) > 0 {
			prev := eventsChron[len(eventsChron)-1]
			if prev.Module == it.Module && prev.Title == it.Title && prev.Detail == it.Detail && it.Level != "err" {
				eventsChron[len(eventsChron)-1].Time = it.Time
				eventsChron[len(eventsChron)-1].Date = it.Date
				continue
			}
		}
		eventsChron = append(eventsChron, it)
	}

	events := make([]logEntryItem, min(len(eventsChron), maxLines))
	for i := range events {
		events[i] = eventsChron[len(eventsChron)-1-i]
	}
	return logPath, events, rawItems
}

func openAgentLogFile() {
	logPath := resolveAgentLogPath()
	if logPath == "" {
		return
	}
	if runtime.GOOS == "darwin" {
		_ = exec.Command("open", logPath).Start()
	} else if runtime.GOOS == "windows" {
		_ = exec.Command("notepad.exe", logPath).Start()
	}
}

func normalizeLogClearGroup(group string) (string, bool) {
	g := strings.ToLower(strings.TrimSpace(group))
	if g == "" || g == "all" {
		return "all", true
	}
	switch g {
	case "proxy", "remote", "mesh", "security", "upgrade", "err":
		return g, true
	default:
		return "", false
	}
}

func logLineMatchesGroup(line, group string) bool {
	if group == "all" {
		return true
	}
	item := parseOneAgentLogLine(line)
	if group == "err" {
		return item.Level == "err" || item.Level == "warn"
	}
	return item.Module == group
}

func syncStderrOffsetIfSameFile(logPath string) {
	stErr, e1 := os.Stderr.Stat()
	if e1 != nil {
		return
	}
	stLog, e2 := os.Stat(logPath)
	if e2 != nil {
		return
	}
	if os.SameFile(stErr, stLog) {
		_, _ = os.Stderr.Seek(0, io.SeekEnd)
	}
}

func clearAgentLogGroup(group string) (removed int, remaining int, err error) {
	g, ok := normalizeLogClearGroup(group)
	if !ok {
		return 0, 0, fmt.Errorf("不支持的日志分组: %s", group)
	}
	agentLogMu.Lock()
	defer agentLogMu.Unlock()
	p := agentLogPath
	if p == "" {
		p = resolveAgentLogPath()
	}
	if p == "" {
		return 0, 0, nil
	}
	raw, readErr := os.ReadFile(p)
	if readErr != nil {
		if os.IsNotExist(readErr) {
			return 0, 0, nil
		}
		return 0, 0, readErr
	}
	lines := strings.Split(strings.ReplaceAll(string(raw), "\r\n", "\n"), "\n")
	if g == "all" {
		for _, ln := range lines {
			if strings.TrimSpace(ln) != "" {
				removed++
			}
		}
		if err := os.Truncate(p, 0); err != nil && !os.IsNotExist(err) {
			return 0, 0, err
		}
		syncStderrOffsetIfSameFile(p)
		return removed, 0, nil
	}

	kept := make([]string, 0, len(lines))
	for _, rawLine := range lines {
		trimmed := strings.TrimSpace(rawLine)
		if trimmed == "" {
			continue
		}
		if logLineMatchesGroup(trimmed, g) {
			removed++
			continue
		}
		kept = append(kept, rawLine)
	}
	if removed == 0 {
		return 0, len(kept), nil
	}

	var out string
	if len(kept) > 0 {
		out = strings.Join(kept, "\n") + "\n"
	}
	// 原地改写而不是换成新文件：Mac 的自启动会把输出直接接到这个文件上。
	// 不能用 agentLogFile 来清空：它以“只能追加”的方式打开，Windows 会拒绝。追加方式总是写到末尾，
	// 所以这里清空之后，它接着写也不会留下空洞。
	f, err := os.OpenFile(p, os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return 0, 0, err
	}
	if out != "" {
		if _, err := f.WriteString(out); err != nil {
			_ = f.Close()
			return 0, 0, err
		}
	}
	if err := f.Close(); err != nil {
		return 0, 0, err
	}
	syncStderrOffsetIfSameFile(p)
	return removed, len(kept), nil
}

func startLocalPanelServer(ctx context.Context, cancel context.CancelFunc, serverURL string, cb trayCallbacks) (string, func()) {
	var raw [16]byte
	_, _ = rand.Read(raw[:])
	tok := hex.EncodeToString(raw[:])

	trayMu.Lock()
	trayPanelToken = tok
	trayServerURL = strings.TrimRight(strings.TrimSpace(serverURL), "/")
	trayCB = cb
	trayMu.Unlock()

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return "", func() {}
	}

	mux := http.NewServeMux()
	checkTok := func(r *http.Request) bool {
		return r.URL.Query().Get("t") == tok
	}

	if cb.ConsoleLogin != nil {
		cb.ConsoleLogin.mount(mux, ln.Addr().String(), checkTok)
	}

	if cb.RemoteGuard != nil {
		cb.RemoteGuard.mount(mux, ln.Addr().String(), checkTok)
	}
	mux.HandleFunc("/api/local-files/", localTransferHandler(checkTok))

	mux.HandleFunc("/favicon.ico", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/x-icon")
		w.Header().Set("Cache-Control", "public, max-age=86400")
		_, _ = w.Write(appIconICO)
	})

	mux.HandleFunc("/icon.png", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/png")
		w.Header().Set("Cache-Control", "public, max-age=86400")
		_, _ = w.Write(appIconPNG)
	})

	mux.HandleFunc("/panel", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(panelUIHTML)
	})

	mux.HandleFunc("/popover", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(popoverUIHTML)
	})

	mux.HandleFunc("/api/state", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		st := snapshotTrayState()
		st.DefaultLoginAvailable = cb.DefaultLoginAvailable
		st.WebConsoleAvailable = cb.webConsoleOrigin(serverURL) != ""
		if cb.RemoteGuard != nil {
			v := cb.RemoteGuard.view()
			st.RemoteSecurity = &v
		}
		if cb.ConsoleLogin != nil {
			st.ConsolePrompt = cb.ConsoleLogin.prompt()
		}
		st.UpdateSourceConfigured, st.LocalAutoCheck = cb.updateSettings()
		if cb.NeedsEnroll != nil {
			st.NeedsEnroll = cb.NeedsEnroll()
		}
		meshMode := "builtin"
		if cb.GetMeshMode != nil {
			meshMode = cb.GetMeshMode()
		}
		st.MeshMode = meshMode
		if meshMode == "off" {
			st.Mesh = trayMeshState{Mode: "off", Running: false, State: "已关闭", Peers: []trayMeshPeer{}}
		} else if meshMode == "external" {
			ext := readLocalMeshState()
			ext.Mode = "external"
			st.Mesh = ext
		} else if cb.GetBuiltinMeshState != nil {
			if bms, ok := cb.GetBuiltinMeshState(); ok {
				st.Mesh = bms
			} else {
				st.Mesh = trayMeshState{Mode: "builtin", Installed: true, Running: false, State: "未连接", LastError: bms.LastError, Peers: []trayMeshPeer{}}
			}
		} else {
			st.Mesh = readLocalMeshState()
		}
		if cb.GetCoreStatus != nil {
			st.Core = cb.GetCoreStatus()
		}
		if cb.GetRemoteStatus != nil {
			st.Remote = cb.GetRemoteStatus()
		}
		if cb.GetProfiles != nil {
			st.Profiles = cb.GetProfiles()
		}
		if cb.GetTheme != nil {
			st.Theme = cb.GetTheme()
		}
		if cb.GetAtmosphere != nil {
			if a := cb.GetAtmosphere(); a != nil && a.Enabled != nil {
				st.Atmosphere = a
			}
		}
		if cb.GetAutoUpgrade != nil {
			st.AutoUpgrade = cb.GetAutoUpgrade()
		} else {
			st.AutoUpgrade = true
		}
		if cb.GetAutoStart != nil {
			st.AutoStart = cb.GetAutoStart()
		}
		if cb.GetDesktopNotify != nil {
			st.DesktopNotify = cb.GetDesktopNotify()
		} else {
			st.DesktopNotify = isDesktopNotifyEnabled()
		}
		st.Notices, st.UnreadNoticeCount = snapshotPlatformNotices()
		if cb.GetLatestVersion != nil {
			if lv := strings.TrimSpace(cb.GetLatestVersion()); lv != "" {
				st.LatestVersion = lv
				st.UpdateAvailable = compareSemver(lv, "v"+agentVersion) > 0
			}
		}
		if cb.GetUpdateCheckedAt != nil {
			st.UpdateCheckedAt = cb.GetUpdateCheckedAt()
		}
		if cb.GetUpgradeState != nil {
			st.Upgrade = cb.GetUpgradeState()
		}
		if cb.EnrichMeshPeers != nil && len(st.Mesh.Peers) > 0 {
			st.Mesh.Peers = cb.EnrichMeshPeers(st.Mesh.Peers)
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(st)
	})

	mux.HandleFunc("/api/remote-sessions", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		seq, activeID, list := getRemoteDeskSnapshot()
		// The standalone viewer does not poll /api/state. Return only the identity
		// needed to check reconnects, without probing permissions or fetching peers.
		var selfID, selfIP string
		if cb.GetRemoteIdentity != nil {
			selfID, selfIP = cb.GetRemoteIdentity()
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"seq":      seq,
			"activeId": activeID,
			"sessions": list,
			"self": map[string]any{
				"remote": map[string]string{"deviceId": selfID, "deviceCode": formatDeviceCode(selfID)},
				"mesh":   map[string]string{"selfIP": selfIP},
			},
		})
	})

	streamCtx, stopStreams := context.WithCancel(ctx)
	mux.HandleFunc("/api/lanes", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodGet {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		reqCtx, cancel := context.WithCancel(r.Context())
		defer cancel()
		stop := context.AfterFunc(streamCtx, cancel)
		defer stop()
		serveLaneTraffic(w, r.WithContext(reqCtx), cb.SampleLanes)
	})

	mux.HandleFunc("/api/connections", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if cb.GetConnections == nil {
			_, _ = w.Write([]byte(`{"connections":[]}`))
			return
		}
		raw, err := cb.GetConnections()
		if err != nil || len(raw) == 0 {
			_, _ = w.Write([]byte(`{"connections":[]}`))
			return
		}
		_, _ = w.Write(raw)
	})

	mux.HandleFunc("/api/releases", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		// 默认只读已验签的缓存和内置日志。只有用户明确刷新时才去发布站。
		local := r.URL.Query().Get("local") == "1"
		configured, _ := cb.updateSettings()
		if !local && configured && r.URL.Query().Get("refresh") == "1" && cb.OnCheckUpdate != nil {
			if _, _, err := cb.OnCheckUpdate(); err != nil {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusBadGateway)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
				return
			}
		}
		var list []releaseNoteEntry
		source := "embedded"
		if cb.GetReleaseNotes != nil && !local {
			list, source = cb.GetReleaseNotes()
		} else {
			list = getEmbeddedReleaseNotes()
		}
		if list == nil {
			list = []releaseNoteEntry{}
		}
		lv := ""
		hasUp := false
		if cb.GetLatestVersion != nil {
			if v := strings.TrimSpace(cb.GetLatestVersion()); v != "" {
				lv = v
				hasUp = compareSemver(lv, "v"+agentVersion) > 0
			}
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"current":         "v" + agentVersion,
			"latest":          lv,
			"updateAvailable": hasUp,
			"source":          source,
			"releases":        list,
		})
	})

	mux.HandleFunc("/api/security/events", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		var evs []securityEventItem
		if cb.GetSecurityEvents != nil {
			evs = cb.GetSecurityEvents()
		}
		if evs == nil {
			evs = []securityEventItem{}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"events": evs})
	})

	mux.HandleFunc("/api/security/events/clear", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if cb.OnClearSecurityEvents != nil {
			cb.OnClearSecurityEvents()
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	mux.HandleFunc("/api/security/routing", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		domestic := func() (bool, []string) {
			if cb.GetRoutingDomestic == nil {
				return true, []string{}
			}
			return cb.GetRoutingDomestic()
		}
		if r.Method == http.MethodGet {
			splitCfg := RoutingSplitConfig{Mode: "global", CustomDomains: []string{}, DirectDomains: []string{}, AppRules: []AppRouteRule{}}
			apps := []AppCandidate{}
			var fastAvail bool
			var fastNode string
			if cb.GetRoutingSplit != nil {
				splitCfg, apps, fastAvail, fastNode = cb.GetRoutingSplit(r.Context())
				if splitCfg.CustomDomains == nil {
					splitCfg.CustomDomains = []string{}
				}
				if splitCfg.DirectDomains == nil {
					splitCfg.DirectDomains = []string{}
				}
				if splitCfg.AppRules == nil {
					splitCfg.AppRules = []AppRouteRule{}
				}
				if apps == nil {
					apps = []AppCandidate{}
				}
			}
			domesticOn, domesticGuard := domestic()
			_ = json.NewEncoder(w).Encode(map[string]any{
				"config":        splitCfg,
				"domesticDirect":       domesticOn,
				"domesticGuardDomains": domesticGuard,
				"builtinGroups": builtinHighTrustDomainGroups,
				"riskDomains":   builtinRiskTelemetrySuffixes,
				"apps":          apps,
				"fastAvailable": fastAvail,
				"fastNode":      fastNode,
			})
			return
		}
		if r.Method == http.MethodPost {
			var req RoutingSplitConfig
			if err := json.NewDecoder(io.LimitReader(r.Body, 128<<10)).Decode(&req); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "参数格式错误"})
				return
			}
			if cb.OnSetRoutingSplit == nil {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "分流配置暂不可用"})
				return
			}
			if err := cb.OnSetRoutingSplit(r.Context(), req); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
				return
			}
			updated := RoutingSplitConfig{Mode: "global", CustomDomains: []string{}, DirectDomains: []string{}, AppRules: []AppRouteRule{}}
			apps := []AppCandidate{}
			var fastAvail bool
			var fastNode string
			if cb.GetRoutingSplit != nil {
				updated, apps, fastAvail, fastNode = cb.GetRoutingSplit(r.Context())
				if updated.CustomDomains == nil {
					updated.CustomDomains = []string{}
				}
				if updated.DirectDomains == nil {
					updated.DirectDomains = []string{}
				}
				if updated.AppRules == nil {
					updated.AppRules = []AppRouteRule{}
				}
				if apps == nil {
					apps = []AppCandidate{}
				}
			}
			domesticOn, domesticGuard := domestic()
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":            true,
				"config":        updated,
				"domesticDirect":       domesticOn,
				"domesticGuardDomains": domesticGuard,
				"apps":          apps,
				"fastAvailable": fastAvail,
				"fastNode":      fastNode,
			})
			return
		}
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	})

	mux.HandleFunc("/api/security/ippure", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		refresh := r.URL.Query().Get("refresh") == "1" || r.Method == http.MethodPost
		if cb.OnFetchIPPure == nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "IPPure 检测暂不可用"})
			return
		}
		res := cb.OnFetchIPPure(r.Context(), refresh)
		_ = json.NewEncoder(w).Encode(res)
	})

	mux.HandleFunc("/api/security/checkup", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || (r.Method != http.MethodPost && r.Method != http.MethodGet) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if r.Method == http.MethodGet {
			if cb.GetCheckupStore == nil {
				_ = json.NewEncoder(w).Encode(CheckupStoreResponse{History: []LocalCheckupReport{}})
				return
			}
			_ = json.NewEncoder(w).Encode(cb.GetCheckupStore())
			return
		}
		if cb.OnRunCheckup == nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "安全体检暂不可用"})
			return
		}
		rep := cb.OnRunCheckup(r.Context())
		_ = json.NewEncoder(w).Encode(rep)
	})

	mux.HandleFunc("/api/security/monitor", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if r.Method == http.MethodGet {
			if cb.GetTrafficMonitor == nil {
				_ = json.NewEncoder(w).Encode(TrafficMonitorSnapshot{
					Domains:   []MonitorDomainRecord{},
					Processes: []MonitorProcessStat{},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(cb.GetTrafficMonitor(r.Context()))
			return
		}
		if r.Method == http.MethodPost {
			var req struct {
				Action string `json:"action"`
			}
			if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "参数格式错误"})
				return
			}
			if cb.OnControlMonitor == nil {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "域名监控暂不可用"})
				return
			}
			snap := cb.OnControlMonitor(r.Context(), req.Action)
			_ = json.NewEncoder(w).Encode(snap)
			return
		}
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	})

	mux.HandleFunc("/api/logs", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		p, events, rawItems := readFormattedAgentLogs(220)
		seen, _ := os.ReadFile(logsSeenPath())
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"path":   p,
			"events": events,
			"lines":  rawItems,
			"seen":   string(seen),
		})
	})

	// 日志看到哪一条了。面板每次启动端口都不同，浏览器里存不住，所以存在本机文件里。
	mux.HandleFunc("/api/logs/seen", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		var req struct {
			At string `json:"at"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 1024)).Decode(&req); err != nil {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		if _, err := time.Parse(time.DateTime, req.At); err != nil {
			http.Error(w, "bad time", http.StatusBadRequest)
			return
		}
		if err := os.WriteFile(logsSeenPath(), []byte(req.At), 0o600); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	mux.HandleFunc("/api/logs/clear", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		var req struct {
			Group string `json:"group"`
		}
		if r.Body != nil {
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "请求参数格式错误"})
				return
			}
		}
		normGroup, ok := normalizeLogClearGroup(req.Group)
		if !ok {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "不支持的日志分组"})
			return
		}
		removed, remaining, err := clearAgentLogGroup(normGroup)
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if err != nil {
			w.WriteHeader(http.StatusInternalServerError)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":        true,
			"group":     normGroup,
			"removed":   removed,
			"remaining": remaining,
		})
	})

	mux.HandleFunc("/api/mesh/ping", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		var req struct {
			IP string `json:"ip"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if cb.OnMeshPing == nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "组网测通暂不可用"})
			return
		}
		data, err := cb.OnMeshPing(req.IP)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "data": data})
	})

	mux.HandleFunc("/api/mesh/local-ports", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if cb.OnMeshLocalPorts == nil {
			_ = json.NewEncoder(w).Encode(map[string]any{"detected": []any{}, "shared": []any{}})
			return
		}
		det, shared := cb.OnMeshLocalPorts()
		if det == nil {
			det = []meshLocalPortCandidate{}
		}
		if shared == nil {
			shared = []meshSharedPort{}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"detected": det, "shared": shared})
	})

	mux.HandleFunc("/api/mesh/shared-ports", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		var req struct {
			Ports []meshSharedPort `json:"ports"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if cb.OnMeshSetSharedPorts == nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "端口共享暂不可用"})
			return
		}
		saved := cb.OnMeshSetSharedPorts(req.Ports)
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "shared": saved})
	})

	mux.HandleFunc("/api/mesh/forward/start", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		var req struct {
			PeerIP      string `json:"peerIP"`
			PeerName    string `json:"peerName"`
			RemotePort  int    `json:"remotePort"`
			Label       string `json:"label"`
			Proto       string `json:"proto"`
			OpenBrowser bool   `json:"openBrowser"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if cb.OnMeshStartForward == nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "端口映射暂不可用"})
			return
		}
		info, err := cb.OnMeshStartForward(req.PeerIP, req.PeerName, req.RemotePort, req.Label, req.Proto, req.OpenBrowser)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "forward": info})
	})

	mux.HandleFunc("/api/mesh/forward/stop", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		var req struct {
			ID string `json:"id"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		if cb.OnMeshStopForward != nil {
			cb.OnMeshStopForward(req.ID)
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	mux.HandleFunc("/api/mesh/terminal", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		var req struct {
			PeerIP   string `json:"peerIP"`
			PeerName string `json:"peerName"`
			PeerOS   string `json:"peerOS"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if cb.OnMeshOpenTerminal == nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "终端通道暂不可用"})
			return
		}
		sshCmd, lp, launched, err := cb.OnMeshOpenTerminal(req.PeerIP, req.PeerName, req.PeerOS)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "sshCmd": sshCmd, "localPort": lp, "launched": launched})
	})

	mux.HandleFunc("/api/mesh/send-file", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if cb.OnMeshSendFile == nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "隔空传文件暂不可用"})
			return
		}
		peerIP := strings.TrimSpace(r.URL.Query().Get("peerIP"))
		peerName := strings.TrimSpace(r.URL.Query().Get("peerName"))
		fileName := strings.TrimSpace(r.URL.Query().Get("name"))
		dest := strings.TrimSpace(r.URL.Query().Get("dest"))
		info, err := cb.OnMeshSendFile(r.Context(), peerIP, peerName, fileName, dest, r.ContentLength, r.Body)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "transfer": info})
	})

	mux.HandleFunc("/api/mesh/drop-dir", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		var req struct {
			Dir string `json:"dir"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if cb.OnMeshSetDropDir == nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "暂不支持修改目录"})
			return
		}
		saved, err := cb.OnMeshSetDropDir(req.Dir)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "dropDir": saved})
	})

	mux.HandleFunc("/api/mesh/settings", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		var req struct {
			Terminal            *bool `json:"terminal"`
			TrustSelfHostedUser *bool `json:"trustSelfHostedUser"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if cb.OnMeshSettings != nil {
			if err := cb.OnMeshSettings(req.Terminal, req.TrustSelfHostedUser); err != nil {
				w.WriteHeader(http.StatusInternalServerError)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "保存失败：" + err.Error()})
				return
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	})

	mux.HandleFunc("/api/mesh/transfer/cancel", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		var req struct {
			ID string `json:"id"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		if cb.OnMeshCancelTransfer != nil {
			cb.OnMeshCancelTransfer(req.ID)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	mux.HandleFunc("/api/mesh/transfer/clear", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if cb.OnMeshClearTransfers != nil {
			cb.OnMeshClearTransfers()
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	mux.HandleFunc("/api/mesh/reveal", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		var req struct {
			Path string `json:"path"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		if cb.OnMeshRevealPath != nil {
			if err := cb.OnMeshRevealPath(req.Path); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
				return
			}
		}
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	mux.HandleFunc("/api/profiles", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodGet {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if cb.GetProfiles == nil {
			_ = json.NewEncoder(w).Encode(ProfilesSnapshot{ActiveID: smartRealmProfileID, ActiveKind: "smartrealm", ActiveName: smartRealmProfileName, Profiles: []SubscriptionProfile{}})
			return
		}
		_ = json.NewEncoder(w).Encode(cb.GetProfiles())
	})

	mux.HandleFunc("/api/profiles/import", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if cb.OnImportProfile == nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "外部订阅导入暂不可用"})
			return
		}
		var req struct {
			Name     string `json:"name"`
			URL      string `json:"url"`
			YAML     string `json:"yaml"`
			Activate *bool  `json:"activate"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 8<<20)).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "请求参数格式无效"})
			return
		}
		activate := true
		if req.Activate != nil {
			activate = *req.Activate
		}
		prof, err := cb.OnImportProfile(r.Context(), req.Name, req.URL, req.YAML, activate)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		var snap ProfilesSnapshot
		if cb.GetProfiles != nil {
			snap = cb.GetProfiles()
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "profile": prof, "profiles": snap})
	})

	mux.HandleFunc("/api/profiles/switch", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if cb.OnSwitchProfile == nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "订阅切换暂不可用"})
			return
		}
		var req struct {
			ID string `json:"id"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "请求参数格式无效"})
			return
		}
		if err := cb.OnSwitchProfile(r.Context(), req.ID); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		var snap ProfilesSnapshot
		if cb.GetProfiles != nil {
			snap = cb.GetProfiles()
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "profiles": snap})
	})

	// 外部订阅下选择（或关闭）固定家宽出口节点，见 local_exit.go。
	// 自己添加的节点：text 是分享链接或节点配置；delete 是要删除的节点名。见 local_nodes.go。
	mux.HandleFunc("/api/local-nodes", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		var req struct {
			Text   string `json:"text"`
			Delete string `json:"delete"`
		}
		added, err := 0, errors.New("请求参数格式无效")
		if cb.OnAddLocalNodes != nil && cb.OnDeleteLocalNode != nil && json.NewDecoder(io.LimitReader(r.Body, 512<<10)).Decode(&req) == nil {
			if req.Delete != "" {
				err = cb.OnDeleteLocalNode(r.Context(), req.Delete)
			} else {
				added, err = cb.OnAddLocalNodes(r.Context(), req.Text)
			}
		}
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "added": added})
	})

	// 设置的导出和导入，见 settings_bundle.go。导入的正文就是文件内容本身。
	mux.HandleFunc("/api/settings-bundle", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost || cb.OnExportSettings == nil || cb.OnImportSettings == nil {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		var req struct {
			Export  bool   `json:"export"`
			Private bool   `json:"private"`
			Content string `json:"content"`
		}
		out := map[string]any{"ok": true}
		// 文件内容放进 JSON 字符串后，引号和换行会转义，上限要留出余量。
		err := json.NewDecoder(io.LimitReader(r.Body, 2*maxSettingsBundle)).Decode(&req)
		switch {
		case err != nil:
			err = errors.New("请求参数格式无效")
		case req.Export:
			out["path"], err = cb.OnExportSettings(req.Private)
		default:
			out["result"], err = cb.OnImportSettings(r.Context(), []byte(req.Content))
		}
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			out = map[string]any{"ok": false, "error": err.Error()}
		}
		_ = json.NewEncoder(w).Encode(out)
	})

	// 大订阅可能有上万条规则，只有打开「订阅规则」时才读原文。
	mux.HandleFunc("/api/subscription-rules", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodGet || cb.GetSubscriptionRules == nil {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		list, err := cb.GetSubscriptionRules()
		if err != nil {
			w.WriteHeader(http.StatusInternalServerError)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		_ = json.NewEncoder(w).Encode(list)
	})

	mux.HandleFunc("/api/rule-note", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost || cb.OnSetRuleNote == nil {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		var req struct {
			ProfileID string  `json:"profileId"` // 自定义规则不属于某一份订阅
			RuleID    string  `json:"ruleId"`
			Note      *string `json:"note"` // 空字符串删除；缺失不能当作删除
		}
		err := errors.New("请指定规则和备注")
		if json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&req) == nil && req.RuleID != "" && req.Note != nil {
			err = cb.OnSetRuleNote(req.ProfileID, req.RuleID, *req.Note)
		}
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]bool{"ok": true})
	})

	// 用户自己写的规则和内置名单开关。当前内容由 /api/security/routing 一起返回，见 local_rules.go。
	mux.HandleFunc("/api/local-rules", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		var req struct {
			Rules          []LocalRule `json:"rules"`
			DisabledGroups []string    `json:"disabledGroups"`
		}
		err := errors.New("请求参数格式无效")
		if cb.OnSetLocalRules != nil && json.NewDecoder(io.LimitReader(r.Body, 256<<10)).Decode(&req) == nil {
			err = cb.OnSetLocalRules(r.Context(), req.Rules, req.DisabledGroups)
		}
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	})

	mux.HandleFunc("/api/local-exit", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		var req LocalExitConfig
		if cb.OnSetLocalExit == nil || json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req) != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "请求参数格式无效"})
			return
		}
		if err := cb.OnSetLocalExit(r.Context(), req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		var snap ProfilesSnapshot
		if cb.GetProfiles != nil {
			snap = cb.GetProfiles()
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "profiles": snap})
	})

	mux.HandleFunc("/api/self-exit", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		var req struct {
			IP string `json:"ip"`
		}
		err := errors.New("请求参数格式无效")
		if cb.OnSetSelfExit != nil && json.NewDecoder(io.LimitReader(r.Body, 256)).Decode(&req) == nil {
			err = cb.OnSetSelfExit(r.Context(), req.IP)
		}
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	})

	mux.HandleFunc("/api/profiles/refresh", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if cb.OnRefreshProfile == nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "订阅刷新暂不可用"})
			return
		}
		var req struct {
			ID string `json:"id"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "请求参数格式无效"})
			return
		}
		prof, err := cb.OnRefreshProfile(r.Context(), req.ID)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		var snap ProfilesSnapshot
		if cb.GetProfiles != nil {
			snap = cb.GetProfiles()
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "profile": prof, "profiles": snap})
	})

	mux.HandleFunc("/api/profiles/delete", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if cb.OnDeleteProfile == nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "删除订阅暂不可用"})
			return
		}
		var req struct {
			ID string `json:"id"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "请求参数格式无效"})
			return
		}
		if err := cb.OnDeleteProfile(r.Context(), req.ID); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		var snap ProfilesSnapshot
		if cb.GetProfiles != nil {
			snap = cb.GetProfiles()
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "profiles": snap})
	})

	mux.HandleFunc("/api/profiles/group", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		var req struct {
			Group string `json:"group"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "请求参数格式无效"})
			return
		}
		if cb.OnSelectProfileGroup != nil {
			cb.OnSelectProfileGroup(req.Group)
		}
		var snap ProfilesSnapshot
		if cb.GetProfiles != nil {
			snap = cb.GetProfiles()
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "profiles": snap})
	})

	mux.HandleFunc("/api/selfhosted/remote", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if cb.OnConfigSelfHostedRem == nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "自建远程中转配置暂不可用"})
			return
		}
		var req struct {
			URL      string `json:"url"`
			Key      string `json:"key"`
			STUN     string `json:"stun"`
			KeepKey  bool   `json:"keepKey"`
			TestOnly bool   `json:"testOnly"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "请求参数格式无效"})
			return
		}
		ms, hosts, err := cb.OnConfigSelfHostedRem(r.Context(), req.URL, req.Key, req.STUN, req.KeepKey, req.TestOnly)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "latencyMs": ms, "error": err.Error()})
			return
		}
		var snap ProfilesSnapshot
		if cb.GetProfiles != nil {
			snap = cb.GetProfiles()
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "latencyMs": ms, "onlineHosts": hosts, "profiles": snap})
	})

	mux.HandleFunc("/api/selfhosted/mesh", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if cb.OnConfigSelfHostedMesh == nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "自建异地组网配置暂不可用"})
			return
		}
		var req struct {
			ControlURL string `json:"controlUrl"`
			AuthKey    string `json:"authKey"`
			KeepKey    bool   `json:"keepKey"`
			TestOnly   bool   `json:"testOnly"`
			ResetState bool   `json:"resetState"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "请求参数格式无效"})
			return
		}
		ms, err := cb.OnConfigSelfHostedMesh(r.Context(), req.ControlURL, req.AuthKey, req.KeepKey, req.TestOnly, req.ResetState)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "latencyMs": ms, "error": err.Error()})
			return
		}
		var snap ProfilesSnapshot
		if cb.GetProfiles != nil {
			snap = cb.GetProfiles()
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "latencyMs": ms, "profiles": snap})
	})

	mux.HandleFunc("/api/enroll", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if cb.OnEnroll == nil {
			http.Error(w, "enroll unavailable", http.StatusBadRequest)
			return
		}
		var req struct {
			Token  string `json:"token"`
			Label  string `json:"label"`
			Server string `json:"server"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if err := cb.OnEnroll(req.Token, req.Label, req.Server, nil); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	})

	// 首次打开时选择不登录、只在本机使用，见 local_mode.go。
	mux.HandleFunc("/api/use-local", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		err := errors.New("当前不能切换到本地使用")
		if cb.OnUseLocal != nil {
			err = cb.OnUseLocal()
		}
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	})

	// 账号密码登录并激活，按步骤提交。出错时也返回 step，界面据此决定停在哪一步。
	mux.HandleFunc("/api/login-enroll", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if cb.OnLoginEnroll == nil {
			http.Error(w, "enroll unavailable", http.StatusBadRequest)
			return
		}
		var req loginEnrollRequest
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&req); err != nil {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		res, err := cb.OnLoginEnroll(req)
		out := map[string]any{"ok": err == nil, "step": res.Step, "subscriptions": res.Subscriptions}
		if err != nil {
			out["error"] = err.Error()
		}
		_ = json.NewEncoder(w).Encode(out)
	})

	mux.HandleFunc("/api/action", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		var req struct {
			Action            string `json:"action"`
			Node              string `json:"node"`
			Path              string `json:"path"`
			DeviceID          string `json:"deviceId"`
			IP                string `json:"ip"`
			URL               string `json:"url"`
			Name              string `json:"name"`
			Code              string `json:"code"`
			AllowLegacyHost   bool   `json:"allowLegacyHost"`
			Quiet             bool   `json:"quiet"` // 断线自动重连：窗口已经开着，不要再把它弹到最前面
			Pane              string `json:"pane"`
			Theme             string `json:"theme"`
			Atmosphere        *atmospherePrefs `json:"atmosphere"`
			MeshMode          string `json:"meshMode"`
			Enabled           *bool  `json:"enabled"`
			Wait              bool   `json:"wait"` // 仅 checkCoreUpdate：等检查有结果再返回
			Password          string `json:"password"`
			SameAccountNoCode *bool  `json:"sameAccountNoCode"`
			RotatePolicy      string `json:"rotatePolicy"`
			Mode              string `json:"mode"`
			SessionID         string `json:"sessionId"`
			Title             string `json:"title"`
			Text              string `json:"text"`
			Group             string `json:"group"`
			NoticeID          int64  `json:"noticeId"`
			PID               int    `json:"pid"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		if req.Action == "checkUpdate" || req.Action == "checkCoreUpdate" {
			if configured, _ := cb.updateSettings(); !configured {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "current": "v" + agentVersion, "skipped": "noSource"})
				return
			}
		}
		switch req.Action {
		case "measure":
			if cb.OnMeasure != nil {
				go cb.OnMeasure()
			}
		case "all":
			if cb.OnAll != nil {
				go cb.OnAll()
			}
		case "auto":
			if cb.OnAuto != nil {
				go cb.OnAuto()
			}
		case "select":
			node := strings.TrimSpace(req.Node)
			if node != "" && cb.OnSelect != nil {
				go cb.OnSelect(node)
			}
		case "allFast":
			if cb.OnAllFast != nil {
				go cb.OnAllFast()
			}
		case "autoFast":
			if cb.OnAutoFast != nil {
				go cb.OnAutoFast()
			}
		case "selectFast":
			node := strings.TrimSpace(req.Node)
			if node != "" && cb.OnSelectFast != nil {
				go cb.OnSelectFast(node)
			}
		case "checkConflicts":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Cache-Control", "no-store")
			if cb.OnCheckConflicts == nil {
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
				return
			}
			rep := cb.OnCheckConflicts()
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "conflicts": rep})
			return
		case "repairSysProxy":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Cache-Control", "no-store")
			if cb.OnRepairSysProxy == nil {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "系统代理修复暂不可用"})
				return
			}
			rep, err := cb.OnRepairSysProxy()
			if err != nil {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error(), "conflicts": rep})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "conflicts": rep})
			return
		case "killCompetingProcs":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Cache-Control", "no-store")
			if cb.OnKillCompetingProcs == nil {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "清理外部代理暂不可用"})
				return
			}
			res, err := cb.OnKillCompetingProcs(req.PID)
			if err != nil {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error(), "killed": res.Killed, "failed": res.Failed, "conflicts": res.Conflicts})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "killed": res.Killed, "failed": res.Failed, "conflicts": res.Conflicts})
			return
		case "open":
			if err := cb.openWebConsole(serverURL, req.Path); err != nil {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
				return
			}
		case "log":
			go openAgentLogFile()
		case "clearLogs":
			normGroup, ok := normalizeLogClearGroup(req.Group)
			if !ok {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "不支持的日志分组"})
				return
			}
			removed, remaining, err := clearAgentLogGroup(normGroup)
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Cache-Control", "no-store")
			if err != nil {
				w.WriteHeader(http.StatusInternalServerError)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":        true,
				"group":     normGroup,
				"removed":   removed,
				"remaining": remaining,
			})
			return
		case "clearTasks":
			clearTrayTasks()
		case "startCore":
			if cb.OnStartCore != nil {
				go cb.OnStartCore()
			}
		case "probeExitGuard":
			if cb.OnProbeExitGuard != nil {
				go cb.OnProbeExitGuard()
			}
		case "setSSFPMode":
			if cb.OnSetSSFPMode == nil || req.Enabled == nil {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "抗指纹切换暂不可用"})
				return
			}
			if err := cb.OnSetSSFPMode(*req.Enabled); err != nil {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
				return
			}
		case "severGuardConns":
			closed := 0
			if cb.OnSeverGuardConns != nil {
				closed = cb.OnSeverGuardConns()
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "closed": closed})
			return
		case "stopCore":
			if cb.OnStopCore != nil {
				go cb.OnStopCore()
			}
		case "migrateCore":
			if cb.OnMigrateCore != nil {
				go cb.OnMigrateCore()
			}
		case "compareDataUpstream":
			w.Header().Set("Content-Type", "application/json")
			if cb.OnCompareDataUpstream == nil {
				http.Error(w, "暂不支持对比上游", http.StatusNotImplemented)
				return
			}
			result, err := cb.OnCompareDataUpstream(r.Context())
			if err != nil {
				w.WriteHeader(http.StatusBadGateway)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
				return
			}
			_ = json.NewEncoder(w).Encode(result)
			return
		case "checkCoreUpdate":
			if cb.OnCheckCoreUpdate != nil {
				done := make(chan error, 1)
				go func() { done <- cb.OnCheckCoreUpdate() }()
				if !req.Wait {
					break
				}
				writeCoreCheckResult(w, r.Context(), done, coreCheckWait)
				return
			}
		case "setAutoCoreUpdate":
			if cb.OnSetAutoCoreUpdate != nil && req.Enabled != nil {
				cb.OnSetAutoCoreUpdate(*req.Enabled)
			}
		case "setDomesticDirect":
			if cb.OnSetDomesticDirect != nil && req.Enabled != nil {
				if err := cb.OnSetDomesticDirect(*req.Enabled); err != nil {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusBadRequest)
					_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
					return
				}
			}
		case "scheduleCoreUpdate":
			if cb.OnScheduleCoreUpdate != nil && req.Enabled != nil {
				if err := cb.OnScheduleCoreUpdate(*req.Enabled); err != nil {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusBadRequest)
					_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
					return
				}
			}
		case "applyCoreUpdate":
			if cb.OnApplyCoreUpdate != nil {
				go cb.OnApplyCoreUpdate()
			}
		case "applyDataUpdate":
			if cb.OnApplyDataUpdate != nil {
				go cb.OnApplyDataUpdate()
			}
		case "toggleSysProxy":
			if cb.OnToggleSysProxy != nil {
				go cb.OnToggleSysProxy()
			}
		case "toggleTun":
			if cb.OnToggleTUN != nil {
				go cb.OnToggleTUN()
			}
		case "toggleAllowLan":
			if cb.OnToggleAllowLAN != nil {
				go cb.OnToggleAllowLAN()
			}
		case "closeAllConns":
			if cb.OnCloseAllConns != nil {
				_ = cb.OnCloseAllConns()
			}
		case "refreshSub":
			if cb.OnRefreshSub != nil {
				go cb.OnRefreshSub()
			}
		case "startMesh":
			if cb.OnStartMesh != nil {
				go func() {
					cb.OnStartMesh()
					refreshTrayIndicators()
				}()
			}
		case "stopMesh":
			if cb.OnStopMesh != nil {
				go func() {
					cb.OnStopMesh()
					refreshTrayIndicators()
				}()
			}
		case "startRemote":
			if cb.OnStartRemote != nil {
				go func() {
					cb.OnStartRemote()
					refreshTrayIndicators()
				}()
			}
		case "stopRemote":
			if cb.OnStopRemote != nil {
				go func() {
					cb.OnStopRemote()
					refreshTrayIndicators()
				}()
			}
		case "grantRemote":
			if cb.OnGrantRemote != nil {
				go cb.OnGrantRemote(req.Pane)
			}
		case "checkRemotePerm":
			if cb.OnCheckRemotePerm != nil {
				cb.OnCheckRemotePerm()
			}
		case "hidePermHelper":
			hideMacPermDragHelper()
		case "relaunchApp":
			hideMacPermDragHelper()
			if cb.OnRelaunch != nil {
				go func() {
					time.Sleep(180 * time.Millisecond)
					cb.OnRelaunch()
				}()
			}
		case "setTheme":
			setWindowDarkTheme(req.Theme)
			if cb.OnSetTheme != nil {
				cb.OnSetTheme(req.Theme)
			}
		case "setAtmosphere":
			w.Header().Set("Content-Type", "application/json")
			if req.Atmosphere == nil || req.Atmosphere.Enabled == nil {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "请选择是否开启飘雪"})
				return
			}
			if cb.OnSetAtmosphere == nil || cb.OnSetAtmosphere(*req.Atmosphere) != nil {
				w.WriteHeader(http.StatusInternalServerError)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "无法保存飘雪设置，请重试"})
				return
			}
		case "setMeshMode":
			if cb.OnSetMeshMode != nil {
				go func() {
					cb.OnSetMeshMode(req.MeshMode)
					refreshTrayIndicators()
				}()
			}
		case "setLocalAutoCheck":
			w.Header().Set("Content-Type", "application/json")
			if cb.OnSetLocalAutoCheck == nil || req.Enabled == nil {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "请选择是否自动检查更新"})
				return
			}
			if err := cb.OnSetLocalAutoCheck(*req.Enabled); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "无法保存自动检查设置，请重试"})
				return
			}
		case "setAutoUpgrade":
			if cb.OnSetAutoUpgrade != nil && req.Enabled != nil {
				cb.OnSetAutoUpgrade(*req.Enabled)
			}
		case "setDesktopNotify":
			if cb.OnSetDesktopNotify != nil && req.Enabled != nil {
				cb.OnSetDesktopNotify(*req.Enabled)
			}
		case "readNotice":
			markPlatformNoticeRead(req.NoticeID)
		case "setAutoStart":
			if cb.OnSetAutoStart != nil && req.Enabled != nil {
				if err := cb.OnSetAutoStart(*req.Enabled); err != nil {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusBadRequest)
					_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
					return
				}
			}
		case "checkUpdate":
			if cb.OnCheckUpdate != nil {
				latest, hasUp, err := cb.OnCheckUpdate()
				w.Header().Set("Content-Type", "application/json")
				if err != nil {
					w.WriteHeader(http.StatusBadGateway)
					_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
					return
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ok":              true,
					"current":         "v" + agentVersion,
					"latest":          latest,
					"updateAvailable": hasUp,
				})
				return
			}
		case "applyUpdate":
			if cb.OnApplyUpdate != nil {
				if err := cb.OnApplyUpdate(); err != nil {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusBadRequest)
					_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
					return
				}
			}
		case "confirmInstallUpdate":
			if cb.OnConfirmInstallUpdate != nil {
				if err := cb.OnConfirmInstallUpdate(); err != nil {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusBadRequest)
					_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
					return
				}
			}
		case "cancelUpdate":
			if cb.OnCancelUpdate != nil {
				_ = cb.OnCancelUpdate()
			}
		case "unbindAccount":
			if cb.OnUnbindAccount != nil {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
				if fl, ok := w.(http.Flusher); ok {
					fl.Flush()
				}
				go func() {
					time.Sleep(180 * time.Millisecond)
					_ = cb.OnUnbindAccount()
				}()
				return
			}
		case "rotateRemoteCode":
			if cb.OnRotateRemoteCode != nil {
				if err := cb.OnRotateRemoteCode(); err != nil {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusBadRequest)
					_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
					return
				}
			}
		case "setRemotePermPass":
			if cb.OnSetRemotePermPass != nil {
				en := false
				if req.Enabled != nil {
					en = *req.Enabled
				}
				if err := cb.OnSetRemotePermPass(en, req.Password); err != nil {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusBadRequest)
					_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
					return
				}
			}
		case "setRemotePolicy":
			if cb.OnSetRemotePolicy != nil {
				if err := cb.OnSetRemotePolicy(req.SameAccountNoCode, req.RotatePolicy); err != nil {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusBadRequest)
					_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
					return
				}
			}
		case "kickRemoteSessions":
			if cb.OnKickRemoteSessions != nil {
				if err := cb.OnKickRemoteSessions(); err != nil {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusBadRequest)
					_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
					return
				}
				go refreshTrayIndicators()
			}
		case "showMain":
			showTrayPanel()
		case "windowMode":
			setMainWindowMode(req.Mode)
		case "focusRemoteWindow":
			if req.SessionID != "" {
				remoteDeskMu.Lock()
				for _, s := range remoteDeskList {
					if s.ID == req.SessionID {
						if remoteDeskActiveID != s.ID {
							remoteDeskActiveID = s.ID
							remoteDeskSeq++
						}
						break
					}
				}
				remoteDeskMu.Unlock()
			}
			trayMu.Lock()
			basePanel := trayPanelURL
			trayMu.Unlock()
			_, actID, list := getRemoteDeskSnapshot()
			winTitle := "远程桌面"
			for _, s := range list {
				if s.ID == actID {
					winTitle = "远程桌面 · " + s.Name
					break
				}
			}
			if basePanel != "" && len(list) > 0 {
				openRemoteDeskWindow(basePanel+"&mode=remote", winTitle)
			}
		case "setRemoteWindowTitle":
			if req.Title != "" {
				setRemoteDeskTitle(req.Title)
			}
		case "getLocalClipboard":
			// Native OS clipboard bridge bypasses WebView2 GetPermissionKind bugs and WKWebView Paste popups.
			txt := readLocalSystemClipboard()
			const maxClipBytes = 256 * 1024
			if len(txt) > maxClipBytes {
				cut := maxClipBytes
				for cut > 0 && !utf8.RuneStart(txt[cut]) {
					cut--
				}
				txt = txt[:cut]
			}
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Cache-Control", "no-store")
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "text": txt})
			return
		case "setLocalClipboard":
			const maxClipBytes = 256 * 1024
			if len(req.Text) > 0 && len(req.Text) <= maxClipBytes {
				writeLocalSystemClipboard(req.Text)
			}
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Cache-Control", "no-store")
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
			return
		case "closeRemoteSession":
			sid := strings.TrimSpace(req.SessionID)
			rem, removed := removeRemoteDeskSession(sid)
			if cb.OnCloseRemoteSession != nil {
				if sid == "all" || sid == "" {
					go cb.OnCloseRemoteSession("")
				} else {
					for _, s := range removed {
						if did := strings.TrimSpace(s.DeviceID); did != "" {
							go cb.OnCloseRemoteSession(did)
						}
						if ip := strings.TrimSpace(s.IP); ip != "" {
							go cb.OnCloseRemoteSession(ip)
						}
					}
				}
			}
			if rem == 0 {
				closeRemoteDeskWindow()
			}
		case "connectRemote":
			if cb.OnConnectRemote != nil {
				embedURL, needCode, err := cb.OnConnectRemote(req.DeviceID, req.IP, req.URL, req.Name, req.Code, req.AllowLegacyHost, req.Quiet)
				w.Header().Set("Content-Type", "application/json")
				if err != nil {
					w.WriteHeader(http.StatusBadRequest)
					_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "needCode": needCode, "legacyHost": errors.Is(err, errRemoteLegacyHost), "error": err.Error()})
					return
				}
				if needCode {
					_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "needCode": true})
					return
				}
				sess := upsertRemoteDeskSession(req.DeviceID, req.IP, req.Name, embedURL)
				trayMu.Lock()
				basePanel := trayPanelURL
				trayMu.Unlock()
				if basePanel != "" && !req.Quiet {
					openRemoteDeskWindow(basePanel+"&mode=remote", "远程桌面 · "+sess.Name)
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "embedUrl": embedURL, "sessionId": sess.ID, "openedWindow": basePanel != ""})
				return
			}
		case "quit":
			go func() {
				if cb.OnQuit != nil {
					cb.OnQuit()
				}
				cancel()
				stopTray()
			}()
		default:
			http.Error(w, "unknown action", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	// Restore persisted command history from disk before serving /api/state
	loadTrayTasks()
	// Note: external Tailscale CLI is probed on-demand with 15s cache inside readLocalMeshState()
	// only when built-in tsnet is inactive and a visible UI/heartbeat actually requests it.

	srv := &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}
	srv.RegisterOnShutdown(stopStreams)
	go func() {
		_ = srv.Serve(ln)
	}()
	go func() {
		tk := time.NewTicker(4 * time.Second)
		defer tk.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tk.C:
				refreshTrayIndicators()
			}
		}
	}()

	go func() {
		<-ctx.Done()
		shCtx, shCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer shCancel()
		_ = srv.Shutdown(shCtx)
	}()

	panelURL := "http://" + ln.Addr().String() + "/panel?t=" + tok
	trayMu.Lock()
	trayPanelURL = panelURL
	trayMu.Unlock()

	return panelURL, func() {
		shCtx, shCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer shCancel()
		_ = srv.Shutdown(shCtx)
	}
}
