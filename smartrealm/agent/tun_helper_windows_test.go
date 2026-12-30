//go:build windows

package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// 真的向 Windows 注册一次计划任务：任务内容写错、权限写错，只有系统自己能查出来。需要管理员权限。
func TestTUNTaskIsAcceptedByWindows(t *testing.T) {
	if !processElevated() {
		t.Skip("需要管理员权限")
	}
	root := filepath.Join(t.TempDir(), "A & B") // 路径里的特殊字符不能弄坏任务
	oldRoot := protectedRoot
	protectedRoot = func() (string, error) { return root, nil }
	t.Cleanup(func() { protectedRoot = oldRoot })
	if tunAuthorized() {
		t.Fatal("还没确认就算已授权")
	}
	for _, p := range []string{protectedProgramPath(), protectedEnginePath()} {
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	_, sid, err := protectedDir()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = removeTUNTasks() })
	for range 2 { // 重复授权也要能成功
		if err := registerTUNTask(sid); err != nil {
			t.Fatal(err)
		}
	}
	if !tunAuthorized() {
		t.Fatal("任务注册后查不到")
	}
	if err := removeTUNTasks(); err != nil {
		t.Fatal(err)
	}
	if tunAuthorized() {
		t.Fatal("卸载后任务还在")
	}
}

func TestProtectedEngineFollowsOnlyAgreedVersion(t *testing.T) {
	root := t.TempDir()
	oldRoot := protectedRoot
	protectedRoot = func() (string, error) { return root, nil }
	t.Cleanup(func() { protectedRoot = oldRoot })
	cm := newCoreManager(filepath.Join(useTempDataDir(t), "config.json"), &AgentConfig{})
	if needsTUNHelper(false) || (cm.coreUpdateBlocked(true) != "") != !processElevated() {
		t.Fatal("只有普通权限下开着 TUN 时才限制更换内核")
	}
	// 没有服务器可用：缺内核时必须报错；已有内核且不要求更换时不联网。
	if err := cm.installProtectedEngine(t.Context(), ""); err == nil {
		t.Fatal("凭空装上了内核")
	}
	if err := os.WriteFile(protectedEnginePath(), []byte("engine"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := cm.installProtectedEngine(t.Context(), ""); err != nil {
		t.Fatal(err)
	}
}

func TestTUNHomeKeepsNoCredentials(t *testing.T) {
	root := t.TempDir()
	oldRoot := protectedRoot
	protectedRoot = func() (string, error) { return root, nil }
	t.Cleanup(func() { protectedRoot = oldRoot })
	home := protectedEngineHome()
	for _, name := range []string{"config.yaml", `providers\files\a.yaml`, "cache.db"} {
		p := filepath.Join(home, name)
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	cleanTUNHome()
	left, _ := os.ReadDir(home)
	if len(left) != 1 || left[0].Name() != "cache.db" {
		t.Fatalf("%v", left)
	}
}

func TestInstallScriptCarriesTUNUser(t *testing.T) {
	raw, err := os.ReadFile("install.ps1")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), "SR_TUN_USER") || !strings.Contains(string(raw), "tun-authorize") {
		t.Fatal("install.ps1 不会完成 TUN 授权")
	}
}
