package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"html/template"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"

	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/devicedb"
	"miaomiaowu/internal/logger"
	"miaomiaowu/internal/storage"
)

// MobileSubscriptionPrefix 是手机专属订阅入口。完整形态:
//
//	GET  /api/mobile/sub/<token>          浏览器 → 登记页;VPN 客户端 → 订阅内容
//	POST /api/mobile/sub/<token>/report   登记页上报机型/系统版本/屏幕
//
// 为什么一个 URL 两种响应:二维码只能放一个地址。手机相机/微信扫码会用浏览器打开,
// 正好借登记页读到机型;v2rayNG 等客户端内置扫码器只认纯 https 订阅地址(见 b083eb7),
// 直接把它当订阅拉取。按 UA 分流后一张二维码两种扫法都能用。
const MobileSubscriptionPrefix = "/api/mobile/sub/"

// mobileReportMaxBody 登记页上报体上限,正常只有几十字节,防止被当成大包写入口。
const mobileReportMaxBody = 4 << 10

type mobileDeviceCtxKey struct{}

// mobileDeviceIDFromContext 返回经手机专属入口转发而来时的设备 ID。
func mobileDeviceIDFromContext(ctx context.Context) string {
	id, _ := ctx.Value(mobileDeviceCtxKey{}).(string)
	return id
}

// isMobileDeviceRequest 判断请求是否由手机专属入口转发而来(订阅处理器据此跳过 UA 自动发现)。
func isMobileDeviceRequest(ctx context.Context) bool {
	return mobileDeviceIDFromContext(ctx) != ""
}

// MobileSubscriptionHandler 处理手机专属订阅入口。
type MobileSubscriptionHandler struct {
	repo         *storage.TrafficRepository
	subscription http.Handler
	// allow 是订阅限流器(按 IP),与短链共用同一个桶;为 nil 时不限流(测试用)。
	allow func(ip string) bool
}

func NewMobileSubscriptionHandler(repo *storage.TrafficRepository, subscription http.Handler, allow func(ip string) bool) *MobileSubscriptionHandler {
	return &MobileSubscriptionHandler{repo: repo, subscription: subscription, allow: allow}
}

// mobileRoute 用"子路径 + 方法"做表驱动分派,新增动作只需加一行。
type mobileRoute struct{ action, method string }

func (h *MobileSubscriptionHandler) routes() map[mobileRoute]func(http.ResponseWriter, *http.Request, string) {
	return map[mobileRoute]func(http.ResponseWriter, *http.Request, string){
		{"", http.MethodGet}:        h.serve,
		{"", http.MethodHead}:       h.serve,
		{"report", http.MethodPost}: h.report,
	}
}

func (h *MobileSubscriptionHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	ip := GetClientIP(r)
	if bfp := GetBruteForceProtector(); bfp != nil && bfp.IsBlocked(ip, r.URL.Path) {
		http.NotFound(w, r)
		return
	}
	if h.allow != nil && !h.allow(ip) {
		http.Error(w, "请求过于频繁，请稍后再试", http.StatusTooManyRequests)
		return
	}
	rest := strings.Trim(strings.TrimPrefix(r.URL.Path, MobileSubscriptionPrefix), "/")
	token, action, _ := strings.Cut(rest, "/")
	fn, ok := h.routes()[mobileRoute{action, r.Method}]
	if token == "" || !ok {
		http.NotFound(w, r)
		return
	}
	fn(w, r, token)
}

// mobileErrorStatus 把存储层错误映射为 HTTP 状态码。
// 吊销返回 403、过期返回 410,让客户端/用户看得出"链接曾经有效";只有不存在才算探测失败。
var mobileErrorStatus = map[error]int{
	storage.ErrMobileDeviceNotFound: http.StatusNotFound,
	storage.ErrMobileDeviceRevoked:  http.StatusForbidden,
	storage.ErrMobileDeviceExpired:  http.StatusGone,
	storage.ErrMobileDeviceClaimed:  http.StatusConflict,
	storage.ErrMobileDeviceInvalid:  http.StatusBadRequest,
	storage.ErrMobileDeviceQuota:    http.StatusForbidden,
}

func mobileStatusOf(err error) int {
	for target, status := range mobileErrorStatus {
		if errors.Is(err, target) {
			return status
		}
	}
	return http.StatusInternalServerError
}

// failMobile 统一输出错误:浏览器给一页可读的提示,其他客户端给纯文本;不存在的 token 计入暴力探测。
func (h *MobileSubscriptionHandler) failMobile(w http.ResponseWriter, r *http.Request, err error, asPage bool) {
	status := mobileStatusOf(err)
	if status == http.StatusNotFound {
		if bfp := GetBruteForceProtector(); bfp != nil {
			bfp.RecordFailure(GetClientIP(r), r.URL.Path)
		}
	}
	msg := err.Error()
	if status == http.StatusInternalServerError {
		logger.Info("[手机订阅] 处理失败", "path", r.URL.Path, "error", err)
		msg = "服务器内部错误"
	}
	if asPage {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(status)
		_ = mobileEnrollPage.Execute(w, mobilePageData{Error: msg})
		return
	}
	writeError(w, status, errors.New(msg))
}

// serve 按 UA 分流:浏览器出登记页,其余(VPN 客户端/未知工具)直接下发订阅。
func (h *MobileSubscriptionHandler) serve(w http.ResponseWriter, r *http.Request, token string) {
	ua := r.Header.Get("User-Agent")
	asPage := isBrowserUA(ua)
	device, err := h.repo.GetMobileDeviceByToken(r.Context(), token)
	if err != nil {
		h.failMobile(w, r, err, asPage)
		return
	}
	file, err := h.repo.GetSubscribeFileByID(r.Context(), device.FID)
	if err != nil {
		h.failMobile(w, r, storage.ErrMobileDeviceNotFound, asPage)
		return
	}
	if asPage {
		h.renderEnrollPage(w, file.Name, token, ua)
		return
	}

	platform, client, _ := detectMobileAutoClient(ua)
	if client == "" {
		client = detectClientTypeFromUA(ua)
	}
	uaModel, uaOS := parseMobileUA(ua)
	if _, err := h.repo.RecordMobileSighting(r.Context(), token, storage.MobileDeviceSighting{
		Platform: platform, Client: client, Model: uaModel, OSVersion: uaOS, UserAgent: ua, IP: GetClientIP(r),
	}); err != nil {
		h.failMobile(w, r, err, false)
		return
	}

	// 转交给通用订阅处理器:用设备所属用户身份 + 设备绑定的订阅文件。
	// filename 一律以设备记录为准,忽略请求里自带的,防止拿手机 token 去拉别的订阅;
	// 用户 token 参数也删掉,手机链接只认设备 token。
	q := r.URL.Query()
	q.Del("token")
	q.Set("filename", file.Filename)
	if strings.TrimSpace(q.Get("t")) == "" {
		q.Set("t", "auto")
	}
	ctx := auth.ContextWithUsername(r.Context(), device.Owner)
	ctx = context.WithValue(ctx, mobileDeviceCtxKey{}, device.ID)
	ctx = withSubAuthInfo(ctx, subAuthInfo{
		AuthKind:    "mobile_device",
		DeviceID:    device.ID,
		DeviceLabel: device.Label,
		XuiUUID:     device.XuiUUID,
		AllowedFID:  device.FID,
		VisitStatus: "ok",
	})
	inner := r.Clone(ctx)
	u := *r.URL
	u.RawQuery = q.Encode()
	inner.URL = &u
	pingURL := buildMobilePingURL(r, token)
	if pingURL == "" {
		h.subscription.ServeHTTP(w, inner)
		return
	}
	rec := &mobileSubBuffer{header: make(http.Header)}
	h.subscription.ServeHTTP(rec, inner)
	status := rec.status
	if status == 0 {
		status = http.StatusOK
	}
	body := rec.buf.Bytes()
	if status == http.StatusOK && len(body) > 0 {
		body = bytes.ReplaceAll(body, []byte("https://www.gstatic.com/generate_204"), []byte(pingURL))
		body = bytes.ReplaceAll(body, []byte("http://www.gstatic.com/generate_204"), []byte(pingURL))
	}
	for k, vals := range rec.header {
		if strings.EqualFold(k, "Content-Length") {
			continue
		}
		for _, v := range vals {
			w.Header().Add(k, v)
		}
	}
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

type mobileSubBuffer struct {
	header http.Header
	status int
	buf    bytes.Buffer
}

func (b *mobileSubBuffer) Header() http.Header         { return b.header }
func (b *mobileSubBuffer) WriteHeader(code int)        { b.status = code }
func (b *mobileSubBuffer) Write(p []byte) (int, error) { return b.buf.Write(p) }

// mobileReportBody 是登记页脚本上报的原始数据,字段与页面 collect() 一一对应。
// 全部来自浏览器,不可信:字符串截断、数值按合理区间裁剪后才入库(见 toDetails)。
type mobileReportBody struct {
	Model           string   `json:"model"`
	PlatformVersion string   `json:"platformVersion"`
	Screen          string   `json:"screen"`
	Arch            string   `json:"arch"`
	Bitness         string   `json:"bitness"`
	CPUCores        int      `json:"cpuCores"`
	MemoryGB        float64  `json:"memoryGB"`
	GPU             string   `json:"gpu"`
	TouchPoints     int      `json:"touchPoints"`
	ColorDepth      int      `json:"colorDepth"`
	Language        string   `json:"language"`
	Timezone        string   `json:"timezone"`
	DarkMode        *bool    `json:"darkMode"`
	Network         string   `json:"network"`
	Battery         *float64 `json:"battery"` // 0~1,与 Battery API 一致
	Charging        *bool    `json:"charging"`
}

// clampInt 超出区间视为无效(返回 0,序列化时省略),而不是截到边界,避免把伪造值当真。
func clampInt(v, lo, hi int) int {
	if v < lo || v > hi {
		return 0
	}
	return v
}

// toDetails 把页面上报 + 服务端推断(产品名、浏览器)组装成入库的扩展信息。
// platform/model/osVersion 已由调用方结合 UA 定好;产品名按平台走不同的推断策略。
func (b mobileReportBody) toDetails(platform, model, osVersion, ua string) *storage.MobileDeviceDetails {
	d := &storage.MobileDeviceDetails{
		Arch:        truncate(b.Arch, 16),
		Bitness:     truncate(b.Bitness, 4),
		CPUCores:    clampInt(b.CPUCores, 1, 64),
		GPU:         truncate(b.GPU, 80),
		TouchPoints: clampInt(b.TouchPoints, 1, 32),
		ColorDepth:  clampInt(b.ColorDepth, 1, 64),
		Language:    truncate(b.Language, 16),
		Timezone:    truncate(b.Timezone, 48),
		DarkMode:    b.DarkMode,
		Network:     truncate(b.Network, 16),
		Charging:    b.Charging,
		ReportedAt:  time.Now().Unix(),
	}
	if b.MemoryGB > 0 && b.MemoryGB <= 64 {
		d.MemoryGB = b.MemoryGB
	}
	if b.Battery != nil && *b.Battery >= 0 && *b.Battery <= 1 {
		pct := int(*b.Battery*100 + 0.5)
		d.Battery = &pct
	}
	browser := devicedb.ParseBrowser(ua)
	d.Browser, d.BrowserVersion, d.InApp = browser.Name, truncate(browser.Version, 24), browser.InApp
	if fn := mobileProductResolvers[platform]; fn != nil {
		fn(d, model, osVersion, b.Screen)
	}
	return d
}

// mobileProductResolvers 按平台推断产品名(表驱动,新增平台加一行)。
// 未知平台不会走到这里(上报入口已拒绝非手机 UA),兜底项仅为防御。
var mobileProductResolvers = map[string]func(d *storage.MobileDeviceDetails, model, osVersion, screen string){
	"android": func(d *storage.MobileDeviceDetails, model, _, _ string) {
		if p, ok := devicedb.LookupAndroid(model); ok {
			d.Brand, d.Product = p.Brand, p.Display
		}
	},
	"harmonyos": func(d *storage.MobileDeviceDetails, model, _, _ string) {
		if p, ok := devicedb.LookupAndroid(model); ok {
			d.Brand, d.Product = p.Brand, p.Display
			return
		}
		d.Brand = "Huawei"
	},
	"ios": func(d *storage.MobileDeviceDetails, _, osVersion, screen string) {
		d.Brand = "Apple"
		d.ProductCandidates = devicedb.GuessIPhone(screen, osVersion)
		d.Product = devicedb.IPhoneDisplay(d.ProductCandidates)
	},
	"": func(*storage.MobileDeviceDetails, string, string, string) {},
}

// truncate 按字符截断并去掉首尾空白。
func truncate(s string, max int) string {
	r := []rune(strings.TrimSpace(s))
	if len(r) > max {
		r = r[:max]
	}
	return string(r)
}

// report 接收登记页采集到的机型信息并完成认领。平台以服务端解析 UA 为准,页面只补充机型细节。
func (h *MobileSubscriptionHandler) report(w http.ResponseWriter, r *http.Request, token string) {
	ua := r.Header.Get("User-Agent")
	platform := uaMobilePlatform(ua)
	if platform == "" {
		writeError(w, http.StatusBadRequest, errors.New("请用手机扫码打开此页面"))
		return
	}
	var body mobileReportBody
	if err := json.NewDecoder(io.LimitReader(r.Body, mobileReportMaxBody)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, errors.New("上报内容无效"))
		return
	}
	uaModel, uaOS := parseMobileUA(ua)
	model := firstNonEmpty(body.Model, uaModel)
	osVersion := firstNonEmpty(body.PlatformVersion, uaOS)
	sighting := storage.MobileDeviceSighting{
		Platform:  platform,
		Model:     model,
		OSVersion: osVersion,
		Screen:    body.Screen,
		UserAgent: ua,
		IP:        GetClientIP(r),
		FromPage:  true,
		Details:   body.toDetails(platform, model, osVersion, ua),
	}
	device, err := h.repo.RecordMobileSighting(r.Context(), token, sighting)
	if err != nil {
		h.failMobile(w, r, err, false)
		return
	}
	respondJSON(w, http.StatusOK, map[string]any{
		"ok": true,
		"device": map[string]any{
			"label":     device.Label,
			"platform":  device.Platform,
			"model":     device.Model,
			"osVersion": device.OSVersion,
			"product":   device.Details.Product,
		},
	})
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if v = strings.TrimSpace(v); v != "" {
			return v
		}
	}
	return ""
}

// isBrowserUA:先排除已知 VPN 客户端(部分客户端 UA 也带 Mozilla),剩下带 Mozilla 的视为浏览器。
// 识别不出的工具(curl 等)按客户端处理,宁可多下发订阅也不给客户端塞一页 HTML。
func isBrowserUA(ua string) bool {
	if detectClientTypeFromUA(ua) != "" {
		return false
	}
	if _, client, _ := detectMobileAutoClient(ua); client != "" {
		return false
	}
	return strings.Contains(strings.ToLower(ua), "mozilla/")
}

// uaMobilePlatform 只认手机/平板;桌面浏览器返回空串,避免管理员在电脑上预览时把待认领设备占掉。
func uaMobilePlatform(ua string) string {
	low := strings.ToLower(ua)
	switch {
	case strings.Contains(low, "iphone"), strings.Contains(low, "ipad"), strings.Contains(low, "ipod"):
		return "ios"
	case strings.Contains(low, "openharmony"), strings.Contains(low, "harmonyos"):
		return "harmonyos"
	case strings.Contains(low, "android"):
		return "android"
	default:
		return ""
	}
}

var (
	// Android UA 形如 "Linux; Android 14; 23127PN0CC Build/UKQ1..." 或精简版 "Linux; Android 10; K"。
	androidUARe = regexp.MustCompile(`Android ([0-9.]+)(?:; ([^;)]+?))?(?: Build/[^;)]*)?[;)]`)
	// iOS Safari UA 形如 "iPhone; CPU iPhone OS 17_5 like Mac OS X"; iOS 26+ 起 Apple 冻结为 OS 18_6/18_7,
	// 真实版本需要从同 UA 中的 Version/26.x / Version/27.x 获取。
	iosUARe          = regexp.MustCompile(`OS (\d+(?:_\d+)*) like Mac OS X`)
	safariVersionRe  = regexp.MustCompile(`Version/(\d+(?:\.\d+)*)`)
	nativeIOSAppUARe = regexp.MustCompile(`(?i)\biOS[ /](\d+(?:\.\d+)*)`)
	// HarmonyOS NEXT / OpenHarmony UA 形如 "Phone; OpenHarmony 7.0" 或 "HarmonyOS 5.0"。
	harmonyUARe = regexp.MustCompile(`(?:OpenHarmony|HarmonyOS)[ /]([0-9.]+)`)
)

func majorVersionInt(v string) int {
	v = strings.TrimSpace(v)
	if i := strings.IndexAny(v, "._"); i >= 0 {
		v = v[:i]
	}
	n := 0
	for _, ch := range v {
		if ch < '0' || ch > '9' {
			return 0
		}
		n = n*10 + int(ch-'0')
	}
	return n
}

// parseMobileUA 在拿不到 UA Client Hints(iOS Safari、旧版 Chrome、鸿蒙浏览器、原生客户端)时,从 UA 解析机型与系统版本。
// Chrome 的 UA 精简会把机型写成 "K",这种占位值丢弃。
func parseMobileUA(ua string) (model, osVersion string) {
	if m := harmonyUARe.FindStringSubmatch(ua); m != nil {
		return "", m[1]
	}
	if m := androidUARe.FindStringSubmatch(ua); m != nil {
		osVersion = m[1]
		if name := strings.TrimSpace(m[2]); name != "" && name != "K" && !strings.EqualFold(name, "wv") {
			model = name
		}
		return model, osVersion
	}
	if m := iosUARe.FindStringSubmatch(ua); m != nil {
		ver := strings.ReplaceAll(m[1], "_", ".")
		// iOS 26+ Safari 冻结 CPU iPhone OS 18_6/18_7, 用 Version/26+ 还原真实 iOS 版本
		if sm := safariVersionRe.FindStringSubmatch(ua); sm != nil {
			if majorVersionInt(ver) <= 18 && majorVersionInt(sm[1]) >= 26 {
				ver = sm[1]
			}
		}
		return "", ver
	}
	if m := nativeIOSAppUARe.FindStringSubmatch(ua); m != nil {
		return "", m[1]
	}
	return "", ""
}

type mobilePageData struct {
	Error    string
	SubName  string
	Token    string
	Platform string // android / ios / 空(桌面)
	InWeChat bool
}

func (h *MobileSubscriptionHandler) renderEnrollPage(w http.ResponseWriter, subName, token, ua string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer") // 页面 URL 含设备 token,不能通过 Referer 外泄
	_ = mobileEnrollPage.Execute(w, mobilePageData{
		SubName:  subName,
		Token:    token,
		Platform: uaMobilePlatform(ua),
		InWeChat: strings.Contains(strings.ToLower(ua), "micromessenger"),
	})
}

// mobileEnrollPage 是扫码后浏览器看到的登记页。纯内联、无外部资源,手机弱网下也能秒开。
// 流程:读取 UA Client Hints 里的机型 → POST report 完成认领 → 按平台给出一键导入按钮。
var mobileEnrollPage = template.Must(template.New("mobile-enroll").Parse(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>手机订阅登记</title>
<style>
body{margin:0;font:15px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;background:#0f172a;color:#e2e8f0}
main{max-width:420px;margin:0 auto;padding:28px 20px}
h1{font-size:20px;margin:0 0 4px}.muted{color:#94a3b8;font-size:13px}
.card{background:#1e293b;border-radius:14px;padding:16px;margin:16px 0}
.btn{display:block;width:100%;box-sizing:border-box;margin:10px 0;padding:13px;border:0;border-radius:10px;background:#2563eb;color:#fff;font-size:15px;text-align:center;text-decoration:none}
.btn.alt{background:#334155}.err{color:#fca5a5}.ok{color:#86efac}
</style></head><body><main>
{{if .Error}}
<h1>无法使用此链接</h1><p class="err">{{.Error}}</p>
{{else}}
<h1>{{.SubName}}</h1><p class="muted">手机专属订阅 · 扫码即登记</p>
{{if .InWeChat}}<div class="card err">微信内无法直接拉起代理客户端：你可以直接点下方「复制订阅链接」粘贴进客户端导入，或点右上角「…」在系统浏览器打开后一键拉起。</div>{{end}}
{{if not .Platform}}
<div class="card err">请用手机扫描面板上的二维码打开此页面，电脑浏览器打开不会登记设备。</div>
{{else}}
<div class="card" id="status">正在识别手机信息…</div>
<div id="apps" hidden></div>
<button class="btn alt" id="copy" hidden>复制订阅链接</button>
<p class="muted">导入后客户端会按自身类型自动获取对应格式的订阅；此链接仅属于这台手机，请勿转发。</p>
{{end}}
{{end}}
</main>
{{if and (not .Error) .Platform}}
<script>
(function(){
  var token = {{.Token}}, name = {{.SubName}}, platform = {{.Platform}};
  var base = location.origin + "/api/mobile/sub/" + encodeURIComponent(token);
  var enc = encodeURIComponent;
  // 各客户端的一键导入 scheme;订阅地址不带 t 参数,由服务端按客户端 UA 自动选择格式。
  var apps = {
    android: [
      ["v2rayNG", "v2rayng://install-sub?url=" + enc(base) + "#" + enc(name)],
      ["Clash Meta / FlClash", "clash://install-config?url=" + enc(base) + "&name=" + enc(name)],
      ["V2Box", "v2box://install-sub?url=" + enc(base) + "&name=" + enc(name)],
      ["sing-box", "sing-box://import-remote-profile?url=" + enc(base) + "#" + enc(name)]
    ],
    harmonyos: [
      ["Clash Meta / FlClash", "clash://install-config?url=" + enc(base) + "&name=" + enc(name)],
      ["v2rayNG", "v2rayng://install-sub?url=" + enc(base) + "#" + enc(name)],
      ["V2Box", "v2box://install-sub?url=" + enc(base) + "&name=" + enc(name)],
      ["sing-box", "sing-box://import-remote-profile?url=" + enc(base) + "#" + enc(name)]
    ],
    ios: [
      ["Shadowrocket", "shadowrocket://add/sub://" + btoa(base) + "?remark=" + enc(name)],
      ["V2Box", "v2box://install-sub?url=" + enc(base) + "&name=" + enc(name)],
      ["Stash", "stash://install-config?url=" + enc(base) + "&name=" + enc(name)],
      ["Loon", "loon://import?sub=" + enc(base) + "&name=" + enc(name)],
      ["Surge", "surge:///install-config?url=" + enc(base)]
    ]
  }[platform] || [];
  var status = document.getElementById("status");
  function showApps(){
    var box = document.getElementById("apps");
    apps.forEach(function(a){
      var link = document.createElement("a");
      link.className = "btn"; link.href = a[1]; link.textContent = "导入到 " + a[0];
      box.appendChild(link);
    });
    box.hidden = false;
    var copy = document.getElementById("copy");
    copy.hidden = false;
    copy.onclick = function(){
      var text = base + "#" + enc(name);
      (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject()).then(
        function(){ copy.textContent = "已复制"; },
        function(){ window.prompt("复制订阅链接", text); });
    };
  }
  // 采集浏览器在不弹任何授权框的前提下能给出的全部设备信号。
  // 每一项单独 try:某个 API 不存在或抛错只丢这一项,不影响整体上报;
  // 异步项(UA-CH、电量)加超时,避免个别浏览器挂起导致登记卡住。
  function safe(fn, fallback){ try { var v = fn(); return v === undefined ? fallback : v; } catch (e) { return fallback; } }
  function withTimeout(p, ms){
    return Promise.race([p, new Promise(function(res){ setTimeout(function(){ res(null); }, ms); })]).catch(function(){ return null; });
  }
  function gpuName(){
    var c = document.createElement("canvas");
    var gl = c.getContext("webgl") || c.getContext("experimental-webgl");
    if (!gl) return "";
    var ext = gl.getExtension("WEBGL_debug_renderer_info");
    return String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER) || "");
  }
  function collect(){
    var uad = navigator.userAgentData;
    var hints = uad && uad.getHighEntropyValues
      ? withTimeout(uad.getHighEntropyValues(["model", "platformVersion", "architecture", "bitness"]), 1500)
      : Promise.resolve(null);
    var battery = navigator.getBattery ? withTimeout(navigator.getBattery(), 1000) : Promise.resolve(null);
    return Promise.all([hints, battery]).then(function(r){
      var h = r[0] || {}, b = r[1];
      var conn = navigator.connection || {};
      return {
        model: h.model || "",
        platformVersion: h.platformVersion || "",
        arch: h.architecture || "",
        bitness: h.bitness || "",
        screen: screen.width + "x" + screen.height + "@" + (window.devicePixelRatio || 1),
        cpuCores: safe(function(){ return navigator.hardwareConcurrency; }, 0) || 0,
        memoryGB: safe(function(){ return navigator.deviceMemory; }, 0) || 0,
        gpu: safe(gpuName, ""),
        touchPoints: safe(function(){ return navigator.maxTouchPoints; }, 0) || 0,
        colorDepth: safe(function(){ return screen.colorDepth; }, 0) || 0,
        language: safe(function(){ return navigator.language; }, ""),
        timezone: safe(function(){ return Intl.DateTimeFormat().resolvedOptions().timeZone; }, ""),
        darkMode: safe(function(){ return window.matchMedia("(prefers-color-scheme: dark)").matches; }, null),
        network: conn.type && conn.type !== "unknown" ? conn.type : (conn.effectiveType || ""),
        battery: b && typeof b.level === "number" ? b.level : null,
        charging: b && typeof b.charging === "boolean" ? b.charging : null
      };
    });
  }
  collect().then(function(info){
    return fetch(base + "/report", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(info)});
  }).then(function(res){
    return res.json().catch(function(){ return {}; }).then(function(data){ return {res: res, data: data}; });
  }).then(function(r){
    if (!r.res.ok) { status.className = "card err"; status.textContent = (r.data && r.data.error) || "登记失败"; return; }
    var d = r.data.device || {};
    status.className = "card ok";
    status.textContent = "已登记：" + (d.product || d.label || "手机") + "，可以导入客户端了";
    showApps();
  }).catch(function(){
    status.className = "card err"; status.textContent = "网络异常，请刷新重试";
  });
})();
</script>
{{end}}
</body></html>`))
