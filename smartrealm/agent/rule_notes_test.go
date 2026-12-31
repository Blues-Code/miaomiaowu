package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func TestRuleNotesAcrossSubscriptionRefresh(t *testing.T) {
	ctx := context.Background()
	var feed atomic.Value
	feed.Store(sampleThirdPartyYAML)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(feed.Load().(string)))
	}))
	defer upstream.Close()
	var requests atomic.Int32
	ctrl := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer ctrl.Close()
	m, profile := newLocalExitManager(t, sampleThirdPartyYAML)
	m.cfg.LocalOnly, m.cfg.DeviceID, m.cfg.PrivateKey = true, "local", "fixture"
	m.cfg.CustomProfiles[0].URL = upstream.URL
	local := LocalRule{Kind: "domain", Value: "example.org", Target: "direct", Note: "  本机例外  "}
	if err := m.SetLocalRules(ctx, []LocalRule{local}, nil); err != nil {
		t.Fatal(err)
	}
	get := func() []subscriptionRule {
		t.Helper()
		list, err := m.GetSubscriptionRules()
		if err != nil || list.ProfileID != m.cfg.EffectiveProfileID() {
			t.Fatalf("订阅读取失败: %+v %v", list, err)
		}
		return list.Rules
	}
	set := func(scope, id, text string) {
		t.Helper()
		if err := m.SetRuleNote(scope, id, text); err != nil {
			t.Fatal(err)
		}
	}
	row := get()[0]
	local = m.GetRoutingSplitConfig().LocalRules[0]
	if local.Note != "本机例外" || row.Note != "" {
		t.Fatal("同一域名的自定义规则与订阅规则不能共用备注")
	}
	m.running, m.ctrlURL = true, ctrl.URL
	set("", local.ID, "仅供自己查看")
	set(profile.ID, row.ID, "  工作备用  ")
	if requests.Load() != 0 {
		t.Fatal("只改备注不应请求内核")
	}
	if get()[0].Note != "工作备用" {
		t.Fatal("添加订阅备注失败")
	}
	set(profile.ID, row.ID, "会议专用")
	if _, err := m.RefreshCustomProfile(ctx, profile.ID); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(m.customRawYAMLPath(profile.ID))
	if err != nil || string(raw) != sampleThirdPartyYAML {
		t.Fatal("不应把备注写回订阅原文")
	}
	active, err := os.ReadFile(m.configYAMLPath())
	if err != nil || strings.Contains(string(active), "会议专用") || strings.Contains(string(active), "仅供自己查看") {
		t.Fatal("备注进入了内核配置")
	}
	set("", local.ID, "新备注")
	if requests.Load() != 1 {
		t.Fatal("只能由同步订阅触发重载")
	}
	if now, err := os.ReadFile(m.configYAMLPath()); err != nil || string(now) != string(active) {
		t.Fatal("单独保存备注改变了运行配置")
	}

	// 重启后先同步删掉这条规则的版本，再同步把它移到第二行并换了去向的版本。
	cfg, err := loadConfig(m.cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	m = newCoreManager(m.cfgPath, cfg)
	feed.Store(strings.Replace(sampleThirdPartyYAML, "example.org", "different.org", 1))
	if _, err := m.RefreshCustomProfile(ctx, profile.ID); err != nil {
		t.Fatal(err)
	}
	if get()[0].Note != "" || m.SetRuleNote(profile.ID, row.ID, "过时编辑") == nil {
		t.Fatal("不能按行号转移备注或修改已移除的规则")
	}
	feed.Store(strings.Replace(sampleThirdPartyYAML, "DOMAIN-SUFFIX,example.org,Proxy", "DOMAIN,new.example,Proxy\n  - DOMAIN-SUFFIX, EXAMPLE.ORG, DIRECT # changed", 1))
	if _, err := m.RefreshCustomProfile(ctx, profile.ID); err != nil {
		t.Fatal(err)
	}
	list := get()
	if len(list) != 3 || list[1].Note != "会议专用" || list[1].Target != "DIRECT" || list[0].Note != "" || m.GetRoutingSplitConfig().LocalRules[0].Note != "新备注" {
		t.Fatalf("更新后备注错位：%+v", list)
	}
	second, err := m.ImportCustomProfile(ctx, "同名订阅", "", sampleThirdPartyYAML, false)
	if err != nil {
		t.Fatal(err)
	}
	m.running, m.ctrlURL = true, ctrl.URL
	if err := m.SwitchProfile(ctx, second.ID); err != nil {
		t.Fatal(err)
	}
	if get()[0].Note != "" || m.SetRuleNote(profile.ID, row.ID, "过时编辑") == nil {
		t.Fatal("订阅之间不应串备注")
	}
	set(second.ID, row.ID, "另一份订阅")
	if err := m.SwitchProfile(ctx, profile.ID); err != nil {
		t.Fatal(err)
	}
	if get()[1].Note != "会议专用" {
		t.Fatal("切回后原备注丢失")
	}
	if err := m.DeleteCustomProfile(ctx, second.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(m.ruleNotesPath(second.ID)); !os.IsNotExist(err) {
		t.Fatal("删除订阅应一并删除它的备注")
	}
	set(profile.ID, row.ID, "")
	set("", local.ID, " ")
	if _, err := m.RefreshCustomProfile(ctx, profile.ID); err != nil {
		t.Fatal(err)
	}
	saved, err := loadConfig(m.cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	m = newCoreManager(m.cfgPath, saved)
	if get()[1].Note != "" || m.GetRoutingSplitConfig().LocalRules[0].Note != "" {
		t.Fatal("删除备注后不能在重启或同步时恢复")
	}
}

func TestRuleNotesManagedSubscription(t *testing.T) {
	var feed atomic.Value
	feed.Store(sampleThirdPartyYAML)
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(feed.Load().(string)))
	}))
	defer s.Close()
	m := newCoreManager(filepath.Join(useTempDataDir(t), "config.json"), &AgentConfig{Server: s.URL, DeviceID: "account", PrivateKey: "fixture", SelfHosted: true})
	syncRules := func() []subscriptionRule {
		t.Helper()
		if err := m.ReloadSubscription(context.Background(), s.URL); err != nil {
			t.Fatal(err)
		}
		list, err := m.GetSubscriptionRules()
		if err != nil || list.ProfileID != smartRealmProfileID {
			t.Fatalf("账号订阅：%v %v", list, err)
		}
		return list.Rules
	}
	rules := syncRules()
	if len(rules) != 2 {
		t.Fatal("不应混入客户端注入的内置规则")
	}
	if err := m.SetRuleNote(smartRealmProfileID, rules[1].ID, "兜底"); err != nil {
		t.Fatal(err)
	}
	feed.Store(strings.Replace(sampleThirdPartyYAML, "MATCH,Proxy", "DOMAIN,hello.example,Proxy\n  - MATCH,DIRECT", 1))
	if got := syncRules(); len(got) != 3 || got[2].Note != "兜底" {
		t.Fatalf("账号订阅同步后备注未跟随：%+v", got)
	}
}

func TestRuleNoteKeys(t *testing.T) {
	const raw = `rules:
  - &alias 'IP-CIDR,192.0.2.0/24,DIRECT,no-resolve'
  - IP-CIDR,192.0.2.0/24,DIRECT
  - AND,((NETWORK,TCP),(DST-PORT,443)),Proxy
  - DOMAIN,example.org,DIRECT
  - DOMAIN,example.org,Proxy
  - DOMAIN,example.org,Proxy
  - RULE-SET,video,Proxy
sub-rules:
  home: [*alias]
  work: [*alias]
`
	rules, err := parseSubscriptionRules(raw, nil)
	if err != nil || len(rules) != 9 {
		t.Fatalf("规则列表：%v %v", rules, err)
	}
	seen := make(map[string]bool)
	for _, r := range rules {
		if r.ID == "" || seen[r.ID] {
			t.Fatalf("规则备注标识重复：%+v", r)
		}
		seen[r.ID] = true
	}
	if rules[0].Options != "no-resolve" || rules[2].Value != "((NETWORK,TCP),(DST-PORT,443))" || rules[7].Group != "home" || rules[8].Group != "work" {
		t.Fatal(rules)
	}
	swapped, err := parseSubscriptionRules(strings.Replace(raw, "example.org,DIRECT\n  - DOMAIN,example.org,Proxy", "example.org,Proxy\n  - DOMAIN,example.org,DIRECT", 1), nil)
	if err != nil || swapped[3].ID != rules[4].ID || swapped[4].ID != rules[3].ID {
		t.Fatal("相同条件不同去向调序后不应串备注")
	}
}

func TestRuleNotesWhenDuplicateAppears(t *testing.T) {
	m, p := newLocalExitManager(t, sampleThirdPartyYAML)
	list := func() []subscriptionRule {
		t.Helper()
		out, err := m.GetSubscriptionRules()
		if err != nil {
			t.Fatal(err)
		}
		return out.Rules
	}
	save := func(id, text string) {
		t.Helper()
		if err := m.SetRuleNote(p.ID, id, text); err != nil {
			t.Fatal(err)
		}
	}
	update := func(raw string) {
		t.Helper()
		if err := os.WriteFile(m.customRawYAMLPath(p.ID), []byte(raw), 0600); err != nil {
			t.Fatal(err)
		}
	}
	id := list()[0].ID
	save(id, "原来走代理")
	extra := strings.Replace(sampleThirdPartyYAML, "DOMAIN-SUFFIX,example.org,Proxy", "DOMAIN-SUFFIX,example.org,DIRECT\n  - DOMAIN-SUFFIX,example.org,Proxy", 1)
	update(extra)
	dup := list()
	if dup[0].Note != "" || dup[1].Note != "原来走代理" {
		t.Fatalf("新加了同条件的直连规则，备注应留在原规则上: %+v", dup)
	}
	save(dup[0].ID, "直连备用")
	update(sampleThirdPartyYAML)
	if got := list()[0]; got.ID != id || got.Note != "原来走代理" {
		t.Fatalf("恢复单条时备注丢失: %+v", got)
	}
	save(id, "")
	if got := list()[0]; got.Note != "" || got.ID != id {
		t.Fatal("删除备注不应改变规则标识")
	}
	save(id, "已确认走代理")
	update(extra)
	if got := list(); got[0].Note != "直连备用" || got[1].Note != "已确认走代理" {
		t.Fatalf("两条备注不应互相覆盖: %+v", got)
	}
}

func TestRuleNoteValidationAndRollback(t *testing.T) {
	m, p := newLocalExitManager(t, sampleThirdPartyYAML)
	r := LocalRule{Kind: "domain", Value: "one.example", Target: "direct", Note: "原来的备注"}
	if err := m.SetLocalRules(context.Background(), []LocalRule{r}, nil); err != nil {
		t.Fatal(err)
	}
	id := m.GetRoutingSplitConfig().LocalRules[0].ID
	list, err := m.GetSubscriptionRules()
	if err != nil {
		t.Fatal(err)
	}
	subID := list.Rules[0].ID
	for _, bad := range []string{"一行\n另一行", strings.Repeat("字", 121)} {
		r.Note = bad
		if _, err := validateLocalRules([]LocalRule{r}, nil); err == nil || m.SetRuleNote("", id, bad) == nil || m.SetRuleNote(p.ID, subID, bad) == nil {
			t.Fatal("应拒绝无效备注")
		}
	}
	m.cfgPath = filepath.Join(m.cfgPath, "missing")
	if m.SetRuleNote("", id, "新备注") == nil || m.GetRoutingSplitConfig().LocalRules[0].Note != "原来的备注" {
		t.Fatal("保存失败不能改动现有备注")
	}
	if m.SetRuleNote("", "domain:missing", "无效") == nil {
		t.Fatal("不应为不存在的规则保存备注")
	}
	if err := os.WriteFile(m.ruleNotesPath(p.ID), []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	if m.SetRuleNote(p.ID, subID, "覆盖") == nil {
		t.Fatal("已有备注无法读取时不能覆盖原文件")
	}
	if b, err := os.ReadFile(m.ruleNotesPath(p.ID)); err != nil || string(b) != "{" {
		t.Fatal("原备注文件被覆盖")
	}
	data, _ := json.Marshal(list)
	if strings.Contains(string(data), "old-secret") || strings.Contains(string(data), "Airport-HK-01") {
		t.Fatal("列表暴露了无关的订阅内容")
	}
}
