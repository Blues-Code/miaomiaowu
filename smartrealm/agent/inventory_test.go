package main

import (
	"encoding/json"
	"testing"
)

// Windows:PowerShell 输出(数值有的是字符串、显示器单个时不是数组)能完整解析;
// 某个字段类型不符时只丢该字段,其余照常。
func TestParseWinInventory(t *testing.T) {
	raw := `{"serial":"5CG1234XYZ","manufacturer":"HP","model":"HP EliteBook 840 G8 Notebook PC","sku":"3G2Z4PA#AB2",
	"cpu":"11th Gen Intel(R) Core(TM) i7-1165G7 @ 2.80GHz","cores":4,"threads":"8","gpu":"Intel(R) Iris(R) Xe Graphics",
	"memory":17000000000,"os":"Microsoft Windows 11 Pro","version":"10.0.22631","build":"22631","boot":1797594304,
	"diskSize":"511000000000","diskFree":201000000000,"battery":76,"batteryStatus":2,"full":45000,"design":53000,"cycles":212,
	"displays":"1920x1080 @ 60Hz","tz":"China Standard Time","lang":"zh-CN"}`
	var i Inventory
	parseWinInventory(raw, &i)
	if i.Serial != "5CG1234XYZ" || i.ProductName != "HP EliteBook 840 G8 Notebook PC" || i.CPUCores != 8 ||
		i.CPUDetail != "4 物理核" || i.MemoryGB != 17 || i.OSName != "Windows 11 Pro (22631)" || i.BootTime != 1797594304 ||
		i.DiskTotalGB != 511 || i.DiskFreeGB != 201 || i.BatteryPercent == nil || *i.BatteryPercent != 76 ||
		i.Charging == nil || !*i.Charging || i.BatteryHealth != 85 || i.BatteryCycles != 212 ||
		len(i.Displays) != 1 || i.Timezone != "China Standard Time" || i.Language != "zh-CN" {
		b, _ := json.Marshal(i)
		t.Fatalf("解析结果不对: %s", b)
	}

	// build 字段给成了数字(类型不符):应只丢这一项
	var j Inventory
	parseWinInventory(`{"serial":"ABC","build":22631,"displays":["a","b"]}`, &j)
	if j.Serial != "ABC" || len(j.Displays) != 2 {
		t.Fatalf("类型不符时应尽量保留其他字段: %+v", j)
	}
	// 台式机没有电池:不应出现电量
	var k Inventory
	parseWinInventory(`{"serial":"D1"}`, &k)
	if k.BatteryPercent != nil {
		t.Fatalf("没有电池时不应有电量: %+v", k)
	}
	// 语法错误:整体放弃
	var bad Inventory
	parseWinInventory(`not json`, &bad)
	if bad.Serial != "" {
		t.Fatal("语法错误时不应写入任何字段")
	}
}
