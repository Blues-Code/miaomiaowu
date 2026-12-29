//go:build darwin

package main

import (
	"archive/tar"
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type entry struct {
	name, body string
	typ        byte
	link       string
}

func archive(t *testing.T, entries ...entry) *bytes.Reader {
	t.Helper()
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	for _, e := range entries {
		if e.typ == 0 {
			e.typ = tar.TypeReg
		}
		if err := tw.WriteHeader(&tar.Header{Typeflag: e.typ, Name: e.name, Linkname: e.link, Mode: 0o777, Size: int64(len(e.body))}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write([]byte(e.body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	return bytes.NewReader(buf.Bytes())
}

func TestPrepareWritesOnlyKnownFiles(t *testing.T) {
	home := t.TempDir()
	read := func(name string) string {
		raw, _ := os.ReadFile(filepath.Join(home, name))
		return string(raw)
	}
	ok, err := prepare(home, archive(t, entry{name: "providers/files/old.yaml", body: "old"}, entry{name: "config.yaml", body: "v1"}))
	if err != nil || !ok || read("config.yaml") != "v1" {
		t.Fatalf("ok=%v err=%v", ok, err)
	}
	ok, err = prepare(home, archive(t, entry{name: "GeoSite.dat", body: "g"}, entry{name: "providers/files/new.yaml", body: "new"}, entry{name: "config.yaml", body: "v2"}))
	if err != nil || !ok || read("config.yaml") != "v2" || read("GeoSite.dat") != "g" || read("providers/files/new.yaml") != "new" {
		t.Fatalf("ok=%v err=%v", ok, err)
	}
	if read("providers/files/old.yaml") != "" {
		t.Fatal("removed provider file is still there")
	}
	if st, err := os.Stat(filepath.Join(home, "config.yaml")); err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("config mode %v err=%v", st, err)
	}
}

func TestPrepareRejectsBadArchives(t *testing.T) {
	cfg := entry{name: "config.yaml", body: "c"}
	for name, bad := range map[string][]entry{
		"traversal":        {{name: "../evil", body: "x"}, cfg},
		"provider parent":  {{name: "providers/files/..", body: "x"}, cfg},
		"provider subdir":  {{name: "providers/files/a/b", body: "x"}, cfg},
		"absolute":         {{name: "/etc/evil", body: "x"}, cfg},
		"unknown file":     {{name: "ctl", body: "x"}, cfg},
		"symlink":          {{name: "config.yaml", typ: tar.TypeSymlink, link: "/etc/passwd"}},
		"no configuration": {{name: "GeoSite.dat", body: "g"}},
		"config too large": {{name: "config.yaml", body: strings.Repeat("x", maxConfigBytes+1)}},
	} {
		t.Run(name, func(t *testing.T) {
			if ok, err := prepare(t.TempDir(), archive(t, bad...)); ok || err == nil {
				t.Fatalf("accepted (ok=%v)", ok)
			}
		})
	}
	full := make([]byte, 600) // 512 bytes of header, then the body is cut short
	if _, err := archive(t, entry{name: "config.yaml", body: strings.Repeat("c", 400)}).Read(full); err != nil {
		t.Fatal(err)
	}
	if ok, err := prepare(t.TempDir(), bytes.NewReader(full)); ok || err == nil {
		t.Fatal("truncated archive started the engine")
	}
}

// The engine writes in its home too; even a symlink in there must not lead the launcher outside.
func TestPrepareNeverLeavesHome(t *testing.T) {
	home, outside := t.TempDir(), t.TempDir()
	if err := os.Symlink(outside, filepath.Join(home, "providers")); err != nil {
		t.Fatal(err)
	}
	_, err := prepare(home, archive(t, entry{name: "providers/files/x", body: "x"}, entry{name: "config.yaml", body: "c"}))
	if err == nil {
		t.Fatal("followed a symlink out of the home directory")
	}
	if left, _ := os.ReadDir(outside); len(left) != 0 {
		t.Fatalf("wrote outside: %v", left)
	}
}

func TestEmptyArchiveWipes(t *testing.T) {
	home := t.TempDir()
	if _, err := prepare(home, archive(t, entry{name: "cache.db", body: "x"}, entry{name: "config.yaml", body: "secret"})); err != nil {
		t.Fatal(err)
	}
	if ok, err := prepare(home, archive(t)); ok || err != nil {
		t.Fatalf("ok=%v err=%v", ok, err)
	}
	left, _ := os.ReadDir(home)
	if len(left) != 1 || left[0].Name() != "ctl" {
		t.Fatalf("left behind: %v", left)
	}
}

func TestEngineCommandIgnoresCaller(t *testing.T) {
	t.Setenv("SAFE_PATHS", "/")
	t.Setenv("CLASH_POST_UP", "id")
	argv, env := engineCommand("/base")
	if got := strings.Join(argv, " "); got != "/base/bin/mihomo -d /base/run -f /base/run/config.yaml -ext-ctl-unix /base/run/ctl/c.sock" {
		t.Fatal(got)
	}
	if len(env) != 3 || strings.Contains(strings.Join(env, " "), "CLASH") {
		t.Fatal(env)
	}
}

func TestRequireRootOwned(t *testing.T) {
	if requireRootOwned(t.TempDir()) == nil || requireRootOwned("/tmp") == nil || requireRootOwned("/usr/bin/true") != nil {
		t.Fatal("ownership check is wrong")
	}
}
