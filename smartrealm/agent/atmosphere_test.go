package main

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
)

func TestAtmosphereLocalPersistence(t *testing.T) {
	path := filepath.Join(t.TempDir(), "agent.json")
	cfg := &AgentConfig{LocalOnly: true, DeviceID: "test", PrivateKey: "fixture", Theme: "basalt"}
	if err := saveConfig(path, cfg); err != nil {
		t.Fatal(err)
	}
	before, err := loadConfig(path)
	if err != nil || before.Atmosphere != nil {
		t.Fatalf("未配置的设备应沿用飘雪默认值: %v", err)
	}
	var p atmospherePrefs
	if err := json.Unmarshal([]byte(`{"enabled":false,"city":"深圳","strength":63,"fixed":{"weather":"snow","minute":1379,"rise":455,"set":1018}}`), &p); err != nil {
		t.Fatal(err)
	}
	if err := cfg.saveAtmosphere(path, p); err != nil {
		t.Fatal(err)
	}
	after, err := loadConfig(path)
	if err != nil || after.Atmosphere == nil || after.Atmosphere.Enabled == nil || *after.Atmosphere.Enabled || after.Theme != "basalt" {
		t.Fatalf("重启后应沿用旧版的关闭选择和主题: %v", err)
	}
	data, err := json.Marshal(after.Atmosphere)
	if err != nil || string(data) != `{"enabled":false}` {
		t.Fatalf("设备上只保留飘雪开关: %s %v", data, err)
	}
	data, err = json.Marshal(bundlePrefsOf(cfg))
	if err != nil || strings.Contains(string(data), "atmosphere") {
		t.Fatalf("本机飘雪开关不应进入迁移包: %v", err)
	}
	on := true
	if cfg.saveAtmosphere(filepath.Join(path, "invalid"), atmospherePrefs{Enabled: &on}) == nil || *cfg.Atmosphere.Enabled {
		t.Fatal("保存失败后应保留原设置")
	}
}
