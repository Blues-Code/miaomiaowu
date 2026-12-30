package main

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// 一台设置齐全的电脑：有订阅、自己的节点、各类规则、家宽角色、自建服务器，以及各种不能外泄的内容。
func newBundleSource(t *testing.T) *CoreManager {
	t.Helper()
	cm, prof := newLocalExitManager(t, localExitSample)
	c := cm.cfg
	c.CustomProfiles = []SubscriptionProfile{{ID: prof.ID, Name: prof.Name, Kind: "custom", URL: "https://airport.example/sub?token=SECRET-sub"}}
	c.DeviceID, c.PrivateKey, c.ManagedSecret, c.ClashSecret = "SECRET-device", "SECRET-priv", "SECRET-managed", "SECRET-clash"
	c.SubURL, c.FID, c.RemotePermHash, c.RemotePermSalt = "https://x.example/SECRET-own", "SECRET-fid", "SECRET-hash", "SECRET-salt"
	c.CustomRemoteRelayURL, c.CustomRemoteRelayKey = "https://relay.example", "SECRET-relay"
	c.CustomMeshControlURL, c.CustomMeshAuthKey = "https://mesh.example", "SECRET-mesh"
	c.Theme, c.AutoCoreUpdate = "basalt", true
	ctx := context.Background()
	for _, n := range nodeLinkCases {
		if _, err := cm.AddLocalNodes(ctx, n.link); err != nil {
			t.Fatal(err)
		}
	}
	if err := cm.SetLocalExit(ctx, LocalExitConfig{Enabled: true, Node: "家宽", Via: "HK", ExpectedIP: "203.0.113.77"}); err != nil {
		t.Fatal(err)
	}
	if err := cm.SetRoutingSplitConfig(ctx, RoutingSplitConfig{Mode: "smart", CustomDomains: []string{"shop.example"}, DirectDomains: []string{"cn.example"}, AppRules: []AppRouteRule{}}); err != nil {
		t.Fatal(err)
	}
	if err := cm.SetLocalRules(ctx, []LocalRule{{ID: "a", Kind: "domain", Value: "one.example", Target: "guard"}, {ID: "b", Kind: "ip", Value: "198.51.100.0/24", Target: "reject", Disabled: true}}, []string{"risk-telemetry"}); err != nil {
		t.Fatal(err)
	}
	if err := cm.SetDomesticDirect(false); err != nil {
		t.Fatal(err)
	}
	return cm
}

func exportOf(t *testing.T, cm *CoreManager, private bool) []byte {
	t.Helper()
	out, err := cm.ExportSettings(private)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func readCfgYAML(cm *CoreManager) string { b, _ := os.ReadFile(cm.configYAMLPath()); return string(b) }

func importInto(t *testing.T, cm *CoreManager, raw []byte) SettingsImportResult {
	t.Helper()
	res, prefs, err := cm.ImportSettings(context.Background(), raw)
	if err != nil {
		t.Fatal(err)
	}
	prefs.applyTo(cm.cfg)
	return res
}

func TestSettingsExportHasNoSecretsByDefault(t *testing.T) {
	cm := newBundleSource(t)
	out := string(exportOf(t, cm, false))
	for _, bad := range []string{"SECRET", "203.0.113.77", testUUID, "p@ss", "pa@ss", "relay.example", "airport.example", "proxies:", `"private"`} {
		if strings.Contains(out, bad) {
			t.Errorf("默认导出里出现了 %q", bad)
		}
	}
	assertHas(t, out, "shop.example", "cn.example", "one.example", "risk-telemetry", `"node": "家宽"`, `"domesticDirect": false`)
	// 含私密内容时也不能带走设备身份、登录信息和远程密码。
	full := string(exportOf(t, cm, true))
	assertHas(t, full, "SECRET-sub", "SECRET-relay", "SECRET-mesh", "203.0.113.77", testUUID)
	for _, bad := range []string{"SECRET-device", "SECRET-priv", "SECRET-managed", "SECRET-clash", "SECRET-own", "SECRET-fid", "SECRET-hash", "SECRET-salt"} {
		if strings.Contains(full, bad) {
			t.Errorf("完整导出里出现了 %q", bad)
		}
	}
}

func TestSettingsRoundTrip(t *testing.T) {
	src := newBundleSource(t)
	full := exportOf(t, src, true)
	wantYAML := strings.NewReplacer(src.secret, "S", geoDataToken(src.secret), "T").Replace(readCfgYAML(src))

	tmp := useTempDataDir(t)
	dst := newCoreManager(filepath.Join(tmp, "config.json"), &AgentConfig{LocalOnly: true, DeviceID: "mine", PrivateKey: "mine"})
	res := importInto(t, dst, full)
	if res.Profiles != 1 || res.Nodes != len(nodeLinkCases) || len(res.Notes) != 1 {
		t.Fatalf("导入结果不对: %+v", res)
	}
	if again := exportOf(t, dst, true); !bytes.Equal(again, full) {
		t.Fatalf("导入后再导出不一致:\n%s", again)
	}
	// 控制口令和由它算出的数据更新地址是每台电脑随机的，其余必须逐字一致。
	neutral := func(cm *CoreManager) string {
		return strings.NewReplacer(cm.secret, "S", geoDataToken(cm.secret), "T").Replace(readCfgYAML(cm))
	}
	if neutral(dst) != wantYAML {
		t.Fatalf("生成的配置不一致:\n%s\n应为:\n%s", neutral(dst), wantYAML)
	}
	if dst.cfg.DeviceID != "mine" || dst.cfg.PrivateKey != "mine" || !dst.cfg.LocalOnly {
		t.Fatal("导入不能改动本机身份")
	}
	saved, err := loadSavedAgentConfig(t, dst.cfgPath)
	if err != nil || len(saved.LocalNodes) != len(nodeLinkCases) || len(saved.LocalRules) != 2 || saved.CustomProfiles[0].LocalExit == nil {
		t.Fatalf("没有写进设置文件: %v %+v", err, saved)
	}
	// 同一份再导入一次，什么都不多出来。
	if res := importInto(t, dst, full); res.Profiles != 0 || res.Nodes != 0 || len(res.Notes) != 0 {
		t.Fatalf("重复导入: %+v", res)
	}
	if again := exportOf(t, dst, true); !bytes.Equal(again, full) {
		t.Fatal("重复导入改变了设置")
	}
}

func TestSettingsImportWithoutPrivate(t *testing.T) {
	src := newBundleSource(t)
	plain := exportOf(t, src, false)
	// 导回自己：没带的内容（节点、订阅、已确认的出口 IP、自建服务器）都不能丢。
	before := exportOf(t, src, true)
	importInto(t, src, plain)
	if after := exportOf(t, src, true); !bytes.Equal(before, after) {
		t.Fatalf("导入不含密钥的文件丢了本机内容:\n%s", after)
	}
	// 空白电脑：规则照样导入，家宽角色说明原因。
	tmp := useTempDataDir(t)
	dst := newCoreManager(filepath.Join(tmp, "config.json"), &AgentConfig{LocalOnly: true})
	res := importInto(t, dst, plain)
	if len(res.Notes) != 1 || !strings.Contains(res.Notes[0], "别人的机场") {
		t.Fatalf("应说明家宽没有设置: %+v", res)
	}
	if s := dst.GetRoutingSplitConfig(); len(s.LocalRules) != 2 || len(s.CustomDomains) != 1 || dst.DomesticDirectEnabled() {
		t.Fatalf("规则没有导入: %+v", s)
	}
}

func TestSettingsImportFailureChangesNothing(t *testing.T) {
	cm := newBundleSource(t)
	before, yaml := exportOf(t, cm, true), readCfgYAML(cm)
	files, _ := os.ReadDir(cm.profilesDir())
	bad := strings.Replace(string(before), `"value": "one.example"`, `"value": "不是 域名"`, 1)
	bad = strings.Replace(bad, "airport.example", "other.example", 1)  // 会先成功新建一份订阅
	bad = strings.Replace(bad, "HOME, type: ss", "HOME2, type: ss", 1) // 内容也不同
	bad = strings.Replace(bad, `"port": 1080`, `"port": 1081`, 1)      // 和一个新节点
	if _, _, err := cm.ImportSettings(context.Background(), []byte(bad)); err == nil {
		t.Fatal("规则写错应当报错")
	}
	if !bytes.Equal(exportOf(t, cm, true), before) || readCfgYAML(cm) != yaml {
		t.Fatal("失败后没有恢复原样")
	}
	if now, _ := os.ReadDir(cm.profilesDir()); len(now) != len(files) {
		t.Fatal("留下了没用的订阅文件")
	}
	for _, raw := range []string{"", "{}", "proxies: []", `{"format":"cloudrealm-settings","version":99}`} {
		if _, _, err := cm.ImportSettings(context.Background(), []byte(raw)); err == nil {
			t.Errorf("应拒绝 %q", raw)
		}
	}
}

func TestSaveSettingsFileNeverOverwrites(t *testing.T) {
	dir, at := filepath.Join(t.TempDir(), "下载"), time.Now()
	a, err1 := saveSettingsFile(dir, []byte("1"), at)
	b, err2 := saveSettingsFile(dir, []byte("2"), at)
	if err1 != nil || err2 != nil || a == b {
		t.Fatal(a, b, err1, err2)
	}
	if raw, _ := os.ReadFile(a); string(raw) != "1" {
		t.Fatal("覆盖了已有文件")
	}
}
