package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/tls"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"tailscale.com/ipn"
	"tailscale.com/ipn/store"
	"tailscale.com/logtail"
	"tailscale.com/net/tshttpproxy"
	"tailscale.com/tsnet"
)

const (
	meshSocksPort      = 28935
	meshSocksProxyName = "SR-MESH"
)

var meshCGNATPrefix = netip.MustParsePrefix("100.64.0.0/10")

func isMeshCGNATAddr(host string) bool {
	ip, err := netip.ParseAddr(strings.TrimSpace(host))
	return err == nil && meshCGNATPrefix.Contains(ip)
}

type viewerBridge struct {
	localAddr string
	ln        net.Listener
	srv       *http.Server
}

type MeshManager struct {
	lifecycle        sync.Mutex // 串行化启动入口、关闭和身份切换；等待审批时不持有
	startDone        chan struct{}
	awaitingApproval bool
	mu               sync.Mutex
	cfgPath          string
	cfg              *AgentConfig
	remoteMgr        *RemoteManager
	srv              *tsnet.Server
	proxyLn          net.Listener
	proxySrv         *http.Server
	socksLn          net.Listener
	deregFallback    func()
	onStateChange    func(bool)
	viewerBridges    map[string]*viewerBridge
	peerKeyFn        func(deviceID string) (ed25519.PublicKey, bool)
	whoIsFn          func(remoteAddr string) (same, known bool) // test hook
	svcState         *meshServiceState
	running          bool
	connecting       bool
	stopped          bool               // 主动停的（用户关闭、切换配置、换新版本），不自动重试
	cancelStart      context.CancelFunc // 中断正在进行的连接
	selfIP           string
	selfName         string
	lastErr          string
}

func newMeshManager(cfgPath string, cfg *AgentConfig) *MeshManager {
	return &MeshManager{
		cfgPath:       cfgPath,
		cfg:           cfg,
		viewerBridges: map[string]*viewerBridge{},
		svcState:      newMeshServiceState(),
	}
}

func (m *MeshManager) SetRemoteManager(r *RemoteManager) {
	m.mu.Lock()
	m.remoteMgr = r
	m.mu.Unlock()
}

func (m *MeshManager) SetOnStateChange(fn func(bool)) {
	m.mu.Lock()
	m.onStateChange = fn
	m.mu.Unlock()
}

func (m *MeshManager) stateDir() string {
	if m != nil && m.cfg != nil && m.cfg.HasCustomMesh() {
		return filepath.Join(agentDataDir(), "tsnet-custom")
	}
	return filepath.Join(agentDataDir(), "tsnet")
}

// TestCustomMeshControl probes a user-supplied Headscale/Tailscale control server URL for reachability.
func TestCustomMeshControl(ctx context.Context, rawURL string) (int, error) {
	base := strings.TrimRight(strings.TrimSpace(rawURL), "/")
	u, perr := url.Parse(base)
	if perr != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return 0, errors.New("请输入有效的 http:// 或 https:// 组网控制服务器地址")
	}
	cli := directCoreHTTPClient(8 * time.Second)
	t0 := time.Now()
	var lastErr error
	for _, path := range []string{"/key?v=100", "/health"} {
		req, rerr := http.NewRequestWithContext(ctx, http.MethodGet, base+path, nil)
		if rerr != nil {
			lastErr = rerr
			continue
		}
		resp, derr := cli.Do(req)
		if derr != nil {
			lastErr = fmt.Errorf("无法连接组网服务器: %v", derr)
			continue
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		if resp.StatusCode >= 200 && resp.StatusCode < 500 {
			return int(time.Since(t0).Milliseconds()), nil
		}
		lastErr = fmt.Errorf("组网服务器返回 HTTP %d", resp.StatusCode)
	}
	if lastErr != nil {
		return 0, lastErr
	}
	return 0, errors.New("组网服务器连通性测试失败")
}

func (m *MeshManager) hasExistingState() bool {
	// 初始化会先写入机器密钥，文件非空不代表已经注册。只用 tsnet 保存的登录档案判断。
	path := filepath.Join(m.stateDir(), "tailscaled.state")
	if _, err := os.Stat(path); os.IsNotExist(err) {
		return false
	}
	st, err := store.NewFileStore(log.Printf, path)
	if err != nil {
		return true // 保留未知状态，由 tsnet 报告读取错误
	}
	for _, k := range []ipn.StateKey{ipn.CurrentProfileStateKey, ipn.ServerModeStartKey, ipn.LegacyGlobalDaemonStateKey} {
		if data, err := st.ReadState(k); err == nil && len(data) > 0 {
			return true
		}
	}
	return false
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
	m.lifecycle.Lock()
	m.mu.Lock()
	m.lifecycle.Unlock()
	if m.running {
		m.mu.Unlock()
		return nil
	}
	if m.connecting {
		m.stopped = false // 上一次连接可能刚被中断，留给 keepAlive 接着连
		m.mu.Unlock()
		return errors.New("正在连接内置异地组网，请稍候")
	}
	m.connecting = true
	m.stopped = false
	ctx, cancelStart := context.WithCancel(ctx)
	m.cancelStart = cancelStart
	m.startDone = make(chan struct{})
	m.lastErr = ""
	m.mu.Unlock()

	defer func() {
		cancelStart()
		m.mu.Lock()
		m.connecting = false
		m.awaitingApproval = false
		m.cancelStart = nil
		close(m.startDone)
		m.startDone = nil
		if m.stopped && !m.running {
			m.lastErr = "" // 是自己中断的，不算故障
		}
		m.mu.Unlock()
	}()

	dir := m.stateDir()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		m.setErr(err)
		return err
	}

	isCustomMesh := m.cfg != nil && m.cfg.HasCustomMesh()
	controlURL := ""
	authKey := ""
	if isCustomMesh {
		controlURL = strings.TrimRight(strings.TrimSpace(m.cfg.CustomMeshControlURL), "/")
		if !m.hasExistingState() {
			authKey = strings.TrimSpace(m.cfg.CustomMeshAuthKey)
			if authKey == "" {
				err := errors.New("首次加入此网络需要填写组网授权密钥")
				m.setErr(err)
				return err
			}
		}
	} else {
		controlURL = strings.TrimRight(strings.TrimSpace(cnEntryOrigin), "/")
		if controlURL == "" {
			controlURL = strings.TrimRight(strings.TrimSpace(m.cfg.Server), "/")
		}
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
	}

	// Ensure domestic mesh control plane & DERP bypass any OS System Proxy (critical on Windows
	// where tailscale's tshttpproxy queries WinHTTP/Registry ProxyServer) and connect directly over TLS 443.
	controlHost := extractHostFromOrigin(controlURL)
	bypassHosts := managedProxyBypassHosts(controlHost)
	appendNoProxyEnv(bypassHosts...)
	_ = os.Setenv("TS_FORCE_NOISE_443", "1")
	_ = os.Setenv("TS_NO_LOGS_NO_SUPPORT", "1")
	logtail.Disable()
	tshttpproxy.SetSelfProxy(fmt.Sprintf("127.0.0.1:%d", managedMixedPort))
	if ensureSystemProxyBypassHosts(bypassHosts...) {
		log.Printf("tsnet: updated system proxy bypass for %v", bypassHosts)
	}
	tshttpproxy.InvalidateCache()

	rawHost := strings.TrimSpace(detectComputerName())
	if rawHost == "" {
		rawHost = strings.TrimSpace(m.cfg.Label)
	}
	host := rawHost
	if host == "" {
		host = sanitizeMeshHostname(rawHost)
	}

	var diagMu sync.Mutex
	var diagLines []string
	link := &meshLinkLog{}
	makeTSLogf := func() func(string, ...any) {
		return func(format string, args ...any) {
			msg := strings.TrimSpace(fmt.Sprintf(format, args...))
			if msg == "" {
				return
			}
			text, skip := link.observe(time.Now(), msg)
			if text != "" {
				log.Printf("tsnet: %s", text)
			}
			low := strings.ToLower(msg)
			if strings.Contains(low, "log.tailscale.io") ||
				strings.Contains(low, "magicsock: disco: failed to send") ||
				strings.Contains(low, "magicsock: disco: no route") ||
				strings.Contains(low, "magicsock: [v1]") ||
				(strings.Contains(low, "createendpoint error") && strings.Contains(low, "operation aborted")) {
				return
			}
			interesting := strings.Contains(low, "error") ||
				strings.Contains(low, "failed") ||
				strings.Contains(low, "timeout") ||
				strings.Contains(low, "proxy") ||
				strings.Contains(low, "loggedout") ||
				strings.Contains(low, "needslogin") ||
				strings.Contains(low, "refused") ||
				strings.Contains(low, "unreachable") ||
				strings.Contains(low, "noise") ||
				strings.Contains(low, "control")
			if interesting {
				// 不写日志的也留着，下面判断连接失败的原因要用。
				if !skip {
					log.Printf("tsnet: %s", msg)
				}
				diagMu.Lock()
				if len(diagLines) >= 8 {
					diagLines = append(diagLines[1:], msg)
				} else {
					diagLines = append(diagLines, msg)
				}
				diagMu.Unlock()
			}
		}
	}
	formatUpErr := func(baseErr error) error {
		diagMu.Lock()
		last := ""
		for i := len(diagLines) - 1; i >= 0; i-- {
			l := strings.ToLower(diagLines[i])
			if strings.Contains(l, "error") || strings.Contains(l, "failed") || strings.Contains(l, "proxy") || strings.Contains(l, "timeout") || strings.Contains(l, "refused") {
				last = diagLines[i]
				break
			}
		}
		diagMu.Unlock()
		if last != "" {
			if len(last) > 160 {
				last = last[:160] + "…"
			}
			return fmt.Errorf("内置组网连接失败: %w（%s）", baseErr, last)
		}
		return fmt.Errorf("内置组网连接失败: %w", baseErr)
	}

	srv := &tsnet.Server{
		Dir:        dir,
		Hostname:   host,
		ControlURL: controlURL,
		AuthKey:    authKey,
		Logf:       makeTSLogf(),
	}

	st, err := m.joinMesh(ctx, srv)
	if err != nil {
		_ = srv.Close()
		// 首次注册、审批、网络抖动和取消都保留状态；只有明确拒绝旧身份才重新注册。
		if authKey == "" && m.canRetryRegistration(ctx, err) && m.hasExistingState() {
			log.Printf("tsnet: stored state rejected by control plane (%v), attempting re-registration ...", err)
			var key string
			if isCustomMesh {
				key = strings.TrimSpace(m.cfg.CustomMeshAuthKey)
				if key == "" {
					kerr := errors.New("组网节点授权已失效，请填写新密钥重新注册")
					m.setErr(kerr)
					return kerr
				}
			} else {
				var su string
				var kerr error
				su, key, kerr = m.requestAuthKey(ctx)
				if kerr != nil {
					m.setErr(kerr)
					return kerr
				}
				if su != "" {
					controlURL = su
					if ch := extractHostFromOrigin(controlURL); ch != "" {
						bh := managedProxyBypassHosts(ch)
						appendNoProxyEnv(bh...)
						ensureSystemProxyBypassHosts(bh...)
						tshttpproxy.InvalidateCache()
					}
				}
			}
			if err := os.RemoveAll(dir); err != nil {
				m.setErr(err)
				return err
			}
			if err := os.MkdirAll(dir, 0o700); err != nil {
				m.setErr(err)
				return err
			}
			srv = &tsnet.Server{
				Dir:        dir,
				Hostname:   host,
				ControlURL: controlURL,
				AuthKey:    key,
				Logf:       makeTSLogf(),
			}
			st, err = m.joinMesh(ctx, srv)
			if err != nil {
				_ = srv.Close()
				ferr := formatUpErr(err)
				m.setErr(ferr)
				return ferr
			}
		} else {
			ferr := formatUpErr(err)
			m.setErr(ferr)
			return ferr
		}
	}

	if err := ctx.Err(); err != nil { // 刚连上就被关掉
		_ = srv.Close()
		return err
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

	m.mu.Lock()
	rm := m.remoteMgr
	m.mu.Unlock()
	// Start embedded reverse proxy on tsnet :remoteDirectPort -> local native remote listener
	ln, pSrv := startTSNetRemoteProxy(srv, remoteDirectPort, rm)
	// Start local loopback SOCKS5 bridge (127.0.0.1:28935 -> tsnet.Dial) so Mihomo can reach
	// 100.64.0.0/10 peers transparently without installing system Tailscale.
	socksLn := startTSNetSocksProxy(srv, meshSocksPort)
	// Forward incoming mesh TCP flows for user-shared ports to local loopback services.
	deregFallback := registerTSNetLocalForwarder(srv, m.isDynamicSharedPort)
	// Start embedded peer service API on tsnet :19850 (MeshDrop file transfer + /mesh/info discovery).
	m.startMeshServices(srv)

	m.mu.Lock()
	m.srv = srv
	m.proxyLn = ln
	m.proxySrv = pSrv
	m.socksLn = socksLn
	m.deregFallback = deregFallback
	m.running = true
	m.selfIP = selfIP
	m.selfName = host
	m.lastErr = ""
	onChange := m.onStateChange
	m.mu.Unlock()

	m.cfg.MeshEnabled = true
	m.cfg.MeshMode = "builtin"
	_ = saveConfig(m.cfgPath, m.cfg)
	if onChange != nil && socksLn != nil {
		go onChange(true)
	}
	log.Printf("tsnet: embedded mesh connected (host=%s ip=%s socks=127.0.0.1:%d control=%s)", host, selfIP, meshSocksPort, controlURL)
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
	m.lifecycle.Lock()
	defer m.lifecycle.Unlock()
	m.stopInternal(true)
}

// StopForHotUpgrade tears down the in-process tsnet stack cleanly before binary swap WITHOUT
// firing onStateChange(false) -> coreMgr.SetMeshRouting(false), preserving Mihomo's live YAML
// so the new SmartRealm process adopts Mihomo with zero config reload.
func (m *MeshManager) StopForHotUpgrade() {
	m.lifecycle.Lock()
	defer m.lifecycle.Unlock()
	m.stopInternal(false)
}

func (m *MeshManager) stopInternal(notifyChange bool) {
	m.mu.Lock()
	if m.cancelStart != nil {
		m.cancelStart()
		done := m.startDone
		m.mu.Unlock()
		if done != nil {
			<-done
		}
		m.mu.Lock()
	}
	m.lastErr = ""
	srv := m.srv
	ln := m.proxyLn
	pSrv := m.proxySrv
	socksLn := m.socksLn
	dereg := m.deregFallback
	onChange := m.onStateChange
	wasRunning := m.running
	bridges := m.viewerBridges
	m.srv = nil
	m.proxyLn = nil
	m.proxySrv = nil
	m.socksLn = nil
	m.deregFallback = nil
	m.viewerBridges = map[string]*viewerBridge{}
	m.running = false
	m.stopped = true
	m.selfIP = ""
	m.mu.Unlock()

	m.stopMeshServices()
	if dereg != nil {
		dereg()
	}
	if socksLn != nil {
		_ = socksLn.Close()
	}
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
		log.Printf("tsnet: embedded mesh stopped (hotUpgrade=%v)", !notifyChange)
	}
	if notifyChange && wasRunning && onChange != nil {
		go onChange(false)
	}
}

func (m *MeshManager) DisableAndStop() {
	m.cfg.MeshEnabled = false
	_ = saveConfig(m.cfgPath, m.cfg)
	m.Stop()
}

// QuickStatus returns cached mesh running state and self IP without invoking a tsnet LocalClient RPC.
func (m *MeshManager) QuickStatus() (bool, string) {
	if m == nil {
		return false, ""
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.running, m.selfIP
}

// QueryMeshState queries the live tsnet LocalClient status and returns a trayMeshState snapshot.
func (m *MeshManager) QueryMeshState() (trayMeshState, bool) {
	m.mu.Lock()
	srv := m.srv
	running := m.running
	selfName := m.selfName
	selfIP := m.selfIP
	connecting := m.connecting
	pending := m.awaitingApproval
	lastErr := m.lastErr
	m.mu.Unlock()

	if !running || srv == nil {
		if connecting {
			state := "正在入网…"
			if pending {
				state = "等待管理员批准"
			}
			return trayMeshState{
				Mode:             "builtin",
				Installed:        true,
				Running:          false,
				Connecting:       true,
				AwaitingApproval: pending,
				State:            state,
				Peers:            []trayMeshPeer{},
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
		Mode:        "builtin",
		Installed:   true,
		Running:     st.BackendState == "Running",
		State:       st.BackendState,
		Peers:       []trayMeshPeer{},
		SharedPorts: m.GetSharedPorts(),
		Forwards:    m.SnapshotPortForwards(),
		Transfers:   m.SnapshotTransfers(),
		DropDir:     m.EffectiveDropDir(),

		TerminalDisabled:    !m.TerminalEnabled(),
		TrustSelfHostedUser: m.TrustSelfHostedUser(),
	}
	ss := m.ensureServiceState()
	ss.mu.Lock()
	peerCacheSnap := make(map[string]meshPeerExtra, len(ss.peerCache))
	for k, v := range ss.peerCache {
		if v != nil {
			peerCacheSnap[k] = *v
		}
	}
	ss.mu.Unlock()
	normalizePeerKey := func(s string) string {
		clean := meshHostSanitizeRe.ReplaceAllString(strings.ToLower(strings.TrimSpace(s)), "")
		return strings.ReplaceAll(clean, "-", "")
	}
	selfKey := ""
	if st.Self != nil {
		friendly := strings.TrimSpace(detectComputerName())
		if friendly == "" {
			friendly = strings.TrimSpace(m.cfg.Label)
		}
		res.SelfName = strings.TrimSpace(st.Self.HostName)
		if friendly != "" && (res.SelfName == "" || normalizePeerKey(res.SelfName) == normalizePeerKey(friendly)) {
			res.SelfName = friendly
		}
		selfKey = normalizePeerKey(res.SelfName)
		if up, ok := st.User[st.Self.UserID]; ok {
			acct := strings.TrimSpace(up.LoginName)
			acct = strings.TrimPrefix(acct, "sr-")
			if at := strings.IndexByte(acct, '@'); at > 0 {
				acct = acct[:at]
			}
			res.Account = acct
		}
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
		pName := strings.TrimSpace(p.HostName)
		if !p.Online && selfKey != "" && normalizePeerKey(pName) == selfKey {
			// Skip stale offline ghost duplicate of this same computer (e.g. left over after switching external Tailscale -> built-in tsnet)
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
		peerItem := trayMeshPeer{
			Name:     strings.TrimSpace(p.HostName),
			IP:       ipStr,
			OS:       p.OS,
			Online:   p.Online,
			Self:     false,
			LinkType: link,
		}
		if p.Online && ipStr != "" {
			if ex, ok := peerCacheSnap[ipStr]; ok {
				peerItem.LatencyMs = ex.LatencyMs
				if ex.LinkType != "" {
					peerItem.LinkType = ex.LinkType
				}
				peerItem.OSUser = ex.OSUser
				peerItem.SSHReady = ex.SSHReady
				peerItem.DropReady = ex.DropReady
				peerItem.SharedPorts = ex.SharedPorts
			}
		}
		res.Peers = append(res.Peers, peerItem)
	}
	return res, true
}

// startTSNetRemoteProxy exposes local TailRemote (127.0.0.1:<port>) over the embedded tsnet IP
// and enforces SmartRealm's temporary + permanent verification code gate on /sr-auth & /sr-meta.
func startTSNetRemoteProxy(srv *tsnet.Server, port int, remoteMgr *RemoteManager) (net.Listener, *http.Server) {
	ln, err := srv.Listen("tcp", fmt.Sprintf(":%d", port))
	if err != nil {
		log.Printf("tsnet: remote proxy listen :%d failed: %v", port, err)
		return nil, nil
	}
	handler := newRemoteHostHTTPHandler(remoteMgr, port, false, "mesh")
	pSrv := &http.Server{Handler: handler, ReadHeaderTimeout: 10 * time.Second}
	go func() {
		_ = pSrv.Serve(ln)
	}()
	return ln, pSrv
}

// CloseViewerBridge closes any cached Mesh loopback bridge targeting hostOrIP (matching either full host:port or IP).
func (m *MeshManager) CloseViewerBridge(hostOrIP string) {
	if m == nil {
		return
	}
	needle := strings.TrimSpace(hostOrIP)
	if needle == "" {
		return
	}
	var toClose []*viewerBridge
	m.mu.Lock()
	for k, vb := range m.viewerBridges {
		kh := k
		if h, _, err := net.SplitHostPort(k); err == nil && h != "" {
			kh = h
		}
		if strings.EqualFold(k, needle) || strings.EqualFold(kh, needle) {
			toClose = append(toClose, vb)
			delete(m.viewerBridges, k)
		}
	}
	m.mu.Unlock()
	for _, vb := range toClose {
		if vb != nil {
			if vb.srv != nil {
				_ = vb.srv.Close()
			}
			if vb.ln != nil {
				_ = vb.ln.Close()
			}
		}
	}
}

func (m *MeshManager) CloseAllViewerBridges() {
	if m == nil {
		return
	}
	m.mu.Lock()
	bs := m.viewerBridges
	m.viewerBridges = nil
	m.mu.Unlock()
	for _, vb := range bs {
		if vb != nil {
			if vb.srv != nil {
				_ = vb.srv.Close()
			}
			if vb.ln != nil {
				_ = vb.ln.Close()
			}
		}
	}
}

// PrepareEmbedRemoteURL authenticates against the remote peer (via Ed25519 same-account challenge-response,
// private Mesh passwordless auth, or temporary/permanent code on /sr-auth) and returns a local 127.0.0.1 loopback URL.
func (m *MeshManager) PrepareEmbedRemoteURL(ctx context.Context, rawURL, code string, sameAccount ...*sameAccountAuthSpec) (embedURL string, needCode bool, err error) {
	rawURL = strings.TrimSpace(rawURL)
	if rawURL == "" {
		return "", false, errors.New("空的远程协助地址")
	}
	if !strings.HasPrefix(rawURL, "http://") && !strings.HasPrefix(rawURL, "https://") {
		rawURL = "http://" + rawURL
	}
	parsed, err := url.Parse(rawURL)
	if err != nil || parsed.Host == "" {
		return "", false, errors.New("无效的远程协助地址")
	}
	// 唤醒后重新获得的地址也必须在探测端口前检查。
	if isSelfRemoteHost(parsed.Hostname(), m.SelfIP()) {
		return "", false, errRemoteSelf
	}
	var sa *sameAccountAuthSpec
	if len(sameAccount) > 0 {
		sa = sameAccount[0]
	}

	m.mu.Lock()
	srv := m.srv
	running := m.running
	m.mu.Unlock()

	useTSNet := running && srv != nil && isMeshCGNATAddr(parsed.Hostname())
	baseDial := (&net.Dialer{Timeout: 8 * time.Second}).DialContext
	if useTSNet {
		baseDial = srv.Dial
	}
	dialFn := func(dctx context.Context, network, addr string) (net.Conn, error) {
		tctx, cancel := context.WithTimeout(dctx, 10*time.Second)
		defer cancel()
		return baseDial(tctx, network, addr)
	}
	// Short-timeout transport for /sr-meta & /sr-auth handshake probes; ReverseProxy uses a separate
	// streaming transport (ResponseHeaderTimeout: 0) so 512 MiB file uploads never abort with 502.
	authTr := &http.Transport{
		DialContext:           dialFn,
		ResponseHeaderTimeout: 12 * time.Second,
		TLSClientConfig:       &tls.Config{InsecureSkipVerify: true},
	}
	client := &http.Client{Timeout: 10 * time.Second, Transport: authTr}

	hasTokenInURL := strings.Contains(parsed.Path, "/t/") || parsed.Query().Get("token") != ""
	code = strings.TrimSpace(code)

	// Fast 6s TCP reachability probe when connecting to a Mesh peer so sleeping/unreachable peers fail cleanly
	if useTSNet {
		pctx, pcancel := context.WithTimeout(ctx, 6*time.Second)
		conn, derr := baseDial(pctx, "tcp", parsed.Host)
		pcancel()
		if derr != nil {
			return "", false, fmt.Errorf("无法连接到目标设备 %s（%s）：请确认对方未休眠、客户端已升级并开启「允许被远程控制」，且未开启拦截 100.64 专网的代理 TUN", parsed.Host, friendlyDialErr(derr))
		}
		_ = conn.Close()
	}

	if code == "" || sa != nil {
		// Always probe /sr-meta first to prefer fresh 256-bit same-account tickets over any potentially stale /t/<CODE>
		metaURL := fmt.Sprintf("%s://%s/sr-meta", parsed.Scheme, parsed.Host)
		metaReq, _ := http.NewRequestWithContext(ctx, http.MethodGet, metaURL, nil)
		metaOK := false
		var meta struct {
			Unattended        bool   `json:"unattended"`
			Running           bool   `json:"running"`
			RequireCode       bool   `json:"requireCode"`
			SameAccountNoCode bool   `json:"sameAccountNoCode"`
			DeviceID          string `json:"deviceId"`
			Nonce             string `json:"nonce"`
		}
		if resp, rerr := client.Do(metaReq); rerr == nil {
			_ = json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&meta)
			resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				metaOK = true
			}
		} else if !hasTokenInURL {
			return "", false, fmt.Errorf("无法连接到目标设备 %s（%s）", parsed.Host, friendlyDialErr(rerr))
		}

		if metaOK && !meta.Running {
			return "", false, errors.New("目标设备尚未开启远程被控")
		}

		// Try fresh passwordless ticket via /sr-auth whenever peer allows SameAccountNoCode (never stale, never burns tempCode!)
		authedViaTicket := false
		if meta.Unattended && code == "" {
			return "", true, nil
		}
		if metaOK && (meta.SameAccountNoCode || !meta.RequireCode) && (meta.Unattended || code == "") {
			authPayload := map[string]string{}
			if sa != nil && meta.DeviceID != "" {
				if _, perr := sa.forPeer("", meta.DeviceID); perr != nil {
					return "", false, perr
				}
			}
			if sa != nil && meta.DeviceID != "" && meta.Nonce != "" {
				if sig, ok := sa.Sign(meta.DeviceID, meta.Nonce); ok {
					authPayload["sameAccountDeviceId"] = sa.DeviceID
					authPayload["nonce"] = meta.Nonce
					authPayload["signature"] = sig
					if meta.Unattended {
						authPayload["code"] = code
					}
				}
			}
			bodyBytes, _ := json.Marshal(authPayload)
			authURL := fmt.Sprintf("%s://%s/sr-auth", parsed.Scheme, parsed.Host)
			areq, _ := http.NewRequestWithContext(ctx, http.MethodPost, authURL, bytes.NewReader(bodyBytes))
			areq.Header.Set("Content-Type", "application/json")
			if aresp, aerr := client.Do(areq); aerr == nil {
				rawResp, _ := io.ReadAll(io.LimitReader(aresp.Body, 4096))
				aresp.Body.Close()
				if aresp.StatusCode == http.StatusOK {
					var authRes struct {
						OK   bool   `json:"ok"`
						Path string `json:"path"`
					}
					if json.Unmarshal(rawResp, &authRes) == nil && authRes.OK && authRes.Path != "" {
						parsed.Path = authRes.Path
						parsed.RawQuery = ""
						authedViaTicket = true
					}
				}
			}
		}

		if meta.Unattended && !authedViaTicket {
			return "", true, errors.New("请检查永久密码和设备信任")
		}
		if code == "" && !authedViaTicket {
			if metaOK && meta.RequireCode && !meta.SameAccountNoCode {
				// Peer explicitly turned OFF same-account passwordless
				return "", true, nil
			}
			if !hasTokenInURL {
				// Older host without passwordless /sr-auth AND no /t/<CODE> token in URL -> ask user for code
				return "", true, nil
			}
			// Legacy compatibility: older host (e.g. v2.2.4) with SameAccountNoCode=true uses direct /t/<CODE> over Mesh
		}
		if authedViaTicket {
			code = ""
		}
	}
	if code != "" {
		// Verify user-supplied temp or permanent code against peer /sr-auth
		authURL := fmt.Sprintf("%s://%s/sr-auth", parsed.Scheme, parsed.Host)
		bodyBytes, _ := json.Marshal(map[string]string{"code": code})
		req, _ := http.NewRequestWithContext(ctx, http.MethodPost, authURL, bytes.NewReader(bodyBytes))
		req.Header.Set("Content-Type", "application/json")
		resp, rerr := client.Do(req)
		if rerr != nil {
			return "", false, fmt.Errorf("无法连接目标设备进行验证码校验: %v", rerr)
		}
		rawResp, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		if resp.StatusCode == http.StatusOK {
			var authRes struct {
				OK   bool   `json:"ok"`
				Path string `json:"path"`
			}
			if json.Unmarshal(rawResp, &authRes) == nil && authRes.OK && authRes.Path != "" {
				parsed.Path = authRes.Path
				parsed.RawQuery = ""
			}
		} else if resp.StatusCode == http.StatusForbidden || resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode == http.StatusServiceUnavailable {
			var authErr struct {
				Error string `json:"error"`
			}
			_ = json.Unmarshal(rawResp, &authErr)
			msg := strings.TrimSpace(authErr.Error)
			if msg == "" {
				msg = "验证码校验未通过"
			}
			return "", true, errors.New(msg)
		} else {
			// Fallback for older host without /sr-auth: treat code directly as /t/<code>
			parsed.Path = "/t/" + url.PathEscape(code)
			parsed.RawQuery = ""
		}
	}

	// Ensure local loopback bridge with X-Frame-Options stripped & Simplified Chinese injected
	m.mu.Lock()
	existingLocal := ""
	if m.viewerBridges != nil {
		if vb := m.viewerBridges[parsed.Host]; vb != nil {
			existingLocal = vb.localAddr
		}
	}
	m.mu.Unlock()

	localHost := existingLocal
	if localHost == "" {
		ln, lerr := net.Listen("tcp", "127.0.0.1:0")
		if lerr != nil {
			return "", false, fmt.Errorf("启动本地远程画面通道失败: %w", lerr)
		}
		proxyTr := &http.Transport{
			DialContext:     dialFn,
			TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
		}
		targetOrigin := &url.URL{Scheme: parsed.Scheme, Host: parsed.Host}
		rp := httputil.NewSingleHostReverseProxy(targetOrigin)
		rp.Transport = proxyTr
		rp.ErrorHandler = func(w http.ResponseWriter, r *http.Request, perr error) {
			log.Printf("tsnet: viewer bridge %s -> %s error: %v", localHost, parsed.Host, perr)
			msg := fmt.Sprintf("无法连接到目标设备 %s（%s）", parsed.Host, friendlyDialErr(perr))
			if strings.Contains(r.Header.Get("Accept"), "text/html") || r.URL.Path == "/" || strings.HasPrefix(r.URL.Path, "/t/") {
				w.Header().Set("Content-Type", "text/html; charset=utf-8")
				w.WriteHeader(http.StatusBadGateway)
				msgJSON, _ := json.Marshal(msg)
				_, _ = fmt.Fprintf(w, `<!DOCTYPE html><html><body style="margin:0;background:#0B1622;color:#E2EDF4;font-family:sans-serif;"><script>try{window.parent&&window.parent.postMessage({type:'sr-bridge-error',error:%s},'*');}catch(_){}</script></body></html>`, string(msgJSON))
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadGateway)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": msg})
		}
		rp.ModifyResponse = func(resp *http.Response) error {
			resp.Header.Del("X-Frame-Options")
			resp.Header.Del("Content-Security-Policy")
			if po := localPanelOrigin(); po != "" {
				resp.Header.Set("Content-Security-Policy", "frame-ancestors "+po)
			}
			return nil
		}
		localHost = ln.Addr().String()
		bridgeHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !isStrictBridgeOrigin(r, localHost) {
				http.Error(w, "forbidden origin", http.StatusForbidden)
				return
			}
			rp.ServeHTTP(w, r)
		})
		bridgeSrv := &http.Server{Handler: bridgeHandler, ReadHeaderTimeout: 10 * time.Second}
		go func() {
			_ = bridgeSrv.Serve(ln)
		}()
		var displaced *viewerBridge
		m.mu.Lock()
		if m.viewerBridges == nil {
			m.viewerBridges = map[string]*viewerBridge{}
		}
		if old := m.viewerBridges[parsed.Host]; old != nil {
			displaced = old
		}
		m.viewerBridges[parsed.Host] = &viewerBridge{localAddr: localHost, ln: ln, srv: bridgeSrv}
		m.mu.Unlock()
		if displaced != nil {
			if displaced.srv != nil {
				_ = displaced.srv.Close()
			}
			if displaced.ln != nil {
				_ = displaced.ln.Close()
			}
		}
		log.Printf("tsnet: started localized in-app viewer bridge http://%s -> %s", localHost, parsed.Host)
	}

	localU := *parsed
	localU.Scheme = "http"
	localU.Host = localHost
	return localU.String(), false, nil
}

func friendlyDialErr(err error) string {
	if err == nil {
		return ""
	}
	s := strings.ToLower(err.Error())
	switch {
	case strings.Contains(s, "timeout") || strings.Contains(s, "deadline exceeded"):
		return "连接超时"
	case strings.Contains(s, "refused"):
		return "目标端口未开启或被控服务未运行"
	case strings.Contains(s, "no route") || strings.Contains(s, "unreachable"):
		return "组网路由不可达"
	default:
		return err.Error()
	}
}

func pipeBidirectional(a, b net.Conn) {
	defer a.Close()
	defer b.Close()
	var wg sync.WaitGroup
	wg.Add(2)
	copyHalf := func(dst, src net.Conn) {
		defer wg.Done()
		_, _ = io.Copy(dst, src)
		if cw, ok := dst.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		}
	}
	go copyHalf(a, b)
	go copyHalf(b, a)
	wg.Wait()
}

// startTSNetSocksProxy exposes a loopback-only RFC 1928 SOCKS5 TCP proxy backed by srv.Dial,
// allowing built-in Mihomo (100.64.0.0/10 -> SR-MESH) to reach mesh peers transparently without installing
// the system Tailscale client. It requires the per-run credential embedded in the generated Mihomo config;
// CLI tools must go through the mixed port (28933) instead of dialing this bridge directly.
func startTSNetSocksProxy(srv *tsnet.Server, port int) net.Listener {
	addr := fmt.Sprintf("127.0.0.1:%d", port)
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		log.Printf("tsnet: socks5 bridge listen %s failed: %v", addr, err)
		return nil
	}
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go handleTSNetSocksConn(srv, conn)
		}
	}()
	return ln
}

func handleTSNetSocksConn(srv *tsnet.Server, conn net.Conn) {
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(15 * time.Second))

	var hdr [2]byte
	if _, err := io.ReadFull(conn, hdr[:]); err != nil || hdr[0] != 0x05 {
		return
	}
	methods := make([]byte, int(hdr[1]))
	if _, err := io.ReadFull(conn, methods); err != nil {
		return
	}
	wantUser, wantPass := meshSocksCredential()
	if !negotiateSocksUserPass(conn, methods, wantUser, wantPass) {
		return
	}

	var req [4]byte
	if _, err := io.ReadFull(conn, req[:]); err != nil || req[0] != 0x05 {
		return
	}
	cmd, atyp := req[1], req[3]
	if cmd != 0x01 { // Only CONNECT is supported
		_, _ = conn.Write([]byte{0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0})
		return
	}

	var host string
	switch atyp {
	case 0x01: // IPv4
		var ip [4]byte
		if _, err := io.ReadFull(conn, ip[:]); err != nil {
			return
		}
		host = net.IP(ip[:]).String()
	case 0x03: // Domain
		var l [1]byte
		if _, err := io.ReadFull(conn, l[:]); err != nil {
			return
		}
		dom := make([]byte, int(l[0]))
		if _, err := io.ReadFull(conn, dom); err != nil {
			return
		}
		host = string(dom)
	case 0x04: // IPv6
		var ip [16]byte
		if _, err := io.ReadFull(conn, ip[:]); err != nil {
			return
		}
		host = net.IP(ip[:]).String()
	default:
		_, _ = conn.Write([]byte{0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0})
		return
	}

	var portBuf [2]byte
	if _, err := io.ReadFull(conn, portBuf[:]); err != nil {
		return
	}
	port := binary.BigEndian.Uint16(portBuf[:])
	target := net.JoinHostPort(host, strconv.Itoa(int(port)))

	dialCtx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	upstream, err := srv.Dial(dialCtx, "tcp", target)
	cancel()
	if err != nil {
		_, _ = conn.Write([]byte{0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0})
		return
	}
	defer upstream.Close()

	if _, err := conn.Write([]byte{0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0}); err != nil {
		return
	}
	_ = conn.SetDeadline(time.Time{})
	pipeBidirectional(conn, upstream)
}

// registerTSNetLocalForwarder forwards incoming mesh TCP flows arriving on this tsnet node to host OS
// loopback services, ONLY for ports the user explicitly shared, so unauthenticated local services (databases,
// dev servers, agent/proxy control ports) are never exposed to mesh peers by default.
func registerTSNetLocalForwarder(srv *tsnet.Server, isShared func(uint16) bool) func() {
	return srv.RegisterFallbackTCPHandler(func(src, dst netip.AddrPort) (func(net.Conn), bool) {
		p := dst.Port()
		if isShared == nil || !isShared(p) {
			return nil, false
		}
		return func(c net.Conn) {
			defer c.Close()
			d := net.Dialer{Timeout: 5 * time.Second}
			local, err := d.Dial("tcp", fmt.Sprintf("127.0.0.1:%d", p))
			if err != nil {
				// Fallback to IPv6 loopback for services bound exclusively to ::1
				local, err = d.Dial("tcp", fmt.Sprintf("[::1]:%d", p))
				if err != nil {
					return
				}
			}
			defer local.Close()
			pipeBidirectional(c, local)
		}, true
	})
}
