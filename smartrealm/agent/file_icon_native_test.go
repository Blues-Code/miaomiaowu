package main

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// One PE section containing RT_GROUP_ICON/1 and RT_ICON/7.
func testIconExe(data []byte) []byte {
	le := binary.LittleEndian
	b := make([]byte, 128+180+len(data))
	copy(b, "MZ")
	le.PutUint32(b[60:], 64)
	copy(b[64:], "PE")
	le.PutUint16(b[70:], 1)
	copy(b[88:], ".rsrc")
	const base = 0x4000
	le.PutUint32(b[100:], base)
	le.PutUint32(b[104:], uint32(len(b)-128))
	le.PutUint32(b[108:], 128)
	r := b[128:]
	const dir = 1 << 31
	entry := func(offset int, id, child uint32) {
		le.PutUint32(r[offset:], id)
		le.PutUint32(r[offset+4:], child)
	}
	r[14] = 2
	entry(16, 3, dir|32)
	entry(24, 14, dir|56)
	r[46], r[70], r[94], r[118] = 1, 1, 1, 1
	entry(48, 7, dir|80)
	entry(72, 1, dir|104)
	entry(96, 1033, 128)
	entry(120, 1033, 144)
	entry(128, base+180, uint32(len(data)))
	entry(144, base+160, 20)
	r[162], r[164] = 1, 1
	r[166], r[167], r[178] = 32, 32, 7
	copy(r[180:], data)
	return b
}

func TestNativeFileIcon(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	exe := filepath.Join(root, "Demo.EXE")
	app := filepath.Join(root, "Demo.app")
	res := filepath.Join(app, "Contents", "Resources")
	if err := os.MkdirAll(res, 0700); err != nil {
		t.Fatal(err)
	}
	write := func(path string, data []byte) {
		t.Helper()
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	check := func(path string) {
		t.Helper()
		const prefix = "data:image/png;base64,"
		s := nativeFileIcon(path)
		if !strings.HasPrefix(s, prefix) || len(s) > 6000 {
			t.Fatalf("%s: invalid data URL (%d bytes)", path, len(s))
		}
		raw, err := base64.StdEncoding.DecodeString(s[len(prefix):])
		if err != nil {
			t.Fatal(err)
		}
		img, err := png.Decode(bytes.NewReader(raw))
		if err != nil || img.Bounds() != image.Rect(0, 0, 32, 32) ||
			img.At(0, 0) != (color.NRGBA{R: 255, A: 255}) {
			t.Fatalf("%s: invalid size, orientation or pixel color (%v)", path, err)
		}
	}
	dib := make([]byte, 40+32*32*4)
	dib[0], dib[4], dib[8], dib[12], dib[14] = 40, 32, 64, 1, 32
	copy(dib[40+31*32*4:], []byte{0, 0, 255, 255})
	write(exe, testIconExe(dib))
	check(exe)

	img := image.NewNRGBA(image.Rect(0, 0, 64, 64))
	img.SetNRGBA(0, 0, color.NRGBA{R: 255, A: 255})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	write(exe, testIconExe(buf.Bytes()))
	check(exe)
	icns := make([]byte, 16)
	copy(icns, "icns")
	binary.BigEndian.PutUint32(icns[4:], uint32(16+buf.Len()))
	copy(icns[8:], "ic12")
	binary.BigEndian.PutUint32(icns[12:], uint32(8+buf.Len()))
	write(filepath.Join(res, "icon.icns"), append(icns, buf.Bytes()...))
	check(app)

	if runtime.GOOS != "windows" {
		link := filepath.Join(root, "Link.app")
		if err := os.Symlink(app, link); err != nil {
			t.Fatal(err)
		}
		if nativeFileIcon(link) != "" {
			t.Fatal("followed bundle symlink")
		}
	}
}

func TestNativeFileIconInvalidResources(t *testing.T) {
	b := testIconExe(make([]byte, 16))
	for _, n := range []int{0, 63, 96, 129, 290, len(b)} {
		if exeFileIcon(bytes.NewReader(b[:n])) != "" {
			t.Fatalf("accepted invalid PE: %d bytes", n)
		}
	}
	if iconBytes(bytes.NewReader(b), 0, ^uint32(0)) != nil {
		t.Fatal("accepted unbounded resource")
	}
	if icnsFileIcon(strings.NewReader("icns\xff\xff\xff\xffic12\x00\x00\x00\x00")) != "" {
		t.Fatal("accepted empty chunk")
	}
}
