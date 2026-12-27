package handler

import (
	"encoding/base64"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/MMWOrg/mmwX-plugins/proxyparser/substore"
)

func TestPrepareV2RayProxiesForModernXray_RewritesVerifiedSNI(t *testing.T) {
	// Seed cache so unit test runs offline with zero external network calls.
	cacheKey := "198.51.100.10:4007|baidu.com"
	tlsPeerCacheMu.Lock()
	tlsPeerCache[cacheKey] = tlsPeerHint{
		verifyByName: "a.example-tls.test",
		pinnedSHA256: "deadbeef",
		expiresAt:    time.Now().Add(time.Hour),
	}
	tlsPeerCacheMu.Unlock()
	t.Cleanup(func() {
		tlsPeerCacheMu.Lock()
		delete(tlsPeerCache, cacheKey)
		tlsPeerCacheMu.Unlock()
	})

	orig := substore.Proxy{
		"name":             "Relay-HK-01",
		"type":             "trojan",
		"server":           "198.51.100.10",
		"port":             4007,
		"password":         "secret",
		"sni":              "baidu.com",
		"skip-cert-verify": true,
	}
	chained := substore.Proxy{
		"name":         "Relay-HK-01 → SmartRealm",
		"type":         "vless",
		"server":       "192.0.2.10",
		"port":         443,
		"dialer-proxy": "Relay-HK-01",
	}
	out, pins := prepareV2RayProxiesForModernXray([]substore.Proxy{orig, chained})
	if len(out) != 1 {
		t.Fatalf("len(out)=%d want 1 (dialer-proxy duplicate should be omitted for flat URI)", len(out))
	}
	if orig["sni"] != "baidu.com" || orig["skip-cert-verify"] != true {
		t.Fatalf("caller proxy map was mutated: %+v", orig)
	}
	if out[0]["sni"] != "a.example-tls.test" {
		t.Fatalf("sni=%v want a.example-tls.test", out[0]["sni"])
	}
	if out[0]["skip-cert-verify"] != false {
		t.Fatalf("skip-cert-verify=%v want false", out[0]["skip-cert-verify"])
	}
	if len(pins) != 0 {
		t.Fatalf("CA-verified cert should not emit self-signed pin: %+v", pins)
	}
}

func TestNormalizeV2RayURIPayload_TrojanAndVLESS(t *testing.T) {
	lines := strings.Join([]string{
		"trojan://pass@198.51.100.10:4007?sni=a.example-tls.test#WgetCloud-%F0%9F%87%AD%F0%9F%87%B0%20%E9%A6%99%E6%B8%AF",
		"trojan://pass@198.51.100.20:443?allowInsecure=1&sni=self.local#SelfSigned",
		"vless://11111111-2222-3333-4444-555555555555@198.51.100.30:443?flow=xtls-rprx-vision&fp=chrome&packetEncoding=none&pbk=abc&security=reality&sid=1234&sni=example.com&type=tcp#JMS-Node",
	}, "\n")
	rawB64 := base64.StdEncoding.EncodeToString([]byte(lines))

	gotB64 := normalizeV2RayURIPayload(rawB64, true, map[string]string{
		"198.51.100.20:443": "0123456789abcdef",
	})
	dec, err := base64.StdEncoding.DecodeString(gotB64)
	if err != nil {
		t.Fatalf("decode failed: %v", err)
	}
	gotLines := strings.Split(string(dec), "\n")
	if len(gotLines) != 3 {
		t.Fatalf("want 3 lines, got %d: %q", len(gotLines), string(dec))
	}

	// 1. CA-verified Trojan: security=tls added, emoji fragment preserved verbatim
	if !strings.HasSuffix(gotLines[0], "#WgetCloud-%F0%9F%87%AD%F0%9F%87%B0%20%E9%A6%99%E6%B8%AF") {
		t.Fatalf("trojan fragment mangled: %s", gotLines[0])
	}
	u0, _ := url.Parse(strings.Split(gotLines[0], "#")[0])
	if u0.Query().Get("security") != "tls" || u0.Query().Get("sni") != "a.example-tls.test" {
		t.Fatalf("trojan query wrong: %s", gotLines[0])
	}

	// 2. Self-signed Trojan: security=tls + pcs=<sha256>
	u1, _ := url.Parse(strings.Split(gotLines[1], "#")[0])
	if u1.Query().Get("security") != "tls" || u1.Query().Get("pcs") != "0123456789abcdef" {
		t.Fatalf("self-signed trojan query wrong: %s", gotLines[1])
	}

	// 3. VLESS Reality: encryption=none added, packetEncoding removed
	u2, _ := url.Parse(strings.Split(gotLines[2], "#")[0])
	if u2.Query().Get("encryption") != "none" {
		t.Fatalf("vless missing encryption=none: %s", gotLines[2])
	}
	if u2.Query().Has("packetEncoding") {
		t.Fatalf("vless still has packetEncoding: %s", gotLines[2])
	}
}
