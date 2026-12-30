package main

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// 读得出来的最小设置
const usableConfig = `{"server":"https://sub.example.com","deviceId":"d1","privateKey":"x"}`

func mkPrivate(dir string) error { return os.MkdirAll(dir, 0o700) }

func putFile(t *testing.T, p, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestDataDirPick(t *testing.T) {
	refuse := func(string) error { return errors.New("没有权限") }
	for name, c := range map[string]struct {
		have   []string // 哪些目录里已经有设置
		create func(string) error
		want   string
	}{
		"全新安装，用自选目录":    {nil, mkPrivate, "new"},
		"自选目录写不了，用用户目录": {nil, refuse, "home"},
		"还没搬，先用原来的":     {[]string{"home"}, refuse, "home"},
		"换过两次目录，用最近那次的": {[]string{"prev", "home"}, refuse, "prev"},
		"已经搬好，不再看原来的目录": {[]string{"new", "home"}, refuse, "new"},
	} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			at := func(n string) string { return filepath.Join(root, n) }
			for _, d := range c.have {
				putFile(t, filepath.Join(at(d), dataConfigName), "{}")
			}
			if got := pickDataDir(at("new"), []string{at("prev"), at("home")}, c.create); got != at(c.want) {
				t.Fatalf("用了 %s，应为 %s", got, c.want)
			}
		})
	}
}

func TestDataDirMove(t *testing.T) {
	root := t.TempDir()
	src, dst := filepath.Join(root, "home"), filepath.Join(root, "app", "data", "me")
	putFile(t, filepath.Join(src, dataConfigName), usableConfig)
	putFile(t, filepath.Join(src, "core", "cache.db"), "nodes")
	old := time.Now().Add(-48 * time.Hour).Truncate(time.Second)
	if err := os.Chtimes(filepath.Join(src, "core", "cache.db"), old, old); err != nil {
		t.Fatal(err)
	}
	putFile(t, filepath.Join(dst+".new", "half"), "上次没搬完")

	if err := moveDataDir(src, dst, mkPrivate); err != nil {
		t.Fatal(err)
	}
	cfg, err := loadConfig(filepath.Join(dst, dataConfigName))
	if err != nil || cfg.DeviceID != "d1" {
		t.Fatalf("设置没有搬过来：%+v %v", cfg, err)
	}
	st, err := os.Stat(filepath.Join(dst, "core", "cache.db"))
	if err != nil || !st.ModTime().Equal(old) {
		t.Fatalf("修改时间没有保留：%v %v", st, err)
	}
	for _, p := range []string{src, dst + ".new", filepath.Join(dst, "half")} {
		if _, err := os.Stat(p); err == nil {
			t.Errorf("%s 应当已经没有了", p)
		}
	}
}

// 搬不成时，原来的数据必须原样还在。
func TestDataDirMoveFailureKeepsOldData(t *testing.T) {
	for name, c := range map[string]struct {
		config string
		busy   bool
		create func(string) error
	}{
		"新位置建不了":    {usableConfig, false, func(string) error { return errors.New("没有权限") }},
		"设置文件是坏的":   {`{坏`, false, mkPrivate},
		"新位置已有别的文件": {usableConfig, true, mkPrivate},
	} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			src, dst := filepath.Join(root, "home"), filepath.Join(root, "me")
			putFile(t, filepath.Join(src, dataConfigName), c.config)
			if c.busy {
				putFile(t, filepath.Join(dst, "别人的文件"), "x")
			}
			if err := moveDataDir(src, dst, c.create); err == nil {
				t.Fatal("应当失败")
			}
			if raw, _ := os.ReadFile(filepath.Join(src, dataConfigName)); string(raw) != c.config {
				t.Fatal("原来的设置被动过")
			}
			if _, err := os.Stat(dst + ".new"); err == nil {
				t.Fatal("留下了没搬完的文件")
			}
			if _, err := os.Stat(filepath.Join(dst, "别人的文件")); c.busy && err != nil {
				t.Fatal("动了别人的文件")
			}
		})
	}
}
