package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"

	"tailscale.com/tsnet"
)

type viewerBridge struct {
	localAddr string
	ln        net.Listener
	srv       *http.Server
}

type MeshManager struct {
	mu            sync.Mutex
	cfgPath       string
	cfg           *AgentConfig
	srv           *tsnet.Server
	proxyLn       net.Listener
	proxySrv      *http.Server
	viewerBridges map[string]*viewerBridge
	running       bool
	connecting    bool
	selfIP        string
	selfName      string
	lastErr       string
}

func newMeshManager(cfgPath string, cfg *AgentConfig) *MeshManager {
	return &MeshManager{
		cfgPath:       cfgPath,
		cfg:           cfg,
		viewerBridges: map[string]*viewerBridge{},
	}
}

func (m *MeshManager) stateDir() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return filepath.Join(".", "tsnet")
	}
	return filepath.Join(home, ".smartrealm-agent", "tsnet")
}

func (m *MeshManager) hasExistingState() bool {
	st, err := os.Stat(filepath.Join(m.stateDir(), "tailscaled.state"))
	return err == nil && !st.IsDir() && st.Size() > 32
}

var meshHostSanitizeRe = regexp.MustCompile(`[^a-z0-9-]+`)

func sanitizeMeshHostname(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	s = strings.ReplaceAll(s, " ", "-")
	s = strings.ReplaceAll(s, "_", "-")
	s = meshHostSanitizeRe.ReplaceAllString(s, "-")
	s = strings.Trim(s, "-")
	if len(s) > 48 {
		s = strings.Trim(s[:48], "-")
	}
	if s == "" {
		s = "sr-" + runtime.GOOS
	}
	return s
}

func (m *MeshManager) IsRunning() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.running
}

func (m *MeshManager) SelfIP() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.selfIP
}

func (m *MeshManager) LastError() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.lastErr
}

func (m *MeshManager) IsConnecting() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.connecting
}

func (m *MeshManager) requestAuthKey(ctx context.Context) (serverURL, authKey string, err error) {
	body, code, err := m.cfg.signedPost(ctx, map[string]any{"kind": "meshKey"}, 12*time.Second)
	if err != nil || code != http.StatusOK {
		return "", "", fmt.Errorf("申请组网密钥失败 (HTTP %d, %v)", code, err)
	}
	var resp struct {
		ServerURL string `json:"serverUrl"`
		AuthKey   string `json:"authKey"`
	}
	if err := json.Unmarshal(body, &resp); err != nil || strings.TrimSpace(resp.AuthKey) == "" {
		return "", "", errors.New("服务端未返回有效组网密钥")
	}
	su := strings.TrimRight(strings.TrimSpace(resp.ServerURL), "/")
	if su == "" {
		su = strings.TrimRight(strings.TrimSpace(cnEntryOrigin), "/")
	}
	return su, strings.TrimSpace(resp.AuthKey), nil
}

// Start brings up the embedded tsnet node connected to our Headscale server (zero Tailscale app needed).
func (m *MeshManager) Start(ctx context.Context) error {
	m.mu.Lock()
	if m.running {
		m.mu.Unlock()
		return nil
	}
	if m.connecting {
		m.mu.Unlock()
		return errors.New("正在连接内置异地组网，请稍候")
	}
	m.connecting = true
	m.lastErr = ""
	m.mu.Unlock()

	defer func() {
		m.mu.Lock()
		m.connecting = false
		m.mu.Unlock()
	}()

	dir := m.stateDir()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		m.setErr(err)
		return err
	}

	controlURL := strings.TrimRight(strings.TrimSpace(cnEntryOrigin), "/")
	if controlURL == "" {
		controlURL = strings.TrimRight(strings.TrimSpace(m.cfg.Server), "/")
	}
	authKey := ""
	if !m.hasExistingState() {
		su, key, err := m.requestAuthKey(ctx)
		if err != nil {
			m.setErr(err)
			return err
		}
		if su != "" {
			controlURL = su
		}
		authKey = key
	}

	host := sanitizeMeshHostname(detectComputerName())
	srv := &tsnet.Server{
		Dir:        dir,
		Hostname:   host,
		ControlURL: controlURL,
		AuthKey:    authKey,
		Logf: func(format string, args ...any) {
			// Keep agent.log quiet; only log major tsnet errors
			msg := fmt.Sprintf(format, args...)
			if strings.Contains(msg, "error") || strings.Contains(msg, "failed") || strings.Contains(msg, "LoggedOut") {
				log.Printf("tsnet: %s", msg)
			}
		},
	}

	upCtx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	st, err := srv.Up(upCtx)
	if err != nil {
		_ = srv.Close()
		// If stored state was expired/logged out, retry once with a fresh preauth key
		if authKey == "" && m.hasExistingState() {
			log.Printf("tsnet: stored state failed (%v), requesting fresh preauth key ...", err)
			_ = os.RemoveAll(dir)
			_ = os.MkdirAll(dir, 0o700)
			su, key, kerr := m.requestAuthKey(ctx)
			if kerr != nil {
				m.setErr(kerr)
				return kerr
			}
			if su != "" {
				controlURL = su
			}
			srv = &tsnet.Server{
				Dir:        dir,
				Hostname:   host,
				ControlURL: controlURL,
				AuthKey:    key,
				Logf:       func(string, ...any) {},
			}
			upCtx2, cancel2 := context.WithTimeout(ctx, 25*time.Second)
			defer cancel2()
			st, err = srv.Up(upCtx2)
			if err != nil {
				_ = srv.Close()
				m.setErr(fmt.Errorf("内置组网连接失败: %w", err))
				return err
			}
		} else {
			m.setErr(fmt.Errorf("内置组网连接失败: %w", err))
			return err
		}
	}

	selfIP := ""
	if st != nil {
		for _, ip := range st.TailscaleIPs {
			if ip.Is4() {
				selfIP = ip.String()
				break
			}
		}
	}

	// Start embedded reverse proxy on tsnet :7444 -> local TailRemote direct listener (127.0.0.1:7444)
	ln, pSrv := startTSNetRemoteProxy(srv, 7444)

	m.mu.Lock()
	m.srv = srv
	m.proxyLn = ln
	m.proxySrv = pSrv
	m.running = true
	m.selfIP = selfIP
	m.selfName = host
	m.lastErr = ""
	m.mu.Unlock()

	m.cfg.MeshEnabled = true
	_ = saveConfig(m.cfgPath, m.cfg)
	log.Printf("tsnet: embedded mesh connected (host=%s ip=%s control=%s)", host, selfIP, controlURL)
	return nil
}

func (m *MeshManager) setErr(err error) {
	m.mu.Lock()
	if err != nil {
		m.lastErr = err.Error()
	} else {
		m.lastErr = ""
	}
	m.mu.Unlock()
}

func (m *MeshManager) Stop() {
	m.mu.Lock()
	srv := m.srv
	ln := m.proxyLn
	pSrv := m.proxySrv
	bridges := m.viewerBridges
	m.srv = nil
	m.proxyLn = nil
	m.proxySrv = nil
	m.viewerBridges = map[string]*viewerBridge{}
	m.running = false
	m.selfIP = ""
	m.mu.Unlock()

	for _, b := range bridges {
		if b != nil && b.srv != nil {
			shCtx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
			_ = b.srv.Shutdown(shCtx)
			cancel()
		}
		if b != nil && b.ln != nil {
			_ = b.ln.Close()
		}
	}
	if pSrv != nil {
		shCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = pSrv.Shutdown(shCtx)
		cancel()
	}
	if ln != nil {
		_ = ln.Close()
	}
	if srv != nil {
		_ = srv.Close()
		log.Printf("tsnet: embedded mesh stopped")
	}
}

func (m *MeshManager) DisableAndStop() {
	m.cfg.MeshEnabled = false
	_ = saveConfig(m.cfgPath, m.cfg)
	m.Stop()
}

// QueryMeshState queries the live tsnet LocalClient status and returns a trayMeshState snapshot.
func (m *MeshManager) QueryMeshState() (trayMeshState, bool) {
	m.mu.Lock()
	srv := m.srv
	running := m.running
	selfName := m.selfName
	selfIP := m.selfIP
	connecting := m.connecting
	lastErr := m.lastErr
	m.mu.Unlock()

	if !running || srv == nil {
		if connecting {
			return trayMeshState{
				Mode:       "builtin",
				Installed:  true,
				Running:    false,
				Connecting: true,
				State:      "正在入网…",
				Peers:      []trayMeshPeer{},
			}, true
		}
		if lastErr != "" {
			return trayMeshState{
				Mode:      "builtin",
				Installed: true,
				Running:   false,
				State:     "未连接",
				LastError: lastErr,
				Peers:     []trayMeshPeer{},
			}, false
		}
		return trayMeshState{}, false
	}

	lc, err := srv.LocalClient()
	if err != nil {
		return trayMeshState{
			Mode:      "builtin",
			Installed: true,
			Running:   true,
			State:     "Running",
			SelfName:  selfName,
			SelfIP:    selfIP,
			Peers:     []trayMeshPeer{},
		}, true
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	st, err := lc.Status(ctx)
	if err != nil || st == nil {
		return trayMeshState{
			Mode:      "builtin",
			Installed: true,
			Running:   true,
			State:     "Running",
			SelfName:  selfName,
			SelfIP:    selfIP,
			Peers:     []trayMeshPeer{},
		}, true
	}

	res := trayMeshState{
		Mode:      "builtin",
		Installed: true,
		Running:   st.BackendState == "Running",
		State:     st.BackendState,
		Peers:     []trayMeshPeer{},
	}
	if st.Self != nil {
		res.SelfName = strings.TrimSpace(st.Self.HostName)
		for _, ip := range st.Self.TailscaleIPs {
			if ip.Is4() {
				res.SelfIP = ip.String()
				break
			}
		}
		if res.SelfIP != "" {
			m.mu.Lock()
			m.selfIP = res.SelfIP
			m.mu.Unlock()
		}
		res.Peers = append(res.Peers, trayMeshPeer{
			Name:     res.SelfName,
			IP:       res.SelfIP,
			OS:       st.Self.OS,
			Online:   res.Running,
			Self:     true,
			LinkType: "本机 · 内置",
		})
		res.TotalCount++
		if res.Running {
			res.OnlineCount++
		}
	}
	for _, p := range st.Peer {
		if p == nil {
			continue
		}
		ipStr := ""
		for _, ip := range p.TailscaleIPs {
			if ip.Is4() {
				ipStr = ip.String()
				break
			}
		}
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
			IP:       ipStr,
			OS:       p.OS,
			Online:   p.Online,
			Self:     false,
			LinkType: link,
		})
	}
	return res, true
}

// startTSNetRemoteProxy exposes local TailRemote (127.0.0.1:<port>) over the embedded tsnet IP
// so any peer on our Headscale mesh can open http://<tsnet-ip>:<port>/?token=... in a browser.
func startTSNetRemoteProxy(srv *tsnet.Server, port int) (net.Listener, *http.Server) {
	ln, err := srv.Listen("tcp", fmt.Sprintf(":%d", port))
	if err != nil {
		log.Printf("tsnet: remote proxy listen :%d failed: %v", port, err)
		return nil, nil
	}
	// Detect whether local TailRemote listens on HTTP or HTTPS dynamically per request
	httpTarget, _ := url.Parse(fmt.Sprintf("http://127.0.0.1:%d", port))
	httpsTarget, _ := url.Parse(fmt.Sprintf("https://127.0.0.1:%d", port))
	insecureTr := &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
	}
	httpProxy := httputil.NewSingleHostReverseProxy(httpTarget)
	httpsProxy := httputil.NewSingleHostReverseProxy(httpsTarget)
	httpsProxy.Transport = insecureTr

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Quick check: probe if local port speaks TLS or plain HTTP
		conn, derr := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", port), 800*time.Millisecond)
		if derr != nil {
			http.Error(w, "SmartRealm 远程协助未开启（请在目标设备托盘点击「开启远程协助」）", http.StatusServiceUnavailable)
			return
		}
		_ = conn.Close()

		// Try HTTPS first (TailRemote Direct uses self-signed TLS by default), fallback to HTTP
		tConn, terr := tls.DialWithDialer(&net.Dialer{Timeout: 800 * time.Millisecond}, "tcp", fmt.Sprintf("127.0.0.1:%d", port), &tls.Config{InsecureSkipVerify: true})
		if terr == nil {
			_ = tConn.Close()
			httpsProxy.ServeHTTP(w, r)
			return
		}
		httpProxy.ServeHTTP(w, r)
	})
	_ = io.Discard
	pSrv := &http.Server{Handler: handler, ReadHeaderTimeout: 10 * time.Second}
	go func() {
		_ = pSrv.Serve(ln)
	}()
	return ln, pSrv
}

// OpenRemoteURL opens a remote desktop URL inside SmartRealm's native remote desktop window.
// When built-in tsnet is active, it automatically reuses a local 127.0.0.1 loopback proxy dialed
// over tsnet.Server.Dial so zero Tailscale client installation is required on either machine.
func (m *MeshManager) OpenRemoteURL(rawURL, title string) (string, error) {
	rawURL = strings.TrimSpace(rawURL)
	if rawURL == "" {
		return "", errors.New("空的远程协助链接")
	}
	if !strings.HasPrefix(rawURL, "http://") && !strings.HasPrefix(rawURL, "https://") {
		rawURL = "http://" + rawURL
	}
	parsed, err := url.Parse(rawURL)
	if err != nil || parsed.Host == "" {
		return "", errors.New("无效的远程协助链接")
	}

	m.mu.Lock()
	srv := m.srv
	running := m.running
	existingLocal := ""
	if m.viewerBridges != nil {
		if vb := m.viewerBridges[parsed.Host]; vb != nil {
			existingLocal = vb.localAddr
		}
	}
	m.mu.Unlock()

	openTarget := rawURL
	// If built-in tsnet is running and target is a 100.64.x.x mesh IP, bridge via local loopback -> tsnet.Dial
	if running && srv != nil && strings.HasPrefix(parsed.Hostname(), "100.") {
		localHost := existingLocal
		if localHost == "" {
			ln, lerr := net.Listen("tcp", "127.0.0.1:0")
			if lerr == nil {
				targetOrigin := &url.URL{Scheme: parsed.Scheme, Host: parsed.Host}
				rp := httputil.NewSingleHostReverseProxy(targetOrigin)
				rp.Transport = &http.Transport{
					DialContext:     srv.Dial,
					TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
				}
				bridgeSrv := &http.Server{Handler: rp, ReadHeaderTimeout: 10 * time.Second}
				go func() {
					_ = bridgeSrv.Serve(ln)
				}()
				localHost = ln.Addr().String()
				m.mu.Lock()
				if m.viewerBridges == nil {
					m.viewerBridges = map[string]*viewerBridge{}
				}
				m.viewerBridges[parsed.Host] = &viewerBridge{localAddr: localHost, ln: ln, srv: bridgeSrv}
				m.mu.Unlock()
				log.Printf("tsnet: started local viewer bridge http://%s -> %s", localHost, parsed.Host)
			}
		}
		if localHost != "" {
			localU := *parsed
			localU.Scheme = "http"
			localU.Host = localHost
			openTarget = localU.String()
		}
	}

	openRemoteViewerWindow(openTarget, title)
	return openTarget, nil
}
