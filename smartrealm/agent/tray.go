//go:build darwin || windows

package main

import (
	"context"
	_ "embed"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"

	"fyne.io/systray"
)

//go:embed icons/tray_mac.png
var trayMacPNG []byte

//go:embed icons/tray_win.ico
var trayWinICO []byte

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

var (
	trayMu          sync.Mutex
	trayActive      bool
	trayStatusItem  *systray.MenuItem
	trayExitItem    *systray.MenuItem
	trayMeasureItem *systray.MenuItem
	trayAutoItem    *systray.MenuItem
	trayLastState   trayState
)

func openURLInBrowser(u string) {
	u = strings.TrimSpace(u)
	if u == "" {
		return
	}
	if runtime.GOOS == "darwin" {
		_ = exec.Command("open", u).Start()
	} else if runtime.GOOS == "windows" {
		_ = exec.Command("rundll32", "url.dll,FileProtocolHandler", u).Start()
	}
}

func openAgentLogFile() {
	home, err := os.UserHomeDir()
	if err != nil {
		return
	}
	logPath := filepath.Join(home, ".smartrealm-agent", "agent.log")
	if runtime.GOOS == "darwin" {
		_ = exec.Command("open", logPath).Start()
	} else if runtime.GOOS == "windows" {
		_ = exec.Command("notepad.exe", logPath).Start()
	}
}

func applyTrayStateLocked(st trayState) {
	trayLastState = st
	if !trayActive || trayStatusItem == nil {
		return
	}
	if st.Online {
		node := strings.TrimSpace(st.Node)
		if node == "" {
			node = "已连接"
		}
		if st.DelayMs > 0 {
			trayStatusItem.SetTitle(fmt.Sprintf("● 在线 · %s · %dms", node, st.DelayMs))
			systray.SetTooltip(fmt.Sprintf("SmartRealm v%s · %s (%dms)", agentVersion, node, st.DelayMs))
		} else {
			trayStatusItem.SetTitle(fmt.Sprintf("● 在线 · %s", node))
			systray.SetTooltip(fmt.Sprintf("SmartRealm v%s · %s", agentVersion, node))
		}
		if st.ExitIP != "" {
			trayExitItem.SetTitle("固定出口：" + st.ExitIP)
		} else {
			trayExitItem.SetTitle("固定出口：检测中…")
		}
		trayMeasureItem.Enable()
		trayAutoItem.Enable()
	} else {
		trayStatusItem.SetTitle("○ 待机 · 等待 v2rayN / Mihomo 启动")
		trayExitItem.SetTitle("固定出口：未连接代理")
		systray.SetTooltip(fmt.Sprintf("SmartRealm v%s · 待机中", agentVersion))
		trayMeasureItem.Disable()
		trayAutoItem.Disable()
	}
}

func updateTrayState(st trayState) {
	trayMu.Lock()
	defer trayMu.Unlock()
	applyTrayStateLocked(st)
}

func stopTray() {
	trayMu.Lock()
	active := trayActive
	trayActive = false
	trayMu.Unlock()
	if active {
		systray.Quit()
	}
}

func runWithTray(ctx context.Context, cancel context.CancelFunc, headless bool, serverURL string, cb trayCallbacks, worker func()) {
	if headless {
		worker()
		return
	}
	runtime.LockOSThread()
	onReady := func() {
		if runtime.GOOS == "darwin" {
			systray.SetTemplateIcon(trayMacPNG, trayMacPNG)
		} else {
			systray.SetIcon(trayWinICO)
		}
		systray.SetTooltip(fmt.Sprintf("SmartRealm 探针 v%s", agentVersion))

		header := systray.AddMenuItem(fmt.Sprintf("SmartRealm 探针 v%s", agentVersion), "自治链路监控与智能调度")
		header.Disable()

		statusItem := systray.AddMenuItem("○ 待机 · 正在检测本地代理…", "当前代理链路状态")
		statusItem.Disable()

		exitItem := systray.AddMenuItem("固定出口：检测中…", "当前实测出口 IP")
		exitItem.Disable()

		systray.AddSeparator()

		openWeb := systray.AddMenuItem("打开监控控制台 (Web)", "在浏览器中打开 SmartRealm 控制台")
		measureItem := systray.AddMenuItem("立即测当前线路", "立即实测当前代理延迟与出口 IP")
		measureItem.Disable()
		autoItem := systray.AddMenuItem("恢复自动择优", "取消手动锁定并恢复自动选路")
		autoItem.Disable()
		logItem := systray.AddMenuItem("查看运行日志", "打开本地探针运行日志")

		systray.AddSeparator()

		quitItem := systray.AddMenuItem("退出 SmartRealm 探针", "停止后台监控并关闭托盘图标")

		trayMu.Lock()
		trayActive = true
		trayStatusItem = statusItem
		trayExitItem = exitItem
		trayMeasureItem = measureItem
		trayAutoItem = autoItem
		applyTrayStateLocked(trayLastState)
		trayMu.Unlock()

		// Start the agent worker in background goroutine while systray owns the OS main thread
		go func() {
			worker()
			stopTray()
		}()

		go func() {
			for {
				select {
				case <-ctx.Done():
					stopTray()
					return
				case <-openWeb.ClickedCh:
					openURLInBrowser(serverURL)
				case <-measureItem.ClickedCh:
					if cb.OnMeasure != nil {
						go cb.OnMeasure()
					}
				case <-autoItem.ClickedCh:
					if cb.OnAuto != nil {
						go cb.OnAuto()
					}
				case <-logItem.ClickedCh:
					go openAgentLogFile()
				case <-quitItem.ClickedCh:
					if cb.OnQuit != nil {
						cb.OnQuit()
					}
					cancel()
					stopTray()
					return
				}
			}
		}()
	}

	onExit := func() {
		trayMu.Lock()
		trayActive = false
		trayMu.Unlock()
		cancel()
	}

	systray.Run(onReady, onExit)
}
