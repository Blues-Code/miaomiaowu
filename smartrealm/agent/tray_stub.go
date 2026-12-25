//go:build !darwin && !windows

package main

import "context"

type trayRouteItem struct {
	Name     string `json:"name"`
	Provider string `json:"provider"`
	DelayMs  int    `json:"delayMs"`
	Active   bool   `json:"active"`
}

type trayState struct {
	Online    bool             `json:"online"`
	Version   string           `json:"version"`
	Node      string           `json:"node"`
	Fixed     string           `json:"fixed"`
	DelayMs   int              `json:"delayMs"`
	LossPct   int              `json:"lossPct"`
	JitterMs  int              `json:"jitterMs"`
	DownMbps  float64          `json:"downMbps"`
	ExitIP    string           `json:"exitIP"`
	ServerURL string           `json:"serverURL"`
	UpSpeed   int64            `json:"upSpeed"`
	DownSpeed int64            `json:"downSpeed"`
	Routes    []trayRouteItem  `json:"routes"`
	Core      coreEngineStatus `json:"core"`
}

type trayCallbacks struct {
	OnMeasure        func()
	OnAll            func()
	OnSelect         func(node string)
	OnAuto           func()
	OnQuit           func()
	OnStartCore      func()
	OnStopCore       func()
	OnMigrateCore    func()
	OnToggleSysProxy func()
	OnToggleTUN      func()
	OnRefreshSub     func()
	GetCoreStatus    func() coreEngineStatus
}

func updateTraySpeed(_, _ int64) {}

func updateTrayNodeDelays(_ map[string]int) {}

func trayTaskStart(_, _, _, _ string) {}

func trayTaskFinish(_, _ string, _ error) {}

func updateTrayState(_ trayState) {}

func stopTray() {}

func runWithTray(_ context.Context, _ context.CancelFunc, _ bool, _ string, _ trayCallbacks, worker func()) {
	worker()
}
