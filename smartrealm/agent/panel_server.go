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

//go:embed icons/tray_mac_on.png
var trayMacOnPNG []byte

//go:embed icons/tray_mac_off.png
var trayMacOffPNG []byte

//go:embed icons/tray_win_on.ico
var trayWinOnICO []byte

//go:embed icons/tray_win_off.ico
var trayWinOffICO []byte

type trayRouteItem struct {
	Name     string `json:"name"`
	Provider string `json:"provider"`
	DelayMs  int    `json:"delayMs"`
	Active   bool   `json:"active"`
}

type trayState struct {
	Online    bool            `json:"online"`
	Version   string          `json:"version"`
	Node      string          `json:"node"`
	Fixed     string          `json:"fixed"`
	DelayMs   int             `json:"delayMs"`
	ExitIP    string          `json:"exitIP"`
	ServerURL string          `json:"serverURL"`
	UpSpeed   int64           `json:"upSpeed"`
	DownSpeed int64           `json:"downSpeed"`
	Routes    []trayRouteItem `json:"routes"`
}

type trayCallbacks struct {
	OnMeasure func()
	OnAll     func()
	OnSelect  func(node string)
	OnAuto    func()
	OnQuit    func()
}

var (
	trayMu           sync.Mutex
	trayActive       bool
	trayLastState    trayState
	trayNodeDelays   = map[string]int{}
	trayUpSpeed      int64
	trayDownSpeed    int64
	trayPanelURL     string
	trayPanelToken   string
	trayServerURL    string
	trayIconOnline   = -1
	onTrayIconChange func(online bool)
	onTrayMenuUpdate func(st trayState)
)

func inferRouteProvider(name string) string {
	s := strings.TrimSpace(name)
	if s == "" {
		return "其他"
	}
	if i := strings.IndexAny(s, "-_ ·|"); i > 0 {
		prefix := strings.TrimSpace(s[:i])
		if len(prefix) >= 2 && len(prefix) <= 20 {
			if strings.EqualFold(prefix, "fu") || strings.Contains(strings.ToLower(s), "dmit") {
				return "付总"
			}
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

func snapshotTrayState() trayState {
	trayMu.Lock()
	defer trayMu.Unlock()
	st := trayLastState
	st.Version = agentVersion
	st.UpSpeed = trayUpSpeed
	st.DownSpeed = trayDownSpeed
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

	mux.HandleFunc("/panel", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(panelUIHTML)
	})

	mux.HandleFunc("/api/state", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(snapshotTrayState())
	})

	mux.HandleFunc("/api/action", func(w http.ResponseWriter, r *http.Request) {
		if !checkTok(r) || r.Method != http.MethodPost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		var req struct {
			Action string `json:"action"`
			Node   string `json:"node"`
			Path   string `json:"path"`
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
