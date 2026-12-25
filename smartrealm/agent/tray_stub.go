//go:build !darwin && !windows

package main

import "context"

type trayRouteItem struct {
	Name     string `json:"name"`
	Provider string `json:"provider"`
	DelayMs  int    `json:"delayMs"`
	Active   bool   `json:"active"`
}

type trayMeshPeer struct {
	Name          string `json:"name"`
	IP            string `json:"ip"`
	OS            string `json:"os"`
	Online        bool   `json:"online"`
	Self          bool   `json:"self"`
	LinkType      string `json:"linkType"`
	DeviceID      string `json:"deviceId,omitempty"`
	RemoteRunning bool   `json:"remoteRunning,omitempty"`
	RemoteURL     string `json:"remoteUrl,omitempty"`
}

type trayMeshState struct {
	Mode        string         `json:"mode,omitempty"`
	Installed   bool           `json:"installed"`
	Running     bool           `json:"running"`
	Connecting  bool           `json:"connecting,omitempty"`
	State       string         `json:"state"`
	SelfName    string         `json:"selfName"`
	SelfIP      string         `json:"selfIP"`
	OnlineCount int            `json:"onlineCount"`
	TotalCount  int            `json:"totalCount"`
	Peers       []trayMeshPeer `json:"peers"`
	LastError   string         `json:"lastError,omitempty"`
}

type trayState struct {
	NeedsEnroll bool               `json:"needsEnroll,omitempty"`
	HideMenuBar bool               `json:"hideMenuBar,omitempty"`
	Online      bool               `json:"online"`
	Version     string             `json:"version"`
	Node      string             `json:"node"`
	Fixed     string             `json:"fixed"`
	DelayMs   int                `json:"delayMs"`
	LossPct   int                `json:"lossPct"`
	JitterMs  int                `json:"jitterMs"`
	DownMbps  float64            `json:"downMbps"`
	ExitIP    string             `json:"exitIP"`
	ServerURL string             `json:"serverURL"`
	UpSpeed   int64              `json:"upSpeed"`
	DownSpeed int64              `json:"downSpeed"`
	Routes    []trayRouteItem    `json:"routes"`
	Mesh      trayMeshState      `json:"mesh"`
	Core      coreEngineStatus   `json:"core"`
	Remote    remoteAssistStatus `json:"remote"`
}

type trayCallbacks struct {
	AutoOpenPanel       bool
	HideMenuBar         bool
	NeedsEnroll         func() bool
	OnEnroll            func(token, label, server string) error
	OnMeasure           func()
	OnAll               func()
	OnSelect            func(node string)
	OnAuto              func()
	OnQuit              func()
	OnStartCore         func()
	OnStopCore          func()
	OnMigrateCore       func()
	OnToggleSysProxy    func()
	OnToggleTUN         func()
	OnRefreshSub        func()
	GetCoreStatus       func() coreEngineStatus
	OnStartMesh         func()
	OnStopMesh          func()
	GetBuiltinMeshState func() (trayMeshState, bool)
	OnStartRemote       func()
	OnStopRemote        func()
	OnGrantRemote       func(pane string)
	OnCheckRemotePerm   func()
	GetRemoteStatus     func() remoteAssistStatus
	EnrichMeshPeers     func(peers []trayMeshPeer) []trayMeshPeer
	OnConnectRemote     func(deviceID, meshIP, rawURL, deviceName string) error
	OnSetMenuBarVisible func(visible bool)
	GetHideMenuBar      func() bool
}

func readLocalMeshState() trayMeshState { return trayMeshState{} }

func updateTraySpeed(_, _ int64) {}

func updateTrayNodeDelays(_ map[string]int) {}

func trayTaskStart(_, _, _, _ string) {}

func trayTaskFinish(_, _ string, _ error) {}

func updateTrayState(_ trayState) {}

func showTrayPanel() {}

func stopTray() {}

func openURLInBrowser(_ string) {}

func openRemoteViewerWindow(_, _ string) {}

func setMenuBarVisible(_ bool) {}

func runWithTray(_ context.Context, _ context.CancelFunc, _ bool, _ string, _ trayCallbacks, worker func()) {
	worker()
}
