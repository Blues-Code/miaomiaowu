package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// 本地模式不登记、不上报。清空账号服务地址，自己的订阅、中转和 Headscale 各用自己的地址。
// 公开发布文件与账号分开，只有主动检查、下载或开启后台检查时才使用，见 updateOrigins。
//
// 登记到自建服务器的设备（SelfHosted）用同一个办法：官方地址清空后，登记、上报、更新、组网和远控都只剩
// 用户自己的 cfg.Server 可用，不会先发到我们这里，也不会在自建服务器出错时转过来。

// officialOrigins 是编译期写入的地址，单独保留给用户主动登录或打开 Web 控制台。
type officialOrigins struct{ cnEntry, site string }

func builtInOrigins() officialOrigins {
	return officialOrigins{cnEntry: cnEntryOrigin, site: siteOrigin}
}

// owns 判断地址是不是官方服务器。只比较主机名：协议、端口或末尾斜杠写法不同也算同一台。
func (o officialOrigins) owns(server string) bool {
	host := extractHostFromOrigin(server)
	for _, origin := range []string{o.cnEntry, o.site} {
		if h := extractHostFromOrigin(origin); h != "" && strings.EqualFold(h, host) {
			return true
		}
	}
	return false
}

// normalizeOwnServer 整理用户填写的自建服务器地址，可以省略 https://。登记码、账号密码和以后的上报都发往这里，
// 所以只接受 https；本机地址除外。
func normalizeOwnServer(in string) (string, error) {
	s := strings.TrimSpace(in)
	if !strings.Contains(s, "://") {
		s = "https://" + s
	}
	u, err := url.Parse(s)
	if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || strings.Trim(u.Path, "/") != "" {
		return "", errors.New("服务器地址只填域名，例如 sub.example.com")
	}
	s = u.Scheme + "://" + u.Host
	if !secureLoginServer(s) {
		return "", errors.New("自建服务器必须使用 https")
	}
	return s, nil
}

// detachOfficial 在启动后台任务前移除账号服务地址。发布源不写回 Server，也不参与订阅、首次装机或登录。
func (c *AgentConfig) detachOfficial() officialOrigins {
	if !c.LocalOnly && !c.SelfHosted {
		return builtInOrigins()
	}
	o := enterLocalMode()
	if c.LocalOnly && !c.SelfHosted {
		c.localUpdateOrigins = releaseOrigins(o.cnEntry, o.site)
	}
	return o
}

// updateOrigins 只用于签名发布文件。自建账号始终只使用登记站点；独立发布站不需要提供账号服务。
func (c *AgentConfig) updateOrigins() []string {
	if c.SelfHosted {
		return releaseOrigins(c.Server)
	}
	if updateOrigin != "" {
		origin, err := normalizeOwnServer(updateOrigin)
		if err != nil {
			return nil
		}
		return []string{origin}
	}
	if c.LocalOnly {
		return c.localUpdateOrigins
	}
	return releaseOrigins(cnEntryOrigin, c.Server)
}

// 只接受一个站点的安装入口。保留已登记设备原先使用主站的行为。
func (c *AgentConfig) installerOrigin() (string, error) {
	if !c.LocalOnly && (c.SelfHosted || updateOrigin == "") && c.Server != "" {
		return strings.TrimRight(c.Server, "/"), nil
	}
	origins := c.updateOrigins()
	if len(origins) == 0 {
		return "", errNoUpdateSource
	}
	return origins[0], nil
}

var errLocalOnly = errors.New("本地使用模式不连接灵域服务器")

// errLocalNoSubscription：本地模式没有官方订阅可拉，要用户自己导入。
var errLocalNoSubscription = errors.New("还没有订阅，请先到「线路」页导入你自己的订阅")

// enterLocalMode 清空服务器地址并返回原值。固定出口 IP 是我们订阅的出口，对别的订阅没有意义，
// 留着会把用户自己的出口判成“偏离”而断网，所以一起清空。
func enterLocalMode() officialOrigins {
	o := builtInOrigins()
	cnEntryOrigin, siteOrigin, expectedExit = "", "", ""
	return o
}

// newLocalConfig 生成本地模式的设置。设备 ID 和密钥是随机的，只用于本机和用户自建的服务，不代表任何账号。
func newLocalConfig() (*AgentConfig, error) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	id := sha256.Sum256(pub)
	return &AgentConfig{
		LocalOnly:  true,
		DeviceID:   hex.EncodeToString(id[:]),
		Label:      detectComputerName(),
		PrivateKey: base64.StdEncoding.EncodeToString(priv),
		ProxyGroup: localExitGroup,
	}, nil
}

// createLocalConfig 首次选择“本地使用”时写设置。已有可用设置时不动它，免得覆盖登记信息和订阅。
func createLocalConfig(cfgPath string) error {
	if _, err := loadConfig(cfgPath); err == nil {
		return errors.New("本机已经设置过，不需要重新选择")
	}
	cfg, err := newLocalConfig()
	if err != nil {
		return err
	}
	if err := saveConfig(cfgPath, cfg); err != nil {
		return fmt.Errorf("保存本地配置失败: %w", err)
	}
	log.Printf("local-mode: 已启用本地使用，不登记、不上报")
	return nil
}

// keepLocalSettings 从本地模式登录后，保留用户原来的订阅、规则和自建服务器设置，只换上登记得到的身份。
func keepLocalSettings(cfgPath string, enrolled *AgentConfig) *AgentConfig {
	old, err := loadConfig(cfgPath)
	if err != nil || !old.LocalOnly {
		return enrolled
	}
	merged := *old
	merged.LocalOnly, merged.SelfHosted = false, enrolled.SelfHosted
	merged.ReportInterval = enrolled.ReportInterval
	merged.Server, merged.DeviceID, merged.FID = enrolled.Server, enrolled.DeviceID, enrolled.FID
	merged.Label, merged.PrivateKey = enrolled.Label, enrolled.PrivateKey
	merged.ClashAPI, merged.ProxyGroup = enrolled.ClashAPI, enrolled.ProxyGroup
	merged.ManagedEnabled = enrolled.ManagedEnabled
	merged.ActiveProfileID = "" // 登录就是为了用账号里的线路；自己导入的订阅还在列表里
	return &merged
}

// restartSelf 启动一个新进程接手，等当前进程退出后再初始化。
func restartSelf(cfgPath string, args ...string) {
	exe, err := os.Executable()
	if err != nil || exe == "" {
		return
	}
	c := exec.Command(exe, append([]string{"run", "--config", cfgPath, "--wait-pid", strconv.Itoa(os.Getpid())}, args...)...)
	hideSubprocessWindow(c)
	if runtime.GOOS != "windows" {
		detachSubprocess(c, false) // 由系统自启动拉起时，旧进程退出会连带清掉同一会话里的子进程
	}
	if err := c.Start(); err != nil {
		log.Printf("restart: %v", err)
	}
}

// bundledCoreDirs 是安装包自带内核的位置：程序同目录，或 macOS 应用包的 Resources。
// 里面的文件与服务器上的 /agent/core/ 相同，同样要通过发布签名校验，放错或被改过的不会安装。
func bundledCoreDirs() []string {
	exe, err := os.Executable()
	if err != nil {
		return nil
	}
	if p, err := filepath.EvalSymlinks(exe); err == nil {
		exe = p
	}
	dir := filepath.Dir(exe)
	var out []string
	for _, d := range []string{filepath.Join(dir, "core-bundle"), filepath.Join(filepath.Dir(dir), "Resources", "core-bundle")} {
		if st, err := os.Stat(filepath.Join(d, coreReleaseName)); err == nil && !st.IsDir() {
			out = append(out, bundledCorePrefix+d+string(filepath.Separator))
		}
	}
	return out
}

// bundledCorePrefix 标记下载来源是本机目录。
const bundledCorePrefix = "bundle:"

// readBundledCoreFile 读安装包自带的文件；不是本机来源时 ok 为 false。
func readBundledCoreFile(url string, maxBytes int64) (raw []byte, ok bool, err error) {
	path, ok := strings.CutPrefix(url, bundledCorePrefix)
	if !ok {
		return nil, false, nil
	}
	st, err := os.Stat(path)
	if err != nil {
		return nil, true, err
	}
	if st.Size() == 0 || st.Size() > maxBytes {
		return nil, true, errors.New("文件大小异常")
	}
	raw, err = os.ReadFile(path)
	return raw, true, err
}

// localModeRestartDelay 给界面留出收到成功响应的时间。
const localModeRestartDelay = 300 * time.Millisecond
