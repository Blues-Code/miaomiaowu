package main

import (
	"context"
	"log"
	"os/exec"
	"runtime"
	"strings"
	"time"
)

// notifyOS shows a native, non-intrusive desktop notification when the user's
// SmartRealm subscription changes on the server so they can refresh their VPN client.
func notifyOS(title, body string) {
	title = sanitizeNotifyText(title, 64)
	body = sanitizeNotifyText(body, 180)
	if title == "" || body == "" {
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
	case "windows":
		ps := `Add-Type -AssemblyName System.Windows.Forms; $n = New-Object System.Windows.Forms.NotifyIcon; $n.Icon = [System.Drawing.SystemIcons]::Information; $n.Visible = $true; $n.ShowBalloonTip(6000, '` + escapePS(title) + `', '` + escapePS(body) + `', [System.Windows.Forms.ToolTipIcon]::Info); Start-Sleep -Seconds 6; $n.Dispose()`
		cmd = exec.CommandContext(ctx, "powershell", "-NoProfile", "-WindowStyle", "Hidden", "-Command", ps)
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

func escapePS(s string) string {
	return strings.ReplaceAll(s, `'`, `''`)
}
