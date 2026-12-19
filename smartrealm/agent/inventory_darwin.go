//go:build darwin

package main

import (
	"encoding/base64"
	"encoding/json"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// macOS 采集:静态信息一次 system_profiler -json 拿全(硬件 + 显示器),
// 完整产品名(带尺寸和年份)只有 ioreg 的 product-name 有;动态信息用 pmset/ioreg/statfs。

func collectPlatformStatic(i *Inventory) {
	parseSystemProfiler(runCmd("system_profiler", "-json", "SPHardwareDataType", "SPDisplaysDataType"), i)
	if name := parseProductName(runCmd("ioreg", "-arc", "IOPlatformDevice", "-k", "product-name")); name != "" {
		i.ProductName = name
	}
	i.Manufacturer = "Apple"
	if v := strings.TrimSpace(runCmd("sw_vers", "-productVersion")); v != "" {
		i.OSName = "macOS " + v
		if b := strings.TrimSpace(runCmd("sw_vers", "-buildVersion")); b != "" {
			i.OSName += " (" + b + ")"
		}
	}
	i.BootTime = parseBootTime(runCmd("sysctl", "-n", "kern.boottime"))
}

func collectPlatformDynamic(i *Inventory) {
	i.BatteryPercent, i.Charging = parsePmsetBattery(runCmd("pmset", "-g", "batt"))
	if i.BatteryPercent != nil {
		i.BatteryCycles, i.BatteryHealth = parseSmartBattery(runCmd("ioreg", "-rn", "AppleSmartBattery"))
	}
	// APFS 下系统卷只读,用户数据在 Data 卷;两者同属一个容器,剩余空间一致,取 Data 卷更贴近“还能存多少”。
	for _, p := range []string{"/System/Volumes/Data", "/"} {
		var st syscall.Statfs_t
		if syscall.Statfs(p, &st) == nil && st.Blocks > 0 {
			i.DiskTotalGB = bytesToGB(st.Blocks * uint64(st.Bsize))
			i.DiskFreeGB = bytesToGB(st.Bavail * uint64(st.Bsize))
			break
		}
	}
}

const platformStaticRefresh = 6 * time.Hour

func platformTimezone() string { return "" } // /etc/localtime 软链已能给出 IANA 名

func platformLanguage() string {
	// AppleLanguages 是用户在“系统设置 → 语言”里排第一的语言,比 LANG 更准
	out := runCmd("defaults", "read", "-g", "AppleLanguages")
	if m := regexp.MustCompile(`"?([A-Za-z]{2,3}(?:-[A-Za-z0-9]+)*)"?`).FindStringSubmatch(strings.TrimPrefix(strings.TrimSpace(out), "(")); m != nil {
		return m[1]
	}
	return ""
}

// parseSystemProfiler 解析 system_profiler -json 输出里的硬件与显示器部分。
func parseSystemProfiler(raw string, i *Inventory) {
	var doc struct {
		Hardware []struct {
			Chip   string `json:"chip_type"`
			CPU    string `json:"cpu_type"` // Intel 机型用这个字段
			Model  string `json:"machine_model"`
			Name   string `json:"machine_name"`
			Number string `json:"model_number"`
			Procs  string `json:"number_processors"`
			Memory string `json:"physical_memory"`
			Serial string `json:"serial_number"`
		} `json:"SPHardwareDataType"`
		Displays []struct {
			Model   string `json:"sppci_model"`
			Cores   string `json:"sppci_cores"`
			Screens []struct {
				Name       string `json:"_name"`
				Pixels     string `json:"_spdisplays_pixels"`
				Resolution string `json:"_spdisplays_resolution"`
				Connection string `json:"spdisplays_connection_type"`
			} `json:"spdisplays_ndrvs"`
		} `json:"SPDisplaysDataType"`
	}
	if json.Unmarshal([]byte(raw), &doc) != nil {
		return
	}
	if len(doc.Hardware) > 0 {
		h := doc.Hardware[0]
		i.Serial, i.ModelID, i.ProductName, i.PartNumber = h.Serial, h.Model, h.Name, h.Number
		i.Chip = firstNonEmptyStr(h.Chip, h.CPU)
		i.CPUDetail = appleCoreDetail(h.Procs)
		i.MemoryGB = parseMemoryGB(h.Memory)
	}
	for _, g := range doc.Displays {
		if g.Model != "" && i.GPU == "" {
			i.GPU = g.Model
			if g.Cores != "" {
				i.GPU += " · " + g.Cores + " 核"
			}
		}
		for _, s := range g.Screens {
			i.Displays = append(i.Displays, describeDisplay(s.Name, s.Pixels, s.Resolution, s.Connection))
		}
	}
}

// appleCoreDetail 把 "proc 8:4:4:0"(总数:性能核:能效核:?)翻译成中文;Intel 机型是纯数字,原样忽略。
func appleCoreDetail(procs string) string {
	parts := strings.Split(strings.TrimPrefix(procs, "proc "), ":")
	if len(parts) < 3 {
		return ""
	}
	p, e := parts[1], parts[2]
	if p == "" || e == "" || p == "0" {
		return ""
	}
	return p + " 性能核 + " + e + " 能效核"
}

// parseMemoryGB 解析 "16 GB" / "512 MB"。
func parseMemoryGB(s string) float64 {
	f := strings.Fields(s)
	if len(f) != 2 {
		return 0
	}
	n, err := strconv.ParseFloat(f[0], 64)
	if err != nil {
		return 0
	}
	if strings.EqualFold(f[1], "MB") {
		n /= 1024
	}
	return n
}

// describeDisplay 生成一行显示器描述,如 "内建 Color LCD 3024x1964 · 1512x982 @ 120Hz"。
func describeDisplay(name, pixels, resolution, connection string) string {
	kind := ""
	if strings.Contains(connection, "internal") {
		kind = "内建 "
	}
	pixels = strings.ReplaceAll(pixels, " ", "")
	resolution = strings.Replace(resolution, ".00Hz", "Hz", 1)
	parts := []string{strings.TrimSpace(kind + name)}
	if pixels != "" {
		parts = append(parts, pixels)
	}
	if resolution != "" {
		parts = append(parts, "显示为 "+resolution)
	}
	return strings.Join(parts, " · ")
}

var productNameRe = regexp.MustCompile(`<key>product-name</key>\s*<data>\s*([A-Za-z0-9+/=\s]+?)\s*</data>`)

// parseProductName 从 ioreg -a 的 plist 里取 product-name(base64,末尾带 NUL)。
// 只有 Apple 芯片机型有这个字段,Intel 机型返回空串,由 system_profiler 的 machine_name 兜底。
func parseProductName(plist string) string {
	m := productNameRe.FindStringSubmatch(plist)
	if m == nil {
		return ""
	}
	b, err := base64.StdEncoding.DecodeString(strings.Join(strings.Fields(m[1]), ""))
	if err != nil {
		return ""
	}
	return strings.TrimRight(string(b), "\x00 ")
}

var bootRe = regexp.MustCompile(`sec = (\d+)`)

func parseBootTime(s string) int64 {
	if m := bootRe.FindStringSubmatch(s); m != nil {
		n, _ := strconv.ParseInt(m[1], 10, 64)
		return n
	}
	return 0
}

var pmsetRe = regexp.MustCompile(`(\d+)%;\s*([a-zA-Z ]+);`)

// parsePmsetBattery 解析 "pmset -g batt":台式机没有 InternalBattery 行,返回 nil。
// 状态 charging / charged / finishing charge / AC attached 都视为接着电源。
func parsePmsetBattery(s string) (*int, *bool) {
	m := pmsetRe.FindStringSubmatch(s)
	if m == nil || !strings.Contains(s, "InternalBattery") {
		return nil, nil
	}
	pct, _ := strconv.Atoi(m[1])
	state := strings.TrimSpace(m[2])
	charging := state != "discharging"
	return &pct, &charging
}

var batteryKeyRe = regexp.MustCompile(`"(CycleCount|AppleRawMaxCapacity|DesignCapacity)" = (\d+)`)

// parseSmartBattery 取循环次数与健康度(原始满充容量 / 设计容量)。
// 不用 MaxCapacity:新系统里它被归一成 100,不反映真实衰减。
func parseSmartBattery(s string) (cycles, health int) {
	vals := map[string]int{}
	for _, m := range batteryKeyRe.FindAllStringSubmatch(s, -1) {
		if _, seen := vals[m[1]]; !seen {
			vals[m[1]], _ = strconv.Atoi(m[2])
		}
	}
	if d := vals["DesignCapacity"]; d > 0 && vals["AppleRawMaxCapacity"] > 0 {
		health = int(float64(vals["AppleRawMaxCapacity"])/float64(d)*100 + 0.5)
	}
	return vals["CycleCount"], health
}
