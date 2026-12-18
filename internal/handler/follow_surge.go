package handler

import (
	"fmt"
	"strings"
	"unicode"

	"github.com/MMWOrg/mmwX-plugins/proxyparser/substore"
	"github.com/google/uuid"
	"gopkg.in/yaml.v3"
)

// The bundled generic converter drops VLESS and rewrites dangling rules
// to DIRECT. For managed Surge 6 profiles only emit the pinned WS/TLS pair.
func surgeChain(pinned []byte) ([]byte, error) {
	var c substore.ClashConfig
	if yaml.Unmarshal(pinned, &c) != nil {
		return nil, errNoRoute
	}
	var name string
	for _, g := range c.ProxyGroups {
		if g.Name == "SmartRealm" && len(g.Proxies) == 1 {
			name = g.Proxies[0]
		}
	}
	hop := "Hop · " + strings.TrimSuffix(name, " → SmartRealm")
	var entry, end substore.Proxy
	for _, p := range c.Proxies {
		switch p["name"] {
		case hop:
			if entry != nil {
				return nil, errNoRoute
			}
			entry = p
		case name:
			end = p
		}
	}
	if entry == nil || end == nil || end["dialer-proxy"] != hop || end["type"] != "vless" || end["network"] != "ws" || end["tls"] != true || end["skip-cert-verify"] == true || end["reality-opts"] != nil || end["flow"] != nil {
		return nil, errNoRoute
	}
	ws, _ := end["ws-opts"].(map[string]any)
	path, _ := ws["path"].(string)
	headers, _ := ws["headers"].(map[string]any)
	host := substore.GetString(headers, "Host")
	if host == "" {
		host = substore.GetString(headers, "host")
	}
	server := substore.GetString(end, "server")
	sni := substore.GetString(end, "servername")
	if sni == "" {
		sni = substore.GetString(end, "sni")
	}
	id := substore.GetString(end, "uuid")
	port := substore.GetInt(end, "port")
	if uuid.Validate(id) != nil || port < 1 || port > 65535 || server == "" || !strings.HasPrefix(path, "/") || len(headers) > 1 || (len(headers) == 1 && host == "") || ws["v2ray-http-upgrade"] == true {
		return nil, errNoRoute
	}
	for _, value := range []string{name, hop, server, sni, path, host} {
		if strings.ContainsAny(value, ",;\"|#") || strings.IndexFunc(value, unicode.IsControl) >= 0 {
			return nil, errNoRoute
		}
	}
	line, err := substore.NewSurgeProducer().ProduceOne(entry, "", &substore.ProduceOptions{})
	entryName, _, ok := strings.Cut(line, "=")
	if err != nil || !ok || strings.TrimSpace(entryName) != hop || strings.ContainsAny(line, "\r\n") {
		return nil, errNoRoute
	}
	general, err := substore.ConvertClashToSurgeConfig(&c, nil)
	if err != nil {
		return nil, err
	}
	rules, err := substore.ConvertClashRulesToSurgeFormat(c.Rules, c.RuleProviders)
	if err != nil || len(rules) != len(c.Rules) || len(rules) == 0 || strings.ReplaceAll(rules[len(rules)-1], " ", "") != "FINAL,SmartRealm" {
		return nil, errNoRoute
	}
	var out strings.Builder
	fmt.Fprintf(&out, "%s\n\n[Proxy]\n%s\n%s = vless, %s, %d, username=%s, ws=true, ws-path=%s, tls=true, underlying-proxy=%s", general, line, name, server, port, id, path, hop)
	if host != "" {
		fmt.Fprintf(&out, ", ws-headers=Host:\"%s\"", host)
	}
	if sni != "" {
		fmt.Fprintf(&out, ", sni=%s", sni)
	}
	fmt.Fprintf(&out, "\n\n[Proxy Group]\nSmartRealm = select, %s\n\n[Rule]\n%s\n", name, strings.Join(rules, "\n"))
	return []byte(out.String()), nil
}
