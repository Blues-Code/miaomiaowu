package handler

import (
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"gopkg.in/yaml.v3"
)

type tlsPeerHint struct {
	verifyByName string
	pinnedSHA256 string
	expiresAt    time.Time
}

var (
	tlsPeerCacheMu sync.RWMutex
	tlsPeerCache   = map[string]tlsPeerHint{}
)

func probePeerTLSHint(server string, port int, sni string) tlsPeerHint {
	key := fmt.Sprintf("%s:%d|%s", server, port, sni)
	now := time.Now()
	tlsPeerCacheMu.RLock()
	if cached, ok := tlsPeerCache[key]; ok && now.Before(cached.expiresAt) {
		tlsPeerCacheMu.RUnlock()
		return cached
	}
	tlsPeerCacheMu.RUnlock()

	hint := tlsPeerHint{expiresAt: now.Add(2 * time.Minute)}
	dialer := &net.Dialer{Timeout: 2 * time.Second}
	addr := net.JoinHostPort(server, strconv.Itoa(port))
	serverName := sni
	if serverName == "" {
		serverName = server
	}
	conn, err := tls.DialWithDialer(dialer, "tcp", addr, &tls.Config{
		ServerName:         serverName,
		InsecureSkipVerify: true,
	})
	if err == nil {
		defer conn.Close()
		certs := conn.ConnectionState().PeerCertificates
		if len(certs) > 0 {
			leaf := certs[0]
			sum := sha256.Sum256(leaf.Raw)
			hint.pinnedSHA256 = hex.EncodeToString(sum[:])

			// Check if leaf is valid under system roots for its own DNSName / CN
			// so Xray can verify by name across future Let's Encrypt renewals.
			var cand string
			if len(leaf.DNSNames) > 0 {
				cand = leaf.DNSNames[0]
			} else if leaf.Subject.CommonName != "" {
				cand = leaf.Subject.CommonName
			}
			if strings.HasPrefix(cand, "*.") {
				cand = "a." + strings.TrimPrefix(cand, "*.")
			}
			if cand != "" {
				inters := x509.NewCertPool()
				for _, ic := range certs[1:] {
					inters.AddCert(ic)
				}
				if _, vErr := leaf.Verify(x509.VerifyOptions{
					DNSName:       cand,
					Intermediates: inters,
				}); vErr == nil {
					hint.verifyByName = cand
				}
			}
			hint.expiresAt = now.Add(6 * time.Hour)
		}
	}

	tlsPeerCacheMu.Lock()
	tlsPeerCache[key] = hint
	tlsPeerCacheMu.Unlock()
	return hint
}

// wantsSmartRealmV2rayNGXray returns true when a SmartRealm subscription should
// be served as a full Xray-core JSON profile tailored for Android v2rayNG.
// This unlocks full 2-hop fixed exit (sockopt.dialerProxy) + automatic leastPing
// failover (burstObservatory + balancer) + SmartRealm split routing directly in v2rayNG.
func isV2rayXrayClient(r *http.Request, clientType string) bool {
	if strings.EqualFold(clientType, "v2rayng") || strings.EqualFold(clientType, "v2rayn") || strings.EqualFold(clientType, "v2box") {
		return true
	}
	ua := strings.ToLower(r.Header.Get("User-Agent"))
	// Android v2rayNG and iOS V2Box both run Xray-core v26+ and support full Xray JSON
	// subscriptions with 2-hop dialerProxy fixed exit + burstObservatory leastPing + live 204 ping.
	if strings.Contains(ua, "v2rayng") || strings.Contains(ua, "v2box") {
		return true
	}
	// Desktop v2rayN uses Mihomo core for Clash YAML (needed by SmartRealm Agent);
	// only serve Xray JSON to desktop v2rayN when explicitly requested via t=v2ray.
	if strings.EqualFold(clientType, "v2ray") {
		return strings.Contains(ua, "v2rayn")
	}
	return false
}

func wantsSmartRealmV2rayNGXray(r *http.Request, filename, clientType string) bool {
	if !strings.HasPrefix(filename, "smartrealm-") {
		return false
	}
	return isV2rayXrayClient(r, clientType)
}

// detectMobileAutoClient inspects User-Agent to identify mobile VPN clients for
// zero-config auto-discovery in Monitor Center. Returns (platform, client, label).
func detectMobileAutoClient(ua string) (string, string, string) {
	low := strings.ToLower(strings.TrimSpace(ua))
	if low == "" {
		return "", "", ""
	}
	switch {
	case strings.Contains(low, "v2rayng"):
		return "android", "v2rayng", "Android · v2rayNG"
	case strings.Contains(low, "clashmetaforandroid") || strings.Contains(low, "cmfa"):
		return "android", "clash", "Android · Clash Meta"
	case strings.Contains(low, "flclash") && strings.Contains(low, "android"):
		return "android", "clash", "Android · FlClash"
	case strings.Contains(low, "surfboard"):
		return "android", "surfboard", "Android · Surfboard"
	case strings.Contains(low, "sfa/"):
		return "android", "sing-box", "Android · sing-box"
	case strings.Contains(low, "shadowrocket"):
		return "ios", "shadowrocket", "iPhone · Shadowrocket"
	case strings.Contains(low, "stash"):
		return "ios", "stash", "iPhone · Stash"
	case strings.Contains(low, "loon"):
		return "ios", "loon", "iPhone · Loon"
	case strings.Contains(low, "surge ios") || (strings.Contains(low, "surge") && !strings.Contains(low, "mac")):
		return "ios", "surge", "iPhone · Surge"
	case strings.Contains(low, "quantumult"):
		return "ios", "qx", "iPhone · QuantumultX"
	case strings.Contains(low, "egern"):
		return "ios", "egern", "iPhone · Egern"
	case strings.Contains(low, "sfi/"):
		return "ios", "sing-box", "iPhone · sing-box"
	case strings.Contains(low, "v2box"):
		switch {
		case strings.Contains(low, "ios") || strings.Contains(low, "iphone") || strings.Contains(low, "ipad"):
			return "ios", "v2box", "iPhone · V2Box"
		case strings.Contains(low, "openharmony") || strings.Contains(low, "harmonyos"):
			return "harmonyos", "v2box", "HarmonyOS · V2Box"
		case strings.Contains(low, "android"):
			return "android", "v2box", "Android · V2Box"
		default:
			return "", "v2box", "V2Box"
		}
	default:
		return "", "", ""
	}
}

func asString(v interface{}) string {
	switch x := v.(type) {
	case string:
		return x
	case int:
		return strconv.Itoa(x)
	case int64:
		return strconv.FormatInt(x, 10)
	case float64:
		return strconv.FormatInt(int64(x), 10)
	case bool:
		if x {
			return "true"
		}
		return "false"
	default:
		if v == nil {
			return ""
		}
		return fmt.Sprint(v)
	}
}

func asInt(v interface{}) int {
	switch x := v.(type) {
	case int:
		return x
	case int64:
		return int(x)
	case float64:
		return int(x)
	case string:
		n, _ := strconv.Atoi(strings.TrimSpace(x))
		return n
	default:
		return 0
	}
}

func asBool(v interface{}) bool {
	switch x := v.(type) {
	case bool:
		return x
	case string:
		return strings.EqualFold(strings.TrimSpace(x), "true") || x == "1"
	case int:
		return x != 0
	default:
		return false
	}
}

func asStringSlice(v interface{}) []string {
	arr, ok := v.([]interface{})
	if !ok {
		if ss, ok2 := v.([]string); ok2 {
			return ss
		}
		return nil
	}
	out := make([]string, 0, len(arr))
	for _, item := range arr {
		s := strings.TrimSpace(asString(item))
		if s != "" {
			out = append(out, s)
		}
	}
	return out
}

func asMap(v interface{}) map[string]interface{} {
	m, _ := v.(map[string]interface{})
	return m
}

func clashProxyToXrayOutbound(p map[string]interface{}, tag, dialerProxyTag string, sniFallbackVerify map[string]string) (map[string]interface{}, bool) {
	ptype := strings.ToLower(strings.TrimSpace(asString(p["type"])))
	server := strings.TrimSpace(asString(p["server"]))
	port := asInt(p["port"])
	if server == "" || port <= 0 {
		return nil, false
	}

	var settings map[string]interface{}
	defaultTLS := false

	switch ptype {
	case "vless":
		uuid := strings.TrimSpace(asString(p["uuid"]))
		if uuid == "" {
			return nil, false
		}
		enc := strings.TrimSpace(asString(p["encryption"]))
		if enc == "" {
			enc = "none"
		}
		user := map[string]interface{}{
			"id":         uuid,
			"encryption": enc,
		}
		if flow := strings.TrimSpace(asString(p["flow"])); flow != "" {
			user["flow"] = flow
		}
		settings = map[string]interface{}{
			"vnext": []interface{}{
				map[string]interface{}{
					"address": server,
					"port":    port,
					"users":   []interface{}{user},
				},
			},
		}
	case "trojan":
		pwd := asString(p["password"])
		if pwd == "" {
			return nil, false
		}
		defaultTLS = true
		settings = map[string]interface{}{
			"servers": []interface{}{
				map[string]interface{}{
					"address":  server,
					"port":     port,
					"password": pwd,
				},
			},
		}
	case "ss", "shadowsocks":
		cipher := strings.TrimSpace(asString(p["cipher"]))
		pwd := asString(p["password"])
		if cipher == "" || pwd == "" {
			return nil, false
		}
		ptype = "shadowsocks"
		settings = map[string]interface{}{
			"servers": []interface{}{
				map[string]interface{}{
					"address":  server,
					"port":     port,
					"method":   cipher,
					"password": pwd,
				},
			},
		}
	case "vmess":
		uuid := strings.TrimSpace(asString(p["uuid"]))
		if uuid == "" {
			return nil, false
		}
		sec := strings.TrimSpace(asString(p["cipher"]))
		if sec == "" {
			sec = "auto"
		}
		settings = map[string]interface{}{
			"vnext": []interface{}{
				map[string]interface{}{
					"address": server,
					"port":    port,
					"users": []interface{}{
						map[string]interface{}{
							"id":       uuid,
							"alterId":  asInt(p["alterId"]),
							"security": sec,
						},
					},
				},
			},
		}
	default:
		return nil, false
	}

	netType := strings.ToLower(strings.TrimSpace(asString(p["network"])))
	if netType == "" {
		netType = "tcp"
	}
	stream := map[string]interface{}{
		"network": netType,
	}

	// Transport options
	if netType == "ws" {
		wsOpts := asMap(p["ws-opts"])
		wsSet := map[string]interface{}{}
		if path := asString(wsOpts["path"]); path != "" {
			wsSet["path"] = path
		}
		if hdrs := asMap(wsOpts["headers"]); len(hdrs) > 0 {
			hMap := map[string]string{}
			for k, v := range hdrs {
				sv := strings.TrimSpace(asString(v))
				if sv == "" {
					continue
				}
				if strings.EqualFold(k, "host") {
					wsSet["host"] = sv
				} else {
					hMap[k] = sv
				}
			}
			if len(hMap) > 0 {
				wsSet["headers"] = hMap
			}
		}
		stream["wsSettings"] = wsSet
	} else if netType == "grpc" {
		grpcOpts := asMap(p["grpc-opts"])
		grpcSet := map[string]interface{}{}
		if sn := asString(grpcOpts["grpc-service-name"]); sn != "" {
			grpcSet["serviceName"] = sn
		}
		stream["grpcSettings"] = grpcSet
	}

	// Security (Reality vs TLS)
	realityOpts := asMap(p["reality-opts"])
	sni := strings.TrimSpace(asString(p["servername"]))
	if sni == "" {
		sni = strings.TrimSpace(asString(p["sni"]))
	}
	fp := strings.TrimSpace(asString(p["client-fingerprint"]))

	if len(realityOpts) > 0 && asString(realityOpts["public-key"]) != "" {
		stream["security"] = "reality"
		rSet := map[string]interface{}{
			"publicKey": asString(realityOpts["public-key"]),
			"shortId":   asString(realityOpts["short-id"]),
		}
		if sni != "" {
			rSet["serverName"] = sni
		}
		if fp != "" {
			rSet["fingerprint"] = fp
		} else {
			rSet["fingerprint"] = "chrome"
		}
		stream["realitySettings"] = rSet
	} else if asBool(p["tls"]) || defaultTLS {
		stream["security"] = "tls"
		tSet := map[string]interface{}{}
		if sni != "" {
			tSet["serverName"] = sni
		}
		if asBool(p["skip-cert-verify"]) {
			// Xray 26+ removed allowInsecure; inspect peer cert dynamically to use its
			// real CA-verified hostname as serverName (zero SNI mismatch, zero allowInsecure)
			// or pinnedPeerCertSha256 for self-signed certs.
			hint := probePeerTLSHint(server, port, sni)
			verifyName := hint.verifyByName
			if verifyName == "" && sni != "" {
				verifyName = sniFallbackVerify[sni]
			}
			if verifyName != "" {
				tSet["serverName"] = verifyName
			} else if hint.pinnedSHA256 != "" {
				tSet["pinnedPeerCertSha256"] = hint.pinnedSHA256
			}
		}
		if alpn := asStringSlice(p["alpn"]); len(alpn) > 0 {
			tSet["alpn"] = alpn
		}
		if fp != "" {
			tSet["fingerprint"] = fp
		}
		stream["tlsSettings"] = tSet
	} else {
		stream["security"] = "none"
	}

	// Chain through Hop outbound via Xray native sockopt.dialerProxy
	if dialerProxyTag != "" {
		stream["sockopt"] = map[string]interface{}{
			"dialerProxy": dialerProxyTag,
			"tcpNoDelay":  true,
		}
	}

	return map[string]interface{}{
		"tag":            tag,
		"protocol":       ptype,
		"settings":       settings,
		"streamSettings": stream,
	}, true
}

func mapClashTargetToXray(target string) (outboundTag string, balancerTag string) {
	t := strings.TrimSpace(target)
	switch strings.ToUpper(t) {
	case "DIRECT":
		return "direct", ""
	case "REJECT", "REJECT-DROP", "BLOCK":
		return "block", ""
	default:
		return "", "smartrealm-auto"
	}
}

func convertClashRulesToXray(rawRules []interface{}) []map[string]interface{} {
	rules := []map[string]interface{}{
		// Intercept Android TUN UDP:53 DNS into Xray's split DNS engine
		{
			"type":        "field",
			"inboundTag":  []string{"socks"},
			"port":        "53",
			"network":     "udp",
			"outboundTag": "dns-out",
		},
		// Domestic DNS direct, Global DNS via SmartRealm 2-hop exit
		{
			"type":        "field",
			"ip":          []string{"223.5.5.5/32", "119.29.29.29/32"},
			"port":        "53",
			"outboundTag": "direct",
		},
		{
			"type":        "field",
			"ip":          []string{"1.1.1.1/32", "8.8.8.8/32"},
			"port":        "53",
			"balancerTag": "smartrealm-auto",
		},
	}

	type batchKey struct {
		kind     string // "domain" or "ip"
		outbound string
		balancer string
	}
	var curKey batchKey
	var curItems []string
	flush := func() {
		if len(curItems) == 0 {
			return
		}
		rule := map[string]interface{}{
			"type": "field",
		}
		if curKey.kind == "domain" {
			rule["domain"] = curItems
		} else {
			rule["ip"] = curItems
		}
		if curKey.outbound != "" {
			rule["outboundTag"] = curKey.outbound
		} else {
			rule["balancerTag"] = curKey.balancer
		}
		rules = append(rules, rule)
		curItems = nil
		curKey = batchKey{}
	}
	pushItem := func(kind, item, outTag, balTag string) {
		k := batchKey{kind: kind, outbound: outTag, balancer: balTag}
		if curKey != k {
			flush()
			curKey = k
		}
		curItems = append(curItems, item)
	}

	hasMatch := false
	for _, rAny := range rawRules {
		line := strings.TrimSpace(asString(rAny))
		if line == "" {
			continue
		}
		// Special-case Clash QUIC block: AND,((NETWORK,UDP),(DST-PORT,443)),REJECT
		upper := strings.ToUpper(line)
		if strings.HasPrefix(upper, "AND,") && strings.Contains(upper, "UDP") && strings.Contains(upper, "443") && strings.HasSuffix(upper, ",REJECT") {
			flush()
			rules = append(rules, map[string]interface{}{
				"type":        "field",
				"network":     "udp",
				"port":        "443",
				"outboundTag": "block",
			})
			continue
		}

		parts := strings.Split(line, ",")
		if len(parts) < 2 {
			continue
		}
		rType := strings.ToUpper(strings.TrimSpace(parts[0]))
		switch rType {
		case "DOMAIN":
			if len(parts) < 3 {
				continue
			}
			outTag, balTag := mapClashTargetToXray(parts[2])
			pushItem("domain", "full:"+strings.TrimSpace(parts[1]), outTag, balTag)
		case "DOMAIN-SUFFIX":
			if len(parts) < 3 {
				continue
			}
			outTag, balTag := mapClashTargetToXray(parts[2])
			pushItem("domain", "domain:"+strings.TrimSpace(parts[1]), outTag, balTag)
		case "DOMAIN-KEYWORD":
			if len(parts) < 3 {
				continue
			}
			outTag, balTag := mapClashTargetToXray(parts[2])
			pushItem("domain", "keyword:"+strings.TrimSpace(parts[1]), outTag, balTag)
		case "GEOSITE":
			if len(parts) < 3 {
				continue
			}
			outTag, balTag := mapClashTargetToXray(parts[2])
			val := strings.ToLower(strings.TrimSpace(parts[1]))
			// Clash uses "private", Xray geosite also has "private"
			pushItem("domain", "geosite:"+val, outTag, balTag)
		case "IP-CIDR", "IP-CIDR6":
			if len(parts) < 3 {
				continue
			}
			outTag, balTag := mapClashTargetToXray(parts[2])
			pushItem("ip", strings.TrimSpace(parts[1]), outTag, balTag)
		case "GEOIP":
			if len(parts) < 3 {
				continue
			}
			outTag, balTag := mapClashTargetToXray(parts[2])
			val := strings.ToLower(strings.TrimSpace(parts[1]))
			pushItem("ip", "geoip:"+val, outTag, balTag)
		case "MATCH":
			flush()
			outTag, balTag := mapClashTargetToXray(parts[1])
			mRule := map[string]interface{}{
				"type":    "field",
				"network": "tcp,udp",
			}
			if outTag != "" {
				mRule["outboundTag"] = outTag
			} else {
				mRule["balancerTag"] = balTag
			}
			rules = append(rules, mRule)
			hasMatch = true
		case "PROCESS-PATH", "PROCESS-NAME":
			// Desktop-only rule; skipped cleanly on Android v2rayNG
			continue
		}
	}
	flush()

	if !hasMatch {
		rules = append(rules, map[string]interface{}{
			"type":        "field",
			"network":     "tcp,udp",
			"balancerTag": "smartrealm-auto",
		})
	}
	return rules
}

// scoreFallbackPriority ranks chained SmartRealm outbounds so sr-0 (used as
// balancer.fallbackTag during the first ~2s before burstObservatory completes)
// is always the live #1 recommended node or a top-tier Asia node rather than a
// flaky/high-latency relay.
func scoreFallbackPriority(name, preferredNode string) int {
	n := strings.TrimSpace(name)
	if preferredNode != "" && strings.EqualFold(n, strings.TrimSpace(preferredNode)) {
		return 1000
	}
	lower := strings.ToLower(n)
	score := 0
	if strings.Contains(lower, "wgetcloud") {
		score += 200
	}
	if strings.Contains(n, "香港") || strings.Contains(lower, "hk") {
		score += 100
	} else if strings.Contains(n, "日本") || strings.Contains(n, "新加坡") || strings.Contains(lower, "jp") || strings.Contains(lower, "sg") {
		score += 70
	} else if strings.Contains(n, "台湾") || strings.Contains(lower, "tw") {
		score += 50
	}
	if strings.Contains(lower, "jms") {
		score -= 50
	}
	return score
}

// buildSmartRealmXrayJSON converts a validated SmartRealm Clash YAML subscription
// (with 2-hop dialer-proxy proxies and SmartRealm routing rules) into a full
// Xray-core JSON profile ready for direct subscription import in Android v2rayNG.
func buildSmartRealmXrayJSON(clashYAML []byte, displayName string, preferredNode ...string) ([]byte, error) {
	pref := ""
	if len(preferredNode) > 0 {
		pref = strings.TrimSpace(preferredNode[0])
	}
	probeDestination := "https://www.gstatic.com/generate_204"
	if len(preferredNode) > 1 && strings.TrimSpace(preferredNode[1]) != "" {
		probeDestination = strings.TrimSpace(preferredNode[1])
	}
	var rootNode yaml.Node
	if err := yaml.Unmarshal(clashYAML, &rootNode); err != nil {
		return nil, fmt.Errorf("parse clash yaml: %w", err)
	}
	cfg, err := yamlNodeToMap(&rootNode)
	if err != nil {
		return nil, fmt.Errorf("decode clash yaml: %w", err)
	}
	proxiesRaw, ok := cfg["proxies"].([]interface{})
	if !ok || len(proxiesRaw) == 0 {
		return nil, fmt.Errorf("no proxies in clash yaml")
	}

	var hopProxies []map[string]interface{}
	var chainedProxies []map[string]interface{}
	for _, pAny := range proxiesRaw {
		pm := asMap(pAny)
		if pm == nil {
			continue
		}
		if strings.TrimSpace(asString(pm["dialer-proxy"])) != "" {
			chainedProxies = append(chainedProxies, pm)
		} else {
			hopProxies = append(hopProxies, pm)
		}
	}

	// Sort chainedProxies by priority so sr-0 (fallbackTag) is always the #1 live
	// recommended / top Asia relay, and cap large pools to 8 diverse relays (avoiding
	// burst rate-limiting on shared relay IPs and staying well within iOS 50MB NE RAM).
	const maxChainedRelays = 8
	if len(chainedProxies) > 1 {
		type scoredChain struct {
			p     map[string]interface{}
			score int
			idx   int
		}
		scored := make([]scoredChain, len(chainedProxies))
		for i, cp := range chainedProxies {
			scored[i] = scoredChain{p: cp, score: scoreFallbackPriority(asString(cp["name"]), pref), idx: i}
		}
		sort.SliceStable(scored, func(i, j int) bool {
			if scored[i].score != scored[j].score {
				return scored[i].score > scored[j].score
			}
			return scored[i].idx < scored[j].idx
		})
		if len(scored) > maxChainedRelays {
			// Pick up to 6 top primary relays + up to 2 backup provider relays (e.g. JMS) for diversity.
			selected := make([]map[string]interface{}, 0, maxChainedRelays)
			var backups []map[string]interface{}
			for _, sc := range scored {
				nameLow := strings.ToLower(asString(sc.p["name"]))
				if strings.Contains(nameLow, "jms") {
					if len(backups) < 2 {
						backups = append(backups, sc.p)
					}
					continue
				}
				if len(selected) < maxChainedRelays-2 {
					selected = append(selected, sc.p)
				}
			}
			selected = append(selected, backups...)
			// Fill any remaining slots if fewer than 2 backups existed.
			if len(selected) < maxChainedRelays {
				used := make(map[string]bool, len(selected))
				for _, p := range selected {
					used[asString(p["name"])] = true
				}
				for _, sc := range scored {
					if len(selected) >= maxChainedRelays {
						break
					}
					nm := asString(sc.p["name"])
					if !used[nm] {
						used[nm] = true
						selected = append(selected, sc.p)
					}
				}
			}
			chainedProxies = selected
			// Keep only hops referenced by the capped chainedProxies to minimize mobile memory & probes.
			needHops := make(map[string]bool, len(chainedProxies))
			for _, cp := range chainedProxies {
				needHops[strings.TrimSpace(asString(cp["dialer-proxy"]))] = true
			}
			filteredHops := make([]map[string]interface{}, 0, len(chainedProxies))
			for _, hp := range hopProxies {
				if needHops[strings.TrimSpace(asString(hp["name"]))] {
					filteredHops = append(filteredHops, hp)
				}
			}
			if len(filteredHops) > 0 {
				hopProxies = filteredHops
			}
		} else {
			for i, sc := range scored {
				chainedProxies[i] = sc.p
			}
		}
	}

	// Pre-warm TLS peer hints concurrently for skip-cert-verify hops so the
	// first cold pull finishes within ~1-2s instead of probing sequentially.
	var wg sync.WaitGroup
	var sniMu sync.Mutex
	sniFallbackVerify := make(map[string]string)
	seenProbe := make(map[string]struct{})
	for _, hp := range hopProxies {
		if !asBool(hp["skip-cert-verify"]) {
			continue
		}
		srv := strings.TrimSpace(asString(hp["server"]))
		port := asInt(hp["port"])
		if srv == "" || port <= 0 {
			continue
		}
		sni := strings.TrimSpace(asString(hp["servername"]))
		if sni == "" {
			sni = strings.TrimSpace(asString(hp["sni"]))
		}
		k := fmt.Sprintf("%s:%d|%s", srv, port, sni)
		if _, dup := seenProbe[k]; dup {
			continue
		}
		seenProbe[k] = struct{}{}
		wg.Add(1)
		go func(s string, p int, sn string) {
			defer wg.Done()
			h := probePeerTLSHint(s, p, sn)
			if sn != "" && h.verifyByName != "" {
				sniMu.Lock()
				if sniFallbackVerify[sn] == "" {
					sniFallbackVerify[sn] = h.verifyByName
				}
				sniMu.Unlock()
			}
		}(srv, port, sni)
	}
	wg.Wait()

	hopTagByName := make(map[string]string, len(hopProxies))
	hopOutbounds := make([]map[string]interface{}, 0, len(hopProxies))
	for _, hp := range hopProxies {
		name := strings.TrimSpace(asString(hp["name"]))
		tag := fmt.Sprintf("hop-%d", len(hopOutbounds))
		ob, ok := clashProxyToXrayOutbound(hp, tag, "", sniFallbackVerify)
		if !ok {
			continue
		}
		if name != "" {
			hopTagByName[name] = tag
		}
		hopOutbounds = append(hopOutbounds, ob)
	}

	srOutbounds := make([]map[string]interface{}, 0, len(chainedProxies))
	for _, cp := range chainedProxies {
		dpName := strings.TrimSpace(asString(cp["dialer-proxy"]))
		hopTag, found := hopTagByName[dpName]
		if !found {
			continue
		}
		tag := fmt.Sprintf("sr-%d", len(srOutbounds))
		ob, ok := clashProxyToXrayOutbound(cp, tag, hopTag, sniFallbackVerify)
		if !ok {
			continue
		}
		srOutbounds = append(srOutbounds, ob)
	}

	// Fallback if subscription has no 2-hop chained proxies (e.g. direct pool)
	outbounds := make([]map[string]interface{}, 0, len(srOutbounds)+len(hopOutbounds)+3)
	subjectPrefix := "sr-"
	fallbackTag := "sr-0"
	if len(srOutbounds) > 0 {
		outbounds = append(outbounds, srOutbounds...)
		outbounds = append(outbounds, hopOutbounds...)
	} else if len(hopOutbounds) > 0 {
		subjectPrefix = "hop-"
		fallbackTag = "hop-0"
		outbounds = append(outbounds, hopOutbounds...)
	} else {
		return nil, fmt.Errorf("no supported xray outbounds built")
	}

	outbounds = append(outbounds,
		map[string]interface{}{
			"tag":      "direct",
			"protocol": "freedom",
			"settings": map[string]interface{}{},
			"streamSettings": map[string]interface{}{
				"sockopt": map[string]interface{}{
					"domainStrategy": "UseIP",
				},
			},
		},
		map[string]interface{}{
			"tag":      "block",
			"protocol": "blackhole",
			"settings": map[string]interface{}{
				"response": map[string]interface{}{
					"type": "http",
				},
			},
		},
		map[string]interface{}{
			"tag":      "dns-out",
			"protocol": "dns",
		},
	)

	remarks := strings.TrimSpace(displayName)
	if remarks == "" {
		remarks = "SmartRealm"
	}

	rawRules, _ := cfg["rules"].([]interface{})
	xrayRules := convertClashRulesToXray(rawRules)

	xrayCfg := map[string]interface{}{
		"remarks": remarks,
		"log": map[string]interface{}{
			"loglevel": "warning",
		},
		"inbounds": []interface{}{
			map[string]interface{}{
				"tag":      "socks",
				"listen":   "127.0.0.1",
				"port":     10808,
				"protocol": "socks",
				"settings": map[string]interface{}{
					"auth":      "noauth",
					"udp":       true,
					"userLevel": 8,
				},
				"sniffing": map[string]interface{}{
					"enabled":      true,
					"destOverride": []string{"http", "tls", "quic"},
					"routeOnly":    false,
				},
			},
			map[string]interface{}{
				"tag":      "http",
				"listen":   "127.0.0.1",
				"port":     10809,
				"protocol": "http",
				"settings": map[string]interface{}{
					"userLevel": 8,
				},
			},
		},
		"dns": map[string]interface{}{
			"servers": []interface{}{
				map[string]interface{}{
					"address":      "223.5.5.5",
					"port":         53,
					"domains":      []string{"geosite:cn", "geosite:private"},
					"expectIPs":    []string{"geoip:cn"},
					"skipFallback": true,
				},
				"1.1.1.1",
				"8.8.8.8",
			},
			"queryStrategy": "UseIPv4",
		},
		"outbounds": outbounds,
		"burstObservatory": map[string]interface{}{
			"subjectSelector": []string{subjectPrefix},
			"pingConfig": map[string]interface{}{
				"destination":  probeDestination,
				"connectivity": "",
				"interval":     "60s",
				"sampling":     2,
				"timeout":      "6s",
			},
		},
		"routing": map[string]interface{}{
			"domainStrategy": "IPIfNonMatch",
			"balancers": []interface{}{
				map[string]interface{}{
					"tag":         "smartrealm-auto",
					"selector":    []string{subjectPrefix},
					"fallbackTag": fallbackTag,
					"strategy": map[string]interface{}{
						"type": "leastPing",
					},
				},
			},
			"rules": xrayRules,
		},
	}

	return json.MarshalIndent(xrayCfg, "", "  ")
}
