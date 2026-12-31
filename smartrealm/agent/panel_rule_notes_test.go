//go:build darwin || windows

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"testing"
)

func TestPanelRuleNotes(t *testing.T) {
	m, profile := newLocalExitManager(t, sampleThirdPartyYAML)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	panel, stop := startLocalPanelServer(ctx, cancel, "", trayCallbacks{
		GetRoutingSplit: func(context.Context) (RoutingSplitConfig, []AppCandidate, bool, string) {
			return m.GetRoutingSplitConfig(), nil, false, ""
		},
		OnSetLocalRules:      m.SetLocalRules,
		GetSubscriptionRules: m.GetSubscriptionRules,
		OnSetRuleNote:        m.SetRuleNote,
	})
	defer stop()
	u, err := url.Parse(panel)
	if err != nil || u.Host == "" || u.Query().Get("t") == "" {
		t.Fatal("面板未启动")
	}
	api := func(path string, body any, want int, out any) {
		t.Helper()
		method := http.MethodGet
		if body != nil {
			method = http.MethodPost
		}
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		req, err := http.NewRequest(method, u.Scheme+"://"+u.Host+"/api/"+path, bytes.NewReader(b))
		if err != nil {
			t.Fatal(err)
		}
		if want != http.StatusForbidden {
			req.URL.RawQuery = u.RawQuery
		}
		req.Header.Set("Content-Type", "application/json")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if res.StatusCode != want {
			t.Fatalf("%s %s: got %d, want %d", method, path, res.StatusCode, want)
		}
		if out != nil && (res.Header.Get("Cache-Control") != "no-store" || json.NewDecoder(res.Body).Decode(out) != nil) {
			t.Fatalf("%s 返回的列表不正确或允许缓存", path)
		}
	}
	read := func() (LocalRule, subscriptionRule) {
		t.Helper()
		var local struct{ Config RoutingSplitConfig }
		var sub subscriptionRuleList
		api("security/routing", nil, 200, &local)
		api("subscription-rules", nil, 200, &sub)
		if len(local.Config.LocalRules) != 1 || len(sub.Rules) != 2 || sub.ProfileID != profile.ID {
			t.Fatal("原始订阅规则与自定义规则应分开返回")
		}
		return local.Config.LocalRules[0], sub.Rules[0]
	}

	api("subscription-rules", nil, 403, nil)
	api("local-rules", map[string]any{"rules": []LocalRule{{Kind: "domain", Value: "example.org", Target: "direct", Note: "本机"}}}, 200, nil)
	local, sub := read()
	if local.Note != "本机" || sub.Note != "" {
		t.Fatal("新建规则的备注未正确保留")
	}
	save := map[string]any{"profileId": profile.ID, "ruleId": sub.ID, "note": "订阅"}
	api("rule-note", save, 403, nil)
	api("rule-note", save, 200, nil)
	api("rule-note", map[string]any{"ruleId": local.ID, "note": "改过的备注"}, 200, nil)
	api("rule-note", map[string]any{"ruleId": local.ID}, 400, nil)
	api("rule-note", map[string]any{"ruleId": local.ID, "note": nil}, 400, nil)
	api("rule-note", map[string]any{"ruleId": sub.ID, "note": "不能漏订阅"}, 400, nil)
	api("rule-note", map[string]any{"profileId": "another", "ruleId": sub.ID, "note": ""}, 400, nil)
	if l, s := read(); l.Note != "改过的备注" || s.Note != "订阅" {
		t.Fatal("无效请求不应清空或覆盖已有备注")
	}
	save["note"] = ""
	api("rule-note", save, 200, nil)
	api("rule-note", map[string]any{"ruleId": local.ID, "note": ""}, 200, nil)
	if l, s := read(); l.Note != "" || s.Note != "" || l.ID != local.ID || s.ID != sub.ID {
		t.Fatal("删除备注应保留原规则")
	}
}
