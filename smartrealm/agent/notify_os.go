package main

import (
	"context"
	"log"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"time"
)

var (
	nativeNotifyMu   sync.RWMutex
	nativeNotifyHook func(title, body string) bool
)

func setNativeNotifyHook(fn func(title, body string) bool) {
	nativeNotifyMu.Lock()
	nativeNotifyHook = fn
	nativeNotifyMu.Unlock()
}

// notifyOS shows a native, non-intrusive desktop notification using the platform's
// native notification API (macOS NSUserNotificationCenter with app icon, Windows Shell_NotifyIconW,
// Linux notify-send) while honoring the user's desktop notification toggle.
func notifyOS(title, body string) {
	if !isDesktopNotifyEnabled() {
		return
	}
	title = sanitizeNotifyText(title, 64)
	body = sanitizeNotifyText(body, 180)
	if title == "" || body == "" {
		return
	}

	nativeNotifyMu.RLock()
	hook := nativeNotifyHook
	nativeNotifyMu.RUnlock()
	if hook != nil && hook(title, body) {
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		script := `display notification "` + escapeAppleScript(body) + `" with title "` + escapeAppleScript(title) + `" sound name "Glass"`
		cmd = exec.CommandContext(ctx, "osascript", "-e", script)
	case "linux":
		if _, err := exec.LookPath("notify-send"); err != nil {
			return
		}
		cmd = exec.CommandContext(ctx, "notify-send", title, body)
	default:
		return
	}
	if err := cmd.Run(); err != nil {
		log.Printf("desktop notification skipped: %v", err)
	}
}

func sanitizeNotifyText(s string, maxRunes int) string {
	s = strings.ReplaceAll(s, "\r", " ")
	s = strings.ReplaceAll(s, "\n", " ")
	s = strings.TrimSpace(s)
	r := []rune(s)
	if len(r) > maxRunes {
		return string(r[:maxRunes])
	}
	return s
}

func escapeAppleScript(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `"`, `\"`)
	return s
}
