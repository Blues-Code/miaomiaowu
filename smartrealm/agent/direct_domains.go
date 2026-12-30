package main

import (
	"fmt"
	"log"
	"net/url"
	"strings"
	"time"
)

// 本文件负责两件事：用户的直连白名单，以及网络锁在什么情况下放过一条 AI 子进程的直连。
//
// 规则生成、网络锁切断、监控统计三处都要回答"这条连接该不该放过"。判断集中在 guardLockPolicy，
// 避免各处各写一份、改了一处漏掉另一处——界面显示"偏离"而实际没切，或者反过来，都很难排查。

// 固定出口名单里一个域名是怎么进来的。
const (
	domainOriginUser  = "user"  // 用户在本机界面添加
	domainOriginAuto  = "auto"  // 网络锁拦下连接后自动添加
	domainOriginAdmin = "admin" // 网页管理端下发
)

// DomainOrigin 记录固定出口名单中一个域名的来源。
// 名单里有、这里没有的域名，是升级前就存在的条目：当时没有记录，界面应显示"来源未知"，不能猜。
type DomainOrigin struct {
	Source string `json:"source"`
	App    string `json:"app,omitempty"` // 仅 auto：触发它的程序，例如 "ssh（Codex CLI 启动）"
	At     int64  `json:"at,omitempty"`
}

// autoHealNominee 是网络锁切断连接后，提名写入固定出口名单的域名。
type autoHealNominee struct {
	Host string
	App  string
}

// isAlwaysGuardedDomain 判断域名是否属于核心 AI 或风控域名。
// 这些域名换一个出口就可能触发账号风控，因此不受白名单、Geo 规则影响，也不允许加入白名单，
// 除非用户整组关闭了对应的内置名单（off，见 local_rules.go）。
func isAlwaysGuardedDomain(host string, off ...string) bool {
	return isDomainProtectedBySmartSplit(host, nil, off...) || isRiskTelemetryDomain(host, off...)
}

// checkDirectDomains 拒绝把核心 AI 或风控域名加入直连白名单，错误信息直接展示给用户。
// 只拒绝域名本身及其子域名；填写上级域名（如 google.com）是允许的，
// 被它盖住的核心子域名由 buildDirectDomainRuleLines 继续锁住。
func checkDirectDomains(list []string, off ...string) error {
	var refused []string
	for _, d := range list {
		if isAlwaysGuardedDomain(d, off...) {
			refused = append(refused, d)
		}
	}
	if len(refused) == 0 {
		return nil
	}
	return fmt.Errorf("%s 属于核心 AI 或风控域名，必须走固定出口，不能加入直连白名单，否则可能触发账号风控；确实要改，请先关闭对应的内置名单", strings.Join(refused, "、"))
}

// loadDirectDomains 读取已保存的白名单。核心域名表会随版本增加，以前合法的条目可能变成不允许；
// 启动时直接去掉它们，否则之后每次保存分流设置都会因为这条旧数据失败。
func loadDirectDomains(list []string, off ...string) []string {
	out := make([]string, 0, len(list))
	for _, d := range sanitizeCustomDomains(list) {
		if !isAlwaysGuardedDomain(d, off...) {
			out = append(out, d)
		}
	}
	return out
}

// guardedDomainsUnder 列出位于 parent 之下的核心 AI 和风控域名（不含 parent 自身）。
func guardedDomainsUnder(parent string, off ...string) []string {
	var out []string
	collect := func(list []string) {
		for _, d := range list {
			if d = sanitizeDomainEntry(d); strings.HasSuffix(d, "."+parent) {
				out = append(out, d)
			}
		}
	}
	for _, grp := range activeBuiltinGroups(off) {
		collect(grp.Domains)
	}
	collect(activeRiskSuffixes(off))
	return out
}

func guardedDomainRuleLines(d string) []string {
	return []string{
		fmt.Sprintf("  - 'AND,((NETWORK,UDP),(DST-PORT,443),(DOMAIN-SUFFIX,%s)),REJECT' %s", d, splitRuleMarker),
		fmt.Sprintf("  - DOMAIN-SUFFIX,%s,%s %s", d, exitGuardGroupName, splitRuleMarker),
	}
}

// buildDirectDomainRuleLines 生成白名单规则。每条白名单之前，先输出被它盖住的核心域名，
// 这样填写 google.com 不会把 gemini.google.com 一起放成直连。全局模式没有单独的核心域名规则，
// 只能靠这里保证；分流模式下与已有规则重复，由调用方去重。
func buildDirectDomainRuleLines(directDomains []string, off ...string) []string {
	var out []string
	for _, d := range loadDirectDomains(directDomains, off...) {
		for _, core := range guardedDomainsUnder(d, off...) {
			out = append(out, guardedDomainRuleLines(core)...)
		}
		out = append(out, fmt.Sprintf("  - DOMAIN-SUFFIX,%s,DIRECT %s", d, splitRuleMarker))
	}
	return out
}

// codexPathRegex 匹配所在目录或文件名含 codex 的程序，把 Codex 启动的东西从第一个包起就锁进固定出口。
const codexPathRegex = `(?i)(^|[/\\])[^/\\]*codex[^/\\]*([/\\]|$)`

// codexToolPathRegex 匹配放在 Codex 目录里的通用开发工具，例如
// ~/.cache/codex-runtimes/…/native/git/libexec/git-core/git-remote-https。
// 按文件名逐个列出而不是放开整个目录：以后目录里多出不认识的程序时，默认仍然锁住，
// 不会让 Codex 主程序或它的辅助进程意外改走直连。
const codexToolPathRegex = `(?i)(^|[/\\])[^/\\]*codex[^/\\]*[/\\](.*[/\\])?` +
	`(git|git-remote-[a-z]+|git-lfs|ssh|scp|sftp|curl|wget|nc|node|npm|npx|pnpm|yarn|bun|deno|python[0-9.]*|pip[0-9.]*|uv)(\.exe)?$`

// buildCodexToolDirectRuleLines 让 Codex 自带的 git 等工具遵守直连白名单。
// 系统自带的 git 本来就遵守；Codex 自带的那一份路径里含 codex，会先命中 codexPathRegex，
// 不单独放行的话，同一个仓库在终端里能拉、在 Codex 里拉不动。
// 只放行"工具 + 白名单域名"同时成立的连接，工具访问其他域名仍由后面的 codexPathRegex 锁住。
func buildCodexToolDirectRuleLines(directDomains []string, off ...string) []string {
	var out []string
	for _, d := range loadDirectDomains(directDomains, off...) {
		// 与 buildDirectDomainRuleLines 相同：先锁住被这条白名单盖住的核心域名。
		for _, core := range guardedDomainsUnder(d, off...) {
			out = append(out, guardedDomainRuleLines(core)...)
		}
		rule := fmt.Sprintf("AND,((PROCESS-PATH-REGEX,%s),(DOMAIN-SUFFIX,%s)),DIRECT", codexToolPathRegex, d)
		out = append(out, fmt.Sprintf("  - %s %s", yamlSingleQuote(rule), splitRuleMarker))
	}
	return out
}

// isCoreAIAppRule 判断应用规则指向的是否为 Claude 或 ChatGPT/Codex 主程序。
// 只有它们排在白名单之前；用户自己锁进固定出口的其他软件（如浏览器）仍然遵守白名单。
func isCoreAIAppRule(r AppRouteRule) bool {
	if isClaudeAppRule(r) {
		return true
	}
	low := strings.ToLower(r.Name + " " + r.Match)
	return strings.Contains(low, "chatgpt") || strings.Contains(low, "codex") || strings.Contains(low, "openai")
}

// guardLockPolicy 是网络锁判断一条连接时用到的全部设置。它是一份快照，判断期间不需要持锁。
type guardLockPolicy struct {
	customGuard    []string // 固定出口名单
	exemptFast     []string // 旧版"放行极速"名单：照走极速线路，只是不切断
	direct         []string // 直连白名单
	controlHost    string   // 用户自己的管理服务器
	domesticDirect bool     // "国内网站自动直连"开关
	off            []string // 用户关闭的内置名单
	localRules     []LocalRule
}

func (p guardLockPolicy) isControlHost(host string) bool {
	ch := sanitizeDomainEntry(p.controlHost)
	h := sanitizeDomainEntry(host)
	return ch != "" && h != "" && (h == ch || strings.HasSuffix(h, "."+ch))
}

// whitelisted 判断域名是否在直连白名单内。白名单优先于固定出口名单，但永远低于核心 AI 和风控域名。
func (p guardLockPolicy) whitelisted(host string) bool {
	return !isAlwaysGuardedDomain(host, p.off...) && matchDomainSuffixList(host, p.direct)
}

// domesticGeoRules 是订阅里"判定为国内"的规则，键为去掉连字符的小写规则类型。
// 只收明确表示中国大陆的分类；apple-cn、google-cn 这类"国内可访问的海外服务"不算。
var domesticGeoRules = map[string]map[string]bool{
	"geoip":   {"cn": true},
	"geosite": {"cn": true, "geolocation-cn": true},
}

// domesticDirectHit 判断这条连接是否因 GeoFiles 判定为国内而直连。
// 以内核实际命中的规则为准，不在客户端重新算一遍，避免两边结论不一致。
// 用户明确锁进固定出口的域名不算：它此刻还在直连，说明是名单生效前留下的旧连接，应该切断。
func (p guardLockPolicy) domesticDirectHit(c mihomoConnItem, track string) bool {
	if !p.domesticDirect || track != "direct" {
		return false
	}
	kind := strings.ReplaceAll(strings.ToLower(strings.TrimSpace(c.Rule)), "-", "")
	if !domesticGeoRules[kind][strings.ToLower(strings.TrimSpace(c.RulePayload))] {
		return false
	}
	return !isRiskTelemetryDomain(c.Metadata.Host, p.off...) && !isDomainProtectedBySmartSplit(c.Metadata.Host, p.customGuard, p.off...)
}

// exemptsDescendant 判断 AI 子进程（git、ssh、npm 等）的这条连接是否应当放过。
// 主程序自己的连接不经过这里，始终锁在固定出口。
func (p guardLockPolicy) exemptsDescendant(c mihomoConnItem, track string) bool {
	return p.whitelisted(c.Metadata.Host) ||
		p.localRuleHit(c) ||
		isDescendantExemptDomain(c.Metadata.Host, p.customGuard, p.exemptFast, p.controlHost, p.off...) ||
		p.domesticDirectHit(c, track)
}

// hostOfURL 取出地址中的主机名；地址为空或无法解析时返回空字符串。
func hostOfURL(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return ""
	}
	return u.Hostname()
}

// lockPolicyLocked 取出当前设置的快照。调用方必须持有 m.mu。
func (m *CoreManager) lockPolicyLocked() guardLockPolicy {
	p := guardLockPolicy{
		customGuard:    append([]string(nil), m.splitCfg.CustomDomains...),
		exemptFast:     append([]string(nil), m.splitCfg.ExemptFastDomains...),
		direct:         append([]string(nil), m.splitCfg.DirectDomains...),
		off:            append([]string(nil), m.splitCfg.DisabledGroups...),
		localRules:     append([]LocalRule(nil), m.splitCfg.LocalRules...),
		domesticDirect: m.cfg == nil || !m.cfg.DisableDomesticDirect,
	}
	if m.cfg != nil {
		p.controlHost = hostOfURL(m.cfg.Server)
	}
	return p
}

// DomesticDirectEnabled 返回"国内网站自动直连"开关，默认开。
func (m *CoreManager) DomesticDirectEnabled() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.cfg == nil || !m.cfg.DisableDomesticDirect
}

// SetDomesticDirect 切换"国内网站自动直连"。
// 订阅里的国内规则一直都在，这个开关只决定网络锁是否放过命中它们的 AI 子进程，
// 所以不需要重载内核，下一次采样（约 2 秒）就按新设置判断。
func (m *CoreManager) SetDomesticDirect(enabled bool) error {
	m.mu.Lock()
	m.cfg.DisableDomesticDirect = !enabled
	snap := *m.cfg
	m.mu.Unlock()
	log.Printf("settings: domesticDirect=%v", enabled)
	return saveConfig(m.cfgPath, &snap)
}

// DomesticGuardDomains 找出固定出口名单里按 GeoFiles 属于国内的域名，供用户一键移出。
// 只列出、不删除：是否移出由用户决定。开关关闭时返回空，因为那时移出后 AI 子进程再访问，
// 网络锁又会把它加回来，给出这个建议没有意义。已被白名单覆盖的域名本来就直连，也不列。
func (m *CoreManager) DomesticGuardDomains() []string {
	out := []string{}
	m.mu.Lock()
	p := m.lockPolicyLocked()
	m.mu.Unlock()
	if !p.domesticDirect {
		return out
	}
	set := m.domesticGeoSite()
	if set == nil {
		return out
	}
	for _, d := range p.customGuard {
		if !isAlwaysGuardedDomain(d, p.off...) && !p.whitelisted(d) && set.match(d) {
			out = append(out, d)
		}
	}
	return out
}

// nextDomainOrigins 计算保存之后的来源记录：
//   - 原来就在名单里的，沿用旧记录；旧记录为空说明是升级前的条目，保持为空；
//   - 这次新出现的，用 fresh 里给出的来源，没有给出就是用户手动添加；
//   - 已经移出名单的不再保留，以后重新加入时按新的来源记。
func nextDomainOrigins(prevList []string, prev map[string]DomainOrigin, nextList []string, fresh map[string]DomainOrigin) map[string]DomainOrigin {
	known := make(map[string]bool, len(prevList))
	for _, d := range prevList {
		known[d] = true
	}
	out := make(map[string]DomainOrigin, len(nextList))
	for _, d := range nextList {
		if known[d] {
			if o, ok := prev[d]; ok {
				out[d] = o
			}
			continue
		}
		o, ok := fresh[d]
		if !ok {
			o = DomainOrigin{Source: domainOriginUser}
		}
		o.At = time.Now().Unix()
		out[d] = o
	}
	return out
}

func cloneDomainOrigins(src map[string]DomainOrigin) map[string]DomainOrigin {
	out := make(map[string]DomainOrigin, len(src))
	for k, v := range src {
		out[k] = v
	}
	return out
}
