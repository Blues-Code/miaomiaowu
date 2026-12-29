package handler

import (
	"encoding/json"
	"fmt"
	"github.com/google/uuid"
	"gopkg.in/yaml.v3"
	"io"
	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/storage"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const mobileFixture = `proxies:
  - {name: JMS-HK01, type: ss, server: 9.9.9.9, port: 443, cipher: aes-128-gcm, password: p}
  - {name: JMS-HK03, type: ss, server: 8.8.8.8, port: 443, cipher: aes-128-gcm, password: p}
proxy-groups:
  - {name: SmartRealm, type: url-test, interval: 60, url: 'https://example.com/', proxies: [JMS-HK01, JMS-HK03]}
rules: [ 'MATCH,SmartRealm' ]
`

type followProbe func(*http.Request) (*http.Response, error)

func (p followProbe) RoundTrip(r *http.Request) (*http.Response, error) { return p(r) }

func TestPhoneFollow(t *testing.T) {
	f := newSubFetchFixture(t)
	dir := f.subEndpoint.(*subscriptionEndpoint).inner.baseDir
	if err := os.WriteFile(filepath.Join(dir, "alice.yaml"), []byte(mobileFixture), 0600); err != nil {
		t.Fatal(err)
	}
	a, b := uuid.NewString(), uuid.NewString()
	source := "112.1.2.3"
	stamp := time.Now().Unix()
	candidate := "JMS-HK03"
	lookups := 0
	old := bestHTTP
	defer func() { bestHTTP = old }()
	bestHTTP = &http.Client{Transport: followProbe(func(r *http.Request) (*http.Response, error) {
		lookups++
		var req struct {
			FID int
			IP  string
		}
		if json.NewDecoder(r.Body).Decode(&req) != nil || req.FID == 0 || req.IP != "112.1.2.3" {
			t.Fatal(req)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(fmt.Sprintf(`{"node":"%s","probe":"mac","source":"%s","stamp":%d,"ms":32}`, candidate, source, stamp)))}, nil
	})}
	fetch := func(id, node, client string) {
		r := subFetchReq("/" + f.shortCode + "?t=auto&sr_device=" + id + "&sr_label=phone&sr_pin=JMS-HK01")
		r.RemoteAddr = "112.1.2.3:1234"
		r.Header.Set("User-Agent", client)
		w := httptest.NewRecorder()
		if !f.shortLink.TryServe(w, r) || w.Code != 200 {
			t.Fatalf("%s: %d %s", client, w.Code, w.Body.String())
		}
		if strings.Contains(w.Body.String(), "[Proxy Group]") {
			if !strings.Contains(w.Body.String(), "SmartRealm = select, "+node) {
				t.Fatal(client, "wrong ini")
			}
			return
		}
		var doc struct {
			Groups []struct {
				Proxies []string
				Type    string
			} `yaml:"proxy-groups"`
		}
		if yaml.Unmarshal(w.Body.Bytes(), &doc) != nil || len(doc.Groups) != 1 || doc.Groups[0].Type != "select" || strings.Join(doc.Groups[0].Proxies, ",") != node {
			t.Fatal("wrong policy", client, w.Body.String())
		}
	}
	toggle := func(enabled bool) {
		d, err := f.repo.FollowDevice(t.Context(), a)
		if err != nil {
			t.Fatal(err)
		}
		body := fmt.Sprintf(`{"id":"%s","revision":%d,"enabled":%t}`, a, d.Revision, enabled)
		for _, code := range []int{204, 409} {
			r := httptest.NewRequest("POST", "/", strings.NewReader(body))
			w := httptest.NewRecorder()
			FollowAdmin(f.repo).ServeHTTP(w, r.WithContext(auth.ContextWithUsername(t.Context(), "admin")))
			if w.Code != code {
				t.Fatal(w.Code)
			}
		}
	}
	fetch(a, "JMS-HK01", "mihomo")
	fetch(b, "JMS-HK01", "mihomo")
	toggle(true)
	source = "112.1.2.4"
	fetch(a, "JMS-HK01", "mihomo")
	source = "112.1.2.3"
	stamp -= 200
	fetch(a, "JMS-HK01", "mihomo")
	stamp += 200
	fetch(a, "JMS-HK03", "mihomo")
	fetch(a, "JMS-HK03", "mihomo")
	candidate = "JMS-absent"
	fetch(a, "JMS-HK03", "mihomo")
	toggle(false)
	candidate = "JMS-HK01"
	fetch(a, "JMS-HK03", "mihomo")
	fetch(b, "JMS-HK01", "mihomo")
	if lookups != 5 {
		t.Fatal(lookups)
	}
	events, err := f.repo.FollowJournal(t.Context(), 1<<62)
	if err != nil || len(events) != 20 || events[0].After.ID != b || events[4].Actor != "admin" || !events[4].Before.Enabled || events[4].After.Enabled {
		t.Fatal(len(events), err)
	}
	for _, client := range []string{"Stash", "Shadowrocket", "Surge"} {
		t.Run(client, func(t *testing.T) { fetch(a, "JMS-HK03", client) })
	}
}
func TestFollowRouteSafety(t *testing.T) {
	for _, input := range []string{mobileFixture, "[Proxy]\nJMS-HK01 = ss, test\n[Proxy Group]\nSmartRealm = select, JMS-HK01\n"} {
		if _, err := pinConfig([]byte(input), "JMS-other"); err == nil {
			t.Fatal("unknown route")
		}
	}
	sample := storage.NetworkBest{Node: "JMS-HK03"}
	if !routeMatch(sample.Node, "JMS-HK03 → SmartRealm") {
		t.Fatal("suffix")
	}
}

func TestPhoneChain(t *testing.T) {
	f := newSubFetchFixture(t)
	h := f.subEndpoint.(*subscriptionEndpoint).inner
	script, e := os.ReadFile("../../smartrealm/ops/server/pool.js")
	if e != nil {
		t.Fatal(e)
	}
	data, e := h.runPostFetchScript(t.Context(), string(script), []byte(`proxies:
- {name: JMS-HK01, type: socks5, server: 192.0.2.1, port: 1080}
- {name: JMS-HK03, type: socks5, server: 192.0.2.2, port: 1080}
- {name: SmartRealm-demo, type: vless, server: 192.0.2.10, port: 443, uuid: 00000000-0000-4000-8000-000000000001, network: ws, tls: true, ws-opts: {path: /ws}}
`))
	if e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(filepath.Join(h.baseDir, "alice.yaml"), data, 0600); e != nil {
		t.Fatal(e)
	}
	for _, client := range []string{"mihomo", "Stash", "Shadowrocket", "Surge"} {
		t.Run(client, func(t *testing.T) {
			r := subFetchReq("/api/clash/subscribe?filename=alice.yaml&token=" + f.token + "&t=auto&sr_device=" + uuid.NewString() + "&sr_label=phone&sr_pin=JMS-HK03")
			r.Header.Set("User-Agent", client)
			w := httptest.NewRecorder()
			f.subEndpoint.ServeHTTP(w, r)
			s := w.Body.String()
			if client == "Shadowrocket" {
				// Generic Shadowrocket INI strips the relay relationship; this
				// fixture must never result in a direct connection to the exit.
				if w.Code != 409 || strings.Contains(s, "192.0.2.10") {
					t.Fatal("unsafe profile")
				}
				events, err := f.repo.FollowJournal(t.Context(), 1<<62)
				if err != nil || len(events) == 0 || !strings.Contains(events[0].Reason, "未下发") {
					t.Fatal("missing failure snapshot")
				}
				return
			}
			if client == "Surge" {
				if !strings.Contains(s, "underlying-proxy=Hop · JMS-HK03") || !strings.Contains(s, "FINAL,SmartRealm") || !strings.Contains(s, "ws-path=/ws") {
					t.Error("lost Surge chain")
				}
			} else {
				var doc struct {
					Proxies []struct {
						Name string
						Hop  string `yaml:"dialer-proxy"`
					} `yaml:"proxies"`
					Groups []struct {
						Name    string
						Type    string
						Proxies []string
					} `yaml:"proxy-groups"`
				}
				if err := yaml.Unmarshal(w.Body.Bytes(), &doc); err != nil {
					t.Fatal(err)
				}
				var selected, linked bool
				for _, g := range doc.Groups {
					if g.Name == "SmartRealm" && g.Type == "select" && len(g.Proxies) == 1 && g.Proxies[0] == "JMS-HK03 → SmartRealm" {
						selected = true
					}
				}
				for _, p := range doc.Proxies {
					if p.Name == "JMS-HK03 → SmartRealm" && p.Hop == "Hop · JMS-HK03" {
						linked = true
					}
				}
				if !selected || !linked {
					t.Fatal("missing fixed group or hop reference")
				}
			}
			if w.Code != 200 {
				t.Fatal(w.Code)
			}
			if !strings.Contains(s, "Hop · JMS-HK03") || !strings.Contains(s, "JMS-HK03 → SmartRealm") {
				t.Fatal("lost route")
			}
		})
	}
}
