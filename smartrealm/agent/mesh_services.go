package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
)

const (
	meshServicePort    = 19850
	meshDropMaxBytes   = 4 << 30 // 4 GiB max single file transfer
	meshMaxSharedPorts = 20
)

type meshSharedPort struct {
	Port  int    `json:"port"`
	Label string `json:"label"`
	Proto string `json:"proto"` // "http" | "tcp"
}

type meshLocalPortCandidate struct {
	Port   int    `json:"port"`
	Label  string `json:"label"`
	Proto  string `json:"proto"`
	Shared bool   `json:"shared"`
}

type meshPortForwardInfo struct {
	ID          string `json:"id"`
	PeerIP      string `json:"peerIP"`
	PeerName    string `json:"peerName"`
	RemotePort  int    `json:"remotePort"`
	LocalPort   int    `json:"localPort"`
	Label       string `json:"label"`
	Proto       string `json:"proto"`
	ActiveConns int64  `json:"activeConns"`
	StartedAt   int64  `json:"startedAt"`
}

type meshFileTransferInfo struct {
	ID         string `json:"id"`
	Direction  string `json:"direction"` // "in" | "out"
	PeerIP     string `json:"peerIP"`
	PeerName   string `json:"peerName"`
	FileName   string `json:"fileName"`
	BytesDone  int64  `json:"bytesDone"`
	BytesTotal int64  `json:"bytesTotal"`
	SpeedBps   int64  `json:"speedBps"`
	Status     string `json:"status"` // "transferring" | "done" | "error" | "canceled"
	SavedPath  string `json:"savedPath,omitempty"`
	Error      string `json:"error,omitempty"`
	UpdatedAt  int64  `json:"updatedAt"`
}

type meshPeerExtra struct {
	LatencyMs   int              `json:"latencyMs,omitempty"`
	LinkType    string           `json:"linkType,omitempty"`
	OSUser      string           `json:"osUser,omitempty"`
	SSHReady    bool             `json:"sshReady,omitempty"`
	DropReady   bool             `json:"dropReady,omitempty"`
	SharedPorts []meshSharedPort `json:"sharedPorts,omitempty"`
	ProbedAt    int64            `json:"probedAt,omitempty"`
}

type meshPeerInfoPayload struct {
	Name        string           `json:"name"`
	OS          string           `json:"os"`
	OSUser      string           `json:"osUser"`
	SSHReady    bool             `json:"sshReady"`
	SSHPort     int              `json:"sshPort"`
	BuiltinSSH  bool             `json:"builtinSsh"`
	DropReady   bool             `json:"dropReady"`
	DropDir     string           `json:"dropDir"`
	SharedPorts []meshSharedPort `json:"sharedPorts"`
}

type activePortForward struct {
	info        meshPortForwardInfo
	ln          net.Listener
	activeConns atomic.Int64
}

type activeTransferEntry struct {
	info   meshFileTransferInfo
	cancel context.CancelFunc
}

type meshServiceState struct {
	mu            sync.Mutex
	svcLn         net.Listener
	svcSrv        *http.Server
	sshLn         net.Listener
	bgStop        context.CancelFunc
	peerCache     map[string]*meshPeerExtra
	forwards      map[string]*activePortForward
	sshBridges    map[string]*activePortForward
	termTickets   map[string]meshTermTicket
	transfers     []*activeTransferEntry
	transfersByID map[string]*activeTransferEntry
}

func newMeshServiceState() *meshServiceState {
	return &meshServiceState{
		peerCache:     map[string]*meshPeerExtra{},
		forwards:      map[string]*activePortForward{},
		sshBridges:    map[string]*activePortForward{},
		termTickets:   map[string]meshTermTicket{},
		transfersByID: map[string]*activeTransferEntry{},
	}
}

func randomMeshID(prefix string) string {
	var b [6]byte
	_, _ = rand.Read(b[:])
	return prefix + "-" + hex.EncodeToString(b[:])
}

func isReservedAgentPort(port int) bool {
	if port < 1024 || port > 65535 {
		return true
	}
	switch port {
	case managedMixedPort, meshSocksPort, meshServicePort, remoteDirectPort:
		return true
	}
	return false
}

func sanitizeSharedPorts(in []meshSharedPort) []meshSharedPort {
	seen := map[int]bool{}
	out := make([]meshSharedPort, 0, len(in))
	for _, p := range in {
		if isReservedAgentPort(p.Port) || seen[p.Port] {
			continue
		}
		seen[p.Port] = true
		proto := strings.ToLower(strings.TrimSpace(p.Proto))
		if proto != "tcp" {
			proto = "http"
		}
		lbl := strings.TrimSpace(p.Label)
		if lbl == "" {
			lbl = defaultPortLabel(p.Port)
		}
		lbl = truncateRunes(lbl, 28, false)
		out = append(out, meshSharedPort{
			Port:  p.Port,
			Label: lbl,
			Proto: proto,
		})
		if len(out) >= meshMaxSharedPorts {
			break
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Port < out[j].Port })
	return out
}

func defaultPortLabel(port int) string {
	switch port {
	case 3000:
		return "Web 应用"
	case 3001:
		return "Web 服务"
	case 3306:
		return "MySQL"
	case 4000:
		return "Dev 服务"
	case 5000:
		return "API 服务"
	case 5173, 5174:
		return "Vite 开发"
	case 5432:
		return "PostgreSQL"
	case 6379:
		return "Redis"
	case 7860:
		return "WebUI"
	case 8000, 8080, 8081:
		return "HTTP 服务"
	case 8443:
		return "HTTPS 服务"
	case 8888:
		return "Jupyter"
	case 9000:
		return "Web 控制台"
	case 11434:
		return "Ollama"
	case 18789:
		return "本地网关"
	default:
		return fmt.Sprintf("端口 %d", port)
	}
}

func defaultPortProto(port int) string {
	switch port {
	case 3306, 5432, 6379:
		return "tcp"
	default:
		return "http"
	}
}

func isLocalPortListening(port int) bool {
	for _, host := range []string{"127.0.0.1", "[::1]"} {
		conn, err := net.DialTimeout("tcp", fmt.Sprintf("%s:%d", host, port), 140*time.Millisecond)
		if err == nil {
			_ = conn.Close()
			return true
		}
	}
	return false
}

// DiscoverLocalPorts probes common local development & AI service ports in parallel (<150ms).
func (m *MeshManager) DiscoverLocalPorts() []meshLocalPortCandidate {
	common := []int{3000, 3001, 4000, 5000, 5173, 5174, 7860, 8000, 8080, 8081, 8443, 8888, 9000, 11434, 18789, 5432, 3306, 6379}
	sharedMap := map[int]meshSharedPort{}
	for _, sp := range m.GetSharedPorts() {
		sharedMap[sp.Port] = sp
	}
	type res struct {
		port int
		up   bool
	}
	ch := make(chan res, len(common))
	for _, p := range common {
		go func(port int) {
			ch <- res{port: port, up: !isReservedAgentPort(port) && isLocalPortListening(port)}
		}(p)
	}
	var out []meshLocalPortCandidate
	for range common {
		r := <-ch
		if !r.up {
			continue
		}
		lbl := defaultPortLabel(r.port)
		proto := defaultPortProto(r.port)
		sp, isShared := sharedMap[r.port]
		if isShared {
			if sp.Label != "" {
				lbl = sp.Label
			}
			if sp.Proto != "" {
				proto = sp.Proto
			}
		}
		out = append(out, meshLocalPortCandidate{
			Port:   r.port,
			Label:  lbl,
			Proto:  proto,
			Shared: isShared,
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Port < out[j].Port })
	return out
}

func (m *MeshManager) GetSharedPorts() []meshSharedPort {
	if m == nil || m.cfg == nil {
		return []meshSharedPort{}
	}
	m.mu.Lock()
	cp := append([]meshSharedPort(nil), m.cfg.MeshSharedPorts...)
	m.mu.Unlock()
	if cp == nil {
		return []meshSharedPort{}
	}
	return cp
}

func (m *MeshManager) SetSharedPorts(ports []meshSharedPort) []meshSharedPort {
	clean := sanitizeSharedPorts(ports)
	m.mu.Lock()
	m.cfg.MeshSharedPorts = clean
	m.mu.Unlock()
	_ = saveConfig(m.cfgPath, m.cfg)
	return clean
}

func (m *MeshManager) isDynamicSharedPort(port uint16) bool {
	if m == nil || m.cfg == nil {
		return false
	}
	p := int(port)
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, sp := range m.cfg.MeshSharedPorts {
		if sp.Port == p {
			return true
		}
	}
	return false
}

// sanitizeDropFileName strips any path components, control characters, and OS-illegal filename characters.
func sanitizeDropFileName(raw string) string {
	s := strings.TrimSpace(raw)
	s = strings.ReplaceAll(s, "\\", "/")
	if idx := strings.LastIndex(s, "/"); idx >= 0 {
		s = s[idx+1:]
	}
	s = strings.Map(func(r rune) rune {
		if r < 32 || r == 127 {
			return -1
		}
		switch r {
		case '<', '>', ':', '"', '/', '\\', '|', '?', '*':
			return '_'
		}
		return r
	}, s)
	s = strings.Trim(s, " .")
	if s == "" || s == "." || s == ".." {
		return "file-" + time.Now().Format("150405")
	}
	if len(s) > 160 {
		ext := filepath.Ext(s)
		if len(ext) > 16 {
			ext = ""
		}
		base := strings.TrimSuffix(s, ext)
		s = truncateRunes(base, 140, false) + ext
	}
	return s
}

func meshDropDir() string {
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return filepath.Join(agentDataDir(), "downloads")
	}
	return filepath.Join(home, "Downloads", "SmartRealm")
}

func expandHomePath(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return ""
	}
	if p == "~" || strings.HasPrefix(p, "~/") || strings.HasPrefix(p, `~\`) {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			if p == "~" {
				return home
			}
			return filepath.Join(home, p[2:])
		}
	}
	return filepath.Clean(p)
}

func (m *MeshManager) EffectiveDropDir() string {
	if m != nil && m.cfg != nil {
		m.mu.Lock()
		custom := strings.TrimSpace(m.cfg.MeshDropDir)
		m.mu.Unlock()
		if custom != "" {
			return expandHomePath(custom)
		}
	}
	return meshDropDir()
}

func (m *MeshManager) SetDropDir(raw string) (string, error) {
	cleaned := expandHomePath(raw)
	if cleaned == "" {
		m.mu.Lock()
		m.cfg.MeshDropDir = ""
		m.mu.Unlock()
		_ = saveConfig(m.cfgPath, m.cfg)
		return meshDropDir(), nil
	}
	if !filepath.IsAbs(cleaned) {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			cleaned = filepath.Join(home, cleaned)
		}
	}
	if err := os.MkdirAll(cleaned, 0o755); err != nil {
		return "", fmt.Errorf("目录不可写或无法创建：%w", err)
	}
	m.mu.Lock()
	m.cfg.MeshDropDir = cleaned
	m.mu.Unlock()
	_ = saveConfig(m.cfgPath, m.cfg)
	return cleaned, nil
}

// resolveDropTargetDir maps a sender-specified destination ("default", "desktop", "downloads", or custom path)
// to a concrete local directory on the receiver.
func (m *MeshManager) resolveDropTargetDir(dest string) string {
	dest = strings.TrimSpace(dest)
	home, _ := os.UserHomeDir()
	switch strings.ToLower(dest) {
	case "", "default":
		return m.EffectiveDropDir()
	case "desktop":
		if home != "" {
			return filepath.Join(home, "Desktop")
		}
		return m.EffectiveDropDir()
	case "downloads":
		if home != "" {
			return filepath.Join(home, "Downloads")
		}
		return m.EffectiveDropDir()
	default:
		if strings.HasPrefix(dest, "custom:") {
			dest = strings.TrimSpace(strings.TrimPrefix(dest, "custom:"))
		}
		if dest == "" {
			return m.EffectiveDropDir()
		}
		resolved := expandHomePath(dest)
		if !filepath.IsAbs(resolved) && home != "" {
			resolved = filepath.Join(home, resolved)
		}
		// Reject root/system paths (including subdirectories) to prevent accidental writes outside user directories
		low := strings.ToLower(filepath.ToSlash(filepath.Clean(resolved)))
		isBlockedSysPath := low == "/" || low == "" ||
			low == "/etc" || strings.HasPrefix(low, "/etc/") ||
			low == "/usr" || strings.HasPrefix(low, "/usr/") ||
			low == "/bin" || strings.HasPrefix(low, "/bin/") ||
			low == "/sbin" || strings.HasPrefix(low, "/sbin/") ||
			low == "/system" || strings.HasPrefix(low, "/system/") ||
			low == "/library" || strings.HasPrefix(low, "/library/") ||
			low == "c:/windows" || strings.HasPrefix(low, "c:/windows/") ||
			low == "c:/program files" || strings.HasPrefix(low, "c:/program files/") ||
			low == "c:/program files (x86)" || strings.HasPrefix(low, "c:/program files (x86)/")
		if isBlockedSysPath {
			return m.EffectiveDropDir()
		}
		return resolved
	}
}

func uniqueDropFilePath(dir, name string) string {
	base := filepath.Join(dir, name)
	if _, err := os.Stat(base); errors.Is(err, os.ErrNotExist) {
		return base
	}
	ext := filepath.Ext(name)
	stem := strings.TrimSuffix(name, ext)
	for i := 1; i < 1000; i++ {
		cand := filepath.Join(dir, fmt.Sprintf("%s (%d)%s", stem, i, ext))
		if _, err := os.Stat(cand); errors.Is(err, os.ErrNotExist) {
			return cand
		}
	}
	return filepath.Join(dir, fmt.Sprintf("%s-%d%s", stem, time.Now().Unix(), ext))
}

func formatBytesShort(n int64) string {
	if n < 1024 {
		return fmt.Sprintf("%d B", n)
	}
	f := float64(n)
	units := []string{"KB", "MB", "GB", "TB"}
	for _, u := range units {
		f /= 1024
		if f < 1024 {
			return fmt.Sprintf("%.1f %s", f, u)
		}
	}
	return fmt.Sprintf("%.1f TB", f)
}

func (m *MeshManager) ensureServiceState() *meshServiceState {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.svcState == nil {
		m.svcState = newMeshServiceState()
	}
	return m.svcState
}

func (m *MeshManager) startMeshServices(srv *tsnet.Server) {
	ss := m.ensureServiceState()
	ln, err := srv.Listen("tcp", fmt.Sprintf(":%d", meshServicePort))
	if err != nil {
		log.Printf("tsnet: mesh service listen :%d failed: %v", meshServicePort, err)
		return
	}
	httpSrv := &http.Server{
		Handler:           m.newMeshServiceHTTPHandler(),
		ReadHeaderTimeout: 10 * time.Second,
	}
	bgCtx, bgCancel := context.WithCancel(context.Background())

	ss.mu.Lock()
	ss.svcLn = ln
	ss.svcSrv = httpSrv
	ss.bgStop = bgCancel
	ss.mu.Unlock()

	go func() {
		_ = httpSrv.Serve(ln)
	}()
	m.startMeshSSHServer(srv)
	go m.peerProbeBackgroundLoop(bgCtx)
	log.Printf("tsnet: mesh peer service listener ready on :%d", meshServicePort)
}

func (m *MeshManager) stopMeshServices() {
	m.mu.Lock()
	ss := m.svcState
	m.mu.Unlock()
	if ss == nil {
		return
	}

	ss.mu.Lock()
	bgStop := ss.bgStop
	svcSrv := ss.svcSrv
	svcLn := ss.svcLn
	sshLn := ss.sshLn
	fwds := ss.forwards
	sshs := ss.sshBridges
	ss.bgStop = nil
	ss.svcSrv = nil
	ss.svcLn = nil
	ss.sshLn = nil
	ss.forwards = map[string]*activePortForward{}
	ss.sshBridges = map[string]*activePortForward{}
	for _, tr := range ss.transfers {
		if tr.cancel != nil {
			tr.cancel()
		}
	}
	ss.mu.Unlock()

	if bgStop != nil {
		bgStop()
	}
	if sshLn != nil {
		_ = sshLn.Close()
	}
	for _, f := range fwds {
		if f != nil && f.ln != nil {
			_ = f.ln.Close()
		}
	}
	for _, f := range sshs {
		if f != nil && f.ln != nil {
			_ = f.ln.Close()
		}
	}
	if svcSrv != nil {
		shCtx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
		_ = svcSrv.Shutdown(shCtx)
		cancel()
	}
	if svcLn != nil {
		_ = svcLn.Close()
	}
}

func (m *MeshManager) newMeshServiceHTTPHandler() http.Handler {
	mux := http.NewServeMux()
	checkMeshPeer := func(r *http.Request) (string, bool) {
		host, _, err := net.SplitHostPort(r.RemoteAddr)
		if err != nil {
			host = r.RemoteAddr
		}
		if isMeshCGNATAddr(host) {
			return host, true
		}
		// Allow loopback for unit tests
		if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
			return host, true
		}
		return host, false
	}

	mux.HandleFunc("/mesh/info", func(w http.ResponseWriter, r *http.Request) {
		if _, ok := checkMeshPeer(r); !ok {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		m.mu.Lock()
		selfName := m.selfName
		m.mu.Unlock()
		if selfName == "" {
			selfName = detectComputerName()
		}
		payload := meshPeerInfoPayload{
			Name:        selfName,
			OS:          runtime.GOOS,
			OSUser:      detectOSUser(),
			SSHReady:    true,
			SSHPort:     meshSSHPort,
			BuiltinSSH:  true,
			DropReady:   true,
			DropDir:     m.EffectiveDropDir(),
			SharedPorts: m.GetSharedPorts(),
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(payload)
	})

	mux.HandleFunc("/mesh/term-ticket", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		peerIP, ok := checkMeshPeer(r)
		if !ok {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		ticket := m.issueTermTicket(peerIP)
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":      true,
			"ticket":  ticket,
			"sshPort": meshSSHPort,
			"os":      runtime.GOOS,
			"osUser":  detectOSUser(),
		})
	})

	mux.HandleFunc("/mesh/drop", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		peerIP, ok := checkMeshPeer(r)
		if !ok {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		rawName := r.URL.Query().Get("name")
		if rawName == "" {
			rawName = r.Header.Get("X-SR-File-Name")
		}
		fileName := sanitizeDropFileName(rawName)
		peerName := strings.TrimSpace(r.URL.Query().Get("from"))
		if peerName == "" {
			peerName = peerIP
		}
		destSpec := strings.TrimSpace(r.URL.Query().Get("dest"))
		totalBytes := r.ContentLength
		if totalBytes > meshDropMaxBytes {
			http.Error(w, "file too large (max 4 GiB)", http.StatusRequestEntityTooLarge)
			return
		}

		dropDir := m.resolveDropTargetDir(destSpec)
		if err := os.MkdirAll(dropDir, 0o755); err != nil {
			http.Error(w, "cannot create destination directory: "+err.Error(), http.StatusInternalServerError)
			return
		}
		finalPath := uniqueDropFilePath(dropDir, fileName)
		partPath := finalPath + ".part"
		f, err := os.OpenFile(partPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
		if err != nil {
			http.Error(w, "cannot open file for write", http.StatusInternalServerError)
			return
		}

		trCtx, cancel := context.WithCancel(r.Context())
		defer cancel()
		trID := m.registerTransfer(meshFileTransferInfo{
			ID:         randomMeshID("in"),
			Direction:  "in",
			PeerIP:     peerIP,
			PeerName:   peerName,
			FileName:   filepath.Base(finalPath),
			BytesTotal: totalBytes,
			Status:     "transferring",
			UpdatedAt:  time.Now().Unix(),
		}, cancel)

		buf := make([]byte, 128*1024)
		var written int64
		started := time.Now()
		lastTick := started
		limited := io.LimitReader(r.Body, meshDropMaxBytes+1)
		var copyErr error
		for {
			select {
			case <-trCtx.Done():
				copyErr = trCtx.Err()
			default:
			}
			if copyErr != nil {
				break
			}
			nr, er := limited.Read(buf)
			if nr > 0 {
				nw, ew := f.Write(buf[:nr])
				written += int64(nw)
				if written > meshDropMaxBytes {
					copyErr = errors.New("文件超过 4 GiB 上限")
					break
				}
				if ew != nil {
					copyErr = ew
					break
				}
				if time.Since(lastTick) >= 200*time.Millisecond {
					elapsed := time.Since(started).Seconds()
					spd := int64(0)
					if elapsed > 0.05 {
						spd = int64(float64(written) / elapsed)
					}
					m.updateTransferProgress(trID, written, totalBytes, spd)
					lastTick = time.Now()
				}
			}
			if er == io.EOF {
				break
			}
			if er != nil {
				copyErr = er
				break
			}
		}
		_ = f.Close()
		if copyErr != nil {
			_ = os.Remove(partPath)
			status := "error"
			if errors.Is(copyErr, context.Canceled) {
				status = "canceled"
			}
			m.finishTransfer(trID, written, written, status, "", copyErr.Error())
			http.Error(w, copyErr.Error(), http.StatusBadRequest)
			return
		}
		if err := os.Rename(partPath, finalPath); err != nil {
			_ = os.Remove(partPath)
			m.finishTransfer(trID, written, written, "error", "", err.Error())
			http.Error(w, "finalize file failed", http.StatusInternalServerError)
			return
		}
		m.finishTransfer(trID, written, written, "done", finalPath, "")
		log.Printf("mesh-drop: received %s (%s) from %s -> %s", filepath.Base(finalPath), formatBytesShort(written), peerName, finalPath)
		go notifyOS("灵域 · 收到跨设备文件", fmt.Sprintf("%s 发来 %s（%s），已保存到 %s", peerName, filepath.Base(finalPath), formatBytesShort(written), filepath.Dir(finalPath)))

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":        true,
			"fileName":  filepath.Base(finalPath),
			"bytes":     written,
			"savedPath": finalPath,
		})
	})

	return mux
}

func (m *MeshManager) registerTransfer(info meshFileTransferInfo, cancel context.CancelFunc) string {
	ss := m.ensureServiceState()
	ss.mu.Lock()
	defer ss.mu.Unlock()
	entry := &activeTransferEntry{info: info, cancel: cancel}
	ss.transfers = append([]*activeTransferEntry{entry}, ss.transfers...)
	if len(ss.transfers) > 16 {
		removed := ss.transfers[16:]
		ss.transfers = ss.transfers[:16]
		for _, r := range removed {
			delete(ss.transfersByID, r.info.ID)
		}
	}
	ss.transfersByID[info.ID] = entry
	return info.ID
}

func (m *MeshManager) updateTransferProgress(id string, done, total, speed int64) {
	ss := m.ensureServiceState()
	ss.mu.Lock()
	defer ss.mu.Unlock()
	if e, ok := ss.transfersByID[id]; ok {
		e.info.BytesDone = done
		if total > 0 {
			e.info.BytesTotal = total
		}
		e.info.SpeedBps = speed
		e.info.UpdatedAt = time.Now().Unix()
	}
}

func (m *MeshManager) finishTransfer(id string, done, total int64, status, savedPath, errMsg string) {
	ss := m.ensureServiceState()
	ss.mu.Lock()
	defer ss.mu.Unlock()
	if e, ok := ss.transfersByID[id]; ok {
		e.info.BytesDone = done
		if total > 0 {
			e.info.BytesTotal = total
		}
		e.info.SpeedBps = 0
		e.info.Status = status
		e.info.SavedPath = savedPath
		e.info.Error = errMsg
		e.info.UpdatedAt = time.Now().Unix()
		e.cancel = nil
	}
}

func (m *MeshManager) CancelTransfer(id string) bool {
	ss := m.ensureServiceState()
	ss.mu.Lock()
	e := ss.transfersByID[id]
	var cancel context.CancelFunc
	if e != nil && e.info.Status == "transferring" {
		cancel = e.cancel
		e.info.Status = "canceled"
		e.info.UpdatedAt = time.Now().Unix()
	}
	ss.mu.Unlock()
	if cancel != nil {
		cancel()
		return true
	}
	return false
}

func (m *MeshManager) ClearFinishedTransfers() {
	ss := m.ensureServiceState()
	ss.mu.Lock()
	defer ss.mu.Unlock()
	kept := make([]*activeTransferEntry, 0, len(ss.transfers))
	nextMap := map[string]*activeTransferEntry{}
	for _, e := range ss.transfers {
		if e.info.Status == "transferring" {
			kept = append(kept, e)
			nextMap[e.info.ID] = e
		}
	}
	ss.transfers = kept
	ss.transfersByID = nextMap
}

func (m *MeshManager) SnapshotTransfers() []meshFileTransferInfo {
	ss := m.ensureServiceState()
	ss.mu.Lock()
	defer ss.mu.Unlock()
	out := make([]meshFileTransferInfo, 0, len(ss.transfers))
	for _, e := range ss.transfers {
		out = append(out, e.info)
	}
	return out
}

func (m *MeshManager) SnapshotPortForwards() []meshPortForwardInfo {
	ss := m.ensureServiceState()
	ss.mu.Lock()
	defer ss.mu.Unlock()
	out := make([]meshPortForwardInfo, 0, len(ss.forwards))
	for _, f := range ss.forwards {
		info := f.info
		info.ActiveConns = f.activeConns.Load()
		out = append(out, info)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].StartedAt > out[j].StartedAt })
	return out
}

func (m *MeshManager) peerProbeBackgroundLoop(ctx context.Context) {
	// Initial quick probe 2.5s after mesh comes up
	select {
	case <-ctx.Done():
		return
	case <-time.After(2500 * time.Millisecond):
	}
	m.PingAllPeers(ctx)

	ticker := time.NewTicker(25 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			m.PingAllPeers(ctx)
		}
	}
}

// PingAllPeers measures real WireGuard latency and queries /mesh/info on all online peers concurrently.
func (m *MeshManager) PingAllPeers(ctx context.Context) map[string]*meshPeerExtra {
	st, ok := m.QueryMeshState()
	if !ok || !st.Running {
		return map[string]*meshPeerExtra{}
	}
	var wg sync.WaitGroup
	for _, p := range st.Peers {
		if p.Self || !p.Online || !isMeshCGNATAddr(p.IP) {
			continue
		}
		wg.Add(1)
		go func(ip string) {
			defer wg.Done()
			_, _ = m.PingPeer(ctx, ip)
		}(p.IP)
	}
	wg.Wait()
	ss := m.ensureServiceState()
	ss.mu.Lock()
	defer ss.mu.Unlock()
	cp := make(map[string]*meshPeerExtra, len(ss.peerCache))
	for k, v := range ss.peerCache {
		vc := *v
		cp[k] = &vc
	}
	return cp
}

// PingPeer performs a real disco Ping + queries peer's :19850/mesh/info over tsnet.
func (m *MeshManager) PingPeer(ctx context.Context, peerIP string) (*meshPeerExtra, error) {
	peerIP = strings.TrimSpace(peerIP)
	addr, err := netip.ParseAddr(peerIP)
	if err != nil || !meshCGNATPrefix.Contains(addr) {
		return nil, errors.New("无效的组网 IP")
	}
	m.mu.Lock()
	srv := m.srv
	running := m.running
	m.mu.Unlock()
	if !running || srv == nil {
		return nil, errors.New("内置异地组网未运行")
	}

	extra := &meshPeerExtra{ProbedAt: time.Now().Unix()}
	// 1. Disco ping for true P2P vs DERP path & ms latency
	if lc, lerr := srv.LocalClient(); lerr == nil && lc != nil {
		pctx, cancel := context.WithTimeout(ctx, 3*time.Second)
		pr, perr := lc.Ping(pctx, addr, tailcfg.PingDisco)
		cancel()
		if perr == nil && pr != nil && pr.Err == "" {
			ms := int(pr.LatencySeconds * 1000)
			if ms < 1 {
				ms = 1
			}
			extra.LatencyMs = ms
			if strings.TrimSpace(pr.Endpoint) != "" {
				extra.LinkType = "P2P 直连"
			} else if pr.DERPRegionCode != "" {
				rc := strings.ToLower(pr.DERPRegionCode)
				if strings.Contains(rc, "cn") || strings.Contains(rc, "tencent") {
					extra.LinkType = "国内中继"
				} else {
					extra.LinkType = "中继 " + pr.DERPRegionCode
				}
			}
		}
	}

	// 2. Query peer /mesh/info over tsnet for shared ports, OS user, SSH readiness, and drop support
	infoCtx, infoCancel := context.WithTimeout(ctx, 2500*time.Millisecond)
	defer infoCancel()
	cli := &http.Client{
		Timeout: 2500 * time.Millisecond,
		Transport: &http.Transport{
			DialContext:       srv.Dial,
			DisableKeepAlives: true,
		},
	}
	req, _ := http.NewRequestWithContext(infoCtx, http.MethodGet, fmt.Sprintf("http://%s:%d/mesh/info", peerIP, meshServicePort), nil)
	if resp, rerr := cli.Do(req); rerr == nil {
		var payload meshPeerInfoPayload
		if resp.StatusCode == http.StatusOK && json.NewDecoder(io.LimitReader(resp.Body, 16384)).Decode(&payload) == nil {
			extra.OSUser = strings.TrimSpace(payload.OSUser)
			extra.SSHReady = payload.SSHReady
			extra.DropReady = payload.DropReady
			extra.SharedPorts = sanitizeSharedPorts(payload.SharedPorts)
		}
		_ = resp.Body.Close()
	}

	ss := m.ensureServiceState()
	ss.mu.Lock()
	if prev := ss.peerCache[peerIP]; prev != nil {
		if extra.LatencyMs == 0 && prev.LatencyMs > 0 {
			extra.LatencyMs = prev.LatencyMs
		}
		if extra.LinkType == "" && prev.LinkType != "" {
			extra.LinkType = prev.LinkType
		}
	}
	ss.peerCache[peerIP] = extra
	ss.mu.Unlock()
	return extra, nil
}

// SendFileStream streams a file directly over tsnet to a peer's /mesh/drop endpoint with progress tracking.
func (m *MeshManager) SendFileStream(ctx context.Context, peerIP, peerName, fileName, dest string, totalSize int64, body io.Reader) (meshFileTransferInfo, error) {
	peerIP = strings.TrimSpace(peerIP)
	if !isMeshCGNATAddr(peerIP) {
		return meshFileTransferInfo{}, errors.New("目标专网 IP 无效")
	}
	m.mu.Lock()
	srv := m.srv
	running := m.running
	selfName := m.selfName
	m.mu.Unlock()
	if !running || srv == nil {
		return meshFileTransferInfo{}, errors.New("请先开启异地组网")
	}
	if selfName == "" {
		selfName = detectComputerName()
	}
	cleanName := sanitizeDropFileName(fileName)
	if peerName == "" {
		peerName = peerIP
	}

	trCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	trID := m.registerTransfer(meshFileTransferInfo{
		ID:         randomMeshID("out"),
		Direction:  "out",
		PeerIP:     peerIP,
		PeerName:   peerName,
		FileName:   cleanName,
		BytesTotal: totalSize,
		Status:     "transferring",
		UpdatedAt:  time.Now().Unix(),
	}, cancel)

	pr, pw := io.Pipe()
	started := time.Now()
	var sent atomic.Int64
	go func() {
		buf := make([]byte, 128*1024)
		lastTick := started
		for {
			select {
			case <-trCtx.Done():
				_ = pw.CloseWithError(trCtx.Err())
				return
			default:
			}
			nr, er := body.Read(buf)
			if nr > 0 {
				nw, ew := pw.Write(buf[:nr])
				cur := sent.Add(int64(nw))
				if ew != nil {
					_ = pw.CloseWithError(ew)
					return
				}
				if time.Since(lastTick) >= 180*time.Millisecond {
					elapsed := time.Since(started).Seconds()
					spd := int64(0)
					if elapsed > 0.05 {
						spd = int64(float64(cur) / elapsed)
					}
					m.updateTransferProgress(trID, cur, totalSize, spd)
					lastTick = time.Now()
				}
			}
			if er == io.EOF {
				_ = pw.Close()
				return
			}
			if er != nil {
				_ = pw.CloseWithError(er)
				return
			}
		}
	}()

	targetURL := fmt.Sprintf("http://%s:%d/mesh/drop?name=%s&from=%s&dest=%s",
		peerIP, meshServicePort, url.QueryEscape(cleanName), url.QueryEscape(selfName), url.QueryEscape(strings.TrimSpace(dest)))
	req, err := http.NewRequestWithContext(trCtx, http.MethodPost, targetURL, pr)
	if err != nil {
		m.finishTransfer(trID, 0, totalSize, "error", "", err.Error())
		return meshFileTransferInfo{}, err
	}
	if totalSize >= 0 {
		req.ContentLength = totalSize
	}
	req.Header.Set("Content-Type", "application/octet-stream")
	cli := &http.Client{
		Transport: &http.Transport{
			DialContext:       srv.Dial,
			DisableKeepAlives: true,
		},
	}
	resp, err := cli.Do(req)
	if err != nil {
		status := "error"
		msg := friendlyDialErr(err)
		if errors.Is(err, context.Canceled) {
			status = "canceled"
			msg = "已取消传输"
		} else if strings.Contains(strings.ToLower(err.Error()), "refused") {
			msg = "对方客户端尚未升级到 v2.6.0（不支持跨设备隔空直传）"
		}
		m.finishTransfer(trID, sent.Load(), totalSize, status, "", msg)
		return meshFileTransferInfo{}, errors.New(msg)
	}
	rawResp, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		msg := strings.TrimSpace(string(rawResp))
		if msg == "" {
			msg = fmt.Sprintf("对方接收失败 (HTTP %d)", resp.StatusCode)
		}
		m.finishTransfer(trID, sent.Load(), totalSize, "error", "", msg)
		return meshFileTransferInfo{}, errors.New(msg)
	}

	doneBytes := sent.Load()
	var dropAck struct {
		SavedPath string `json:"savedPath"`
	}
	_ = json.Unmarshal(rawResp, &dropAck)
	m.finishTransfer(trID, doneBytes, doneBytes, "done", dropAck.SavedPath, "")
	log.Printf("mesh-drop: sent %s (%s) -> %s (%s) saved=%s", cleanName, formatBytesShort(doneBytes), peerName, peerIP, dropAck.SavedPath)
	ss := m.ensureServiceState()
	ss.mu.Lock()
	var finalInfo meshFileTransferInfo
	if e := ss.transfersByID[trID]; e != nil {
		finalInfo = e.info
	}
	ss.mu.Unlock()
	return finalInfo, nil
}

// StartPortForward binds a local loopback port and forwards TCP traffic over tsnet to peerIP:remotePort.
func (m *MeshManager) StartPortForward(peerIP, peerName string, remotePort int, label, proto string, openBrowser bool) (meshPortForwardInfo, error) {
	peerIP = strings.TrimSpace(peerIP)
	if !isMeshCGNATAddr(peerIP) {
		return meshPortForwardInfo{}, errors.New("目标专网 IP 无效")
	}
	if remotePort < 1 || remotePort > 65535 {
		return meshPortForwardInfo{}, errors.New("端口号无效")
	}
	m.mu.Lock()
	srv := m.srv
	running := m.running
	m.mu.Unlock()
	if !running || srv == nil {
		return meshPortForwardInfo{}, errors.New("请先开启异地组网")
	}
	if proto != "tcp" {
		proto = "http"
	}
	if strings.TrimSpace(label) == "" {
		label = defaultPortLabel(remotePort)
	}
	if strings.TrimSpace(peerName) == "" {
		peerName = peerIP
	}

	key := fmt.Sprintf("%s:%d", peerIP, remotePort)
	ss := m.ensureServiceState()
	ss.mu.Lock()
	if existing := ss.forwards[key]; existing != nil {
		info := existing.info
		info.ActiveConns = existing.activeConns.Load()
		ss.mu.Unlock()
		if openBrowser && info.Proto == "http" {
			openLocalHTTPURL(fmt.Sprintf("http://127.0.0.1:%d", info.LocalPort))
		}
		return info, nil
	}
	ss.mu.Unlock()

	// Prefer the exact same local port for zero-friction localhost:<port>; fall back to ephemeral port if busy.
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", remotePort))
	if err != nil {
		ln, err = net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return meshPortForwardInfo{}, fmt.Errorf("无法监听本地转发端口: %w", err)
		}
	}
	localPort := ln.Addr().(*net.TCPAddr).Port
	fwd := &activePortForward{
		info: meshPortForwardInfo{
			ID:         key,
			PeerIP:     peerIP,
			PeerName:   peerName,
			RemotePort: remotePort,
			LocalPort:  localPort,
			Label:      label,
			Proto:      proto,
			StartedAt:  time.Now().Unix(),
		},
		ln: ln,
	}

	ss.mu.Lock()
	ss.forwards[key] = fwd
	ss.mu.Unlock()

	target := net.JoinHostPort(peerIP, strconv.Itoa(remotePort))
	go func() {
		for {
			conn, aerr := ln.Accept()
			if aerr != nil {
				return
			}
			go func(c net.Conn) {
				fwd.activeConns.Add(1)
				defer fwd.activeConns.Add(-1)
				dctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				up, derr := srv.Dial(dctx, "tcp", target)
				cancel()
				if derr != nil {
					_ = c.Close()
					return
				}
				pipeBidirectional(c, up)
			}(conn)
		}
	}()

	log.Printf("mesh-forward: 127.0.0.1:%d -> %s (%s)", localPort, target, label)
	if openBrowser && proto == "http" {
		openLocalHTTPURL(fmt.Sprintf("http://127.0.0.1:%d", localPort))
	}
	return fwd.info, nil
}

func (m *MeshManager) StopPortForward(id string) bool {
	ss := m.ensureServiceState()
	ss.mu.Lock()
	fwd := ss.forwards[id]
	delete(ss.forwards, id)
	ss.mu.Unlock()
	if fwd != nil && fwd.ln != nil {
		_ = fwd.ln.Close()
		log.Printf("mesh-forward: stopped %s (local :%d)", id, fwd.info.LocalPort)
		return true
	}
	return false
}

// OpenPeerTerminal connects to the peer's built-in passwordless SmartRealm SSH server (:19851,
// works identically on macOS, Windows ConPTY & Linux with zero OS password or sshd setup)
// via a reusable loopback bridge over tsnet and launches the local OS terminal.
func (m *MeshManager) OpenPeerTerminal(ctx context.Context, peerIP, peerName, peerOS string) (sshCmd string, localPort int, err error) {
	peerIP = strings.TrimSpace(peerIP)
	if !isMeshCGNATAddr(peerIP) {
		return "", 0, errors.New("目标专网 IP 无效")
	}
	m.mu.Lock()
	srv := m.srv
	running := m.running
	m.mu.Unlock()
	if !running || srv == nil {
		return "", 0, errors.New("请先开启异地组网")
	}

	// 1. Request a one-time 60s passwordless terminal ticket from peer's :19850/mesh/term-ticket over tsnet
	cli := &http.Client{
		Timeout: 4 * time.Second,
		Transport: &http.Transport{
			DialContext:       srv.Dial,
			DisableKeepAlives: true,
		},
	}
	treq, _ := http.NewRequestWithContext(ctx, http.MethodPost, fmt.Sprintf("http://%s:%d/mesh/term-ticket", peerIP, meshServicePort), nil)
	tresp, terr := cli.Do(treq)
	if terr != nil {
		return "", 0, fmt.Errorf("无法连接对端灵域终端服务（%s）：请确认对方在线且已升级至 v2.6.1", friendlyDialErr(terr))
	}
	var ticketResp struct {
		OK      bool   `json:"ok"`
		Ticket  string `json:"ticket"`
		SSHPort int    `json:"sshPort"`
		OS      string `json:"os"`
		OSUser  string `json:"osUser"`
	}
	_ = json.NewDecoder(io.LimitReader(tresp.Body, 4096)).Decode(&ticketResp)
	_ = tresp.Body.Close()
	if tresp.StatusCode == http.StatusNotFound {
		return "", 0, errors.New("对方客户端尚未升级到 v2.6.1，请先在对方灵域里更新版本以启用免密终端（支持 Windows/macOS 免配 SSH）")
	}
	if tresp.StatusCode != http.StatusOK || !ticketResp.OK || strings.TrimSpace(ticketResp.Ticket) == "" {
		return "", 0, fmt.Errorf("申请对端免密终端票据失败 (HTTP %d)", tresp.StatusCode)
	}
	targetPort := ticketResp.SSHPort
	if targetPort <= 0 {
		targetPort = meshSSHPort
	}

	// 2. Reuse or create loopback TCP bridge -> tsnet -> peerIP:19851
	ss := m.ensureServiceState()
	bridgeKey := fmt.Sprintf("%s:%d", peerIP, targetPort)
	ss.mu.Lock()
	bridge := ss.sshBridges[bridgeKey]
	ss.mu.Unlock()
	if bridge == nil {
		ln, lerr := net.Listen("tcp", "127.0.0.1:0")
		if lerr != nil {
			return "", 0, fmt.Errorf("无法创建本地终端隧道端口: %w", lerr)
		}
		lp := ln.Addr().(*net.TCPAddr).Port
		bridge = &activePortForward{
			info: meshPortForwardInfo{
				ID:         "ssh-" + bridgeKey,
				PeerIP:     peerIP,
				PeerName:   peerName,
				RemotePort: targetPort,
				LocalPort:  lp,
				Label:      "SSH",
				Proto:      "tcp",
				StartedAt:  time.Now().Unix(),
			},
			ln: ln,
		}
		ss.mu.Lock()
		ss.sshBridges[bridgeKey] = bridge
		ss.mu.Unlock()
		target := net.JoinHostPort(peerIP, strconv.Itoa(targetPort))
		go func() {
			for {
				c, aerr := ln.Accept()
				if aerr != nil {
					return
				}
				go func(conn net.Conn) {
					dctx, dcancel := context.WithTimeout(context.Background(), 10*time.Second)
					up, uerr := srv.Dial(dctx, "tcp", target)
					dcancel()
					if uerr != nil {
						_ = conn.Close()
						return
					}
					pipeBidirectional(conn, up)
				}(c)
			}
		}()
	}

	localPort = bridge.info.LocalPort
	nullHosts := "/dev/null"
	if runtime.GOOS == "windows" {
		nullHosts = "NUL"
	}
	sshCmd = fmt.Sprintf(
		"ssh -t -o StrictHostKeyChecking=no -o UserKnownHostsFile=%s -o LogLevel=ERROR -p %d %s%s@127.0.0.1",
		nullHosts, localPort, meshTermTicketPrefix, ticketResp.Ticket,
	)
	if lerr := launchNativeTerminalSSH(sshCmd, peerName); lerr != nil {
		log.Printf("mesh-terminal: launch terminal warning (%v)", lerr)
	}
	return sshCmd, localPort, nil
}

func launchNativeTerminalSSH(sshCmd, title string) error {
	switch runtime.GOOS {
	case "darwin":
		escaped := strings.ReplaceAll(sshCmd, `\`, `\\`)
		escaped = strings.ReplaceAll(escaped, `"`, `\"`)
		script := fmt.Sprintf(`tell application "Terminal"
	activate
	do script "%s"
end tell`, escaped)
		return exec.Command("osascript", "-e", script).Start()
	case "windows":
		// Prefer Windows Terminal (wt.exe), fall back to PowerShell
		if wtPath, err := exec.LookPath("wt.exe"); err == nil && wtPath != "" {
			return exec.Command(wtPath, "new-tab", "--title", "灵域终端 · "+title, "cmd", "/k", sshCmd).Start()
		}
		return exec.Command("cmd.exe", "/c", "start", "灵域终端", "cmd.exe", "/k", sshCmd).Start()
	default:
		return errors.New("unsupported desktop terminal launcher on " + runtime.GOOS)
	}
}

func openLocalHTTPURL(u string) {
	u = strings.TrimSpace(u)
	if u == "" {
		return
	}
	switch runtime.GOOS {
	case "darwin":
		_ = exec.Command("open", u).Start()
	case "windows":
		_ = exec.Command("rundll32", "url.dll,FileProtocolHandler", u).Start()
	default:
		_ = exec.Command("xdg-open", u).Start()
	}
}

func revealLocalPath(target string) error {
	target = strings.TrimSpace(target)
	if target == "" {
		target = meshDropDir()
		_ = os.MkdirAll(target, 0o755)
	}
	clean := filepath.Clean(target)
	switch runtime.GOOS {
	case "darwin":
		if st, err := os.Stat(clean); err == nil && !st.IsDir() {
			return exec.Command("open", "-R", clean).Start()
		}
		return exec.Command("open", clean).Start()
	case "windows":
		if st, err := os.Stat(clean); err == nil && !st.IsDir() {
			return exec.Command("explorer.exe", "/select,"+clean).Start()
		}
		return exec.Command("explorer.exe", clean).Start()
	default:
		dir := clean
		if st, err := os.Stat(clean); err == nil && !st.IsDir() {
			dir = filepath.Dir(clean)
		}
		return exec.Command("xdg-open", dir).Start()
	}
}
