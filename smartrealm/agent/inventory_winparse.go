package main

// Windows 清单解析单独放在不带构建标签的文件里:解析逻辑与平台无关,
// 这样在 macOS/Linux 上也能对 PowerShell 的样例输出跑单测。

import (
	"encoding/json"
	"errors"
	"strconv"
	"strings"
)

// winInventory 对应上面脚本的输出;数值字段用 json.Number,CIM 有时给字符串有时给数字。
type winInventory struct {
	Serial, Manufacturer, Model, SKU, CPU, GPU, OS, Version, Build, TZ, Lang string
	Cores, Threads, Battery, BatteryStatus, Cycles                           json.Number
	Memory, Boot, DiskSize, DiskFree, Full, Design                           json.Number
	Displays                                                                 json.RawMessage
}

// parseWinInventory 解析 PowerShell 输出;单独拆出来便于在非 Windows 平台写单测。
func parseWinInventory(raw string, i *Inventory) {
	var w winInventory
	// 个别字段类型与预期不符(CIM 时而输出数字时而输出字符串)时,标准库会跳过该字段继续解析,
	// 只有语法错误才放弃,避免一个字段拖垮整份清单。
	if err := json.Unmarshal([]byte(strings.TrimSpace(raw)), &w); err != nil {
		var typeErr *json.UnmarshalTypeError
		if !errors.As(err, &typeErr) {
			return
		}
	}
	num := func(n json.Number) int64 { v, _ := strconv.ParseInt(n.String(), 10, 64); return v }
	i.Serial = strings.TrimSpace(w.Serial)
	i.Manufacturer, i.ProductName, i.PartNumber = strings.TrimSpace(w.Manufacturer), strings.TrimSpace(w.Model), strings.TrimSpace(w.SKU)
	i.Chip, i.GPU = strings.TrimSpace(w.CPU), strings.TrimSpace(w.GPU)
	if t := num(w.Threads); t > 0 {
		i.CPUCores = int(t)
	}
	if c := num(w.Cores); c > 0 {
		i.CPUDetail = strconv.FormatInt(c, 10) + " 物理核"
	}
	i.MemoryGB = bytesToGB(uint64(num(w.Memory)))
	i.OSName = strings.TrimSpace(strings.TrimPrefix(w.OS, "Microsoft "))
	if w.Build != "" {
		i.OSName += " (" + w.Build + ")"
	}
	i.BootTime = num(w.Boot)
	i.DiskTotalGB, i.DiskFreeGB = bytesToGB(uint64(num(w.DiskSize))), bytesToGB(uint64(num(w.DiskFree)))
	if w.Battery != "" {
		pct := int(num(w.Battery))
		// Win32_Battery.BatteryStatus:2 = 接通电源,6~9 = 充电中;1 = 放电
		st := num(w.BatteryStatus)
		charging := st == 2 || (st >= 6 && st <= 9)
		i.BatteryPercent, i.Charging = &pct, &charging
	}
	i.BatteryCycles = int(num(w.Cycles))
	if d := num(w.Design); d > 0 && num(w.Full) > 0 {
		i.BatteryHealth = int(float64(num(w.Full))/float64(d)*100 + 0.5)
	}
	// 单个元素时 ConvertTo-Json 输出字符串而不是数组,两种都接
	var list []string
	if json.Unmarshal(w.Displays, &list) != nil {
		var one string
		if json.Unmarshal(w.Displays, &one) == nil && one != "" {
			list = []string{one}
		}
	}
	i.Displays = list
	i.Timezone, i.Language = w.TZ, w.Lang
}
