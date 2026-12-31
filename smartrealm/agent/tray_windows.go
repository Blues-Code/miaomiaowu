//go:build windows

package main

import (
	"context"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"fyne.io/systray"
	webview2 "github.com/jchv/go-webview2"
)

var (
	winStatusItem  *systray.MenuItem
	winDetailItem  *systray.MenuItem
	winMeasureItem *systray.MenuItem
	winAllItem     *systray.MenuItem
	winAutoItem    *systray.MenuItem
)

var (
	winUser32               = syscall.NewLazyDLL("user32.dll")
	winOle32                = syscall.NewLazyDLL("ole32.dll")
	winDwmapi               = syscall.NewLazyDLL("dwmapi.dll")
	procShowWindow          = winUser32.NewProc("ShowWindow")
	procSetForegroundWindow = winUser32.NewProc("SetForegroundWindow")
	procSendMessageW        = winUser32.NewProc("SendMessageW")
	procLoadImageW          = winUser32.NewProc("LoadImageW")
	procGetWindowLongW      = winUser32.NewProc("GetWindowLongW")
	procSetWindowLongW      = winUser32.NewProc("SetWindowLongW")
	procGetWindowRect       = winUser32.NewProc("GetWindowRect")
	procSetWindowPos        = winUser32.NewProc("SetWindowPos")
	procMonitorFromWindow   = winUser32.NewProc("MonitorFromWindow")
	procGetMonitorInfoW     = winUser32.NewProc("GetMonitorInfoW")
	procSetWindowTextW      = winUser32.NewProc("SetWindowTextW")
	procPostMessageW        = winUser32.NewProc("PostMessageW")
	procGetDpiForSystem     = winUser32.NewProc("GetDpiForSystem")
	procIsIconic            = winUser32.NewProc("IsIconic")
	procIsWindow            = winUser32.NewProc("IsWindow")
	procGetWindowPlacement  = winUser32.NewProc("GetWindowPlacement")
	procSetWindowPlacement  = winUser32.NewProc("SetWindowPlacement")
	procSystemParametersW   = winUser32.NewProc("SystemParametersInfoW")
	procOleInitialize       = winOle32.NewProc("OleInitialize")
	procOleUninitialize     = winOle32.NewProc("OleUninitialize")
	procDwmSetWindowAttr    = winDwmapi.NewProc("DwmSetWindowAttribute")
	winIconOnce             sync.Once
	winIconSmall            uintptr
	winIconBig              uintptr

	winPanelMu        sync.Mutex
	winPanelWV        webview2.WebView
	winPanelHWND      uintptr
	winPanelOpening   bool
	winRemoteWV       webview2.WebView
	winRemoteHWND     uintptr
	winRemoteOpening  bool
	winViewerHWNDs    = map[uintptr]struct{}{}
	winCurrentTheme   string
	winFullscreen     bool
	winFSScopeHWND    uintptr
	winSavedStyle     uintptr
	winSavedPlacement winWindowPlacement
	winHasSavedPlace  bool
	winSavedRect      winRect
	winWasMaximized   bool
)

type winRect struct {
	Left, Top, Right, Bottom int32
}

type winWindowPlacement struct {
	Length           uint32
	Flags            uint32
	ShowCmd          uint32
	PtMinPosition    winPOINT
	PtMaxPosition    winPOINT
	RcNormalPosition winRect
}

type winMonitorInfo struct {
	CbSize    uint32
	RcMonitor winRect
	RcWork    winRect
	DwFlags   uint32
}

func scaleWinDIPSize(logicalW, logicalH int) (int, int) {
	dpi := 96
	if procGetDpiForSystem.Find() == nil {
		if v, _, _ := procGetDpiForSystem.Call(); v >= 96 && v <= 480 {
			dpi = int(v)
		}
	}
	w := logicalW * dpi / 96
	h := logicalH * dpi / 96
	const spiGetWorkArea = 0x0030
	var work winRect
	if ok, _, _ := procSystemParametersW.Call(spiGetWorkArea, 0, uintptr(unsafe.Pointer(&work)), 0); ok != 0 {
		maxW := int(float64(work.Right-work.Left) * 0.92)
		maxH := int(float64(work.Bottom-work.Top) * 0.92)
		if maxW >= 640 && w > maxW {
			w = maxW
		}
		if maxH >= 480 && h > maxH {
			h = maxH
		}
	}
	return w, h
}

func applyDarkTitleBarToHWND(hwnd uintptr, dark bool) {
	if hwnd == 0 || procDwmSetWindowAttr.Find() != nil {
		return
	}
	var val int32
	if dark {
		val = 1
	}
	// DWMWA_USE_IMMERSIVE_DARK_MODE: 20 on Win11 / Win10 20H1+, fallback 19 on Win10 1903-1909
	hr, _, _ := procDwmSetWindowAttr.Call(hwnd, 20, uintptr(unsafe.Pointer(&val)), unsafe.Sizeof(val))
	if int32(hr) < 0 {
		procDwmSetWindowAttr.Call(hwnd, 19, uintptr(unsafe.Pointer(&val)), unsafe.Sizeof(val))
	}
}

func setWindowDarkTheme(theme string) {
	t := strings.ToLower(strings.TrimSpace(theme))
	dark := t == "dark"
	winPanelMu.Lock()
	winCurrentTheme = t
	pHWND := winPanelHWND
	rHWND := winRemoteHWND
	var extras []uintptr
	for h := range winViewerHWNDs {
		extras = append(extras, h)
	}
	winPanelMu.Unlock()
	applyDarkTitleBarToHWND(pHWND, dark)
	applyDarkTitleBarToHWND(rHWND, dark)
	for _, h := range extras {
		applyDarkTitleBarToHWND(h, dark)
	}
}

func isWinFullscreenOrGone(h uintptr) bool {
	if h == 0 {
		return true
	}
	if ok, _, _ := procIsWindow.Call(h); ok == 0 {
		return true
	}
	winPanelMu.Lock()
	fs := winFullscreen && winFSScopeHWND == h
	winPanelMu.Unlock()
	return fs
}

func setMainWindowMode(mode string) {
	winPanelMu.Lock()
	m := strings.TrimSpace(mode)
	hwnd := winPanelHWND
	if m == "remoteFullscreen" && winRemoteHWND != 0 {
		hwnd = winRemoteHWND
		m = "toggleFullscreen"
	}
	if hwnd == 0 {
		winPanelMu.Unlock()
		return
	}
	const (
		swMaximize         = 3
		swRestore          = 9
		gwlStyle           = ^uintptr(15) // -16
		wsOverlappedWindow = 0x00CF0000
		wsMaximized        = 0x01000000
		monitorDefaultNear = 2
		swpNoSize          = 0x0001
		swpNoMove          = 0x0002
		swpNoZOrder        = 0x0004
		swpFrameChanged    = 0x0020
		swpNoOwnerZOrder   = 0x0200
		swpShowWindow      = 0x0040
	)
	exitFS := func() {
		if !winFullscreen {
			return
		}
		target := winFSScopeHWND
		if target == 0 {
			target = hwnd
		}
		winFullscreen = false
		winFSScopeHWND = 0
		if winSavedStyle != 0 {
			procSetWindowLongW.Call(target, gwlStyle, winSavedStyle)
		}
		if winHasSavedPlace {
			winSavedPlacement.Length = uint32(unsafe.Sizeof(winSavedPlacement))
			procSetWindowPlacement.Call(target, uintptr(unsafe.Pointer(&winSavedPlacement)))
			procSetWindowPos.Call(target, 0, 0, 0, 0, 0, swpNoMove|swpNoSize|swpNoZOrder|swpNoOwnerZOrder|swpFrameChanged)
			winHasSavedPlace = false
			return
		}
		w := winSavedRect.Right - winSavedRect.Left
		h := winSavedRect.Bottom - winSavedRect.Top
		if w > 100 && h > 100 {
			procSetWindowPos.Call(target, 0,
				uintptr(winSavedRect.Left), uintptr(winSavedRect.Top),
				uintptr(w), uintptr(h),
				swpFrameChanged|swpNoOwnerZOrder|swpShowWindow)
		}
		if winWasMaximized {
			procShowWindow.Call(target, swMaximize)
		}
	}
	switch m {
	case "enterRemote":
		if !winFullscreen {
			var cur winRect
			procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&cur)))
			mon, _, _ := procMonitorFromWindow.Call(hwnd, monitorDefaultNear)
			var mi winMonitorInfo
			mi.CbSize = uint32(unsafe.Sizeof(mi))
			ok, _, _ := procGetMonitorInfoW.Call(mon, uintptr(unsafe.Pointer(&mi)))
			if ok != 0 && cur.Right > cur.Left && cur.Bottom > cur.Top {
				dst := mi.RcWork
				go func(h uintptr, s, d winRect) {
					const steps = 10
					for i := 1; i <= steps; i++ {
						if isWinFullscreenOrGone(h) {
							return
						}
						t := float64(i) / float64(steps)
						ease := 1 - (1-t)*(1-t)*(1-t)
						l := s.Left + int32(float64(d.Left-s.Left)*ease)
						tp := s.Top + int32(float64(d.Top-s.Top)*ease)
						r := s.Right + int32(float64(d.Right-s.Right)*ease)
						b := s.Bottom + int32(float64(d.Bottom-s.Bottom)*ease)
						procSetWindowPos.Call(h, 0, uintptr(l), uintptr(tp), uintptr(r-l), uintptr(b-tp), swpNoOwnerZOrder|swpShowWindow)
						time.Sleep(16 * time.Millisecond)
					}
					if !isWinFullscreenOrGone(h) {
						procShowWindow.Call(h, swMaximize)
					}
				}(hwnd, cur, dst)
			} else {
				procShowWindow.Call(hwnd, swMaximize)
			}
		}
	case "exitRemote":
		exitFS()
		procShowWindow.Call(hwnd, swRestore)
	case "toggleFullscreen":
		if winFullscreen {
			exitFS()
		} else {
			style, _, _ := procGetWindowLongW.Call(hwnd, gwlStyle)
			winSavedStyle = style
			winWasMaximized = (style & wsMaximized) != 0
			winSavedPlacement = winWindowPlacement{Length: uint32(unsafe.Sizeof(winWindowPlacement{}))}
			okPlace, _, _ := procGetWindowPlacement.Call(hwnd, uintptr(unsafe.Pointer(&winSavedPlacement)))
			winHasSavedPlace = okPlace != 0
			procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&winSavedRect)))
			mon, _, _ := procMonitorFromWindow.Call(hwnd, monitorDefaultNear)
			var mi winMonitorInfo
			mi.CbSize = uint32(unsafe.Sizeof(mi))
			ok, _, _ := procGetMonitorInfoW.Call(mon, uintptr(unsafe.Pointer(&mi)))
			if ok != 0 {
				winFullscreen = true
				winFSScopeHWND = hwnd
				procSetWindowLongW.Call(hwnd, gwlStyle, style & ^uintptr(wsOverlappedWindow|wsMaximized))
				w := mi.RcMonitor.Right - mi.RcMonitor.Left
				h := mi.RcMonitor.Bottom - mi.RcMonitor.Top
				procSetWindowPos.Call(hwnd, 0,
					uintptr(mi.RcMonitor.Left), uintptr(mi.RcMonitor.Top),
					uintptr(w), uintptr(h),
					swpFrameChanged|swpNoOwnerZOrder|swpShowWindow)
			} else {
				procShowWindow.Call(hwnd, swMaximize)
			}
		}
	}
	winPanelMu.Unlock()
}

func openRemoteDeskWindow(urlStr, title string) {
	urlStr = strings.TrimSpace(urlStr)
	if urlStr == "" {
		return
	}
	if strings.TrimSpace(title) == "" {
		title = "灵域 远程桌面"
	}
	winPanelMu.Lock()
	if winRemoteWV != nil && winRemoteHWND != 0 {
		hwnd := winRemoteHWND
		winPanelMu.Unlock()
		if p, err := syscall.UTF16PtrFromString(title); err == nil {
			procSetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(p)))
		}
		if iconic, _, _ := procIsIconic.Call(hwnd); iconic != 0 {
			const swRestore = 9
			procShowWindow.Call(hwnd, swRestore)
		}
		procSetForegroundWindow.Call(hwnd)
		return
	}
	if winRemoteOpening {
		winPanelMu.Unlock()
		return
	}
	winRemoteOpening = true
	darkTheme := winCurrentTheme == "dark"
	winPanelMu.Unlock()

	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		// WebView2 & OLE Drag-and-Drop / IFileOpenDialog require STA OleInitialize on this UI thread.
		if hr, _, _ := procOleInitialize.Call(0); int32(hr) >= 0 {
			defer procOleUninitialize.Call()
		}
		initW, initH := scaleWinDIPSize(1280, 800)
		minW, minH := scaleWinDIPSize(860, 560)
		wv := webview2.NewWithOptions(webview2.WebViewOptions{
			Debug:     false,
			DataPath:  winAppProfileDir(),
			AutoFocus: true,
			WindowOptions: webview2.WindowOptions{
				Title:  title,
				Width:  uint(initW),
				Height: uint(initH),
				IconId: 1,
				Center: true,
			},
		})
		if wv == nil {
			winPanelMu.Lock()
			winRemoteOpening = false
			winPanelMu.Unlock()
			openEdgeAppFallback(urlStr, initW, initH)
			return
		}
		hwnd := uintptr(wv.Window())
		applyIconToHWND(hwnd)
		applyDarkTitleBarToHWND(hwnd, darkTheme)
		wv.SetSize(minW, minH, webview2.HintMin)

		winPanelMu.Lock()
		winRemoteWV = wv
		winRemoteHWND = hwnd
		winRemoteOpening = false
		winPanelMu.Unlock()

		// Smooth 4-corner expand toward work area
		go func(h uintptr) {
			time.Sleep(80 * time.Millisecond)
			if isWinFullscreenOrGone(h) {
				return
			}
			const (
				monitorDefaultNear = 2
				swpNoOwnerZOrder   = 0x0200
				swpShowWindow      = 0x0040
				swMaximize         = 3
			)
			var cur winRect
			procGetWindowRect.Call(h, uintptr(unsafe.Pointer(&cur)))
			mon, _, _ := procMonitorFromWindow.Call(h, monitorDefaultNear)
			var mi winMonitorInfo
			mi.CbSize = uint32(unsafe.Sizeof(mi))
			if ok, _, _ := procGetMonitorInfoW.Call(mon, uintptr(unsafe.Pointer(&mi))); ok != 0 && cur.Right > cur.Left {
				dst := mi.RcWork
				for i := 1; i <= 10; i++ {
					if isWinFullscreenOrGone(h) {
						return
					}
					t := float64(i) / 10.0
					ease := 1 - (1-t)*(1-t)*(1-t)
					l := cur.Left + int32(float64(dst.Left-cur.Left)*ease)
					tp := cur.Top + int32(float64(dst.Top-cur.Top)*ease)
					r := cur.Right + int32(float64(dst.Right-cur.Right)*ease)
					b := cur.Bottom + int32(float64(dst.Bottom-cur.Bottom)*ease)
					procSetWindowPos.Call(h, 0, uintptr(l), uintptr(tp), uintptr(r-l), uintptr(b-tp), swpNoOwnerZOrder|swpShowWindow)
					time.Sleep(15 * time.Millisecond)
				}
				if !isWinFullscreenOrGone(h) {
					procShowWindow.Call(h, swMaximize)
				}
			}
		}(hwnd)

		wv.Navigate(urlStr)
		wv.Run()
		wv.Destroy()

		winPanelMu.Lock()
		if winRemoteWV == wv {
			winRemoteWV = nil
			winRemoteHWND = 0
		}
		if winFSScopeHWND == hwnd {
			winFullscreen = false
			winFSScopeHWND = 0
			winHasSavedPlace = false
		}
		winPanelMu.Unlock()
		clearAllRemoteDeskSessionsAndNotify()
	}()
}

func setRemoteDeskTitle(title string) {
	winPanelMu.Lock()
	hwnd := winRemoteHWND
	winPanelMu.Unlock()
	if hwnd != 0 && strings.TrimSpace(title) != "" {
		if p, err := syscall.UTF16PtrFromString(strings.TrimSpace(title)); err == nil {
			procSetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(p)))
		}
	}
}

func closeRemoteDeskWindow() {
	winPanelMu.Lock()
	hwnd := winRemoteHWND
	winPanelMu.Unlock()
	if hwnd != 0 {
		const wmClose = 0x0010
		procPostMessageW.Call(hwnd, wmClose, 0, 0)
	}
}

func winAppProfileDir() string {
	if base, err := os.UserCacheDir(); err == nil && base != "" {
		dir := filepath.Join(base, "SmartRealm", "webview2")
		_ = os.MkdirAll(dir, 0o700)
		return dir
	}
	return ""
}

func loadWinAppIcons() (small, big uintptr) {
	winIconOnce.Do(func() {
		base, err := os.UserCacheDir()
		if err != nil || base == "" {
			return
		}
		icoPath := filepath.Join(base, "SmartRealm", "SmartRealm.ico")
		_ = os.MkdirAll(filepath.Dir(icoPath), 0o700)
		if err := os.WriteFile(icoPath, appIconICO, 0o600); err != nil {
			return
		}
		p, err := syscall.UTF16PtrFromString(icoPath)
		if err != nil {
			return
		}
		const (
			imageIcon      = 1
			lrLoadFromFile = 0x00000010
		)
		winIconSmall, _, _ = procLoadImageW.Call(0, uintptr(unsafe.Pointer(p)), imageIcon, 16, 16, lrLoadFromFile)
		winIconBig, _, _ = procLoadImageW.Call(0, uintptr(unsafe.Pointer(p)), imageIcon, 48, 48, lrLoadFromFile)
	})
	return winIconSmall, winIconBig
}

func applyIconToHWND(hwnd uintptr) {
	if hwnd == 0 {
		return
	}
	small, big := loadWinAppIcons()
	const (
		wmSetIcon = 0x0080
		iconSmall = 0
		iconBig   = 1
	)
	if small != 0 {
		procSendMessageW.Call(hwnd, wmSetIcon, iconSmall, small)
	}
	if big != 0 {
		procSendMessageW.Call(hwnd, wmSetIcon, iconBig, big)
	}
}

func findWindowsEdgeExecutable() string {
	var candidates []string
	if pf := os.Getenv("ProgramFiles(x86)"); pf != "" {
		candidates = append(candidates,
			filepath.Join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
			filepath.Join(pf, "Google", "Chrome", "Application", "chrome.exe"),
		)
	}
	if pf := os.Getenv("ProgramFiles"); pf != "" {
		candidates = append(candidates,
			filepath.Join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
			filepath.Join(pf, "Google", "Chrome", "Application", "chrome.exe"),
		)
	}
	if la := os.Getenv("LOCALAPPDATA"); la != "" {
		candidates = append(candidates,
			filepath.Join(la, "Microsoft", "Edge", "Application", "msedge.exe"),
			filepath.Join(la, "Google", "Chrome", "Application", "chrome.exe"),
		)
	}
	for _, p := range candidates {
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return p
		}
	}
	if p, err := exec.LookPath("msedge.exe"); err == nil && p != "" {
		return p
	}
	if p, err := exec.LookPath("chrome.exe"); err == nil && p != "" {
		return p
	}
	return ""
}

func openEdgeAppFallback(targetURL string, width, height int) {
	if edge := findWindowsEdgeExecutable(); edge != "" {
		args := []string{
			"--app=" + targetURL,
			fmt.Sprintf("--window-size=%d,%d", width, height),
			"--disable-features=msEdgeSidebarV2",
		}
		if base, err := os.UserCacheDir(); err == nil && base != "" {
			prof := filepath.Join(base, "SmartRealm", "edge-app-profile")
			_ = os.MkdirAll(prof, 0o700)
			args = append(args, "--user-data-dir="+prof)
		}
		if err := exec.Command(edge, args...).Start(); err == nil {
			return
		}
	}
	openURLInBrowser(targetURL)
}

func openWindowsMiniPanel(panelURL string) {
	if panelURL == "" {
		return
	}
	winPanelMu.Lock()
	if winPanelWV != nil && winPanelHWND != 0 {
		hwnd := winPanelHWND
		winPanelMu.Unlock()
		if iconic, _, _ := procIsIconic.Call(hwnd); iconic != 0 {
			const swRestore = 9
			procShowWindow.Call(hwnd, swRestore)
		}
		procSetForegroundWindow.Call(hwnd)
		return
	}
	if winPanelOpening {
		winPanelMu.Unlock()
		return
	}
	winPanelOpening = true
	darkTheme := winCurrentTheme == "dark"
	winPanelMu.Unlock()

	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		if hr, _, _ := procOleInitialize.Call(0); int32(hr) >= 0 {
			defer procOleUninitialize.Call()
		}

		initW, initH := scaleWinDIPSize(1100, 740)
		minW, minH := scaleWinDIPSize(960, 640)
		wv := webview2.NewWithOptions(webview2.WebViewOptions{
			Debug:     false,
			DataPath:  winAppProfileDir(),
			AutoFocus: true,
			WindowOptions: webview2.WindowOptions{
				Title:  "灵域 · CloudRealm",
				Width:  uint(initW),
				Height: uint(initH),
				IconId: 1,
				Center: true,
			},
		})
		if wv == nil {
			winPanelMu.Lock()
			winPanelOpening = false
			winPanelMu.Unlock()
			log.Printf("ui: WebView2 runtime unavailable — falling back to Edge app window")
			openEdgeAppFallback(panelURL, initW, initH)
			return
		}

		hwnd := uintptr(wv.Window())
		applyIconToHWND(hwnd)
		applyDarkTitleBarToHWND(hwnd, darkTheme)
		wv.SetSize(minW, minH, webview2.HintMin)

		winPanelMu.Lock()
		winPanelWV = wv
		winPanelHWND = hwnd
		winPanelOpening = false
		winPanelMu.Unlock()

		wv.Navigate(panelURL)
		wv.Run()
		wv.Destroy()

		winPanelMu.Lock()
		if winPanelWV == wv {
			winPanelWV = nil
			winPanelHWND = 0
		}
		if winFSScopeHWND == hwnd {
			winFullscreen = false
			winFSScopeHWND = 0
			winHasSavedPlace = false
		}
		winPanelMu.Unlock()
	}()
}

func openRemoteViewerWindow(targetURL, title string) {
	targetURL = strings.TrimSpace(targetURL)
	if targetURL == "" {
		return
	}
	if strings.TrimSpace(title) == "" {
		title = "灵域 远程桌面"
	}
	winPanelMu.Lock()
	darkTheme := winCurrentTheme == "dark"
	winPanelMu.Unlock()
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		if hr, _, _ := procOleInitialize.Call(0); int32(hr) >= 0 {
			defer procOleUninitialize.Call()
		}
		initW, initH := scaleWinDIPSize(1240, 780)
		wv := webview2.NewWithOptions(webview2.WebViewOptions{
			Debug:     false,
			DataPath:  winAppProfileDir(),
			AutoFocus: true,
			WindowOptions: webview2.WindowOptions{
				Title:  title,
				Width:  uint(initW),
				Height: uint(initH),
				IconId: 1,
				Center: true,
			},
		})
		if wv == nil {
			openEdgeAppFallback(targetURL, initW, initH)
			return
		}
		hwnd := uintptr(wv.Window())
		applyIconToHWND(hwnd)
		applyDarkTitleBarToHWND(hwnd, darkTheme)
		winPanelMu.Lock()
		winViewerHWNDs[hwnd] = struct{}{}
		winPanelMu.Unlock()

		wv.Navigate(targetURL)
		wv.Run()
		wv.Destroy()

		winPanelMu.Lock()
		delete(winViewerHWNDs, hwnd)
		winPanelMu.Unlock()
	}()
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
			systray.SetTooltip(fmt.Sprintf("灵域 · CloudRealm v%s · %s (%dms)", agentVersion, node, st.DelayMs))
		} else {
			systray.SetTooltip(fmt.Sprintf("灵域 · CloudRealm v%s · %s", agentVersion, node))
		}
		winMeasureItem.Enable()
		winAllItem.Enable()
		winAutoItem.Enable()
	} else {
		winStatusItem.SetTitle("○  代理未开启")
		winDetailItem.SetTitle("    可一键启动内置代理（免 v2rayN）")
		systray.SetTooltip(fmt.Sprintf("灵域 · CloudRealm v%s · 代理未开启", agentVersion))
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
	// Post WM_CLOSE to every open WebView2 window instead of calling wv.Terminate()
	// (go-webview2's Terminate calls PostQuitMessage on the caller thread, which is a no-op cross-thread).
	winPanelMu.Lock()
	var hwnds []uintptr
	if winPanelHWND != 0 {
		hwnds = append(hwnds, winPanelHWND)
	}
	if winRemoteHWND != 0 {
		hwnds = append(hwnds, winRemoteHWND)
	}
	for h := range winViewerHWNDs {
		hwnds = append(hwnds, h)
	}
	winPanelMu.Unlock()
	const wmClose = 0x0010
	for _, h := range hwnds {
		procPostMessageW.Call(h, wmClose, 0, 0)
	}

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
	ensureWinDPIAwareness()
	if cb.RemoteGuard != nil {
		go watchRemoteEmergency(ctx, cb.RemoteGuard)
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
		systray.SetTooltip(fmt.Sprintf("灵域 · CloudRealm v%s", agentVersion))

		header := systray.AddMenuItem(fmt.Sprintf("灵域 · CloudRealm v%s", agentVersion), "代理加速 · 异地组网 · 远程桌面")
		header.Disable()

		statusItem := systray.AddMenuItem("○  检测本地代理…", "当前代理链路状态")
		statusItem.Disable()
		detailItem := systray.AddMenuItem("    正在连接 Mihomo", "当前实测延迟与出口 IP")
		detailItem.Disable()

		systray.AddSeparator()

		openPanel := systray.AddMenuItem("打开主窗口（加速 / 组网 / 远程）", "打开 灵域 · CloudRealm 桌面窗口")
		startCoreItem := systray.AddMenuItem("启动内置代理（免 v2rayN）", "使用内置 Mihomo 内核一键联网")
		migrateCoreItem := systray.AddMenuItem("一键迁移至内置内核（脱离 v2rayN）", "自动拉取内置内核并平滑接管 v2rayN")
		stopCoreItem := systray.AddMenuItem("停止内置代理", "停止内置内核并还原系统代理")
		openWeb := systray.AddMenuItem("打开 Web 控制台", "在浏览器中打开 Web 控制台")
		if cb.webConsoleOrigin(serverURL) == "" {
			openWeb.Hide()
		}
		measureItem := systray.AddMenuItem("立即测当前线路", "立即实测当前代理延迟与出口 IP")
		measureItem.Disable()
		allItem := systray.AddMenuItem("全量节点测速", "并发测速所有候选节点")
		allItem.Disable()
		autoItem := systray.AddMenuItem("恢复自动择优", "取消手动锁定并恢复自动选路")
		autoItem.Disable()

		systray.AddSeparator()

		logItem := systray.AddMenuItem("查看运行日志", "打开本地运行日志")
		quitItem := systray.AddMenuItem("退出 灵域", "停止后台服务并关闭托盘图标")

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
					if err := cb.openWebConsole(serverURL, "/"); err != nil {
						notifyOS("无法打开 Web 控制台", err.Error())
					}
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

func showMacPermDragHelper(_, _ string) {}
func hideMacPermDragHelper()           {}
