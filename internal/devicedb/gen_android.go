//go:build ignore

// gen_android 把 Google Play 官方设备清单精简成内置的“型号代码 → 品牌/产品名”对照表。
//
// 用法(在仓库根目录):
//
//	curl -sSo /tmp/supported_devices.csv https://storage.googleapis.com/play_public/supported_devices.csv
//	go run ./internal/devicedb/gen_android.go /tmp/supported_devices.csv
//
// 输出 internal/devicedb/android_models.tsv.gz,每行 "型号代码\t品牌\t产品名",按型号排序。
// 原始 CSV 约 5MB 且是 UTF-16 编码,不进仓库;生成结果约几百 KB,随二进制内嵌。
// 清单只覆盖通过 Google Play 认证的机型,华为鸿蒙等无 GMS 机型查不到,查不到时上层回退显示原始型号。
package main

import (
	"bytes"
	"compress/gzip"
	"encoding/csv"
	"fmt"
	"os"
	"sort"
	"strings"
	"unicode/utf16"
)

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: go run gen_android.go <supported_devices.csv>")
		os.Exit(2)
	}
	raw, err := os.ReadFile(os.Args[1])
	if err != nil {
		panic(err)
	}
	rows, err := csv.NewReader(strings.NewReader(decodeUTF16(raw))).ReadAll()
	if err != nil {
		panic(err)
	}

	// 同一型号代码可能在多行出现(不同运营商/地区),以首次出现为准;
	// 产品名为空的行没有翻译价值,直接跳过。
	type entry struct{ brand, name string }
	table := map[string]entry{}
	keys := []string{}
	for i, row := range rows {
		if i == 0 || len(row) < 4 {
			continue // 表头或残缺行
		}
		brand, name, model := clean(row[0]), clean(row[1]), clean(row[3])
		if model == "" || name == "" {
			continue
		}
		key := strings.ToLower(model)
		if _, seen := table[key]; seen {
			continue
		}
		table[key] = entry{brand, name}
		keys = append(keys, model)
	}
	sort.Slice(keys, func(i, j int) bool { return strings.ToLower(keys[i]) < strings.ToLower(keys[j]) })

	var buf bytes.Buffer
	zw, _ := gzip.NewWriterLevel(&buf, gzip.BestCompression)
	for _, model := range keys {
		e := table[strings.ToLower(model)]
		fmt.Fprintf(zw, "%s\t%s\t%s\n", model, e.brand, e.name)
	}
	if err := zw.Close(); err != nil {
		panic(err)
	}
	out := "internal/devicedb/android_models.tsv.gz"
	if err := os.WriteFile(out, buf.Bytes(), 0o644); err != nil {
		panic(err)
	}
	fmt.Printf("%s: %d models, %d bytes\n", out, len(keys), buf.Len())
}

// decodeUTF16 Google 提供的 CSV 是带 BOM 的 UTF-16LE;若已是 UTF-8 则原样返回。
func decodeUTF16(b []byte) string {
	if len(b) < 2 || b[0] != 0xFF || b[1] != 0xFE {
		return string(b)
	}
	b = b[2:]
	u := make([]uint16, len(b)/2)
	for i := range u {
		u[i] = uint16(b[2*i]) | uint16(b[2*i+1])<<8
	}
	return string(utf16.Decode(u))
}

// clean 去掉首尾空白和制表符/换行,保证输出的 TSV 每行恰好三列。
func clean(s string) string {
	s = strings.Map(func(r rune) rune {
		if r == '\t' || r == '\n' || r == '\r' {
			return ' '
		}
		return r
	}, s)
	return strings.TrimSpace(s)
}
