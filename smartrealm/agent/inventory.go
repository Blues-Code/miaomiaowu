package main

// 电脑硬件清单(inventory):随 access 心跳上报,供面板展示“这台电脑是什么”。
//
// 与浏览器不同,Agent 是本机原生进程,能读到序列号、完整产品名、电池循环次数等信息。
// 采集分两档,避免每次心跳都跑重命令:
//   - 静态信息(序列号、型号、芯片、内存、系统版本、显示器):各平台调用较重的系统命令
//     (macOS system_profiler、Windows PowerShell/CIM),按 staticRefresh 周期刷新;
//   - 动态信息(电量、充电、磁盘剩余、局域网 IP):读取代价低,每次心跳刷新。
//
// 所有系统命令都带超时;任何一项失败只留空该字段,绝不影响心跳本身。
// 平台相关实现见 inventory_darwin.go / inventory_linux.go / inventory_windows.go。

import (
	"context"
	"net"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"time"
)

// Inventory 字段名与服务端白名单(smartrealm-overview.py 的 HW_FIELDS)、
// 前端 ComputerInventory 类型保持一致;新增字段三处都要加。
type Inventory struct {
	Serial       string  `json:"serial,omitempty"`       // 整机序列号
	Manufacturer string  `json:"manufacturer,omitempty"` // 厂商
	ModelID      string  `json:"modelId,omitempty"`      // 型号标识,如 Mac15,3
	ProductName  string  `json:"productName,omitempty"`  // 完整产品名,如 MacBook Pro (14-inch, Nov 2023)
	PartNumber   string  `json:"partNumber,omitempty"`   // 销售型号/零件号,如 Z1C80004ECH/A
	Chip         string  `json:"chip,omitempty"`         // 芯片/CPU 型号
	CPUCores     int     `json:"cpuCores,omitempty"`     // 逻辑核数
	CPUDetail    string  `json:"cpuDetail,omitempty"`    // 核心构成,如 4 性能核 + 4 能效核
	GPU          string  `json:"gpu,omitempty"`
	MemoryGB     float64 `json:"memoryGB,omitempty"`
	DiskTotalGB  float64 `json:"diskTotalGB,omitempty"`
	DiskFreeGB   float64 `json:"diskFreeGB,omitempty"`
	OSName       string  `json:"osName,omitempty"` // 系统名称 + 版本 + 构建号
	Arch         string  `json:"arch,omitempty"`
	BootTime     int64   `json:"bootTime,omitempty"` // 开机时间(unix 秒)
	// 电池(台式机没有;指针区分“没有”与“0”)
	BatteryPercent *int     `json:"batteryPercent,omitempty"`
	Charging       *bool    `json:"charging,omitempty"`
	BatteryCycles  int      `json:"batteryCycles,omitempty"`
	BatteryHealth  int      `json:"batteryHealth,omitempty"` // 当前满充容量 / 设计容量,百分比
	Displays       []string `json:"displays,omitempty"`      // 每块屏一行,如 内建 3024x1964 · 120Hz
	LanIP          string   `json:"lanIp,omitempty"`
	MAC            string   `json:"mac,omitempty"`
	Timezone       string   `json:"timezone,omitempty"`
	Language       string   `json:"language,omitempty"`
	CollectedAt    int64    `json:"collectedAt,omitempty"`
}

// 静态信息刷新周期由各平台的 platformStaticRefresh 给出:硬件和系统版本极少变化,
// macOS/Linux 6 小时足够捕捉系统升级;Windows 的电量也在这次采集里,周期短一些。

// cmdTimeout 单条系统命令的超时;system_profiler 冷启动偶尔要 2~3 秒,留足余量。
const cmdTimeout = 10 * time.Second

var inv struct {
	sync.Mutex
	static     Inventory
	staticAt   time.Time
	refreshing bool
}

// currentInventory 返回最新清单:静态部分按周期在后台刷新(首次同步采集),动态部分每次现采。
// 心跳协程直接调用,耗时主要在首次静态采集。
func currentInventory() Inventory {
	inv.Lock()
	stale := time.Since(inv.staticAt) > platformStaticRefresh
	first := inv.staticAt.IsZero()
	base := inv.static
	inv.Unlock()

	switch {
	case first:
		base = refreshStatic()
	case stale:
		go refreshStatic() // 过期后台刷新,本次先用旧值,不拖慢心跳
	}

	out := base
	out.Displays = append([]string(nil), base.Displays...)
	collectDynamic(&out)
	out.CollectedAt = time.Now().Unix()
	return out
}

// refreshStatic 采集静态信息并写入缓存;并发调用时只跑一份。
func refreshStatic() Inventory {
	inv.Lock()
	if inv.refreshing {
		cached := inv.static
		inv.Unlock()
		return cached
	}
	inv.refreshing = true
	inv.Unlock()

	s := Inventory{Arch: runtime.GOARCH, CPUCores: runtime.NumCPU()}
	collectPlatformStatic(&s)
	// 平台采集器已给出的(如 Windows 的 Get-TimeZone)优先,拿不到再走通用探测
	s.Timezone = firstNonEmptyStr(s.Timezone, detectTimezone())
	s.Language = firstNonEmptyStr(s.Language, detectLanguage())

	inv.Lock()
	inv.static, inv.staticAt, inv.refreshing = s, time.Now(), false
	inv.Unlock()
	return s
}

// collectDynamic 采集每次心跳都要更新的字段。
func collectDynamic(i *Inventory) {
	i.LanIP, i.MAC = primaryInterface()
	collectPlatformDynamic(i)
}

// runCmd 带超时执行命令,失败返回空串(调用方按“拿不到”处理)。
func runCmd(name string, args ...string) string {
	ctx, cancel := context.WithTimeout(context.Background(), cmdTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, name, args...).Output()
	if err != nil {
		return ""
	}
	return string(out)
}

// primaryInterface 找出主物理网卡的局域网 IP 和 MAC。
//
// 不能只看内核选路:开着代理 TUN 模式时默认路由指向虚拟网卡(utun,地址多为 198.18.0.0/15),
// 拿到的既不是局域网地址也没有 MAC。所以只在“有 MAC、已启用、非回环”的物理网卡里挑:
// 选路结果恰好落在物理网卡上就用它,否则取第一块带 IPv4 的物理网卡(macOS 上通常是 en0)。
func primaryInterface() (ip, mac string) {
	routed := routedIP()
	ifaces, _ := net.Interfaces()
	var fallbackIP, fallbackMAC string
	for _, ifc := range ifaces {
		if ifc.Flags&net.FlagUp == 0 || ifc.Flags&net.FlagLoopback != 0 || len(ifc.HardwareAddr) == 0 {
			continue
		}
		addrs, _ := ifc.Addrs()
		for _, a := range addrs {
			n, ok := a.(*net.IPNet)
			if !ok || n.IP.To4() == nil || n.IP.IsLinkLocalUnicast() || tunRange.Contains(n.IP) {
				continue
			}
			if routed != nil && n.IP.Equal(routed) {
				return n.IP.String(), ifc.HardwareAddr.String()
			}
			if fallbackIP == "" {
				fallbackIP, fallbackMAC = n.IP.String(), ifc.HardwareAddr.String()
			}
		}
	}
	return fallbackIP, fallbackMAC
}

// tunRange 是 Clash/sing-box 等 TUN 模式常用的虚拟地址段(RFC 2544 基准测试段)。
var tunRange = &net.IPNet{IP: net.IPv4(198, 18, 0, 0), Mask: net.CIDRMask(15, 32)}

// routedIP 用 UDP "连接" 公网地址让内核选路(不会真的发包),返回本机出站地址。
func routedIP() net.IP {
	conn, err := net.Dial("udp", "1.1.1.1:53")
	if err != nil {
		return nil
	}
	defer conn.Close()
	if local, ok := conn.LocalAddr().(*net.UDPAddr); ok {
		return local.IP
	}
	return nil
}

// detectTimezone 优先取 IANA 时区名(Asia/Shanghai);拿不到时退回缩写 + 偏移。
func detectTimezone() string {
	if tz := os.Getenv("TZ"); tz != "" {
		return tz
	}
	if target, err := os.Readlink("/etc/localtime"); err == nil {
		if i := strings.Index(target, "zoneinfo/"); i >= 0 {
			return target[i+len("zoneinfo/"):]
		}
	}
	if name := platformTimezone(); name != "" {
		return name
	}
	name, offset := time.Now().Zone()
	return name + " " + (time.Duration(offset) * time.Second).String()
}

// detectLanguage 取系统首选语言;各平台来源不同,统一交给 platformLanguage,环境变量兜底。
func detectLanguage() string {
	if l := platformLanguage(); l != "" {
		return l
	}
	for _, k := range []string{"LC_ALL", "LANG"} {
		if v := os.Getenv(k); v != "" && v != "C" && v != "POSIX" {
			return strings.SplitN(v, ".", 2)[0]
		}
	}
	return ""
}

// bytesToGB 统一换算成 GB 并保留一位小数,便于展示且避免浮点长尾。
func bytesToGB(b uint64) float64 {
	return float64(int(float64(b)/1e9*10+0.5)) / 10
}

func firstNonEmptyStr(v ...string) string {
	for _, s := range v {
		if s = strings.TrimSpace(s); s != "" {
			return s
		}
	}
	return ""
}
