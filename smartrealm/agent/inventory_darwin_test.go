//go:build darwin

package main

import (
	"os"
	"strings"
	"testing"
)

func TestParseSystemProfiler(t *testing.T) {
	raw := `{"SPHardwareDataType":[{"chip_type":"Apple M3","machine_model":"Mac15,3","machine_name":"MacBook Pro",
	"model_number":"Z1C80004ECH/A","number_processors":"proc 8:4:4:0","physical_memory":"16 GB","serial_number":"SERIAL123"}],
	"SPDisplaysDataType":[{"sppci_model":"Apple M3","sppci_cores":"10","spdisplays_ndrvs":[{"_name":"Color LCD",
	"_spdisplays_pixels":"3024 x 1964","_spdisplays_resolution":"1512 x 982 @ 120.00Hz","spdisplays_connection_type":"spdisplays_internal"}]}]}`
	var i Inventory
	parseSystemProfiler(raw, &i)
	if i.Serial != "SERIAL123" || i.ModelID != "Mac15,3" || i.ProductName != "MacBook Pro" || i.PartNumber != "Z1C80004ECH/A" ||
		i.Chip != "Apple M3" || i.CPUDetail != "4 性能核 + 4 能效核" || i.MemoryGB != 16 || i.GPU != "Apple M3 · 10 核" ||
		len(i.Displays) != 1 || i.Displays[0] != "内建 Color LCD · 3024x1964 · 显示为 1512 x 982 @ 120Hz" {
		t.Fatalf("system_profiler 解析不对: %+v", i)
	}
}

func TestParseMacSmallOutputs(t *testing.T) {
	plist := "<key>product-name</key>\n\t\t<data>\n\t\tTWFjQm9vayBQcm8gKDE0LWluY2gsIE5vdiAyMDIzKQA=\n\t\t</data>"
	if got := parseProductName(plist); got != "MacBook Pro (14-inch, Nov 2023)" {
		t.Fatalf("product-name = %q", got)
	}
	pct, charging := parsePmsetBattery("Now drawing from 'AC Power'\n -InternalBattery-0 (id=7143523)\t98%; charging; 0:23 remaining present: true")
	if pct == nil || *pct != 98 || charging == nil || !*charging {
		t.Fatalf("pmset 解析不对: %v %v", pct, charging)
	}
	if p, _ := parsePmsetBattery("Now drawing from 'AC Power'"); p != nil {
		t.Fatal("台式机不应有电量")
	}
	if _, c := parsePmsetBattery(" -InternalBattery-0 (id=1)\t40%; discharging; 3:10 remaining present: true"); c == nil || *c {
		t.Fatal("discharging 应判为未充电")
	}
	cycles, health := parseSmartBattery(`"CycleCount" = 307` + "\n" + `"DesignCapacity" = 6075` + "\n" + `"AppleRawMaxCapacity" = 4764`)
	if cycles != 307 || health != 78 {
		t.Fatalf("电池循环/健康度不对: %d %d", cycles, health)
	}
	if bt := parseBootTime("{ sec = 1797594304, usec = 144421 } Fri Dec 18 19:45:04 2026"); bt != 1797594304 {
		t.Fatalf("开机时间不对: %d", bt)
	}
}

// 真机冒烟:在本机实际采集一次,关键字段应有值。设 SR_INVENTORY_SMOKE=1 时运行,避免 CI 环境差异。
func TestInventorySmoke(t *testing.T) {
	if os.Getenv("SR_INVENTORY_SMOKE") != "1" {
		t.Skip("设 SR_INVENTORY_SMOKE=1 在真机上运行")
	}
	i := currentInventory()
	serial := i.Serial
	if len(serial) > 4 {
		i.Serial = serial[:2] + strings.Repeat("*", len(serial)-4) + serial[len(serial)-2:]
	}
	t.Logf("%+v", i)
	if serial == "" || i.ModelID == "" || i.Chip == "" || i.MemoryGB == 0 || i.OSName == "" || i.DiskTotalGB == 0 || i.LanIP == "" {
		t.Fatalf("真机采集缺关键字段: %+v", i)
	}
}
