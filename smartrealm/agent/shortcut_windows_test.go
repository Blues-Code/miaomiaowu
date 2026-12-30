//go:build windows

package main

import (
	"os"
	"path/filepath"
	"testing"
)

// 安装目录里有系统代码页之外的字符时，快捷方式也要建得出来（以前的 WScript.Shell 在这里会失败）。
func TestCreateShortcutUnicodePath(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "我的 App & 工具", "日本語 😀")
	target := filepath.Join(dir, "SmartRealm.exe")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, []byte("MZ"), 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(t.TempDir(), "桌面", shortcutName)
	for i := 0; i < 2; i++ { // 第二次覆盖已有的
		if err := createShortcut(link, target); err != nil {
			t.Fatalf("第 %d 次: %v", i+1, err)
		}
	}
	if st, err := os.Stat(link); err != nil || st.Size() == 0 {
		t.Fatalf("快捷方式没有写出来: %v", err)
	}
}
