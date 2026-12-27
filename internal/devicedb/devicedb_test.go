package devicedb

import (
	"reflect"
	"testing"
)

// AC2:真实型号代码能翻译成品牌 + 产品名;产品名不含品牌时自动补品牌;查不到返回 false。
func TestLookupAndroid(t *testing.T) {
	cases := []struct {
		model, display string
		ok             bool
	}{
		{"23127PN0CC", "Xiaomi 14", true},
		{"sm-s9210", "Samsung Galaxy S24", true}, // 大小写不敏感
		{"Pixel 8 Pro", "Google Pixel 8 Pro", true},
		{"  SM-S9210  ", "Samsung Galaxy S24", true},
		{"NOT-A-REAL-MODEL-XYZ", "", false},
		{"", "", false},
	}
	for _, c := range cases {
		p, ok := LookupAndroid(c.model)
		if ok != c.ok || p.Display != c.display {
			t.Errorf("LookupAndroid(%q) = %q,%v; want %q,%v", c.model, p.Display, ok, c.display, c.ok)
		}
	}
}

// AC3:屏幕 + iOS 版本推断候选机型;版本排除太老/太新的机型;横屏与浮点像素比也能识别。
func TestGuessIPhone(t *testing.T) {
	cases := []struct {
		screen, ios string
		want        []string
	}{
		// iOS 17 上 393x852@3 只可能是 14 Pro / 15 / 15 Pro(16 出厂即 iOS 18)
		{"393x852@3", "17.5.1", []string{"iPhone 14 Pro", "iPhone 15", "iPhone 15 Pro"}},
		{"393x852@3", "18.2", []string{"iPhone 14 Pro", "iPhone 15", "iPhone 15 Pro", "iPhone 16"}},
		{"852x393@3", "18.2", []string{"iPhone 14 Pro", "iPhone 15", "iPhone 15 Pro", "iPhone 16"}},
		// iOS 26 排除了 XR / XS Max,只剩 11 / 11 Pro Max
		{"414x896@2", "26.0", []string{"iPhone 11"}},
		{"414x896@3.0000001", "26.0", []string{"iPhone 11 Pro Max"}},
		{"420x912@3", "26.1", []string{"iPhone Air"}},
		{"402x874@3", "27.2.1", []string{"iPhone 16 Pro", "iPhone 17", "iPhone 17 Pro", "iPhone 18", "iPhone 18 Pro"}},
		{"440x956@3", "", []string{"iPhone 16 Pro Max", "iPhone 17 Pro Max", "iPhone 18 Pro Max"}},
		{"1x1@1", "18", nil},
		{"garbage", "18", nil},
	}
	for _, c := range cases {
		got := GuessIPhone(c.screen, c.ios)
		if !reflect.DeepEqual(got, c.want) {
			t.Errorf("GuessIPhone(%q,%q) = %v; want %v", c.screen, c.ios, got, c.want)
		}
	}
	if d := IPhoneDisplay([]string{"iPhone 15", "iPhone 15 Pro", "iPhone 16"}); d != "iPhone 15 / 15 Pro / 16" {
		t.Errorf("IPhoneDisplay = %q", d)
	}
}

func TestParseBrowser(t *testing.T) {
	cases := []struct {
		ua   string
		want Browser
	}{
		{"Mozilla/5.0 (Linux; Android 14; 23127PN0CC Build/UKQ1) AppleWebKit/537.36 Chrome/122.0 Mobile Safari/537.36 XWEB/1220099 MMWEBSDK/20240301 MicroMessenger/8.0.49.2600(0x28003133) WeChat/arm64",
			Browser{Name: "微信内置浏览器", Version: "8.0.49.2600", InApp: "微信"}},
		{"Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
			Browser{Name: "Chrome", Version: "131.0.0.0"}},
		{"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
			Browser{Name: "Safari", Version: "17.5"}},
		{"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0 Mobile/15E148 Safari/604.1",
			Browser{Name: "Chrome", Version: "126.0"}},
		{"v2rayNG/1.9.30", Browser{}},
	}
	for _, c := range cases {
		if got := ParseBrowser(c.ua); got != c.want {
			t.Errorf("ParseBrowser(%q) = %+v; want %+v", c.ua, got, c.want)
		}
	}
}

// AC6:Docker 容器地址等内网来源识别为“经本机节点”,公网地址原样当出口。
func TestClassifyIP(t *testing.T) {
	cases := map[string]string{
		"172.18.0.2":        IPViaLocalProxy,
		"127.0.0.1":         IPViaLocalProxy,
		"10.0.0.8":          IPViaLocalProxy,
		"192.168.1.5":       IPViaLocalProxy,
		"100.100.1.1":       IPViaLocalProxy,
		"::ffff:172.18.0.2": IPViaLocalProxy,
		"fd00::1":           IPViaLocalProxy,
		"8.8.8.8":           IPViaPublic,
		"2001:4860::8888":   IPViaPublic,
		"":                  "",
		"not-an-ip":         "",
	}
	for ip, want := range cases {
		if got := ClassifyIP(ip); got != want {
			t.Errorf("ClassifyIP(%q) = %q; want %q", ip, got, want)
		}
	}
}
