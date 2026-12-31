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
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	smartRealmProfileID   = "smartrealm"
	smartRealmProfileName = "灵域官方订阅"
)

// SubscriptionProfile represents either the built-in SmartRealm managed subscription
// or a user-imported external (third-party) Clash/Mihomo subscription.
type SubscriptionProfile struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Kind      string `json:"kind"` // "smartrealm" | "custom"
	URL       string `json:"url,omitempty"`
	NodeCount int    `json:"nodeCount,omitempty"`
	UpdatedAt int64  `json:"updatedAt,omitempty"`
	LastError string `json:"lastError,omitempty"`
	// LocalExit 是用户在这份外部订阅里选的固定家宽出口，见 local_exit.go。
	// 跟着订阅存：节点名只在自己的订阅里有意义，换到另一份订阅不会因为找不到节点而切换失败。
	LocalExit *LocalExitConfig `json:"localExit,omitempty"`
}

// ProfilesSnapshot describes all available subscriptions, active profile state,
// and whether SmartRealm server-backed services are currently allowed.
type ProfilesSnapshot struct {
	LocalOnly            bool                  `json:"localOnly,omitempty"` // 本地使用模式，见 local_mode.go
	SelfHosted           bool                  `json:"selfHosted,omitempty"` // 登记在用户自建的服务器上
	ExitFromServer       bool                  `json:"exitFromServer,omitempty"` // 固定出口由自建服务器指定，本机不能改
	LocalNodes           []LocalNodeView       `json:"localNodes,omitempty"` // 用户自己添加的节点
	ActiveID             string                `json:"activeId"`
	ActiveKind           string                `json:"activeKind"` // "smartrealm" | "custom"
	ActiveName           string                `json:"activeName"`
	ActiveGroup          string                `json:"activeGroup,omitempty"`
	AvailableGroups      []string              `json:"availableGroups,omitempty"`
	SmartRealmReady      bool                  `json:"smartRealmReady"`
	SmartRealmState      string                `json:"smartRealmState"` // "ready" | "syncing" | "missing" | "error"
	SmartRealmError      string                `json:"smartRealmError,omitempty"`
	ServicesAllowed      bool                  `json:"servicesAllowed"`
	ServicesBlockWhy     string                `json:"servicesBlockWhy,omitempty"`
	// 分流、应用锁定、熔断是否可用：官方订阅看灵域订阅，外部订阅看是否选了本机家宽出口（local_exit.go）。
	ProtectionAllowed    bool                  `json:"protectionAllowed"`
	ProtectionBlockWhy   string                `json:"protectionBlockWhy,omitempty"`
	LocalExit            *LocalExitConfig      `json:"localExit,omitempty"`
	LocalExitNodes       []string              `json:"localExitNodes,omitempty"` // 当前外部订阅里可选的节点
	RemoteAllowed        bool                  `json:"remoteAllowed"`
	RemoteUsingCustom    bool                  `json:"remoteUsingCustom,omitempty"`
	CustomRemoteRelayURL string                `json:"customRemoteRelayUrl,omitempty"`
	CustomRemoteHasKey   bool                  `json:"customRemoteHasKey,omitempty"`
	CustomRemoteSTUN     string                `json:"customRemoteStun,omitempty"`
	MeshAllowed          bool                  `json:"meshAllowed"`
	MeshUsingCustom      bool                  `json:"meshUsingCustom,omitempty"`
	CustomMeshControlURL string                `json:"customMeshControlUrl,omitempty"`
	CustomMeshHasAuthKey bool                  `json:"customMeshHasAuthKey,omitempty"`
	Profiles             []SubscriptionProfile `json:"profiles"`
}

func (c *AgentConfig) HasCustomRemoteRelay() bool {
	return c != nil && strings.TrimSpace(c.CustomRemoteRelayURL) != ""
}

func (c *AgentConfig) HasCustomMesh() bool {
	return c != nil && strings.TrimSpace(c.CustomMeshControlURL) != ""
}

func (c *AgentConfig) EffectiveProfileID() string {
	if c == nil {
		return smartRealmProfileID
	}
	id := strings.TrimSpace(c.ActiveProfileID)
	if id == "" || id == smartRealmProfileID {
		return smartRealmProfileID
	}
	for _, p := range c.CustomProfiles {
		if p.ID == id {
			return id
		}
	}
	return smartRealmProfileID
}

func (c *AgentConfig) IsCustomProfileActive() bool {
	return c.EffectiveProfileID() != smartRealmProfileID
}

func (c *AgentConfig) ActiveCustomProfile() *SubscriptionProfile {
	if c == nil {
		return nil
	}
	id := c.EffectiveProfileID()
	if id == smartRealmProfileID {
		return nil
	}
	for i := range c.CustomProfiles {
		if c.CustomProfiles[i].ID == id {
			cp := c.CustomProfiles[i]
			return &cp
		}
	}
	return nil
}

func generateCustomProfileID() string {
	var b [6]byte
	_, _ = rand.Read(b[:])
	return "custom-" + hex.EncodeToString(b[:])
}

func (m *CoreManager) profilesDir() string {
	return filepath.Join(m.coreDir(), "profiles")
}

func (m *CoreManager) customRawYAMLPath(id string) string {
	safe := strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			return r
		}
		return '_'
	}, strings.TrimSpace(id))
	return filepath.Join(m.profilesDir(), safe+".raw.yaml")
}

func (m *CoreManager) smartRealmRawYAMLPath() string {
	return filepath.Join(m.profilesDir(), "smartrealm.raw.yaml")
}

func (m *CoreManager) IsCustomProfileActive() bool {
	if m == nil || m.cfg == nil {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.cfg.IsCustomProfileActive()
}

// HasSmartRealmSubscription reports whether this device currently has a usable SmartRealm subscription
// (either already cached on disk / configured URL, or confirmed available by the server).
func (m *CoreManager) HasSmartRealmSubscription() bool {
	if m == nil || m.cfg == nil || m.cfg.LocalOnly {
		return false
	}
	m.mu.Lock()
	missing := m.smartRealmSubMissing
	subURL := strings.TrimSpace(m.cfg.SubURL)
	m.mu.Unlock()
	if missing {
		return false
	}
	if subURL != "" {
		return true
	}
	if st, err := os.Stat(m.smartRealmRawYAMLPath()); err == nil && st.Size() > 128 {
		return true
	}
	if !m.IsCustomProfileActive() {
		if raw, err := os.ReadFile(m.configYAMLPath()); err == nil && len(raw) > 128 && isSmartRealmYAML(string(raw)) {
			return true
		}
	}
	return strings.TrimSpace(m.cfg.FID) != ""
}

// SmartRealmServicesAllowed gates all server-resource-consuming & SmartRealm-managed capabilities:
// - 异地组网 (Headscale + DERP relay)
// - 远程控制 (sr-signal + 443 E2EE relay)
// - 安全加固 / 固定家宽熔断 / 双轨分流 / Claude 强锁
// - 云端节点/流量/体检遥测上报
func (m *CoreManager) SmartRealmServicesAllowed() (bool, string) {
	if m == nil || m.cfg == nil {
		return false, "客户端尚未初始化完成"
	}
	if m.IsCustomProfileActive() {
		return false, "当前使用外部自定义订阅：该功能依托灵域订阅与服务器资源，已自动停用（零占用灵域服务器）；切回「灵域官方订阅」后立即恢复。"
	}
	if m.cfg.LocalOnly {
		return false, "本地使用模式没有连接灵域服务器：登录灵域账号，或填写你自己的服务器后可用。"
	}
	if !m.HasSmartRealmSubscription() {
		return false, "当前账号尚未分配有效灵域订阅：依托灵域服务器资源的功能暂不可用，待分配订阅后将自动拉取并解锁。"
	}
	return true, ""
}

// ProtectionAllowed 决定分流、应用锁定、域名名单、出口熔断是否可用。
// 官方订阅沿用 SmartRealmServicesAllowed；外部订阅只要用户在本机选了家宽出口节点（local_exit.go）就放行，
// 这些能力全在本机运行，不占用灵域服务器，所以不再要求灵域订阅。
func (m *CoreManager) ProtectionAllowed() (bool, string) {
	if m != nil && m.cfg != nil {
		m.mu.Lock()
		local := m.cfg.activeLocalExit() != nil
		m.mu.Unlock()
		if local {
			return true, ""
		}
		if m.IsCustomProfileActive() {
			return false, "当前使用外部订阅：先在「安全」页选一个节点作为固定家宽出口，即可启用分流、应用锁定和出口熔断。"
		}
	}
	return m.SmartRealmServicesAllowed()
}

// RemoteServiceAllowed allows Remote Control either via SmartRealm official relay (for active SmartRealm subscribers)
// OR via the user's own self-hosted cloudrealm-relay server (even under external/unsubscribed profiles, zero SmartRealm server cost!).
func (m *CoreManager) RemoteServiceAllowed() (allowed bool, usingCustom bool, reason string) {
	if m == nil || m.cfg == nil {
		return false, false, "客户端尚未初始化完成"
	}
	m.mu.Lock()
	hasCustom := m.cfg.HasCustomRemoteRelay()
	m.mu.Unlock()
	if hasCustom {
		return true, true, ""
	}
	ok, why := m.SmartRealmServicesAllowed()
	if ok {
		return true, false, ""
	}
	return false, false, why + "（你也可以配置自己的自建远程中转服务器来解锁使用）"
}

// MeshServiceAllowed allows Mesh either via SmartRealm official Headscale (for active SmartRealm subscribers)
// OR via the user's own self-hosted Headscale control server (even under external/unsubscribed profiles, zero SmartRealm server cost!).
func (m *CoreManager) MeshServiceAllowed() (allowed bool, usingCustom bool, reason string) {
	if m == nil || m.cfg == nil {
		return false, false, "客户端尚未初始化完成"
	}
	m.mu.Lock()
	hasCustom := m.cfg.HasCustomMesh()
	m.mu.Unlock()
	if hasCustom {
		return true, true, ""
	}
	ok, why := m.SmartRealmServicesAllowed()
	if ok {
		return true, false, ""
	}
	return false, false, why + "（你也可以配置自己的自建 Headscale 控制服务器来解锁使用）"
}

func isSmartRealmYAML(raw string) bool {
	return strings.Contains(raw, "name: SmartRealm\n") ||
		strings.Contains(raw, "name: SmartRealm\r") ||
		strings.Contains(raw, "name: SmartRealm,") ||
		strings.Contains(raw, "name: SmartRealm}") ||
		strings.Contains(raw, "name: 'SmartRealm'") ||
		strings.Contains(raw, `name: "SmartRealm"`) ||
		strings.Contains(raw, "name: "+exitGuardGroupName)
}

func validateCustomClashYAML(raw string) error {
	trimmed := strings.TrimSpace(raw)
	if len(trimmed) < 48 {
		return errors.New("订阅内容过短或为空，请检查链接或 YAML 内容")
	}
	lower := strings.ToLower(trimmed)
	if strings.HasPrefix(lower, "<!doctype html") || strings.HasPrefix(lower, "<html") {
		return errors.New("订阅链接返回了网页内容而非 Clash/Mihomo YAML 配置，请确认使用的是 Clash 订阅地址")
	}
	hasProxies := strings.Contains(lower, "proxies:") || strings.Contains(lower, "proxy-providers:")
	if !hasProxies {
		return errors.New("当前内容不是 Clash/Mihomo YAML 格式（缺少 proxies 或 proxy-providers；如为 Base64/节点链接请先转换或使用 Clash 订阅地址）")
	}
	if _, err := sanitizeCustomProfileYAML(raw); err != nil {
		return err
	}
	return nil
}

func countYAMLProxies(raw string) int {
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	lines := strings.Split(normalized, "\n")
	inProxies := false
	count := 0
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		isTop := len(line) > 0 && line[0] != ' ' && line[0] != '\t'
		if isTop {
			inProxies = (strings.ToLower(trimmed) == "proxies:")
			continue
		}
		if inProxies && strings.HasPrefix(trimmed, "-") {
			if strings.Contains(trimmed, "name:") {
				count++
			}
		}
	}
	return count
}

// buildUnmanagedCustomMihomoYAML prepares a user-imported third-party Clash/Mihomo YAML
// to run cleanly inside the local built-in Mihomo engine WITHOUT ANY SmartRealm rules,
// proxy groups, exit guard, SSFP, Claude lock, IPv6/QUIC rewrite, or mesh injection.
// It normalizes local listen ports, controller, secret, allow-lan and the optional TUN block, and drops
// top-level settings a subscription has no business changing (see sanitizeCustomProfileYAML).
func buildUnmanagedCustomMihomoYAML(raw, ctrlAddr, secret string, mixedPort int, tunEnable bool, allowLan bool) (string, error) {
	profile, err := sanitizeCustomProfileYAML(raw)
	if err != nil {
		return "", err
	}

	var b strings.Builder
	b.WriteString("# Local Unmanaged Custom Profile (external subscription)\n")
	b.WriteString(fmt.Sprintf("mixed-port: %d\n", mixedPort))
	b.WriteString(fmt.Sprintf("allow-lan: %v\n", allowLan))
	b.WriteString(coreLogLevelLine)
	b.WriteString(fmt.Sprintf("external-controller: %s\n", ctrlAddr))
	if secret != "" {
		b.WriteString(fmt.Sprintf("secret: '%s'\n", strings.ReplaceAll(secret, "'", "''")))
	}
	b.WriteString(geoxURLSection(secret)) // 分流数据同样只从本机取签名校验过的，见 core_data_update.go
	if tunEnable {
		writeTUNSection(&b, "system", nil, tunUsesDescriptor())
	} else {
		b.WriteString("tun:\n")
		b.WriteString("  enable: false\n")
	}
	b.WriteString(profile)
	if allowLan {
		return injectLANGuard(b.String()), nil
	}
	return b.String(), nil
}

func fetchExternalSubscriptionYAML(ctx context.Context, rawURL string, useLocalProxy bool) (string, error) {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", errors.New("请输入有效的 http:// 或 https:// 订阅链接")
	}
	clients := []*http.Client{directCoreHTTPClient(20 * time.Second)}
	if useLocalProxy {
		if pu, perr := url.Parse(fmt.Sprintf("http://127.0.0.1:%d", managedMixedPort)); perr == nil {
			clients = append(clients, &http.Client{
				Timeout: 20 * time.Second,
				Transport: &http.Transport{
					Proxy:                 http.ProxyURL(pu),
					DialContext:           (&net.Dialer{Timeout: 8 * time.Second}).DialContext,
					TLSHandshakeTimeout:   8 * time.Second,
					ResponseHeaderTimeout: 15 * time.Second,
					DisableKeepAlives:     true,
				},
			})
		}
	}
	var lastErr error
	for _, cli := range clients {
		req, rerr := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
		if rerr != nil {
			lastErr = rerr
			continue
		}
		req.Header.Set("User-Agent", "clash-verge/v2.0.0 mihomo/1.18")
		resp, derr := cli.Do(req)
		if derr != nil {
			lastErr = fmt.Errorf("拉取外部订阅失败: %w", derr)
			continue
		}
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, maxCustomSubscriptionBytes+1))
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			lastErr = fmt.Errorf("外部订阅返回 HTTP %d", resp.StatusCode)
			continue
		}
		if readErr != nil {
			lastErr = readErr
			continue
		}
		if len(body) > maxCustomSubscriptionBytes {
			return "", fmt.Errorf("订阅内容超过 %d MB，未使用", maxCustomSubscriptionBytes>>20)
		}
		text := string(body)
		if verr := validateCustomClashYAML(text); verr != nil {
			return "", verr
		}
		return text, nil
	}
	if lastErr != nil {
		return "", lastErr
	}
	return "", errors.New("拉取外部订阅失败")
}

// readCustomGroupState reads proxy groups and selectable nodes from a third-party Mihomo config
// without filtering for SmartRealm suffixes or groups.
func readCustomGroupState(ctx context.Context, apiBase, secret, preferredGroup string) (*groupState, string, []string, error) {
	raw, code, err := clashRequest(ctx, apiBase, secret, http.MethodGet, "/proxies", nil, 4*time.Second)
	if err != nil || code != 200 {
		return nil, "", nil, fmt.Errorf("clash /proxies failed (code=%d err=%v)", code, err)
	}
	var parsed struct {
		Proxies map[string]clashProxy `json:"proxies"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, "", nil, err
	}

	type candGroup struct {
		name      string
		isSelect  bool
		realCount int
		order     int
	}
	// If GLOBAL has an ordered All list, preserve its ordering as tie-breaker.
	globalOrder := map[string]int{}
	if gGlobal, ok := parsed.Proxies["GLOBAL"]; ok {
		for idx, n := range gGlobal.All {
			globalOrder[n] = idx + 1
		}
	}

	var cands []candGroup
	for name, p := range parsed.Proxies {
		if name == "GLOBAL" || name == "DIRECT" || name == "REJECT" || name == "COMPATIBLE" || name == "PASS" {
			continue
		}
		switch name { // 启用本机家宽出口后客户端自己加的组，不是用户订阅里的
		case localExitGroup, exitGuardGroupName, exitProbeGroupName, fastTrackGroupName:
			continue
		}
		if len(p.All) == 0 {
			continue
		}
		pt := strings.ToLower(strings.TrimSpace(p.Type))
		isSel := pt == "selector"
		if !isSel && pt != "urltest" && pt != "fallback" && pt != "loadbalance" {
			continue
		}
		rc := 0
		for _, child := range p.All {
			if child == "DIRECT" || child == "REJECT" || child == "COMPATIBLE" || child == "PASS" {
				continue
			}
			rc++
		}
		if rc == 0 {
			continue
		}
		ord := globalOrder[name]
		if ord == 0 {
			ord = 9999
		}
		cands = append(cands, candGroup{name: name, isSelect: isSel, realCount: rc, order: ord})
	}
	if len(cands) == 0 {
		return nil, "", nil, errors.New("外部订阅未找到可选代理分组")
	}
	sort.Slice(cands, func(i, j int) bool {
		if cands[i].isSelect != cands[j].isSelect {
			return cands[i].isSelect
		}
		if cands[i].order != cands[j].order {
			return cands[i].order < cands[j].order
		}
		if cands[i].realCount != cands[j].realCount {
			return cands[i].realCount > cands[j].realCount
		}
		return cands[i].name < cands[j].name
	})

	available := make([]string, 0, len(cands))
	chosen := cands[0].name
	pref := strings.TrimSpace(preferredGroup)
	for _, cg := range cands {
		available = append(available, cg.name)
		if pref != "" && cg.name == pref {
			chosen = cg.name
		}
	}

	g := parsed.Proxies[chosen]
	st := &groupState{
		rawByClean: make(map[string]string, len(g.All)),
		history:    make(map[string][][2]int64, len(g.All)),
	}
	for _, rawName := range g.All {
		if rawName == "DIRECT" || rawName == "REJECT" || rawName == "COMPATIBLE" || rawName == "PASS" {
			continue
		}
		if _, dup := st.rawByClean[rawName]; dup {
			continue
		}
		st.routes = append(st.routes, rawName)
		st.rawByClean[rawName] = rawName
		items := proxyHistoryItems(parsed.Proxies[rawName])
		if len(items) > 10 {
			items = items[len(items)-10:]
		}
		if len(items) > 0 {
			pairs := make([][2]int64, 0, len(items))
			for _, it := range items {
				if it.Time.IsZero() || it.Delay < 0 || it.Delay > 60000 {
					continue
				}
				pairs = append(pairs, [2]int64{it.Time.Unix(), int64(it.Delay)})
			}
			if len(pairs) > 0 {
				st.history[rawName] = pairs
			}
		}
	}
	if len(st.routes) == 0 {
		return nil, chosen, available, errors.New("当前分组暂无可用节点")
	}
	st.nowRaw = g.Now
	st.nowClean = g.Now
	if g.Fixed != "" {
		st.fixedClean = g.Fixed
	}
	return st, chosen, available, nil
}

func (m *CoreManager) SetCustomGroupSelection(group string) {
	m.mu.Lock()
	m.customActiveGroup = strings.TrimSpace(group)
	m.mu.Unlock()
}

func (m *CoreManager) CustomGroupStateMeta() (string, []string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	avail := append([]string(nil), m.customAvailGroups...)
	return m.customActiveGroup, avail
}

func (m *CoreManager) UpdateCustomGroupMeta(active string, available []string) {
	m.mu.Lock()
	m.customActiveGroup = active
	m.customAvailGroups = append([]string(nil), available...)
	m.mu.Unlock()
}

func (m *CoreManager) SetSmartRealmSubState(state, errMsg string, missing bool) {
	m.mu.Lock()
	m.smartRealmSubState = state
	m.smartRealmSubErr = errMsg
	m.smartRealmSubMissing = missing
	m.mu.Unlock()
}

// ProfilesSnapshot returns a thread-safe snapshot of SmartRealm + custom profiles and capability gate state.
func (m *CoreManager) ProfilesSnapshot() ProfilesSnapshot {
	m.mu.Lock()
	activeID := m.cfg.EffectiveProfileID()
	activeKind := "smartrealm"
	accountProfileName := smartRealmProfileName
	if m.cfg.SelfHosted {
		accountProfileName = "自建服务器的订阅"
	}
	activeName := accountProfileName
	if activeID != smartRealmProfileID {
		activeKind = "custom"
	}
	customCopy := make([]SubscriptionProfile, len(m.cfg.CustomProfiles))
	copy(customCopy, m.cfg.CustomProfiles)
	srState := m.smartRealmSubState
	srErr := m.smartRealmSubErr
	srNodeCount := m.smartRealmNodeCount
	srUpdatedAt := m.smartRealmUpdatedAt
	customGroup := m.customActiveGroup
	customAvail := append([]string(nil), m.customAvailGroups...)
	m.mu.Unlock()

	srReady := m.HasSmartRealmSubscription()
	if snap := snapshotTrayState(); len(snap.Routes) > 0 {
		srNodeCount = len(snap.Routes)
	}
	if srState == "" {
		if srReady {
			srState = "ready"
		} else {
			srState = "missing"
		}
	}
	allowed, blockWhy := m.SmartRealmServicesAllowed()
	protAllowed, protWhy := m.ProtectionAllowed()
	localExit, exitNodes := m.localExitSnapshot()
	remoteAllowed, remoteCustom, _ := m.RemoteServiceAllowed()
	meshAllowed, meshCustom, _ := m.MeshServiceAllowed()

	m.mu.Lock()
	cRemURL := strings.TrimSpace(m.cfg.CustomRemoteRelayURL)
	cRemHasKey := strings.TrimSpace(m.cfg.CustomRemoteRelayKey) != ""
	cRemSTUN := strings.TrimSpace(m.cfg.CustomRemoteSTUN)
	cMeshURL := strings.TrimSpace(m.cfg.CustomMeshControlURL)
	cMeshHasKey := strings.TrimSpace(m.cfg.CustomMeshAuthKey) != ""
	localNodes := localNodeViews(m.cfg.LocalNodes)
	m.mu.Unlock()

	profiles := make([]SubscriptionProfile, 0, 1+len(customCopy))
	official := SubscriptionProfile{
		ID:        smartRealmProfileID,
		Name:      accountProfileName,
		Kind:      "smartrealm",
		NodeCount: srNodeCount,
		UpdatedAt: srUpdatedAt,
		LastError: srErr,
	}
	if !m.cfg.LocalOnly { // 本地模式没有官方订阅可选
		profiles = append(profiles, official)
	}
	for _, p := range customCopy {
		p.Kind = "custom"
		if p.ID == activeID {
			activeName = p.Name
		}
		profiles = append(profiles, p)
	}

	return ProfilesSnapshot{
		LocalOnly:            m.cfg.LocalOnly,
		SelfHosted:           m.cfg.SelfHosted,
		ExitFromServer:       m.cfg.SelfHosted && m.cfg.ServerExitIP != "",
		LocalNodes:           localNodes,
		ActiveID:             activeID,
		ActiveKind:           activeKind,
		ActiveName:           activeName,
		ActiveGroup:          customGroup,
		AvailableGroups:      customAvail,
		SmartRealmReady:      srReady,
		SmartRealmState:      srState,
		SmartRealmError:      srErr,
		ServicesAllowed:      allowed,
		ServicesBlockWhy:     blockWhy,
		ProtectionAllowed:    protAllowed,
		ProtectionBlockWhy:   protWhy,
		LocalExit:            localExit,
		LocalExitNodes:       exitNodes,
		RemoteAllowed:        remoteAllowed,
		RemoteUsingCustom:    remoteCustom,
		CustomRemoteRelayURL: cRemURL,
		CustomRemoteHasKey:   cRemHasKey,
		CustomRemoteSTUN:     cRemSTUN,
		MeshAllowed:          meshAllowed,
		MeshUsingCustom:      meshCustom,
		CustomMeshControlURL: cMeshURL,
		CustomMeshHasAuthKey: cMeshHasKey,
		Profiles:             profiles,
	}
}

func (m *CoreManager) buildProfileConfig(raw string, isCustom bool) (string, error) {
	m.mu.Lock()
	tunEnabled := m.tunOn
	allowLan := m.allowLanOn
	meshRoute := m.meshRouteOn
	splitCfg := m.splitCfg
	blocked := m.exitGuardBlocked
	localExit := m.cfg.activeLocalExit()
	m.mu.Unlock()
	if isCustom {
		raw, err := m.withLocalNodes(raw)
		if err != nil {
			return "", err
		}
		return buildCustomMihomoYAML(raw, localExit, managedControllerAddr, m.secret, m.mixedPort(), tunEnabled, allowLan, meshRoute, splitCfg, blocked)
	}
	return buildManagedMihomoYAMLFull(raw, managedControllerAddr, m.secret, managedMixedPort, tunEnabled, allowLan, meshRoute, splitCfg, blocked), nil
}

// checkCustomProfile reports whether the engine could run a third-party subscription.
// id 是已有订阅的 ID，新导入时为空；只有正在用的那份才带上家宽出口设置，别的订阅里没有那个节点。
func (m *CoreManager) checkCustomProfile(id, raw string) error {
	m.mu.Lock()
	active := id != "" && m.cfg.EffectiveProfileID() == id
	tun, lan := m.tunOn, m.allowLanOn
	m.mu.Unlock()
	build := func() (string, error) {
		return buildUnmanagedCustomMihomoYAML(raw, managedControllerAddr, m.secret, m.mixedPort(), tun, lan)
	}
	if active {
		build = func() (string, error) { return m.buildProfileConfig(raw, true) }
	}
	merged, err := build()
	if err != nil {
		return err
	}
	return m.validateConfig(merged)
}

// writeActiveProfileConfig writes <coreDir>/config.yaml for whichever profile is active
// (managed SmartRealm YAML vs unmanaged raw third-party YAML). A configuration the engine refuses is not written.
func (m *CoreManager) writeActiveProfileConfig(raw string, isCustom bool) (string, error) {
	merged, err := m.buildProfileConfig(raw, isCustom)
	if err != nil {
		return "", err
	}
	if err := m.validateConfig(merged); err != nil {
		return "", err
	}
	if err := m.writeConfigYAML(merged); err != nil {
		return "", err
	}
	if isCustom && m.exitGroupsManaged() {
		// 启用了本机家宽出口：熔断状态要保留，刷新订阅不能把已经断开的出口放开。
		m.detectSSFPAvailability(merged)
	} else if isCustom {
		m.mu.Lock()
		// ssfpEnabled is the user's saved preference: every use is gated by ssfpAvailable, so leave it alone
		// and it is still there after switching back to the official profile.
		m.ssfpAvailable = false
		m.fastAvailable = false
		m.ipv6Rejected = false
		m.meshBypassGuard = false
		m.exitGuardBlocked = false
		m.exitGuardReason = ""
		m.exitOutage = exitOutage{}
		m.mu.Unlock()
	} else {
		m.detectSSFPAvailability(merged)
	}
	return merged, nil
}

// ImportCustomProfile imports a third-party Clash/Mihomo subscription via URL or pasted YAML text.
// Custom profiles are stored separately and run completely unmanaged without SmartRealm rules or telemetry.
func (m *CoreManager) ImportCustomProfile(ctx context.Context, name, subURL, rawYAML string, activate bool) (SubscriptionProfile, error) {
	subURL = strings.TrimSpace(subURL)
	rawYAML = strings.TrimSpace(rawYAML)
	name = strings.TrimSpace(name)

	var content string
	if rawYAML != "" {
		if err := validateCustomClashYAML(rawYAML); err != nil {
			return SubscriptionProfile{}, err
		}
		content = rawYAML
	} else if subURL != "" {
		var err error
		content, err = fetchExternalSubscriptionYAML(ctx, subURL, m.IsRunning())
		if err != nil {
			return SubscriptionProfile{}, err
		}
	} else {
		return SubscriptionProfile{}, errors.New("请提供 Clash 订阅链接或粘贴 YAML 配置内容")
	}

	if name == "" {
		if subURL != "" {
			if u, perr := url.Parse(subURL); perr == nil && u.Host != "" {
				name = u.Host
			}
		}
		if name == "" {
			name = fmt.Sprintf("外部订阅 %s", time.Now().Format("01-02 15:04"))
		}
	}

	if err := m.checkCustomProfile("", content); err != nil {
		return SubscriptionProfile{}, err
	}

	id := generateCustomProfileID()
	if err := os.MkdirAll(m.profilesDir(), 0o700); err != nil {
		return SubscriptionProfile{}, err
	}
	rawPath := m.customRawYAMLPath(id)
	tmp := rawPath + ".tmp"
	if err := os.WriteFile(tmp, []byte(content), 0o600); err != nil {
		return SubscriptionProfile{}, err
	}
	if err := os.Rename(tmp, rawPath); err != nil {
		return SubscriptionProfile{}, err
	}

	prof := SubscriptionProfile{
		ID:        id,
		Name:      name,
		Kind:      "custom",
		URL:       subURL,
		NodeCount: countYAMLProxies(content),
		UpdatedAt: time.Now().Unix(),
	}

	m.mu.Lock()
	m.cfg.CustomProfiles = append(m.cfg.CustomProfiles, prof)
	m.mu.Unlock()
	if err := saveConfig(m.cfgPath, m.cfg); err != nil {
		return SubscriptionProfile{}, err
	}
	log.Printf("profiles: imported custom external subscription %q (%s, %d proxies)", prof.Name, prof.ID, prof.NodeCount)

	if activate {
		if err := m.SwitchProfile(ctx, prof.ID); err != nil {
			return prof, err
		}
	}
	return prof, nil
}

// RefreshCustomProfile re-downloads an imported URL-based custom subscription and hot-reloads if active.
func (m *CoreManager) RefreshCustomProfile(ctx context.Context, id string) (SubscriptionProfile, error) {
	id = strings.TrimSpace(id)
	m.mu.Lock()
	idx := -1
	var target SubscriptionProfile
	for i, p := range m.cfg.CustomProfiles {
		if p.ID == id {
			idx = i
			target = p
			break
		}
	}
	activeID := m.cfg.EffectiveProfileID()
	m.mu.Unlock()
	if idx < 0 {
		return SubscriptionProfile{}, errors.New("未找到该外部订阅")
	}
	if strings.TrimSpace(target.URL) == "" {
		return target, errors.New("本地粘贴导入的 YAML 无远程链接，请重新导入或编辑")
	}
	content, err := fetchExternalSubscriptionYAML(ctx, target.URL, m.IsRunning())
	if err == nil {
		err = m.checkCustomProfile(id, content) // before the copy that works is overwritten
	}
	if err != nil {
		m.mu.Lock()
		if idx < len(m.cfg.CustomProfiles) && m.cfg.CustomProfiles[idx].ID == id {
			m.cfg.CustomProfiles[idx].LastError = err.Error()
		}
		m.mu.Unlock()
		_ = saveConfig(m.cfgPath, m.cfg)
		return target, err
	}
	if err := os.MkdirAll(m.profilesDir(), 0o700); err != nil {
		return target, err
	}
	rawPath := m.customRawYAMLPath(id)
	tmp := rawPath + ".tmp"
	if err := os.WriteFile(tmp, []byte(content), 0o600); err != nil {
		return target, err
	}
	if err := os.Rename(tmp, rawPath); err != nil {
		return target, err
	}

	target.NodeCount = countYAMLProxies(content)
	target.UpdatedAt = time.Now().Unix()
	target.LastError = ""
	m.mu.Lock()
	if idx < len(m.cfg.CustomProfiles) && m.cfg.CustomProfiles[idx].ID == id {
		target.LocalExit = m.cfg.CustomProfiles[idx].LocalExit // 下载期间用户可能改过
		m.cfg.CustomProfiles[idx] = target
	}
	m.mu.Unlock()
	_ = saveConfig(m.cfgPath, m.cfg)

	if activeID == id {
		merged, werr := m.writeActiveProfileConfig(content, true)
		if werr != nil {
			return target, werr
		}
		if m.IsRunning() {
			_, sc, rerr := clashRequest(ctx, m.controllerBaseURL(), m.secret, http.MethodPut, "/configs?force=true", map[string]string{
				"payload": merged,
			}, 12*time.Second)
			if rerr != nil || sc < 200 || sc >= 300 {
				return target, fmt.Errorf("热重载外部订阅失败 (HTTP %d): %v", sc, rerr)
			}
			m.syncTUNInterface(ctx)
		}
	}
	return target, nil
}

// DeleteCustomProfile deletes a custom external subscription. If it was active, falls back to SmartRealm profile.
func (m *CoreManager) DeleteCustomProfile(ctx context.Context, id string) error {
	id = strings.TrimSpace(id)
	if id == "" || id == smartRealmProfileID {
		return errors.New("灵域官方订阅不可删除")
	}
	m.mu.Lock()
	wasActive := m.cfg.EffectiveProfileID() == id
	next := make([]SubscriptionProfile, 0, len(m.cfg.CustomProfiles))
	found := false
	for _, p := range m.cfg.CustomProfiles {
		if p.ID == id {
			found = true
			continue
		}
		next = append(next, p)
	}
	if !found {
		m.mu.Unlock()
		return errors.New("未找到该外部订阅")
	}
	m.cfg.CustomProfiles = next
	if wasActive {
		m.cfg.ActiveProfileID = smartRealmProfileID
		m.customActiveGroup = ""
		m.customAvailGroups = nil
	}
	m.mu.Unlock()
	_ = os.Remove(m.customRawYAMLPath(id))
	_ = saveConfig(m.cfgPath, m.cfg)

	if wasActive {
		// Try switching back to SmartRealm subscription cleanly; if account has none, stop core cleanly.
		if err := m.SwitchProfile(ctx, smartRealmProfileID); err != nil {
			log.Printf("profiles: fallback to SmartRealm after deleting active custom profile: %v", err)
			m.Stop()
		}
	}
	return nil
}

// SwitchProfile switches the built-in Mihomo engine between SmartRealm managed mode and a custom external subscription.
func (m *CoreManager) SwitchProfile(ctx context.Context, id string) error {
	id = strings.TrimSpace(id)
	if id == "" {
		id = smartRealmProfileID
	}

	var targetCustom *SubscriptionProfile
	m.mu.Lock()
	if id != smartRealmProfileID {
		for i := range m.cfg.CustomProfiles {
			if m.cfg.CustomProfiles[i].ID == id {
				cp := m.cfg.CustomProfiles[i]
				targetCustom = &cp
				break
			}
		}
		if targetCustom == nil {
			m.mu.Unlock()
			return errors.New("未找到指定的外部订阅")
		}
	}
	prevID := m.cfg.EffectiveProfileID()
	m.cfg.ActiveProfileID = id
	m.customActiveGroup = ""
	m.customAvailGroups = nil
	m.mu.Unlock()
	_ = saveConfig(m.cfgPath, m.cfg)
	prevConfig, _ := os.ReadFile(m.configYAMLPath())
	rollBack := func() {
		m.mu.Lock()
		m.cfg.ActiveProfileID = prevID
		m.mu.Unlock()
		_ = saveConfig(m.cfgPath, m.cfg)
		if len(prevConfig) > 0 { // the next start must not run the profile that was just refused
			if err := m.writeConfigYAML(string(prevConfig)); err != nil {
				log.Printf("profiles: restoring the previous configuration failed: %v", err)
			}
		}
	}

	var applyErr error
	if targetCustom != nil {
		rawBytes, err := os.ReadFile(m.customRawYAMLPath(targetCustom.ID))
		if err != nil {
			if targetCustom.URL != "" {
				var fetched string
				fetched, err = fetchExternalSubscriptionYAML(ctx, targetCustom.URL, m.IsRunning())
				if err == nil {
					rawBytes = []byte(fetched)
					_ = os.MkdirAll(m.profilesDir(), 0o700)
					_ = os.WriteFile(m.customRawYAMLPath(targetCustom.ID), rawBytes, 0o600)
				}
			}
		}
		if err != nil {
			applyErr = fmt.Errorf("读取外部订阅配置失败: %w", err)
		} else {
			merged, werr := m.writeActiveProfileConfig(string(rawBytes), true)
			if werr != nil {
				applyErr = werr
			} else if m.IsRunning() {
				m.awaitTUNProviders()
				_, sc, rerr := clashRequest(ctx, m.controllerBaseURL(), m.secret, http.MethodPut, "/configs?force=true", map[string]string{
					"payload": merged,
				}, 12*time.Second)
				if rerr != nil || sc < 200 || sc >= 300 {
					applyErr = fmt.Errorf("切换外部订阅热重载失败 (HTTP %d): %v", sc, rerr)
				} else {
					m.syncTUNInterface(ctx)
				}
			} else {
				applyErr = m.Start(ctx)
			}
		}
		if applyErr != nil {
			rollBack()
			return applyErr
		}
		invalidateCachedIPPure()
		log.Printf("profiles: switched to unmanaged custom external profile %q (%s)", targetCustom.Name, targetCustom.ID)
	} else {
		// Switching to SmartRealm managed subscription: prefer cached raw YAML then refresh, or sync fresh.
		if rawBytes, err := os.ReadFile(m.smartRealmRawYAMLPath()); err == nil && len(rawBytes) > 128 {
			merged, werr := m.writeActiveProfileConfig(string(rawBytes), false)
			if werr == nil {
				if m.IsRunning() {
					_, sc, rerr := clashRequest(ctx, m.controllerBaseURL(), m.secret, http.MethodPut, "/configs?force=true", map[string]string{
						"payload": merged,
					}, 12*time.Second)
					if rerr != nil || sc < 200 || sc >= 300 {
						applyErr = fmt.Errorf("切回灵域订阅热重载失败 (HTTP %d): %v", sc, rerr)
					} else {
						m.syncTUNInterface(ctx)
						_ = m.reapplyExitGroups(ctx)
					}
				} else {
					applyErr = m.Start(ctx)
				}
			} else {
				applyErr = werr
			}
		} else {
			if m.IsRunning() {
				if applyErr = m.ReloadSubscription(ctx, ""); applyErr == nil {
					m.severNonLocalConnections(ctx, m.secret, true, nil, nil) // the user chose another line
				}
			} else {
				if err := m.SyncSubscription(ctx, ""); err != nil {
					applyErr = err
				} else {
					applyErr = m.Start(ctx)
				}
			}
		}
		if applyErr != nil {
			rollBack()
			return applyErr
		}
		invalidateCachedIPPure()
		log.Printf("profiles: switched back to SmartRealm managed profile")
	}

	m.mu.Lock()
	cb := m.onProfileChange
	m.mu.Unlock()
	if cb != nil {
		go cb(id)
	}
	return nil
}

var (
	// accountWiped blocks every later write of account data (config, telemetry, traffic) in this process.
	accountWiped    atomic.Bool
	errAccountWiped = errors.New("账号已解绑，不再写入本机账号数据")
)

// BlockAccountPersistence stops all account writers before their files are deleted: background loops still run
// for a moment during unbind and would otherwise recreate the old account's state. Taking each writer's lock
// once waits for a write already in progress.
func (m *CoreManager) BlockAccountPersistence() {
	accountWiped.Store(true)
	for _, mu := range []*sync.Mutex{&m.secStoreMu, &configSaveMu, &trafficMu} {
		mu.Lock()
		//lint:ignore SA2001 empty critical section is the barrier
		mu.Unlock()
	}
}

// cleanupAccountDataOnUnbind wipes ALL account-specific & subscription credentials/state on disk
// (config.json, active config.yaml, all official & custom subscription YAMLs under core/profiles/,
// security_state.json, traffic totals, tsnet/, and tsnet-custom/) to guarantee zero cross-account
// leakage or orphaned secrets, while preserving stateless public engine binaries (mihomo, GeoSite.dat, Country.mmdb).
func cleanupAccountDataOnUnbind(cfgPath string) {
	baseDir := filepath.Dir(cfgPath)
	_ = os.Remove(cfgPath)
	_ = os.Remove(filepath.Join(baseDir, "security_state.json"))
	_ = os.Remove(filepath.Join(baseDir, "security_state.json.tmp"))
	if tf := trafficFilePath(); tf != "" {
		_ = os.Remove(tf)
	}
	_ = os.Remove(filepath.Join(baseDir, "traffic.json"))
	_ = os.RemoveAll(filepath.Join(baseDir, "tsnet"))
	_ = os.RemoveAll(filepath.Join(baseDir, "tsnet-custom"))
	_ = os.Remove(filepath.Join(baseDir, "core", "config.yaml"))
	_ = os.Remove(filepath.Join(baseDir, "core", "config.yaml.tmp"))
	_ = os.RemoveAll(filepath.Join(baseDir, "core", "profiles"))
	wipePrivilegedEngineHome()
}
