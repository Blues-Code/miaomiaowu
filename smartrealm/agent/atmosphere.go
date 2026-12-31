package main

// 沿用旧配置的 atmosphere.enabled。没有选择时默认飘雪，明确关闭过的设备保持关闭。
type atmospherePrefs struct {
	Enabled *bool `json:"enabled"`
}

// 调用者持有 cfgMu。保存时整份替换，读状态的窗口不会看到半次写入。
func (cfg *AgentConfig) saveAtmosphere(path string, p atmospherePrefs) error {
	old := cfg.Atmosphere
	cfg.Atmosphere = &p
	if err := saveConfig(path, cfg); err != nil {
		cfg.Atmosphere = old
		return err
	}
	return nil
}
