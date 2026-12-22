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

//go:embed icons/tray_mac_on.png
var trayMacOnPNG []byte

//go:embed icons/tray_mac_off.png
var trayMacOffPNG []byte

//go:embed icons/tray_win_on.ico
var trayWinOnICO []byte

//go:embed icons/tray_win_off.ico
var trayWinOffICO []byte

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
	trayIconOnline  = -1
	trayStatusItem  *systray.MenuItem
	trayExitItem    *systray.MenuItem
	trayMeasureItem *systray.MenuItem
	trayAutoItem    *systray.MenuItem
	trayLastState   trayState
)

func setTrayIconLocked(online bool) {
	want := 0
	if online {
		want = 1
	}
	if trayIconOnline == want {
		return
	}
	trayIconOnline = want
	if runtime.GOOS == "darwin" {
		if online {
			systray.SetIcon(trayMacOnPNG)
		} else {
			systray.SetIcon(trayMacOffPNG)
		}
	} else {
		if online {
			systray.SetIcon(trayWinOnICO)
		} else {
			systray.SetIcon(trayWinOffICO)
		}
	}
}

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
	setTrayIconLocked(st.Online)
	if st.Online {
		node := strings.TrimSpace(st.Node)
		if node == "" {
			node = "已连接"
		}
		trayStatusItem.SetTitle("●  " + node)
		var detailParts []string
		if st.DelayMs > 0 {
			detailParts = append(detailParts, fmt.Sprintf("延迟 %d ms", st.DelayMs))
		}
		if st.ExitIP != "" {
			detailParts = append(detailParts, "出口 "+st.ExitIP)
		}
		if len(detailParts) > 0 {
			trayExitItem.SetTitle("    " + strings.Join(detailParts, "  ·  "))
		} else {
			trayExitItem.SetTitle("    链路已就绪")
		}
		if st.DelayMs > 0 {
			systray.SetTooltip(fmt.Sprintf("SmartRealm v%s · %s (%dms)", agentVersion, node, st.DelayMs))
		} else {
			systray.SetTooltip(fmt.Sprintf("SmartRealm v%s · %s", agentVersion, node))
		}
		trayMeasureItem.Enable()
		trayAutoItem.Enable()
	} else {
		trayStatusItem.SetTitle("○  待机中")
		trayExitItem.SetTitle("    等待 v2rayN / Mihomo 启动")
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
		trayMu.Lock()
		trayIconOnline = -1
		setTrayIconLocked(false)
		trayMu.Unlock()
		systray.SetTooltip(fmt.Sprintf("SmartRealm v%s", agentVersion))

		header := systray.AddMenuItem(fmt.Sprintf("SmartRealm · v%s", agentVersion), "自治链路监控与智能调度")
		header.Disable()

		statusItem := systray.AddMenuItem("○  检测本地代理…", "当前代理链路状态")
		statusItem.Disable()

		exitItem := systray.AddMenuItem("    正在连接 Mihomo", "当前实测延迟与出口 IP")
		exitItem.Disable()

		systray.AddSeparator()

		openWeb := systray.AddMenuItem("打开监控控制台", "在浏览器中打开 SmartRealm 控制台")
		measureItem := systray.AddMenuItem("立即测当前线路", "立即实测当前代理延迟与出口 IP")
		measureItem.Disable()
		autoItem := systray.AddMenuItem("恢复自动择优", "取消手动锁定并恢复自动选路")
		autoItem.Disable()

		systray.AddSeparator()

		logItem := systray.AddMenuItem("查看运行日志", "打开本地探针运行日志")
		quitItem := systray.AddMenuItem("退出 SmartRealm", "停止后台监控并关闭托盘图标")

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
