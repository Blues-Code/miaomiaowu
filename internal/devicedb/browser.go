package devicedb

import "regexp"

// Browser 是从 UA 识别出的浏览器信息。InApp 非空表示在某个 App 的内置浏览器里打开
// (例如“微信”),这类环境下能采集的信息和系统浏览器不同,展示时值得标出来。
type Browser struct {
	Name    string `json:"name"`
	Version string `json:"version"`
	InApp   string `json:"inApp,omitempty"`
}

// browserRule 表驱动识别:按顺序匹配,先命中先得。
// 顺序很重要:App 内置浏览器和国产浏览器的 UA 都带 Chrome/Safari 字样,必须排在通用规则之前。
type browserRule struct {
	re    *regexp.Regexp
	name  string
	inApp string
}

var browserRules = []browserRule{
	{regexp.MustCompile(`MicroMessenger/([\d.]+)`), "微信内置浏览器", "微信"},
	{regexp.MustCompile(`\bQQ/([\d.]+)`), "QQ 内置浏览器", "QQ"},
	{regexp.MustCompile(`AlipayClient/([\d.]+)`), "支付宝内置浏览器", "支付宝"},
	{regexp.MustCompile(`DingTalk/([\d.]+)`), "钉钉内置浏览器", "钉钉"},
	{regexp.MustCompile(`Lark/([\d.]+)|Feishu/([\d.]+)`), "飞书内置浏览器", "飞书"},
	{regexp.MustCompile(`aweme(?:_lite)?/([\d.]+)|BytedanceWebview`), "抖音内置浏览器", "抖音"},
	{regexp.MustCompile(`Weibo \(|__weibo__([\d.]+)`), "微博内置浏览器", "微博"},
	{regexp.MustCompile(`MQQBrowser/([\d.]+)`), "QQ 浏览器", ""},
	{regexp.MustCompile(`UCBrowser/([\d.]+)`), "UC 浏览器", ""},
	{regexp.MustCompile(`Quark/([\d.]+)`), "夸克浏览器", ""},
	{regexp.MustCompile(`HuaweiBrowser/([\d.]+)`), "华为浏览器", ""},
	{regexp.MustCompile(`MiuiBrowser/([\d.]+)|XiaoMi/MiuiBrowser/([\d.]+)`), "小米浏览器", ""},
	{regexp.MustCompile(`HeyTapBrowser/([\d.]+)`), "OPPO 浏览器", ""},
	{regexp.MustCompile(`VivoBrowser/([\d.]+)`), "vivo 浏览器", ""},
	{regexp.MustCompile(`SamsungBrowser/([\d.]+)`), "三星浏览器", ""},
	{regexp.MustCompile(`EdgA/([\d.]+)|EdgiOS/([\d.]+)|Edg/([\d.]+)`), "Edge", ""},
	{regexp.MustCompile(`FxiOS/([\d.]+)|Firefox/([\d.]+)`), "Firefox", ""},
	{regexp.MustCompile(`CriOS/([\d.]+)`), "Chrome", ""},
	{regexp.MustCompile(`Chrome/([\d.]+)`), "Chrome", ""},
	{regexp.MustCompile(`Version/([\d.]+).*Safari/`), "Safari", ""},
}

// ParseBrowser 识别 UA 对应的浏览器;都不匹配时返回零值。
func ParseBrowser(ua string) Browser {
	for _, r := range browserRules {
		m := r.re.FindStringSubmatch(ua)
		if m == nil {
			continue
		}
		return Browser{Name: r.name, Version: firstGroup(m), InApp: r.inApp}
	}
	return Browser{}
}

// firstGroup 返回第一个非空捕获组(规则里用 | 合并了多种写法,版本号可能落在不同的组)。
func firstGroup(m []string) string {
	for _, g := range m[1:] {
		if g != "" {
			return g
		}
	}
	return ""
}
