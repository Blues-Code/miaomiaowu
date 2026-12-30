package main

import (
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"path/filepath"
)

// 客户端的设置、日志、内核文件都放在一个数据目录里：
//   - 平时是用户目录下的 .cloudrealm；
//   - Windows 上自选了安装目录时，是「安装目录\data\<用户 SID>」，见 install_dir_windows.go。
//
// 换了安装目录后，数据在下次启动时跟着搬过去（moveDataDir）。没搬成就继续用原来的位置，绝不能让用户重新登录。

const dataConfigName = "config.json"

func hasClientConfig(dir string) bool {
	st, err := os.Stat(filepath.Join(dir, dataConfigName))
	return err == nil && st.Mode().IsRegular()
}

// pickDataDir 决定现在用哪个目录：want 是该用的位置，others 是数据以前可能在的位置。
// 只有哪里都还没有数据（全新安装）时才去建 want；建不了就用 others 里的最后一个，也就是用户目录。
func pickDataDir(want string, others []string, create func(string) error) string {
	for _, d := range append([]string{want}, others...) {
		if hasClientConfig(d) {
			return d
		}
	}
	if len(others) == 0 {
		return want
	}
	if err := create(want); err != nil {
		log.Printf("data-dir: cannot use %s, staying in the user folder: %v", want, err)
		return others[len(others)-1]
	}
	return want
}

// moveDataDir 把数据从 src 搬到 dst。先完整复制到旁边、确认设置读得出来，再改名启用，最后才删原来的；
// 中途任何一步失败，原来的数据都不动。
func moveDataDir(src, dst string, create func(string) error) error {
	if entries, err := os.ReadDir(dst); err == nil && len(entries) > 0 {
		return fmt.Errorf("%s 里已经有别的文件", dst)
	}
	next := dst + ".new" // 上次没搬完留下的
	if err := os.RemoveAll(next); err != nil {
		return err
	}
	if err := create(next); err != nil {
		return err
	}
	err := copyDataDir(src, next)
	if err == nil {
		_, err = loadConfig(filepath.Join(next, dataConfigName))
	}
	if err == nil {
		_ = os.Remove(dst) // 只删得掉空目录
		err = os.Rename(next, dst)
	}
	if err != nil {
		return errors.Join(err, os.RemoveAll(next))
	}
	if err := os.RemoveAll(src); err != nil { // 新位置已经能用，删不干净不影响使用
		log.Printf("data-dir: old files left in %s: %v", src, err)
	}
	return nil
}

// copyDataDir 复制普通文件并保留修改时间（内核靠它判断哪份节点选择更新）。链接和特殊文件不复制。
func copyDataDir(src, dst string) error {
	return filepath.WalkDir(src, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, p)
		if err != nil {
			return err
		}
		to := filepath.Join(dst, rel)
		if d.IsDir() {
			return os.MkdirAll(to, 0o700)
		}
		st, err := d.Info()
		if err != nil {
			return err
		}
		if !st.Mode().IsRegular() {
			return nil
		}
		if err := copyFileSimple(p, to, st.Mode().Perm()); err != nil {
			return err
		}
		return os.Chtimes(to, st.ModTime(), st.ModTime())
	})
}

// adoptDataDir 在启动时把数据搬到该在的位置。只能由确认了没有别的客户端在运行的那个进程调用，
// 并且要在打开日志和读取设置之前。
func adoptDataDir() {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return
	}
	want, others := dataDirPlaces(home)
	now := agentDataDir()
	if now == want || len(others) == 0 || !hasClientConfig(now) {
		return
	}
	stopEngineIn(filepath.Join(now, "core")) // 上次留下的内核还开着文件，会搬不走
	if err := moveDataDir(now, want, createPrivateDir); err != nil {
		log.Printf("data-dir: still using %s: %v", now, err)
		return
	}
	agentDataDirPath = want
	log.Printf("data-dir: moved %s -> %s", now, want)
}
