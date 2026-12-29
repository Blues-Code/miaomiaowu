package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
	"tailscale.com/tsnet"
)

const (
	meshSSHPort          = 19851
	meshTermTicketTTL    = 60 * time.Second
	meshTermTicketPrefix = "sr-"
)

type meshTermTicket struct {
	peerIP    string
	expiresAt time.Time
}

func loadOrCreateMeshSSHHostKey() (ssh.Signer, error) {
	dir := agentDataDir()
	_ = os.MkdirAll(dir, 0o700)
	keyPath := filepath.Join(dir, "mesh_ssh_host_ed25519")
	if raw, err := os.ReadFile(keyPath); err == nil && len(raw) > 0 {
		if signer, serr := ssh.ParsePrivateKey(raw); serr == nil {
			return signer, nil
		}
	}
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	pemBlock, err := ssh.MarshalPrivateKey(priv, "smartrealm-mesh-ssh")
	if err != nil {
		return nil, err
	}
	encoded := pem.EncodeToMemory(pemBlock)
	_ = os.WriteFile(keyPath, encoded, 0o600)
	return ssh.NewSignerFromKey(priv)
}

func (m *MeshManager) issueTermTicket(peerIP string) string {
	ss := m.ensureServiceState()
	var b [16]byte
	_, _ = rand.Read(b[:])
	token := hex.EncodeToString(b[:])
	now := time.Now()

	ss.mu.Lock()
	if ss.termTickets == nil {
		ss.termTickets = map[string]meshTermTicket{}
	}
	for k, v := range ss.termTickets {
		if now.After(v.expiresAt) {
			delete(ss.termTickets, k)
		}
	}
	// Cap total active tickets to prevent unbounded memory growth
	if len(ss.termTickets) >= 64 {
		for k := range ss.termTickets {
			delete(ss.termTickets, k)
			if len(ss.termTickets) < 48 {
				break
			}
		}
	}
	ss.termTickets[token] = meshTermTicket{
		peerIP:    strings.TrimSpace(peerIP),
		expiresAt: now.Add(meshTermTicketTTL),
	}
	ss.mu.Unlock()
	return token
}

func (m *MeshManager) consumeTermTicket(peerIP, sshUser string) bool {
	if !strings.HasPrefix(sshUser, meshTermTicketPrefix) {
		return false
	}
	token := strings.TrimPrefix(sshUser, meshTermTicketPrefix)
	if len(token) < 16 {
		return false
	}
	ss := m.ensureServiceState()
	now := time.Now()
	ss.mu.Lock()
	defer ss.mu.Unlock()
	if ss.termTickets == nil {
		return false
	}
	t, ok := ss.termTickets[token]
	if !ok {
		return false
	}
	delete(ss.termTickets, token)
	if now.After(t.expiresAt) {
		return false
	}
	// Fail-closed IP comparison (with ::1 / 127.0.0.1 loopback equivalence for local tests)
	a, errA := netip.ParseAddr(strings.TrimSpace(t.peerIP))
	b, errB := netip.ParseAddr(strings.TrimSpace(peerIP))
	if errA != nil || errB != nil {
		return false
	}
	if a != b && !(a.IsLoopback() && b.IsLoopback()) {
		return false
	}
	return true
}

func (m *MeshManager) startMeshSSHServer(srv *tsnet.Server) {
	signer, err := loadOrCreateMeshSSHHostKey()
	if err != nil {
		log.Printf("tsnet: mesh ssh host key failed: %v", err)
		return
	}
	ln, err := srv.Listen("tcp", fmt.Sprintf(":%d", meshSSHPort))
	if err != nil {
		log.Printf("tsnet: mesh ssh listen :%d failed: %v", meshSSHPort, err)
		return
	}
	ss := m.ensureServiceState()
	ss.mu.Lock()
	ss.sshLn = ln
	ss.mu.Unlock()

	go m.serveMeshSSH(ln, signer)
	log.Printf("tsnet: built-in passwordless mesh SSH server ready on :%d", meshSSHPort)
}

func (m *MeshManager) serveMeshSSH(ln net.Listener, signer ssh.Signer) {
	for {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		go m.handleMeshSSHConn(conn, signer)
	}
}

func (m *MeshManager) handleMeshSSHConn(rawConn net.Conn, signer ssh.Signer) {
	defer rawConn.Close()
	if !m.TerminalEnabled() {
		return
	}
	host, _, err := net.SplitHostPort(rawConn.RemoteAddr().String())
	if err != nil {
		host = rawConn.RemoteAddr().String()
	}
	isLoopback := false
	if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
		isLoopback = true
	}
	if !isMeshCGNATAddr(host) && !isLoopback {
		return
	}

	cfg := &ssh.ServerConfig{
		NoClientAuth: true,
		NoClientAuthCallback: func(c ssh.ConnMetadata) (*ssh.Permissions, error) {
			if !m.consumeTermTicket(host, c.User()) {
				return nil, errors.New("invalid or expired smartrealm mesh terminal ticket")
			}
			return &ssh.Permissions{}, nil
		},
	}
	cfg.AddHostKey(signer)

	_ = rawConn.SetDeadline(time.Now().Add(15 * time.Second))
	sConn, chans, reqs, err := ssh.NewServerConn(rawConn, cfg)
	if err != nil {
		return
	}
	_ = rawConn.SetDeadline(time.Time{})
	defer sConn.Close()
	// Track the session so switching the terminal off also ends it.
	ss := m.ensureServiceState()
	ss.mu.Lock()
	ss.sshConns[rawConn] = struct{}{}
	ss.mu.Unlock()
	defer func() {
		ss.mu.Lock()
		delete(ss.sshConns, rawConn)
		ss.mu.Unlock()
	}()
	if !m.TerminalEnabled() {
		return
	}
	go ssh.DiscardRequests(reqs)

	for newCh := range chans {
		if newCh.ChannelType() != "session" {
			_ = newCh.Reject(ssh.UnknownChannelType, "unsupported channel type")
			continue
		}
		ch, requests, err := newCh.Accept()
		if err != nil {
			continue
		}
		go handleMeshSSHSession(ch, requests)
	}
}

func parseWinSizePayload(payload []byte) (cols, rows uint16) {
	if len(payload) < 8 {
		return 100, 30
	}
	c := binary.BigEndian.Uint32(payload[0:4])
	r := binary.BigEndian.Uint32(payload[4:8])
	if c < 10 || c > 500 {
		c = 100
	}
	if r < 4 || r > 200 {
		r = 30
	}
	return uint16(c), uint16(r)
}

func parsePtyReqSize(payload []byte) (cols, rows uint16) {
	if len(payload) < 4 {
		return 100, 30
	}
	termLen := uint64(binary.BigEndian.Uint32(payload[0:4]))
	off := 4 + termLen
	if off+8 > uint64(len(payload)) {
		return 100, 30
	}
	return parseWinSizePayload(payload[int(off) : int(off+8)])
}

func parseExecPayload(payload []byte) string {
	if len(payload) < 4 {
		return ""
	}
	n := uint64(binary.BigEndian.Uint32(payload[0:4]))
	if 4+n > uint64(len(payload)) {
		return ""
	}
	return string(payload[4 : 4+int(n)])
}

func handleMeshSSHSession(ch ssh.Channel, requests <-chan *ssh.Request) {
	defer ch.Close()

	var (
		mu      sync.Mutex
		pty     meshPTY
		started bool
		cols    uint16 = 100
		rows    uint16 = 30
	)

	startSession := func(execCmd string) error {
		mu.Lock()
		if started {
			mu.Unlock()
			return errors.New("session already started")
		}
		started = true
		c, r := cols, rows
		mu.Unlock()

		p, err := startMeshPTY(c, r, execCmd)
		if err != nil {
			mu.Lock()
			started = false
			mu.Unlock()
			return err
		}
		mu.Lock()
		pty = p
		mu.Unlock()

		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = io.Copy(ch, p)
		}()
		go func() {
			_, _ = io.Copy(p, ch)
		}()
		go func() {
			code := p.Wait()
			if code < 0 {
				code = 1
			}
			// Allow buffered output to finish draining to the SSH channel before closing PTY (max 500ms)
			drainDone := make(chan struct{})
			go func() {
				wg.Wait()
				close(drainDone)
			}()
			select {
			case <-drainDone:
			case <-time.After(500 * time.Millisecond):
				_ = p.Close()
				<-drainDone
			}
			_ = p.Close()
			var status [4]byte
			binary.BigEndian.PutUint32(status[:], uint32(code))
			_, _ = ch.SendRequest("exit-status", false, status[:])
			_ = ch.Close()
		}()
		return nil
	}

	for req := range requests {
		switch req.Type {
		case "pty-req":
			c, r := parsePtyReqSize(req.Payload)
			mu.Lock()
			cols, rows = c, r
			if pty != nil {
				_ = pty.Resize(c, r)
			}
			mu.Unlock()
			if req.WantReply {
				_ = req.Reply(true, nil)
			}
		case "window-change":
			c, r := parseWinSizePayload(req.Payload)
			mu.Lock()
			cols, rows = c, r
			if pty != nil {
				_ = pty.Resize(c, r)
			}
			mu.Unlock()
			if req.WantReply {
				_ = req.Reply(true, nil)
			}
		case "shell":
			err := startSession("")
			if req.WantReply {
				_ = req.Reply(err == nil, nil)
			}
			if err != nil {
				_, _ = io.WriteString(ch.Stderr(), "启动终端失败: "+err.Error()+"\r\n")
				return
			}
		case "exec":
			cmdStr := parseExecPayload(req.Payload)
			err := startSession(cmdStr)
			if req.WantReply {
				_ = req.Reply(err == nil, nil)
			}
			if err != nil {
				_, _ = io.WriteString(ch.Stderr(), "执行命令失败: "+err.Error()+"\r\n")
				return
			}
		case "env":
			if req.WantReply {
				_ = req.Reply(true, nil)
			}
		default:
			if req.WantReply {
				_ = req.Reply(false, nil)
			}
		}
	}

	mu.Lock()
	p := pty
	mu.Unlock()
	if p != nil {
		_ = p.Close()
	}
}
