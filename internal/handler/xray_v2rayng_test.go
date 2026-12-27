package handler

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestWantsSmartRealmV2rayNGXray(t *testing.T) {
	reqNG := httptest.NewRequest(http.MethodGet, "/sub?t=auto", nil)
	reqNG.Header.Set("User-Agent", "v2rayNG/1.9.10")
	if !wantsSmartRealmV2rayNGXray(reqNG, "smartrealm-wei.yaml", "v2ray") {
		t.Fatalf("expected v2rayNG UA + smartrealm file to enable full Xray JSON")
	}

	reqV2Box := httptest.NewRequest(http.MethodGet, "/sub?t=auto", nil)
	reqV2Box.Header.Set("User-Agent", "V2Box 10.2.0/iOS 27.2.1")
	if !wantsSmartRealmV2rayNGXray(reqV2Box, "smartrealm-lei.yaml", "v2ray") {
		t.Fatalf("expected V2Box UA + smartrealm file to enable full Xray JSON")
	}

	reqExplicit := httptest.NewRequest(http.MethodGet, "/sub?t=v2rayng", nil)
	if !wantsSmartRealmV2rayNGXray(reqExplicit, "smartrealm-wei.yaml", "v2rayng") {
		t.Fatalf("expected explicit ?t=v2rayng + smartrealm file to enable full Xray JSON")
	}

	reqOther := httptest.NewRequest(http.MethodGet, "/sub?t=v2ray", nil)
	reqOther.Header.Set("User-Agent", "Happ/3.26.1")
	if wantsSmartRealmV2rayNGXray(reqOther, "smartrealm-wei.yaml", "v2ray") {
		t.Fatalf("did not expect Happ UA to use v2rayNG Xray JSON")
	}

	if wantsSmartRealmV2rayNGXray(reqNG, "plain-airport.yaml", "v2ray") {
		t.Fatalf("did not expect non-smartrealm file to use SmartRealm Xray JSON")
	}
}

func TestBuildSmartRealmXrayJSON(t *testing.T) {
	sampleYAML := []byte(`
proxies:
  - name: "Hop · HK 01"
    type: trojan
    server: 106.55.225.245
    port: 4005
    password: secret-trojan-password
    sni: baidu.com
    skip-cert-verify: true
    udp: true
  - name: "Hop · JMS-c38s2"
    type: vless
    server: 176.122.166.48
    port: 443
    uuid: 11111111-2222-3333-4444-555555555555
    flow: xtls-rprx-vision
    network: tcp
    tls: true
    servername: portal.citygrainla.com
    client-fingerprint: chrome
    reality-opts:
      public-key: pubkey123
      short-id: 051f20c2
  - name: "Hop · JMS-c38s1"
    type: ss
    server: 65.49.193.211
    port: 22816
    cipher: aes-256-gcm
    password: ss-password
  - name: "HK 01 → SmartRealm"
    type: vless
    server: 198.51.100.10
    port: 443
    uuid: aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee
    network: ws
    tls: true
    servername: example.test
    alpn: [http/1.1]
    dialer-proxy: "Hop · HK 01"
    ws-opts:
      path: /proxy/test
      headers:
        Host: example.test
  - name: "JMS-c38s2 → SmartRealm"
    type: vless
    server: 198.51.100.10
    port: 443
    uuid: aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee
    network: ws
    tls: true
    servername: example.test
    alpn: [http/1.1]
    dialer-proxy: "Hop · JMS-c38s2"
    ws-opts:
      path: /proxy/test
      headers:
        Host: example.test
rules:
  - DOMAIN,api.ipify.org,SmartRealm
  - DOMAIN-SUFFIX,openai.com,SmartRealm
  - PROCESS-PATH,/Applications/DBeaver.app/Contents/MacOS/dbeaver,DIRECT
  - AND,((NETWORK,UDP),(DST-PORT,443)),REJECT
  - GEOSITE,cn,DIRECT
  - GEOIP,cn,DIRECT
  - MATCH,SmartRealm
`)

	raw, err := buildSmartRealmXrayJSON(sampleYAML, "SmartRealm · Wei")
	if err != nil {
		t.Fatalf("buildSmartRealmXrayJSON failed: %v", err)
	}

	var parsed map[string]interface{}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("invalid json: %v", err)
	}
	if parsed["remarks"] != "SmartRealm · Wei" {
		t.Fatalf("unexpected remarks: %v", parsed["remarks"])
	}

	obs := parsed["burstObservatory"].(map[string]interface{})
	sel := obs["subjectSelector"].([]interface{})
	if len(sel) != 1 || sel[0] != "sr-" {
		t.Fatalf("unexpected burstObservatory selector: %v", sel)
	}

	outbounds := parsed["outbounds"].([]interface{})
	// 2 sr + 3 hop + direct + block + dns-out = 8
	if len(outbounds) != 8 {
		t.Fatalf("expected 8 outbounds, got %d", len(outbounds))
	}
	firstOB := outbounds[0].(map[string]interface{})
	if firstOB["tag"] != "sr-0" {
		t.Fatalf("expected first outbound sr-0, got %v", firstOB["tag"])
	}
	sockopt := firstOB["streamSettings"].(map[string]interface{})["sockopt"].(map[string]interface{})
	if sockopt["dialerProxy"] != "hop-0" {
		t.Fatalf("expected dialerProxy hop-0, got %v", sockopt["dialerProxy"])
	}

	routing := parsed["routing"].(map[string]interface{})
	balancers := routing["balancers"].([]interface{})
	if len(balancers) != 1 {
		t.Fatalf("expected 1 balancer, got %d", len(balancers))
	}
	bal := balancers[0].(map[string]interface{})
	strat := bal["strategy"].(map[string]interface{})
	if strat["type"] != "leastPing" {
		t.Fatalf("expected leastPing strategy, got %v", strat["type"])
	}

	// Explicit preferredNode moves JMS-c38s2 → SmartRealm to sr-0 (hop-1)
	rawPref, err := buildSmartRealmXrayJSON(sampleYAML, "SmartRealm · Wei", "JMS-c38s2 → SmartRealm")
	if err != nil {
		t.Fatalf("buildSmartRealmXrayJSON(pref) failed: %v", err)
	}
	var parsedPref map[string]interface{}
	if err := json.Unmarshal(rawPref, &parsedPref); err != nil {
		t.Fatalf("invalid json: %v", err)
	}
	prefOB0 := parsedPref["outbounds"].([]interface{})[0].(map[string]interface{})
	prefDialer := prefOB0["streamSettings"].(map[string]interface{})["sockopt"].(map[string]interface{})["dialerProxy"]
	if prefDialer != "hop-1" {
		t.Fatalf("expected preferredNode to place hop-1 at sr-0, got %v", prefDialer)
	}
}
