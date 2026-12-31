package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// 共享和信任只授予当前网络。账号组网、自建控制端和不同的 tailnet 之间都不能转移。
func (c *AgentConfig) revokeMeshGrants() {
	c.MeshSharedPorts = nil
	c.MeshTrustSelfHostedUser = false
}

// 调用方在切换期间持有 lifecycle，禁止旧的 Start 在清理后重新写回节点状态。
func (m *MeshManager) ResetCustomMeshState() error {
	m.stopInternal(true)
	m.mu.Lock()
	m.cfg.revokeMeshGrants()
	m.mu.Unlock()
	if err := os.RemoveAll(filepath.Join(agentDataDir(), "tsnet-custom")); err != nil {
		return fmt.Errorf("清除旧组网身份失败：%w", err)
	}
	return nil
}

// 只在连通性检查通过且用户点了保存后调用。相同控制地址不代表同一个网络。
func (m *MeshManager) configureMesh(controlURL, key string, keepKey, reset bool) error {
	controlURL = strings.TrimRight(strings.TrimSpace(controlURL), "/")
	m.lifecycle.Lock()
	defer m.lifecycle.Unlock()
	c := m.cfg
	prevURL := strings.TrimRight(strings.TrimSpace(c.CustomMeshControlURL), "/")
	key = strings.TrimSpace(key)
	if controlURL == "" {
		if prevURL == "" {
			return nil
		}
		key = ""
	}
	newIdentity := reset || prevURL != controlURL || (key != "" && key != c.CustomMeshAuthKey)
	if newIdentity {
		if controlURL != "" && key == "" {
			return errors.New("加入新网络需要填写组网授权密钥")
		}
		if err := m.ResetCustomMeshState(); err != nil {
			return err
		}
	} else {
		if key == "" && keepKey {
			key = c.CustomMeshAuthKey
		}
		m.stopInternal(true)
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	next := *c
	next.CustomMeshControlURL, next.CustomMeshAuthKey = controlURL, key
	if controlURL != "" {
		next.MeshMode, next.MeshEnabled = "builtin", true
	}
	if err := saveConfig(m.cfgPath, &next); err != nil {
		return fmt.Errorf("保存组网配置失败：%w", err)
	}
	c.CustomMeshControlURL, c.CustomMeshAuthKey = controlURL, key
	c.MeshMode, c.MeshEnabled = next.MeshMode, next.MeshEnabled
	return nil
}
