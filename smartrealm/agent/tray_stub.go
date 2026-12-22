//go:build !darwin && !windows

package main

import "context"

type trayState struct {
	Online    bool
	Node      string
	DelayMs   int
	ExitIP    string
	ServerURL string
}

type trayCallbacks struct {
	OnMeasure func()
	OnAuto    func()
	OnQuit    func()
}

func updateTrayState(_ trayState) {}

func stopTray() {}

func runWithTray(_ context.Context, _ context.CancelFunc, _ bool, _ string, _ trayCallbacks, worker func()) {
	worker()
}
