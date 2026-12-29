package main

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"time"
)

const (
	meshAuthHeaderClient    = "X-SR-Mesh-Client"
	meshAuthHeaderDevice    = "X-SR-Mesh-Device"
	meshAuthHeaderNonce     = "X-SR-Mesh-Nonce"
	meshAuthHeaderSignature = "X-SR-Mesh-Signature"

	meshActionTerminal = "terminal"
	meshActionDrop     = "drop"

	meshChallengeTTL        = 30 * time.Second
	meshChallengeMaxTotal   = 256
	meshChallengeMaxPerPeer = 16
)

type meshChallenge struct {
	peerIP    string
	expiresAt time.Time
}

type meshChallengePayload struct {
	DeviceID string `json:"deviceId"`
	Nonce    string `json:"nonce"`
}

// meshProofMessage binds a proof to the action, BOTH device IDs and BOTH mesh IPs. A malicious peer that
// relays someone else's challenge cannot reuse the answer: the signer names the IP it actually dialed.
func meshProofMessage(action, hostDeviceID, hostIP, viewerDeviceID, viewerIP, nonce string) []byte {
	return []byte(strings.Join([]string{"sr-mesh-svc-v1", action, hostDeviceID, hostIP, viewerDeviceID, viewerIP, nonce}, "\n"))
}

// SetPeerKeyLookup wires the same-account device public key list delivered by the SmartRealm server.
func (m *MeshManager) SetPeerKeyLookup(fn func(deviceID string) (ed25519.PublicKey, bool)) {
	m.mu.Lock()
	m.peerKeyFn = fn
	m.mu.Unlock()
}

func (m *MeshManager) TerminalEnabled() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.cfg != nil && !m.cfg.MeshTerminalDisabled
}

// SetTerminalEnabled toggles the passwordless mesh terminal. Turning it off also drops live sessions.
func (m *MeshManager) SetTerminalEnabled(enable bool) error {
	m.mu.Lock()
	m.cfg.MeshTerminalDisabled = !enable
	m.mu.Unlock()
	if !enable {
		ss := m.ensureServiceState()
		ss.mu.Lock()
		ss.termTickets = map[string]meshTermTicket{}
		conns := make([]net.Conn, 0, len(ss.sshConns))
		for c := range ss.sshConns {
			conns = append(conns, c)
		}
		ss.mu.Unlock()
		for _, c := range conns {
			_ = c.Close()
		}
	}
	return saveConfig(m.cfgPath, m.cfg)
}

func (m *MeshManager) TrustSelfHostedUser() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.cfg != nil && m.cfg.MeshTrustSelfHostedUser
}

// SetTrustSelfHostedUser is the explicit opt-in for self-hosted Headscale setups that have no
// SmartRealm account peer list: peers owned by the SAME Headscale user as this node are accepted.
func (m *MeshManager) SetTrustSelfHostedUser(enable bool) error {
	m.mu.Lock()
	m.cfg.MeshTrustSelfHostedUser = enable
	m.mu.Unlock()
	return saveConfig(m.cfgPath, m.cfg)
}

// ApplySettings updates only the provided (non-nil) mesh access settings.
func (m *MeshManager) ApplySettings(terminal, trustSelfHosted *bool) error {
	if terminal != nil {
		if err := m.SetTerminalEnabled(*terminal); err != nil {
			return err
		}
	}
	if trustSelfHosted != nil {
		return m.SetTrustSelfHostedUser(*trustSelfHosted)
	}
	return nil
}

func (m *MeshManager) issueMeshChallenge(peerIP string) (string, bool) {
	ss := m.ensureServiceState()
	now := time.Now()
	ss.mu.Lock()
	defer ss.mu.Unlock()
	perPeer := 0
	for k, v := range ss.challenges {
		if now.After(v.expiresAt) {
			delete(ss.challenges, k)
		} else if v.peerIP == peerIP {
			perPeer++
		}
	}
	if perPeer >= meshChallengeMaxPerPeer || len(ss.challenges) >= meshChallengeMaxTotal {
		return "", false
	}
	nonce := randomHexToken(24)
	if nonce == "" {
		return "", false
	}
	ss.challenges[nonce] = meshChallenge{peerIP: peerIP, expiresAt: now.Add(meshChallengeTTL)}
	return nonce, true
}

func (m *MeshManager) consumeMeshChallenge(peerIP, nonce string) bool {
	ss := m.ensureServiceState()
	ss.mu.Lock()
	defer ss.mu.Unlock()
	c, ok := ss.challenges[nonce]
	if !ok {
		return false
	}
	delete(ss.challenges, nonce)
	return c.peerIP == peerIP && !time.Now().After(c.expiresAt)
}

// isBrowserOriginatedRequest detects requests issued by a web page. Mesh peers and the agent itself never
// send these headers, while browsers always attach at least one to cross-site POST/fetch.
func isBrowserOriginatedRequest(r *http.Request) bool {
	return r.Header.Get("Origin") != "" || r.Header.Get("Sec-Fetch-Site") != "" || r.Header.Get("Sec-Fetch-Mode") != ""
}

// queryPeerSameTailnetUser asks tsnet WhoIs whether the connecting node belongs to the same tailnet user.
// known=false means the control plane gave no usable answer (offline, tagged node, ...).
func (m *MeshManager) queryPeerSameTailnetUser(ctx context.Context, remoteAddr string) (same, known bool) {
	m.mu.Lock()
	srv := m.srv
	hook := m.whoIsFn
	m.mu.Unlock()
	if hook != nil {
		return hook(remoteAddr)
	}
	if srv == nil {
		return false, false
	}
	lc, err := srv.LocalClient()
	if err != nil {
		return false, false
	}
	wctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	who, err := lc.WhoIs(wctx, remoteAddr)
	if err != nil || who == nil || who.Node == nil || who.Node.User.IsZero() || who.Node.IsTagged() {
		return false, false
	}
	st, err := lc.StatusWithoutPeers(wctx)
	if err != nil || st == nil || st.Self == nil || st.Self.UserID.IsZero() {
		return false, false
	}
	return who.Node.User == st.Self.UserID, true
}

// authorizeMeshPeer decides whether a mesh HTTP request may use a sensitive service (terminal / file drop).
// It fails closed: the peer must prove possession of a device key registered under the same account.
func (m *MeshManager) authorizeMeshPeer(r *http.Request, peerIP, action string) error {
	if isBrowserOriginatedRequest(r) {
		return errors.New("已拒绝来自网页的跨设备请求")
	}
	if r.Header.Get(meshAuthHeaderClient) == "" {
		return errors.New("发起端灵域版本过旧，无法证明设备身份，对方已拒绝。请把发起端升级到最新版后重试")
	}
	viewerID := strings.TrimSpace(r.Header.Get(meshAuthHeaderDevice))
	nonce := strings.TrimSpace(r.Header.Get(meshAuthHeaderNonce))
	if !m.consumeMeshChallenge(peerIP, nonce) {
		return errors.New("设备身份校验已过期，请重试")
	}

	m.mu.Lock()
	lookup := m.peerKeyFn
	hostID, hostIP := "", m.selfIP
	customMesh, trustUser := false, false
	if m.cfg != nil {
		hostID = strings.TrimSpace(m.cfg.DeviceID)
		customMesh = m.cfg.HasCustomMesh()
		trustUser = m.cfg.MeshTrustSelfHostedUser
	}
	m.mu.Unlock()

	var pub ed25519.PublicKey
	found := false
	if lookup != nil && viewerID != "" {
		pub, found = lookup(viewerID)
	}
	if found {
		sig, err := base64.StdEncoding.DecodeString(strings.TrimSpace(r.Header.Get(meshAuthHeaderSignature)))
		if err != nil || hostID == "" || hostIP == "" || len(pub) != ed25519.PublicKeySize ||
			!ed25519.Verify(pub, meshProofMessage(action, hostID, hostIP, viewerID, peerIP, nonce), sig) {
			return errors.New("设备身份签名校验失败，对方已拒绝")
		}
		// On the official mesh every device of an account shares one tailnet user, so a known mismatch is hostile.
		// Self-hosted control servers may legitimately split one person's devices across users.
		if !customMesh {
			if same, known := m.queryPeerSameTailnetUser(r.Context(), r.RemoteAddr); known && !same {
				return errors.New("组网身份与账号身份不一致，对方已拒绝")
			}
		}
		return nil
	}
	if customMesh {
		if trustUser {
			if same, known := m.queryPeerSameTailnetUser(r.Context(), r.RemoteAddr); known && same {
				return nil
			}
			return errors.New("对方自建组网控制服务器未确认两台设备属于同一用户，已拒绝")
		}
		return errors.New("对方正在使用自建组网，无法通过灵域账号确认本机身份，已拒绝。如两台设备都属于你，请在对方电脑「异地组网」页开启「信任自建组网同一用户」后重试")
	}
	return errors.New("本机不在对方的同账号设备列表中，已拒绝。请确认两台设备登录同一灵域账号且都已联网")
}

// meshProofHeaders fetches a fresh challenge from the peer and signs it with this device's key.
// Hosts older than this protocol answer 404; they need no proof, so a bare client header is returned.
func (m *MeshManager) meshProofHeaders(ctx context.Context, cli *http.Client, peerIP, action string) (http.Header, error) {
	h := http.Header{}
	h.Set(meshAuthHeaderClient, "1")
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, fmt.Sprintf("http://%s:%d/mesh/challenge", peerIP, meshServicePort), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set(meshAuthHeaderClient, "1")
	resp, err := cli.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if resp.StatusCode == http.StatusNotFound {
		return h, nil
	}
	var ch meshChallengePayload
	if resp.StatusCode != http.StatusOK || json.Unmarshal(raw, &ch) != nil || ch.DeviceID == "" || ch.Nonce == "" {
		return nil, fmt.Errorf("对端未返回有效的身份校验信息 (HTTP %d)", resp.StatusCode)
	}
	m.mu.Lock()
	selfIP := m.selfIP
	cfg := m.cfg
	m.mu.Unlock()
	if cfg == nil || strings.TrimSpace(cfg.DeviceID) == "" {
		return nil, errors.New("本机尚未绑定灵域账号，无法证明设备身份")
	}
	priv, err := cfg.privKey()
	if err != nil {
		return nil, errors.New("本机设备密钥不可用，无法证明设备身份")
	}
	viewerID := strings.TrimSpace(cfg.DeviceID)
	sig := ed25519.Sign(priv, meshProofMessage(action, ch.DeviceID, peerIP, viewerID, selfIP, ch.Nonce))
	h.Set(meshAuthHeaderDevice, viewerID)
	h.Set(meshAuthHeaderNonce, ch.Nonce)
	h.Set(meshAuthHeaderSignature, base64.StdEncoding.EncodeToString(sig))
	return h, nil
}
