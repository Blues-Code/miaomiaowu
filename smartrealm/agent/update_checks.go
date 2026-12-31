package main

import (
	"context"
	"errors"
	"time"
)

// 即使不允许联网，也要显示已安装的内核、分流数据和已经准备好的文件。
func startUpdateChecks(ctx context.Context, m *CoreManager) *releaseFeed {
	f := &releaseFeed{origins: m.cfg.updateOrigins()}
	go m.refreshCoreVersion()
	m.mu.Lock()
	f.scheduleLocked(ctx, m)
	m.mu.Unlock()
	return f
}

func (m *CoreManager) localAutoCheck() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.cfg.LocalOnly && m.cfg.LocalAutoCheck
}

// 先持久化选择，再启停任务；既不改账号的静默升级偏好，也不授权更换正在用的内核。
func (f *releaseFeed) setLocalAutoCheck(ctx context.Context, m *CoreManager, enabled bool) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.cfg.LocalOnly {
		return errors.New("仅本地模式可设置后台检查")
	}
	if enabled && len(f.origins) == 0 {
		return errNoUpdateSource
	}
	if m.cfg.LocalAutoCheck == enabled {
		return nil
	}
	m.cfg.LocalAutoCheck = enabled
	if err := saveConfig(m.cfgPath, m.cfg); err != nil {
		m.cfg.LocalAutoCheck = !enabled
		return err
	}
	f.scheduleLocked(ctx, m)
	return nil
}

// 关闭时取消两类后台请求，用户主动发起的检查和下载使用独立的上下文。
func (f *releaseFeed) scheduleLocked(ctx context.Context, m *CoreManager) {
	if f.cancelAuto != nil {
		f.cancelAuto()
		f.cancelAuto = nil
	}
	local := m.cfg.LocalOnly
	if len(f.origins) == 0 || (local && !m.cfg.LocalAutoCheck) {
		return
	}

	ctx, f.cancelAuto = context.WithCancel(ctx)
	m.startCoreUpdateLoop(ctx)
	go func() {
		wait := 4 * time.Second
		for {
			select {
			case <-ctx.Done():
				return
			case <-time.After(wait):
			}
			_, _, _ = f.check(ctx)
			if !local {
				return // 账号设备之后由心跳通知，保留原有升级策略
			}
			wait = coreUpdateInterval
		}
	}()
}
