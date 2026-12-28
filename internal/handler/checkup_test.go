package handler

import (
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
)

func TestCheckupPublicIPAndProxyValidation(t *testing.T) {
	// CGNAT (SmartRealm/Tailscale Mesh), loopback, RFC1918, link-local must all be rejected
	for _, nonPub := range []string{"127.0.0.1", "10.0.0.1", "172.16.5.1", "192.168.1.1", "100.64.0.4", "100.127.255.254", "169.254.1.1", "0.0.0.0", "::1"} {
		if isPublicRoutableIP(net.ParseIP(nonPub)) {
			t.Fatalf("expected %s to be rejected as non-public", nonPub)
		}
	}
	for _, pub := range []string{"1.1.1.1", "8.8.8.8", "100.63.0.1", "172.32.0.1"} {
		if !isPublicRoutableIP(net.ParseIP(pub)) {
			t.Fatalf("expected %s to be accepted as public", pub)
		}
	}

	// Spoofed forwarded header from an untrusted public RemoteAddr must be ignored
	reqUntrusted := httptest.NewRequest(http.MethodGet, "/api/checkup/whoami", nil)
	reqUntrusted.RemoteAddr = "203.0.113.55:12345"
	reqUntrusted.Header.Set("CF-Connecting-IP", "1.1.1.1")
	if got := clientRemoteIP(reqUntrusted); got != "203.0.113.55" {
		t.Fatalf("expected untrusted proxy header ignored, got %s", got)
	}

	// Forwarded header from loopback/Docker reverse proxy is trusted
	reqTrusted := httptest.NewRequest(http.MethodGet, "/api/checkup/whoami", nil)
	reqTrusted.RemoteAddr = "172.18.0.1:45678"
	reqTrusted.Header.Set("CF-Connecting-IP", "198.51.100.22")
	if got := clientRemoteIP(reqTrusted); got != "198.51.100.22" {
		t.Fatalf("expected trusted proxy header honored, got %s", got)
	}
}

func TestCheckupDNSRejectsInternalDomains(t *testing.T) {
	h := NewCheckupHandler()
	for _, bad := range []string{"localhost", "redis", "metadata.google.internal", "myhost.local", "foo.lan", "bad domain.com"} {
		req := httptest.NewRequest(http.MethodGet, "/api/checkup/dns?domain="+url.QueryEscape(bad), nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("expected HTTP 400 for internal/invalid domain %q, got %d", bad, rec.Code)
		}
	}
}

func TestCheckupIPQualityRejectsCGNAT(t *testing.T) {
	h := NewCheckupHandler()
	req := httptest.NewRequest(http.MethodGet, "/api/checkup/ip-quality?ip=100.64.0.5", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected HTTP 400 for CGNAT IP, got %d", rec.Code)
	}
}

func TestResolveServerExitTargetPrefersExitIP(t *testing.T) {
	t.Setenv("SMARTREALM_EXIT_IP", "198.51.100.99")
	t.Setenv("SMARTREALM_TARGET_IP", "203.0.113.10")
	if got := resolveServerExitTarget(); got != "198.51.100.99" {
		t.Fatalf("expected SMARTREALM_EXIT_IP to take precedence, got %s", got)
	}
}
