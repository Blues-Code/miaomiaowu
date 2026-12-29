package main

import (
	"crypto/subtle"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// localControlTokenHeader carries the per-run secret that authorizes /show and /shutdown.
// The secret lives in a 0600 file, so only processes of the same OS user can read it; web pages never can.
const localControlTokenHeader = "X-SR-Local-Token"

const localStatusPort = 28931 // keep in sync with localStatusListenAddr

func localControlTokenPath() string {
	return filepath.Join(agentDataDir(), "local_control.token")
}

// newLocalControlToken rotates the per-run secret on disk. An empty result keeps the endpoints locked.
func newLocalControlToken(path string) string {
	tok := randomHexToken(32)
	if tok == "" || os.MkdirAll(filepath.Dir(path), 0o700) != nil {
		return ""
	}
	tmp := path + ".tmp"
	_ = os.Remove(tmp)
	if err := os.WriteFile(tmp, []byte(tok), 0o600); err != nil {
		return ""
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return ""
	}
	return tok
}

func readLocalControlToken(path string) string {
	raw, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(raw))
}

// isLocalInstanceAnswering reports whether another agent already serves the local status port.
func isLocalInstanceAnswering() bool {
	client := &http.Client{Timeout: 800 * time.Millisecond, Transport: &http.Transport{Proxy: nil, DisableKeepAlives: true}}
	resp, err := client.Get("http://" + localStatusListenAddr + "/version")
	if err != nil {
		return false
	}
	_ = resp.Body.Close()
	return true
}

func isLocalControlAuthorized(r *http.Request, token string) bool {
	if token == "" || isBrowserOriginatedRequest(r) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(r.Header.Get(localControlTokenHeader)), []byte(token)) == 1
}

// newLocalControlRequest builds a /show or /shutdown call to the running instance. Versions older than the
// token scheme ignore the extra header, so takeover during an upgrade keeps working.
func newLocalControlRequest(path string) (*http.Request, error) {
	req, err := http.NewRequest(http.MethodPost, "http://"+localStatusListenAddr+path, nil)
	if err != nil {
		return nil, err
	}
	if tok := readLocalControlToken(localControlTokenPath()); tok != "" {
		req.Header.Set(localControlTokenHeader, tok)
	}
	return req, nil
}

// requireLoopbackHost blocks DNS-rebinding: a page on attacker.example re-pointed to 127.0.0.1 still sends
// its own name in the Host header.
func requireLoopbackHost(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host := r.Host
		if h, _, err := net.SplitHostPort(host); err == nil {
			host = h
		}
		switch strings.ToLower(strings.Trim(host, "[]")) {
		case "127.0.0.1", "localhost", "::1":
			next.ServeHTTP(w, r)
		default:
			http.Error(w, "forbidden", http.StatusForbidden)
		}
	})
}
