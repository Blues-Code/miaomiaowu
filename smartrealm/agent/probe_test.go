package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"sync"
	"testing"
	"time"
)

func TestReuse(t *testing.T) {
	for _, closeConn := range []bool{false, true} {
		s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if closeConn {
				w.Header().Set("Connection", "close")
			}
			w.WriteHeader(204)
		}))
		cold, warm, err := measurePair(t.Context(), &http.Transport{}, s.URL)
		s.Close()
		if cold < 1 || closeConn != (err != nil) || closeConn != (warm == 0) {
			t.Fatalf("close=%v cold=%d warm=%d err=%v", closeConn, cold, warm, err)
		}
	}
}

func TestSignedPath(t *testing.T) {
	for _, mode := range []string{"ok", "exit", "changed", "wrong-index", "missing-index", "wrong-exit", "timeout"} {
		t.Run(mode, func(t *testing.T) {
			pub, priv, _ := ed25519.GenerateKey(rand.Reader)
			const pin = "203.0.113.10"
			const node = "JMS-one → SmartRealm"
			var mu sync.Mutex
			seen := map[int]bool{}
			finished := false
			api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				mu.Lock()
				defer mu.Unlock()
				if r.Method != "GET" || r.URL.Path != "/proxies" {
					t.Errorf("unexpected control call")
					return
				}
				n := node
				if mode == "changed" && len(seen) > 0 {
					n = "JMS-two → SmartRealm"
				}
				fmt.Fprintf(w, `{"proxies":{"SmartRealm":{"now":%q,"all":[%q]}}}`, n, n)
			}))
			defer api.Close()
			exit := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Host != "api.ipify.org" {
					t.Errorf("unexpected outbound host %s", r.Host)
				}
				if mode == "exit" {
					fmt.Fprint(w, "192.0.2.1")
				} else {
					fmt.Fprint(w, pin)
				}
			}))
			defer exit.Close()
			service := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				mu.Lock()
				defer mu.Unlock()
				raw, _ := io.ReadAll(r.Body)
				sig, _ := base64.StdEncoding.DecodeString(r.Header.Get("X-SR-Signature"))
				var m struct {
					Kind, ID, Device, Node, IP string
					Index                      int
					Times                      []int
				}
				if !ed25519.Verify(pub, raw, sig) || json.Unmarshal(raw, &m) != nil || m.ID != "job" || m.Device != "test-device" || r.URL.Path != "/api/smartrealm/overview" {
					t.Error("bad signature or payload")
					return
				}
				if m.Kind == "pathFinish" {
					if len(seen) != 16 || len(m.Times) != 16 || m.Node != "JMS-one" || m.IP != pin {
						t.Error("bad completion")
					}
					for _, ms := range m.Times {
						if ms < 1 || ms > 15000 {
							t.Error("invalid time")
						}
					}
					finished = true
					fmt.Fprint(w, "{}")
					return
				}
				if m.Kind != "pathStep" || seen[m.Index] || m.Index < 0 || m.Index >= 16 {
					t.Error("bad step")
					return
				}
				seen[m.Index] = true
				if mode == "timeout" {
					w.WriteHeader(504)
					return
				}
				if mode == "missing-index" {
					fmt.Fprintf(w, `{"exit":%q}`, pin)
					return
				}
				ip := pin
				if mode == "wrong-index" {
					m.Index++
				}
				if mode == "wrong-exit" {
					ip = "192.0.2.1"
				}
				fmt.Fprintf(w, `{"index":%d,"exit":%q}`, m.Index, ip)
			}))
			defer service.Close()
			tr := &http.Transport{DialTLSContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
				if addr != "api.ipify.org:443" {
					return nil, fmt.Errorf("unexpected TLS destination")
				}
				config := exit.Client().Transport.(*http.Transport).TLSClientConfig.Clone()
				config.ServerName = "127.0.0.1"
				return (&tls.Dialer{Config: config}).DialContext(ctx, network, exit.Listener.Addr().String())
			}}
			defer tr.CloseIdleConnections()
			cfg := AgentConfig{Server: service.URL, DeviceID: "test-device", PrivateKey: base64.StdEncoding.EncodeToString(priv), ProxyGroup: "SmartRealm", transport: tr}
			err := cfg.measurePath(t.Context(), api.URL, "job", pin)
			mu.Lock()
			defer mu.Unlock()
			if (mode == "ok") != (err == nil) || finished != (mode == "ok") || (mode == "exit" && len(seen) != 0) {
				t.Fatalf("finished=%v steps=%d err=%v", finished, len(seen), err)
			}
		})
	}
}

func TestMacReadOnly(t *testing.T) {
	pin := os.Getenv("SR_TEST_EXIT")
	if pin == "" {
		t.Skip("opt-in real local Mihomo check")
	}
	const base = "http://127.0.0.1:10814"
	ctx, cancel := context.WithTimeout(t.Context(), 35*time.Second)
	defer cancel()
	cfg := AgentConfig{ProxyGroup: "SmartRealm"}
	if err := cfg.resolveProxy(ctx, base); err != nil {
		t.Fatal(err)
	}
	defer cfg.transport.CloseIdleConnections()
	initial, err := readGroupState(ctx, base, "", cfg.ProxyGroup)
	if err != nil {
		t.Fatal(err)
	}
	before, err := cfg.exitIP(ctx)
	if err != nil || before != pin {
		t.Fatal("wrong initial exit", err)
	}
	cold, warm, err := measurePair(ctx, cfg.transport, latencyURL)
	if err != nil {
		t.Fatal(err)
	}
	after, err := cfg.exitIP(ctx)
	if err != nil || after != pin {
		t.Fatal("wrong final exit", err)
	}
	group, err := readGroupState(ctx, base, "", cfg.ProxyGroup)
	t.Logf("Mihomo history: %d routes", len(group.history))
	if err != nil || group.nowRaw != initial.nowRaw {
		t.Fatal("route changed")
	}
	t.Logf("%s, %d routes, cold %d ms warm %d ms, exit %s", initial.nowRaw, len(initial.routes), cold, warm, after)
}

func TestEnrollmentDefaults(t *testing.T) {
	var port string
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/version":
			fmt.Fprint(w, "{}")
		case "/api/smartrealm/overview":
			if r.Header.Get("X-SR-Enroll") != "1" {
				t.Error("missing enrollment header")
			}
			fmt.Fprintf(w, `{"ok":true,"data":{"device":"local-only","install":{"controller":%s,"interval":120,"proxy":10808}}}`, port)
		default:
			t.Error("unexpected endpoint")
		}
	}))
	defer s.Close()
	_, port, _ = net.SplitHostPort(s.Listener.Addr().String())
	file := t.TempDir() + "/agent.json"
	if err := cmdEnroll([]string{"--config", file, "--server", s.URL, "--token", "test-only"}); err != nil {
		t.Fatal(err)
	}
	cfg, err := loadConfig(file)
	if err != nil || cfg.ReportInterval != 120 || cfg.ClashAPI != s.URL || cfg.ProxyURL != "socks5h://127.0.0.1:10808" {
		t.Fatal("enrollment did not apply defaults")
	}
}
