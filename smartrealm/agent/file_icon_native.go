package main

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"image"
	"image/png"
	"io"
	"path/filepath"
	"strings"
)

// nativeFileIcon reads only embedded resources. No shell handlers, executable
// loading, or untrusted bundle paths. Missing/unsupported icons use the UI fallback.
func nativeFileIcon(path string) string {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path {
		return ""
	}
	switch strings.ToLower(filepath.Ext(path)) {
	case ".exe":
		f := openIconFile(path)
		if f == nil {
			return ""
		}
		defer f.Close()
		return exeFileIcon(f)
	case ".app":
		for _, name := range []string{"AppIcon.icns", "icon.icns"} {
			f := openIconFile(filepath.Join(path, "Contents", "Resources", name))
			if f != nil {
				icon := icnsFileIcon(f)
				f.Close()
				if icon != "" {
					return icon
				}
			}
		}
	}
	return ""
}

// Read a bounded slice, not the entire installer or resource section.
func iconBytes(r io.ReaderAt, offset int64, size uint32) []byte {
	if size == 0 || size > 256<<10 {
		return nil
	}
	b := make([]byte, size)
	if _, err := r.ReadAt(b, offset); err != nil {
		return nil
	}
	return b
}

// Modern ICNS stores 16pt @2x and 32pt @2x icons as PNG chunks.
func icnsFileIcon(r io.ReaderAt) string {
	h := iconBytes(r, 0, 8)
	if h == nil || string(h[:4]) != "icns" {
		return ""
	}
	end := int64(binary.BigEndian.Uint32(h[4:]))
	var fallback int64
	var fallbackSize uint32
	offset := int64(8)
	for range 64 {
		if offset+8 > end {
			break
		}
		h = iconBytes(r, offset, 8)
		if h == nil {
			break
		}
		size := binary.BigEndian.Uint32(h[4:])
		if size <= 8 || offset+int64(size) > end {
			break
		}
		switch string(h[:4]) {
		case "ic11", "icp5":
			return fileIconPNG(iconBytes(r, offset+8, size-8))
		case "ic12", "icp6":
			fallback, fallbackSize = offset+8, size-8
		}
		offset += int64(size)
	}
	return fileIconPNG(iconBytes(r, fallback, fallbackSize))
}

func fileIconPNG(data []byte) string {
	cfg, err := png.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width != cfg.Height || cfg.Width > 256 {
		return ""
	}
	img, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		return ""
	}
	return encodeFileIcon(img)
}

// Always re-encode, stripping metadata and limiting the bytes sent per entry.
func encodeFileIcon(img image.Image) string {
	n := img.Bounds().Dx()
	if n > 32 {
		small := image.NewNRGBA(image.Rect(0, 0, 32, 32))
		for y := range 32 {
			for x := range 32 {
				small.Set(x, y, img.At(x*n/32, y*n/32))
			}
		}
		img = small
	}
	var buf bytes.Buffer
	if png.Encode(&buf, img) != nil {
		return ""
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
}
