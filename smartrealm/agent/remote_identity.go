package main

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"
)

// 远程控制的设备身份校验:
//   - 主机向信令服务器证明持有设备私钥(hostProofMessage),防止设备码被抢注;
//   - 观看端用账号内已知的设备公钥验证主机(hostChannelProofMessage),签名绑定到当前加密通道,
//     信令 / 中转服务器即使替换 DTLS 指纹或 X25519 公钥也会被发现;
//   - 主机用同样绑定通道的 v2 签名验证同账号观看端(sameAccountAuthMessageV2)。

const (
	remoteProofVersion     = 2
	remoteProofHeader      = "X-SR-Proof"
	remoteViewerNonceHdr   = "X-SR-Viewer-Nonce"
	remotePeerPinTTL       = 30 * 24 * time.Hour
	remotePeerPinsFileName = "remote-peers.json"
)

var (
	errRemotePeerMismatch  = errors.New("目标设备身份与所选设备不一致，已中止连接（设备 ID 可能被他人冒用）")
	errRemotePeerUnproven  = errors.New("无法验证目标设备身份，已中止连接（连接可能被中间人劫持）")
	errRemotePeerDowngrade = errors.New("目标设备此前支持身份校验但本次未提供，已中止连接；如对方确实降级了客户端，请升级后重试")
)

// hostProofMessage 必须与 smartrealm/signal、smartrealm/relay 的 host_identity.go 保持一致。
func hostProofMessage(audience, code, nonce, pubB64 string) []byte {
	return []byte("sr-signal-host-v2\n" + audience + "\n" + code + "\n" + nonce + "\n" + pubB64)
}

// signalAudience 返回签名中使用的服务地址(host[:port],省略默认端口)。
func signalAudience(rawURL string) string {
	u, err := url.Parse(rawURL)
	if err != nil {
		return ""
	}
	host := strings.ToLower(u.Host)
	switch u.Scheme {
	case "wss", "https":
		host = strings.TrimSuffix(host, ":443")
	case "ws", "http":
		host = strings.TrimSuffix(host, ":80")
	}
	return host
}

func isHexToken(s string, nBytes int) bool {
	b, err := hex.DecodeString(s)
	return err == nil && len(b) == nBytes
}

// signHostChallenge 应答信令服务器的登记挑战。随机数格式必须严格校验,避免被诱导签署其他内容。
func signHostChallenge(key ed25519.PrivateKey, audience, code, nonce string) (pubSignalMsg, error) {
	if len(key) != ed25519.PrivateKeySize || audience == "" || !isHexToken(nonce, 32) {
		return pubSignalMsg{}, errors.New("信令服务器的设备校验请求无效")
	}
	pub := base64.StdEncoding.EncodeToString(key.Public().(ed25519.PublicKey))
	sig := ed25519.Sign(key, hostProofMessage(audience, code, nonce, pub))
	return pubSignalMsg{Type: "host_proof", Audience: audience, Signature: base64.StdEncoding.EncodeToString(sig)}, nil
}

func hostChannelProofMessage(hostDeviceID, viewerNonce string, binding []byte) []byte {
	return []byte("sr-remote-host-v2\n" + strings.ToLower(strings.TrimSpace(hostDeviceID)) + "\n" + viewerNonce + "\n" + hex.EncodeToString(binding))
}

func sameAccountAuthMessageV2(hostDeviceID, viewerDeviceID, nonce string, binding []byte) []byte {
	return []byte("sr-same-acct-v2\n" + strings.ToLower(strings.TrimSpace(hostDeviceID)) + "\n" + strings.ToLower(strings.TrimSpace(viewerDeviceID)) + "\n" + strings.TrimSpace(nonce) + "\n" + hex.EncodeToString(binding))
}

// p2pChannelBinding 由两端 DTLS 证书指纹得出。任何一方看到的证书被替换,两端结果就不同。
func p2pChannelBinding(pc *webrtc.PeerConnection, sid string, isViewer bool) ([]byte, error) {
	if pc == nil || pc.SCTP() == nil || pc.SCTP().Transport() == nil {
		return nil, errors.New("DTLS 通道未就绪")
	}
	dtls := pc.SCTP().Transport()
	params, err := dtls.GetLocalParameters()
	if err != nil {
		return nil, err
	}
	local := ""
	for _, fp := range params.Fingerprints {
		if strings.EqualFold(fp.Algorithm, "sha-256") {
			local = strings.ToLower(strings.ReplaceAll(fp.Value, ":", ""))
		}
	}
	remoteDER := dtls.GetRemoteCertificate()
	if local == "" || len(remoteDER) == 0 {
		return nil, errors.New("无法读取 DTLS 证书指纹")
	}
	sum := sha256.Sum256(remoteDER)
	remote := hex.EncodeToString(sum[:])
	viewerFP, hostFP := remote, local
	if isViewer {
		viewerFP, hostFP = local, remote
	}
	out := sha256.Sum256([]byte("sr-chan-v2:p2p\n" + sid + "\n" + viewerFP + "\n" + hostFP))
	return out[:], nil
}

// relayChannelBinding 由中继 X25519 握手 transcript(sid || viewerPub || hostPub)得出。
func relayChannelBinding(transcript []byte) []byte {
	out := sha256.Sum256(append([]byte("sr-chan-v2:relay\n"), transcript...))
	return out[:]
}

// sameAccountAuthSpec 描述同账号观看端身份,以及账号设备列表中已知的目标设备身份。
type sameAccountAuthSpec struct {
	DeviceID   string
	PrivateKey ed25519.PrivateKey

	PeerDeviceID  string            // 目标设备完整 ID(来自账号设备列表)
	PeerPublicKey ed25519.PublicKey // 目标设备公钥(同上),未知时为空
}

// forPeer 校验目标声明的设备 ID 与所拨设备码、账号设备列表一致,返回可用于签名的副本。
func (s *sameAccountAuthSpec) forPeer(dialedCode, claimedID string) (*sameAccountAuthSpec, error) {
	claimedID = strings.TrimSpace(claimedID)
	if s == nil || claimedID == "" {
		return nil, errRemotePeerMismatch
	}
	if dialedCode != "" && normalizePublicDeviceCode(claimedID) != normalizePublicDeviceCode(dialedCode) {
		return nil, errRemotePeerMismatch
	}
	if s.PeerDeviceID != "" && !strings.EqualFold(strings.TrimSpace(s.PeerDeviceID), claimedID) {
		return nil, errRemotePeerMismatch
	}
	if s.PeerDeviceID == "" && dialedCode == "" {
		return nil, errRemotePeerMismatch
	}
	cp := *s
	cp.PeerDeviceID = claimedID
	return &cp, nil
}

func (s *sameAccountAuthSpec) canSignFor(targetDeviceID, nonce string) bool {
	return s != nil && strings.TrimSpace(s.DeviceID) != "" && len(s.PrivateKey) == ed25519.PrivateKeySize &&
		strings.TrimSpace(nonce) != "" && strings.TrimSpace(targetDeviceID) != "" &&
		strings.EqualFold(strings.TrimSpace(s.PeerDeviceID), strings.TrimSpace(targetDeviceID))
}

// Sign 生成 v1 证明(组网通道与旧版主机)。目标设备必须已确认为 PeerDeviceID,否则拒绝签名。
func (s *sameAccountAuthSpec) Sign(targetDeviceID, nonce string) (string, bool) {
	if !s.canSignFor(targetDeviceID, nonce) {
		return "", false
	}
	msg := sameAccountAuthMessage(targetDeviceID, s.DeviceID, nonce)
	return base64.StdEncoding.EncodeToString(ed25519.Sign(s.PrivateKey, []byte(msg))), true
}

// SignV2 生成绑定到当前加密通道的证明,转发到其他通道或设备均无效。
func (s *sameAccountAuthSpec) SignV2(targetDeviceID, nonce string, binding []byte) (string, bool) {
	if !s.canSignFor(targetDeviceID, nonce) || len(binding) == 0 {
		return "", false
	}
	msg := sameAccountAuthMessageV2(targetDeviceID, s.DeviceID, nonce, binding)
	return base64.StdEncoding.EncodeToString(ed25519.Sign(s.PrivateKey, msg)), true
}

// signHostChannelProof 让观看端确认本机持有设备私钥且处于同一条加密通道。
func (r *RemoteManager) signHostChannelProof(viewerNonce string, binding []byte) string {
	if len(binding) == 0 || !isHexToken(viewerNonce, 32) {
		return ""
	}
	r.mu.Lock()
	cfg := r.cfg
	r.mu.Unlock()
	if cfg == nil || strings.TrimSpace(cfg.DeviceID) == "" {
		return ""
	}
	key, err := cfg.privKey()
	if err != nil {
		return ""
	}
	return base64.StdEncoding.EncodeToString(ed25519.Sign(key, hostChannelProofMessage(cfg.DeviceID, viewerNonce, binding)))
}

// peerPublicKey 返回账号设备列表中登记的设备公钥,未知时为 nil。
func (r *RemoteManager) peerPublicKey(deviceID string) ed25519.PublicKey {
	r.mu.Lock()
	lookup := r.peerPubKeyFn
	r.mu.Unlock()
	if lookup == nil {
		return nil
	}
	if pub, ok := lookup(deviceID); ok && len(pub) == ed25519.PublicKeySize {
		return pub
	}
	return nil
}

// remotePeerPins 记录曾提供过 v2 身份校验的主机,之后不再接受降级(防止中间人去掉校验字段)。
type remotePeerPins struct {
	mu   sync.Mutex
	path string
	seen map[string]int64
}

func newRemotePeerPins(path string) *remotePeerPins {
	p := &remotePeerPins{path: path, seen: map[string]int64{}}
	if path != "" {
		if raw, err := os.ReadFile(path); err == nil {
			_ = json.Unmarshal(raw, &p.seen)
		}
		if p.seen == nil {
			p.seen = map[string]int64{}
		}
	}
	return p
}

// remotePeerPinKey 包含公钥:设备重新配对换了密钥后旧记录自然失效。
func remotePeerPinKey(deviceID string, pub ed25519.PublicKey) string {
	sum := sha256.Sum256(append([]byte(strings.ToLower(strings.TrimSpace(deviceID))+"\n"), pub...))
	return hex.EncodeToString(sum[:16])
}

// remotePAKEPinKey 记录曾完成口令互相校验的设备码,之后不再接受降级为明文验证码。
func remotePAKEPinKey(deviceCode string) string {
	sum := sha256.Sum256([]byte("pake\n" + normalizePublicDeviceCode(deviceCode)))
	return hex.EncodeToString(sum[:16])
}

func (p *remotePeerPins) pinned(key string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	at, ok := p.seen[key]
	return ok && time.Since(time.Unix(at, 0)) < remotePeerPinTTL
}

func (p *remotePeerPins) pin(key string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	now := time.Now()
	if now.Sub(time.Unix(p.seen[key], 0)) < time.Hour {
		return
	}
	for k, at := range p.seen {
		if now.Sub(time.Unix(at, 0)) >= remotePeerPinTTL {
			delete(p.seen, k)
		}
	}
	p.seen[key] = now.Unix()
	if p.path == "" {
		return
	}
	raw, _ := json.Marshal(p.seen)
	tmp := p.path + ".tmp"
	err := os.WriteFile(tmp, raw, 0o600)
	if err == nil {
		err = os.Rename(tmp, p.path)
	}
	if err != nil {
		log.Printf("public-remote: save peer pins failed: %v", err)
	}
}

func remotePeerPinsPath(rm *RemoteManager) string {
	if rm == nil || strings.TrimSpace(rm.cfgPath) == "" {
		return ""
	}
	return filepath.Join(filepath.Dir(rm.cfgPath), remotePeerPinsFileName)
}

type remoteHostMeta struct {
	Unattended        bool   `json:"unattended"`
	Running           bool   `json:"running"`
	SameAccountNoCode bool   `json:"sameAccountNoCode"`
	DeviceID          string `json:"deviceId"`
	Nonce             string `json:"nonce"`
	ProofVersion      int    `json:"proofVersion"`
	HostProof         string `json:"hostProof"`
}

// verifyBridgeHost 在向同账号设备发送签名或验证码之前确认对方身份。
// 返回的 spec 已通过设备 ID 校验,可直接用于签名;meta.ProofVersion < 2 表示旧版主机。
func (p *PublicRemoteManager) verifyBridgeHost(ctx context.Context, cli *http.Client, bridge *publicViewerBridge, dialedCode string, sa *sameAccountAuthSpec) (*sameAccountAuthSpec, remoteHostMeta, error) {
	var meta remoteHostMeta
	viewerNonce := randomHexToken(32)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+bridge.localAddr+"/sr-meta", nil)
	if err != nil {
		return nil, meta, err
	}
	req.Header.Set(remoteProofHeader, "2")
	req.Header.Set(remoteViewerNonceHdr, viewerNonce)
	resp, err := cli.Do(req)
	if err != nil {
		return nil, meta, fmt.Errorf("公网远控状态探测失败: %w", err)
	}
	_ = json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&meta)
	resp.Body.Close()
	if resp.StatusCode >= 500 {
		return nil, meta, errors.New("远端主机通道已断开，请重试连接")
	}
	if !meta.Running {
		return nil, meta, errors.New("目标设备尚未开启远程被控")
	}

	pinKey := remotePeerPinKey(sa.PeerDeviceID, sa.PeerPublicKey)
	havePeerKey := sa.PeerDeviceID != "" && len(sa.PeerPublicKey) == ed25519.PublicKeySize
	if meta.ProofVersion < remoteProofVersion {
		if havePeerKey && p.pins.pinned(pinKey) {
			return nil, meta, errRemotePeerDowngrade
		}
		if meta.DeviceID == "" {
			// 旧版主机关闭免密时不返回设备 ID,只能走验证码,不会产生任何签名
			return nil, meta, nil
		}
		peer, err := sa.forPeer(dialedCode, meta.DeviceID)
		return peer, meta, err
	}

	peer, err := sa.forPeer(dialedCode, meta.DeviceID)
	if err != nil {
		return nil, meta, err
	}
	if havePeerKey {
		sig, derr := base64.StdEncoding.DecodeString(meta.HostProof)
		if derr != nil || len(bridge.binding) == 0 ||
			!ed25519.Verify(sa.PeerPublicKey, hostChannelProofMessage(meta.DeviceID, viewerNonce, bridge.binding), sig) {
			return nil, meta, errRemotePeerUnproven
		}
		p.pins.pin(pinKey)
	}
	return peer, meta, nil
}
