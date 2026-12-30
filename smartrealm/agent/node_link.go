package main

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"strconv"
	"strings"

	"go.yaml.in/yaml/v3"
)

// 把节点分享链接转换成 mihomo 的节点配置。
//
// 只转换认识的参数；遇到会改变连接方式、但这里不支持的写法直接报错，不能生成一个看着正常却连不上的节点。
// 转换结果最终由内核校验（configuration test），这里只保证字段含义正确。

// proxyNode 是一个节点的配置，键名与 mihomo 的 proxies 条目一致。
type proxyNode map[string]any

func (n proxyNode) str(key string) string { s, _ := n[key].(string); return s }

// put 只在值非空时写入，生成的配置里不留空字段。
func (n proxyNode) put(key string, v any) {
	switch x := v.(type) {
	case string:
		if x == "" {
			return
		}
	case bool:
		if !x {
			return
		}
	case []string:
		if len(x) == 0 {
			return
		}
	case map[string]any:
		if len(x) == 0 {
			return
		}
	}
	n[key] = v
}

// nodeLinkParsers 按链接类型分派。
var nodeLinkParsers = map[string]func(string) (proxyNode, error){
	"ss": parseSSLink, "vmess": parseVMessLink, "vless": parseVLESSLink, "trojan": parseTrojanLink,
	"hysteria2": parseHysteria2Link, "hy2": parseHysteria2Link, "tuic": parseTUICLink, "anytls": parseAnyTLSLink,
	"socks": parsePlainProxyLink, "socks5": parsePlainProxyLink, "http": parsePlainProxyLink, "https": parsePlainProxyLink,
}

// parseNodes 解析用户粘贴的内容：每行一条分享链接，或一段 YAML 节点配置。
func parseNodes(text string) ([]proxyNode, error) {
	text = strings.TrimSpace(text)
	if text == "" {
		return nil, errors.New("请粘贴节点分享链接")
	}
	first, _, _ := strings.Cut(text, "\n")
	if !strings.Contains(first, "://") || strings.HasPrefix(text, "-") || strings.HasPrefix(text, "{") {
		return parseYAMLNodes(text)
	}
	var out []proxyNode
	for i, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		scheme, _, ok := strings.Cut(line, "://")
		parse := nodeLinkParsers[strings.ToLower(scheme)]
		if !ok || parse == nil {
			return nil, fmt.Errorf("第 %d 行：不认识的链接，支持 ss、vmess、vless、trojan、hysteria2、tuic、anytls、socks5、http", i+1)
		}
		n, err := parse(line)
		if err != nil {
			return nil, fmt.Errorf("第 %d 行：%w", i+1, err)
		}
		out = append(out, n)
	}
	return out, nil
}

// parseYAMLNodes 接受单个节点、节点列表，或带 proxies: 的整段配置。
func parseYAMLNodes(text string) ([]proxyNode, error) {
	var wrap struct {
		Proxies []proxyNode `yaml:"proxies"`
	}
	if yaml.Unmarshal([]byte(text), &wrap) == nil && len(wrap.Proxies) > 0 {
		return wrap.Proxies, nil
	}
	var list []proxyNode
	if yaml.Unmarshal([]byte(text), &list) == nil && len(list) > 0 {
		return list, nil
	}
	var one proxyNode
	if yaml.Unmarshal([]byte(text), &one) == nil && one.str("type") != "" {
		return []proxyNode{one}, nil
	}
	return nil, errors.New("看不懂这段内容。请粘贴节点分享链接（每行一条），或 Clash 格式的节点配置")
}

// decodeLinkBase64 兼容标准与 URL 两种字母表、有无补位。
func decodeLinkBase64(s string) (string, bool) {
	s = strings.NewReplacer("-", "+", "_", "/").Replace(strings.TrimRight(strings.TrimSpace(s), "="))
	b, err := base64.RawStdEncoding.DecodeString(s)
	return string(b), err == nil
}

func parsePortValue(v string) (int, error) {
	p, err := strconv.Atoi(v)
	if err != nil || p < 1 || p > 65535 {
		return 0, errors.New("端口不正确")
	}
	return p, nil
}

// linkBase 解析 scheme://user@host:port?query#name 形式的公共部分。
func linkBase(link, kind string) (*url.URL, proxyNode, error) {
	u, err := url.Parse(link)
	if err != nil || u.Hostname() == "" {
		return nil, nil, errors.New("链接不完整或格式不正确")
	}
	port, err := parsePortValue(u.Port())
	if err != nil {
		return nil, nil, err
	}
	return u, proxyNode{"type": kind, "name": linkName(u.Fragment, u.Hostname(), port), "server": u.Hostname(), "port": port, "udp": true}, nil
}

func linkName(name, host string, port int) string {
	if name = strings.TrimSpace(name); name != "" {
		return name
	}
	return net.JoinHostPort(host, strconv.Itoa(port))
}

func queryTrue(q url.Values, keys ...string) bool {
	for _, k := range keys {
		if v := strings.ToLower(q.Get(k)); v == "1" || v == "true" {
			return true
		}
	}
	return false
}

func splitList(v string) []string {
	var out []string
	for _, s := range strings.Split(v, ",") {
		if s = strings.TrimSpace(s); s != "" {
			out = append(out, s)
		}
	}
	return out
}

func firstNonEmpty(list ...string) string {
	for _, s := range list {
		if s != "" {
			return s
		}
	}
	return ""
}

func parseSSLink(link string) (proxyNode, error) {
	body := link[len("ss://"):]
	if at := strings.IndexAny(body, "@"); at < 0 { // 旧格式：整段 base64
		main, frag, _ := strings.Cut(body, "#")
		main, query, _ := strings.Cut(main, "?")
		dec, ok := decodeLinkBase64(strings.TrimSuffix(main, "/"))
		cred, addr, found := cutLast(dec, "@")
		if !ok || !found {
			return nil, errors.New("ss 链接内容无法识别")
		}
		body = base64.RawURLEncoding.EncodeToString([]byte(cred)) + "@" + addr + "?" + query + "#" + frag
	}
	u, n, err := linkBase("ss://"+body, "ss")
	if err != nil {
		return nil, err
	}
	method, pass := u.User.Username(), ""
	if p, set := u.User.Password(); set {
		pass = p // 新版加密方式直接写明文
	} else if dec, ok := decodeLinkBase64(method); ok {
		method, pass, _ = strings.Cut(dec, ":")
	}
	if method == "" || pass == "" {
		return nil, errors.New("ss 链接缺少加密方式或密码")
	}
	n["cipher"], n["password"] = method, pass
	return n, applySSPlugin(n, u.Query().Get("plugin"))
}

func cutLast(s, sep string) (string, string, bool) {
	if i := strings.LastIndex(s, sep); i >= 0 {
		return s[:i], s[i+len(sep):], true
	}
	return s, "", false
}

// applySSPlugin 转换 SIP003 插件参数，例如 obfs-local;obfs=http;obfs-host=example.com。
func applySSPlugin(n proxyNode, plugin string) error {
	if plugin == "" {
		return nil
	}
	parts := strings.Split(plugin, ";")
	opt := map[string]string{}
	for _, p := range parts[1:] {
		k, v, _ := strings.Cut(p, "=")
		opt[k] = v
	}
	opts := proxyNode{}
	switch parts[0] {
	case "obfs-local", "simple-obfs", "obfs":
		n["plugin"] = "obfs"
		opts.put("mode", opt["obfs"])
		opts.put("host", opt["obfs-host"])
	case "v2ray-plugin":
		if m := opt["mode"]; m != "" && m != "websocket" {
			return errors.New("v2ray-plugin 只支持 websocket 模式")
		}
		n["plugin"] = "v2ray-plugin"
		opts["mode"] = "websocket"
		_, tls := opt["tls"]
		opts.put("tls", tls)
		opts.put("host", opt["host"])
		opts.put("path", opt["path"])
	default:
		return fmt.Errorf("不支持 ss 插件 %s", parts[0])
	}
	n["plugin-opts"] = map[string]any(opts)
	return nil
}

// linkTransport 是各协议共用的传输层参数。
type linkTransport struct{ network, host, path, service string }

// apply 写入 mihomo 的传输层字段；不支持的传输方式报错。
func (t linkTransport) apply(n proxyNode) error {
	ws := func(upgrade bool) {
		n["network"] = "ws"
		opts := proxyNode{}
		opts.put("path", firstNonEmpty(t.path, "/"))
		if t.host != "" {
			opts["headers"] = map[string]any{"Host": t.host}
		}
		opts.put("v2ray-http-upgrade", upgrade)
		n["ws-opts"] = map[string]any(opts)
	}
	switch strings.ToLower(t.network) {
	case "", "tcp", "raw":
	case "ws", "websocket":
		ws(false)
	case "httpupgrade":
		ws(true)
	case "grpc", "gun":
		n["network"] = "grpc"
		n["grpc-opts"] = map[string]any{"grpc-service-name": t.service}
	case "h2":
		n["network"] = "h2"
		opts := proxyNode{}
		opts.put("host", splitList(t.host))
		opts.put("path", firstNonEmpty(t.path, "/"))
		n["h2-opts"] = map[string]any(opts)
	case "xhttp":
		n["network"] = "xhttp"
		opts := proxyNode{}
		opts.put("host", t.host)
		opts.put("path", firstNonEmpty(t.path, "/"))
		n["xhttp-opts"] = map[string]any(opts)
	default:
		return fmt.Errorf("不支持传输方式 %s", t.network)
	}
	return nil
}

func queryTransport(q url.Values) linkTransport {
	return linkTransport{network: q.Get("type"), host: q.Get("host"), path: q.Get("path"), service: q.Get("serviceName")}
}

func parseVMessLink(link string) (proxyNode, error) {
	dec, ok := decodeLinkBase64(link[len("vmess://"):])
	var raw map[string]any
	if !ok || json.Unmarshal([]byte(dec), &raw) != nil {
		return nil, errors.New("vmess 链接内容无法识别")
	}
	v := func(k string) string { // 端口等字段有的写成数字，有的写成字符串
		if x, has := raw[k]; has && x != nil {
			return strings.TrimSpace(fmt.Sprint(x))
		}
		return ""
	}
	port, err := parsePortValue(v("port"))
	if err != nil {
		return nil, err
	}
	if v("add") == "" || v("id") == "" {
		return nil, errors.New("vmess 链接缺少服务器地址或用户 ID")
	}
	if t := v("type"); t != "" && t != "none" && firstNonEmpty(v("net"), "tcp") == "tcp" {
		return nil, fmt.Errorf("不支持 vmess 的 %s 伪装", t)
	}
	aid, _ := strconv.Atoi(v("aid"))
	n := proxyNode{"type": "vmess", "name": linkName(v("ps"), v("add"), port), "server": v("add"), "port": port, "udp": true,
		"uuid": v("id"), "alterId": aid, "cipher": firstNonEmpty(v("scy"), "auto")}
	n.put("tls", v("tls") == "tls")
	n.put("servername", v("sni"))
	n.put("alpn", splitList(v("alpn")))
	n.put("client-fingerprint", v("fp"))
	return n, linkTransport{network: v("net"), host: v("host"), path: v("path"), service: v("path")}.apply(n)
}

// applyReality 写入 REALITY 参数。
func applyReality(n proxyNode, q url.Values) error {
	if q.Get("pbk") == "" {
		return errors.New("REALITY 节点缺少公钥（pbk）")
	}
	opts := proxyNode{"public-key": q.Get("pbk")}
	opts.put("short-id", q.Get("sid"))
	n["reality-opts"] = map[string]any(opts)
	n.put("client-fingerprint", firstNonEmpty(q.Get("fp"), "chrome")) // REALITY 必须有指纹
	return nil
}

func parseVLESSLink(link string) (proxyNode, error) {
	u, n, err := linkBase(link, "vless")
	if err != nil {
		return nil, err
	}
	if n["uuid"] = u.User.Username(); n["uuid"] == "" {
		return nil, errors.New("vless 链接缺少用户 ID")
	}
	q := u.Query()
	n.put("flow", q.Get("flow"))
	if e := q.Get("encryption"); e != "none" {
		n.put("encryption", e)
	}
	switch sec := q.Get("security"); sec {
	case "", "none":
	case "tls", "reality":
		n["tls"] = true
		n.put("servername", firstNonEmpty(q.Get("sni"), q.Get("peer")))
		n.put("alpn", splitList(q.Get("alpn")))
		n.put("client-fingerprint", q.Get("fp"))
		n.put("skip-cert-verify", queryTrue(q, "allowInsecure", "insecure"))
		if sec == "reality" {
			if err := applyReality(n, q); err != nil {
				return nil, err
			}
		}
	default:
		return nil, fmt.Errorf("不支持加密方式 %s", sec)
	}
	return n, queryTransport(q).apply(n)
}

// passwordNode 解析“密码@服务器”一类、始终使用 TLS 的协议。
func passwordNode(link, kind string) (url.Values, proxyNode, error) {
	u, n, err := linkBase(link, kind)
	if err != nil {
		return nil, nil, err
	}
	pass := u.User.Username()
	if p, set := u.User.Password(); set { // 密码里允许有冒号
		pass += ":" + p
	}
	if pass == "" {
		return nil, nil, errors.New("链接缺少密码")
	}
	n["password"] = pass
	q := u.Query()
	n.put("sni", firstNonEmpty(q.Get("sni"), q.Get("peer")))
	n.put("alpn", splitList(q.Get("alpn")))
	n.put("skip-cert-verify", queryTrue(q, "allowInsecure", "insecure", "allow_insecure"))
	return q, n, nil
}

func parseTrojanLink(link string) (proxyNode, error) {
	q, n, err := passwordNode(link, "trojan")
	if err != nil {
		return nil, err
	}
	n.put("client-fingerprint", q.Get("fp"))
	if q.Get("security") == "reality" {
		if err := applyReality(n, q); err != nil {
			return nil, err
		}
	}
	return n, queryTransport(q).apply(n)
}

func parseHysteria2Link(link string) (proxyNode, error) {
	q, n, err := passwordNode(link, "hysteria2")
	if err != nil {
		return nil, err
	}
	n.put("obfs", q.Get("obfs"))
	n.put("obfs-password", q.Get("obfs-password"))
	n.put("fingerprint", q.Get("pinSHA256"))
	n.put("ports", q.Get("mport"))
	return n, nil
}

func parseAnyTLSLink(link string) (proxyNode, error) {
	q, n, err := passwordNode(link, "anytls")
	if err != nil {
		return nil, err
	}
	n.put("client-fingerprint", q.Get("fp"))
	return n, nil
}

func parseTUICLink(link string) (proxyNode, error) {
	u, n, err := linkBase(link, "tuic")
	if err != nil {
		return nil, err
	}
	pass, _ := u.User.Password()
	if u.User.Username() == "" || pass == "" {
		return nil, errors.New("tuic 链接缺少用户 ID 或密码")
	}
	q := u.Query()
	n["uuid"], n["password"] = u.User.Username(), pass
	n.put("sni", q.Get("sni"))
	n.put("alpn", splitList(q.Get("alpn")))
	n.put("congestion-controller", q.Get("congestion_control"))
	n.put("udp-relay-mode", q.Get("udp_relay_mode"))
	n.put("skip-cert-verify", queryTrue(q, "allow_insecure", "insecure", "allowInsecure"))
	return n, nil
}

// parsePlainProxyLink 解析 socks5:// 和 http(s):// 代理地址。带路径的 http 链接是订阅地址，不是节点。
func parsePlainProxyLink(link string) (proxyNode, error) {
	scheme, _, _ := strings.Cut(strings.ToLower(link), "://")
	kind := "socks5"
	if strings.HasPrefix(scheme, "http") {
		kind = "http"
	}
	u, n, err := linkBase(link, kind)
	if kind == "http" && (err != nil || strings.Trim(u.Path, "/") != "" || u.RawQuery != "") {
		return nil, errors.New("这像是订阅地址，请用「导入外部订阅」；代理节点要写成 http://用户名:密码@服务器:端口")
	}
	if err != nil {
		return nil, err
	}
	user := u.User.Username()
	pass, set := u.User.Password()
	if !set && user != "" { // 有的客户端把“用户名:密码”整体做 base64
		if dec, ok := decodeLinkBase64(user); ok && strings.Contains(dec, ":") {
			user, pass, _ = strings.Cut(dec, ":")
		}
	}
	n.put("username", user)
	n.put("password", pass)
	n.put("tls", scheme == "https")
	if kind == "http" {
		delete(n, "udp") // HTTP 代理不能转发 UDP
	}
	return n, nil
}
