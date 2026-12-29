package handler

import (
	"gopkg.in/yaml.v3"
	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/storage"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestRoutePolicyDelivery(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	repo, err := storage.NewTrafficRepository(filepath.Join(dir, "fixture.db"))
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(err)
	defer repo.Close()
	exit := "192.0.2.10"
	t.Setenv("SMARTREALM_EXIT_IP", exit)
	t.Setenv("SMARTREALM_CONTROL_HOST", "sub.example.com")
	sessions := auth.NewTokenStore(time.Hour)
	panel := auth.RequireToken(sessions, NewRoutingHandler(repo))
	sub := NewSubscriptionEndpoint(sessions, repo, dir)
	short := NewShortLinkHandler(repo, NewSubscriptionHandlerConcrete(repo, dir))
	f, e := repo.CreateSubscribeFile(ctx, storage.SubscribeFile{Name: "demo", Filename: "smartrealm-lab.yaml", Type: storage.SubscribeTypeUpload})
	must(e)
	script, e := os.ReadFile("../../smartrealm/ops/server/pool.js")
	must(e)
	fixture := []byte(`proxies:
- {name: JMS-test, type: socks5, server: 192.0.2.1, port: 1080}
- {name: WgetCloud-test, type: socks5, server: 192.0.2.2, port: 1080}
- {name: SmartRealm-demo, type: vless, server: 192.0.2.10, port: 443, uuid: 00000000-0000-4000-8000-000000000001, network: ws, tls: true, ws-opts: {path: /ws}}
`)
	data, e := short.subscriptionHandler.runPostFetchScript(ctx, string(script), fixture)
	must(e)
	must(os.WriteFile(filepath.Join(dir, f.Filename), data, 0600))
	tokens, links, codes := map[string]string{}, map[string]string{}, map[string]string{}
	for _, u := range []string{"admin1", "alice", "bob"} {
		role := "user"
		if u == "admin1" {
			role = "admin"
		}
		must(repo.CreateUser(ctx, u, "", "", "fixture", role, ""))
		must(repo.AssignSubscriptionToUser(ctx, u, f.ID))
		tokens[u], _, e = sessions.Issue(u)
		must(e)
		token, e := repo.GetOrCreateUserToken(ctx, u)
		must(e)
		links[u] = "/api/clash/subscribe?t=clash&filename=" + f.Filename + "&token=" + url.QueryEscape(token) + "&username=bob"
		code, e := repo.GetUserShortCode(ctx, u)
		must(e)
		codes[u] = "/" + f.FileShortCode + code + "?t=clash"
	}
	req := func(u, body string, status int) string {
		t.Helper()
		method := "PUT"
		if body == "" {
			method = "GET"
		}
		r := httptest.NewRequest(method, "/api/user/routing", strings.NewReader(body))
		r.Header.Set(auth.AuthHeader, tokens[u])
		w := httptest.NewRecorder()
		panel.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("save %d: %s", w.Code, w.Body.String())
		}
		return w.Body.String()
	}
	fetch := func(h http.Handler, path string, status int) []byte {
		t.Helper()
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		if w.Code != status {
			t.Fatalf("fetch got %d expected %d", w.Code, status)
		}
		return w.Body.Bytes()
	}
	initial := fetch(sub, links["bob"], 200)
	global := `{"scope":"global","revision":0,"rules":[{"kind":"DOMAIN-SUFFIX","value":"corp.example","enabled":true,"action":"DIRECT"}]}`
	personal := `{"scope":"personal","revision":0,"rules":[{"kind":"DOMAIN","value":"private.example","enabled":true,"action":"REJECT"},{"kind":"IP-CIDR","value":"192.0.2.23","enabled":true,"action":"DIRECT"},{"kind":"IP-CIDR","value":"2001:db8::1","enabled":true,"action":"SmartRealm"},{"kind":"DOMAIN","value":"off.example","enabled":false,"action":"DIRECT"}]}`
	req("", personal, 401)
	req("alice", global, 403)
	req("alice", strings.Replace(personal, "private.example", "a,DIRECT", -1), 400)
	req("alice", strings.Replace(personal, "192.0.2.23", "0.0.0.0/0", -1), 400)
	req("alice", strings.Replace(personal, "REJECT", "JMS-test", -1), 400)
	req("alice", strings.Replace(personal, "{", `{"username":"bob",`, 1), 400)
	t.Setenv("SMARTREALM_EXIT_IP", "")
	req("alice", personal, 503)
	t.Setenv("SMARTREALM_EXIT_IP", exit)
	for _, v := range []string{"GEOSITE", "PROCESS-PATH", "UDP-PORT", "GEOIP"} {
		req("alice", strings.Replace(personal, "DOMAIN", v, 1), 400)
	}
	req("alice", personal, 200)
	req("alice", personal, 409)
	if string(initial) != string(fetch(sub, links["bob"], 200)) || strings.Contains(req("bob", "", 200), "private.example") {
		t.Fatal("personal policy crossed account")
	}
	req("admin1", personal, 200)
	if string(fetch(short, codes["admin1"], 200)) != string(initial) {
		t.Fatal("admin policy leaked into another file")
	}
	req("admin1", global, 200)
	for _, u := range []string{"alice", "bob"} {
		for _, body := range [][]byte{fetch(sub, links[u], 200), fetch(short, codes[u], 200)} {
			var got struct {
				Rules  []string
				Groups []struct {
					Name, Type string
					Interval   int
					Proxies    []string
				} `yaml:"proxy-groups"`
			}
			must(yaml.Unmarshal(body, &got))
			want := []string{"DOMAIN,api.ipify.org,SmartRealm", "DOMAIN,www.gstatic.com,SmartRealm", "DOMAIN,sub.example.com,SmartRealm", "DOMAIN-SUFFIX,corp.example,DIRECT"}
			if u == "alice" {
				want = append(want, "DOMAIN,private.example,REJECT", "IP-CIDR,192.0.2.23/32,DIRECT", "IP-CIDR6,2001:db8::1/128,SmartRealm")
			}
			if !slices.Equal(got.Rules, append(want, "MATCH,SmartRealm")) || len(got.Groups) != 1 || got.Groups[0].Type != "url-test" || got.Groups[0].Interval != 60 || len(got.Groups[0].Proxies) != 2 {
				t.Fatalf("invalid delivery %+v", got)
			}
			if path := os.Getenv("SR_TEST_OUTPUT"); u == "alice" && path != "" {
				must(os.WriteFile(path, body, 0600))
			}
		}
	}
	t.Setenv("SMARTREALM_EXIT_IP", "192.0.2.11")
	fetch(sub, links["alice"], 503)
	t.Setenv("SMARTREALM_EXIT_IP", exit)
	req("alice", `{"scope":"personal","revision":1,"rules":[{"kind":"PROCESS-PATH","value":"/Applications/Lab App/bin/Test","enabled":true,"action":"DIRECT"},{"kind":"UDP-PORT","value":"443","enabled":true,"action":"REJECT"},{"kind":"GEOSITE","value":"google","enabled":true,"action":"SmartRealm"},{"kind":"GEOIP","value":"cn","enabled":true,"action":"DIRECT"}]}`, 200)
	var result struct{ Rules []string }
	must(yaml.Unmarshal(fetch(short, codes["alice"], 200), &result))
	if !slices.Equal(result.Rules[4:], []string{"PROCESS-PATH,/Applications/Lab App/bin/Test,DIRECT", "AND,((NETWORK,UDP),(DST-PORT,443)),REJECT", "GEOSITE,google,SmartRealm", "GEOIP,CN,DIRECT", "MATCH,SmartRealm"}) {
		t.Fatal(result.Rules)
	}
	req("alice", `{"scope":"personal","revision":2,"rules":[]}`, 200)
	req("admin1", `{"scope":"global","revision":1,"rules":[]}`, 200)
	if string(initial) != string(fetch(sub, links["bob"], 200)) {
		t.Fatal("reset changed baseline")
	}
	must(repo.SetUserSubscriptions(ctx, "bob", nil))
	fetch(short, codes["bob"], 404)
}
