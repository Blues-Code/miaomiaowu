//go:build linux

package main

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// Linux 采集:全部读 /sys、/proc、/etc 文件,不依赖外部命令。
// product_serial 在多数发行版只有 root 可读;Agent 以普通用户运行时序列号为空属正常。

func readTrim(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

// dmiPlaceholders 是厂商没填时 DMI 里常见的占位值,当作“没有”处理。
var dmiPlaceholders = map[string]bool{
	"": true, "To be filled by O.E.M.": true, "Default string": true, "System Product Name": true,
	"Not Specified": true, "None": true, "0": true, "System Serial Number": true,
}

func dmi(name string) string {
	v := readTrim("/sys/class/dmi/id/" + name)
	if dmiPlaceholders[v] {
		return ""
	}
	return v
}

func collectPlatformStatic(i *Inventory) {
	i.Manufacturer = dmi("sys_vendor")
	i.ProductName = dmi("product_name")
	i.ModelID = dmi("product_version")
	i.Serial = dmi("product_serial")
	i.Chip = cpuModelName(readTrim("/proc/cpuinfo"))
	if kb := meminfoKB(readTrim("/proc/meminfo"), "MemTotal"); kb > 0 {
		i.MemoryGB = bytesToGB(kb * 1024)
	}
	i.OSName = osReleasePretty(readTrim("/etc/os-release"))
	if uname := kernelRelease(); uname != "" && i.OSName != "" {
		i.OSName += " · 内核 " + uname
	}
	i.BootTime = bootTimeFromStat(readTrim("/proc/stat"))
}

func collectPlatformDynamic(i *Inventory) {
	var st syscall.Statfs_t
	if syscall.Statfs("/", &st) == nil && st.Blocks > 0 {
		i.DiskTotalGB = bytesToGB(st.Blocks * uint64(st.Bsize))
		i.DiskFreeGB = bytesToGB(st.Bavail * uint64(st.Bsize))
	}
	// 笔记本电池:取第一块 BAT*
	bats, _ := filepath.Glob("/sys/class/power_supply/BAT*")
	if len(bats) == 0 {
		return
	}
	b := bats[0]
	if pct, err := strconv.Atoi(readTrim(b + "/capacity")); err == nil {
		i.BatteryPercent = &pct
		charging := readTrim(b+"/status") != "Discharging"
		i.Charging = &charging
	}
	i.BatteryCycles, _ = strconv.Atoi(readTrim(b + "/cycle_count"))
	// 健康度:有的驱动给 energy_*(μWh),有的给 charge_*(μAh),两套都试
	for _, pair := range [][2]string{{"energy_full", "energy_full_design"}, {"charge_full", "charge_full_design"}} {
		full, _ := strconv.ParseFloat(readTrim(b+"/"+pair[0]), 64)
		design, _ := strconv.ParseFloat(readTrim(b+"/"+pair[1]), 64)
		if full > 0 && design > 0 {
			i.BatteryHealth = int(full/design*100 + 0.5)
			break
		}
	}
}

const platformStaticRefresh = 6 * time.Hour

func platformTimezone() string { return readTrim("/etc/timezone") }
func platformLanguage() string { return "" }

func cpuModelName(cpuinfo string) string {
	for _, line := range strings.Split(cpuinfo, "\n") {
		k, v, ok := strings.Cut(line, ":")
		if ok && (strings.TrimSpace(k) == "model name" || strings.TrimSpace(k) == "Model") {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func meminfoKB(meminfo, key string) uint64 {
	for _, line := range strings.Split(meminfo, "\n") {
		if strings.HasPrefix(line, key+":") {
			f := strings.Fields(line)
			if len(f) >= 2 {
				n, _ := strconv.ParseUint(f[1], 10, 64)
				return n
			}
		}
	}
	return 0
}

func osReleasePretty(s string) string {
	for _, line := range strings.Split(s, "\n") {
		if v, ok := strings.CutPrefix(line, "PRETTY_NAME="); ok {
			return strings.Trim(v, `"`)
		}
	}
	return ""
}

func kernelRelease() string { return readTrim("/proc/sys/kernel/osrelease") }

func bootTimeFromStat(stat string) int64 {
	for _, line := range strings.Split(stat, "\n") {
		if v, ok := strings.CutPrefix(line, "btime "); ok {
			n, _ := strconv.ParseInt(strings.TrimSpace(v), 10, 64)
			return n
		}
	}
	return 0
}
