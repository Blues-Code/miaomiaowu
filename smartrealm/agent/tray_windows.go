//go:build windows

package main

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"fyne.io/systray"
)

var (
	winStatusItem  *systray.MenuItem
	winDetailItem  *systray.MenuItem
	winMeasureItem *systray.MenuItem
	winAllItem     *systray.MenuItem
	winAutoItem    *systray.MenuItem
)

func winAppProfileDir() string {
	if base, err := os.UserCacheDir(); err == nil && base != "" {
		dir := filepath.Join(base, "SmartRealm", "ui-profile")
		_ = os.MkdirAll(dir, 0o700)
		return dir
	}
	return ""
}

func openWindowsMiniPanel(panelURL string) {
	if panelURL == "" {
		return
	}
	args := []string{
		"--app=" + panelURL,
		"--window-size=1100,740",
		"--disable-features=msEdgeSidebarV2",
	}
	if prof := winAppProfileDir(); prof != "" {
		args = append(args, "--user-data-dir="+prof)
	}
	if err := exec.Command("msedge.exe", args...).Start(); err == nil {
		return
	}
	openURLInBrowser(panelURL)
}

func openRemoteViewerWindow(targetURL, _ string) {
	targetURL = strings.TrimSpace(targetURL)
	if targetURL == "" {
		return
	}
	args := []string{"--app=" + targetURL, "--window-size=1240,780"}
	if prof := winAppProfileDir(); prof != "" {
		args = append(args, "--user-data-dir="+prof)
	}
	if err := exec.Command("msedge.exe", args...).Start(); err == nil {
		return
	}
	openURLInBrowser(targetURL)
}

func setWinIcon(online bool) {
	trayMu.Lock()
	want := 0
	if online {
		want = 1
	}
	if trayIconOnline == want {
		trayMu.Unlock()
		return
	}
	trayIconOnline = want
	trayMu.Unlock()

	if online {
		systray.SetIcon(trayWinOnICO)
	} else {
		systray.SetIcon(trayWinOffICO)
	}
}

func updateWinMenu(st trayState) {
	if winStatusItem == nil {
		return
	}
	if st.Online {
		node := strings.TrimSpace(st.Node)
		if node == "" {
			node = "已连接"
		}
		winStatusItem.SetTitle("●  " + node)
		var parts []string
		if st.DelayMs > 0 {
			parts = append(parts, fmt.Sprintf("延迟 %d ms", st.DelayMs))
		}
		if st.ExitIP != "" {
			parts = append(parts, "出口 "+st.ExitIP)
		}
		if len(parts) > 0 {
			winDetailItem.SetTitle("    " + strings.Join(parts, "  ·  "))
		} else {
			winDetailItem.SetTitle("    链路已就绪")
		}
		if st.DelayMs > 0 {
			systray.SetTooltip(fmt.Sprintf("SmartRealm v%s · %s (%dms)", agentVersion, node, st.DelayMs))
		} else {
			systray.SetTooltip(fmt.Sprintf("SmartRealm v%s · %s", agentVersion, node))
		}
		winMeasureItem.Enable()
		winAllItem.Enable()
		winAutoItem.Enable()
	} else {
		winStatusItem.SetTitle("○  代理未开启")
		winDetailItem.SetTitle("    可一键启动内置代理（免 v2rayN）")
		systray.SetTooltip(fmt.Sprintf("SmartRealm v%s · 代理未开启", agentVersion))
		winMeasureItem.Disable()
		winAllItem.Disable()
		winAutoItem.Disable()
	}
}

func showTrayPanel() {
	trayMu.Lock()
	u := trayPanelURL
	trayMu.Unlock()
	if u != "" {
		go openWindowsMiniPanel(u)
	}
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

	panelURL, stopPanel := startLocalPanelServer(ctx, cancel, serverURL, cb)
	defer stopPanel()

	var workerOnce sync.Once
	startWorker := func() {
		workerOnce.Do(func() {
			go func() {
				worker()
				stopTray()
			}()
		})
	}

	onReady := func() {
		trayMu.Lock()
		trayIconOnline = -1
		trayMu.Unlock()
		setWinIcon(false)
		systray.SetTooltip(fmt.Sprintf("SmartRealm v%s", agentVersion))

		header := systray.AddMenuItem(fmt.Sprintf("SmartRealm · v%s", agentVersion), "自治链路监控与智能调度")
		header.Disable()

		statusItem := systray.AddMenuItem("○  检测本地代理…", "当前代理链路状态")
		statusItem.Disable()
		detailItem := systray.AddMenuItem("    正在连接 Mihomo", "当前实测延迟与出口 IP")
		detailItem.Disable()

		systray.AddSeparator()

		openPanel := systray.AddMenuItem("打开控制浮窗（节点快切 / 测速）", "打开 SmartRealm 桌面控制浮窗")
		startCoreItem := systray.AddMenuItem("启动内置代理（免 v2rayN）", "使用 SmartRealm 内置 Mihomo 内核一键联网")
		migrateCoreItem := systray.AddMenuItem("一键迁移至内置内核（脱离 v2rayN）", "自动拉取内置内核并平滑接管 v2rayN")
		stopCoreItem := systray.AddMenuItem("停止内置代理", "停止内置内核并还原系统代理")
		openWeb := systray.AddMenuItem("打开 Web 监控中心", "在浏览器中打开 SmartRealm 控制台")
		measureItem := systray.AddMenuItem("立即测当前线路", "立即实测当前代理延迟与出口 IP")
		measureItem.Disable()
		allItem := systray.AddMenuItem("全量节点测速", "并发测速所有候选节点")
		allItem.Disable()
		autoItem := systray.AddMenuItem("恢复自动择优", "取消手动锁定并恢复自动选路")
		autoItem.Disable()

		systray.AddSeparator()

		logItem := systray.AddMenuItem("查看运行日志", "打开本地探针运行日志")
		quitItem := systray.AddMenuItem("退出 SmartRealm", "停止后台监控并关闭托盘图标")

		trayMu.Lock()
		trayActive = true
		winStatusItem = statusItem
		winDetailItem = detailItem
		winMeasureItem = measureItem
		winAllItem = allItem
		winAutoItem = autoItem
		onTrayIconChange = setWinIcon
		onTrayMenuUpdate = updateWinMenu
		st := trayLastState
		trayMu.Unlock()
		updateWinMenu(st)

		if cb.AutoOpenPanel {
			go func() {
				time.Sleep(400 * time.Millisecond)
				openWindowsMiniPanel(panelURL)
			}()
		}

		startWorker()

		go func() {
			for {
				select {
				case <-ctx.Done():
					stopTray()
					return
				case <-openPanel.ClickedCh:
					go openWindowsMiniPanel(panelURL)
				case <-startCoreItem.ClickedCh:
					if cb.OnStartCore != nil {
						go cb.OnStartCore()
					}
				case <-migrateCoreItem.ClickedCh:
					if cb.OnMigrateCore != nil {
						go cb.OnMigrateCore()
					}
				case <-stopCoreItem.ClickedCh:
					if cb.OnStopCore != nil {
						go cb.OnStopCore()
					}
				case <-openWeb.ClickedCh:
					openURLInBrowser(serverURL)
				case <-measureItem.ClickedCh:
					if cb.OnMeasure != nil {
						go cb.OnMeasure()
					}
				case <-allItem.ClickedCh:
					if cb.OnAll != nil {
						go cb.OnAll()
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

	// Fallback: if systray fails to initialize (e.g. non-interactive Session 0),
	// still run the telemetry/control worker so the device never stays permanently offline.
	go func() {
		select {
		case <-ctx.Done():
			return
		case <-time.After(3 * time.Second):
			startWorker()
		}
	}()

	systray.Run(onReady, onExit)
}
