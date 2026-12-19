// Package devicedb 把浏览器/客户端能拿到的零散设备信号翻译成人能看懂的设备描述。
//
// 职责边界:只做“查表 + 推断”,不访问数据库、不依赖 HTTP,方便在登记处理器和存储层复用并单测。
//   - android.go  型号代码 → 品牌 + 产品名(Google Play 官方设备清单精简表)
//   - iphone.go   屏幕逻辑分辨率 + 像素比 + iOS 版本 → 候选 iPhone 机型
//   - browser.go  UA → 浏览器名称/版本、是否在 App 内置浏览器
//   - network.go  IP → 是否来自本机内网(经自己的代理节点)
package devicedb

import (
	"bufio"
	"bytes"
	"compress/gzip"
	_ "embed"
	"strings"
	"sync"
)

// android_models.tsv.gz 由 gen_android.go 生成,更新方法见该文件头注释。
//
//go:embed android_models.tsv.gz
var androidModelsGz []byte

// Product 是翻译后的产品信息。Display 是直接给人看的名字(已按需拼上品牌)。
type Product struct {
	Brand   string `json:"brand"`
	Name    string `json:"name"`
	Display string `json:"display"`
}

var (
	androidOnce  sync.Once
	androidTable map[string]Product
)

// loadAndroid 首次查询时才解压建表(约 4.4 万条),不拖慢服务启动;
// 嵌入数据损坏时得到空表,查询全部回退为“查不到”,不影响主流程。
func loadAndroid() {
	androidTable = map[string]Product{}
	zr, err := gzip.NewReader(bytes.NewReader(androidModelsGz))
	if err != nil {
		return
	}
	defer zr.Close()
	sc := bufio.NewScanner(zr)
	for sc.Scan() {
		parts := strings.SplitN(sc.Text(), "\t", 3)
		if len(parts) != 3 {
			continue
		}
		brand, name := parts[1], parts[2]
		androidTable[strings.ToLower(parts[0])] = Product{Brand: brand, Name: name, Display: withBrand(brand, name)}
	}
}

// withBrand 产品名里没带品牌时补上,例如 Samsung + "Galaxy S24" → "Samsung Galaxy S24";
// 已带品牌的("Xiaomi 14")或品牌为空的保持原样,避免出现 "Xiaomi Xiaomi 14"。
func withBrand(brand, name string) string {
	if brand == "" || strings.Contains(strings.ToLower(name), strings.ToLower(brand)) {
		return name
	}
	return brand + " " + name
}

// LookupAndroid 按型号代码(UA-CH 的 model 或 UA 里的机型串)查产品名,大小写不敏感。
func LookupAndroid(model string) (Product, bool) {
	model = strings.ToLower(strings.TrimSpace(model))
	if model == "" {
		return Product{}, false
	}
	androidOnce.Do(loadAndroid)
	p, ok := androidTable[model]
	return p, ok
}
