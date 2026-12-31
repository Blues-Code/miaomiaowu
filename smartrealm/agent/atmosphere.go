package main

// 背景只属于当前设备，不随设置包迁移。关闭不清空原先选择的城市或固定画面。
type atmospherePrefs struct {
	Enabled  bool        `json:"enabled"`
	City     string      `json:"city"`
	Strength int         `json:"strength"`
	Fixed    *fixedScene `json:"fixed,omitempty"` // 空即自动，临时预览不会写入
}

type fixedScene struct {
	Minute  int    `json:"minute"`
	Weather string `json:"weather"`
	Rise    int    `json:"rise"`
	Set     int    `json:"set"`
}

func (p atmospherePrefs) valid() bool {
	if p.Strength < 1 || p.Strength > 100 || len(p.City) > 64 {
		return false
	}
	s := p.Fixed
	if s == nil {
		return true
	}
	if s.Minute < 0 || s.Minute >= 1440 || s.Rise <= 0 || s.Rise >= s.Set || s.Set >= 1440 {
		return false
	}
	switch s.Weather {
	case "clear", "cloud", "rain", "snow", "fog", "storm":
		return true
	}
	return false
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
