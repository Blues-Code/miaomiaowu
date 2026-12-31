package main

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// 分流数据（GeoSite.dat、Country.mmdb）单独更新：只换数据文件，内核不重启、不断网。
//
// 内核自带「热更新分流数据」的接口 POST /configs/geo：它从配置里 geox-url 指定的地址下载数据，校验格式后关闭旧的
// mmdb 映射、写入新文件、清掉 GeoSite 缓存。现有的 GEOSITE/GEOIP 规则每次匹配都重新取数据，所以立刻生效。
//
// 但内核自己不验发布签名（见 decisions.md：只装签名清单里的版本）。所以 geox-url 一律指向本机客户端：
// 127.0.0.1:28931/core-data/<密钥>/<文件名>，这里只提供按签名清单校验过的文件。密钥由本机的控制密钥派生，
// 写在只有本用户（或受保护目录）能读的配置里；别的程序就算抢先占了端口，也不知道路径，冒充不了数据源。
// 内核的定时自动更新同时关掉，数据什么时候换只由客户端决定。

const geoDataPathPrefix = "/core-data/"

// loopbackDirectRule：内核按 geox-url 下载分流数据时也走自己的分流规则；订阅末尾常是 MATCH,代理组，
// 不先放行本机，内核会把发给 127.0.0.1 的请求交给远端节点，节点上自然没有这个服务，热更新必然失败。
// 托管配置和第三方订阅都要带上这一条。
const loopbackDirectRule = "IP-CIDR,127.0.0.1/32,DIRECT,no-resolve"

// geoDataToken 由控制密钥派生，同一台机器固定不变，配置重写多少次都一样，不会引起无谓的重载。
func geoDataToken(secret string) string {
	h := sha256.Sum256([]byte("cloudrealm-geodata:" + secret))
	return hex.EncodeToString(h[:16])
}

// geoxURLSection 返回写进内核配置的 geo 相关设置。没有控制密钥时不写，内核保持默认行为。
// geoip 和 asn 也指向本机：本机不提供这两种文件，内核要用时会明确失败，而不是悄悄去上游下载未签名的数据。
func geoxURLSection(secret string) string {
	if strings.TrimSpace(secret) == "" {
		return ""
	}
	base := "http://" + localStatusListenAddr + geoDataPathPrefix + geoDataToken(secret) + "/"
	return "geo-auto-update: false\ngeox-url:\n" +
		"  geosite: \"" + base + "GeoSite.dat\"\n" +
		"  mmdb: \"" + base + "Country.mmdb\"\n" +
		"  geoip: \"" + base + "GeoIP.dat\"\n" +
		"  asn: \"" + base + "GeoLite2-ASN.mmdb\"\n"
}

// isManagedGeoKey 是订阅里要去掉的顶层 geo 设置，由客户端统一写。
func isManagedGeoKey(lowerTrimmed string) bool {
	return strings.HasPrefix(lowerTrimmed, "geo-auto-update:") || strings.HasPrefix(lowerTrimmed, "geo-update-interval:")
}

// dataAssets 是分流数据文件（不含内核本身）。
func (m *CoreManager) dataAssets() []coreAsset { return m.coreAssets()[1:] }

// serveGeoData 给内核提供校验过的分流数据：有准备好的新数据就给新的（签名清单校验过），否则给正在用的。
func (m *CoreManager) serveGeoData(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	tok, name, ok := strings.Cut(strings.TrimPrefix(r.URL.Path, geoDataPathPrefix), "/")
	want := geoDataToken(m.secret)
	if !ok || m.secret == "" || subtle.ConstantTimeCompare([]byte(tok), []byte(want)) != 1 {
		http.NotFound(w, r)
		return
	}
	for _, a := range m.dataAssets() {
		if filepath.Base(a.path) != name {
			continue
		}
		path := a.path
		if _, ready := a.prepared(); ready {
			path = a.newPath()
		}
		f, err := os.Open(path)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		defer f.Close()
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = io.Copy(w, f)
		return
	}
	http.NotFound(w, r)
}

// coreDataStatus 是设置页「分流数据」一行要显示的内容。
type coreDataStatus struct {
	Version      string `json:"version,omitempty"`      // 签名清单里 GeoSite 文件哈希的前 8 位
	GeoIPVersion string `json:"geoIPVersion,omitempty"` // Country.mmdb 单独发布，不能用 GeoSite 代替
	UpdatedAt    int64  `json:"updatedAt,omitempty"`    // 本机换上这份数据的时间
	Ready        bool   `json:"ready,omitempty"`        // 有新数据已下载并校验好
	Busy         bool   `json:"busy,omitempty"`
	Error        string `json:"error,omitempty"`
}

// dataStatus 读本机记录。旧版本装的没有记录时间，用文件修改时间代替。
func (m *CoreManager) dataStatus() coreDataStatus {
	var st coreDataStatus
	for i, a := range m.dataAssets() {
		if _, ok := a.prepared(); ok {
			st.Ready = true
		}
		at := int64(0)
		if r, ok := readCoreRecord(a.installRecord()); ok {
			if i == 0 {
				st.Version = r.Gz[:min(8, len(r.Gz))]
			} else {
				st.GeoIPVersion = r.Gz[:min(8, len(r.Gz))]
			}
			at = r.At
		}
		if at == 0 {
			if fi, err := os.Stat(a.path); err == nil {
				at = fi.ModTime().Unix()
			}
		}
		st.UpdatedAt = max(st.UpdatedAt, at)
	}
	return st
}

func (m *CoreManager) setDataUpdate(busy bool, errText string) {
	m.mu.Lock()
	m.coreUpd.Data.Busy, m.coreUpd.Data.Error = busy, errText
	m.mu.Unlock()
}

// ApplyDataUpdate 立即换上最新的分流数据，内核不重启。返回给用户看的结果；没有新数据时为空。
func (m *CoreManager) ApplyDataUpdate(ctx context.Context) (result string, err error) {
	if !m.updMu.TryLock() {
		return "", errCoreUpdateBusy
	}
	defer m.updMu.Unlock()
	m.setDataUpdate(true, "")
	defer func() {
		errText := ""
		if err != nil {
			errText = err.Error()
		}
		m.refreshCoreVersion()
		m.setDataUpdate(false, errText)
	}()

	ready := m.preparedData()
	if len(ready) == 0 {
		// 还没下载过：按签名清单准备（内核新版也会一并准备，但这里不换内核）。
		if err := m.prepareCoreUpdateLocked(ctx, true); err != nil {
			return "", err
		}
		if ready = m.preparedData(); len(ready) == 0 {
			return "", nil
		}
	}

	m.mu.Lock()
	running := m.running
	oldID := m.coreUpdID
	m.mu.Unlock()
	if running {
		if err := m.hotLoadGeoData(ctx); err != nil {
			return "", err
		}
	}

	// 客户端自己这份：内核和客户端用同一个目录时，内核已经写过同样的内容，只需记账；否则在这里换。
	// 内核正占用着文件导致换不了时，留到下次启动内核再换，不算失败。
	deferred := false
	for _, s := range ready {
		if fileSHA256(s.path) == s.rec.Raw {
			commitCoreSwaps([]coreSwap{s})
			s.dropPrepared()
			continue
		}
		if err := s.swapIn(); err != nil {
			log.Printf("core: %s 暂时换不了，下次启动内核时再换: %v", filepath.Base(s.path), err)
			deferred = true
			continue
		}
		commitCoreSwaps([]coreSwap{s})
	}
	m.keepScheduledEngine(oldID)
	log.Printf("core: 分流数据已更新（running=%v deferred=%v）", running, deferred)
	switch {
	case running && deferred:
		return "已生效，部分文件在下次启动内核时同步", nil
	case running:
		return "已生效，未重启内核", nil
	default:
		return "已换上，下次启动内核时使用", nil
	}
}

// preparedData 列出已下载并校验好、等着换上的数据文件。
func (m *CoreManager) preparedData() []coreSwap {
	var out []coreSwap
	for _, a := range m.dataAssets() {
		if rec, ok := a.prepared(); ok {
			out = append(out, coreSwap{a, rec})
		}
	}
	return out
}

// hotLoadGeoData 让运行中的内核从本机取新数据。配置里还没有指向本机的 geox-url（旧版本写的配置）时先补上。
func (m *CoreManager) hotLoadGeoData(ctx context.Context) error {
	base, secret := m.controllerBaseURL(), m.secret
	raw, err := os.ReadFile(m.configYAMLPath())
	if err != nil {
		return fmt.Errorf("读取内核配置失败: %w", err)
	}
	if !strings.Contains(string(raw), geoDataPathPrefix+geoDataToken(secret)) {
		m.mu.Lock()
		tun := m.tunOn
		m.mu.Unlock()
		m.yamlMu.Lock()
		err := m.rewriteTUNInYAMLLocked(tun)
		var updated []byte
		if err == nil {
			updated, err = os.ReadFile(m.configYAMLPath())
		}
		if err == nil {
			_, code, perr := clashRequest(ctx, base, secret, http.MethodPut, "/configs?force=true", map[string]string{"payload": string(updated)}, 15*time.Second)
			if perr == nil && code >= 300 {
				perr = fmt.Errorf("HTTP %d", code)
			}
			err = perr
		}
		m.yamlMu.Unlock()
		if err != nil {
			return fmt.Errorf("更新内核配置失败: %w", err)
		}
	}
	body, code, err := clashRequest(ctx, base, secret, http.MethodPost, "/configs/geo", nil, 2*time.Minute)
	if err == nil && code >= 300 {
		err = fmt.Errorf("HTTP %d %s", code, strings.TrimSpace(string(body)))
	}
	if err != nil {
		return fmt.Errorf("内核没有接受新的分流数据: %w", err)
	}
	return nil
}

// keepScheduledEngine：用户已经安排「下次启动时更新」的，安排记的是准备好的那一组文件；数据换掉后这一组变了，
// 安排要跟着改成剩下的内核，不能因为单独更新了数据就把用户的安排弄丢。
func (m *CoreManager) keepScheduledEngine(oldID string) {
	id, _ := m.preparedCoreUpdate()
	m.mu.Lock()
	changed := oldID != "" && m.cfg.CoreUpdateScheduled == oldID
	if changed {
		m.cfg.CoreUpdateScheduled = id
	}
	m.mu.Unlock()
	if changed {
		_ = saveConfig(m.cfgPath, m.cfg)
	}
}
