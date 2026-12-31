package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"time"
)

// 设置的导出和导入：把规则、家宽角色和偏好带到另一台电脑。
//
// settingsBundle 是单独定义的一份结构，只有写在这里的字段才会进文件。不从 AgentConfig 里“删掉敏感项”，
// 否则以后往 AgentConfig 加了新的密钥，会在没人注意的情况下被导出去。
//
// 默认只含规则和角色。订阅地址通常带 token，订阅原文和节点里有密码，出口 IP 是用户家里的地址，
// 这些都放在 Private 里，用户明确勾选才写。设备身份、登录信息和远程密码任何时候都不导出。

const (
	settingsBundleFormat  = "cloudrealm-settings"
	settingsBundleVersion = 1
	maxSettingsBundle     = 16 << 20
)

type settingsBundle struct {
	Format  string         `json:"format"`
	Version int            `json:"version"`
	Rules   bundleRules    `json:"rules"`
	Roles   []bundleRole   `json:"roles,omitempty"`
	Prefs   bundlePrefs    `json:"prefs"`
	Private *bundlePrivate `json:"private,omitempty"`
}

// bundleRules 是分流设置。导入时整组替换，空列表就是清空。
type bundleRules struct {
	Mode              string         `json:"mode"`
	CustomDomains     []string       `json:"customDomains"`
	DirectDomains     []string       `json:"directDomains"`
	ExemptFastDomains []string       `json:"exemptFastDomains"`
	AppRules          []AppRouteRule `json:"appRules"`
	LocalRules        []LocalRule    `json:"localRules"`
	DisabledGroups    []string       `json:"disabledGroups"`
	DomesticDirect    bool           `json:"domesticDirect"`
}

// bundleRole 记录某份订阅的家宽出口。按订阅名称对应：订阅 ID 是随机的，换一台电脑就对不上。
type bundleRole struct {
	Profile string `json:"profile"`
	Enabled bool   `json:"enabled"`
	Node    string `json:"node"`
	Via     string `json:"via,omitempty"`
	// ExpectedIP 只在含私密内容时写；没有也不影响，第一次探测会重新记下。
	ExpectedIP string `json:"expectedIp,omitempty"`
}

type bundlePrefs struct {
	Theme         string `json:"theme,omitempty"`
	DesktopNotify bool   `json:"desktopNotify"`
	AutoCore      bool   `json:"autoCoreUpdate"`
	AutoUpgrade   bool   `json:"autoUpgrade"`
}

type bundlePrivate struct {
	Profiles []bundleProfile `json:"profiles,omitempty"`
	Active   string          `json:"active,omitempty"` // 正在用的外部订阅名称
	Nodes    []proxyNode     `json:"nodes,omitempty"`
	RelayURL string          `json:"relayUrl,omitempty"`
	RelayKey string          `json:"relayKey,omitempty"`
	STUN     string          `json:"stun,omitempty"`
	MeshURL  string          `json:"meshUrl,omitempty"`
	MeshKey  string          `json:"meshKey,omitempty"`
}

type bundleProfile struct {
	Name string `json:"name"`
	URL  string `json:"url,omitempty"`
	YAML string `json:"yaml"`
}

// SettingsImportResult 告诉用户导入了什么、还有什么没能用上。
type SettingsImportResult struct {
	Profiles int      `json:"profiles"`
	Nodes    int      `json:"nodes"`
	Rules    int      `json:"rules"`
	Notes    []string `json:"notes,omitempty"`
}

func bundlePrefsOf(c *AgentConfig) bundlePrefs {
	return bundlePrefs{Theme: c.Theme, DesktopNotify: !c.DisableDesktopNotify, AutoCore: c.AutoCoreUpdate, AutoUpgrade: !c.DisableAutoUpgrade}
}

// applyTo 由持有设置锁的调用方使用。
func (p bundlePrefs) applyTo(c *AgentConfig) {
	c.Theme, c.DisableDesktopNotify, c.AutoCoreUpdate, c.DisableAutoUpgrade = p.Theme, !p.DesktopNotify, p.AutoCore, !p.AutoUpgrade
}

// ExportSettings 生成设置文件的内容。同样的设置每次导出的内容都一样，所以文件里不写时间。
func (m *CoreManager) ExportSettings(withPrivate bool) ([]byte, error) {
	split := m.GetRoutingSplitConfig()
	m.mu.Lock()
	cfg := *m.cfg
	m.mu.Unlock()
	b := settingsBundle{
		Format: settingsBundleFormat, Version: settingsBundleVersion, Prefs: bundlePrefsOf(&cfg),
		Rules: bundleRules{
			Mode: split.Mode, CustomDomains: split.CustomDomains, DirectDomains: split.DirectDomains, ExemptFastDomains: split.ExemptFastDomains,
			AppRules: split.AppRules, LocalRules: append([]LocalRule{}, split.LocalRules...), DisabledGroups: append([]string{}, split.DisabledGroups...),
			DomesticDirect: !cfg.DisableDomesticDirect,
		},
	}
	for _, p := range cfg.CustomProfiles {
		if le := p.LocalExit; le != nil && le.Node != "" {
			role := bundleRole{Profile: p.Name, Enabled: le.Enabled, Node: le.Node, Via: le.Via}
			if withPrivate {
				role.ExpectedIP = le.ExpectedIP
			}
			b.Roles = append(b.Roles, role)
		}
	}
	if withPrivate {
		priv := &bundlePrivate{
			Nodes: cfg.LocalNodes, RelayURL: cfg.CustomRemoteRelayURL, RelayKey: cfg.CustomRemoteRelayKey, STUN: cfg.CustomRemoteSTUN,
			MeshURL: cfg.CustomMeshControlURL, MeshKey: cfg.CustomMeshAuthKey,
		}
		for _, p := range cfg.CustomProfiles {
			raw, err := os.ReadFile(m.customRawYAMLPath(p.ID))
			if err != nil {
				return nil, fmt.Errorf("读取订阅「%s」失败: %w", p.Name, err)
			}
			priv.Profiles = append(priv.Profiles, bundleProfile{Name: p.Name, URL: p.URL, YAML: strings.TrimSpace(string(raw))})
			if p.ID == cfg.ActiveProfileID {
				priv.Active = p.Name
			}
		}
		b.Private = priv
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false) // 让用户打开文件时能看懂地址和表达式
	enc.SetIndent("", "  ")
	if err := enc.Encode(b); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// saveSettingsFile 把导出内容写进 dir，不覆盖已有文件。含密码的文件只有本人可读。
// 由客户端写盘而不是让界面下载：内嵌窗口里触发下载，在部分系统上没有任何反应。
func saveSettingsFile(dir string, content []byte, at time.Time) (string, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	base := "灵域设置-" + at.Format("20060102-150405")
	for i := 1; i < 100; i++ {
		name := base
		if i > 1 {
			name += "-" + strconv.Itoa(i)
		}
		p := filepath.Join(dir, name+".json")
		f, err := os.OpenFile(p, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if os.IsExist(err) {
			continue
		}
		if err != nil {
			return "", fmt.Errorf("写入设置文件失败: %w", err)
		}
		_, werr := f.Write(content)
		if cerr := f.Close(); werr == nil {
			werr = cerr
		}
		if werr != nil {
			_ = os.Remove(p)
			return "", fmt.Errorf("写入设置文件失败: %w", werr)
		}
		return p, nil
	}
	return "", errors.New("同名的设置文件太多，请先清理下载文件夹")
}

func parseSettingsBundle(raw []byte) (*settingsBundle, error) {
	if len(raw) > maxSettingsBundle {
		return nil, errors.New("文件太大，不是灵域导出的设置")
	}
	// 没写的布尔项按默认开启处理，免得手工删减过的文件悄悄关掉功能。
	b := settingsBundle{Rules: bundleRules{DomesticDirect: true}, Prefs: bundlePrefs{DesktopNotify: true}}
	if err := json.Unmarshal(bytes.TrimPrefix(raw, []byte("\xef\xbb\xbf")), &b); err != nil || b.Format != settingsBundleFormat {
		return nil, errors.New("这不是灵域导出的设置文件")
	}
	if b.Version > settingsBundleVersion {
		return nil, errors.New("这份设置来自更新的版本，请先更新灵域再导入")
	}
	return &b, nil
}

// sameNode 判断两个节点除名称外是否完全一样，重复导入时据此跳过。
func sameNode(a, b proxyNode) bool {
	strip := func(n proxyNode) map[string]any {
		// 经 JSON 转一遍：内存里的端口是 int，文件里读出来是 float64，直接比较永远不等。
		raw, _ := json.Marshal(n)
		var out map[string]any
		_ = json.Unmarshal(raw, &out)
		delete(out, "name")
		return out
	}
	return reflect.DeepEqual(strip(a), strip(b))
}

// settingsImport 是一次导入的过程。任何一步出错都由 rollBack 恢复到导入前。
type settingsImport struct {
	m        *CoreManager
	b        *settingsBundle
	res      SettingsImportResult
	ids      map[string]string // 文件里的订阅名称 → 本机订阅 ID
	created  []string
	prevCfg  AgentConfig
	prevSpl  RoutingSplitConfig
	prevYAML []byte
}

// ImportSettings 导入一份设置。规则整组替换；订阅和节点只增加，相同的跳过，不删除本机已有的。
// 设备身份、登录状态不受影响。返回的偏好由调用方在自己的锁里保存。
func (m *CoreManager) ImportSettings(ctx context.Context, raw []byte) (SettingsImportResult, bundlePrefs, error) {
	b, err := parseSettingsBundle(raw)
	if err != nil {
		return SettingsImportResult{}, bundlePrefs{}, err
	}
	m.nodesMu.Lock()
	defer m.nodesMu.Unlock()
	im := &settingsImport{m: m, b: b, ids: map[string]string{}, prevSpl: m.GetRoutingSplitConfig()}
	m.mu.Lock()
	im.prevCfg = *m.cfg
	m.mu.Unlock()
	im.prevYAML, _ = os.ReadFile(m.configYAMLPath())
	for _, p := range im.prevCfg.CustomProfiles {
		im.ids[p.Name] = p.ID
	}
	// 顺序有讲究：先有节点和订阅，角色才有对应的对象；最后才切换订阅，切换时会用上前面全部设置。
	for _, step := range []func(context.Context) error{im.nodes, im.profiles, im.rules, im.roles, im.activate, im.servers} {
		if err := step(ctx); err != nil {
			im.rollBack(ctx)
			return SettingsImportResult{}, bundlePrefs{}, fmt.Errorf("没有导入，设置保持原样：%w", err)
		}
	}
	log.Printf("settings: 已导入设置（订阅 %d、节点 %d、规则 %d）", im.res.Profiles, im.res.Nodes, im.res.Rules)
	return im.res, b.Prefs, nil
}

func (im *settingsImport) nodes(ctx context.Context) error {
	if im.b.Private == nil {
		return nil
	}
	cur := im.prevCfg.LocalNodes
	var fresh []proxyNode
next:
	for _, n := range im.b.Private.Nodes {
		for _, have := range cur {
			if sameNode(n, have) {
				continue next
			}
		}
		fresh = append(fresh, n)
	}
	if len(fresh) == 0 {
		return nil
	}
	merged, err := addNodes(cur, fresh)
	if err != nil {
		return err
	}
	check, err := mergeLocalNodes(localNodesTemplate, merged[len(cur):])
	if err == nil {
		err = im.m.checkCustomProfile("", check)
	}
	if err != nil {
		return err
	}
	im.res.Nodes = len(fresh)
	return im.m.setLocalNodes(ctx, merged)
}

func (im *settingsImport) profiles(ctx context.Context) error {
	if im.b.Private == nil {
		return nil
	}
next:
	for _, p := range im.b.Private.Profiles {
		for _, have := range im.prevCfg.CustomProfiles {
			raw, _ := os.ReadFile(im.m.customRawYAMLPath(have.ID))
			if (p.URL != "" && p.URL == have.URL) || strings.TrimSpace(string(raw)) == strings.TrimSpace(p.YAML) {
				im.ids[p.Name] = have.ID // 本机叫别的名字也算同一份
				continue next
			}
		}
		if strings.TrimSpace(p.YAML) == "" {
			return fmt.Errorf("订阅「%s」没有内容", p.Name)
		}
		name := p.Name
		for i := 2; im.hasProfileName(name); i++ {
			name = p.Name + " " + strconv.Itoa(i)
		}
		prof, err := im.m.ImportCustomProfile(ctx, name, p.URL, p.YAML, false)
		if err != nil {
			return fmt.Errorf("订阅「%s」：%w", p.Name, err)
		}
		im.created = append(im.created, prof.ID)
		im.ids[p.Name] = prof.ID
		im.res.Profiles++
	}
	return nil
}

func (im *settingsImport) hasProfileName(name string) bool {
	im.m.mu.Lock()
	defer im.m.mu.Unlock()
	for _, p := range im.m.cfg.CustomProfiles {
		if p.Name == name {
			return true
		}
	}
	return false
}

func (im *settingsImport) rules(ctx context.Context) error {
	r := im.b.Rules
	im.res.Rules = len(r.LocalRules) + len(r.CustomDomains) + len(r.DirectDomains) + len(r.AppRules)
	// 都传非 nil：文件里没有的就是空，不沿用本机的旧规则，否则两台电脑的规则对不上。
	err := im.m.applyRoutingSplit(ctx, RoutingSplitConfig{
		Mode: r.Mode, CustomDomains: append([]string{}, r.CustomDomains...), DirectDomains: append([]string{}, r.DirectDomains...),
		ExemptFastDomains: append([]string{}, r.ExemptFastDomains...), AppRules: append([]AppRouteRule{}, r.AppRules...),
		LocalRules: append([]LocalRule{}, r.LocalRules...), DisabledGroups: append([]string{}, r.DisabledGroups...),
	}, nil)
	if err != nil {
		return err
	}
	return im.m.SetDomesticDirect(r.DomesticDirect)
}

func (im *settingsImport) roles(ctx context.Context) error {
	for _, r := range im.b.Roles {
		id, ok := im.ids[r.Profile]
		if !ok {
			im.res.Notes = append(im.res.Notes, fmt.Sprintf("家宽出口没有设置：这台电脑没有名为「%s」的订阅，导入订阅后请到安全页重新选择", r.Profile))
			continue
		}
		le, err := validateLocalExit(LocalExitConfig{Enabled: r.Enabled, Node: r.Node, Via: r.Via, ExpectedIP: r.ExpectedIP}, im.m.customProxyNames(id))
		if err != nil {
			im.res.Notes = append(im.res.Notes, fmt.Sprintf("订阅「%s」的家宽出口没有设置：%v", r.Profile, err))
			continue
		}
		im.m.mu.Lock()
		active := im.m.cfg.ActiveProfileID == id
		var old *LocalExitConfig
		for _, p := range im.m.cfg.CustomProfiles {
			if p.ID == id {
				old = p.LocalExit
			}
		}
		if le != nil && old != nil && le.ExpectedIP == "" && le.Node == old.Node && le.Via == old.Via {
			le.ExpectedIP = old.ExpectedIP // 文件里没带出口 IP，不能因此丢掉本机已确认的
		}
		same := reflect.DeepEqual(le, old)
		if !active {
			im.m.cfg.setLocalExit(id, le)
		}
		im.m.mu.Unlock()
		if !active || same {
			continue
		}
		in := LocalExitConfig{}
		if le != nil {
			in = *le
		}
		if err := im.m.SetLocalExit(ctx, in); err != nil {
			return err
		}
	}
	return nil
}

// activate 只在本机还没有任何可用线路时选中文件里正在用的订阅；已经在上网的不打断。
// 只选中、写好配置，不启动内核：接管这台电脑的网络要由用户自己点。
func (im *settingsImport) activate(ctx context.Context) error {
	if im.b.Private == nil || im.m.IsCustomProfileActive() || im.m.HasSmartRealmSubscription() {
		return nil
	}
	id := im.ids[im.b.Private.Active]
	if id == "" {
		return nil
	}
	im.m.mu.Lock()
	im.m.cfg.ActiveProfileID = id
	changed := im.m.onProfileChange
	im.m.mu.Unlock()
	if err := im.m.applyActiveCustom(ctx); err != nil {
		return err
	}
	if changed != nil {
		go changed(id)
	}
	return nil
}

// servers 填入自建中转和组网地址。本机已经填过的不覆盖；不在这里连接，导入不应该依赖网络。
func (im *settingsImport) servers(context.Context) error {
	p := im.b.Private
	im.m.mu.Lock()
	if p != nil {
		c, filled := im.m.cfg, false
		if p.RelayURL != "" && c.CustomRemoteRelayURL == "" {
			c.CustomRemoteRelayURL, c.CustomRemoteRelayKey, c.CustomRemoteSTUN, filled = p.RelayURL, p.RelayKey, p.STUN, true
		}
		if p.MeshURL != "" && c.CustomMeshControlURL == "" {
			c.revokeMeshGrants()
			c.CustomMeshControlURL, c.CustomMeshAuthKey, filled = p.MeshURL, p.MeshKey, true
		}
		if filled {
			im.res.Notes = append(im.res.Notes, "自建中转或组网的地址已填入，重新打开灵域后生效")
		}
	}
	snap := *im.m.cfg
	im.m.mu.Unlock()
	return saveConfig(im.m.cfgPath, &snap)
}

// rollBack 恢复导入前的设置和正在用的配置，并删掉这次新建的订阅文件。
func (im *settingsImport) rollBack(ctx context.Context) {
	m, prev := im.m, im.prevCfg
	m.mu.Lock()
	c := m.cfg
	c.CustomProfiles, c.ActiveProfileID, c.LocalNodes = prev.CustomProfiles, prev.ActiveProfileID, prev.LocalNodes
	c.SplitMode, c.CustomExitDomains, c.ExemptFastDomains, c.DirectDomains = prev.SplitMode, prev.CustomExitDomains, prev.ExemptFastDomains, prev.DirectDomains
	c.CustomDomainOrigins, c.AppRules, c.LocalRules, c.DisabledGroups = prev.CustomDomainOrigins, prev.AppRules, prev.LocalRules, prev.DisabledGroups
	c.DisableDomesticDirect = prev.DisableDomesticDirect
	c.CustomRemoteRelayURL, c.CustomRemoteRelayKey, c.CustomRemoteSTUN = prev.CustomRemoteRelayURL, prev.CustomRemoteRelayKey, prev.CustomRemoteSTUN
	c.MeshSharedPorts, c.MeshTrustSelfHostedUser = prev.MeshSharedPorts, prev.MeshTrustSelfHostedUser
	c.CustomMeshControlURL, c.CustomMeshAuthKey = prev.CustomMeshControlURL, prev.CustomMeshAuthKey
	m.splitCfg = im.prevSpl
	snap := *c
	m.mu.Unlock()
	if err := saveConfig(m.cfgPath, &snap); err != nil {
		log.Printf("settings: 恢复设置失败: %v", err)
	}
	for _, id := range im.created {
		_ = os.Remove(m.customRawYAMLPath(id))
	}
	cur, _ := os.ReadFile(m.configYAMLPath())
	if bytes.Equal(cur, im.prevYAML) {
		return
	}
	if len(im.prevYAML) == 0 {
		_ = os.Remove(m.configYAMLPath())
		return
	}
	if err := m.writeConfigYAML(string(im.prevYAML)); err != nil {
		log.Printf("settings: 恢复配置失败: %v", err)
	}
	if m.exitGroupsManaged() {
		m.detectSSFPAvailability(string(im.prevYAML))
	}
	if !m.IsRunning() {
		return
	}
	if _, sc, err := clashRequest(ctx, m.controllerBaseURL(), m.secret, http.MethodPut, "/configs?force=true", map[string]string{"payload": string(im.prevYAML)}, 12*time.Second); err != nil || sc < 200 || sc >= 300 {
		log.Printf("settings: 恢复后重新加载失败 (HTTP %d): %v", sc, err)
	}
	if m.exitGroupsManaged() {
		_ = m.reapplyExitGroups(ctx)
	}
}
