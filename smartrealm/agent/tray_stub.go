//go:build !darwin && !windows

package main

import (
	"context"
	"io"
)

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
	Mode        string                 `json:"mode,omitempty"`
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

type trayUpgradeState struct {
	Active         bool   `json:"active"`
	TargetVersion  string `json:"targetVersion,omitempty"`
	Stage          string `json:"stage,omitempty"`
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
	FixedSource string             `json:"fixedSource,omitempty"`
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
	Core        coreEngineStatus   `json:"core"`
	Remote      remoteAssistStatus `json:"remote"`
	Profiles    ProfilesSnapshot   `json:"profiles"`
}

type trayCallbacks struct {
	RemoteGuard            *remoteGuard
	ConsoleLogin        *consoleLogin
	LocalWebOrigin      string
	DefaultLoginAvailable bool
	AutoOpenPanel       bool
	NeedsEnroll         func() bool
	OnEnroll            enrollFunc
	OnUseLocal          func() error
	OnLoginEnroll       func(req loginEnrollRequest) (loginEnrollResult, error)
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
	OnCompareDataUpstream func(context.Context) (geoComparison, error)
	OnApplyCoreUpdate   func()
	OnApplyDataUpdate   func() // 只更新分流数据，内核不重启；与 panel_server.go 里的字段保持一致
	OnSetAutoCoreUpdate func(enabled bool)
	OnSetDomesticDirect func(enabled bool) error
	OnScheduleCoreUpdate func(enabled bool) error
	OnToggleSysProxy    func()
	OnToggleTUN         func()
	OnToggleAllowLAN    func()
	GetConnections      func() ([]byte, error)
	SampleLanes         func(context.Context, *laneSampler) *laneSnapshot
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

func readLocalMeshState() trayMeshState { return trayMeshState{} }

func updateTraySpeed(_, _ int64) {}

func updateTrayNodeDelays(_ map[string]int) {}

func updateTrayFastNodeDelays(_ map[string]int) {}

func updateTrayFastState(_, _ string, _ []trayRouteItem) {}

type traySpeedProgress struct {
	Done  int `json:"done"`
	Total int `json:"total"`
}

func beginTraySpeedtest(_ string, _ []string) (uint64, bool) { return 1, true }

func markTrayNodeTested(_ string, _ uint64, _ string, _ int) {}

func endTraySpeedtest(_ string, _ uint64) {}

func trayTaskStart(_, _, _, _ string) {}

func trayTaskFinish(_, _ string, _ error) {}

func summarizeTrayRoutesResult(_ bool) string { return "" }

func summarizeTrayCurrentResult(_ bool) string { return "" }

func summarizeTraySubResult(_ string, _ int) string { return "" }

func updateTrayState(_ trayState) {}

func snapshotTrayState() trayState { return trayState{} }

func showTrayPanel() {}

func stopTray() {}

func openURLInBrowser(_ string) {}

func openRemoteViewerWindow(_, _ string) {}

func openRemoteDeskWindow(_, _ string) {}

func setRemoteDeskTitle(_ string) {}

func closeRemoteDeskWindow() {}

func setMainWindowMode(_ string) {}

func setWindowDarkTheme(_ string) {}

func localPanelOrigin() string { return "" }

func syncMacAppBundleMetadata(_, _ string, _ bool) bool { return false }

func showMacPermDragHelper(_, _ string) {}
func hideMacPermDragHelper()           {}

func runWithTray(_ context.Context, _ context.CancelFunc, _ bool, _ string, _ trayCallbacks, worker func()) {
	worker()
}
