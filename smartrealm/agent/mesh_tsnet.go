package main

import (
	"bytes"
	"context"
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
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"tailscale.com/logtail"
	"tailscale.com/net/tshttpproxy"
	"tailscale.com/tsnet"
)

const (
	meshSocksPort      = 28935
	meshSocksProxyName = "SR-MESH"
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
	remoteMgr     *RemoteManager
	srv           *tsnet.Server
	proxyLn       net.Listener
	proxySrv      *http.Server
	socksLn       net.Listener
	deregFallback func()
	onStateChange func(bool)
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
	return filepath.Join(agentDataDir(), "tsnet")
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
	makeTSLogf := func() func(string, ...any) {
		return func(format string, args ...any) {
			msg := strings.TrimSpace(fmt.Sprintf(format, args...))
			if msg == "" {
				return
			}
			low := strings.ToLower(msg)
			if strings.Contains(low, "log.tailscale.io") {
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
				log.Printf("tsnet: %s", msg)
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

	isAuthRejection := func(baseErr error) bool {
		check := func(s string) bool {
			l := strings.ToLower(s)
			return strings.Contains(l, "needslogin") ||
				strings.Contains(l, "loggedout") ||
				strings.Contains(l, "node not found") ||
				strings.Contains(l, "unauthorized") ||
				strings.Contains(l, "invalid key") ||
				strings.Contains(l, "expired")
		}
		if baseErr != nil && check(baseErr.Error()) {
			return true
		}
		diagMu.Lock()
		defer diagMu.Unlock()
		for _, dl := range diagLines {
			if check(dl) {
				return true
			}
		}
		return false
	}

	upCtx, cancel := context.WithTimeout(ctx, 35*time.Second)
	defer cancel()
	st, err := srv.Up(upCtx)
	if err != nil {
		_ = srv.Close()
		// If a fresh join failed before completing registration, remove half-initialized state
		// so the next attempt doesn't mistake it for an existing node.
		if authKey != "" {
			_ = os.RemoveAll(dir)
		}
		// ONLY wipe stored state and re-register when Headscale explicitly rejected/expired auth;
		// NEVER delete valid tailscaled.state on transient offline/timeout errors!
		if authKey == "" && m.hasExistingState() && isAuthRejection(err) {
			log.Printf("tsnet: stored state rejected by control plane (%v), requesting fresh preauth key ...", err)
			_ = os.RemoveAll(dir)
			_ = os.MkdirAll(dir, 0o700)
			su, key, kerr := m.requestAuthKey(ctx)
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
			srv = &tsnet.Server{
				Dir:        dir,
				Hostname:   host,
				ControlURL: controlURL,
				AuthKey:    key,
				Logf:       makeTSLogf(),
			}
			upCtx2, cancel2 := context.WithTimeout(ctx, 35*time.Second)
			defer cancel2()
			st, err = srv.Up(upCtx2)
			if err != nil {
				_ = srv.Close()
				_ = os.RemoveAll(dir)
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
	// Start embedded reverse proxy on tsnet :7444 -> local TailRemote direct listener (127.0.0.1:7444)
	ln, pSrv := startTSNetRemoteProxy(srv, 7444, rm)
	// Start local loopback SOCKS5 bridge (127.0.0.1:28935 -> tsnet.Dial) so Mihomo TUN & CLI tools (ssh/scp/curl)
	// can reach 100.64.0.0/10 peers transparently without installing system Tailscale.
	socksLn := startTSNetSocksProxy(srv, meshSocksPort)
	// Forward incoming mesh TCP flows (e.g. SSH :22, RDP :3389, dev servers) to local loopback services.
	deregFallback := registerTSNetLocalForwarder(srv)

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
	m.mu.Lock()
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
	m.selfIP = ""
	m.mu.Unlock()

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
		log.Printf("tsnet: embedded mesh stopped")
	}
	if wasRunning && onChange != nil {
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

func runLocalHostOp(op string, rm *RemoteManager) error {
	switch strings.ToLower(strings.TrimSpace(op)) {
	case "install-vdd":
		if rm != nil {
			return rm.OpenVirtualDriverInstaller()
		}
		return nil
	case "lock":
		if runtime.GOOS == "darwin" {
			return exec.Command("pmset", "displaysleepnow").Start()
		}
		if runtime.GOOS == "windows" {
			return exec.Command("rundll32.exe", "user32.dll,LockWorkStation").Start()
		}
	case "mute":
		if runtime.GOOS == "darwin" {
			return exec.Command("osascript", "-e", "set volume output muted true").Run()
		}
		if runtime.GOOS == "windows" {
			return exec.Command("powershell.exe", "-NoProfile", "-WindowStyle", "Hidden", "-Command",
				"$w=New-Object -ComObject WScript.Shell; $w.SendKeys([char]173)").Start()
		}
	case "unmute":
		if runtime.GOOS == "darwin" {
			return exec.Command("osascript", "-e", "set volume output muted false").Run()
		}
		if runtime.GOOS == "windows" {
			return exec.Command("powershell.exe", "-NoProfile", "-WindowStyle", "Hidden", "-Command",
				"$w=New-Object -ComObject WScript.Shell; $w.SendKeys([char]173)").Start()
		}
	default:
		return fmt.Errorf("unknown host op: %s", op)
	}
	return nil
}

const viewerZhInjectScript = `<style>#toolbar,#revealBar,#statsHud{display:none!important;}#screen{image-rendering:-webkit-optimize-contrast;}#stage.sr-remote-cursor:not(.drag-active),#stage.sr-remote-cursor:not(.drag-active) *{cursor:url("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=") 0 0,none!important;}</style><script>(function(){
try{Object.defineProperty(navigator,'language',{get:function(){return 'zh-CN';},configurable:true});Object.defineProperty(navigator,'languages',{get:function(){return ['zh-CN','zh'];},configurable:true});}catch(_){}
document.title='灵域 · CloudRealm 远程桌面';
window.addEventListener('DOMContentLoaded',function(){document.querySelectorAll('.connectionBrand span').forEach(function(el){if(el.textContent==='TailRemote')el.textContent='灵域 · CloudRealm 远程桌面';});});

var srSessionId='';
var srActiveDisplayId='';
var srStatusCache=null;
var srModesCache={};
var srUserPrefs={fps:0,maxBitrateMbps:undefined};
var srLastPC=null,srPrevBytes=0,srPrevTs=0,srVideoReadySent=false,srAutoBitrateApplied=0;
var srRemoteCursor=true;
try{if(localStorage.getItem('sr.remoteCursor')==='0')srRemoteCursor=false;}catch(_){}

function srApplyCursorMode(){
  try{
    var st=document.getElementById('stage');
    if(!st)return;
    st.classList.toggle('sr-remote-cursor',!!srRemoteCursor);
    if(srRemoteCursor&&st.style.cursor)st.style.cursor='';
  }catch(_){}
}

function srFocusStage(){
  try{
    var st=document.getElementById('stage');
    if(st&&typeof st.focus==='function')st.focus({preventScroll:true});
  }catch(_){}
}
function srNotifyVideoReady(vid){
  if(srVideoReadySent||!vid||!vid.videoWidth||!vid.videoHeight)return;
  srVideoReadySent=true;
  srApplyCursorMode();
  srFocusStage();
  srPost({type:'sr-video-ready',width:vid.videoWidth,height:vid.videoHeight});
}
window.addEventListener('DOMContentLoaded',function(){
  srApplyCursorMode();
  var st=document.getElementById('stage');
  if(st&&typeof MutationObserver==='function'){
    new MutationObserver(function(){
      if(srRemoteCursor&&st.style.cursor)st.style.cursor='';
    }).observe(st,{attributes:true,attributeFilter:['style','class']});
  }
  var vid=document.getElementById('screen');
  if(vid){
    ['playing','loadeddata','resize'].forEach(function(ev){
      vid.addEventListener(ev,function(){srNotifyVideoReady(vid);});
    });
  }
  window.addEventListener('pointerdown',srFocusStage,true);
  window.addEventListener('focus',srFocusStage);
});

function srPost(payload){
  if(window.parent&&window.parent!==window){
    try{window.parent.postMessage(payload,'*');}catch(_){}
  }
}

function srReadDisplayPrefs(dispId){
  try{
    var raw=localStorage.getItem('tailremote.display.'+dispId);
    if(raw)return JSON.parse(raw)||{};
  }catch(_){}
  return {};
}

function srWriteDisplayPrefs(dispId,patch){
  try{
    var key='tailremote.display.'+dispId;
    var cur=srReadDisplayPrefs(dispId);
    var next=Object.assign({codec:'auto',dataSaver:false,audio:true,touch:'mouse',view:'fit',hud:false,hdr:false},cur,patch||{});
    localStorage.setItem(key,JSON.stringify(next));
    return next;
  }catch(_){}
  return null;
}

function srSendStatusSnapshot(d){
  if(!d||!Array.isArray(d.displays))return;
  var activeId=srActiveDisplayId;
  var m=location.pathname.match(/\/display\/([^/?#]+)/);
  if(m&&m[1])activeId=decodeURIComponent(m[1]);
  if(!activeId&&d.displays.length){
    var pri=d.displays.find(function(x){return x.primary;})||d.displays[0];
    if(pri)activeId=pri.id;
  }
  srActiveDisplayId=activeId;
  var disps=d.displays.map(function(x){
    var copy=Object.assign({},x);
    if((!Array.isArray(copy.modes)||!copy.modes.length)&&srModesCache[copy.id]){
      copy.modes=srModesCache[copy.id];
    }
    return copy;
  });
  var dp=activeId?srReadDisplayPrefs(activeId):{};
  var soundBtn=document.getElementById('sound');
  var audioOn=soundBtn?(soundBtn.getAttribute('aria-pressed')==='true'):(dp.audio!==false);
  srPost({
    type:'sr-remote-status',
    sessionId:srSessionId,
    activeDisplayId:srActiveDisplayId,
    platform:d.platform||'',
    codecs:d.codecs||[],
    displays:disps,
    virtualDisplays:d.virtualDisplays!==false,
    virtualDriverInstalled:!!d.virtualDisplayDriverInstalled,
    accessibility:d.accessibility!==false,
    screenRecording:d.screenRecording!==false,
    remoteUnlock:!!d.remoteUnlock,
    codec:dp.codec||'auto',
    hdr:!!dp.hdr,
    viewMode:dp.view||'fit',
    audio:audioOn,
    remoteCursor:srRemoteCursor
  });
}

function srFetchAndSendStatus(){
  origFetchRef('/api/status',{cache:'no-store'}).then(function(r){
    return r.ok?r.json():null;
  }).then(function(d){
    if(!d||!Array.isArray(d.displays))return;
    srStatusCache=d;
    srSendStatusSnapshot(d);
    // On Windows hosts, modes live at /api/displays/<id>/modes — fetch lazily if missing
    var cur=d.displays.find(function(x){return x.id===srActiveDisplayId;})||d.displays[0];
    if(cur&&(!Array.isArray(cur.modes)||!cur.modes.length)&&!srModesCache[cur.id]){
      origFetchRef('/api/displays/'+encodeURIComponent(cur.id)+'/modes',{cache:'no-store'}).then(function(mr){
        return mr.ok?mr.json():null;
      }).then(function(modes){
        if(Array.isArray(modes)&&modes.length){
          srModesCache[cur.id]=modes.map(function(item){
            if(Array.isArray(item))return item;
            return [Number(item.width)||0,Number(item.height)||0,item.hiDPI?2:1];
          }).filter(function(x){return x[0]>=800&&x[1]>=600;});
          srSendStatusSnapshot(srStatusCache);
        }
      }).catch(function(){});
    }
  }).catch(function(){});
}

// 1. Intercept fetch for /api/offer (uncap 4K native resolution + honor user FPS/bitrate prefs + capture sessionID)
var origFetchRef=window.fetch.bind(window);
try{
  var origFetch=window.fetch;
  if(typeof origFetch==='function'){
    window.fetch=function(input,init){
      var u=(typeof input==='string')?input:(input&&input.url?input.url:'');
      var isOffer=!!(u&&u.indexOf('/api/offer')!==-1);
      var isAutoStream=!!(u&&u.indexOf('/api/sessions/')!==-1&&(u.indexOf('/stream')!==-1||u.indexOf('/display')!==-1));
      if(isAutoStream&&init&&typeof init.body==='string'){
        try{
          var sobj=JSON.parse(init.body);
          var changed=false;
          if(sobj&&srUserPrefs.fps===0){
            var smax=60;
            if(srStatusCache&&Array.isArray(srStatusCache.displays)){
              var sad=srStatusCache.displays.find(function(x){return x.id===srActiveDisplayId;})||srStatusCache.displays[0];
              if(sad&&Number(sad.refreshRate)>0)smax=Math.round(Number(sad.refreshRate));
            }
            if(Number(sobj.fps)>smax){sobj.fps=smax;changed=true;}
          }
          if(sobj&&sobj.showCursor!==srRemoteCursor){
            sobj.showCursor=srRemoteCursor;changed=true;
          }
          if(changed)init=Object.assign({},init,{body:JSON.stringify(sobj)});
        }catch(_){}
      }
      if(isOffer&&init&&typeof init.body==='string'){
        try{
          var obj=JSON.parse(init.body);
          if(obj){
            obj.showCursor=srRemoteCursor;
            if(obj.displayID)srActiveDisplayId=String(obj.displayID);
            // CRITICAL FIX: Cap auto FPS to target display's native refreshRate (default 60Hz if unknown)
            // so 120Hz MacBook viewers never send fps=120 to a 60Hz 2560x1440 Windows host (which exceeds HEVC Level 5.0 and crushes resolution to 1984x1116!)
            var targetMaxHz=60;
            if(srStatusCache&&Array.isArray(srStatusCache.displays)){
              var ad=srStatusCache.displays.find(function(x){return x.id===srActiveDisplayId;})||srStatusCache.displays[0];
              if(ad&&Number(ad.refreshRate)>0)targetMaxHz=Math.round(Number(ad.refreshRate));
            }
            if(srUserPrefs.fps>0){
              obj.fps=srUserPrefs.fps;
            }else{
              var reqFps=Number(obj.fps)||60;
              if(reqFps>targetMaxHz)obj.fps=targetMaxHz;
              else if(reqFps<60&&targetMaxHz>=60)obj.fps=60;
            }
            if(srUserPrefs.maxBitrateMbps===null){
              delete obj.maxBitrateMbps;
              obj.maxWidth=Math.max(Number(obj.maxWidth)||0,3840);
              obj.maxHeight=Math.max(Number(obj.maxHeight)||0,2160);
            }else if(typeof srUserPrefs.maxBitrateMbps==='number'&&srUserPrefs.maxBitrateMbps>0){
              obj.maxBitrateMbps=srUserPrefs.maxBitrateMbps;
              obj.maxWidth=Math.max(Number(obj.maxWidth)||0,3840);
              obj.maxHeight=Math.max(Number(obj.maxHeight)||0,2160);
            }else if(!obj.maxBitrateMbps){
              obj.maxWidth=Math.max(Number(obj.maxWidth)||0,3840);
              obj.maxHeight=Math.max(Number(obj.maxHeight)||0,2160);
            }
            init=Object.assign({},init,{body:JSON.stringify(obj)});
          }
        }catch(_){}
      }
      var p=origFetch.call(this,input,init);
      if(isOffer&&p&&typeof p.then==='function'){
        p.then(function(res){
          try{
            res.clone().json().then(function(data){
              if(data&&data.sessionID){
                srSessionId=String(data.sessionID);
                srFetchAndSendStatus();
              }
            }).catch(function(){});
          }catch(_){}
        }).catch(function(){});
      }
      return p;
    };
  }
}catch(_){}

// 2. Track active WebRTC peer connection and stream live resolution/FPS/codec/bitrate/RTT to SmartRealm parent bar
try{
  var OrigPC=window.RTCPeerConnection;
  if(typeof OrigPC==='function'){
    var WrappedPC=function(){
      var pc=new (Function.prototype.bind.apply(OrigPC,[null].concat(Array.prototype.slice.call(arguments))))();
      srLastPC=pc;srPrevBytes=0;srPrevTs=0;
      return pc;
    };
    WrappedPC.prototype=OrigPC.prototype;
    Object.setPrototypeOf(WrappedPC,OrigPC);
    window.RTCPeerConnection=WrappedPC;
  }
}catch(_){}

setInterval(function(){
  if(window.parent===window)return;
  var vid=document.getElementById('screen');
  if(vid&&vid.videoWidth>0)srNotifyVideoReady(vid);
  var out={type:'sr-remote-stats',width:(vid&&vid.videoWidth)||0,height:(vid&&vid.videoHeight)||0,fps:0,mbps:0,rtt:-1,codec:'',dropped:0,lossPct:0,frameMs:0,netType:''};
  if(srLastPC&&srLastPC.connectionState==='connected'&&typeof srLastPC.getStats==='function'){
    srLastPC.getStats().then(function(stats){
      var codecs={},locals={},remotes={};
      stats.forEach(function(r){
        if(r.type==='codec'&&r.id)codecs[r.id]=r;
        if(r.type==='local-candidate'&&r.id)locals[r.id]=r;
        if(r.type==='remote-candidate'&&r.id)remotes[r.id]=r;
      });
      stats.forEach(function(r){
        if(r.type==='inbound-rtp'&&r.kind==='video'){
          if(r.frameWidth)out.width=r.frameWidth;
          if(r.frameHeight)out.height=r.frameHeight;
          if(r.framesPerSecond)out.fps=Math.round(r.framesPerSecond);
          if(r.framesDropped)out.dropped=Number(r.framesDropped)||0;
          var pkts=(Number(r.packetsReceived)||0)+(Number(r.packetsLost)||0);
          if(pkts>0&&Number(r.packetsLost)>0)out.lossPct=Math.round((Number(r.packetsLost)/pkts)*1000)/10;
          if(Number(r.totalDecodeTime)>0&&Number(r.framesDecoded)>0)out.frameMs=Math.round((Number(r.totalDecodeTime)/Number(r.framesDecoded))*10000)/10;
          var bytes=Number(r.bytesReceived)||0,ts=Number(r.timestamp)||Date.now();
          if(srPrevTs>0&&ts>srPrevTs&&bytes>=srPrevBytes){
            out.mbps=Math.round(((bytes-srPrevBytes)*8/((ts-srPrevTs)*1000))*10)/10;
          }
          srPrevBytes=bytes;srPrevTs=ts;
          if(r.codecId&&codecs[r.codecId]&&codecs[r.codecId].mimeType){
            out.codec=String(codecs[r.codecId].mimeType).split('/').pop().toUpperCase();
          }
        }
        if(r.type==='candidate-pair'&&(r.selected||r.nominated&&r.state==='succeeded')){
          if(Number.isFinite(r.currentRoundTripTime))out.rtt=Math.round(r.currentRoundTripTime*1000);
          var lc=locals[r.localCandidateId],rc=remotes[r.remoteCandidateId];
          var proto=((lc&&lc.protocol)||(rc&&rc.protocol)||'udp').toUpperCase();
          var ctype=(lc&&lc.candidateType)==='relay'||(rc&&rc.candidateType)==='relay'?'中继':((out.rtt>=0&&out.rtt<=15)?'LAN':'P2P');
          out.netType=proto+' '+ctype;
        }
      });
      // Full-Auto adaptive clarity: when user hasn't manually overridden bitrate, set crisp target based on live RTT
      if(srUserPrefs.maxBitrateMbps===undefined&&srSessionId&&out.rtt>=0){
        var autoCap=out.rtt<30?24:(out.rtt<80?14:6);
        if(autoCap!==srAutoBitrateApplied){
          srAutoBitrateApplied=autoCap;
          var targetFps=60;
          if(srStatusCache&&Array.isArray(srStatusCache.displays)){
            var ad=srStatusCache.displays.find(function(x){return x.id===srActiveDisplayId;})||srStatusCache.displays[0];
            if(ad&&Number(ad.refreshRate)>0)targetFps=Math.min(120,Math.round(Number(ad.refreshRate)));
          }
          origFetchRef('/api/sessions/'+encodeURIComponent(srSessionId)+'/stream',{
            method:'POST',
            headers:{'Content-Type':'application/json'},
            body:JSON.stringify({fps:srUserPrefs.fps>0?srUserPrefs.fps:targetFps,updateBitrate:true,maxBitrateMbps:autoCap})
          }).catch(function(){});
        }
      }
      srPost(out);
    }).catch(function(){srPost(out);});
  }else if(out.width>0){
    srPost(out);
  }
},1500);

function srStepDisplay(delta){
  var list=(srStatusCache&&srStatusCache.displays)||[];
  if(list.length<2)return;
  var idx=list.findIndex(function(d){return d.id===srActiveDisplayId;});
  if(idx<0)idx=0;
  var next=list[(idx+delta+list.length)%list.length];
  if(next&&next.id){
    srActiveDisplayId=next.id;
    location.assign('/display/'+encodeURIComponent(next.id));
  }
}

window.addEventListener('keydown',function(e){
  if(e.ctrlKey&&e.altKey&&(e.key==='ArrowLeft'||e.key==='ArrowRight')){
    e.preventDefault();e.stopPropagation();
    srStepDisplay(e.key==='ArrowRight'?1:-1);
  }else if(e.ctrlKey&&e.altKey&&(e.key==='g'||e.key==='G')){
    e.preventDefault();e.stopPropagation();
    srPost({type:'sr-toggle-hide-bar'});
  }
},true);

// 3. Parent toolbar & UU-style Display/Quality drawer commands
window.addEventListener('message',function(e){
  var d=e&&e.data;
  if(!d||typeof d.type!=='string')return;
  if(d.type==='sr-get-status'){
    srFetchAndSendStatus();
  }else if(d.type==='sr-focus-stage'){
    srFocusStage();
  }else if(d.type==='sr-set-stream'){
    var fps=Number(d.fps)||60;
    var mbps=(d.maxBitrateMbps===null||d.maxBitrateMbps===undefined)?null:Number(d.maxBitrateMbps);
    srUserPrefs.fps=fps;
    srUserPrefs.maxBitrateMbps=mbps;
    if(srSessionId){
      origFetchRef('/api/sessions/'+encodeURIComponent(srSessionId)+'/stream',{
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({fps:fps,updateBitrate:true,maxBitrateMbps:mbps})
      }).then(function(r){
        srPost({type:'sr-stream-applied',ok:r.ok,fps:fps,maxBitrateMbps:mbps});
      }).catch(function(){
        srPost({type:'sr-stream-applied',ok:false,fps:fps,maxBitrateMbps:mbps});
      });
    }else{
      srPost({type:'sr-stream-applied',ok:true,fps:fps,maxBitrateMbps:mbps});
    }
  }else if(d.type==='sr-set-codec'){
    var c=String(d.codec||'auto');
    if(srActiveDisplayId){
      srWriteDisplayPrefs(srActiveDisplayId,{codec:c});
      location.reload();
    }
  }else if(d.type==='sr-set-hdr'){
    var hdrVal=!!d.hdr;
    if(srActiveDisplayId){
      srWriteDisplayPrefs(srActiveDisplayId,{hdr:hdrVal});
      location.reload();
    }
  }else if(d.type==='sr-set-cursor-mode'){
    srRemoteCursor=!!d.remoteCursor;
    try{localStorage.setItem('sr.remoteCursor',srRemoteCursor?'1':'0');}catch(_){}
    srApplyCursorMode();
    if(srSessionId){
      origFetchRef('/api/sessions/'+encodeURIComponent(srSessionId)+'/stream',{
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({showCursor:srRemoteCursor})
      }).catch(function(){});
    }
    if(srStatusCache)srSendStatusSnapshot(srStatusCache);
  }else if(d.type==='sr-host-op'&&d.op){
    origFetchRef('/sr-host-op',{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({op:String(d.op)}),
      keepalive:true
    }).catch(function(){});
  }else if(d.type==='sr-remove-virtual'&&d.displayId){
    origFetchRef('/api/displays/'+encodeURIComponent(d.displayId),{method:'DELETE'}).then(function(r){
      if(r.ok){
        srPost({type:'sr-mode-applied',ok:true,msg:'已退出超级屏并恢复物理显示器'});
        origFetchRef('/api/status',{cache:'no-store'}).then(function(sr){return sr.json();}).then(function(st){
          var pri=(st.displays||[]).find(function(x){return x.primary;})||(st.displays||[])[0];
          if(pri&&pri.id)location.assign('/display/'+encodeURIComponent(pri.id));
          else location.assign('/');
        }).catch(function(){location.assign('/');});
      }else{
        srPost({type:'sr-mode-applied',ok:false,error:'退出超级屏失败'});
      }
    }).catch(function(){srPost({type:'sr-mode-applied',ok:false,error:'退出超级屏失败'});});
  }else if(d.type==='sr-set-view'){
    var vm=(d.viewMode==='actual')?'actual':'fit';
    if(srActiveDisplayId){
      srWriteDisplayPrefs(srActiveDisplayId,{view:vm});
      location.reload();
    }
  }else if(d.type==='sr-toggle-sound'){
    var sb=document.getElementById('sound');
    if(sb){sb.click();setTimeout(srFetchAndSendStatus,200);}
  }else if(d.type==='sr-switch-display'&&d.displayId){
    srActiveDisplayId=String(d.displayId);
    location.assign('/display/'+encodeURIComponent(d.displayId));
  }else if(d.type==='sr-step-display'){
    srStepDisplay(Number(d.delta)||1);
  }else if(d.type==='sr-set-mode'&&d.displayId){
    var body=d.restore?{restore:true,sessionID:srSessionId}:{width:Number(d.width),height:Number(d.height),hiDPI:!!d.hiDPI,sessionID:srSessionId};
    origFetchRef('/api/displays/'+encodeURIComponent(d.displayId)+'/mode',{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify(body)
    }).then(function(r){
      return r.json().catch(function(){return {};}).then(function(res){
        srPost({type:'sr-mode-applied',ok:r.ok,error:res.error||''});
        setTimeout(srFetchAndSendStatus,450);
      });
    }).catch(function(err){
      srPost({type:'sr-mode-applied',ok:false,error:String(err&&err.message||'切换失败')});
    });
  }else if(d.type==='sr-add-virtual'){
    var w=Number(d.width)||Math.round((window.innerWidth||1512)*(window.devicePixelRatio||1));
    var h=Number(d.height)||Math.round((window.innerHeight||949)*(window.devicePixelRatio||1));
    var hi=!!d.hiDPI;
    var hasVirt=!!(srStatusCache&&Array.isArray(srStatusCache.displays)&&srStatusCache.displays.some(function(x){return x.isVirtual;}));
    var ep=hasVirt?'/api/displays/virtual/mode':'/api/displays';
    origFetchRef(ep,{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({width:w,height:h,hiDPI:hi})
    }).then(function(r){
      return r.json().catch(function(){return {};}).then(function(res){
        if(r.ok&&res&&res.id){
          srPost({type:'sr-mode-applied',ok:true,msg:'已切换至超级屏（'+w+'×'+h+'）'});
          location.assign('/display/'+encodeURIComponent(res.id));
        }else{
          var errMsg=String((res&&(res.error||res.message))||'');
          if(errMsg.toLowerCase().indexOf('virtual display driver')!==-1||(res&&res.code==='vdd-not-installed')){
            srPost({type:'sr-vdd-needed'});
          }else{
            srPost({type:'sr-mode-applied',ok:false,error:errMsg||'创建超级屏失败'});
          }
        }
      });
    }).catch(function(err){
      srPost({type:'sr-mode-applied',ok:false,error:String(err&&err.message||'创建超级屏失败')});
    });
  }
});
window.addEventListener('load',function(){setTimeout(srFetchAndSendStatus,700);});
})();</script>`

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
	var sa *sameAccountAuthSpec
	if len(sameAccount) > 0 {
		sa = sameAccount[0]
	}

	m.mu.Lock()
	srv := m.srv
	running := m.running
	m.mu.Unlock()

	useTSNet := running && srv != nil && strings.HasPrefix(parsed.Hostname(), "100.")
	baseDial := (&net.Dialer{Timeout: 8 * time.Second}).DialContext
	if useTSNet {
		baseDial = srv.Dial
	}
	dialFn := func(dctx context.Context, network, addr string) (net.Conn, error) {
		tctx, cancel := context.WithTimeout(dctx, 10*time.Second)
		defer cancel()
		return baseDial(tctx, network, addr)
	}
	tr := &http.Transport{
		DialContext:           dialFn,
		ResponseHeaderTimeout: 12 * time.Second,
		TLSClientConfig:       &tls.Config{InsecureSkipVerify: true},
	}
	client := &http.Client{Timeout: 10 * time.Second, Transport: tr}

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

	if code == "" {
		// Always probe /sr-meta first to prefer fresh 256-bit same-account tickets over any potentially stale /t/<CODE>
		metaURL := fmt.Sprintf("%s://%s/sr-meta", parsed.Scheme, parsed.Host)
		metaReq, _ := http.NewRequestWithContext(ctx, http.MethodGet, metaURL, nil)
		metaOK := false
		var meta struct {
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
		if metaOK && (meta.SameAccountNoCode || !meta.RequireCode) {
			authPayload := map[string]string{}
			if sa != nil && meta.DeviceID != "" && meta.Nonce != "" {
				if sig, ok := sa.Sign(meta.DeviceID, meta.Nonce); ok {
					authPayload["sameAccountDeviceId"] = sa.DeviceID
					authPayload["nonce"] = meta.Nonce
					authPayload["signature"] = sig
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

		if !authedViaTicket {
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
	} else {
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
		targetOrigin := &url.URL{Scheme: parsed.Scheme, Host: parsed.Host}
		rp := httputil.NewSingleHostReverseProxy(targetOrigin)
		origDirector := rp.Director
		rp.Director = func(r *http.Request) {
			origDirector(r)
			// Request uncompressed HTML so ModifyResponse can cleanly inject zh-CN & SmartRealm branding
			if strings.Contains(r.Header.Get("Accept"), "text/html") || r.URL.Path == "/" || strings.HasPrefix(r.URL.Path, "/t/") {
				r.Header.Set("Accept-Encoding", "identity")
			}
		}
		rp.Transport = tr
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
			// Native 灵域 viewer already ships localized zh-CN UI & postMessage Control Center bridge
			if resp.Header.Get("X-SR-Native") == "1" {
				return nil
			}
			ct := strings.ToLower(resp.Header.Get("Content-Type"))
			if strings.Contains(ct, "text/html") && resp.Header.Get("Content-Encoding") == "" {
				body, rerr := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
				_ = resp.Body.Close()
				if rerr != nil {
					return rerr
				}
				htmlStr := string(body)
				htmlStr = strings.Replace(htmlStr, "<head>", "<head>"+viewerZhInjectScript, 1)
				htmlStr = strings.ReplaceAll(htmlStr, "<title>TailRemote</title>", "<title>灵域 · CloudRealm 远程桌面</title>")
				htmlStr = strings.ReplaceAll(htmlStr, "<span>TailRemote</span>", "<span>灵域 · CloudRealm 远程桌面</span>")
				out := []byte(htmlStr)
				resp.Body = io.NopCloser(bytes.NewReader(out))
				resp.ContentLength = int64(len(out))
				resp.Header.Set("Content-Length", strconv.Itoa(len(out)))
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
		m.mu.Lock()
		if m.viewerBridges == nil {
			m.viewerBridges = map[string]*viewerBridge{}
		}
		m.viewerBridges[parsed.Host] = &viewerBridge{localAddr: localHost, ln: ln, srv: bridgeSrv}
		m.mu.Unlock()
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
// allowing built-in Mihomo TUN (100.64.0.0/10 -> SR-MESH) and CLI tools (ssh/scp/curl) to reach
// mesh peers transparently without installing the system Tailscale client.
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
	nMethods := int(hdr[1])
	if nMethods > 0 {
		methods := make([]byte, nMethods)
		if _, err := io.ReadFull(conn, methods); err != nil {
			return
		}
	}
	// Reply: SOCKS5, NO AUTHENTICATION REQUIRED
	if _, err := conn.Write([]byte{0x05, 0x00}); err != nil {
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

// isAllowedMeshForwardPort restricts incoming mesh TCP forwarding to an explicit allowlist
// of standard remote-access and local development ports so private agent/proxy control ports
// and arbitrary unauthenticated loopback services are never exposed to mesh peers.
func isAllowedMeshForwardPort(port uint16) bool {
	switch port {
	case 22, // SSH
		80, 443, // HTTP / HTTPS
		3000, 3001, 5173, 8000, 8080, 8443, 8888, 9000, // Local web/dev servers
		3306, 5432, 6379, // MySQL / Postgres / Redis
		3389, 5900: // RDP / VNC
		return true
	default:
		return false
	}
}

// registerTSNetLocalForwarder forwards allowlisted incoming mesh TCP flows (e.g. SSH :22,
// RDP :3389, standard dev servers) arriving on this tsnet node to host OS loopback services.
func registerTSNetLocalForwarder(srv *tsnet.Server) func() {
	return srv.RegisterFallbackTCPHandler(func(src, dst netip.AddrPort) (func(net.Conn), bool) {
		p := dst.Port()
		if !isAllowedMeshForwardPort(p) {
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
