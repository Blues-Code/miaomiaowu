//go:build darwin || windows

package main

import (
	"context"
	"crypto/rand"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

//go:embed panel_ui.html
var panelUIHTML []byte

//go:embed popover_ui.html
var popoverUIHTML []byte

//go:embed icons/tray_mac_on.png
var trayMacOnPNG []byte

//go:embed icons/tray_mac_off.png
var trayMacOffPNG []byte

//go:embed icons/tray_win_on.ico
var trayWinOnICO []byte

//go:embed icons/tray_win_off.ico
var trayWinOffICO []byte

//go:embed icons/app_icon.ico
var appIconICO []byte

//go:embed icons/app_icon.png
var appIconPNG []byte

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
	Mode        string         `json:"mode,omitempty"` // "builtin" | "external"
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

type trayTaskItem struct {
	ID         string    `json:"id"`
	Action     string    `json:"action"`
	Label      string    `json:"label"`
	Detail     string    `json:"detail"`
	Source     string    `json:"source"`
	Status     string    `json:"status"`
	StartedAt  int64     `json:"startedAt"`
	FinishedAt int64     `json:"finishedAt"`
	DurationMs int64     `json:"durationMs"`
	startedMon time.Time `json:"-"`
}

type trayState struct {
	NeedsEnroll bool               `json:"needsEnroll,omitempty"`
	Theme       string             `json:"theme,omitempty"`
	MeshMode    string             `json:"meshMode,omitempty"` // off | builtin | external
	AutoUpgrade bool               `json:"autoUpgrade"`
	Online      bool               `json:"online"`
	Version     string             `json:"version"`
	Node        string             `json:"node"`
	Fixed       string             `json:"fixed"`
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
	Routes      []trayRouteItem    `json:"routes"`
	Mesh        trayMeshState      `json:"mesh"`
	Tasks       []trayTaskItem     `json:"tasks"`
	Core        coreEngineStatus   `json:"core"`
	Remote      remoteAssistStatus `json:"remote"`
}

type trayCallbacks struct {
	AutoOpenPanel       bool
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
	OnStartRemote         func()
	OnStopRemote          func()
	OnGrantRemote         func(pane string)
	OnCheckRemotePerm     func()
	OnRotateRemoteCode    func() error
	OnSetRemotePermPass   func(enabled bool, password string) error
	OnSetRemotePolicy     func(sameAccountNoCode *bool, rotatePolicy string) error
	OnKickRemoteSessions  func() error
	GetRemoteStatus       func() remoteAssistStatus
	EnrichMeshPeers       func(peers []trayMeshPeer) []trayMeshPeer
	OnConnectRemote       func(deviceID, meshIP, rawURL, deviceName, code string) (embedURL string, needCode bool, err error)
	OnSetTheme            func(theme string)
	GetTheme              func() string
	OnSetMeshMode         func(mode string)
	GetMeshMode           func() string
	OnSetAutoUpgrade      func(enabled bool)
	GetAutoUpgrade        func() bool
}

var (
	trayMu           sync.Mutex
	trayActive       bool
	trayLastState    trayState
	trayNodeDelays   = map[string]int{}
	trayTasks        []trayTaskItem
	trayUpSpeed      int64
	trayDownSpeed    int64
	trayPanelURL     string
	trayPanelToken   string
	trayServerURL    string
	trayIconOnline   = -1
	onTrayIconChange func(online bool)
	onTrayMenuUpdate func(st trayState)

	meshCacheMu     sync.Mutex
	meshCacheAt     time.Time
	meshCacheData   trayMeshState
	meshFailStreak  int
	meshRefreshing  bool
)

func findTailscaleBinaries() []string {
	var candidates []string
	if runtime.GOOS == "darwin" {
		candidates = []string{
			"/Applications/Tailscale.app/Contents/MacOS/Tailscale",
			"/usr/local/bin/tailscale",
			"/opt/homebrew/bin/tailscale",
		}
	} else if runtime.GOOS == "windows" {
		candidates = []string{
			`C:\Program Files\Tailscale\tailscale.exe`,
			`C:\Program Files (x86)\Tailscale\tailscale.exe`,
		}
	}
	if p, err := exec.LookPath("tailscale"); err == nil && p != "" {
		candidates = append(candidates, p)
	}
	seen := map[string]struct{}{}
	out := make([]string, 0, len(candidates))
	for _, p := range candidates {
		clean := filepath.Clean(p)
		if _, ok := seen[clean]; ok {
			continue
		}
		if st, err := os.Stat(clean); err == nil && !st.IsDir() {
			seen[clean] = struct{}{}
			out = append(out, clean)
		}
	}
	return out
}

func firstIPv4(ips []string) string {
	for _, ip := range ips {
		if !strings.Contains(ip, ":") && strings.TrimSpace(ip) != "" {
			return strings.TrimSpace(ip)
		}
	}
	return ""
}

func probeTailscaleBinary(bin string) (trayMeshState, bool, bool) {
	res := trayMeshState{Installed: true, State: "Stopped", Peers: []trayMeshPeer{}}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, "status", "--json")
	cmd.Env = append(os.Environ(), "TAILSCALE_BE_CLI=1")
	out, err := cmd.Output()
	if err != nil || len(out) == 0 {
		if ctx.Err() == context.DeadlineExceeded {
			res.State = "查询超时"
			return res, false, true
		}
		return res, false, false
	}

	var parsed struct {
		BackendState string `json:"BackendState"`
		Self         struct {
			HostName     string   `json:"HostName"`
			OS           string   `json:"OS"`
			Online       bool     `json:"Online"`
			TailscaleIPs []string `json:"TailscaleIPs"`
		} `json:"Self"`
		Peer map[string]struct {
			HostName     string   `json:"HostName"`
			OS           string   `json:"OS"`
			Online       bool     `json:"Online"`
			CurAddr      string   `json:"CurAddr"`
			Relay        string   `json:"Relay"`
			TailscaleIPs []string `json:"TailscaleIPs"`
		} `json:"Peer"`
	}
	if err := json.Unmarshal(out, &parsed); err != nil {
		return res, false, false
	}
	res.State = parsed.BackendState
	if res.State == "" {
		res.State = "Stopped"
	}
	res.Running = parsed.BackendState == "Running"
	res.SelfName = strings.TrimSpace(parsed.Self.HostName)
	res.SelfIP = firstIPv4(parsed.Self.TailscaleIPs)

	if res.SelfIP != "" || res.SelfName != "" {
		selfOn := res.Running
		res.Peers = append(res.Peers, trayMeshPeer{
			Name:     res.SelfName,
			IP:       res.SelfIP,
			OS:       parsed.Self.OS,
			Online:   selfOn,
			Self:     true,
			LinkType: "本机",
		})
		res.TotalCount++
		if selfOn {
			res.OnlineCount++
		}
	}
	for _, p := range parsed.Peer {
		ip := firstIPv4(p.TailscaleIPs)
		link := "离线"
		if p.Online {
			if strings.TrimSpace(p.CurAddr) != "" {
				link = "P2P 直连"
			} else if strings.Contains(strings.ToLower(p.Relay), "cn") || strings.Contains(strings.ToLower(p.Relay), "tencent") {
				link = "国内中继"
			} else if p.Relay != "" {
				link = "中继 " + p.Relay
			} else {
				link = "在线"
			}
			res.OnlineCount++
		}
		res.TotalCount++
		res.Peers = append(res.Peers, trayMeshPeer{
			Name:     strings.TrimSpace(p.HostName),
			IP:       ip,
			OS:       p.OS,
			Online:   p.Online,
			Self:     false,
			LinkType: link,
		})
	}
	return res, true, false
}

func refreshLocalMeshState() trayMeshState {
	bins := findTailscaleBinaries()
	if len(bins) == 0 {
		res := trayMeshState{State: "NotInstalled", Peers: []trayMeshPeer{}}
		meshCacheMu.Lock()
		meshCacheData = res
		meshCacheAt = time.Now()
		meshFailStreak = 0
		meshCacheMu.Unlock()
		return res
	}

	var best trayMeshState
	hasParsed := false
	anyTimeout := false
	for _, bin := range bins {
		st, ok, timedOut := probeTailscaleBinary(bin)
		if timedOut {
			anyTimeout = true
		}
		if ok && st.Running {
			meshCacheMu.Lock()
			meshCacheData = st
			meshCacheAt = time.Now()
			meshFailStreak = 0
			meshCacheMu.Unlock()
			return st
		}
		if ok && !hasParsed {
			best = st
			hasParsed = true
		}
	}

	if !hasParsed {
		best = trayMeshState{Installed: true, State: "Stopped", Peers: []trayMeshPeer{}}
		if anyTimeout {
			best.State = "查询超时，重试中"
		}
	}

	meshCacheMu.Lock()
	defer meshCacheMu.Unlock()
	// Anti-flap debounce: if previously Running, require 2 consecutive misses before flipping offline.
	if meshCacheData.Running && !best.Running {
		meshFailStreak++
		if meshFailStreak < 2 {
			meshCacheAt = time.Now()
			return meshCacheData
		}
	} else {
		meshFailStreak = 0
	}
	meshCacheData = best
	meshCacheAt = time.Now()
	return best
}

func readLocalMeshState() trayMeshState {
	meshCacheMu.Lock()
	hasCache := !meshCacheAt.IsZero()
	fresh := hasCache && time.Since(meshCacheAt) < 10*time.Second
	cached := meshCacheData
	refreshing := meshRefreshing
	if !fresh && !refreshing && hasCache {
		meshRefreshing = true
		meshCacheMu.Unlock()
		go func() {
			defer func() {
				meshCacheMu.Lock()
				meshRefreshing = false
				meshCacheMu.Unlock()
			}()
			_ = refreshLocalMeshState()
		}()
		return cached
	}
	meshCacheMu.Unlock()
	if fresh {
		return cached
	}
	return refreshLocalMeshState()
}

func stripLeadingEmojiAndPunct(s string) string {
	s = strings.TrimSpace(s)
	for len(s) > 0 {
		var r rune
		for _, ch := range s {
			r = ch
			break
		}
		isFlagOrSym := (r >= 0x1F1E6 && r <= 0x1F1FF) || // Regional Indicator flags 🇺🇸🇯🇵🇭🇰
			(r >= 0x1F300 && r <= 0x1FAFF) || // Misc emoji
			(r >= 0x2600 && r <= 0x27BF) ||
			r == 0xFE0F || r == 0x200D || // VS16 / ZWJ
			r == ' ' || r == '\t' || r == '[' || r == '【' || r == '|' || r == '-' || r == '_'
		if !isFlagOrSym {
			break
		}
		s = s[len(string(r)):]
	}
	return strings.TrimSpace(s)
}

func inferRouteProvider(name string) string {
	s := strings.TrimSpace(name)
	if s == "" {
		return "其他"
	}
	low := strings.ToLower(s)
	switch {
	case strings.Contains(low, "wgetcloud"):
		return "WgetCloud"
	case strings.Contains(low, "jms-") || strings.HasPrefix(low, "jms") || strings.Contains(low, " jms"):
		return "JMS"
	case strings.Contains(low, "dmit") || strings.Contains(s, "付总") || strings.HasPrefix(low, "fu-"):
		return "付总"
	}
	clean := stripLeadingEmojiAndPunct(s)
	if i := strings.IndexAny(clean, "-_ ·|/"); i > 0 {
		prefix := strings.TrimSpace(clean[:i])
		if len(prefix) >= 2 && len(prefix) <= 18 {
			return prefix
		}
	}
	return "其他"
}

func updateTraySpeed(up, down int64) {
	trayMu.Lock()
	trayUpSpeed = up
	trayDownSpeed = down
	trayMu.Unlock()
}

func updateTrayNodeDelays(vals map[string]int) {
	if len(vals) == 0 {
		return
	}
	trayMu.Lock()
	for k, v := range vals {
		if v > 0 {
			trayNodeDelays[k] = v
		}
	}
	trayMu.Unlock()
}

func updateTrayState(st trayState) {
	trayMu.Lock()
	st.Version = agentVersion
	if st.ServerURL == "" {
		st.ServerURL = trayServerURL
	}
	if st.Online {
		if st.Node != "" && st.DelayMs > 0 {
			trayNodeDelays[st.Node] = st.DelayMs
		}
		for i := range st.Routes {
			if st.Routes[i].DelayMs <= 0 {
				if d, ok := trayNodeDelays[st.Routes[i].Name]; ok {
					st.Routes[i].DelayMs = d
				}
			}
			if st.Routes[i].Provider == "" {
				st.Routes[i].Provider = inferRouteProvider(st.Routes[i].Name)
			}
		}
	} else {
		trayUpSpeed = 0
		trayDownSpeed = 0
	}
	st.UpSpeed = trayUpSpeed
	st.DownSpeed = trayDownSpeed
	trayLastState = st
	iconCb := onTrayIconChange
	menuCb := onTrayMenuUpdate
	active := trayActive
	trayMu.Unlock()

	if active {
		if iconCb != nil {
			iconCb(st.Online)
		}
		if menuCb != nil {
			menuCb(st)
		}
	}
}

func taskActionLabel(action string) string {
	switch strings.TrimSpace(action) {
	case "refreshSub":
		return "刷新订阅配置"
	case "startCore":
		return "启动内置代理"
	case "stopCore":
		return "停止内置代理"
	case "migrateCore":
		return "一键迁移至内置内核"
	case "startMesh":
		return "连接内置异地组网"
	case "stopMesh":
		return "断开内置异地组网"
	case "startRemote":
		return "开启远程协助"
	case "stopRemote":
		return "关闭远程协助"
	case "connectRemote":
		return "发起远程控制"
	case "toggleSysProxy":
		return "切换系统代理"
	case "toggleTun":
		return "切换 TUN 全局"
	case "select":
		return "切换线路"
	case "auto":
		return "恢复自动择优"
	case "measure":
		return "探测当前线路"
	case "all":
		return "全量测速"
	case "fullPath":
		return "全链路探测"
	case "upgrade":
		return "在线热升级"
	case "connections":
		return "采集实时连接"
	default:
		if action == "" {
			return "执行指令"
		}
		return action
	}
}

func resolveTasksFilePath() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(home, ".smartrealm-agent", "tasks.json")
}

func loadTrayTasks() {
	p := resolveTasksFilePath()
	if p == "" {
		return
	}
	raw, err := os.ReadFile(p)
	if err != nil || len(raw) == 0 {
		return
	}
	var loaded []trayTaskItem
	if err := json.Unmarshal(raw, &loaded); err != nil {
		return
	}
	now := time.Now().Unix()
	changed := false
	for i := range loaded {
		if strings.ContainsRune(loaded[i].Detail, '\uFFFD') {
			loaded[i].Detail = strings.ReplaceAll(loaded[i].Detail, "\uFFFD", "")
			changed = true
		}
		if loaded[i].Status == "running" {
			loaded[i].Status = "done"
			if loaded[i].FinishedAt == 0 {
				loaded[i].FinishedAt = now
			}
			changed = true
		}
	}
	if len(loaded) > 30 {
		loaded = loaded[:30]
	}
	trayMu.Lock()
	trayTasks = loaded
	trayMu.Unlock()
	if changed {
		saveTrayTasksLockedCopy(loaded)
	}
}

func saveTrayTasksLockedCopy(items []trayTaskItem) {
	p := resolveTasksFilePath()
	if p == "" {
		return
	}
	_ = os.MkdirAll(filepath.Dir(p), 0o700)
	raw, err := json.Marshal(items)
	if err != nil {
		return
	}
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err == nil {
		_ = os.Rename(tmp, p)
	}
}

func trayTaskStart(id, source, action, detail string) {
	now := time.Now()
	if strings.TrimSpace(id) == "" {
		id = action + "-" + now.Format("150405.000")
	}
	if strings.TrimSpace(source) == "" {
		source = "管理端"
	}
	item := trayTaskItem{
		ID:         id,
		Action:     action,
		Label:      taskActionLabel(action),
		Detail:     strings.TrimSpace(detail),
		Source:     source,
		Status:     "running",
		StartedAt:  now.Unix(),
		startedMon: now,
	}
	trayMu.Lock()
	next := make([]trayTaskItem, 0, 30)
	next = append(next, item)
	for _, old := range trayTasks {
		if old.ID == id {
			continue
		}
		next = append(next, old)
		if len(next) >= 30 {
			break
		}
	}
	trayTasks = next
	cp := append([]trayTaskItem(nil), trayTasks...)
	trayMu.Unlock()
	go saveTrayTasksLockedCopy(cp)
}

func isSubstantiveRemoteAction(action string) bool {
	switch action {
	case "refreshSub", "select", "auto", "upgrade":
		return true
	default:
		return false
	}
}

func trayTaskFinish(id, detail string, err error) {
	now := time.Now()
	var notifyTitle, notifyBody string
	trayMu.Lock()
	for i := range trayTasks {
		if trayTasks[i].ID == id {
			trayTasks[i].FinishedAt = now.Unix()
			if !trayTasks[i].startedMon.IsZero() {
				trayTasks[i].DurationMs = now.Sub(trayTasks[i].startedMon).Milliseconds()
			}
			if err != nil {
				trayTasks[i].Status = "error"
				if d := strings.TrimSpace(err.Error()); d != "" {
					trayTasks[i].Detail = truncateRunes(d, 64, true)
				}
			} else {
				trayTasks[i].Status = "done"
				if d := strings.TrimSpace(detail); d != "" {
					trayTasks[i].Detail = d
				}
			}
			if trayTasks[i].Source == "管理端" && isSubstantiveRemoteAction(trayTasks[i].Action) {
				notifyTitle = "SmartRealm · 收到管理端指令"
				lbl := trayTasks[i].Label
				if trayTasks[i].Detail != "" {
					lbl += "（" + trayTasks[i].Detail + "）"
				}
				if err != nil {
					notifyBody = lbl + " 执行失败"
				} else {
					notifyBody = lbl + " 已完成"
				}
			}
			break
		}
	}
	cp := append([]trayTaskItem(nil), trayTasks...)
	trayMu.Unlock()
	go saveTrayTasksLockedCopy(cp)
	if notifyTitle != "" && notifyBody != "" {
		go notifyOS(notifyTitle, notifyBody)
	}
}

func clearTrayTasks() {
	trayMu.Lock()
	kept := make([]trayTaskItem, 0, 2)
	for _, t := range trayTasks {
		if t.Status == "running" {
			kept = append(kept, t)
		}
	}
	trayTasks = kept
	cp := append([]trayTaskItem(nil), trayTasks...)
	trayMu.Unlock()
	go saveTrayTasksLockedCopy(cp)
}

func snapshotTrayState() trayState {
	trayMu.Lock()
	defer trayMu.Unlock()
	st := trayLastState
	st.Version = agentVersion
	st.UpSpeed = trayUpSpeed
	st.DownSpeed = trayDownSpeed
	loadTrafficTotals()
	st.TrafficUp, st.TrafficDown, _, _ = snapshotTrafficTotals()
	if st.ServerURL == "" {
		st.ServerURL = trayServerURL
	}
	if len(st.Routes) > 0 {
		cp := make([]trayRouteItem, len(st.Routes))
		copy(cp, st.Routes)
		for i := range cp {
			if d, ok := trayNodeDelays[cp[i].Name]; ok && d > 0 {
				cp[i].DelayMs = d
			}
		}
		st.Routes = cp
	}
	if len(trayTasks) > 0 {
		cp := make([]trayTaskItem, len(trayTasks))
		copy(cp, trayTasks)
		st.Tasks = cp
	}
	return st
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

type logEntryItem struct {
	Time  string `json:"time"`
	Level string `json:"level"` // info | job | upgrade | warn | err
	Tag   string `json:"tag"`
	Msg   string `json:"msg"`
}

func resolveAgentLogPath() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(home, ".smartrealm-agent", "agent.log")
}

func readFormattedAgentLogs(maxLines int) (string, []logEntryItem) {
	logPath := resolveAgentLogPath()
	if logPath == "" {
		return "", nil
	}
	raw, err := os.ReadFile(logPath)
	if err != nil || len(raw) == 0 {
		return logPath, nil
	}
	all := strings.Split(strings.TrimRight(string(raw), "\r\n"), "\n")
	if len(all) > maxLines {
		all = all[len(all)-maxLines:]
	}
	items := make([]logEntryItem, 0, len(all))
	for i := len(all) - 1; i >= 0; i-- {
		line := strings.TrimSpace(all[i])
		if line == "" {
			continue
		}
		var ts, body string
		// Standard Go log prefix: "2026/12/23 18:10:13 message..."
		if len(line) >= 20 && line[4] == '/' && line[7] == '/' && line[10] == ' ' && line[13] == ':' && line[16] == ':' {
			ts = line[11:19]
			body = strings.TrimSpace(line[20:])
		} else {
			body = line
		}
		lower := strings.ToLower(body)
		level, tag := "info", "运行"
		switch {
		case strings.Contains(lower, "received control job") || strings.Contains(lower, "refreshsub:"):
			level, tag = "job", "远控"
		case strings.Contains(lower, "hot-upgrade"):
			level, tag = "upgrade", "升级"
		case strings.Contains(lower, "failed") || strings.Contains(lower, "error") || strings.Contains(lower, "fatal"):
			level, tag = "err", "错误"
		case strings.Contains(lower, "warning") || strings.Contains(lower, "unavailable") || strings.Contains(lower, "skipped") || strings.Contains(lower, "incomplete"):
			level, tag = "warn", "警告"
		}
		items = append(items, logEntryItem{
			Time:  ts,
			Level: level,
			Tag:   tag,
			Msg:   body,
		})
	}
	return logPath, items
}

func openAgentLogFile() {
	logPath := resolveAgentLogPath()
	if logPath == "" {
		return
	}
	if runtime.GOOS == "darwin" {
		_ = exec.Command("open", logPath).Start()
	} else if runtime.GOOS == "windows" {
		_ = exec.Command("notepad.exe", logPath).Start()
	}
}

func startLocalPanelServer(ctx context.Context, cancel context.CancelFunc, serverURL string, cb trayCallbacks) (string, func()) {
	var raw [16]byte
	_, _ = rand.Read(raw[:])
	tok := hex.EncodeToString(raw[:])

	trayMu.Lock()
	trayPanelToken = tok
	trayServerURL = strings.TrimRight(strings.TrimSpace(serverURL), "/")
	trayMu.Unlock()

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return "", func() {}
	}

	mux := http.NewServeMux()
	checkTok := func(r *http.Request) bool {
		return r.URL.Query().Get("t") == tok
	}

	mux.HandleFunc("/favicon.ico", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/x-icon")
		w.Header().Set("Cache-Control", "public, max-age=86400")
		_, _ = w.Write(appIconICO)
	})

	mux.HandleFunc("/icon.png", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/png")
		w.Header().Set("Cache-Control", "public, max-age=86400")
		_, _ = w.Write(appIconPNG)
	})

	mux.HandleFunc("/panel", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(panelUIHTML)
	})

	mux.HandleFunc("/popover", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(popoverUIHTML)
	})

	mux.HandleFunc("/api/state", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		st := snapshotTrayState()
		if cb.NeedsEnroll != nil {
			st.NeedsEnroll = cb.NeedsEnroll()
		}
		meshMode := "builtin"
		if cb.GetMeshMode != nil {
			meshMode = cb.GetMeshMode()
		}
		st.MeshMode = meshMode
		if meshMode == "off" {
			st.Mesh = trayMeshState{Mode: "off", Running: false, State: "已关闭", Peers: []trayMeshPeer{}}
		} else if meshMode == "external" {
			ext := readLocalMeshState()
			ext.Mode = "external"
			st.Mesh = ext
		} else if cb.GetBuiltinMeshState != nil {
			if bms, ok := cb.GetBuiltinMeshState(); ok {
				st.Mesh = bms
			} else {
				st.Mesh = trayMeshState{Mode: "builtin", Installed: true, Running: false, State: "未连接", LastError: bms.LastError, Peers: []trayMeshPeer{}}
			}
		} else {
			st.Mesh = readLocalMeshState()
		}
		if cb.GetCoreStatus != nil {
			st.Core = cb.GetCoreStatus()
		}
		if cb.GetRemoteStatus != nil {
			st.Remote = cb.GetRemoteStatus()
		}
		if cb.GetTheme != nil {
			st.Theme = cb.GetTheme()
		}
		if cb.GetAutoUpgrade != nil {
			st.AutoUpgrade = cb.GetAutoUpgrade()
		} else {
			st.AutoUpgrade = true
		}
		if cb.EnrichMeshPeers != nil && len(st.Mesh.Peers) > 0 {
			st.Mesh.Peers = cb.EnrichMeshPeers(st.Mesh.Peers)
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(st)
	})

	mux.HandleFunc("/api/logs", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		p, items := readFormattedAgentLogs(160)
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"path":  p,
			"lines": items,
		})
	})

	mux.HandleFunc("/api/enroll", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if cb.OnEnroll == nil {
			http.Error(w, "enroll unavailable", http.StatusBadRequest)
			return
		}
		var req struct {
			Token  string `json:"token"`
			Label  string `json:"label"`
			Server string `json:"server"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if err := cb.OnEnroll(req.Token, req.Label, req.Server); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	})

	mux.HandleFunc("/api/action", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		var req struct {
			Action            string `json:"action"`
			Node              string `json:"node"`
			Path              string `json:"path"`
			DeviceID          string `json:"deviceId"`
			IP                string `json:"ip"`
			URL               string `json:"url"`
			Name              string `json:"name"`
			Code              string `json:"code"`
			Pane              string `json:"pane"`
			Theme             string `json:"theme"`
			MeshMode          string `json:"meshMode"`
			Enabled           *bool  `json:"enabled"`
			Password          string `json:"password"`
			SameAccountNoCode *bool  `json:"sameAccountNoCode"`
			RotatePolicy      string `json:"rotatePolicy"`
			Mode              string `json:"mode"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		switch req.Action {
		case "measure":
			if cb.OnMeasure != nil {
				go cb.OnMeasure()
			}
		case "all":
			if cb.OnAll != nil {
				go cb.OnAll()
			}
		case "auto":
			if cb.OnAuto != nil {
				go cb.OnAuto()
			}
		case "select":
			node := strings.TrimSpace(req.Node)
			if node != "" && cb.OnSelect != nil {
				go cb.OnSelect(node)
			}
		case "open":
			base := strings.TrimRight(strings.TrimSpace(serverURL), "/")
			p := strings.TrimSpace(req.Path)
			if p == "" || p == "/" {
				openURLInBrowser(base + "/")
			} else if strings.HasPrefix(p, "/") {
				openURLInBrowser(base + p)
			}
		case "log":
			go openAgentLogFile()
		case "clearTasks":
			clearTrayTasks()
		case "startCore":
			if cb.OnStartCore != nil {
				go cb.OnStartCore()
			}
		case "stopCore":
			if cb.OnStopCore != nil {
				go cb.OnStopCore()
			}
		case "migrateCore":
			if cb.OnMigrateCore != nil {
				go cb.OnMigrateCore()
			}
		case "toggleSysProxy":
			if cb.OnToggleSysProxy != nil {
				go cb.OnToggleSysProxy()
			}
		case "toggleTun":
			if cb.OnToggleTUN != nil {
				go cb.OnToggleTUN()
			}
		case "refreshSub":
			if cb.OnRefreshSub != nil {
				go cb.OnRefreshSub()
			}
		case "startMesh":
			if cb.OnStartMesh != nil {
				go cb.OnStartMesh()
			}
		case "stopMesh":
			if cb.OnStopMesh != nil {
				go cb.OnStopMesh()
			}
		case "startRemote":
			if cb.OnStartRemote != nil {
				go cb.OnStartRemote()
			}
		case "stopRemote":
			if cb.OnStopRemote != nil {
				go cb.OnStopRemote()
			}
		case "grantRemote":
			if cb.OnGrantRemote != nil {
				go cb.OnGrantRemote(req.Pane)
			}
		case "checkRemotePerm":
			if cb.OnCheckRemotePerm != nil {
				cb.OnCheckRemotePerm()
			}
		case "setTheme":
			if cb.OnSetTheme != nil {
				cb.OnSetTheme(req.Theme)
			}
		case "setMeshMode":
			if cb.OnSetMeshMode != nil {
				go cb.OnSetMeshMode(req.MeshMode)
			}
		case "setAutoUpgrade":
			if cb.OnSetAutoUpgrade != nil && req.Enabled != nil {
				cb.OnSetAutoUpgrade(*req.Enabled)
			}
		case "rotateRemoteCode":
			if cb.OnRotateRemoteCode != nil {
				if err := cb.OnRotateRemoteCode(); err != nil {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusBadRequest)
					_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
					return
				}
			}
		case "setRemotePermPass":
			if cb.OnSetRemotePermPass != nil {
				en := false
				if req.Enabled != nil {
					en = *req.Enabled
				}
				if err := cb.OnSetRemotePermPass(en, req.Password); err != nil {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusBadRequest)
					_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
					return
				}
			}
		case "setRemotePolicy":
			if cb.OnSetRemotePolicy != nil {
				if err := cb.OnSetRemotePolicy(req.SameAccountNoCode, req.RotatePolicy); err != nil {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusBadRequest)
					_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
					return
				}
			}
		case "kickRemoteSessions":
			if cb.OnKickRemoteSessions != nil {
				if err := cb.OnKickRemoteSessions(); err != nil {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusBadRequest)
					_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
					return
				}
			}
		case "showMain":
			showTrayPanel()
		case "windowMode":
			setMainWindowMode(req.Mode)
		case "connectRemote":
			if cb.OnConnectRemote != nil {
				embedURL, needCode, err := cb.OnConnectRemote(req.DeviceID, req.IP, req.URL, req.Name, req.Code)
				w.Header().Set("Content-Type", "application/json")
				if err != nil {
					w.WriteHeader(http.StatusBadRequest)
					_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "needCode": needCode, "error": err.Error()})
					return
				}
				if needCode {
					_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "needCode": true})
					return
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "embedUrl": embedURL})
				return
			}
		case "quit":
			go func() {
				if cb.OnQuit != nil {
					cb.OnQuit()
				}
				cancel()
				stopTray()
			}()
		default:
			http.Error(w, "unknown action", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	// Restore persisted command history from disk before serving /api/state
	loadTrayTasks()
	// Note: external Tailscale CLI is probed on-demand with 15s cache inside readLocalMeshState()
	// only when built-in tsnet is inactive and a visible UI/heartbeat actually requests it.

	srv := &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}
	go func() {
		_ = srv.Serve(ln)
	}()
	go func() {
		<-ctx.Done()
		shCtx, shCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer shCancel()
		_ = srv.Shutdown(shCtx)
	}()

	panelURL := "http://" + ln.Addr().String() + "/panel?t=" + tok
	trayMu.Lock()
	trayPanelURL = panelURL
	trayMu.Unlock()

	return panelURL, func() {
		shCtx, shCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer shCancel()
		_ = srv.Shutdown(shCtx)
	}
}
