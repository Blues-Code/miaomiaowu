package main

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"
)

// 只信任校验过的签名公钥，不用主机名、IP 或订阅标识建立持久授权。
type remotePerms struct {
	Input     bool `json:"input"`
	Clipboard bool `json:"clipboard"`
	Files     bool `json:"files"`
	System    bool `json:"system"`
	Audio     bool `json:"audio"`
}

func (p remotePerms) limit(q remotePerms) remotePerms {
	return remotePerms{p.Input && q.Input, p.Clipboard && q.Clipboard, p.Files && q.Files, p.System && q.System, p.Audio && q.Audio}
}

type remoteProof struct {
	Device, Key, Method string
	Expires             int64
	Password            bool
}
type remoteGrant struct {
	Epoch         uint64
	Perms         remotePerms
	Privacy, Lock bool
	proof         remoteProof
	peer          string
}
type remoteTrust struct {
	ID      string      `json:"id"`
	Label   string      `json:"label"`
	Expires int64       `json:"expires"`
	Perms   remotePerms `json:"perms"`
}
type remoteRecord struct {
	At     int64  `json:"at"`
	Peer   string `json:"peer"`
	Event  string `json:"event"`
	Detail string `json:"detail"`
}
type remotePolicy struct {
	Mode    string      `json:"mode"`
	Perms   remotePerms `json:"perms"`
	Privacy bool        `json:"privacy"`
	Lock    bool        `json:"lock"`
}
type remoteDecision struct {
	remotePolicy
	Action   string `json:"action"`
	ID       string `json:"id"`
	Duration string `json:"duration"`
}
type remotePrompt struct {
	ID       string `json:"id"`
	Peer     string `json:"peer"`
	Method   string `json:"method"`
	CanTrust bool   `json:"canTrust"`
	Expires  int64  `json:"expires"`
	result   chan remoteDecision
}
type remoteGuardData struct {
	remotePolicy
	Owner   string         `json:"owner"`
	Trusted []remoteTrust  `json:"trusted"`
	History []remoteRecord `json:"history"`
}
type remoteSecurityView struct {
	remotePolicy
	Trusted          []remoteTrust  `json:"trusted"`
	History          []remoteRecord `json:"history"`
	Active           int            `json:"active"`
	Pending          *remotePrompt  `json:"pending,omitempty"`
	HasPassword      bool           `json:"hasPassword"`
	GlobalShortcut   bool           `json:"globalShortcut"`
	PrivacySupported bool           `json:"privacySupported"`
}
type remoteGuard struct {
	mu          sync.Mutex
	changes     sync.Mutex
	epoch       atomic.Uint64
	data        remoteGuardData
	pending     *remotePrompt
	proofs      map[string]remoteProof
	path        string
	rm          *RemoteManager
	notify      func(string, string)
	authorizing bool
	active      int
	show        func()
	start       func() error
	stop        func()
	lease       func(remoteProof) bool
}

func newRemoteGuard(r *RemoteManager) *remoteGuard {
	g := &remoteGuard{rm: r, proofs: map[string]remoteProof{}, notify: notifyOS, show: showTrayPanel, path: filepath.Join(filepath.Dir(r.cfgPath), "remote-security.json")}
	owner := r.cfg.Server + "|" + r.cfg.DeviceID
	if key, e := r.cfg.privKey(); e == nil {
		owner += "|" + base64.StdEncoding.EncodeToString(key.Public().(ed25519.PublicKey))
	}
	raw, e := os.ReadFile(g.path)
	if e != nil || json.Unmarshal(raw, &g.data) != nil || g.data.Owner != owner {
		g.data = remoteGuardData{Owner: owner}
	}
	if r.cfg.LocalOnly || !r.cfg.RemoteEnabled || (g.data.Mode != "trusted" && g.data.Mode != "unattended") {
		g.data.Mode = "off"
		r.cfg.RemoteEnabled = false
	}
	g.stop = r.DisableAndStop
	g.lease = g.checkLease
	r.host.guard = g
	return g
}
func (g *remoteGuard) checkLease(p remoteProof) bool {
	c := g.rm.cfg
	if c.LocalOnly {
		return p.Device == ""
	}
	body, status, err := c.signedPost(context.Background(), map[string]any{"kind": "remoteLease", "viewerDevice": p.Device}, 6*time.Second)
	var res struct {
		OK, Allowed bool
		ViewerKey   string
	}
	return err == nil && status == 200 && json.Unmarshal(body, &res) == nil && res.OK && res.Allowed && (p.Device == "" || res.ViewerKey == p.Key)
}
func (g *remoteGuard) save() error {
	b, e := json.Marshal(g.data)
	if e != nil {
		return e
	}
	return writeCoreFileAtomic(g.path, b, 0600)
}
func (g *remoteGuard) record(peer, event, detail string) error {
	g.data.History = append([]remoteRecord{{time.Now().UnixMilli(), peer, event, detail}}, g.data.History...)
	if len(g.data.History) > 200 {
		g.data.History = g.data.History[:200]
	}
	return g.save()
}
func (g *remoteGuard) file(action string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	_ = g.record("远程会话", "文件操作", action)
}
func (g *remoteGuard) view() remoteSecurityView {
	r := g.rm
	r.mu.Lock()
	pass := r.cfg.RemotePermEnabled && r.cfg.RemotePermHash != ""
	r.mu.Unlock()
	n, _ := r.host.ActiveSessions()
	g.mu.Lock()
	defer g.mu.Unlock()
	v := remoteSecurityView{remotePolicy: g.data.remotePolicy, Pending: g.pending, Trusted: []remoteTrust{}, History: append([]remoteRecord{}, g.data.History...), Active: n, HasPassword: pass, GlobalShortcut: remoteEmergencyShortcutAvailable(), PrivacySupported: remotePrivacySupported()}
	for _, t := range g.data.Trusted {
		if t.Expires == 0 || t.Expires > time.Now().UnixMilli() {
			v.Trusted = append(v.Trusted, t)
		}
	}
	return v
}
func (g *remoteGuard) mode() string { g.mu.Lock(); defer g.mu.Unlock(); return g.data.Mode }
func (g *remoteGuard) valid(gr remoteGrant) bool {
	return g.epoch.Load() == gr.Epoch && (gr.proof.Expires == 0 || gr.proof.Expires > time.Now().UnixMilli())
}
func (g *remoteGuard) bind(ticket string, p remoteProof) {
	if g == nil {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	now := time.Now().UnixMilli()
	for k, v := range g.proofs {
		if v.Expires <= now {
			delete(g.proofs, k)
		}
	}
	if len(g.proofs) >= 256 {
		return
	}
	p.Expires = now + 30000
	g.proofs[ticket] = p
}
func (g *remoteGuard) redeem(ticket, token string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if p, ok := g.proofs[ticket]; ok {
		delete(g.proofs, ticket)
		g.proofs[token] = p
	}
}
func (g *remoteGuard) trust(p remoteProof) (remoteTrust, bool) {
	for _, t := range g.data.Trusted {
		if p.Key != "" && t.ID == p.Device+":"+p.Key && (t.Expires == 0 || t.Expires > time.Now().UnixMilli()) {
			return t, true
		}
	}
	return remoteTrust{}, false
}
func (g *remoteGuard) authorize(s *nativeViewerSession) bool {
	g.mu.Lock()
	p := g.proofs[s.viewerToken]
	delete(g.proofs, s.viewerToken)
	if p.Expires <= time.Now().UnixMilli() {
		p = remoteProof{}
	}
	if p.Method == "" {
		p.Method = "网页或临时协助"
	}
	peer := s.peer
	if p.Device != "" {
		peer = "设备 " + formatDeviceCode(p.Device)
	}
	if len(peer) > 90 {
		peer = peer[:90]
	}
	mode := g.data.Mode
	t, known := g.trust(p)
	if mode == "off" || g.authorizing || (g.active != 0 && (!known || mode == "assist")) || mode != "assist" && p.Key == "" || mode == "unattended" && (!known || !p.Password) {
		g.mu.Unlock()
		return false
	}
	// 防止已获键鼠权限的远端代替本机批准另一台设备。
	g.authorizing = true
	defer func() { g.mu.Lock(); g.authorizing = false; g.mu.Unlock() }()
	gr := remoteGrant{Epoch: g.epoch.Load(), Lock: g.data.Lock || mode == "unattended", Privacy: g.data.Privacy, proof: p, peer: peer}
	// 票据有效期仅约束发起申请的时刻，不能缩短本机 60 秒的决策时间。
	gr.proof.Expires = 0
	if known && mode != "assist" {
		gr.Perms = t.Perms.limit(g.data.Perms)
		g.mu.Unlock()
	} else {
		req := &remotePrompt{ID: randomHexToken(16), Peer: peer, Method: p.Method, CanTrust: mode == "trusted" && p.Key != "", Expires: time.Now().Add(time.Minute).UnixMilli(), result: make(chan remoteDecision, 1)}
		g.pending = req
		g.mu.Unlock()
		g.show()
		go g.notify("灵域 · 远程协助请求", peer+" 请求查看本机，请在灵域中确认")
		var a remoteDecision
		select {
		case a = <-req.result:
		case <-s.ctx.Done():
		case <-time.After(time.Minute):
		}
		g.mu.Lock()
		if g.pending == req {
			g.pending = nil
		}
		if !g.valid(gr) || a.Action != "approve" || time.Now().UnixMilli() >= req.Expires {
			_ = g.record(peer, "未允许连接", p.Method)
			g.mu.Unlock()
			return false
		}
		gr.Perms = a.Perms
		if req.CanTrust && (a.Duration == "day" || a.Duration == "always") {
			t = remoteTrust{ID: p.Device + ":" + p.Key, Label: peer, Perms: a.Perms}
			if a.Duration == "day" {
				t.Expires = time.Now().Add(24 * time.Hour).UnixMilli()
			}
			gr.proof.Expires = t.Expires
		} else {
			t = remoteTrust{}
		}
		g.mu.Unlock()
	}
	if !g.lease(p) {
		g.mu.Lock()
		_ = g.record(peer, "拒绝连接", "设备授权未通过在线复核")
		g.mu.Unlock()
		return false
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if !g.valid(gr) || s.ctx.Err() != nil || (t.Expires != 0 && t.Expires <= time.Now().UnixMilli()) {
		return false
	}
	if t.ID != "" && !known {
		g.removeTrust(t.ID)
		g.data.Trusted = append(g.data.Trusted, t)
	}
	if t.ID != "" {
		gr.proof.Expires = t.Expires
	} else {
		gr.proof.Expires = 0
	}
	detail := p.Method
	if t.ID != "" {
		if known {
			detail += " · 已信任"
		} else if t.Expires == 0 {
			detail += " · 始终信任"
		} else {
			detail += " · 信任 24 小时"
		}
	}
	if g.record(peer, "允许连接", detail) != nil {
		if !known {
			g.removeTrust(t.ID)
		}
		return false
	}
	g.active++
	s.grant = gr
	go g.notify("灵域 · 远程连接", peer+" 已获准查看本机")
	return true
}
func (g *remoteGuard) ended(s *nativeViewerSession) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.active--
	_ = g.record(s.grant.peer, "连接结束", s.grant.proof.Method)
}
func (g *remoteGuard) removeTrust(id string) {
	next := []remoteTrust{}
	for _, t := range g.data.Trusted {
		if t.ID != id && (t.Expires == 0 || t.Expires > time.Now().UnixMilli()) {
			next = append(next, t)
		}
	}
	g.data.Trusted = next
}
func (g *remoteGuard) invalidate() {
	g.epoch.Add(1)
	g.proofs = map[string]remoteProof{}
	if g.pending != nil {
		select {
		case g.pending.result <- remoteDecision{}:
		default:
		}
		g.pending = nil
	}
}
func (g *remoteGuard) disconnect(reason string) {
	g.mu.Lock()
	g.invalidate()
	_ = g.record("本机", "撤回授权", reason)
	g.mu.Unlock()
	g.rm.host.DisconnectAllSessions()
}
func (g *remoteGuard) emergency() { _ = g.command(remoteDecision{Action: "panic"}) }
func (g *remoteGuard) command(a remoteDecision) error {
	g.changes.Lock()
	defer g.changes.Unlock()
	if a.Action == "approve" || a.Action == "deny" {
		g.mu.Lock()
		defer g.mu.Unlock()
		q := g.pending
		if q != nil && q.ID == a.ID && time.Now().UnixMilli() < q.Expires {
			select {
			case q.result <- a:
				g.pending = nil
				return nil
			default:
			}
		}
		return errors.New("请求已失效")
	}
	if a.Action == "revoke" {
		g.mu.Lock()
		g.removeTrust(a.ID)
		g.invalidate()
		err := g.record("本机", "撤销可信设备", "")
		if err != nil {
			g.data.Mode = "off"
		}
		g.mu.Unlock()
		g.rm.host.DisconnectAllSessions()
		if err != nil {
			g.stop()
		}
		return err
	}
	if a.Action == "panic" {
		a.remotePolicy = remotePolicy{Mode: "off"}
	} else if a.Action != "policy" {
		return errors.New("未知授权操作")
	}
	switch a.Mode {
	case "off", "assist", "trusted":
	case "unattended":
		v := g.view()
		if !v.HasPassword || len(v.Trusted) == 0 {
			return errors.New("请先设永久安全密码，并在可信模式下批准至少一台设备")
		}
		a.Lock = true
	default:
		return errors.New("未知远控模式")
	}
	if a.Privacy && !remotePrivacySupported() {
		return errors.New("此平台当前不支持安全黑屏")
	}
	if a.Mode != "off" && g.rm.cfg.LocalOnly && a.Mode != "assist" {
		return errors.New("本地模式请使用临时协助，持久信任需要账号设备身份")
	}
	g.mu.Lock()
	g.invalidate()
	g.data.remotePolicy = a.remotePolicy
	err := g.record("本机", "远控策略", a.Mode)
	if err != nil {
		g.data.Mode = "off"
	}
	g.mu.Unlock()
	g.rm.host.DisconnectAllSessions()
	if a.Mode == "off" || err != nil {
		g.stop()
		return err
	}
	if !g.rm.IsRunning() {
		if err = g.start(); err != nil {
			g.mu.Lock()
			g.data.Mode = "off"
			_ = g.record("本机", "未开启", "启动失败")
			g.mu.Unlock()
			g.stop()
			return err
		}
	}
	g.rm.notifyStateChange()
	return nil
}
func (g *remoteGuard) monitor(ctx context.Context) {
	tick := time.NewTicker(20 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		g.recheck()
	}
}
func (g *remoteGuard) recheck() {
	h := g.rm.host
	h.mu.Lock()
	var grants []remoteGrant
	for _, s := range h.sessions {
		grants = append(grants, s.grant)
	}
	h.mu.Unlock()
	for _, gr := range grants {
		p := gr.proof
		if gr.Epoch != g.epoch.Load() {
			continue
		}
		if (p.Expires != 0 && p.Expires <= time.Now().UnixMilli()) || !g.lease(p) {
			if gr.Epoch == g.epoch.Load() {
				g.disconnect("信任过期或在线授权已失效")
			}
			break
		}
	}
}

var emergencyGuard atomic.Pointer[remoteGuard]
var emergencyKeyReady atomic.Bool

func remoteEmergencyShortcutAvailable() bool { return emergencyKeyReady.Load() }

func (g *remoteGuard) mount(m *http.ServeMux, host string, check func(*http.Request) bool) {
	m.HandleFunc("/api/remote-security", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.Host != host || !check(r) || r.Header.Get("Origin") != "http://"+host {
			http.Error(w, "forbidden", 403)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json")
		var a remoteDecision
		err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&a)
		if err == nil {
			err = g.command(a)
		}
		if err != nil {
			w.WriteHeader(400)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
}

func (g *remoteGuard) combine(signed, password string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	s, p := g.proofs[signed], g.proofs[password]
	now := time.Now().UnixMilli()
	if _, known := g.trust(s); !known || s.Expires <= now || !p.Password || p.Key != "" || p.Expires <= now {
		return false
	}
	delete(g.proofs, password)
	s.Password = true
	s.Method = "设备签名 + 永久密码"
	g.proofs[signed] = s
	return true
}
