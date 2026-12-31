package main

import (
	"encoding/binary"
	"image"
	"io"
)

// Read the .rsrc section only. A general PE parser also loads unrelated
// symbol tables and relocations whose sizes are controlled by the file.
func exeFileIcon(r io.ReaderAt) string {
	le := binary.LittleEndian
	dos := iconBytes(r, 0, 64)
	if dos == nil || string(dos[:2]) != "MZ" {
		return ""
	}
	offset := int64(le.Uint32(dos[60:]))
	pe := iconBytes(r, offset, 24)
	if pe == nil || string(pe[:4]) != "PE\x00\x00" {
		return ""
	}
	count := le.Uint16(pe[6:])
	if count > 96 {
		return ""
	}
	offset += 24 + int64(le.Uint16(pe[20:]))
	sections := iconBytes(r, offset, uint32(count)*40)
	for len(sections) >= 40 {
		if string(sections[:8]) == ".rsrc\x00\x00\x00" {
			rsrc := io.NewSectionReader(r, int64(le.Uint32(sections[20:])), int64(le.Uint32(sections[16:])))
			return peResourceIcon(rsrc, le.Uint32(sections[12:]))
		}
		sections = sections[40:]
	}
	return ""
}

// Resources are indexed by type, name, language. A zero selector chooses
// the first entry. Never recurse into arbitrary offsets from the file.
func peIconResource(r io.ReaderAt, base, kind, name uint32) []byte {
	const directory = 1 << 31
	le := binary.LittleEndian
	var offset uint32
	for level, id := range []uint32{kind, name, 0} {
		h := iconBytes(r, int64(offset), 16)
		if h == nil {
			return nil
		}
		count := uint32(le.Uint16(h[12:])) + uint32(le.Uint16(h[14:]))
		if count > 4096 {
			return nil
		}
		entries := iconBytes(r, int64(offset)+16, 8*count)
		for len(entries) > 0 && id != 0 && le.Uint32(entries) != id {
			entries = entries[8:]
		}
		if len(entries) == 0 {
			return nil
		}
		child := le.Uint32(entries[4:])
		if (child&directory != 0) != (level < 2) {
			return nil
		}
		offset = child &^ directory
	}
	entry := iconBytes(r, int64(offset), 16)
	if entry == nil || le.Uint32(entry) < base {
		return nil
	}
	return iconBytes(r, int64(le.Uint32(entry)-base), le.Uint32(entry[4:]))
}

func peResourceIcon(r io.ReaderAt, base uint32) string {
	le := binary.LittleEndian
	group := peIconResource(r, base, 14, 0) // RT_GROUP_ICON
	if len(group) < 6 || le.Uint32(group) != 1<<16 {
		return ""
	}
	count := int(le.Uint16(group[4:]))
	if count > 64 || len(group) < 6+14*count {
		return ""
	}
	// Prefer the smallest size >= 32px, otherwise the largest available.
	var best, id int
	for i := range count {
		entry := group[6+14*i:]
		if depth := le.Uint16(entry[6:]); entry[0] != entry[1] || (depth != 0 && depth != 32) {
			continue
		}
		size := int(entry[0])
		if size == 0 {
			size = 256
		}
		if (best < 32 && size > best) || (size >= 32 && size < best) {
			best, id = size, int(le.Uint16(entry[12:]))
		}
	}
	if id == 0 {
		return ""
	}
	b := peIconResource(r, base, 3, uint32(id)) // RT_ICON
	if len(b) < 40 || le.Uint32(b) != 40 {
		return fileIconPNG(b)
	}
	// Uncompressed 32-bit DIB: bottom-up BGRA pixels, followed by an AND mask.
	if le.Uint32(b[4:]) != uint32(best) || le.Uint32(b[8:]) != uint32(2*best) ||
		le.Uint16(b[14:]) != 32 || le.Uint32(b[16:]) != 0 || len(b) < 40+4*best*best {
		return ""
	}
	img := image.NewNRGBA(image.Rect(0, 0, best, best))
	visible := false
	for y := range best {
		row := b[40+4*best*(best-1-y):]
		for x := range best {
			src := row[4*x:]
			dst := img.Pix[img.PixOffset(x, y):]
			dst[0], dst[1], dst[2], dst[3] = src[2], src[1], src[0], src[3]
			visible = visible || src[3] != 0
		}
	}
	if !visible {
		return ""
	}
	return encodeFileIcon(img)
}
