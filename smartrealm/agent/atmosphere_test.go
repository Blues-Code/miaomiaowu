package main

import (
	"encoding/json"
	"path/filepath"
	"reflect"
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
		t.Fatalf("旧配置应沿用默认背景: %v", err)
	}
	p := atmospherePrefs{Enabled: true, City: "深圳", Strength: 63, Fixed: &fixedScene{Weather: "snow", Minute: 1379, Rise: 455, Set: 1018}}
	if err := cfg.saveAtmosphere(path, p); err != nil {
		t.Fatal(err)
	}
	after, err := loadConfig(path)
	if err != nil || after.Atmosphere == nil || !reflect.DeepEqual(*after.Atmosphere, p) || after.Theme != "basalt" {
		t.Fatalf("重启后未恢复背景或主题: %v", err)
	}
	data, err := json.Marshal(bundlePrefsOf(cfg))
	if err != nil || strings.Contains(string(data), p.City) {
		t.Fatalf("城市不应进入迁移包: %v", err)
	}
	next := p
	next.Enabled = false
	if cfg.saveAtmosphere(filepath.Join(path, "invalid"), next) == nil || *cfg.Atmosphere != p {
		t.Fatal("保存失败后应保留原设置")
	}
}
