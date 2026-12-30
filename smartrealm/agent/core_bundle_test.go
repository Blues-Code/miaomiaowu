package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestInstallCoreBundle(t *testing.T) {
	from, to := t.TempDir(), t.TempDir()
	if err := installCoreBundle(from, to); err != nil {
		t.Fatalf("没带内核时应直接跳过: %v", err)
	}
	if left, _ := os.ReadDir(to); len(left) != 0 {
		t.Fatal("不应留下任何东西")
	}
	write := func(dir, name, body string) {
		t.Helper()
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	src, dst := filepath.Join(from, coreBundleDirName), filepath.Join(to, coreBundleDirName)
	write(src, coreReleaseName, "new")
	write(src, "GeoSite.dat.gz", "geo")
	write(dst, coreReleaseName, "old")
	write(dst, "stale.gz", "上一版留下的")
	if err := installCoreBundle(from, to); err != nil {
		t.Fatal(err)
	}
	got, _ := os.ReadDir(dst)
	raw, _ := os.ReadFile(filepath.Join(dst, coreReleaseName))
	if len(got) != 2 || string(raw) != "new" {
		t.Fatalf("应整份换成新的: %v %q", got, raw)
	}
	if left, _ := os.ReadDir(to); len(left) != 1 {
		t.Fatalf("留下了临时目录: %v", left)
	}
	if err := installCoreBundle(from, from); err != nil {
		t.Fatal(err)
	}
	if left, _ := os.ReadDir(src); len(left) != 2 {
		t.Fatal("装到原地不能把自己删掉")
	}
}
