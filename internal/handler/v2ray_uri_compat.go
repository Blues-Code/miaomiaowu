package handler

import (
	"encoding/base64"
	"fmt"
	"net"
	"net/url"
	"strconv"
	"strings"
	"sync"

	"github.com/MMWOrg/mmwX-plugins/proxyparser/substore"
)

// prepareV2RayProxiesForModernXray clones Clash proxies before v2ray/URI output and
// replaces legacy `skip-cert-verify: true` + mismatched fake SNIs (which fail under
// Xray-core v26+ / V2Box 10.x because `allowInsecure` was removed) with the server's
// CA-verified certificate hostname discovered dynamically via probePeerTLSHint.
// For genuinely self-signed certs, it returns a host:port -> SHA-256 pin map so
// normalizeV2RayURIPayload can attach Xray's `pcs` parameter.
func prepareV2RayProxiesForModernXray(proxies []substore.Proxy) ([]substore.Proxy, map[string]string) {
	if len(proxies) == 0 {
		return proxies, nil
	}
	// Flat URI lists (trojan://, vless://) cannot express Clash dialer-proxy chains.
	// When non-chained relays exist, drop dialer-proxy landing duplicates so plain URI
	// clients don't receive dozens of dead direct-to-landing timeout entries.
	hasNonChained := false
	for _, p := range proxies {
		if strings.TrimSpace(asString(p["dialer-proxy"])) == "" {
			hasNonChained = true
			break
		}
	}
	cloned := make([]substore.Proxy, 0, len(proxies))
	type probeKey struct {
		server string
		port   int
		sni    string
	}
	toProbe := make(map[probeKey]struct{})
	for _, p := range proxies {
		if hasNonChained && strings.TrimSpace(asString(p["dialer-proxy"])) != "" {
			continue
		}
		cp := make(substore.Proxy, len(p))
		for k, v := range p {
			cp[k] = v
		}
		cloned = append(cloned, cp)

		if !asBool(cp["skip-cert-verify"]) {
			continue
		}
		ptype := strings.ToLower(strings.TrimSpace(asString(cp["type"])))
		if ptype != "trojan" && ptype != "vless" && ptype != "vmess" {
			continue
		}
		if ptype != "trojan" && !asBool(cp["tls"]) {
			continue
		}
		srv := strings.TrimSpace(asString(cp["server"]))
		port := asInt(cp["port"])
		if srv == "" || port <= 0 {
			continue
		}
		sni := strings.TrimSpace(asString(cp["servername"]))
		if sni == "" {
			sni = strings.TrimSpace(asString(cp["sni"]))
		}
		toProbe[probeKey{server: srv, port: port, sni: sni}] = struct{}{}
	}
	if len(toProbe) == 0 {
		return cloned, nil
	}

	var (
		wg                sync.WaitGroup
		mu                sync.Mutex
		hints             = make(map[probeKey]tlsPeerHint, len(toProbe))
		sniFallbackVerify = make(map[string]string)
	)
	for pk := range toProbe {
		wg.Add(1)
		go func(k probeKey) {
			defer wg.Done()
			h := probePeerTLSHint(k.server, k.port, k.sni)
			mu.Lock()
			hints[k] = h
			if k.sni != "" && h.verifyByName != "" && sniFallbackVerify[k.sni] == "" {
				sniFallbackVerify[k.sni] = h.verifyByName
			}
			mu.Unlock()
		}(pk)
	}
	wg.Wait()

	pinByHostPort := make(map[string]string)
	for _, cp := range cloned {
		if !asBool(cp["skip-cert-verify"]) {
			continue
		}
		ptype := strings.ToLower(strings.TrimSpace(asString(cp["type"])))
		if ptype != "trojan" && ptype != "vless" && ptype != "vmess" {
			continue
		}
		if ptype != "trojan" && !asBool(cp["tls"]) {
			continue
		}
		srv := strings.TrimSpace(asString(cp["server"]))
		port := asInt(cp["port"])
		if srv == "" || port <= 0 {
			continue
		}
		sni := strings.TrimSpace(asString(cp["servername"]))
		if sni == "" {
			sni = strings.TrimSpace(asString(cp["sni"]))
		}
		h := hints[probeKey{server: srv, port: port, sni: sni}]
		verifyName := h.verifyByName
		if verifyName == "" && sni != "" {
			verifyName = sniFallbackVerify[sni]
		}
		if verifyName != "" {
			// Server holds a valid public-CA cert for verifyName; use it as SNI and
			// drop skip-cert-verify so Xray v26+ / V2Box passes strict TLS verification.
			if _, hasSNI := cp["sni"]; hasSNI || ptype == "trojan" {
				cp["sni"] = verifyName
			}
			if _, hasServerName := cp["servername"]; hasServerName || ptype != "trojan" {
				cp["servername"] = verifyName
			}
			cp["skip-cert-verify"] = false
		} else if h.pinnedSHA256 != "" {
			pinByHostPort[net.JoinHostPort(srv, strconv.Itoa(port))] = h.pinnedSHA256
		}
	}
	return cloned, pinByHostPort
}

func decodeBase64Flexible(s string) (string, bool) {
	trimmed := strings.TrimSpace(s)
	if trimmed == "" {
		return "", false
	}
	for _, enc := range []*base64.Encoding{
		base64.StdEncoding,
		base64.RawStdEncoding,
		base64.URLEncoding,
		base64.RawURLEncoding,
	} {
		if b, err := enc.DecodeString(trimmed); err == nil {
			return string(b), true
		}
	}
	return "", false
}

// normalizeV2RayURIPayload ensures emitted trojan:// and vless:// share links comply with
// modern Xray-core v26+ clients (V2Box 10.x, v2rayNG, Happ):
//   - trojan:// always includes `security=tls` (and `pcs=<sha256>` if self-signed)
//   - vless:// always includes `encryption=none` and strips non-standard `packetEncoding`
func normalizeV2RayURIPayload(raw string, isBase64 bool, pinByHostPort map[string]string) string {
	text := raw
	if isBase64 {
		dec, ok := decodeBase64Flexible(raw)
		if !ok {
			return raw
		}
		text = dec
	}
	lines := strings.Split(text, "\n")
	changed := false
	for i, line := range lines {
		clean := strings.TrimRight(line, "\r")
		fixed := normalizeSingleV2RayURI(clean, pinByHostPort)
		if fixed != clean {
			changed = true
			lines[i] = fixed
		}
	}
	if !changed {
		return raw
	}
	joined := strings.Join(lines, "\n")
	if isBase64 {
		return base64.StdEncoding.EncodeToString([]byte(joined))
	}
	return joined
}

func normalizeSingleV2RayURI(line string, pinByHostPort map[string]string) string {
	trimmed := strings.TrimSpace(line)
	lower := strings.ToLower(trimmed)
	isTrojan := strings.HasPrefix(lower, "trojan://")
	isVLESS := strings.HasPrefix(lower, "vless://")
	if !isTrojan && !isVLESS {
		return line
	}

	// Split #fragment verbatim so URL-encoded emojis / Chinese node names are never re-escaped.
	basePart, rawFrag, hasFrag := strings.Cut(trimmed, "#")
	u, err := url.Parse(basePart)
	if err != nil {
		return line
	}
	q := u.Query()
	modified := false

	if isTrojan {
		if strings.TrimSpace(q.Get("security")) == "" {
			q.Set("security", "tls")
			modified = true
		}
	}
	if isVLESS {
		if strings.TrimSpace(q.Get("encryption")) == "" {
			q.Set("encryption", "none")
			modified = true
		}
		if q.Has("packetEncoding") {
			q.Del("packetEncoding")
			modified = true
		}
	}
	if len(pinByHostPort) > 0 && (q.Get("allowInsecure") == "1" || strings.EqualFold(q.Get("allowInsecure"), "true")) {
		hostPort := u.Host
		if _, _, splitErr := net.SplitHostPort(hostPort); splitErr != nil && u.Hostname() != "" {
			hostPort = net.JoinHostPort(u.Hostname(), "443")
		}
		if pin := pinByHostPort[hostPort]; pin != "" && q.Get("pcs") == "" {
			q.Set("pcs", pin)
			modified = true
		}
	}
	if !modified {
		return line
	}
	u.RawQuery = q.Encode()
	out := u.String()
	if hasFrag {
		out = fmt.Sprintf("%s#%s", out, rawFrag)
	}
	return out
}
