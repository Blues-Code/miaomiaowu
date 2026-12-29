package main

// 本文件在 smartrealm/signal 与 smartrealm/relay 两个独立模块中保持逐字节一致
// (host_identity_test.go 会校验),修改时请同步两份。

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

const (
	hostKeyHeader        = "X-SR-Host-Key"
	hostChallengeTimeout = 10 * time.Second

	maxHostBindings       = 50000
	maxNewBindingsPerIP   = 64 // 单 IP 每 24 小时可新增 / 改绑的设备码数量
	keyBindingIdleExpiry  = 30 * 24 * time.Hour
	secretBindIdleExpiry  = 7 * 24 * time.Hour
	bindingFlushInterval  = 2 * time.Second
	registryCheckInterval = 5 * time.Second

	// 连续这么久没有旧客户端(无签名)在线,就不再接受它们:说明客户端已全部升级
	unsignedHostGrace = 14 * 24 * time.Hour
	// 绑定文件中的保留条目:BoundAt 为开始计时的时间,LastSeen 为旧客户端最近一次在线。真实设备码不含 "_"
	unsignedHostMark = "_unsigned"
)

var (
	errHostCodeConflict = errors.New("设备 ID 已被另一台设备登记，如为重装或重新配对，请联系服务器管理员解除绑定")
	errHostNeedsProof   = errors.New("该设备 ID 已启用密钥校验，请升级灵域客户端后重试")
	errHostUnsignedOff  = errors.New("服务器已要求设备密钥校验，请升级灵域客户端后重试")
	errHostBindQuota    = errors.New("当前网络登记的新设备过多，请稍后重试")
	errHostProofInvalid = errors.New("设备密钥校验失败")
)

// hostBinding 记录设备码归属。PublicKey 一旦写入,该设备码永远需要签名,旧客户端的共享密钥不再有效。
type hostBinding struct {
	PublicKey  string `json:"publicKey,omitempty"`
	SecretHash string `json:"secretHash,omitempty"` // 仅旧客户端(无签名)使用
	BoundAt    int64  `json:"boundAt"`
	LastSeen   int64  `json:"lastSeen"`
}

// bindingStore 是 设备码 -> 设备公钥 的首次登记绑定,可叠加一份权威登记表。
// 设备 ID 是服务端随机分配的 UUID,无法由公钥推导,因此只能持久化绑定。
//
// 恶意抢注不会永久锁死真实设备:
//   - 权威登记表(registryPath)中的公钥始终优先,可直接顶掉错误绑定;
//   - 绑定的密钥连续离线 keyBindingIdleExpiry 后,允许其他密钥签名改绑(仍必须签名);
//   - 管理员可用 -unbind 立即解除。
type bindingStore struct {
	path          string
	registryPath  string
	requireSigned bool // 立即拒绝旧客户端
	allowUnsigned bool // 不自动停用旧客户端
	now           func() time.Time

	mu            sync.Mutex
	bindings      map[string]*hostBinding
	newByIP       map[string]*rateWindow
	dirty         bool
	registry      map[string]map[string]bool // 设备码 -> 公钥(base64) 集合
	registryMod   time.Time
	registryCheck time.Time
}

// newBindingStore 载入绑定文件;path 为空时仅保存在内存(测试用)。文件损坏时返回错误而不是静默清空。
func newBindingStore(path, registryPath string) (*bindingStore, error) {
	s := &bindingStore{
		path:         strings.TrimSpace(path),
		registryPath: strings.TrimSpace(registryPath),
		now:          time.Now,
		bindings:     map[string]*hostBinding{},
		newByIP:      map[string]*rateWindow{},
	}
	if s.path == "" {
		return s, nil
	}
	raw, err := os.ReadFile(s.path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("读取设备绑定文件失败: %w", err)
	}
	if err == nil {
		if err := json.Unmarshal(raw, &s.bindings); err != nil {
			return nil, fmt.Errorf("设备绑定文件 %s 已损坏: %w", s.path, err)
		}
		if s.bindings == nil {
			s.bindings = map[string]*hostBinding{}
		}
		for code, b := range s.bindings {
			if b == nil {
				delete(s.bindings, code)
			}
		}
	}
	if s.bindings[unsignedHostMark] == nil {
		s.bindings[unsignedHostMark] = &hostBinding{BoundAt: s.now().Unix()}
	}
	// 启动时即验证可写,避免运行中才发现绑定无法落盘
	s.dirty = true
	if err := s.flush(); err != nil {
		return nil, fmt.Errorf("设备绑定文件不可写: %w", err)
	}
	return s, nil
}

func (s *bindingStore) flush() error {
	s.mu.Lock()
	if !s.dirty || s.path == "" {
		s.mu.Unlock()
		return nil
	}
	raw, err := json.Marshal(s.bindings)
	s.dirty = false
	s.mu.Unlock()
	if err == nil {
		err = writeFileAtomic(s.path, raw)
	}
	if err != nil {
		s.mu.Lock()
		s.dirty = true
		s.mu.Unlock()
	}
	return err
}

func writeFileAtomic(path string, raw []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".bindings-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err = tmp.Write(raw); err == nil {
		err = tmp.Sync()
	}
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

// run 周期性落盘,ctx 结束时做最后一次写入后关闭返回的 channel。
func (s *bindingStore) run(ctx context.Context) <-chan struct{} {
	done := make(chan struct{})
	go func() {
		defer close(done)
		tk := time.NewTicker(bindingFlushInterval)
		defer tk.Stop()
		for {
			select {
			case <-ctx.Done():
			case <-tk.C:
			}
			if err := s.flush(); err != nil {
				log.Printf("host-binding: save failed: %v", err)
			}
			if ctx.Err() != nil {
				return
			}
		}
	}()
	return done
}

// unbind 供管理员命令行使用,需在服务停止时执行。
func (s *bindingStore) unbind(code string) (bool, error) {
	s.mu.Lock()
	_, ok := s.bindings[code]
	delete(s.bindings, code)
	s.dirty = s.dirty || ok
	s.mu.Unlock()
	return ok, s.flush()
}

// registryKeysLocked 返回权威登记表中该设备码对应的公钥集合;文件更新后自动重新载入。
func (s *bindingStore) registryKeysLocked(code string) map[string]bool {
	if s.registryPath == "" {
		return nil
	}
	now := s.now()
	if s.registryCheck.IsZero() || now.Sub(s.registryCheck) >= registryCheckInterval {
		s.registryCheck = now
		if st, err := os.Stat(s.registryPath); err != nil {
			log.Printf("host-binding: device registry unavailable: %v", err)
		} else if s.registry == nil || !st.ModTime().Equal(s.registryMod) {
			if reg, err := loadDeviceRegistry(s.registryPath); err != nil {
				log.Printf("host-binding: device registry ignored, keeping previous copy: %v", err)
			} else {
				s.registry, s.registryMod = reg, st.ModTime()
			}
		}
	}
	return s.registry[code]
}

// loadDeviceRegistry 读取 smartrealm_devices.py 输出的 {"<uuid>": {"public": "<base64>"}}。
func loadDeviceRegistry(path string) (map[string]map[string]bool, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var in map[string]struct {
		Public string `json:"public"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, err
	}
	out := make(map[string]map[string]bool, len(in))
	for id, ent := range in {
		code := strings.ToUpper(strings.ReplaceAll(strings.TrimSpace(id), "-", ""))
		if len(code) > 8 {
			code = code[:8]
		}
		pub := parseHostKey(ent.Public)
		if len(code) < 6 || pub == nil {
			continue
		}
		if out[code] == nil {
			out[code] = map[string]bool{}
		}
		out[code][encodeHostKey(pub)] = true
	}
	return out, nil
}

// claim 判断 pub(可为 nil,表示旧客户端)是否有权登记 code。commit=false 只做预检,不写入。
// trusted 表示身份可信到可以下发 TURN 凭据:必须已签名;配置了权威登记表时还必须在表中。
func (s *bindingStore) claim(code string, pub ed25519.PublicKey, secret, ip string, commit bool) (trusted bool, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	b := s.bindings[code]
	secretSum := sha256.Sum256([]byte("sr-host-secret-v1:" + secret))
	secretHash := hex.EncodeToString(secretSum[:])
	secretOK := b != nil && b.SecretHash != "" && subtle.ConstantTimeCompare([]byte(b.SecretHash), []byte(secretHash)) == 1

	var next hostBinding
	fresh, authoritative := false, false
	if pub == nil {
		switch {
		case b != nil && b.PublicKey != "":
			return false, errHostNeedsProof // 与离线时长无关:绑定过密钥的设备码不再接受旧方式
		case s.unsignedClosedLocked(now):
			return false, errHostUnsignedOff
		case b == nil, now.Sub(time.Unix(b.LastSeen, 0)) > secretBindIdleExpiry && !secretOK:
			fresh = true
		case !secretOK:
			return false, errHostCodeConflict
		}
		next.SecretHash = secretHash
	} else {
		key := encodeHostKey(pub)
		reg := s.registryKeysLocked(code)
		switch {
		case len(reg) > 0:
			if !reg[key] {
				return false, errHostCodeConflict
			}
			authoritative = true
			fresh = b == nil || b.PublicKey != key
		case b == nil:
			fresh = true
		case b.PublicKey == key:
		case b.PublicKey != "":
			if now.Sub(time.Unix(b.LastSeen, 0)) <= keyBindingIdleExpiry {
				return false, errHostCodeConflict
			}
			fresh = true
		case secretOK: // 同一设备由旧客户端升级而来
			fresh = true
			authoritative = true
		case now.Sub(time.Unix(b.LastSeen, 0)) > secretBindIdleExpiry:
			fresh = true
		default:
			return false, errHostCodeConflict
		}
		trusted = s.registryPath == "" || len(reg) > 0
		next.PublicKey = key
	}
	if fresh && !authoritative {
		if b == nil && len(s.bindings) >= maxHostBindings {
			return false, errHostBindQuota
		}
		if rw := s.newByIP[ip]; rw != nil && now.Before(rw.reset) && rw.count >= maxNewBindingsPerIP {
			return false, errHostBindQuota
		}
	}
	if !commit {
		return trusted, nil
	}
	if fresh && !authoritative {
		rw := s.newByIP[ip]
		if rw == nil || !now.Before(rw.reset) {
			for k, v := range s.newByIP {
				if !now.Before(v.reset) {
					delete(s.newByIP, k)
				}
			}
			rw = &rateWindow{reset: now.Add(24 * time.Hour)}
			s.newByIP[ip] = rw
		}
		rw.count++
	}
	next.LastSeen = now.Unix()
	next.BoundAt = next.LastSeen
	if !fresh && b != nil {
		next.BoundAt = b.BoundAt
	}
	s.bindings[code] = &next
	if pub == nil {
		s.markUnsignedLocked(next.LastSeen)
	}
	s.dirty = true
	return trusted, nil
}

// unsignedClosedLocked 判断是否已停止接受旧客户端。停用后 LastSeen 不会再变,因此不会自行恢复。
func (s *bindingStore) unsignedClosedLocked(now time.Time) bool {
	m := s.bindings[unsignedHostMark]
	return s.requireSigned || (!s.allowUnsigned && m != nil && now.Sub(time.Unix(max(m.BoundAt, m.LastSeen), 0)) > unsignedHostGrace)
}

func (s *bindingStore) markUnsignedLocked(at int64) {
	if m := s.bindings[unsignedHostMark]; m != nil {
		m.LastSeen = at
	}
}

// touch 刷新在线设备的活跃时间,避免长期在线的设备被误判为闲置。
func (s *bindingStore) touch(codes ...string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now().Unix()
	for _, code := range codes {
		if b := s.bindings[code]; b != nil && now-b.LastSeen >= 600 {
			b.LastSeen = now
			if b.PublicKey == "" {
				s.markUnsignedLocked(now)
			}
			s.dirty = true
		}
	}
}

func encodeHostKey(pub ed25519.PublicKey) string {
	return base64.StdEncoding.EncodeToString(pub)
}

func parseHostKey(raw string) ed25519.PublicKey {
	b, err := base64.StdEncoding.DecodeString(strings.TrimSpace(raw))
	if err != nil || len(b) != ed25519.PublicKeySize {
		return nil
	}
	return ed25519.PublicKey(b)
}

type hostProofMsg struct {
	Type      string `json:"type"`
	Nonce     string `json:"nonce,omitempty"`
	Audience  string `json:"audience,omitempty"`
	Signature string `json:"signature,omitempty"`
}

// hostProofMessage 必须与 smartrealm/agent/remote_identity.go 中的同名函数保持一致。
func hostProofMessage(audience, code, nonce, pubB64 string) []byte {
	return []byte("sr-signal-host-v2\n" + audience + "\n" + code + "\n" + nonce + "\n" + pubB64)
}

func parsePublicHosts(raw string) map[string]bool {
	out := map[string]bool{}
	for _, h := range strings.Split(raw, ",") {
		if h = strings.ToLower(strings.TrimSpace(h)); h != "" {
			out[h] = true
		}
	}
	return out
}

// challengeHost 要求主机用设备私钥签名一次性随机数。publicHosts 非空时还会校验签名中的服务地址,
// 防止恶意中转把本服务器的挑战转交给受害设备代签。
func challengeHost(ctx context.Context, conn *websocket.Conn, code string, pub ed25519.PublicKey, publicHosts map[string]bool) error {
	cctx, cancel := context.WithTimeout(ctx, hostChallengeTimeout)
	defer cancel()
	nb := make([]byte, 32)
	if _, err := rand.Read(nb); err != nil {
		return err
	}
	nonce := hex.EncodeToString(nb)
	raw, _ := json.Marshal(hostProofMsg{Type: "challenge", Nonce: nonce})
	if err := conn.Write(cctx, websocket.MessageText, raw); err != nil {
		return err
	}
	_, data, err := conn.Read(cctx)
	if err != nil {
		return err
	}
	var m hostProofMsg
	if json.Unmarshal(data, &m) != nil || m.Type != "host_proof" {
		return errHostProofInvalid
	}
	sig, err := base64.StdEncoding.DecodeString(m.Signature)
	if err != nil || !ed25519.Verify(pub, hostProofMessage(m.Audience, code, nonce, encodeHostKey(pub)), sig) {
		return errHostProofInvalid
	}
	if len(publicHosts) > 0 && !publicHosts[m.Audience] {
		return fmt.Errorf("%w：服务地址不匹配 (%q)", errHostProofInvalid, m.Audience)
	}
	return nil
}

// rejectHostWS 把拒绝原因发给主机后关闭连接。
func rejectHostWS(conn *websocket.Conn, reason error) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	raw, _ := json.Marshal(map[string]string{"type": "error", "error": reason.Error()})
	_ = conn.Write(ctx, websocket.MessageText, raw)
	_ = conn.Close(websocket.StatusPolicyViolation, "host rejected")
}

// hostKeyFromRequest 返回请求声明的设备公钥;ok=false 表示带了公钥但格式无效。
func hostKeyFromRequest(r *http.Request) (pub ed25519.PublicKey, ok bool) {
	raw := strings.TrimSpace(r.Header.Get(hostKeyHeader))
	if raw == "" {
		return nil, true
	}
	pub = parseHostKey(raw)
	return pub, pub != nil
}
