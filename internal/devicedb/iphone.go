package devicedb

import (
	"fmt"
	"strconv"
	"strings"
)

// iPhone 的 Safari/微信都不暴露机型,只能用“逻辑分辨率 + 像素比”缩小到同尺寸的几款,
// 再用 iOS 版本排除装不上该版本的机型(太新的机型出厂版本更高,太老的机型升不到)。
//
// 局限:开了“显示缩放”会让逻辑分辨率变成小一号机型的值,推断会偏;同尺寸同代机型
// (如 15 与 15 Pro)无法区分,所以结果是候选列表而不是单一机型。

// iphoneModel 记录一款机型的屏幕规格和它能运行的 iOS 主版本区间。
// maxIOS=0 表示仍在支持(没有上限)。
type iphoneModel struct {
	name           string
	width, height  int // 竖屏逻辑分辨率(pt),即 Safari 的 screen.width/height
	dpr            int
	minIOS, maxIOS int
}

// iphoneModels 按发布时间排列;同尺寸的机型在候选结果里也保持这个顺序。
var iphoneModels = []iphoneModel{
	{"iPhone SE", 320, 568, 2, 9, 15},
	{"iPhone 6s", 375, 667, 2, 9, 15},
	{"iPhone 6s Plus", 414, 736, 3, 9, 15},
	{"iPhone 7", 375, 667, 2, 10, 15},
	{"iPhone 7 Plus", 414, 736, 3, 10, 15},
	{"iPhone 8", 375, 667, 2, 11, 16},
	{"iPhone 8 Plus", 414, 736, 3, 11, 16},
	{"iPhone X", 375, 812, 3, 11, 16},
	{"iPhone XR", 414, 896, 2, 12, 18},
	{"iPhone XS", 375, 812, 3, 12, 18},
	{"iPhone XS Max", 414, 896, 3, 12, 18},
	{"iPhone 11", 414, 896, 2, 13, 0},
	{"iPhone 11 Pro", 375, 812, 3, 13, 0},
	{"iPhone 11 Pro Max", 414, 896, 3, 13, 0},
	{"iPhone SE (第二代)", 375, 667, 2, 13, 0},
	{"iPhone 12 mini", 375, 812, 3, 14, 0},
	{"iPhone 12", 390, 844, 3, 14, 0},
	{"iPhone 12 Pro", 390, 844, 3, 14, 0},
	{"iPhone 12 Pro Max", 428, 926, 3, 14, 0},
	{"iPhone 13 mini", 375, 812, 3, 15, 0},
	{"iPhone 13", 390, 844, 3, 15, 0},
	{"iPhone 13 Pro", 390, 844, 3, 15, 0},
	{"iPhone 13 Pro Max", 428, 926, 3, 15, 0},
	{"iPhone SE (第三代)", 375, 667, 2, 15, 0},
	{"iPhone 14", 390, 844, 3, 16, 0},
	{"iPhone 14 Plus", 428, 926, 3, 16, 0},
	{"iPhone 14 Pro", 393, 852, 3, 16, 0},
	{"iPhone 14 Pro Max", 430, 932, 3, 16, 0},
	{"iPhone 15", 393, 852, 3, 17, 0},
	{"iPhone 15 Plus", 430, 932, 3, 17, 0},
	{"iPhone 15 Pro", 393, 852, 3, 17, 0},
	{"iPhone 15 Pro Max", 430, 932, 3, 17, 0},
	{"iPhone 16", 393, 852, 3, 18, 0},
	{"iPhone 16 Plus", 430, 932, 3, 18, 0},
	{"iPhone 16 Pro", 402, 874, 3, 18, 0},
	{"iPhone 16 Pro Max", 440, 956, 3, 18, 0},
	{"iPhone 16e", 390, 844, 3, 18, 0},
	{"iPhone 17", 402, 874, 3, 26, 0},
	{"iPhone Air", 420, 912, 3, 26, 0},
	{"iPhone 17 Pro", 402, 874, 3, 26, 0},
	{"iPhone 17 Pro Max", 440, 956, 3, 26, 0},
	{"iPhone 18", 402, 874, 3, 27, 0},
	{"iPhone 18 Pro", 402, 874, 3, 27, 0},
	{"iPhone 18 Pro Max", 440, 956, 3, 27, 0},
}

// GuessIPhone 按屏幕串("393x852@3",横竖屏均可)和 iOS 版本("17.5.1",可空)返回候选机型。
// 屏幕串无法解析或没有匹配时返回 nil。
func GuessIPhone(screen, iosVersion string) []string {
	w, h, dpr, ok := parseScreen(screen)
	if !ok {
		return nil
	}
	if w > h {
		w, h = h, w // 横屏打开时 screen 宽高可能互换,统一成竖屏比较
	}
	major := majorVersion(iosVersion)
	var out []string
	for _, m := range iphoneModels {
		if m.width != w || m.height != h || m.dpr != dpr {
			continue
		}
		// 版本未知(0)时不做排除,只按屏幕给候选
		if major > 0 && (major < m.minIOS || (m.maxIOS > 0 && major > m.maxIOS)) {
			continue
		}
		out = append(out, m.name)
	}
	return out
}

// IPhoneDisplay 把候选列表压成一行:单个候选直接返回;多个时去掉后续项的 "iPhone " 前缀,
// 例如 ["iPhone 15","iPhone 15 Pro","iPhone 16"] → "iPhone 15 / 15 Pro / 16"。
func IPhoneDisplay(candidates []string) string {
	if len(candidates) == 0 {
		return ""
	}
	parts := make([]string, len(candidates))
	for i, c := range candidates {
		if i > 0 {
			c = strings.TrimPrefix(c, "iPhone ")
		}
		parts[i] = c
	}
	return strings.Join(parts, " / ")
}

// parseScreen 解析 "宽x高@像素比";像素比四舍五入到整数(部分浏览器给出 2.0000001 之类的值)。
func parseScreen(s string) (w, h, dpr int, ok bool) {
	var fw, fh int
	var fd float64
	if _, err := fmt.Sscanf(strings.TrimSpace(s), "%dx%d@%g", &fw, &fh, &fd); err != nil || fw <= 0 || fh <= 0 || fd <= 0 {
		return 0, 0, 0, false
	}
	return fw, fh, int(fd + 0.5), true
}

// majorVersion 取 "17.5.1" / "17_5" 的主版本号,解析失败返回 0。
func majorVersion(v string) int {
	v = strings.TrimSpace(v)
	if i := strings.IndexAny(v, "._"); i >= 0 {
		v = v[:i]
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		return 0
	}
	return n
}
