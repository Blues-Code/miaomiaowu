package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

// 安装包自带的内核和分流数据（core-bundle 目录），首次安装时不联网也能用。
//
// 内容和服务器上的一样：签名清单加上本平台的压缩文件，安装内核时照常验签（core_trust.go）。
// 所以放在用户能改的目录里也安全：换掉其中的文件只会装不上，不会装进别的内核。

const (
	coreBundleDirName = "core-bundle"
	maxBundledFile    = 128 << 20
)

// installCoreBundle 把 from 目录里的 core-bundle 装到 to 目录。安装包没带时什么都不做：
// 便携版和在线安装脚本就没有，那时由客户端联网下载。
func installCoreBundle(from, to string) error {
	src, dst := filepath.Join(from, coreBundleDirName), filepath.Join(to, coreBundleDirName)
	if filepath.Clean(src) == filepath.Clean(dst) {
		return nil
	}
	entries, err := os.ReadDir(src)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("读取自带内核失败: %w", err)
	}
	// 先整份复制到旁边再换上，中途断电或磁盘满时不会留下缺文件的一份。
	next := dst + ".new"
	if err := os.RemoveAll(next); err != nil {
		return err
	}
	defer os.RemoveAll(next)
	if err := os.MkdirAll(next, 0o755); err != nil {
		return err
	}
	for _, e := range entries {
		if !e.Type().IsRegular() {
			continue
		}
		if err := copyBundledFile(filepath.Join(src, e.Name()), filepath.Join(next, e.Name())); err != nil {
			return fmt.Errorf("复制自带内核失败: %w", err)
		}
	}
	if err := os.RemoveAll(dst); err != nil {
		return err
	}
	return os.Rename(next, dst)
}

func copyBundledFile(from, to string) error {
	in, err := os.Open(from)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(to, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		return err
	}
	n, err := io.Copy(out, io.LimitReader(in, maxBundledFile+1))
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if err == nil && n > maxBundledFile {
		err = errors.New("文件大小异常")
	}
	return err
}
