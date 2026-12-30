package main

import (
	"encoding/binary"
	"testing"
)

func protoBytes(field int, data []byte) []byte {
	out := binary.AppendUvarint(nil, uint64(field)<<3|2)
	out = binary.AppendUvarint(out, uint64(len(data)))
	return append(out, data...)
}

func geoSiteEntry(code string, domains ...[]byte) []byte {
	body := protoBytes(1, []byte(code))
	for _, d := range domains {
		body = append(body, protoBytes(2, d)...)
	}
	return protoBytes(1, body)
}

func geoSiteDomain(kind uint64, value string) []byte {
	out := binary.AppendUvarint([]byte{1 << 3}, kind)
	out = append(out, protoBytes(2, []byte(value))...)
	return append(out, protoBytes(3, protoBytes(1, []byte("attr")))...) // 真实文件带属性，解析时应跳过
}

// geoSiteFixture 是按真实格式拼出的小文件，避免把 4MB 的数据文件放进仓库。
func geoSiteFixture() []byte {
	return append(
		geoSiteEntry("GOOGLE", geoSiteDomain(2, "x.com")),
		geoSiteEntry("CN",
			geoSiteDomain(2, "corp.example"),
			geoSiteDomain(3, "only.example"),
			geoSiteDomain(0, "keyword"),
			geoSiteDomain(1, `^re\d+\.example$`),
			geoSiteDomain(1, `(?=不支持的语法)`),
		)...)
}

func TestParseGeoSite(t *testing.T) {
	set, err := parseGeoSite(geoSiteFixture(), "cn")
	if err != nil {
		t.Fatal(err)
	}
	for host, want := range map[string]bool{
		"corp.example": true, "a.b.corp.example": true, "notcorp.example": false,
		"only.example": true, "sub.only.example": false,
		"my-keyword-site.example": true, "re12.example": true, "x.com": false, "": false,
	} {
		if got := set.match(host); got != want {
			t.Errorf("match(%q)=%v，期望 %v", host, got, want)
		}
	}
	if _, err := parseGeoSite(geoSiteFixture(), "missing"); err == nil {
		t.Error("分类不存在时应报错")
	}
	// 文件可能只写了一半：任何位置截断都不能崩溃。
	raw := geoSiteFixture()
	for i := range raw {
		_, _ = parseGeoSite(raw[:i], "cn")
	}
}
